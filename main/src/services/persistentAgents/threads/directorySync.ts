/**
 * DirectorySync — puts this machine's agents in the account directory, and renames them. Not wired in yet.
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
 * - registerPending() registers every local agent of the signed-in account that the directory does not know yet,
 *   one at a time. It runs at start, again on sign-in, and when an agent is created; one run at a time, a call
 *   during a run causes exactly one more run. Agents of another account are never registered. The request is
 *   named by a clientOpId derived from the agent and its connection, so a repeat after a lost response gets the
 *   original answer.
 * - A refusal (the connection cannot be used) is kept on the agent's row and the run moves on to the next agent;
 *   a transient failure ends the run (the next trigger retries).
 * - renameAgent() checks the handle and that no other agent on this machine uses it, renames the agent in the
 *   directory (PATCH /agents/:id; a handle taken there is refused as HandleTakenError), then on this machine.
 *   An agent never registered is renamed on this machine only; its registration then asks for the new handle.
 *   So is an agent whose account handle only clashes with another agent on this machine (a local placeholder):
 *   the account's handle is fine on every other computer, so renaming it there would be wrong.
 *
 * Every call is pinned to the identity read when the work started, and a result that comes back after another
 * identity signed in is dropped.
 */
import { randomUUID } from 'node:crypto';
import { PERSISTENT_AGENT_HANDLE_RE } from '../../../../../shared/types/persistentAgents';
import { isAgentHandle, type DirectoryAgentView } from '../../../../../shared/types/relayProtocol';
import type { LoggerLike } from '../../../orchestrator/types';
import { agentRegistration } from '../../../orchestrator/persistentAgents/rows';
import type { AgentToRegister, PersistentAgentStore } from '../../../orchestrator/persistentAgents/persistentAgentStore';
import { AgentNotFoundError, HandleTakenError, InvalidAgentInputError } from '../errors';
import { ConnectorError } from '../connectorErrors';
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

/** Kept on an agent whose registration the directory refused (its connection cannot be used). */
export const REGISTRATION_REFUSED_COPY =
  'This agent could not be added to your cyboflow account. Reconnect it to use it from your other computers.';

export type DirectorySyncStore = Pick<
  PersistentAgentStore,
  'listAgentsToRegister' | 'markAgentRegistered' | 'recordAgentDirectoryError' | 'renameAgentHandle'
  | 'getAgentRow' | 'isHandleTakenLocally'
>;

export interface DirectorySyncDeps {
  store: DirectorySyncStore;
  transport: ThreadsTransport;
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
    /** Refused by the directory (the reason is kept on the row). */
    refused: string[];
  }
  | { outcome: 'paused'; reason: ThreadsWorkPauseReason }
  | { outcome: 'failed'; code: string; retryAfterMs: number | null };

export type RenameOutcome = {
  handle: string;
  /** The directory's handle after the rename (null for an agent not registered yet). */
  relayHandle: string | null;
};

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
    for (const agent of this.deps.store.listAgentsToRegister(storeIdentity(identity))) {
      const r = await this.registerOne(identity, agent);
      if (r.kind === 'stop') return r.result;
      if (r.kind === 'refused') refused.push(agent.agentId);
      else {
        registered.push(agent.agentId);
        if (r.conflict) conflicts.push(agent.agentId);
      }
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
        await this.deps.store.recordAgentDirectoryError(agent.agentId, REGISTRATION_REFUSED_COPY);
        this.deps.logger.warn('[persistent-agents] agent registration refused', { agentId: agent.agentId, code: err.code });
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
   * Rename an agent (the "Rename to use" path of a handle conflict, and any rename). Throws
   * InvalidAgentInputError, HandleTakenError (on this machine or in the account), AgentNotFoundError, or a
   * ConnectorError when the directory could not be reached.
   */
  async renameAgent(agentId: string, handle: string): Promise<RenameOutcome> {
    const { store, transport } = this.deps;
    if (!PERSISTENT_AGENT_HANDLE_RE.test(handle) || !isAgentHandle(handle)) {
      throw new InvalidAgentInputError('Use lowercase letters, digits and dashes for the handle.', { field: 'handle' });
    }
    const row = store.getAgentRow(agentId);
    if (!row) throw new AgentNotFoundError(agentId);
    if (store.isHandleTakenLocally(handle, agentId)) throw new HandleTakenError(handle);
    if ((row.directory_state ?? 'local') === 'local') {
      await store.renameAgentHandle(null, agentId, { handle });
      return { handle, relayHandle: null };
    }
    if (agentRegistration(row) === 'local_placeholder') {
      // A clash with another agent on this machine only: the rename stays here.
      await store.renameAgentHandle(null, agentId, { handle });
      this.deps.logger.info('[persistent-agents] agent renamed on this computer', { agentId });
      return { handle, relayHandle: row.relay_handle ?? null };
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
      view = await transport.patchAgent(agentId, { clientOpId: this.newOpId(), handle }, pinnedTo(identity));
    } catch (err) {
      if (isThreadsTransportError(err) && err.hasCode(CODE.handle_taken)) throw new HandleTakenError(handle);
      throw threadsActionError(err);
    }
    await store.renameAgentHandle(storeIdentity(identity), agentId, { handle, relay: view });
    this.deps.logger.info('[persistent-agents] agent renamed', { agentId });
    return { handle, relayHandle: view.handle };
  }

  private newOpId(): string {
    return this.deps.newClientOpId?.() ?? `ren:${randomUUID()}`;
  }
}
