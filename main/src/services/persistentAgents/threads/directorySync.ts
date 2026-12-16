/**
 * DirectorySync — puts this machine's agents in the account directory, and renames them (name and handle).
 *
 * Registration (POST /agents) creates the agent's directory entry and its home thread on cyboflow cloud. It never
 * fails on a handle: when the requested handle is taken in the account, the directory stores the agent under a
 * provisional `<handle>-<4 hex>` and flags the conflict. The agent is registered either way (its home thread
 * exists and posting works); the conflict is kept on the row (the directory's handle in relay_handle,
 * directory_state 'handle_conflict') and the user resolves it by renaming. Nothing is renamed on its own: a
 * local handle is the agent's cf/<handle>/ branch prefix.
 *
 * Registration does not bind the connection (the cut-over moves the connection onto threads separately).
 *
 * A new agent is registered inline by its connect (AgentLifecycle.connect, under registrationOpId).
 * - registerPending() registers every local agent of the signed-in account that the directory does not know yet,
 *   one at a time: what a connect interrupted between its create and its registration left. It runs at start and
 *   again on sign-in; one run at a time, a call during a run causes exactly one more run. Agents of another account are never registered. The request is
 *   named by a clientOpId derived from the agent and its connection, so a repeat after a lost response gets the
 *   original answer.
 * - A refusal (the connection cannot be used) ends that connect as F1 does: the new relay connection is revoked (the
 *   v1 revoke of an unclaimed connection, best effort) and the agent's local rows are removed, so nothing is left
 *   that only this computer can see; the run moves on to the next agent. A transient failure ends the run (the next
 *   trigger retries with the same clientOpId).
 * - renameAgent() renames an agent's name, handle, or both. It checks them and that no other agent on this
 *   machine uses the handle, sends what changed to the directory in one request (PATCH /agents/:id; a handle
 *   taken there is refused as HandleTakenError and nothing is renamed), then writes both on this machine.
 *   An agent never registered is renamed on this machine only; its registration then asks for the new name and
 *   handle. The handle of an agent whose account handle only clashes with another agent on this machine (a local
 *   placeholder) is also renamed here only: the account's handle is fine on every other computer, so renaming it
 *   there would be wrong. Its name still goes to the directory.
 * - An agent renamed while its registration was in flight is registered under the old name. The new name is kept
 *   as owed to the directory (the feed does not take the directory's older name over it) and sent once the
 *   registration answered; if sending fails it stays owed and the next run sends it.
 *
 * Every call is pinned to the identity read when the work started, and a result that comes back after another
 * identity signed in is dropped.
 */
import { randomUUID } from 'node:crypto';
import type { RenameAgentOutcome } from '../../../../../shared/types/persistentAgents';
import type { DirectoryAgentView } from '../../../../../shared/types/relayProtocol';
import type { LoggerLike } from '../../../orchestrator/types';
import { agentRegistration } from '../../../orchestrator/persistentAgents/rows';
import {
  checkAgentRename, type AgentToRegister, type PersistentAgentStore,
} from '../../../orchestrator/persistentAgents/persistentAgentStore';
import { AgentNotFoundError, HandleTakenError } from '../errors';
import { ConnectorError } from '../connectorErrors';
import type { ConnectionService } from '../connectionService';
import {
  THREADS_ERROR_CODES as CODE,
  isThreadsTransportError,
  type ThreadsTransport,
  type ThreadsTransportIdentity,
} from '../threadsContract';
import { THREADS_ACTION_COPY, threadsActionError } from './threadsErrors';
import {
  errorName,
  pinnedTo,
  stillSignedInAs,
  storeIdentity,
  threadsWorkGate,
  type ThreadsWorkPauseReason,
} from './threadsWork';

export type DirectorySyncStore = Pick<
  PersistentAgentStore,
  'listAgentsToRegister' | 'markAgentRegistered' | 'abortConnectionCreate' | 'renameAgent'
  | 'getAgentRow' | 'isHandleTakenLocally' | 'listAgentsOwingDirectoryName' | 'clearDirectoryNameOwed'
>;

export interface DirectorySyncDeps {
  store: DirectorySyncStore;
  transport: ThreadsTransport;
  /** The v1 revoke of a connection the directory refused to take. */
  connections: Pick<ConnectionService, 'revokeUnclaimed'>;
  isRunning(): boolean;
  isThreadsKilled(): boolean;
  logger: LoggerLike;
  captureSeamError: (seam: string, err: unknown, tags?: Record<string, string>) => void;
  /** After an agent was registered (the feed's cue to pick up its home thread). */
  onRegistered?: (agentId: string) => void;
  /** Mints the clientOpId of a rename (default: a random one). */
  newClientOpId?: () => string;
}

export type DirectoryRunResult =
  | {
    outcome: 'done';
    /** Registered by this run (a provisional handle included). */
    registered: string[];
    /** Registered under a provisional handle: the user has to rename them. */
    conflicts: string[];
    /** Refused by the directory (their connection revoked and their local rows removed). */
    refused: string[];
  }
  | { outcome: 'paused'; reason: ThreadsWorkPauseReason }
  | { outcome: 'failed'; code: string; retryAfterMs: number | null };

/** The clientOpId of an agent's registration over one connection (stable, so a repeat dedupes). */
export function registrationOpId(agentId: string, relayConnectionId: string): string {
  return `reg:${agentId}:${relayConnectionId}`.slice(0, 128);
}

type RegisterOne =
  | { kind: 'registered'; conflict: boolean }
  | { kind: 'refused' }
  | { kind: 'stop'; result: Exclude<DirectoryRunResult, { outcome: 'done' }> };

export class DirectorySync {
  private running: Promise<DirectoryRunResult> | null = null;
  private rerun = false;

  constructor(private readonly deps: DirectorySyncDeps) {}

  /** Register every local agent of the signed-in account the directory does not know yet. */
  registerPending(): Promise<DirectoryRunResult> {
    if (this.running) {
      this.rerun = true;
      return this.running;
    }
    const run = (async (): Promise<DirectoryRunResult> => {
      let result: DirectoryRunResult;
      do {
        this.rerun = false;
        result = await this.runOnce();
      } while (this.rerun && result.outcome === 'done');
      return result;
    })().finally(() => {
      this.running = null;
    });
    this.running = run;
    return run;
  }

  private async runOnce(): Promise<DirectoryRunResult> {
    const gate = this.gate();
    if (!gate.ok) return { outcome: 'paused', reason: gate.reason };
    const identity = gate.identity;
    const registered: string[] = [];
    const conflicts: string[] = [];
    const refused: string[] = [];
    // An agent whose owed name was tried right after its registration is not tried again in the same run.
    const triedName = new Set<string>();
    for (const agent of this.deps.store.listAgentsToRegister(storeIdentity(identity))) {
      const r = await this.registerOne(identity, agent);
      if (r.kind === 'stop') return r.result;
      triedName.add(agent.agentId);
      if (r.kind === 'refused') refused.push(agent.agentId);
      else {
        registered.push(agent.agentId);
        if (r.conflict) conflicts.push(agent.agentId);
      }
    }
    // Names given here that an earlier run could not send.
    for (const agentId of this.deps.store.listAgentsOwingDirectoryName(storeIdentity(identity))) {
      if (triedName.has(agentId)) continue;
      if (!stillSignedInAs(this.deps.transport, identity)) return { outcome: 'paused', reason: 'identity_changed' };
      await this.sendOwedName(identity, agentId, null);
    }
    return { outcome: 'done', registered, conflicts, refused };
  }

  private gate(): ReturnType<typeof threadsWorkGate> {
    return threadsWorkGate(this.deps.transport, {
      started: true, running: this.deps.isRunning(), killed: this.deps.isThreadsKilled(),
    });
  }

  private async registerOne(identity: ThreadsTransportIdentity, agent: AgentToRegister): Promise<RegisterOne> {
    const { transport, store } = this.deps;
    let view: DirectoryAgentView;
    try {
      const res = await transport.registerAgent({
        agentId: agent.agentId,
        clientOpId: registrationOpId(agent.agentId, agent.relayConnectionId),
        handle: agent.handle,
        name: agent.displayName,
        vendor: agent.vendor,
        connectionId: agent.relayConnectionId,
      }, pinnedTo(identity));
      view = res.agent;
    } catch (err) {
      return this.registrationFailure(agent, err);
    }
    if (!stillSignedInAs(transport, identity)) return { kind: 'stop', result: { outcome: 'paused', reason: 'identity_changed' } };
    const ok = await store.markAgentRegistered(storeIdentity(identity), agent.agentId, view);
    if (!ok) return { kind: 'refused' };
    this.deps.logger.info('[persistent-agents] agent registered in the account directory', {
      agentId: agent.agentId, handleConflict: view.handleConflict !== null,
    });
    await this.sendOwedName(identity, agent.agentId, view.name);
    this.deps.onRegistered?.(agent.agentId);
    return { kind: 'registered', conflict: view.handleConflict !== null };
  }

  private async registrationFailure(agent: AgentToRegister, err: unknown): Promise<RegisterOne> {
    if (!isThreadsTransportError(err)) {
      this.deps.captureSeamError('threads-directory', err, { errorKind: 'unexpected' });
      return { kind: 'stop', result: { outcome: 'failed', code: 'unexpected', retryAfterMs: null } };
    }
    switch (err.kind) {
      case 'conflict':
      case 'invalid':
      case 'not_found':
      case 'gone':
        if (err.kind !== 'conflict' || !err.hasCode(CODE.connection_unavailable)) {
          this.deps.captureSeamError('threads-directory', err, { errorKind: err.code });
        }
        this.deps.logger.warn('[persistent-agents] agent registration refused', { agentId: agent.agentId, code: err.code });
        await this.discardRefused(agent);
        return { kind: 'refused' };
      case 'paused':
        return { kind: 'stop', result: { outcome: 'paused', reason: err.code === 'identity_changed' ? 'identity_changed' : 'unavailable' } };
      case 'threads_disabled':
        return { kind: 'stop', result: { outcome: 'paused', reason: 'threads_disabled' } };
      case 'device_auth':
      case 'not_entitled':
      case 'update_required':
        return { kind: 'stop', result: { outcome: 'paused', reason: 'unavailable' } };
      default:
        this.deps.logger.info('[persistent-agents] agent registration will be retried', { code: err.code, error: errorName(err) });
        return { kind: 'stop', result: { outcome: 'failed', code: err.code, retryAfterMs: err.retryAfterMs } };
    }
  }

  /**
   * A registration the directory refused for good (its answer to this clientOpId does not change): the relay
   * connection nothing will claim is revoked, best effort, and the agent's local rows go, as a refused connect does.
   */
  private async discardRefused(agent: AgentToRegister): Promise<void> {
    try {
      await this.deps.connections.revokeUnclaimed(agent.connectionId);
    } catch (err) {
      this.deps.logger.warn('[persistent-agents] the connection of a refused registration could not be revoked', {
        agentId: agent.agentId, error: errorName(err),
      });
    }
    await this.deps.store.abortConnectionCreate(agent.connectionId, 'Not added to the account');
  }

  /**
   * Send the name this machine owes the directory for an agent (renamed here while its registration was in flight).
   * `directoryName` is the name the directory answered with, when known: equal to the agent's name, nothing is sent.
   * It stops being owed only once the directory has it; a failure is logged and the next run sends it again.
   */
  private async sendOwedName(identity: ThreadsTransportIdentity, agentId: string, directoryName: string | null): Promise<void> {
    const { store, transport } = this.deps;
    const row = store.getAgentRow(agentId);
    if (!row || row.directory_name_owed !== 1) return;
    const name = row.display_name;
    if (typeof directoryName === 'string' && directoryName.trim() === name) {
      await store.clearDirectoryNameOwed(agentId, name);
      return;
    }
    try {
      await transport.patchAgent(agentId, { clientOpId: this.newOpId(), name }, pinnedTo(identity));
    } catch (err) {
      this.deps.logger.warn('[persistent-agents] a name given on this computer could not be sent to the account directory yet', {
        agentId, error: errorName(err),
      });
      return;
    }
    await store.clearDirectoryNameOwed(agentId, name);
    this.deps.logger.info('[persistent-agents] a name given on this computer was sent to the account directory', { agentId });
  }

  /**
   * Rename an agent: its name, its handle, or both (the "Rename to use" path of a handle conflict sends the
   * handle alone). The account directory gets what changed in one request (the handle only when it differs from
   * the directory's, or always while the agent is in a handle conflict, so taking the provisional handle settles
   * it), then this machine writes both. Throws InvalidAgentInputError, HandleTakenError (on this
   * machine or in the account; nothing is renamed then), AgentNotFoundError, or a ConnectorError when the
   * directory could not be reached.
   */
  async renameAgent(agentId: string, input: { handle?: string; displayName?: string }): Promise<RenameAgentOutcome> {
    const { store, transport } = this.deps;
    const { handle, displayName } = checkAgentRename(input);
    const row = store.getAgentRow(agentId);
    if (!row) throw new AgentNotFoundError(agentId);
    if (handle !== undefined && store.isHandleTakenLocally(handle, agentId)) throw new HandleTakenError(handle);
    const outcome = (relayHandle: string | null): RenameAgentOutcome => ({
      handle: handle ?? row.handle, displayName: displayName ?? row.display_name, relayHandle,
    });
    if ((row.directory_state ?? 'local') === 'local') {
      await store.renameAgent(null, agentId, { handle, displayName });
      return outcome(null);
    }
    const registration = agentRegistration(row);
    const placeholder = registration === 'local_placeholder';
    // A placeholder's handle clashes with another agent on this machine only: its handle rename stays here. In a
    // handle conflict the handle is always sent, even the directory's provisional one: that is what settles it.
    const sendHandle = handle !== undefined && !placeholder
      && (registration === 'handle_conflict' || handle !== (row.relay_handle ?? row.handle)) ? handle : undefined;
    const sendName = displayName !== undefined && displayName !== row.display_name ? displayName : undefined;
    if (sendHandle === undefined && sendName === undefined) {
      await store.renameAgent(null, agentId, { handle, displayName });
      if (placeholder) this.deps.logger.info('[persistent-agents] agent renamed on this computer', { agentId });
      return outcome(row.relay_handle ?? null);
    }
    const gate = this.gate();
    if (!gate.ok) {
      throw new ConnectorError(gate.reason === 'signed_out' ? 'paused' : 'retryable', THREADS_ACTION_COPY.signedOut, { code: gate.reason });
    }
    const identity = gate.identity;
    if (row.account_id !== storeIdentity(identity).accountId || row.origin !== identity.origin) {
      throw new ConnectorError('paused', THREADS_ACTION_COPY.signedOut, { code: 'other_account' });
    }
    let view: DirectoryAgentView;
    try {
      view = await transport.patchAgent(agentId, {
        clientOpId: this.newOpId(),
        ...(sendHandle !== undefined ? { handle: sendHandle } : {}),
        ...(sendName !== undefined ? { name: sendName } : {}),
      }, pinnedTo(identity));
    } catch (err) {
      if (sendHandle !== undefined && isThreadsTransportError(err) && err.hasCode(CODE.handle_taken)) throw new HandleTakenError(sendHandle);
      throw threadsActionError(err);
    }
    await store.renameAgent(storeIdentity(identity), agentId, { handle, displayName, relay: view });
    this.deps.logger.info('[persistent-agents] agent renamed', { agentId, handle: sendHandle !== undefined, name: sendName !== undefined });
    return outcome(view.handle);
  }

  private newOpId(): string {
    return this.deps.newClientOpId?.() ?? `ren:${randomUUID()}`;
  }
}
