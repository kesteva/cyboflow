/**
 * ThreadManagement — the user's thread actions on cyboflow cloud: create a thread, rename it, archive or restore
 * it, set its turn limit, and "Delete thread everywhere" ("Clear" for an agent's home thread, which is never
 * deleted).
 *
 * - Create: one agent per thread until group chat ships with its membership disclosure (THREAD_CREATE_MEMBERS_MAX).
 *   The thread id is minted here (`th_` + 26 base32 characters), and the clientOpId is derived from it, so
 *   a retry after a lost answer (or a caller that passes the same id again) creates nothing new: the relay answers
 *   with the existing thread. The answer's summary is stored at once; the feed then brings the same state to every
 *   machine of the account.
 * - Rename, archive, turn limit: PATCH with a clientOpId reused by every retry of one action. The answer is stored
 *   only if the feed did not move while the call was out (another computer's newer change may have landed), else
 *   the feed brings the current state.
 * - Delete and clear: recorded in the delete ledger with a fresh opId BEFORE anything is sent, then sent by the
 *   delete runner (ThreadDeletes), which records the bound the relay first accepts and re-sends it with that bound
 *   after a server restore. The feed reports completion. A clear is applied to this machine's copy as soon as its
 *   bound is known; a deleted thread disappears when the feed reports it, and pending posts to it fail.
 *
 * Every content-creating write names the history generation and epoch this machine holds; a stale history
 * generation is refreshed from the answer and the write sent once more, a stale epoch means a server restore this
 * machine has not taken in yet (the feed is kicked and the action is refused, to be tried again). Create and
 * change need the entitlement; deletes are admitted without it (the lifecycle gate). Every call is pinned to the
 * signed-in identity, and only that account's threads are touched.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { LoggerLike } from '../../../orchestrator/types';
import type { PersistentAgentStore } from '../../../orchestrator/persistentAgents/persistentAgentStore';
import { toDeleteLedgerState, type ThreadRow, type ThreadsIdentity } from '../../../orchestrator/persistentAgents/rows';
import {
  THREAD_MEMBERS_MAX,
  THREAD_TITLE_MAX_CHARS,
  TURN_LIMIT_MAX,
  TURN_LIMIT_MIN,
  isAgentId,
  isGroupThreadId,
  isHomeThreadId,
  type PatchThreadRequest,
  type ThreadSummaryView,
  type ThreadsDeleteKind,
  type ThreadsWriteExpectation,
} from '../../../../../shared/types/relayProtocol';
import { THREAD_CREATE_MEMBERS_MAX, type DeleteLedgerState } from '../../../../../shared/types/persistentAgents';
import { InvalidAgentInputError, ThreadNotWritableError } from '../errors';
import { ConnectorError } from '../connectorErrors';
import {
  THREADS_ERROR_CODES as CODE,
  isThreadsTransportError,
  type ThreadsCallOptions,
  type ThreadsTransport,
  type ThreadsTransportIdentity,
} from '../threadsContract';
import type { ThreadDeletes } from './threadDeletes';
import { THREADS_ACTION_COPY, threadsActionError } from './threadsErrors';
import { pinnedTo, storeIdentity, threadsWorkGate } from './threadsWork';

/** How many times one action is sent when its answer is lost or the service is briefly unavailable. */
export const THREAD_ACTION_ATTEMPTS = 3;

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** A client-minted thread id: `th_` + 26 base32 characters of 128 random bits (THREAD_ID_PATTERN). */
export function mintThreadId(bytes: Buffer = randomBytes(16)): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return `th_${out.slice(0, 26).padEnd(26, 'a')}`;
}

/** The clientOpId of the create of `threadId` (stable, so every retry of the create is a repeat). */
export function createThreadOpId(threadId: string): string {
  return `ct:${threadId}`;
}

export type ThreadManagementStore = Pick<
  PersistentAgentStore,
  | 'getThreadsFeedState' | 'getThreadRow' | 'getAgentRow' | 'applyThreadCreated' | 'applyThreadPatched'
  | 'recordThreadDeleteIssued' | 'listThreadDeleteLedgerRows'
>;

export interface ThreadManagementDeps {
  store: ThreadManagementStore;
  transport: ThreadsTransport;
  deletes: Pick<ThreadDeletes, 'runNow'>;
  isRunning(): boolean;
  isThreadsKilled(): boolean;
  logger: LoggerLike;
  /** Something changed on cyboflow cloud (the feed's cue to read now). */
  onChanged?: () => void;
  /** Test seams. */
  newThreadId?: () => string;
  newClientOpId?: (prefix: string) => string;
}

export interface CreateThreadInput {
  memberAgentIds: readonly string[];
  title: string;
  turnLimit?: number;
  /** A thread id minted earlier (a retry of the same create); minted here when absent. */
  threadId?: string;
}

export interface UpdateThreadInput {
  threadId: string;
  title?: string;
  archived?: boolean;
  turnLimit?: number;
}

export interface DeleteThreadOutcome {
  opId: string;
  /** clear_thread for a home thread, delete_thread otherwise. */
  kind: Extract<ThreadsDeleteKind, 'clear_thread' | 'delete_thread'>;
  /**
   * unsent = recorded, not accepted yet (the delete runner keeps sending it); pending = accepted; done = finished;
   * refused = cyboflow cloud refused it, nothing was deleted.
   */
  state: DeleteLedgerState;
}

interface Pinned {
  tid: ThreadsTransportIdentity;
  identity: ThreadsIdentity;
  call: ThreadsCallOptions;
}

function validTurnLimit(v: number | undefined): boolean {
  return v === undefined || (Number.isSafeInteger(v) && v >= TURN_LIMIT_MIN && v <= TURN_LIMIT_MAX);
}

export class ThreadManagement {
  constructor(private readonly deps: ThreadManagementDeps) {}

  private opId(prefix: string): string {
    return this.deps.newClientOpId?.(prefix) ?? `${prefix}:${randomUUID()}`;
  }

  /** The signed-in identity the action runs under (lifecycle: the gate deletes use), or a fitting error. */
  private pin(lifecycle: boolean): Pinned {
    const gate = threadsWorkGate(this.deps.transport, {
      started: true, running: this.deps.isRunning(), killed: this.deps.isThreadsKilled(), lifecycle,
    });
    if (!gate.ok) {
      throw new ConnectorError(gate.reason === 'signed_out' ? 'paused' : 'retryable', THREADS_ACTION_COPY.signedOut, { code: gate.reason });
    }
    return { tid: gate.identity, identity: storeIdentity(gate.identity), call: pinnedTo(gate.identity) };
  }

  /** The history generation and epoch this machine holds for the account (the expectation of a write). */
  private expectation(identity: ThreadsIdentity): ThreadsWriteExpectation {
    const fs = this.deps.store.getThreadsFeedState(identity);
    if (!fs || fs.epoch === null || fs.history_generation === null) {
      throw new ConnectorError('retryable', THREADS_ACTION_COPY.notSynced, { code: 'not_synced' });
    }
    return { expectHistoryGeneration: fs.history_generation, expectEpoch: fs.epoch };
  }

  /** A thread of the signed-in account that is still there. */
  private ownThread(threadId: string, identity: ThreadsIdentity): ThreadRow {
    const t = this.deps.store.getThreadRow(threadId);
    if (!t) throw new ThreadNotWritableError('not_found');
    const stamped = t.account_id !== null || t.origin !== null;
    if (stamped && (t.account_id !== identity.accountId || t.origin !== identity.origin)) throw new ThreadNotWritableError('other_account');
    if (!stamped) {
      // A home thread made before sign-in: it is the account's when its agent is.
      const agent = t.home_agent_id !== null ? this.deps.store.getAgentRow(t.home_agent_id) : null;
      if (!agent || agent.account_id !== identity.accountId || agent.origin !== identity.origin) throw new ThreadNotWritableError('other_account');
    }
    if (t.deleted_at !== null) throw new ThreadNotWritableError('deleted');
    if (t.not_in_account === 1) throw new ThreadNotWritableError('not_in_account');
    return t;
  }

  /**
   * Send one write: retried on a lost answer or a brief outage (same ids), once more with the refreshed history
   * generation on stale_generation. Maps every other failure to the error the router shows.
   */
  private async send<T>(expect: ThreadsWriteExpectation, write: (e: ThreadsWriteExpectation) => Promise<T>): Promise<T> {
    let current = expect;
    let refreshed = false;
    for (let attempt = 1; ; attempt++) {
      try {
        return await write(current);
      } catch (err) {
        if (isThreadsTransportError(err)) {
          if (err.hasCode(CODE.stale_generation) && !refreshed) {
            const d = err.detailsOf(CODE.stale_generation);
            if (d && typeof d.historyGeneration === 'number' && Number.isSafeInteger(d.historyGeneration)) {
              refreshed = true;
              current = { ...current, expectHistoryGeneration: d.historyGeneration };
              this.deps.onChanged?.();
              continue;
            }
          }
          if (err.hasCode(CODE.stale_epoch) || err.hasCode(CODE.stale_generation)) {
            this.deps.onChanged?.();
            throw new ConnectorError('conflict', THREADS_ACTION_COPY.notSynced, { code: err.code });
          }
          if (err.hasCode(CODE.thread_deleted) || err.hasCode(CODE.thread_deleting)) throw new ThreadNotWritableError('deleted');
          if (err.hasCode(CODE.thread_not_found)) throw new ThreadNotWritableError('not_found');
          if (err.retryable && err.kind !== 'rate_limited' && attempt < THREAD_ACTION_ATTEMPTS) continue;
        }
        throw threadsActionError(err);
      }
    }
  }

  /** Create a thread with these members; returns its id (idempotent on the id). */
  async create(input: CreateThreadInput): Promise<{ threadId: string }> {
    const threadId = input.threadId ?? this.deps.newThreadId?.() ?? mintThreadId();
    const members = [...input.memberAgentIds];
    if (!isGroupThreadId(threadId)) throw new InvalidAgentInputError('Invalid thread id.');
    if (typeof input.title !== 'string' || input.title.length > THREAD_TITLE_MAX_CHARS) {
      throw new InvalidAgentInputError(`A title has at most ${THREAD_TITLE_MAX_CHARS} characters.`);
    }
    if (members.length < 1 || members.length > THREAD_MEMBERS_MAX || new Set(members).size !== members.length || !members.every(isAgentId)) {
      throw new InvalidAgentInputError(`A thread has 1 to ${THREAD_MEMBERS_MAX} different agents.`);
    }
    // One agent until group chat ships with its membership disclosure (THREAD_CREATE_MEMBERS_MAX): a group sends
    // every message, other agents' replies included, to each member's vendor, and nothing has said so yet.
    if (members.length > THREAD_CREATE_MEMBERS_MAX) {
      throw new InvalidAgentInputError('A thread has one agent for now: group threads are not available yet.');
    }
    if (!validTurnLimit(input.turnLimit)) {
      throw new InvalidAgentInputError(`The turn limit is between ${TURN_LIMIT_MIN} and ${TURN_LIMIT_MAX}.`);
    }
    const { identity, call } = this.pin(false);
    const expect = this.expectation(identity);
    const summary: ThreadSummaryView = await this.send(expect, (e) => this.deps.transport.createThread({
      threadId, clientOpId: createThreadOpId(threadId), title: input.title, memberAgentIds: members,
      ...(input.turnLimit !== undefined ? { turnLimit: input.turnLimit } : {}), ...e,
    }, call));
    await this.deps.store.applyThreadCreated(identity, expect.expectEpoch, summary);
    this.deps.onChanged?.();
    return { threadId };
  }

  /** Rename (a group thread), archive or restore, or set the turn limit. */
  async update(input: UpdateThreadInput): Promise<void> {
    const { title, archived, turnLimit } = input;
    if (title === undefined && archived === undefined && turnLimit === undefined) throw new InvalidAgentInputError('Nothing to change.');
    if (title !== undefined && (typeof title !== 'string' || title.length > THREAD_TITLE_MAX_CHARS)) {
      throw new InvalidAgentInputError(`A title has at most ${THREAD_TITLE_MAX_CHARS} characters.`);
    }
    if (!validTurnLimit(turnLimit)) throw new InvalidAgentInputError(`The turn limit is between ${TURN_LIMIT_MIN} and ${TURN_LIMIT_MAX}.`);
    if (title !== undefined && isHomeThreadId(input.threadId)) throw new InvalidAgentInputError("An agent's private thread has no title.");
    const { identity, call } = this.pin(false);
    const thread = this.ownThread(input.threadId, identity);
    if (thread.deleting === 1) throw new ThreadNotWritableError('deleting');
    const expect = this.expectation(identity);
    // The answer is applied only if no feed apply moved the cursor while the call was out (see applyThreadPatched).
    const sentAt = { cursor: this.deps.store.getThreadsFeedState(identity)?.cursor ?? null };
    const clientOpId = this.opId('pt');
    const body = (e: ThreadsWriteExpectation): PatchThreadRequest => ({
      clientOpId,
      ...(title !== undefined ? { title } : {}),
      ...(archived !== undefined ? { archived } : {}),
      ...(turnLimit !== undefined ? { turnLimit } : {}),
      ...e,
    });
    const summary = await this.send(expect, (e) => this.deps.transport.patchThread(thread.id, body(e), call));
    await this.deps.store.applyThreadPatched(identity, expect.expectEpoch, summary, sentAt);
    // Applied or not, the feed reads now: it brings the thread's current state to this machine either way.
    this.deps.onChanged?.();
  }

  /**
   * "Delete thread everywhere", or "Clear" for an agent's home thread: recorded in the delete ledger, then sent by
   * the delete runner. Resolves once the first send was tried; a delete not accepted yet is sent again later.
   */
  async remove(input: { threadId: string }): Promise<DeleteThreadOutcome> {
    const { identity } = this.pin(true);
    const thread = this.ownThread(input.threadId, identity);
    const kind = isHomeThreadId(thread.id) ? 'clear_thread' : 'delete_thread';
    const opId = this.opId(kind === 'clear_thread' ? 'clr' : 'del');
    await this.deps.store.recordThreadDeleteIssued(identity, { opId, kind, threadId: thread.id });
    await this.deps.deletes.runNow();
    this.deps.onChanged?.();
    const row = this.deps.store.listThreadDeleteLedgerRows(identity).find((r) => r.op_id === opId);
    return { opId, kind, state: toDeleteLedgerState(row?.state ?? 'unsent') };
  }
}
