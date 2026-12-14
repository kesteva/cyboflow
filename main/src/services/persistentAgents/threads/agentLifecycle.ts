/**
 * AgentLifecycle — every user action on an agent's connection, run inline against the account directory: connect,
 * reconnect, new pairing code (repair), test message (probe) and disconnect. The directory is the authority on an
 * agent's connection; the local rows are a cache written only from its answers (and from the feed), so nothing here
 * leaves a half-finished state that only this computer can see, and every action works the same from any computer of
 * the account, whichever one created the agent.
 *
 * Each action first checks the threads work gate (signed in, threads available): closed, the action fails and
 * nothing is sent. Every directory call (register, bind, replace, repair, probe, disconnect) is retried a bounded
 * number of times, after a short backoff (the server's retry-after when it gave one), with the SAME clientOpId, so a
 * repeat is idempotent in the directory; an action stops starting new attempts once LIFECYCLE_ACTION_DEADLINE_MS has
 * passed. A step that failed without any attempt the directory may have taken is a definite refusal. Every
 * operation on an existing agent names the generation this computer holds (persistent_agents.relay_generation); the
 * directory refuses a stale one (generation_conflict) and the answer's generation is recorded.
 *
 * - Connect: create the connection (the connector's v1 create), register the agent over it, bind it; the pairing
 *   payload is returned only once the bind is done (null when it did not finish, by the deadline or otherwise: the
 *   agent stays in the directory unbound, the binder finishes it, and the pairing card offers a new code). A
 *   registration the directory refused (or never received) revokes the new connection and removes the local rows;
 *   one that could not be confirmed removes the local rows only (if the directory did take it, the feed brings the
 *   agent back).
 * - Reconnect: only for an agent whose current connection is revoked or absent ("New pairing code" re-pairs a live
 *   one). Create a connection, then replace at once; a definite refusal revokes the new connection. An agent the
 *   directory does not know is registered over the new connection and bound instead (refused for an agent stamped
 *   with another account).
 * - Repair: the same connection re-pairs under a new generation; the code comes back once.
 * - Probe: the manual test message; its pickup verifies the connection (the feed reports it).
 * - Disconnect: the directory's disconnect, awaited; the local row is revoked only once the directory accepted (or
 *   says it was already disconnected). A conflict naming the same connection (re-paired elsewhere) is retried once
 *   at the new generation; one naming another connection means another computer replaced it first: the agent is
 *   still connected through that one, and the action fails saying so. An agent the directory does not know has its
 *   unclaimed connection revoked over v1.
 *
 * The directory holds Bridge connections only: a native connection (none ships yet) is created and replaced on this
 * computer alone.
 */
import { randomUUID } from 'node:crypto';
import type { LoggerLike } from '../../../orchestrator/types';
import type { PersistentAgentStore } from '../../../orchestrator/persistentAgents/persistentAgentStore';
import { isDirectoryAgent, type AgentRow, type ConnectionRow } from '../../../orchestrator/persistentAgents/rows';
import type { DisconnectOutcome } from '../../../orchestrator/persistentAgentsBridge';
import type {
  ConnectInput, ConnectResultData, PairingPayload, SwitchConnectionInput,
} from '../../../../../shared/types/persistentAgents';
import type { AgentOperationAccepted, DirectoryAgentView } from '../../../../../shared/types/relayProtocol';
import { AgentNotFoundError, AgentNotSendableError } from '../errors';
import { ConnectorError } from '../connectorErrors';
import type { ConnectionService, DetachedConnection } from '../connectionService';
import {
  THREADS_ERROR_CODES as CODE,
  isThreadsTransportError,
  type ThreadsFailureKind,
  type ThreadsTransport,
  type ThreadsTransportIdentity,
} from '../threadsContract';
import { THREADS_ACTION_COPY, threadsActionError } from './threadsErrors';
import { bindOpId } from './connectionBinder';
import { registrationOpId } from './directorySync';
import { errorName, pinnedTo, storeIdentity, threadsWorkGate } from './threadsWork';

export type AgentLifecycleStore = Pick<
  PersistentAgentStore,
  | 'getAgentRow' | 'getConnectionRow' | 'getCurrentConnection' | 'recordAgentGeneration' | 'recordThreadsRepair'
  | 'recordDisconnected' | 'installConnection' | 'markAgentRegistered' | 'recordConnectionBindState'
>;

export type AgentLifecycleConnections = Pick<
  ConnectionService,
  | 'createAgentConnection' | 'discardCreatedAgent' | 'createDetachedConnection' | 'discardDetached'
  | 'revokeUnclaimed' | 'rememberPairing'
>;

export interface AgentLifecycleDeps {
  store: AgentLifecycleStore;
  transport: ThreadsTransport;
  connections: AgentLifecycleConnections;
  isRunning(): boolean;
  isThreadsKilled(): boolean;
  now(): Date;
  logger: LoggerLike;
  captureSeamError: (seam: string, err: unknown, tags?: Record<string, string>) => void;
  /** An agent entered the directory or took a new connection: the feed's and the outbox's cue. */
  onChanged?: (agentId: string) => void;
  /** Mints the clientOpId of a repair, a probe or a replace (default: a random one). */
  newClientOpId?: () => string;
  /** Between two calls of a bind still running (default: a real timer). */
  sleep?: (ms: number) => Promise<void>;
}

/** How many more times a repeatable step is tried after its first attempt. */
export const LIFECYCLE_STEP_RETRIES = 2;
/** The wait before the first repeat of a step (doubled for the next), unless the server named its own retry-after. */
export const LIFECYCLE_STEP_BACKOFF_MS = 500;
/** No wait between two attempts is longer than this, whatever retry-after the server named. */
export const LIFECYCLE_STEP_BACKOFF_CAP_MS = 3_000;
/**
 * A user action starts no new attempt (a repeat, a bind poll) after this long; a request already sent still finishes
 * (its own timeout bounds it). Connect then answers as a bind that did not finish.
 */
export const LIFECYCLE_ACTION_DEADLINE_MS = 45_000;
/** How many times a bind still running is asked again before the action stops waiting for it. */
export const BIND_POLLS = 3;
export const BIND_POLL_MS = 500;

export interface ThreadsRepairResult {
  /** The local connection re-paired. */
  connectionId: string;
  generation: number;
  /** Shown once. */
  pairingCode: string;
  /** relay-http only; shown once. */
  token: string | null;
}

/** The clientOpId of a disconnect of connection row `c` at generation `g` (stable per attempt at that generation). */
export function disconnectOpId(c: string, g: number): string {
  return `dis:${c}:${g}`.slice(0, 128);
}

/** A repeatable step's end: its answer, a definite refusal, or giving up after attempts the directory may have taken. */
type StepEnd<T> = { done: T; afterAmbiguous: boolean } | { refused: unknown } | { gaveUp: unknown };

/** Failures a repeat may fix (the directory may also have acted on the attempt: a lost answer). */
const REPEAT_KINDS: ReadonlySet<ThreadsFailureKind> = new Set<ThreadsFailureKind>([
  'network', 'server_error', 'bad_response', 'unavailable',
]);

function repeats(err: unknown): boolean {
  return !isThreadsTransportError(err) || REPEAT_KINDS.has(err.kind);
}

/** The wait before repeat number `n` (1-based) after `err`. */
function backoffMs(err: unknown, n: number): number {
  const named = isThreadsTransportError(err) ? err.retryAfterMs : null;
  return Math.min(named ?? LIFECYCLE_STEP_BACKOFF_MS * 2 ** (n - 1), LIFECYCLE_STEP_BACKOFF_CAP_MS);
}

function isRegistered(agent: AgentRow): agent is AgentRow & { relay_generation: number } {
  return isDirectoryAgent(agent);
}

function ownedBy(agent: AgentRow, identity: ThreadsTransportIdentity): boolean {
  return agent.account_id === identity.accountId && agent.origin === identity.origin;
}

export class AgentLifecycle {
  constructor(private readonly deps: AgentLifecycleDeps) {}

  private nowIso(): string {
    return this.deps.now().toISOString();
  }

  private nowMs(): number {
    return this.deps.now().getTime();
  }

  /** The moment an action that starts now stops starting new attempts. */
  private deadline(): number {
    return this.nowMs() + LIFECYCLE_ACTION_DEADLINE_MS;
  }

  /**
   * The first attempt plus up to LIFECYCLE_STEP_RETRIES more, each after a backoff and only while `deadlineMs` is
   * ahead. Ends with the answer; or 'refused' when no attempt can have been taken by the directory (a refusal, or
   * failures before anything reached it); or 'gaveUp' when one may have been (a refusal after such an attempt says
   * nothing about that attempt).
   */
  private async repeatable<T>(attempt: () => Promise<T>, deadlineMs: number): Promise<StepEnd<T>> {
    let ambiguous = false;
    let last: unknown = null;
    for (let i = 0; i <= LIFECYCLE_STEP_RETRIES; i++) {
      if (i > 0) {
        const wait = backoffMs(last, i);
        if (this.nowMs() + wait >= deadlineMs) break;
        await this.sleep(wait);
      }
      try {
        return { done: await attempt(), afterAmbiguous: ambiguous };
      } catch (err) {
        last = err;
        if (!repeats(err)) return ambiguous ? { gaveUp: err } : { refused: err };
        if (!isThreadsTransportError(err) || err.maybeReachedServer) ambiguous = true;
      }
    }
    return ambiguous ? { gaveUp: last } : { refused: last };
  }

  private newOpId(prefix: string): string {
    return this.deps.newClientOpId?.() ?? `${prefix}:${randomUUID()}`;
  }

  private sleep(ms: number): Promise<void> {
    if (this.deps.sleep) return this.deps.sleep(ms);
    return new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      (t as { unref?: () => void }).unref?.();
    });
  }

  private changed(agentId: string): void {
    try {
      this.deps.onChanged?.(agentId);
    } catch (err) {
      this.deps.logger.warn('[persistent-agents] lifecycle listener threw', { error: errorName(err) });
    }
  }

  /** The identity an action runs under, or the refusal when the threads work gate is closed. */
  private requireIdentity(): ThreadsTransportIdentity {
    const gate = threadsWorkGate(this.deps.transport, {
      started: true, running: this.deps.isRunning(), killed: this.deps.isThreadsKilled(),
    });
    if (!gate.ok) {
      throw new ConnectorError(gate.reason === 'signed_out' ? 'paused' : 'retryable', THREADS_ACTION_COPY.signedOut, { code: gate.reason });
    }
    return gate.identity;
  }

  /** A user action's agent: known, in the directory, of the signed-in account; else a fitting error. */
  private requireAgent(agentId: string): { agent: AgentRow & { relay_generation: number }; identity: ThreadsTransportIdentity } {
    const agent = this.deps.store.getAgentRow(agentId);
    if (!agent) throw new AgentNotFoundError(agentId);
    if (!isRegistered(agent)) throw new ConnectorError('conflict', THREADS_ACTION_COPY.notRegistered, { code: 'not_registered' });
    const identity = this.requireIdentity();
    if (!ownedBy(agent, identity)) throw new ConnectorError('paused', THREADS_ACTION_COPY.signedOut, { code: 'other_account' });
    return { agent, identity };
  }

  private async noteConflictGeneration(agentId: string, err: unknown): Promise<void> {
    if (!isThreadsTransportError(err)) return;
    const g = err.detailsOf(CODE.generation_conflict)?.generation;
    if (typeof g === 'number') await this.deps.store.recordAgentGeneration(agentId, g);
  }

  // -------------------------------------------------------------------------
  // Connect
  // -------------------------------------------------------------------------

  /** Connect a new agent: create, register, bind, all awaited (see the class doc). */
  async connect(input: ConnectInput): Promise<ConnectResultData> {
    const identity = this.requireIdentity();
    const deadline = this.deadline();
    const created = await this.deps.connections.createAgentConnection(input, storeIdentity(identity));
    // The account directory holds Bridge connections only: a native connection stays this computer's.
    if (input.connection.kind !== 'bridge') return { agentId: created.agentId, connectionId: created.connectionId, pairing: created.pairing };
    const reg = await this.repeatable(() => this.deps.transport.registerAgent({
      agentId: created.agentId,
      clientOpId: registrationOpId(created.agentId, created.relayConnectionId),
      handle: created.handle,
      name: created.displayName,
      vendor: created.vendor,
      connectionId: created.relayConnectionId,
    }, pinnedTo(identity)), deadline);
    if (!('done' in reg)) {
      const refused = 'refused' in reg;
      // Refused: the directory never took the connection, so it goes. Not confirmed: the directory may hold the agent
      // on it (the feed brings it back then), so only the local rows go.
      await this.deps.connections.discardCreatedAgent(created, { revoke: refused });
      const err = refused ? reg.refused : reg.gaveUp;
      this.deps.logger.warn('[persistent-agents] agent registration failed', {
        agentId: created.agentId, refused, error: isThreadsTransportError(err) ? err.code : errorName(err),
      });
      throw threadsActionError(err);
    }
    const view = reg.done.agent;
    await this.deps.store.markAgentRegistered(storeIdentity(identity), created.agentId, view);
    this.changed(created.agentId);
    const bound = await this.bind(identity, created.agentId, created.connectionId, created.relayConnectionId, view.generation, deadline);
    this.deps.logger.info('[persistent-agents] agent connected', { agentId: created.agentId, bound });
    return this.answer(created.agentId, created.connectionId, created.relayConnectionId, view.generation, bound ? created.pairing : null);
  }

  /**
   * Bind the agent's current connection (relay id `relayConnectionId`), asking again while the directory says the
   * bind is still running. Returns true once it is done; false when it did not finish by `deadlineMs` (the binder
   * finishes it).
   */
  private async bind(
    identity: ThreadsTransportIdentity, agentId: string, connectionId: string, relayConnectionId: string, generation: number,
    deadlineMs: number,
  ): Promise<boolean> {
    for (let poll = 0; poll < BIND_POLLS; poll++) {
      if (poll > 0) {
        if (this.nowMs() + BIND_POLL_MS >= deadlineMs) break;
        await this.sleep(BIND_POLL_MS);
      } else if (this.nowMs() >= deadlineMs) {
        break;
      }
      const end = await this.repeatable(() => this.deps.transport.bindAgent(agentId, {
        clientOpId: bindOpId(agentId, relayConnectionId), expectGeneration: generation,
      }, pinnedTo(identity)), deadlineMs);
      if (!('done' in end)) {
        const err = 'refused' in end ? end.refused : end.gaveUp;
        await this.noteConflictGeneration(agentId, err);
        this.deps.logger.info('[persistent-agents] bind not finished; it is finished later', {
          agentId, error: isThreadsTransportError(err) ? err.code : errorName(err),
        });
        return false;
      }
      const res: AgentOperationAccepted = end.done;
      await this.deps.store.recordAgentGeneration(agentId, res.generation);
      const state = res.state === 'done' ? 'bound' : 'importing';
      await this.deps.store.recordConnectionBindState(connectionId, state);
      if (state === 'bound') {
        this.changed(agentId);
        return true;
      }
    }
    return false;
  }

  /**
   * The result of a connect or reconnect: the payload remembered (keyed by the relay connection, for the generation
   * it was issued under) and returned.
   */
  private answer(
    agentId: string, connectionId: string, relayConnectionId: string, generation: number, pairing: PairingPayload | null,
  ): ConnectResultData {
    const payload = pairing === null ? null : { ...pairing, connectionId };
    this.deps.connections.rememberPairing(relayConnectionId, generation, payload);
    return { agentId, connectionId, pairing: payload };
  }

  // -------------------------------------------------------------------------
  // Reconnect
  // -------------------------------------------------------------------------

  /** Reconnect an agent whose connection is revoked or absent (see the class doc). */
  async reconnect(input: SwitchConnectionInput): Promise<ConnectResultData> {
    const agent = this.deps.store.getAgentRow(input.agentId);
    if (!agent) throw new AgentNotFoundError(input.agentId);
    if (agent.archived_at !== null) throw new AgentNotSendableError('archived');
    const cur = this.deps.store.getCurrentConnection(agent.id);
    // A live connection is re-paired with a new pairing code, never replaced: the view this computer holds says the
    // agent is connected (another computer reconnected it since the user asked).
    if (cur !== null && cur.state !== 'revoked') {
      throw new ConnectorError('conflict', THREADS_ACTION_COPY.generationConflict, { code: CODE.generation_conflict });
    }
    const identity = this.requireIdentity();
    if (input.connection.kind !== 'bridge') {
      // The account directory holds Bridge connections only: a native one becomes this computer's current connection.
      const d = await this.deps.connections.createDetachedConnection(agent, input.connection);
      const { connectionId } = await this.install(agent.id, d, null, null);
      return { agentId: agent.id, connectionId, pairing: d.outcome.pairing };
    }
    const deadline = this.deadline();
    if (isRegistered(agent)) {
      if (!ownedBy(agent, identity)) throw new ConnectorError('paused', THREADS_ACTION_COPY.signedOut, { code: 'other_account' });
      return this.replace(identity, agent, input, deadline);
    }
    // An agent stamped with another account is never registered under this one.
    if ((agent.account_id !== null || agent.origin !== null) && !ownedBy(agent, identity)) {
      throw new ConnectorError('paused', THREADS_ACTION_COPY.signedOut, { code: 'other_account' });
    }
    return this.registerOver(identity, agent, input, deadline);
  }

  /** A registered agent: a new connection, then the directory's replace at once. */
  private async replace(
    identity: ThreadsTransportIdentity, agent: AgentRow & { relay_generation: number }, input: SwitchConnectionInput,
    deadline: number,
  ): Promise<ConnectResultData> {
    const d = await this.deps.connections.createDetachedConnection(agent, input.connection);
    const clientOpId = this.newOpId('rpl');
    const rep = await this.repeatable(() => this.deps.transport.replaceAgent(agent.id, {
      clientOpId, expectGeneration: agent.relay_generation, newConnectionId: d.relayConnectionId,
    }, pinnedTo(identity)), deadline);
    if (!('done' in rep)) {
      const refused = 'refused' in rep;
      const err = refused ? rep.refused : rep.gaveUp;
      await this.noteConflictGeneration(agent.id, err);
      // Revoked only after a definite refusal (or when no attempt reached the directory): after an attempt the
      // directory may have taken, the replace onto this connection may be running, and the feed shows what happened.
      if (refused) await this.deps.connections.discardDetached(d);
      this.deps.logger.info('[persistent-agents] reconnect refused', {
        agentId: agent.id, refused, error: isThreadsTransportError(err) ? err.code : errorName(err),
      });
      throw threadsActionError(err);
    }
    const res = rep.done;
    const { connectionId } = await this.install(agent.id, d, res.generation, res.state === 'done' ? 'bound' : 'importing');
    this.changed(agent.id);
    this.deps.logger.info('[persistent-agents] agent reconnected', { agentId: agent.id, generation: res.generation });
    return this.answer(agent.id, connectionId, d.relayConnectionId, res.generation, d.outcome.pairing);
  }

  /** An agent the directory does not know: registered over the new connection, then bound. */
  private async registerOver(
    identity: ThreadsTransportIdentity, agent: AgentRow, input: SwitchConnectionInput, deadline: number,
  ): Promise<ConnectResultData> {
    const d = await this.deps.connections.createDetachedConnection(agent, input.connection);
    const reg = await this.repeatable(() => this.deps.transport.registerAgent({
      agentId: agent.id,
      clientOpId: registrationOpId(agent.id, d.relayConnectionId),
      handle: agent.handle,
      name: agent.display_name,
      vendor: agent.vendor,
      connectionId: d.relayConnectionId,
    }, pinnedTo(identity)), deadline);
    if (!('done' in reg)) {
      const refused = 'refused' in reg;
      if (refused) await this.deps.connections.discardDetached(d);
      throw threadsActionError(refused ? reg.refused : reg.gaveUp);
    }
    const view: DirectoryAgentView = reg.done.agent;
    const { connectionId } = await this.install(agent.id, d, view.generation, null);
    await this.deps.store.markAgentRegistered(storeIdentity(identity), agent.id, view);
    this.changed(agent.id);
    const bound = await this.bind(identity, agent.id, connectionId, d.relayConnectionId, view.generation, deadline);
    this.deps.logger.info('[persistent-agents] agent reconnected and registered', { agentId: agent.id, bound });
    return this.answer(agent.id, connectionId, d.relayConnectionId, view.generation, bound ? d.outcome.pairing : null);
  }

  private install(
    agentId: string, d: DetachedConnection, generation: number | null, bindState: 'bound' | 'importing' | null,
  ): Promise<{ connectionId: string }> {
    return this.deps.store.installConnection(agentId, {
      connectionId: d.connectionId, row: d.row, outcome: d.outcome, generation, bindState,
    });
  }

  // -------------------------------------------------------------------------
  // Repair, probe
  // -------------------------------------------------------------------------

  /** Re-pair the agent's current connection under a new generation. */
  async repair(agentId: string): Promise<ThreadsRepairResult> {
    const { agent, identity } = this.requireAgent(agentId);
    const cur = this.deps.store.getCurrentConnection(agentId);
    if (!cur) throw new AgentNotSendableError('no_connection');
    if (cur.state === 'revoked') throw new AgentNotSendableError('revoked');
    // One clientOpId for this user action: a repeat after a lost answer or a 503 (the repair still running) is the
    // same repair, and one already finished answers with fresh credentials.
    const clientOpId = this.newOpId('rep');
    const end = await this.repeatable(() => this.deps.transport.repairAgent(agentId, {
      clientOpId, expectGeneration: agent.relay_generation,
    }, pinnedTo(identity)), this.deadline());
    if (!('done' in end)) {
      const err = 'refused' in end ? end.refused : end.gaveUp;
      await this.noteConflictGeneration(agentId, err);
      throw threadsActionError(err);
    }
    const res = end.done;
    await this.deps.store.recordThreadsRepair(cur.id, res.generation, this.nowIso());
    this.deps.logger.info('[persistent-agents] connection re-paired through the directory', { agentId, generation: res.generation });
    return { connectionId: cur.id, generation: res.generation, pairingCode: res.pairingCode, token: res.token ?? null };
  }

  /** Queue the manual test message to the agent's current connection; its pickup verifies the connection. */
  async probe(agentId: string): Promise<{ probeId: string; queuedAt: number }> {
    const { identity } = this.requireAgent(agentId);
    const clientOpId = this.newOpId('prb');
    const end = await this.repeatable(
      () => this.deps.transport.probeAgent(agentId, { clientOpId }, pinnedTo(identity)), this.deadline(),
    );
    if (!('done' in end)) throw threadsActionError('refused' in end ? end.refused : end.gaveUp);
    return { probeId: end.done.probeId, queuedAt: end.done.queuedAt };
  }

  // -------------------------------------------------------------------------
  // Disconnect
  // -------------------------------------------------------------------------

  /** Disconnect the agent's current connection, awaited (see the class doc). */
  async disconnect(agentId: string): Promise<DisconnectOutcome> {
    const agent = this.deps.store.getAgentRow(agentId);
    if (!agent) throw new AgentNotFoundError(agentId);
    const cur = this.deps.store.getCurrentConnection(agentId);
    if (!cur) throw new AgentNotSendableError('no_connection');
    if (!isRegistered(agent)) {
      this.requireIdentity();
      await this.deps.connections.revokeUnclaimed(cur.id);
      return this.disconnected(agentId, cur, null);
    }
    const { identity } = this.requireAgent(agentId);
    const deadline = this.deadline();
    let generation = agent.relay_generation;
    for (let attempt = 0; attempt < 2; attempt++) {
      const opId = disconnectOpId(cur.id, generation);
      const expectGeneration = generation;
      const end = await this.repeatable(() => this.deps.transport.disconnectAgent(agentId, {
        clientOpId: opId, expectGeneration,
      }, pinnedTo(identity)), deadline);
      if ('done' in end) return await this.disconnected(agentId, cur, end.done.generation);
      const err = 'refused' in end ? end.refused : end.gaveUp;
      const conflict = isThreadsTransportError(err) ? err.detailsOf(CODE.generation_conflict) : null;
      if (conflict) {
        await this.noteConflictGeneration(agentId, err);
        const g = conflict.generation;
        // Re-paired elsewhere: the user meant to disconnect this connection; once more at the new generation.
        if (conflict.connectionId === cur.remote_id && attempt === 0 && typeof g === 'number') {
          generation = g;
          continue;
        }
        // Already disconnected elsewhere: done.
        if (conflict.connectionId === null || conflict.connectionId === undefined) {
          return await this.disconnected(agentId, cur, typeof g === 'number' ? g : null);
        }
        // Replaced elsewhere first: the agent is still connected, through a connection the user has not seen.
        if (conflict.connectionId !== cur.remote_id) {
          this.deps.logger.info('[persistent-agents] disconnect superseded: another computer replaced the connection first', { agentId });
          throw new ConnectorError('conflict', THREADS_ACTION_COPY.generationConflict, { code: CODE.generation_conflict });
        }
      }
      if (isThreadsTransportError(err) && (err.kind === 'not_found' || err.kind === 'gone')) {
        return await this.disconnected(agentId, cur, null);
      }
      throw threadsActionError(err);
    }
    throw new ConnectorError('conflict', THREADS_ACTION_COPY.generationConflict, { code: CODE.generation_conflict });
  }

  private async disconnected(agentId: string, cur: ConnectionRow, generation: number | null): Promise<DisconnectOutcome> {
    const res = await this.deps.store.recordDisconnected(agentId, cur.id, generation);
    this.deps.logger.info('[persistent-agents] disconnected', { agentId });
    return { connectionId: res.connectionId, offerForgetCredentialId: res.lastReference ? res.credentialId : null };
  }
}
