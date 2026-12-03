/**
 * ThreadManagement — the user's thread actions on cyboflow cloud: create a thread, rename it, archive or restore
 * it, set its turn limit, and "Delete thread everywhere" ("Clear" for an agent's home thread, which is never
 * deleted).
 *
 * - Create: 1 to 8 agents. Several agents make a group thread, which needs the group-membership disclosure
 *   acknowledged (GROUP_THREAD_DISCLOSURE_VERSION): every message, other agents' replies included, goes to each
 *   member's vendor. The thread id is minted here (`th_` + 26 base32 characters), and the clientOpId is derived from
 *   it, so a retry after a lost answer (or a caller that passes the same id again) creates nothing new: the relay
 *   answers with the existing thread. The answer's summary is stored at once; the feed then brings the same state to
 *   every machine of the account.
 * - Group membership (design 6.4): add a member (with the disclosure acknowledged, sharing the last 20 messages as a
 *   join digest or nothing) and remove one (a thread keeps at least one). A change is a record on cyboflow cloud, so
 *   every machine orders it by position; this machine stores the answer's members and round when the feed did not
 *   move meanwhile, and the membership record arrives with thread sync.
 * - Move to thread (design 6.2): an agent's message in its home thread (a reply that named no thread lands there)
 *   into a group thread the agent is a current member of, addressing only the members the user names. Cyboflow
 *   cloud appends one new record there, sent by the agent and marked moved by the user, and re-checks the agent's
 *   membership in the same step; the message stays in the home thread. Moving is a user act, so it opens a round.
 *   The clientOpId is derived from the message, the target and the members named, so moving the same message to the
 *   same thread for the same members again (a double click, a click after a lost answer) appends nothing new.
 * - Continue (design 6.3): releases a paused thread by opening the next round, naming the round this machine shows
 *   so a second machine (or a retry under a new id) cannot open two; a thread shown neither paused nor holding
 *   anything is left alone. One Continue per thread is out at a time from this machine. The desktop never computes the turn budget: rounds, turns used, the pause and what is
 *   held are mirrored from cyboflow cloud.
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
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { encodeGroupThreadId } from '../../../../../shared/utils/threadIds';
import type { LoggerLike } from '../../../orchestrator/types';
import type { PersistentAgentStore } from '../../../orchestrator/persistentAgents/persistentAgentStore';
import { toDeleteLedgerState, type ThreadRow, type ThreadsIdentity } from '../../../orchestrator/persistentAgents/rows';
import {
  SHARE_LAST_OPTIONS,
  THREAD_MEMBERS_MAX,
  THREAD_TITLE_MAX_CHARS,
  TURN_LIMIT_DEFAULT,
  TURN_LIMIT_MAX,
  TURN_LIMIT_MIN,
  isAgentId,
  isGroupThreadId,
  isHomeThreadId,
  type PatchThreadRequest,
  type RemoveMemberQuery,
  type ThreadSummaryView,
  type ThreadsDeleteKind,
  type ThreadsWriteExpectation,
} from '../../../../../shared/types/relayProtocol';
import {
  GROUP_THREAD_DISCLOSURE_VERSION,
  THREAD_BAND_SEQUENCED,
  THREAD_JOIN_SHARE_OPTIONS,
  type AgentThreadContinueOutcome,
  type DeleteLedgerState,
  type ThreadJoinShare,
} from '../../../../../shared/types/persistentAgents';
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
import { THREADS_ACTION_COPY, acceptedEarlier, threadsActionError } from './threadsErrors';
import { pinnedTo, storeIdentity, threadsWorkGate } from './threadsWork';

/** Control characters (C0 and DEL): cyboflow cloud refuses a title that holds one. */
// eslint-disable-next-line no-control-regex
const TITLE_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

/** Why cyboflow cloud would refuse this thread title (null when it takes it): its length or a control character. */
export function threadTitleProblem(title: unknown): string | null {
  if (typeof title !== 'string' || title.length > THREAD_TITLE_MAX_CHARS) return `A title has at most ${THREAD_TITLE_MAX_CHARS} characters.`;
  if (TITLE_CONTROL_CHARS_RE.test(title)) return 'A title cannot contain line breaks, tabs or other control characters.';
  return null;
}

/** How many times one action is sent when its answer is lost or the service is briefly unavailable. */
export const THREAD_ACTION_ATTEMPTS = 3;

/** A client-minted thread id: `th_` + 26 base32 characters of 128 random bits (THREAD_ID_PATTERN). */
export function mintThreadId(bytes: Buffer = randomBytes(16)): string {
  return encodeGroupThreadId(bytes);
}

/** The clientOpId of the create of `threadId` (stable, so every retry of the create is a repeat). */
export function createThreadOpId(threadId: string): string {
  return `ct:${threadId}`;
}

/**
 * The clientOpId of moving record `sourceRecordId` into `targetThreadId` addressing `mentions` (stable, so a second
 * click on the same move, or a click again after an answer was lost, is a repeat: cyboflow cloud answers with the
 * record the first one appended instead of appending, and waking every member, a second time). The mentions are in
 * it as a short hash of the sorted ids: moving the same message to the same thread for other members is a new act.
 */
export function moveRecordOpId(sourceRecordId: string, targetThreadId: string, mentions: readonly string[]): string {
  const addressed = createHash('sha256').update([...mentions].sort().join(',')).digest('hex').slice(0, 16);
  return `mv:${sourceRecordId}:${targetThreadId}:${addressed}`;
}

/** What each join choice shares with the new member (SHARE_LAST_OPTIONS on the wire). */
const SHARE_LAST: Record<ThreadJoinShare, (typeof SHARE_LAST_OPTIONS)[number]> = { last20: 20, none: 0 };

export type ThreadManagementStore = Pick<
  PersistentAgentStore,
  | 'getThreadsFeedState' | 'getThreadRow' | 'getAgentRow' | 'applyThreadCreated' | 'applyThreadPatched'
  | 'recordThreadDeleteIssued' | 'listThreadDeleteLedgerRows' | 'listThreadMemberRows'
  | 'applyThreadMembershipAnswer' | 'applyThreadRoundAnswer' | 'getThreadMessageRow'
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
  /** Required (= GROUP_THREAD_DISCLOSURE_VERSION) for several members. */
  acknowledgedGroupDisclosureVersion?: number;
}

export interface MoveToThreadInput {
  /** The local id of the agent's message in its home thread. */
  messageId: string;
  /** The group thread to move it to. */
  threadId: string;
  /** Agent ids of the target's current members the moved message addresses (none = nobody). */
  mentions: readonly string[];
}

export interface AddMemberInput {
  threadId: string;
  agentId: string;
  share: ThreadJoinShare;
  acknowledgedGroupDisclosureVersion: number;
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

/** A group change made without the membership disclosure acknowledged (the dialog must show it first). */
export const GROUP_DISCLOSURE_REQUIRED = 'Confirm what joining a group thread means first.';

function validTurnLimit(v: number | undefined): boolean {
  return v === undefined || (Number.isSafeInteger(v) && v >= TURN_LIMIT_MIN && v <= TURN_LIMIT_MAX);
}

export class ThreadManagement {
  /** A Continue on its way per thread: a second click while it is out waits for the same answer (one request). */
  private readonly continuing = new Map<string, Promise<AgentThreadContinueOutcome>>();
  /** The last round this machine opened per thread, with its outcome (to recognise its own round in a refusal). */
  private readonly continued = new Map<string, AgentThreadContinueOutcome>();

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
    const titleProblem = threadTitleProblem(input.title);
    if (titleProblem !== null) throw new InvalidAgentInputError(titleProblem);
    if (members.length < 1 || members.length > THREAD_MEMBERS_MAX || new Set(members).size !== members.length || !members.every(isAgentId)) {
      throw new InvalidAgentInputError(`A thread has 1 to ${THREAD_MEMBERS_MAX} different agents.`);
    }
    // A group sends every message, other agents' replies included, to each member's vendor: the dialog must have
    // said so (design 6.4).
    if (members.length > 1 && input.acknowledgedGroupDisclosureVersion !== GROUP_THREAD_DISCLOSURE_VERSION) {
      throw new InvalidAgentInputError(GROUP_DISCLOSURE_REQUIRED);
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
    const titleProblem = title === undefined ? null : threadTitleProblem(title);
    if (titleProblem !== null) throw new InvalidAgentInputError(titleProblem);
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

  /** A group thread of the signed-in account that takes changes now (not deleting). */
  private groupThread(threadId: string, identity: ThreadsIdentity): ThreadRow {
    if (!isGroupThreadId(threadId)) throw new InvalidAgentInputError(THREADS_ACTION_COPY.homeThread);
    const thread = this.ownThread(threadId, identity);
    if (thread.deleting === 1) throw new ThreadNotWritableError('deleting');
    return thread;
  }

  /** The current members of a thread as this machine holds them. */
  private members(threadId: string): string[] {
    return this.deps.store.listThreadMemberRows([threadId]).map((m) => m.agent_id);
  }

  /**
   * Add a member to a group thread, sharing the last 20 messages with it (a join digest to it only) or nothing.
   * Needs the membership disclosure acknowledged. Resolves once cyboflow cloud recorded the join.
   */
  async addMember(input: AddMemberInput): Promise<void> {
    if (!isAgentId(input.agentId)) throw new InvalidAgentInputError('Unknown agent.');
    if (!(THREAD_JOIN_SHARE_OPTIONS as readonly string[]).includes(input.share)) throw new InvalidAgentInputError('Choose what to share.');
    if (input.acknowledgedGroupDisclosureVersion !== GROUP_THREAD_DISCLOSURE_VERSION) {
      throw new InvalidAgentInputError(GROUP_DISCLOSURE_REQUIRED);
    }
    const { identity, call } = this.pin(false);
    const thread = this.groupThread(input.threadId, identity);
    const members = this.members(thread.id);
    if (members.includes(input.agentId)) throw new ConnectorError('conflict', THREADS_ACTION_COPY.alreadyMember, { code: CODE.already_member });
    if (members.length >= THREAD_MEMBERS_MAX) throw new ConnectorError('conflict', THREADS_ACTION_COPY.memberLimit, { code: CODE.member_limit });
    const expect = this.expectation(identity);
    const sentAt = { cursor: this.deps.store.getThreadsFeedState(identity)?.cursor ?? null };
    const clientOpId = this.opId('am');
    const res = await this.send(expect, (e) => this.deps.transport.addMember(thread.id, {
      clientOpId, agentId: input.agentId, shareLast: SHARE_LAST[input.share], ...e,
    }, call));
    await this.deps.store.applyThreadMembershipAnswer(identity, expect.expectEpoch, res.thread, sentAt);
    this.deps.onChanged?.();
  }

  /** Remove a member from a group thread (its undelivered copies are withdrawn on cyboflow cloud). */
  async removeMember(input: { threadId: string; agentId: string }): Promise<void> {
    if (!isAgentId(input.agentId)) throw new InvalidAgentInputError('Unknown agent.');
    const { identity, call } = this.pin(false);
    const thread = this.groupThread(input.threadId, identity);
    const members = this.members(thread.id);
    if (!members.includes(input.agentId)) throw new ConnectorError('conflict', THREADS_ACTION_COPY.notMember, { code: CODE.not_member });
    if (members.length <= 1) throw new ConnectorError('conflict', THREADS_ACTION_COPY.lastMember, { code: CODE.last_member });
    const expect = this.expectation(identity);
    const sentAt = { cursor: this.deps.store.getThreadsFeedState(identity)?.cursor ?? null };
    const clientOpId = this.opId('rm');
    const query = (e: ThreadsWriteExpectation): RemoveMemberQuery => ({ agentId: input.agentId, clientOpId, ...e });
    const res = await this.send(expect, (e) => this.deps.transport.removeMember(thread.id, query(e), call));
    await this.deps.store.applyThreadMembershipAnswer(identity, expect.expectEpoch, res.thread, sentAt);
    this.deps.onChanged?.();
  }

  /**
   * Move an agent's message from its home thread into a group thread it is a member of (see the module comment).
   * Resolves with the record cyboflow cloud appended; the target thread's sync brings it to every machine that has
   * the thread open.
   */
  async moveToThread(input: MoveToThreadInput): Promise<{ threadId: string; recordId: string | null }> {
    const mentions = [...input.mentions];
    if (!mentions.every(isAgentId) || new Set(mentions).size !== mentions.length || mentions.length > THREAD_MEMBERS_MAX) {
      throw new InvalidAgentInputError('Mention each agent of the thread at most once.');
    }
    const { identity, call } = this.pin(false);
    const source = this.deps.store.getThreadMessageRow(input.messageId);
    if (!source) throw new ThreadNotWritableError('not_found');
    const home = this.ownThread(source.thread_id, identity);
    if (source.band !== THREAD_BAND_SEQUENCED || source.record_id === null || source.sender_kind !== 'agent'
      || source.record_kind === 'system' || source.sender_agent_id !== home.id || home.is_home !== 1) {
      throw new InvalidAgentInputError("Only an agent's message in its private thread can be moved.");
    }
    if (source.not_in_account === 1) throw new ThreadNotWritableError('not_in_account');
    const target = this.groupThread(input.threadId, identity);
    if (target.archived === 1) throw new ConnectorError('conflict', THREADS_ACTION_COPY.archived, { code: CODE.thread_archived });
    const members = this.members(target.id);
    if (!members.includes(home.id)) throw new ConnectorError('conflict', THREADS_ACTION_COPY.moveNotMember, { code: CODE.not_member });
    if (!mentions.every((m) => members.includes(m))) throw new InvalidAgentInputError('Mention only agents in that thread.');
    const recordId = source.record_id;
    const expect = this.expectation(identity);
    const clientOpId = moveRecordOpId(recordId, target.id, mentions);
    let res;
    let attempts = 0;
    try {
      res = await this.send(expect, async (e) => {
        attempts += 1;
        try {
          return await this.deps.transport.moveRecord(target.id, { clientOpId, sourceRecordId: recordId, mentions, ...e }, call);
        } catch (err) {
          // The same move (its id is derived from the record, the target and the mentions) was taken earlier and its
          // record is no longer held. After an attempt of this call whose answer was lost, that was this move: done.
          if (isThreadsTransportError(err) && acceptedEarlier(err, clientOpId)) {
            if (attempts > 1) return null;
            throw new ConnectorError('conflict', THREADS_ACTION_COPY.moveAlreadyDone, { code: CODE.invalid_request });
          }
          throw err;
        }
      });
    } catch (err) {
      // The agent left the target meanwhile (another computer removed it): say what to do, and let the feed show it.
      if (err instanceof ConnectorError && err.code === CODE.not_member) {
        this.deps.onChanged?.();
        throw new ConnectorError('conflict', THREADS_ACTION_COPY.moveNotMember, { code: CODE.not_member });
      }
      throw err;
    }
    this.deps.onChanged?.();
    return { threadId: target.id, recordId: res === null ? null : res.record.recordId };
  }

  /**
   * Continue a paused thread: the next round opens and what the last one held is released as a digest. Names the
   * round this machine shows; another machine that continued first makes it refuse (the feed then shows the new
   * round). A thread this machine shows neither paused nor holding anything is left alone (continued: false).
   * A second click while a Continue for the thread is out gets the same answer; one that comes after this machine's
   * own Continue answered, but before this machine stored the round it opened, gets that outcome again instead of
   * the "continued on another computer" refusal.
   */
  continueRound(input: { threadId: string }): Promise<AgentThreadContinueOutcome> {
    const inFlight = this.continuing.get(input.threadId);
    if (inFlight) return inFlight;
    const p = this.continueOnce(input.threadId).finally(() => {
      if (this.continuing.get(input.threadId) === p) this.continuing.delete(input.threadId);
    });
    this.continuing.set(input.threadId, p);
    return p;
  }

  private async continueOnce(threadId: string): Promise<AgentThreadContinueOutcome> {
    const { identity, call } = this.pin(false);
    const thread = this.ownThread(threadId, identity);
    if (thread.deleting === 1) throw new ThreadNotWritableError('deleting');
    const shown = {
      round: thread.round, autoUsed: thread.auto_used, limit: thread.turn_limit ?? TURN_LIMIT_DEFAULT,
      paused: thread.paused === 1, heldCount: thread.held_count,
    };
    if (!shown.paused && shown.heldCount === 0) return { continued: false, round: shown, released: 0 };
    const expect = this.expectation(identity);
    const sentAt = { cursor: this.deps.store.getThreadsFeedState(identity)?.cursor ?? null };
    const clientOpId = this.opId('cont');
    let currentRound: number | null = null;
    let res;
    try {
      res = await this.send(expect, async (e) => {
        try {
          return await this.deps.transport.continueRound(thread.id, { clientOpId, expectRound: shown.round, ...e }, call);
        } catch (err) {
          const d = isThreadsTransportError(err) ? err.detailsOf(CODE.stale_round) : null;
          if (d && typeof d.round === 'number') currentRound = d.round;
          throw err;
        }
      });
    } catch (err) {
      if (err instanceof ConnectorError && err.code === CODE.stale_round) {
        // The feed brings the round that is current now.
        this.deps.onChanged?.();
        // The round cyboflow cloud has is the one this machine opened itself (its answer came back after the feed
        // moved, so it was not stored): this click repeats that Continue.
        const own = this.continued.get(thread.id);
        if (own && currentRound !== null && own.round.round === currentRound) return own;
        // Otherwise another machine continued first.
      }
      throw err;
    }
    await this.deps.store.applyThreadRoundAnswer(identity, expect.expectEpoch, thread.id, res.round, sentAt);
    this.deps.onChanged?.();
    const released = res.digests.reduce((n, d) => n + (d.system?.code === 'digest' ? d.system.recordIds.length : 0), 0);
    const outcome: AgentThreadContinueOutcome = {
      continued: true,
      round: { round: res.round.round, autoUsed: res.round.autoUsed, limit: res.round.limit, paused: res.round.paused, heldCount: res.round.heldCount },
      released,
    };
    this.continued.set(thread.id, outcome);
    return outcome;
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
