/**
 * HistoryPager — a thread's older records, a page at a time, when the user asks for them. Not wired in yet.
 *
 * GET /threads/:id/messages pages backward (THREADS_PAGE_DEFAULT_LIMIT records, at most 1 MiB, bounded by the
 * server). Each page is applied in one store transaction that also records which seq ranges this machine holds
 * and which are closed gaps, each with its reason: `deleted` (at or below the thread's clear), `unreadable` (kept
 * on the server but not readable), otherwise `expired`. The next page is asked for below the block of held
 * ranges and gaps that reaches the newest one covered, so a page that does not join what is held is followed by
 * the right one, and a gap the server reported is never asked for again. A gap that is not a delete means the
 * account did not keep that part of the thread: the view says "earlier messages were not kept".
 *
 * ensureNewest() is the first page of a thread opened on this machine: the newest records, from the head. When
 * nothing of the thread was synced yet it also starts thread sync above that page, so opening a long thread
 * costs one page, not its whole history.
 *
 * Calls for one thread coalesce. Every result is checked against the account, origin and epoch it was asked
 * under (pinned call, a sign-in change drops it, the store compares the epoch). Paused, with no request, while
 * persistent agents are off, the threads kill switch is set, nobody is signed in or the transport refuses calls.
 */
import {
  THREADS_PAGE_DEFAULT_LIMIT,
  THREAD_GAP_REASONS,
  type ThreadGapReason,
  type ThreadHistoryPage,
} from '../../../../../shared/types/relayProtocol';
import { isOneOf } from '../../../../../shared/types/persistentAgents';
import type { LoggerLike } from '../../../orchestrator/types';
import type { PersistentAgentStore } from '../../../orchestrator/persistentAgents/persistentAgentStore';
import type { ThreadsIdentity } from '../../../orchestrator/persistentAgents/rows';
import {
  THREADS_IDENTITY_CHANGED_CODE,
  isThreadsTransportError,
  type ThreadsTransport,
} from '../threadsContract';
import {
  errorName,
  pinnedTo,
  stillSignedInAs,
  storeIdentity,
  threadsWorkGate,
  type ThreadsWorkPauseReason,
} from './threadsWork';

export type HistoryPagerStore = Pick<
  PersistentAgentStore,
  'getThreadsFeedState' | 'getThreadRow' | 'getThreadHistoryState' | 'applyThreadHistoryPage' | 'listThreadRangeRows'
>;

export interface HistoryPagerDeps {
  store: HistoryPagerStore;
  transport: ThreadsTransport;
  isRunning(): boolean;
  isThreadsKilled(): boolean;
  logger: LoggerLike;
  captureSeamError: (seam: string, err: unknown, tags?: Record<string, string>) => void;
  /** Records per page (default THREADS_PAGE_DEFAULT_LIMIT). */
  pageLimit?: number;
}

/** A run of seqs this machine holds, or a closed gap with its reason. */
export interface ThreadHistoryRange {
  fromSeq: number;
  toSeq: number;
  kind: 'held' | 'gap';
  reason: ThreadGapReason | null;
}

export interface ThreadHistoryView {
  /** Older records can still be asked for. */
  hasMore: boolean;
  /** Part of the thread was not kept in the account ("Earlier messages were not kept in your account"). */
  earlierNotKept: boolean;
  /** Under the account epoch now, ascending. */
  ranges: ThreadHistoryRange[];
}

export type HistoryLoadResult =
  | { outcome: 'loaded'; added: number; view: ThreadHistoryView }
  /** Nothing older to ask for. */
  | { outcome: 'complete'; view: ThreadHistoryView }
  | { outcome: 'paused'; reason: ThreadsWorkPauseReason | 'no_epoch' }
  | { outcome: 'failed'; code: string };

const EMPTY_VIEW: ThreadHistoryView = { hasMore: false, earlierNotKept: false, ranges: [] };

export class HistoryPager {
  private readonly inFlight = new Map<string, Promise<HistoryLoadResult>>();

  constructor(private readonly deps: HistoryPagerDeps) {}

  /** Where the thread's history stands on this machine (no request). */
  view(threadId: string): ThreadHistoryView {
    const id = this.deps.transport.identity();
    if (id === null) return EMPTY_VIEW;
    const epoch = this.deps.store.getThreadsFeedState(storeIdentity(id))?.epoch ?? null;
    return epoch === null ? EMPTY_VIEW : this.viewAt(threadId, epoch);
  }

  /** The next older page of the thread (the newest page when nothing is held yet). Coalesces per thread. */
  loadOlder(threadId: string): Promise<HistoryLoadResult> {
    return this.coalesced(threadId, false);
  }

  /** The newest page when nothing of the thread is held yet; otherwise the view as it is. */
  ensureNewest(threadId: string): Promise<HistoryLoadResult> {
    return this.coalesced(threadId, true);
  }

  // ---------------------------------------------------------------------------------------------

  private viewAt(threadId: string, epoch: number): ThreadHistoryView {
    const state = this.deps.store.getThreadHistoryState(threadId, epoch);
    const ranges = this.deps.store.listThreadRangeRows(threadId, epoch).map((r): ThreadHistoryRange => ({
      fromSeq: r.from_seq,
      toSeq: r.to_seq,
      kind: r.kind === 'held' ? 'held' : 'gap',
      reason: r.kind === 'held' ? null : isOneOf(THREAD_GAP_REASONS, r.reason) ? r.reason : 'expired',
    }));
    return { hasMore: state.next !== null, earlierNotKept: state.earlierNotKept, ranges };
  }

  private coalesced(threadId: string, newestOnly: boolean): Promise<HistoryLoadResult> {
    const running = this.inFlight.get(threadId);
    if (running) return running;
    const p = this.load(threadId, newestOnly).finally(() => {
      if (this.inFlight.get(threadId) === p) this.inFlight.delete(threadId);
    });
    this.inFlight.set(threadId, p);
    return p;
  }

  private async load(threadId: string, newestOnly: boolean): Promise<HistoryLoadResult> {
    const { store, transport } = this.deps;
    const gate = threadsWorkGate(transport, { started: true, running: this.deps.isRunning(), killed: this.deps.isThreadsKilled() });
    if (!gate.ok) return { outcome: 'paused', reason: gate.reason };
    const tid = gate.identity;
    const identity: ThreadsIdentity = storeIdentity(tid);
    const epoch = store.getThreadsFeedState(identity)?.epoch ?? null;
    if (epoch === null) return { outcome: 'paused', reason: 'no_epoch' };
    const thread = store.getThreadRow(threadId);
    if (!thread || thread.account_id !== identity.accountId || thread.origin !== identity.origin || thread.deleted_at !== null) {
      return { outcome: 'failed', code: 'unknown_thread' };
    }
    const before = store.getThreadHistoryState(threadId, epoch);
    const fromHead = before.next !== null && before.next.beforeSeq === null;
    if (before.next === null || (newestOnly && !fromHead)) return { outcome: 'complete', view: this.viewAt(threadId, epoch) };

    let page: ThreadHistoryPage;
    try {
      page = await transport.getMessages(threadId, {
        ...(before.next.beforeSeq !== null ? { beforeSeq: before.next.beforeSeq } : {}),
        limit: this.deps.pageLimit ?? THREADS_PAGE_DEFAULT_LIMIT,
      }, pinnedTo(tid));
    } catch (err) {
      return this.onError(err);
    }
    if (!this.deps.isRunning() || this.deps.isThreadsKilled()) return { outcome: 'paused', reason: 'not_running' };
    if (!stillSignedInAs(transport, tid)) return { outcome: 'paused', reason: 'identity_changed' };
    const res = await store.applyThreadHistoryPage(identity, threadId, page, {
      epoch, seedSync: fromHead && thread.synced_seq === 0,
    });
    if (!res.applied) {
      if (res.reason === 'invalid') {
        this.deps.captureSeamError('threads-history', new Error('history page could not be applied'), { errorKind: 'invalid_page' });
        return { outcome: 'failed', code: 'invalid_page' };
      }
      // fenced: the epoch moved while the page was on its way (nothing written); unknown_thread: deleted meanwhile.
      return { outcome: 'failed', code: res.reason };
    }
    const after = store.getThreadHistoryState(threadId, epoch);
    const view = this.viewAt(threadId, epoch);
    if (after.next !== null && after.next.beforeSeq === before.next.beforeSeq) {
      // The server answered with nothing below where it was asked: never ask for the same page in a loop.
      this.deps.logger.warn('[persistent-agents] a history page covered nothing new');
      return { outcome: 'complete', view: { ...view, hasMore: false } };
    }
    return { outcome: 'loaded', added: res.messageIds.length, view };
  }

  private onError(err: unknown): HistoryLoadResult {
    if (!isThreadsTransportError(err)) {
      this.deps.captureSeamError('threads-history', err, { errorKind: 'unexpected' });
      return { outcome: 'failed', code: 'unexpected' };
    }
    switch (err.kind) {
      case 'paused':
        return { outcome: 'paused', reason: err.code === THREADS_IDENTITY_CHANGED_CODE ? 'identity_changed' : 'unavailable' };
      case 'threads_disabled':
        return { outcome: 'paused', reason: 'threads_disabled' };
      case 'unexpected':
        this.deps.logger.warn('[persistent-agents] history page failed', { error: errorName(err) });
        this.deps.captureSeamError('threads-history', err, { errorKind: err.code });
        return { outcome: 'failed', code: err.code };
      default:
        return { outcome: 'failed', code: err.code };
    }
  }
}
