/**
 * PostOutbox — sends this machine's thread posts.
 *
 * A post is a pending row first (store.enqueueThreadPost), then the idempotent POST /threads/:id/messages named
 * by its clientOpId. The answer's record promotes the pending row in place. Because the relay answers a repeat
 * of a clientOpId with the original record, a send whose response was lost is simply sent again with the same
 * clientOpId: there is no ambiguous state and no reconcile step.
 *
 * - Every post names the history generation and the account epoch this machine holds (expectHistoryGeneration,
 *   expectEpoch). A 409 stale_generation is answered by refreshing the generation (from the error's details,
 *   else GET /state) and sending once more; a 409 stale_epoch means a server restore this machine has not taken
 *   in yet: the post waits for the feed's new snapshot. A history generation only moves on "Delete history in my
 *   account", so a post queued before such a delete on a machine that had not heard of it is uploaded after it,
 *   under the new generation (and is not erased by it). The generation check keeps a record from landing under a
 *   generation the delete already erased; it does not stop the post. Whether such a post should stop as failed
 *   with Resend instead is an open owner decision.
 * - A post records the epoch of its first attempt (store.claimThreadPost). After an epoch change an attempted
 *   post is never re-sent on its own: the claim turns it into outcome_unknown, frozen where it was, and only
 *   resend() makes it pending again.
 * - Transient failures retry with backoff (or the server's Retry-After); terminal failures keep the text with a
 *   reason, frozen at the place the post had.
 * - A repeat whose record the relay no longer serves (cleared, expired or erased after it was taken, or a cut-over
 *   re-post whose imported record is gone) is answered 400 invalid_request naming clientOpId: the post was taken
 *   earlier, so it is settled as posted with no record (acceptedEarlier), never failed and never offered Resend.
 * - A post is only ever claimed under the account it was written under, and every send is pinned to that
 *   identity: nothing is sent under another account. Another account signing in pauses the first account's
 *   posts; they wait in place.
 * - One run at a time, posts of a thread in insert order (the claim holds a later post back while an earlier one
 *   is pending). A claim is a lease: a send interrupted by a stop or a crash is sent again after the lease.
 *
 * Paused, with nothing claimed, while persistent agents are off, the threads kill switch is set, nobody is
 * signed in, the transport refuses calls, the feed has not established the account's epoch yet, or threads are
 * switched off on the server.
 *
 * Timers: the 5 s sweep runs only while posts can be sent. Signed out, the transport closed, the kill switch set,
 * or threads switched off on the server, no timer runs at all (a change to one of these while the sweep is armed
 * stops it at the next sweep or run); a kick (a sign-in or availability change, the feed applying a snapshot that
 * says threads are back, a new post) re-arms it. While the transport is blocked until a known time, one wake-up
 * then.
 */
import { isHomeThreadId, type ThreadRecordView } from '../../../../../shared/types/relayProtocol';
import { isConnectorCallable } from '../../../../../shared/types/persistentAgents';
import type { LoggerLike } from '../../../orchestrator/types';
import type { ClaimedPost, PersistentAgentStore } from '../../../orchestrator/persistentAgents/persistentAgentStore';
import { parseIdList, parseLinks, type FeedStateRow, type ThreadsIdentity } from '../../../orchestrator/persistentAgents/rows';
import {
  THREADS_ERROR_CODES as CODE,
  THREADS_IDENTITY_CHANGED_CODE,
  isThreadsTransportError,
  type ThreadsCallOptions,
  type ThreadsTransport,
  type ThreadsTransportError,
  type ThreadsTransportIdentity,
} from '../threadsContract';
import {
  errorName,
  pinnedTo,
  stillSignedInAs,
  storeIdentity,
  threadsBackoffMs,
  threadsWorkGate,
  threadsWorkWake,
  ThreadsWorkTimer,
  type ThreadsWorkPauseReason,
  type ThreadsWorkWake,
} from './threadsWork';
import { acceptedEarlier } from './threadsErrors';

export const POST_SWEEP_MS = 5_000;
/** How long a claim holds a post: longer than a request may take. */
export const POST_LEASE_MS = 60_000;
export const POST_DEFAULT_RATE_LIMIT_MS = 60_000;
/** Threads switched off on the server, or the account/device needs attention: try again after this. */
export const POST_PAUSED_RETRY_MS = 5 * 60_000;
export const POST_STORE_FULL_RETRY_MS = 5 * 60_000;
export const POST_UNEXPECTED_RETRY_MS = 5 * 60_000;

/** The reasons a post keeps (user-facing, fixed text; never a server body). */
export const POST_FAILURE_COPY = {
  deleted: 'This thread was deleted on another computer.',
  missing: 'This thread no longer exists in your account.',
  archived: 'This thread is archived.',
  tooLarge: 'This message is too long.',
  invalid: 'This message was refused as invalid.',
  refused: 'This message was refused by cyboflow cloud.',
  storeFull: 'Your account storage is full. The message will be sent when space is freed.',
  disabled: 'Threads are switched off for now. The message will be sent when they are back.',
  waiting: 'Waiting to reach cyboflow cloud.',
} as const;

export type PostOutboxStore = Pick<
  PersistentAgentStore,
  'getThreadsFeedState' | 'hasPendingThreadPosts' | 'claimThreadPost' | 'settleThreadPost' | 'resendThreadPost'
>;

export interface PostOutboxDeps {
  store: PostOutboxStore;
  transport: ThreadsTransport;
  isRunning(): boolean;
  isThreadsKilled(): boolean;
  now(): Date;
  /** Default 0.8–1.2; tests pass () => 1. */
  jitter?: () => number;
  setInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (t: ReturnType<typeof setInterval>) => void;
  logger: LoggerLike;
  captureSeamError: (seam: string, err: unknown, tags?: Record<string, string>) => void;
  /** A post was sequenced (the feed's cue to read soon). */
  onPosted?: (e: { identity: ThreadsIdentity; threadId: string; record: ThreadRecordView }) => void;
  /** The server is on a newer epoch than this machine: the feed should read now (it will take a snapshot). */
  onRefreshNeeded?: () => void;
}

export type PostOutboxRunResult =
  | { outcome: 'idle'; sent: number }
  | { outcome: 'paused'; reason: ThreadsWorkPauseReason | 'no_epoch'; sent: number }
  | { outcome: 'waiting'; sent: number };

/** What one send did, and whether the run goes on to the next post. */
type SendStep = { next: boolean; sent: boolean };

class Dropped extends Error {
  constructor(readonly reason: ThreadsWorkPauseReason) {
    super('post outbox result dropped');
  }
}

export class PostOutbox {
  private started = false;
  private readonly timer: ThreadsWorkTimer;
  private gen = 0;
  private inFlight: Promise<PostOutboxRunResult> | null = null;
  private rerun = false;
  /** Threads switched off on the server: no claim before this time. */
  private pausedUntil = 0;
  private readonly jitter: () => number;

  constructor(private readonly deps: PostOutboxDeps) {
    this.jitter = deps.jitter ?? (() => 0.8 + Math.random() * 0.4);
    this.timer = new ThreadsWorkTimer({
      setInterval: deps.setInterval,
      clearInterval: deps.clearInterval,
      now: () => this.nowMs(),
      periodMs: POST_SWEEP_MS,
      minDelayMs: POST_SWEEP_MS,
      onTick: () => this.sweep(),
      onWake: () => this.kick(),
    });
  }

  private nowMs(): number {
    return this.deps.now().getTime();
  }

  /** Idempotent: arms the 5 s sweep when posts can be sent now (otherwise the next kick does). */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.gen += 1;
    this.rearm();
  }

  /** Sync, idempotent: no new claims; a send in flight is not settled (its lease runs out, it is sent again). */
  stop(): void {
    this.gen += 1;
    this.started = false;
    this.timer.clear();
    this.inFlight = null;
    this.rerun = false;
  }

  /**
   * Every 5 s: a run when this account has posts waiting (a cheap read, no write, otherwise). A sweep that runs
   * nothing re-evaluates the timer itself, since only a run re-arms it otherwise: threads switched off on the
   * server, the kill switch set or the transport closing while nothing is pending stop the sweep here.
   */
  sweep(): void {
    if (!this.started || this.inFlight !== null) return;
    if (this.sweepFindsPending()) this.kick();
    else this.rearm();
  }

  private sweepFindsPending(): boolean {
    if (!this.deps.isRunning() || this.deps.isThreadsKilled()) return false;
    const id = this.deps.transport.identity();
    if (id === null) return false;
    try {
      return this.deps.store.hasPendingThreadPosts(storeIdentity(id));
    } catch (err) {
      this.deps.logger.warn('[persistent-agents] post sweep failed', { error: errorName(err) });
      return false;
    }
  }

  /** A new post, or the feed applied something: run now; coalesces with a run in flight (one rerun). */
  kick(): void {
    void this.kickAndWait();
  }

  /** Test seam and service hook: kick, then wait until the run chain finished. */
  runNow(): Promise<PostOutboxRunResult> {
    return this.kickAndWait();
  }

  /** Resend a failed or outcome-unknown post under the signed-in account (same clientOpId), then run. */
  async resend(messageId: string): Promise<void> {
    const id = this.deps.transport.identity();
    if (id === null) throw new Error('Sign in to resend this message.');
    await this.deps.store.resendThreadPost(storeIdentity(id), messageId);
    this.kick();
  }

  /** Test seam: the timer the outbox holds now. */
  _timer(): ThreadsWorkWake {
    return this.timer.state();
  }

  // ---------------------------------------------------------------------------------------------

  /** The sweep while posts can be sent; nothing signed out, with the transport closed or threads off on the server. */
  private rearm(): void {
    if (!this.started) {
      this.timer.clear();
      return;
    }
    const want = threadsWorkWake(this.deps.transport, {
      started: true, running: this.deps.isRunning(), killed: this.deps.isThreadsKilled(),
    });
    if (want.kind === 'periodic') {
      const id = this.deps.transport.identity();
      try {
        if (id !== null && this.deps.store.getThreadsFeedState(storeIdentity(id))?.threads_enabled === 0) {
          this.timer.clear();
          return;
        }
      } catch {
        // an unreadable store keeps the sweep: the run reports it
      }
    }
    this.timer.set(want);
  }

  private kickAndWait(): Promise<PostOutboxRunResult> {
    if (!this.started) return Promise.resolve({ outcome: 'paused', reason: 'stopped', sent: 0 });
    if (this.inFlight !== null) {
      this.rerun = true;
      return this.inFlight;
    }
    const gen = this.gen;
    const chain = (async (): Promise<PostOutboxRunResult> => {
      let result: PostOutboxRunResult = { outcome: 'idle', sent: 0 };
      let sent = 0;
      try {
        do {
          this.rerun = false;
          result = await this.runGuarded(gen);
          sent += result.sent;
        } while (this.rerun && this.started && gen === this.gen);
      } finally {
        if (gen === this.gen) {
          this.inFlight = null;
          this.rearm();
        }
      }
      return { ...result, sent };
    })();
    this.inFlight = chain;
    return chain;
  }

  private async runGuarded(gen: number): Promise<PostOutboxRunResult> {
    let sent = 0;
    try {
      return await this.runOnce(gen, (n) => { sent = n; });
    } catch (err) {
      if (err instanceof Dropped) return { outcome: 'paused', reason: err.reason, sent };
      this.deps.captureSeamError('threads-post', err, { errorKind: 'unexpected' });
      return { outcome: 'waiting', sent };
    }
  }

  private async runOnce(gen: number, progress: (sent: number) => void): Promise<PostOutboxRunResult> {
    const { transport, store } = this.deps;
    const gate = threadsWorkGate(transport, {
      started: this.started && gen === this.gen, running: this.deps.isRunning(), killed: this.deps.isThreadsKilled(),
    });
    if (!gate.ok) return { outcome: 'paused', reason: gate.reason, sent: 0 };
    const tid = gate.identity;
    const identity = storeIdentity(tid);
    const live = (): void => {
      if (gen !== this.gen || !this.started) throw new Dropped('stopped');
      if (!this.deps.isRunning()) throw new Dropped('not_running');
      if (this.deps.isThreadsKilled()) throw new Dropped('killed');
      if (!stillSignedInAs(transport, tid)) throw new Dropped('identity_changed');
    };
    let sent = 0;
    for (;;) {
      live();
      if (this.nowMs() < this.pausedUntil) return { outcome: 'paused', reason: 'threads_disabled', sent };
      const fs = store.getThreadsFeedState(identity);
      // No epoch yet: the feed has not taken this account's snapshot, so there is nothing to claim under.
      if (!fs || fs.epoch === null || fs.history_generation === null) return { outcome: 'paused', reason: 'no_epoch', sent };
      if (fs.threads_enabled === 0) return { outcome: 'paused', reason: 'threads_disabled', sent };
      if (!store.hasPendingThreadPosts(identity)) return { outcome: 'idle', sent };
      const claim = await store.claimThreadPost(identity, { epoch: fs.epoch, now: this.deps.now(), leaseMs: POST_LEASE_MS });
      if (!claim) return { outcome: 'idle', sent };
      const step = await this.sendOne(claim, fs, tid, identity, live);
      if (step.sent) {
        sent += 1;
        progress(sent);
      }
      if (!step.next) return { outcome: 'waiting', sent };
    }
  }

  private async sendOne(
    claim: ClaimedPost, fs: FeedStateRow, tid: ThreadsTransportIdentity, identity: ThreadsIdentity, live: () => void,
  ): Promise<SendStep> {
    const { row, attempt } = claim;
    const epoch = fs.epoch ?? 0;
    let historyGeneration = fs.history_generation ?? 0;
    const call = pinnedTo(tid);
    for (let refreshed = false; ;) {
      try {
        const res = await this.deps.transport.postMessage(row.thread_id, {
          clientOpId: row.client_op_id ?? '',
          body: row.body,
          links: parseLinks(row.links_json),
          mentions: parseIdList(row.mentions_json),
          expectHistoryGeneration: historyGeneration,
          expectEpoch: epoch,
        }, call);
        // A result after a stop or a sign-in change is not applied: the lease runs out and the post is sent
        // again under its own account, where the relay answers with this same record.
        live();
        const settled = await this.deps.store.settleThreadPost(identity, row.id, { attempt }, {
          kind: 'posted', record: res.record, epoch,
        });
        if (settled !== 'applied') {
          // fenced: the account epoch changed while the post was on its way (a server restore this machine has
          // taken in meanwhile). Nothing was written: the row stays pending with the epoch of its first attempt,
          // so the next claim turns it into outcome_unknown and it is never re-sent on its own. stale: the claim
          // was lost (lease) or the answer could not be applied; thread sync brings the record.
          return { next: true, sent: false };
        }
        try {
          this.deps.onPosted?.({ identity, threadId: row.thread_id, record: res.record });
        } catch (err) {
          this.deps.logger.warn('[persistent-agents] post listener threw', { error: errorName(err) });
        }
        return { next: true, sent: true };
      } catch (err) {
        if (err instanceof Dropped) throw err;
        if (!refreshed && isThreadsTransportError(err) && err.hasCode(CODE.stale_generation)) {
          refreshed = true;
          const fresh = await this.freshHistoryGeneration(err, epoch, call);
          live();
          if (fresh !== null) {
            historyGeneration = fresh;
            this.deps.onRefreshNeeded?.();
            continue;
          }
        }
        return this.settleFailure(claim, identity, err, live);
      }
    }
  }

  /** The current history generation after a stale_generation answer, or null when the epoch moved too. */
  private async freshHistoryGeneration(err: ThreadsTransportError, epoch: number, call: ThreadsCallOptions): Promise<number | null> {
    const d = err.detailsOf(CODE.stale_generation);
    if (d && typeof d.historyGeneration === 'number' && Number.isSafeInteger(d.historyGeneration)) return d.historyGeneration;
    if (!isConnectorCallable(this.deps.transport.availability({ lifecycle: true }))) return null;
    try {
      const state = await this.deps.transport.getState(call);
      return state.epoch === epoch ? state.historyGeneration : null;
    } catch {
      return null;
    }
  }

  private retryAt(ms: number): string {
    return new Date(this.nowMs() + ms).toISOString();
  }

  private async settleFailure(claim: ClaimedPost, identity: ThreadsIdentity, err: unknown, live: () => void): Promise<SendStep> {
    const { row, attempt } = claim;
    const settle = async (outcome: Parameters<PostOutboxStore['settleThreadPost']>[3]): Promise<void> => {
      await this.deps.store.settleThreadPost(identity, row.id, { attempt }, outcome);
    };
    const retry = async (ms: number, error: string | null): Promise<void> => {
      await settle({ kind: 'retry', nextAttemptAt: this.retryAt(ms), error });
    };
    const failed = async (error: string): Promise<SendStep> => {
      await settle({ kind: 'failed', error });
      return { next: true, sent: false };
    };
    const backoff = (): number => threadsBackoffMs(attempt) * this.jitter();

    if (!isThreadsTransportError(err)) {
      this.deps.captureSeamError('threads-post', err, { errorKind: 'unexpected' });
      await retry(POST_UNEXPECTED_RETRY_MS, POST_FAILURE_COPY.waiting);
      return { next: false, sent: false };
    }
    switch (err.kind) {
      case 'paused':
        // Refused without network (signed out, another account, the transport closed): due again at once.
        await retry(0, null);
        if (err.code === THREADS_IDENTITY_CHANGED_CODE) live();
        return { next: false, sent: false };
      case 'threads_disabled':
        this.pausedUntil = this.nowMs() + POST_PAUSED_RETRY_MS;
        await retry(POST_PAUSED_RETRY_MS, POST_FAILURE_COPY.disabled);
        return { next: false, sent: false };
      case 'rate_limited':
        await retry(err.retryAfterMs ?? POST_DEFAULT_RATE_LIMIT_MS, null);
        return { next: false, sent: false };
      case 'device_auth':
      case 'not_entitled':
      case 'update_required':
        await retry(POST_PAUSED_RETRY_MS, POST_FAILURE_COPY.waiting);
        return { next: false, sent: false };
      case 'network':
      case 'server_error':
      case 'unavailable':
      case 'bad_response':
        await retry(err.retryAfterMs ?? backoff(), POST_FAILURE_COPY.waiting);
        return { next: false, sent: false };
      case 'stale':
        // stale_epoch (or a stale generation that could not be refreshed): this machine is behind the server.
        // The post waits; once the feed takes the new epoch's snapshot the claim decides what becomes of it.
        await retry(0, null);
        this.deps.onRefreshNeeded?.();
        return { next: false, sent: false };
      case 'store_full':
        await retry(POST_STORE_FULL_RETRY_MS, POST_FAILURE_COPY.storeFull);
        return { next: false, sent: false };
      case 'gone':
        return failed(POST_FAILURE_COPY.deleted);
      case 'not_found':
        // A home thread the relay does not know yet: its agent is not registered. Wait for it.
        if (isHomeThreadId(row.thread_id)) {
          await retry(backoff(), POST_FAILURE_COPY.waiting);
          return { next: true, sent: false };
        }
        return failed(POST_FAILURE_COPY.missing);
      case 'invalid':
        if (row.client_op_id !== null && acceptedEarlier(err, row.client_op_id)) {
          await settle({ kind: 'accepted_unheld' });
          return { next: true, sent: true };
        }
        return failed(err.hasCode(CODE.message_too_large) ? POST_FAILURE_COPY.tooLarge : POST_FAILURE_COPY.invalid);
      case 'conflict':
        if (err.hasCode(CODE.thread_archived)) return failed(POST_FAILURE_COPY.archived);
        if (err.hasCode(CODE.thread_deleting)) return failed(POST_FAILURE_COPY.deleted);
        return failed(POST_FAILURE_COPY.refused);
      case 'unexpected':
        this.deps.captureSeamError('threads-post', err, { errorKind: err.code });
        await retry(POST_UNEXPECTED_RETRY_MS, POST_FAILURE_COPY.waiting);
        return { next: false, sent: false };
    }
  }
}
