/**
 * AgentLifecycle — replace, repair, disconnect, probe and verify of an agent's connection through the account
 * directory's operations, for the agents the directory knows (the composition routes them here); an agent the
 * directory does not know keeps the protocol-1 swap and revoke in ConnectionService.
 *
 * Every operation is addressed by agent id and names the directory generation this machine holds
 * (persistent_agents.relay_generation); the directory refuses a stale one (generation_conflict). Because nothing
 * here needs a connection secret or a mailbox, every operation works the same from the machine that created the
 * agent and from one that only adopted it from the directory.
 *
 * - Replace: the new connection is created over protocol 1 on this machine (ConnectionService.switchConnection,
 *   unchanged), and waits for evidence that it works (awaiting_verify). Once it is verified, the swap goes to
 *   'activating' and asks the directory to replace (POST /agents/:id/replace, named by a clientOpId derived from
 *   the swap target, so a resume after a crash or a lost answer gets the original answer). The compare-and-set
 *   names the generation the swap was STARTED under (recorded on the target), never one the feed raised since: a
 *   change another computer made while the new connection was pairing makes this replace lose, and the feed
 *   already fails a swap whose agent another computer replaced or disconnected. Accepted: the new row
 *   becomes current and the old one is retired; the directory revokes the old connection and writes the system
 *   record. Refused because another machine changed the agent first (generation_conflict), or the connection
 *   cannot be used: this machine fails the swap and revokes the connection it had just created (protocol 1: the
 *   directory never took it). A generation_conflict that names the new connection itself means the directory
 *   already took this replace (its answer was lost): it is installed, not revoked. A connection_unavailable that
 *   names ANOTHER connection than the new one is about the agent's current connection: it has not moved onto agent
 *   threads yet (its protocol-1 content was never imported), so the directory binds it first. The swap stays
 *   'activating' and says why (REPLACE_WAITING_FOR_BIND_COPY), the new connection is kept, the current one is bound
 *   (this machine's own through the ConnectionBinder, which settles its unknown sends first; an adopted mirror by
 *   the bind operation itself, which any computer of the account may start), and the replace is tried again once
 *   it is bound, else by resumePending(). A transient failure leaves the swap in 'activating'; resumePending()
 *   retries it.
 * - Repair: the same connection re-pairs under a new generation (POST /agents/:id/repair). The pairing code comes
 *   back once, to this machine only.
 * - Disconnect: revoked here first (the store's disconnect), then POST /agents/:id/disconnect. A transient failure
 *   keeps the remote revoke pending and runRevokeRetries() retries it through the same operation. A conflict whose
 *   connection is still this one (another machine repaired it) is retried at the new generation: the user meant to
 *   disconnect that connection. One naming no connection means another computer already disconnected the agent:
 *   done. One naming ANOTHER connection means another computer replaced the connection first: the directory
 *   retired ours (done), but the agent stays connected through the new one, which the user never saw. That
 *   connection is left alone and the outcome says so (supersededBy, with the generation-conflict copy), so the
 *   user can disconnect it deliberately once the feed shows it.
 * - Probe: POST /agents/:id/probe. Its pickup is the round-trip evidence; it comes back through the feed (the
 *   directory's connection summary turns verified) and reaches onConnectionVerified.
 */
import { randomUUID } from 'node:crypto';
import type { LoggerLike } from '../../../orchestrator/types';
import {
  REPLACE_LOST_COPY,
  THREADS_REPLACE_FROM,
  type PersistentAgentStore,
} from '../../../orchestrator/persistentAgents/persistentAgentStore';
import { parseRemote, swapBaseGenerationOf, type AgentRow, type ConnectionRow } from '../../../orchestrator/persistentAgents/rows';
import type { DisconnectOutcome } from '../../../orchestrator/persistentAgentsBridge';
import { AgentNotFoundError, AgentNotSendableError } from '../errors';
import { ConnectorError } from '../connectorErrors';
import { REVOKE_BACKOFF_MS, REVOKE_MAX_ATTEMPTS, REVOKE_PAUSED_RETRY_MS } from '../connectionService';
import {
  THREADS_ERROR_CODES as CODE,
  isThreadsTransportError,
  type ThreadsTransport,
  type ThreadsTransportError,
  type ThreadsTransportIdentity,
} from '../threadsContract';
import { THREADS_ACTION_COPY, threadsActionError } from './threadsErrors';
import { bindOpId } from './connectionBinder';
import { errorName, pinnedTo, threadsWorkGate, type ThreadsWorkPauseReason } from './threadsWork';

/** The reason a replace another machine won leaves on the swap (kept by the store, which also writes it). */
export { REPLACE_LOST_COPY };

/** Shown on a switch that waits for the agent's current connection to move onto agent threads first. */
export const REPLACE_WAITING_FOR_BIND_COPY = 'Reconnecting · finishing the switch to agent threads first.';

export type AgentLifecycleStore = Pick<
  PersistentAgentStore,
  | 'getAgentRow' | 'getConnectionRow' | 'getCurrentConnection' | 'getSwapTarget' | 'listResumableSwaps'
  | 'beginThreadsReplace' | 'activateThreadsReplace' | 'failSwap' | 'recordAgentGeneration' | 'recordThreadsRepair'
  | 'disconnectAgent' | 'recordRemoteRevoke' | 'listRelayRevokesDue' | 'noteThreadsReplaceWaiting' | 'recordConnectionBindState'
>;

export interface AgentLifecycleDeps {
  store: AgentLifecycleStore;
  transport: ThreadsTransport;
  /**
   * Revoke, over protocol 1, a connection this machine created that the directory never took (a replace's
   * losing candidate) and record the outcome. The composition passes ConnectionService's remote revoke.
   */
  revokeUnregistered(connectionId: string): Promise<void>;
  /**
   * Bind this machine's own connections not bound yet (the ConnectionBinder's run: unknown sends settled first). A
   * replace refused because the agent's current connection is not bound runs it; without it, nothing is bound here
   * and the replace waits for the binder's own triggers.
   */
  bindOwnConnections?: () => Promise<unknown>;
  isRunning(): boolean;
  isThreadsKilled(): boolean;
  now(): Date;
  logger: LoggerLike;
  captureSeamError: (seam: string, err: unknown, tags?: Record<string, string>) => void;
  /** Mints the clientOpId of a repair or a probe (default: a random one). */
  newClientOpId?: () => string;
}

export type ReplaceOutcome =
  | { outcome: 'replaced'; generation: number }
  /** Another machine changed the agent first (or the connection cannot be used): the swap failed, n revoked. */
  | { outcome: 'lost'; code: string }
  /** Not finished: the swap stays 'activating' and is retried. */
  | { outcome: 'retry'; code: string; retryAfterMs: number | null }
  /** The agent is not in the directory: a replace through it does not apply. */
  | { outcome: 'not_registered' }
  /** Nothing to do (no such swap, or it was cancelled, failed or finished meanwhile). */
  | { outcome: 'skipped' };

export interface ThreadsRepairResult {
  /** The local connection re-paired. */
  connectionId: string;
  generation: number;
  /** Shown once, on this machine only. */
  pairingCode: string;
  /** relay-http only; shown once. */
  token: string | null;
}

export interface ThreadsVerifyResult {
  connectionId: string;
  state: string;
  verifiedAt: string | null;
  lastSeenAt: string | null;
  /** The probe queued for round-trip evidence (null when none could be: not the agent's current connection). */
  probe: { probeId: string; queuedAt: number } | null;
}

export type RelayRevokeOutcome = 'done' | 'pending';

/** Another computer replaced the agent's connection before this disconnect reached the directory. */
export interface DisconnectSuperseded {
  /** The relay connection the agent is connected through now (left alone). */
  connectionId: string;
  message: string;
}

export interface ThreadsDisconnectOutcome extends DisconnectOutcome {
  /** Null unless another computer replaced the connection first (the agent is still connected; see the class doc). */
  supersededBy: DisconnectSuperseded | null;
}

interface RelayDisconnectResult {
  remoteRevoke: RelayRevokeOutcome;
  supersededBy: DisconnectSuperseded | null;
}

const PENDING: RelayDisconnectResult = { remoteRevoke: 'pending', supersededBy: null };
const DONE: RelayDisconnectResult = { remoteRevoke: 'done', supersededBy: null };

/** The clientOpId of the replace that installs swap target `n` (stable, so a resume dedupes). */
export function replaceOpId(n: string): string {
  return `rpl:${n}`.slice(0, 128);
}

/** The clientOpId of a disconnect of connection row `c` at generation `g` (stable per attempt at that generation). */
export function disconnectOpId(c: string, g: number): string {
  return `dis:${c}:${g}`.slice(0, 128);
}

/**
 * A replace refused because the agent's CURRENT connection is not bound yet: connection_unavailable naming another
 * connection than the new one (the relay names the current one: "the desktop binds it first"). Returns that relay
 * connection id, else null (a refusal of the new connection itself, or anything else).
 */
function currentUnbound(n: ConnectionRow, err: unknown): string | null {
  if (!isThreadsTransportError(err)) return null;
  const d = err.detailsOf(CODE.connection_unavailable);
  if (!d || typeof d.connectionId !== 'string' || d.connectionId === '' || d.connectionId === n.remote_id) return null;
  return d.connectionId;
}

function isRegistered(agent: AgentRow): agent is AgentRow & { relay_generation: number } {
  return typeof agent.relay_generation === 'number' && (agent.directory_state ?? 'local') !== 'local';
}

function ownedBy(agent: AgentRow, identity: ThreadsTransportIdentity): boolean {
  return agent.account_id === identity.accountId && agent.origin === identity.origin;
}

const PAUSE_KINDS = new Set(['paused', 'device_auth', 'not_entitled', 'update_required', 'threads_disabled']);

export class AgentLifecycle {
  private readonly replaces = new Map<string, Promise<ReplaceOutcome>>();
  private revokesRunning = false;

  constructor(private readonly deps: AgentLifecycleDeps) {}

  private nowIso(offsetMs = 0): string {
    return new Date(this.deps.now().getTime() + offsetMs).toISOString();
  }

  private newOpId(prefix: string): string {
    return this.deps.newClientOpId?.() ?? `${prefix}:${randomUUID()}`;
  }

  private gate(): { ok: true; identity: ThreadsTransportIdentity } | { ok: false; reason: ThreadsWorkPauseReason } {
    return threadsWorkGate(this.deps.transport, {
      started: true, running: this.deps.isRunning(), killed: this.deps.isThreadsKilled(),
    });
  }

  /** A user action's agent: known, in the directory, of the signed-in account; else a fitting error. */
  private requireAgent(agentId: string): { agent: AgentRow & { relay_generation: number }; identity: ThreadsTransportIdentity } {
    const agent = this.deps.store.getAgentRow(agentId);
    if (!agent) throw new AgentNotFoundError(agentId);
    if (!isRegistered(agent)) throw new ConnectorError('conflict', THREADS_ACTION_COPY.notRegistered, { code: 'not_registered' });
    const gate = this.gate();
    if (!gate.ok) {
      throw new ConnectorError(gate.reason === 'signed_out' ? 'paused' : 'retryable', THREADS_ACTION_COPY.signedOut, { code: gate.reason });
    }
    if (!ownedBy(agent, gate.identity)) throw new ConnectorError('paused', THREADS_ACTION_COPY.signedOut, { code: 'other_account' });
    return { agent, identity: gate.identity };
  }

  // -------------------------------------------------------------------------
  // Replace
  // -------------------------------------------------------------------------

  /** A connection showed round-trip evidence: a swap target waiting for it is replaced now. */
  async onConnectionVerified(connectionId: string): Promise<ReplaceOutcome> {
    const row = this.deps.store.getConnectionRow(connectionId);
    if (!row || row.swap_state !== 'awaiting_verify') return { outcome: 'skipped' };
    return this.replace(connectionId);
  }

  /** Replace the agent's connection with swap target `n` through the directory. One run per target at a time. */
  replace(n: string): Promise<ReplaceOutcome> {
    const existing = this.replaces.get(n);
    if (existing) return existing;
    const run = this.runReplace(n)
      .catch((err: unknown): ReplaceOutcome => {
        this.deps.captureSeamError('threads-lifecycle', err, { errorKind: 'replace' });
        return { outcome: 'retry', code: 'unexpected', retryAfterMs: null };
      })
      .finally(() => this.replaces.delete(n));
    this.replaces.set(n, run);
    return run;
  }

  /**
   * Swaps a previous process (or a transient failure) left unfinished: every target in 'activating' or in one of
   * the old local steps is replaced through the directory; one still awaiting_verify whose connection verified is
   * advanced. Run at boot and periodically.
   */
  async resumePending(): Promise<ReplaceOutcome[]> {
    const out: ReplaceOutcome[] = [];
    for (const row of this.deps.store.listResumableSwaps()) {
      if (row.connect_state !== null || row.swap_state === null) continue;
      if (row.swap_state === 'awaiting_verify' && row.state !== 'verified') continue;
      if (!(THREADS_REPLACE_FROM as readonly string[]).includes(row.swap_state)) continue;
      out.push(await this.replace(row.id));
    }
    return out;
  }

  private async runReplace(n: string): Promise<ReplaceOutcome> {
    const { store, transport } = this.deps;
    const row = store.getConnectionRow(n);
    if (!row || row.swap_state === null || !(THREADS_REPLACE_FROM as readonly string[]).includes(row.swap_state)
      || row.remote_id === null) {
      return { outcome: 'skipped' };
    }
    const agent = store.getAgentRow(row.agent_id);
    if (!agent || !isRegistered(agent)) return { outcome: 'not_registered' };
    if (!(await store.beginThreadsReplace(n))) return { outcome: 'skipped' };
    const gate = this.gate();
    if (!gate.ok) return { outcome: 'retry', code: gate.reason, retryAfterMs: null };
    if (!ownedBy(agent, gate.identity)) return { outcome: 'retry', code: 'other_account', retryAfterMs: null };
    let generation: number | null = null;
    for (let attempt = 0; generation === null; attempt++) {
      try {
        const res = await transport.replaceAgent(agent.id, {
          clientOpId: replaceOpId(n), expectGeneration: swapBaseGenerationOf(row) ?? agent.relay_generation,
          newConnectionId: row.remote_id,
        }, pinnedTo(gate.identity));
        generation = res.generation;
      } catch (err) {
        const current = currentUnbound(row, err);
        if (current === null) return this.replaceFailure(row, err);
        // The agent's current connection must move onto agent threads first: keep n, bind the current one, retry.
        await store.noteThreadsReplaceWaiting(n, REPLACE_WAITING_FOR_BIND_COPY);
        if (attempt > 0 || !(await this.bindCurrent(agent, current, gate.identity))) {
          this.deps.logger.info('[persistent-agents] replace waits for the current connection to be bound', { agentId: agent.id });
          return { outcome: 'retry', code: CODE.connection_unavailable, retryAfterMs: null };
        }
      }
    }
    return this.installReplaced(row, generation);
  }

  /**
   * Bind the agent's current connection (relay id `relayConnectionId`) so a refused replace can go ahead. This
   * machine's own goes through the ConnectionBinder (its unknown pre-thread sends are settled first); an adopted
   * mirror is bound by the operation itself, under the clientOpId the owner's binder uses, so the two dedupe.
   * Returns true when it is bound now.
   */
  private async bindCurrent(agent: AgentRow & { relay_generation: number }, relayConnectionId: string, identity: ThreadsTransportIdentity): Promise<boolean> {
    const { store, transport } = this.deps;
    const cur = store.getCurrentConnection(agent.id);
    const local = cur !== null && cur.remote_id === relayConnectionId ? cur : null;
    if (local !== null && parseRemote(local.remote_json).directoryMirror !== true) {
      if (!this.deps.bindOwnConnections) return false;
      try {
        await this.deps.bindOwnConnections();
      } catch (err) {
        this.deps.logger.warn('[persistent-agents] binding before a replace failed', { agentId: agent.id, error: errorName(err) });
        return false;
      }
      return store.getConnectionRow(local.id)?.bind_state === 'bound';
    }
    try {
      const res = await transport.bindAgent(agent.id, {
        clientOpId: bindOpId(agent.id, relayConnectionId), expectGeneration: agent.relay_generation,
      }, pinnedTo(identity));
      await store.recordAgentGeneration(agent.id, res.generation);
      if (local !== null) await store.recordConnectionBindState(local.id, res.state === 'done' ? 'bound' : 'importing');
      return res.state === 'done';
    } catch (err) {
      if (isThreadsTransportError(err)) await this.noteConflictGeneration(agent.id, err);
      this.deps.logger.info('[persistent-agents] binding before a replace will be retried', {
        agentId: agent.id, error: isThreadsTransportError(err) ? err.code : errorName(err),
      });
      return false;
    }
  }

  /** The directory took swap target `n` as the agent's connection at `generation`: promote it here. */
  private async installReplaced(n: ConnectionRow, generation: number): Promise<ReplaceOutcome> {
    const { store } = this.deps;
    if (!(await store.activateThreadsReplace(n.id, generation))) {
      // Cancelled or disconnected here while the directory accepted: the feed brings the directory's state.
      this.deps.logger.warn('[persistent-agents] replace accepted after the local swap ended', { connectionId: n.id });
      await store.recordAgentGeneration(n.agent_id, generation);
      return { outcome: 'skipped' };
    }
    this.deps.logger.info('[persistent-agents] connection replaced through the directory', {
      agentId: n.agent_id, connectionId: n.id, generation,
    });
    return { outcome: 'replaced', generation };
  }

  private async replaceFailure(n: ConnectionRow, err: unknown): Promise<ReplaceOutcome> {
    if (!isThreadsTransportError(err)) {
      this.deps.captureSeamError('threads-lifecycle', err, { errorKind: 'replace' });
      return { outcome: 'retry', code: 'unexpected', retryAfterMs: null };
    }
    // A conflict that names n itself: the directory already took this replace (its answer was lost and the resume
    // fell outside the directory's memory of the clientOpId). n is the agent's connection: install it, never revoke.
    const conflict = err.detailsOf(CODE.generation_conflict);
    if (conflict && n.remote_id !== null && conflict.connectionId === n.remote_id) {
      const g = conflict.generation;
      const held = this.deps.store.getAgentRow(n.agent_id)?.relay_generation ?? 0;
      return this.installReplaced(n, typeof g === 'number' && Number.isSafeInteger(g) && g >= 0 ? g : held);
    }
    const lost = err.hasCode(CODE.generation_conflict) || err.hasCode(CODE.connection_unavailable)
      || err.kind === 'not_found' || err.kind === 'gone';
    if (!lost) return { outcome: 'retry', code: err.code, retryAfterMs: err.retryAfterMs };
    await this.noteConflictGeneration(n.agent_id, err);
    // Revoke only a candidate this call failed: one the feed promoted (or failed) meanwhile is not this call's.
    if (!(await this.deps.store.failSwap(n.id, REPLACE_LOST_COPY, { revokeNew: true, fromStates: ['activating'] }))) {
      return { outcome: 'skipped' };
    }
    try {
      await this.deps.revokeUnregistered(n.id);
    } catch (revokeErr) {
      // The remote revoke stays pending on the row; the protocol-1 revoke retries pick it up.
      this.deps.logger.warn('[persistent-agents] revoking the losing connection failed; it is retried', {
        connectionId: n.id, error: errorName(revokeErr),
      });
    }
    this.deps.logger.info('[persistent-agents] replace lost to another computer', { agentId: n.agent_id, connectionId: n.id, code: err.code });
    return { outcome: 'lost', code: err.code };
  }

  private async noteConflictGeneration(agentId: string, err: ThreadsTransportError): Promise<void> {
    const g = err.detailsOf(CODE.generation_conflict)?.generation;
    if (typeof g === 'number') await this.deps.store.recordAgentGeneration(agentId, g);
  }

  // -------------------------------------------------------------------------
  // Repair, probe, verify
  // -------------------------------------------------------------------------

  /** Re-pair the agent's current connection under a new generation. */
  async repair(agentId: string): Promise<ThreadsRepairResult> {
    const { agent, identity } = this.requireAgent(agentId);
    const cur = this.deps.store.getCurrentConnection(agentId);
    if (!cur) throw new AgentNotSendableError('no_connection');
    if (cur.state === 'revoked') throw new AgentNotSendableError('revoked');
    let res;
    try {
      res = await this.deps.transport.repairAgent(agentId, {
        clientOpId: this.newOpId('rep'), expectGeneration: agent.relay_generation,
      }, pinnedTo(identity));
    } catch (err) {
      if (isThreadsTransportError(err)) await this.noteConflictGeneration(agentId, err);
      throw threadsActionError(err);
    }
    await this.deps.store.recordThreadsRepair(cur.id, res.generation, this.nowIso(), agent.relay_generation);
    this.deps.logger.info('[persistent-agents] connection re-paired through the directory', { agentId, generation: res.generation });
    return { connectionId: cur.id, generation: res.generation, pairingCode: res.pairingCode, token: res.token ?? null };
  }

  /** Queue a probe to the agent's current connection; its pickup verifies the connection. */
  async probe(agentId: string): Promise<{ probeId: string; queuedAt: number }> {
    const { identity } = this.requireAgent(agentId);
    try {
      const res = await this.deps.transport.probeAgent(agentId, { clientOpId: this.newOpId('prb') }, pinnedTo(identity));
      return { probeId: res.probeId, queuedAt: res.queuedAt };
    } catch (err) {
      throw threadsActionError(err);
    }
  }

  /**
   * The connection's evidence as the directory last reported it, plus a probe for fresh round-trip evidence when
   * it is the agent's current connection (a swap target is not in the directory yet: its evidence comes from its
   * own mailbox until the replace).
   */
  async verify(connectionId: string): Promise<ThreadsVerifyResult> {
    const row = this.deps.store.getConnectionRow(connectionId);
    if (!row) throw new AgentNotFoundError(connectionId);
    if (row.state === 'revoked') throw new AgentNotSendableError('revoked');
    const probe = row.is_current === 1 ? await this.probe(row.agent_id) : null;
    const after = this.deps.store.getConnectionRow(connectionId) ?? row;
    return { connectionId, state: after.state, verifiedAt: after.verified_at, lastSeenAt: after.last_seen_at, probe };
  }

  // -------------------------------------------------------------------------
  // Disconnect
  // -------------------------------------------------------------------------

  /** Revoke here, then disconnect through the directory (retried durably while it does not land). */
  async disconnect(agentId: string): Promise<ThreadsDisconnectOutcome> {
    const { store } = this.deps;
    const agent = store.getAgentRow(agentId);
    if (!agent) throw new AgentNotFoundError(agentId);
    if (!isRegistered(agent)) throw new ConnectorError('conflict', THREADS_ACTION_COPY.notRegistered, { code: 'not_registered' });
    const swap = store.getSwapTarget(agentId);
    const res = await store.disconnectAgent(agentId);
    if (swap && swap.remote_id !== null) {
      // The disconnect failed the swap; its candidate was never the directory's: protocol-1 revoke.
      await this.deps.revokeUnregistered(swap.id).catch((err: unknown) => {
        this.deps.logger.warn('[persistent-agents] revoking the cancelled candidate failed; it is retried', { error: errorName(err) });
      });
    }
    const row = store.getConnectionRow(res.connectionId);
    let out: RelayDisconnectResult = row?.remote_revoke_state === 'done' ? DONE : PENDING;
    if (row && row.remote_revoke_state === 'pending') out = await this.relayDisconnect(row);
    this.deps.logger.info('[persistent-agents] disconnected through the directory', {
      agentId, remoteRevoke: out.remoteRevoke, superseded: out.supersededBy !== null,
    });
    return {
      connectionId: res.connectionId, remoteRevoke: out.remoteRevoke, supersededBy: out.supersededBy,
      offerForgetCredentialId: res.lastReference ? res.credentialId : null,
    };
  }

  /** Due directory disconnects that did not land yet. One run at a time. */
  async runRevokeRetries(): Promise<void> {
    if (this.revokesRunning) return;
    this.revokesRunning = true;
    try {
      for (const row of this.deps.store.listRelayRevokesDue(this.nowIso())) {
        try {
          await this.relayDisconnect(row);
        } catch (err) {
          this.deps.logger.warn('[persistent-agents] directory disconnect retry failed', { connectionId: row.id, error: errorName(err) });
        }
      }
    } finally {
      this.revokesRunning = false;
    }
  }

  private async relayDisconnect(row: ConnectionRow): Promise<RelayDisconnectResult> {
    const { store, transport } = this.deps;
    for (let attempt = 0; attempt < 2; attempt++) {
      const agent = store.getAgentRow(row.agent_id);
      if (!agent || !isRegistered(agent)) return PENDING;
      const gate = this.gate();
      if (!gate.ok || !ownedBy(agent, gate.identity)) {
        await store.recordRemoteRevoke(row.id, {
          ok: false, error: THREADS_ACTION_COPY.signedOut, nextAt: this.nowIso(REVOKE_PAUSED_RETRY_MS), countAttempt: false,
        });
        return PENDING;
      }
      try {
        const res = await transport.disconnectAgent(agent.id, {
          clientOpId: disconnectOpId(row.id, agent.relay_generation), expectGeneration: agent.relay_generation,
        }, pinnedTo(gate.identity));
        await store.recordAgentGeneration(agent.id, res.generation);
        await store.recordRemoteRevoke(row.id, { ok: true });
        return DONE;
      } catch (err) {
        if (!isThreadsTransportError(err)) {
          this.deps.captureSeamError('threads-lifecycle', err, { errorKind: 'disconnect' });
          await this.recordRevokeFailure(row, THREADS_ACTION_COPY.failed, null);
          return PENDING;
        }
        const conflict = err.detailsOf(CODE.generation_conflict);
        if (conflict) {
          await this.noteConflictGeneration(agent.id, err);
          if (conflict.connectionId === row.remote_id && attempt === 0) continue;
          if (conflict.connectionId !== row.remote_id) {
            // The directory already retired this connection (replaced or disconnected elsewhere).
            await store.recordRemoteRevoke(row.id, { ok: true });
            if (conflict.connectionId === null || conflict.connectionId === undefined) return DONE;
            this.deps.logger.info('[persistent-agents] disconnect superseded: another computer replaced the connection first', {
              agentId: agent.id, connectionId: row.id,
            });
            return {
              remoteRevoke: 'done',
              supersededBy: { connectionId: conflict.connectionId, message: THREADS_ACTION_COPY.generationConflict },
            };
          }
        }
        if (err.kind === 'not_found' || err.kind === 'gone') {
          await store.recordRemoteRevoke(row.id, { ok: true });
          return DONE;
        }
        if (PAUSE_KINDS.has(err.kind)) {
          await store.recordRemoteRevoke(row.id, {
            ok: false, error: threadsActionError(err).message, nextAt: this.nowIso(REVOKE_PAUSED_RETRY_MS), countAttempt: false,
          });
          return PENDING;
        }
        await this.recordRevokeFailure(row, threadsActionError(err).message, err.retryAfterMs);
        return PENDING;
      }
    }
    return PENDING;
  }

  private async recordRevokeFailure(row: ConnectionRow, message: string, retryAfterMs: number | null): Promise<void> {
    const attempts = this.deps.store.getConnectionRow(row.id)?.remote_revoke_attempts ?? 0;
    const nextAt = attempts + 1 >= REVOKE_MAX_ATTEMPTS
      ? null
      : this.nowIso(Math.max(REVOKE_BACKOFF_MS[Math.min(attempts, REVOKE_BACKOFF_MS.length - 1)], retryAfterMs ?? 0));
    await this.deps.store.recordRemoteRevoke(row.id, { ok: false, error: message, nextAt });
  }
}
