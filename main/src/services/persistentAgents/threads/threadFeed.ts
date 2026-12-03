/**
 * ThreadFeed — keeps this machine's copy of the signed-in account's threads current.
 *
 * Bootstrap is a snapshot (GET /snapshot), applied in one store transaction; after that the feed
 * (GET /events from the stored cursor), one page per transaction, until it reports no more. A `resync` answer
 * (the cursor is below the feed's pruned floor) or a `reset` answer (another epoch: a server restore) drops the
 * cursor, and the same run takes a new snapshot. The feed carries no bodies: a thread this machine has opened is
 * then synced (GET /threads/:id/sync) whenever its head or deliveriesHead differs from what is stored, so a
 * thread never opened here costs nothing but its summary.
 *
 * Every result is checked against the account, origin and epoch it was requested under: each call is pinned to
 * the identity read when the run started, a result that comes back after a stop or a sign-in change is
 * dropped, and the store compares it with the feed cursor (snapshot, feed page) or the account epoch and resume
 * positions (sync page) it was requested from, writing nothing on a mismatch.
 *
 * Paused, with no request made, while: persistent agents are off, the threads kill switch is set, nobody is
 * signed in, the transport refuses calls, or threads are switched off on the server (then only GET /state, which
 * answers while they are off, is asked every FEED_DISABLED_RECHECK_MS until they are back). Another account
 * signing in pauses the first one's work: its rows are left in place and the feed serves the new account.
 *
 * Timers: none at all while nobody is signed in or the transport is closed (locked, entitlement, update, the
 * start-up delay): the next kick (a sign-in or availability change) re-arms them. While threads are switched off
 * on the server, one wake-up at the next GET /state check instead of the tick; while the transport is blocked
 * until a known time, one wake-up then.
 *
 * Cadence: one unref'd 1 s tick. While the account-wide doorbell socket is open the feed is read every
 * THREADS_DOORBELL_POLL_MS (rings bring it forward); otherwise at the existing polling rate: every 5 s while
 * active (a post or a change in the last 10 min, a thread open on screen, posts pending), else backing off
 * 60 → 120 → 240 → 300 s. kick() runs now and coalesces with a run in flight (one rerun). stop() is synchronous;
 * nothing is read from the database while stopped.
 */
import {
  THREADS_DOORBELL_POLL_MS,
  THREADS_FEED_DEFAULT_LIMIT,
  THREADS_PAGE_DEFAULT_LIMIT,
  decodeFeedCursor,
  type RelayThreadsDoorbellFrame,
  type ThreadSyncPage,
} from '../../../../../shared/types/relayProtocol';
import type { LoggerLike } from '../../../orchestrator/types';
import type { PersistentAgentStore } from '../../../orchestrator/persistentAgents/persistentAgentStore';
import type { ThreadRow, ThreadsIdentity } from '../../../orchestrator/persistentAgents/rows';
import type { HistoryPager } from './historyPager';
import {
  THREADS_ERROR_CODES as CODE,
  THREADS_IDENTITY_CHANGED_CODE,
  isThreadsTransportError,
  type ThreadsCallOptions,
  type ThreadsTransport,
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

export const FEED_TICK_MS = 1_000;
export const FEED_ACTIVE_POLL_MS = 5_000;
export const FEED_IDLE_POLL_MIN_MS = 60_000;
export const FEED_IDLE_POLL_MAX_MS = 300_000;
export const FEED_ACTIVE_WINDOW_MS = 10 * 60_000;
/** While the doorbell socket is open: a slow head check, rings bring the next read forward. */
export const FEED_DOORBELL_POLL_MS = THREADS_DOORBELL_POLL_MS;
/** Snapshot and feed pages one run may apply before it yields. */
export const FEED_MAX_PAGES_PER_RUN = 20;
/** Sync pages one run may apply per thread before it moves on. */
export const SYNC_MAX_PAGES_PER_THREAD = 20;
/** Threads switched off on the server: how often GET /state is asked whether they are back. */
export const FEED_DISABLED_RECHECK_MS = 5 * 60_000;
export const FEED_DEFAULT_RATE_LIMIT_MS = 60_000;

/** The store methods the feed uses (the store stays the only writer). */
export type ThreadFeedStore = Pick<
  PersistentAgentStore,
  | 'getThreadsFeedState'
  | 'applyThreadsSnapshot'
  | 'applyThreadsFeedPage'
  | 'dropThreadsFeedCursor'
  | 'listThreadRows'
  | 'getThreadRow'
  | 'applyThreadSyncPage'
  | 'markThreadOpened'
  | 'recordThreadsSwitch'
>;

export interface ThreadFeedApplied {
  identity: ThreadsIdentity;
  /** The account epoch after the run. */
  epoch: number;
  /** A snapshot under a new epoch was applied (a server restore). */
  epochChanged: boolean;
}

export interface ThreadFeedDeps {
  store: ThreadFeedStore;
  transport: ThreadsTransport;
  /** Persistent agents are on (dev build, agents.enabled, their kill switch off). */
  isRunning(): boolean;
  isThreadsKilled(): boolean;
  now(): Date;
  /** Fake-timer seams. */
  setInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (t: ReturnType<typeof setInterval>) => void;
  logger: LoggerLike;
  captureSeamError: (seam: string, err: unknown, tags?: Record<string, string>) => void;
  /** Resolves once boot recovery ran; the tick is armed after it. */
  bootRecovered?: () => Promise<unknown>;
  /** The account-wide doorbell socket is open. */
  doorbellOpen?: () => boolean;
  /** This account has posts waiting to be sent (keeps the feed on the active cadence). */
  hasPendingPosts?: (identity: ThreadsIdentity) => boolean;
  /** After a run that applied a snapshot or feed rows (the post outbox's cue: an epoch it can claim under). */
  onApplied?: (e: ThreadFeedApplied) => void;
  /**
   * The server switched agent threads back on for this account after this machine recorded them off: the cue to
   * redo what a `threads_disabled` answer stopped (directory registration, the bind).
   */
  onThreadsEnabled?: () => void;
  /**
   * The history pager: an opened thread this machine never synced gets its newest page first, and thread sync
   * then starts above it (older records come by request). Without it, sync starts at the thread's first record.
   * When that page does not land (paused, failed, fenced), the thread is left for the next run: sync never
   * falls back to pulling the whole history forward.
   */
  history?: Pick<HistoryPager, 'ensureNewest'>;
  /**
   * A local connection the directory reported verified for the first time (a probe or a message picked up):
   * the connection lifecycle's cue (a verification wait, the verify checklist). Called after the apply committed.
   */
  onConnectionVerified?: (connectionId: string) => void;
}

export type ThreadFeedRunResult =
  | { outcome: 'synced'; changed: boolean; epochChanged: boolean }
  | { outcome: 'paused'; reason: ThreadsWorkPauseReason }
  | { outcome: 'failed'; code: string };

type RunOutcome =
  | { kind: 'synced'; changed: boolean; epochChanged: boolean }
  | { kind: 'paused'; reason: ThreadsWorkPauseReason; retryAtMs: number | null }
  | { kind: 'failed'; code: string; retryAfterMs: number | null };

/** Thrown inside a run when its result must be dropped (stopped, or another identity signed in). */
class Dropped extends Error {
  constructor(readonly reason: ThreadsWorkPauseReason) {
    super('thread feed result dropped');
  }
}

/** The thread's stored head or deliveriesHead differs from what this machine synced. */
export function threadNeedsSync(t: Pick<ThreadRow, 'head_seq' | 'synced_seq' | 'deliveries_head' | 'synced_deliveries_head'>): boolean {
  return (t.head_seq ?? 0) !== t.synced_seq || t.deliveries_head !== t.synced_deliveries_head;
}

export class ThreadFeed {
  private started = false;
  private readonly timer: ThreadsWorkTimer;
  /** Bumped on every start/stop: a run from an older generation applies nothing. */
  private gen = 0;
  private inFlight: Promise<ThreadFeedRunResult> | null = null;
  private rerun = false;
  private nextDueAt = 0;
  private idleIntervalMs = FEED_IDLE_POLL_MIN_MS;
  private errorAttempts = 0;
  private lastActivityAt = 0;
  private readonly openThreads = new Set<string>();
  /** Threads switched off on the server, for this account: ask GET /state again at this time. */
  private disabled: { key: string; recheckAt: number } | null = null;
  private lastResult: ThreadFeedRunResult | null = null;

  constructor(private readonly deps: ThreadFeedDeps) {
    this.timer = new ThreadsWorkTimer({
      setInterval: deps.setInterval,
      clearInterval: deps.clearInterval,
      now: () => this.nowMs(),
      periodMs: FEED_TICK_MS,
      minDelayMs: FEED_TICK_MS,
      onTick: () => this.tick(),
      onWake: () => this.kick(),
    });
  }

  private nowMs(): number {
    return this.deps.now().getTime();
  }

  private reportVerified(connectionIds: readonly string[]): void {
    for (const id of connectionIds) {
      try {
        this.deps.onConnectionVerified?.(id);
      } catch (err) {
        this.deps.captureSeamError('threads-feed', err, { errorKind: 'verified_listener' });
      }
    }
  }

  /**
   * Idempotent. Arms one unref'd tick (after boot recovery) when work can run now; the first run is due at once.
   * Signed out or with the transport closed, nothing is armed until a kick.
   */
  start(): void {
    if (this.started) return;
    this.started = true;
    const gen = ++this.gen;
    this.nextDueAt = 0;
    const arm = (): void => {
      if (!this.started || gen !== this.gen) return;
      this.rearm();
    };
    if (this.deps.bootRecovered) void this.deps.bootRecovered().then(arm, arm);
    else arm();
  }

  /** Sync, idempotent. Clears the tick; a run in flight finishes but applies nothing more. */
  stop(): void {
    this.gen += 1;
    this.started = false;
    this.timer.clear();
    this.inFlight = null;
    this.rerun = false;
  }

  /** Read the feed now; coalesces with a run in flight (exactly one rerun). */
  kick(): void {
    void this.kickAndWait();
  }

  /** Test seam and service hook: kick, then wait for the run chain to finish. */
  runNow(): Promise<ThreadFeedRunResult> {
    return this.kickAndWait();
  }

  /**
   * A doorbell ring (null = the socket opened: a sweep). A frame at or below the stored cursor in the stored
   * epoch announces nothing new and is ignored.
   */
  noteRing(frame: RelayThreadsDoorbellFrame | null): void {
    if (!this.started) return;
    if (frame !== null) {
      const id = this.deps.transport.identity();
      if (id === null) return;
      const fs = this.deps.store.getThreadsFeedState(storeIdentity(id));
      const at = decodeFeedCursor(fs?.cursor ?? null);
      if (fs && at !== null && fs.epoch === frame.epoch && at.epoch === frame.epoch && frame.seq <= at.changeSeq) return;
    }
    this.kick();
  }

  /** A post was made, or something happened that makes new records likely: poll actively for a while. */
  noteActivity(atMs: number = this.nowMs()): void {
    this.lastActivityAt = Math.max(this.lastActivityAt, atMs);
    this.pullNextDueIn(FEED_ACTIVE_POLL_MS);
  }

  /**
   * The thread is on screen: it is marked opened on this machine (so its records are synced here from now on)
   * and the feed polls actively while it stays open.
   */
  async noteThreadOpen(threadId: string): Promise<void> {
    this.openThreads.add(threadId);
    try {
      const marked = await this.deps.store.markThreadOpened(threadId);
      if (marked) this.kick();
      else this.pullNextDueIn(FEED_ACTIVE_POLL_MS);
    } catch (err) {
      this.deps.logger.warn('[persistent-agents] could not mark a thread opened', { error: errorName(err) });
    }
  }

  noteThreadClosed(threadId: string): void {
    this.openThreads.delete(threadId);
  }

  /** Test seam. */
  _state(): {
    nextDueAt: number; idleIntervalMs: number; inFlight: boolean; lastResult: ThreadFeedRunResult | null; timer: ThreadsWorkWake;
  } {
    return {
      nextDueAt: this.nextDueAt, idleIntervalMs: this.idleIntervalMs, inFlight: this.inFlight !== null, lastResult: this.lastResult,
      timer: this.timer.state(),
    };
  }

  /**
   * The timer this state calls for: the tick while the feed can read, a single wake-up at the next GET /state
   * check while threads are switched off on the server (or when a transport block ends), nothing otherwise.
   */
  private rearm(): void {
    if (!this.started) {
      this.timer.clear();
      return;
    }
    const want = threadsWorkWake(this.deps.transport, {
      started: true, running: this.deps.isRunning(), killed: this.deps.isThreadsKilled(),
    });
    if (want.kind !== 'periodic') {
      this.timer.set(want);
      return;
    }
    const id = this.deps.transport.identity();
    if (id !== null) {
      const key = identityKey(id);
      let off = this.disabled !== null && this.disabled.key === key;
      try {
        off = off || this.disabledNow(storeIdentity(id));
      } catch {
        // an unreadable store keeps the tick: the run reports it
      }
      if (off) {
        // The wake-up kicks a run, which does not consult nextDueAt itself: a failed state check's backoff
        // (nextDueAt) must hold the wake-up back, or a failing check would repeat at the timer's floor.
        const recheckAt = this.disabled !== null && this.disabled.key === key ? this.disabled.recheckAt : this.nowMs();
        this.timer.set({ kind: 'at', atMs: Math.max(recheckAt, this.nextDueAt) });
        return;
      }
    }
    this.timer.set(want);
  }

  // ---------------------------------------------------------------------------------------------

  private pullNextDueIn(ms: number): void {
    const soon = this.nowMs() + ms;
    if (this.nextDueAt > soon) this.nextDueAt = soon;
  }

  private tick(): void {
    if (!this.started || this.inFlight !== null) return;
    if (this.nowMs() < this.nextDueAt) return;
    void this.kickAndWait();
  }

  private kickAndWait(): Promise<ThreadFeedRunResult> {
    if (!this.started) return Promise.resolve({ outcome: 'paused', reason: 'stopped' });
    if (this.inFlight !== null) {
      this.rerun = true;
      return this.inFlight;
    }
    const gen = this.gen;
    const chain = (async (): Promise<ThreadFeedRunResult> => {
      let result: ThreadFeedRunResult;
      try {
        do {
          this.rerun = false;
          result = this.schedule(await this.runGuarded(gen), gen);
        } while (this.rerun && this.started && gen === this.gen);
      } finally {
        if (gen === this.gen) {
          this.inFlight = null;
          this.rearm();
        }
      }
      this.lastResult = result;
      return result;
    })();
    this.inFlight = chain;
    return chain;
  }

  /** Turns a run outcome into the next due time, and the public result. */
  private schedule(o: RunOutcome, gen: number): ThreadFeedRunResult {
    const now = this.nowMs();
    if (gen !== this.gen) return o.kind === 'synced' ? { outcome: 'paused', reason: 'stopped' } : this.publicResult(o);
    switch (o.kind) {
      case 'synced': {
        this.errorAttempts = 0;
        if (o.changed) this.lastActivityAt = now;
        this.nextDueAt = now + this.cadenceMs(now);
        break;
      }
      case 'paused':
        this.nextDueAt = o.retryAtMs ?? now + FEED_TICK_MS;
        break;
      case 'failed':
        this.errorAttempts += 1;
        this.nextDueAt = now + (o.retryAfterMs ?? threadsBackoffMs(this.errorAttempts));
        break;
    }
    return this.publicResult(o);
  }

  private publicResult(o: RunOutcome): ThreadFeedRunResult {
    switch (o.kind) {
      case 'synced':
        return { outcome: 'synced', changed: o.changed, epochChanged: o.epochChanged };
      case 'paused':
        return { outcome: 'paused', reason: o.reason };
      case 'failed':
        return { outcome: 'failed', code: o.code };
    }
  }

  /** The wait before the next read: the doorbell's slow check, the active rate, or the next idle step. */
  private cadenceMs(now: number): number {
    if (this.deps.doorbellOpen?.()) return FEED_DOORBELL_POLL_MS;
    if (this.isActive(now)) {
      this.idleIntervalMs = FEED_IDLE_POLL_MIN_MS;
      return FEED_ACTIVE_POLL_MS;
    }
    const wait = this.idleIntervalMs;
    this.idleIntervalMs = Math.min(this.idleIntervalMs * 2, FEED_IDLE_POLL_MAX_MS);
    return wait;
  }

  private isActive(now: number): boolean {
    if (this.lastActivityAt >= now - FEED_ACTIVE_WINDOW_MS) return true;
    if (this.openThreads.size > 0) return true;
    const id = this.deps.transport.identity();
    if (id !== null && this.deps.hasPendingPosts) {
      try {
        return this.deps.hasPendingPosts(storeIdentity(id));
      } catch {
        return false;
      }
    }
    return false;
  }

  private async runGuarded(gen: number): Promise<RunOutcome> {
    try {
      return await this.runOnce(gen);
    } catch (err) {
      if (err instanceof Dropped) {
        return { kind: 'paused', reason: err.reason, retryAtMs: err.reason === 'identity_changed' ? this.nowMs() : null };
      }
      if (gen === this.gen && isThreadsTransportError(err) && err.kind === 'threads_disabled') await this.recordSwitch(false);
      return this.onError(err, gen);
    }
  }

  /**
   * Record what the server said about the threads switch for the signed-in account, a snapshot or not (the desktop
   * then shows threads as paused and keeps pending posts). Best effort: the feed state is in memory anyway.
   */
  private async recordSwitch(enabled: boolean): Promise<void> {
    const id = this.deps.transport.identity();
    if (id === null) return;
    try {
      await this.deps.store.recordThreadsSwitch(storeIdentity(id), enabled);
    } catch (err) {
      this.deps.logger.warn('[persistent-agents] the threads switch could not be recorded', { error: errorName(err) });
    }
  }

  private onError(err: unknown, gen: number): RunOutcome {
    if (gen !== this.gen) return { kind: 'paused', reason: 'stopped', retryAtMs: null };
    const now = this.nowMs();
    if (!isThreadsTransportError(err)) {
      this.deps.captureSeamError('threads-feed', err, { errorKind: 'unexpected' });
      return { kind: 'failed', code: 'unexpected', retryAfterMs: FEED_IDLE_POLL_MAX_MS };
    }
    switch (err.kind) {
      case 'paused':
        return err.code === THREADS_IDENTITY_CHANGED_CODE
          ? { kind: 'paused', reason: 'identity_changed', retryAtMs: now }
          : { kind: 'paused', reason: 'unavailable', retryAtMs: null };
      case 'threads_disabled': {
        const id = this.deps.transport.identity();
        if (id !== null) this.disabled = { key: identityKey(id), recheckAt: now + FEED_DISABLED_RECHECK_MS };
        return { kind: 'paused', reason: 'threads_disabled', retryAtMs: now + FEED_DISABLED_RECHECK_MS };
      }
      case 'rate_limited':
        return { kind: 'failed', code: err.code, retryAfterMs: err.retryAfterMs ?? FEED_DEFAULT_RATE_LIMIT_MS };
      case 'device_auth':
      case 'not_entitled':
      case 'update_required':
        return { kind: 'paused', reason: 'unavailable', retryAtMs: now + FEED_IDLE_POLL_MAX_MS };
      case 'unexpected':
        this.deps.captureSeamError('threads-feed', err, { errorKind: err.code });
        return { kind: 'failed', code: err.code, retryAfterMs: FEED_IDLE_POLL_MAX_MS };
      default:
        return { kind: 'failed', code: err.code, retryAfterMs: err.retryAfterMs };
    }
  }

  private async runOnce(gen: number): Promise<RunOutcome> {
    const { transport, store } = this.deps;
    const gate = threadsWorkGate(transport, {
      started: this.started && gen === this.gen, running: this.deps.isRunning(), killed: this.deps.isThreadsKilled(),
    });
    if (!gate.ok) {
      // A closed entitlement gate still lets GET /state through, but nothing the feed reads needs less.
      return { kind: 'paused', reason: gate.reason, retryAtMs: null };
    }
    const tid = gate.identity;
    const identity = storeIdentity(tid);
    const call = pinnedTo(tid);
    const live = (): void => {
      if (gen !== this.gen || !this.started) throw new Dropped('stopped');
      if (!this.deps.isRunning()) throw new Dropped('not_running');
      if (this.deps.isThreadsKilled()) throw new Dropped('killed');
      if (!stillSignedInAs(transport, tid)) throw new Dropped('identity_changed');
    };

    const disabled = await this.checkServerDisabled(tid, identity, call, live);
    if (disabled !== null) return disabled;

    let changed = false;
    let epochChanged = false;
    let applied = false;
    let caughtUp = false;
    for (let pages = 0; pages < FEED_MAX_PAGES_PER_RUN; pages++) {
      const fs = store.getThreadsFeedState(identity);
      if (!fs || fs.cursor === null) {
        const snap = await transport.getSnapshot(call);
        live();
        const res = await store.applyThreadsSnapshot(identity, snap, { cursor: fs?.cursor ?? null });
        if (!res.applied) {
          if (res.reason === 'fenced') continue;
          this.deps.captureSeamError('threads-feed', new Error('snapshot could not be applied'), { errorKind: 'invalid_snapshot' });
          return { kind: 'failed', code: 'invalid_snapshot', retryAfterMs: null };
        }
        changed = true;
        applied = true;
        epochChanged = epochChanged || res.epochChanged;
        this.reportVerified(res.becameVerified);
        continue;
      }
      const from = fs.cursor;
      const page = await transport.getEvents({ cursor: from, limit: THREADS_FEED_DEFAULT_LIMIT }, call);
      live();
      if ('resync' in page || 'reset' in page) {
        // Below the pruned floor, or from another epoch: forget the cursor, take a snapshot next.
        await store.dropThreadsFeedCursor(identity, 'resync' in page ? 'feed resync' : 'feed reset');
        continue;
      }
      const res = await store.applyThreadsFeedPage(identity, page, { cursor: from });
      if (!res.applied) {
        if (res.reason === 'fenced') continue;
        this.deps.captureSeamError('threads-feed', new Error('feed page could not be applied'), { errorKind: 'invalid_page' });
        return { kind: 'failed', code: 'invalid_page', retryAfterMs: null };
      }
      applied = true;
      this.reportVerified(res.becameVerified);
      if (page.rows.length > 0) changed = true;
      if (!res.more) {
        caughtUp = true;
        break;
      }
    }
    // Out of pages for this run with more waiting: read on right after this run.
    if (!caughtUp) this.rerun = true;

    if (this.disabledNow(identity)) {
      // A snapshot or account row said threads are off: nothing else answers until they are back.
      this.disabled = { key: identityKey(tid), recheckAt: this.nowMs() + FEED_DISABLED_RECHECK_MS };
      return { kind: 'paused', reason: 'threads_disabled', retryAtMs: this.nowMs() + FEED_DISABLED_RECHECK_MS };
    }

    if (await this.syncOpenedThreads(identity, call, live)) changed = true;

    const fs = store.getThreadsFeedState(identity);
    if (applied && fs?.epoch !== null && fs?.epoch !== undefined) {
      try {
        this.deps.onApplied?.({ identity, epoch: fs.epoch, epochChanged });
      } catch (err) {
        this.deps.logger.warn('[persistent-agents] thread feed listener threw', { error: errorName(err) });
      }
    }
    return { kind: 'synced', changed, epochChanged };
  }

  private disabledNow(identity: ThreadsIdentity): boolean {
    const fs = this.deps.store.getThreadsFeedState(identity);
    return fs !== null && fs.cursor !== null && fs.threads_enabled === 0;
  }

  /**
   * While threads are switched off on the server for this account, only GET /state is asked (it answers while
   * they are off), every FEED_DISABLED_RECHECK_MS. Returns null when the feed may run.
   */
  private async checkServerDisabled(
    tid: ThreadsTransportIdentity, identity: ThreadsIdentity, call: ThreadsCallOptions, live: () => void,
  ): Promise<RunOutcome | null> {
    const key = identityKey(tid);
    if (this.disabled !== null && this.disabled.key !== key) this.disabled = null;
    if (this.disabled === null && !this.disabledNow(identity)) return null;
    const now = this.nowMs();
    if (this.disabled !== null && now < this.disabled.recheckAt) {
      return { kind: 'paused', reason: 'threads_disabled', retryAtMs: this.disabled.recheckAt };
    }
    const state = await this.deps.transport.getState(call);
    live();
    if (await this.deps.store.recordThreadsSwitch(identity, state.threadsEnabled) && state.threadsEnabled) {
      try {
        this.deps.onThreadsEnabled?.();
      } catch (err) {
        this.deps.logger.warn('[persistent-agents] thread feed listener threw', { error: errorName(err) });
      }
    }
    if (!state.threadsEnabled) {
      this.disabled = { key, recheckAt: now + FEED_DISABLED_RECHECK_MS };
      return { kind: 'paused', reason: 'threads_disabled', retryAtMs: now + FEED_DISABLED_RECHECK_MS };
    }
    this.disabled = null;
    if (this.disabledNow(identity)) {
      // The stored account row still says off: a snapshot brings it (and everything missed) up to date.
      await this.deps.store.dropThreadsFeedCursor(identity, 'threads enabled again');
    }
    return null;
  }

  /** Sync every opened thread of this account whose head or deliveriesHead moved. Returns whether anything changed. */
  private async syncOpenedThreads(identity: ThreadsIdentity, call: ThreadsCallOptions, live: () => void): Promise<boolean> {
    const { store, transport } = this.deps;
    let changed = false;
    for (const listed of store.listThreadRows(identity)) {
      if (listed.opened_at === null || listed.deleted_at !== null || !threadNeedsSync(listed)) continue;
      if (this.deps.history && listed.synced_seq === 0 && (listed.head_seq ?? 0) > 0) {
        const newest = await this.deps.history.ensureNewest(listed.id);
        live();
        // The newest page did not land: syncing from the first record now would pull the whole history
        // forward, which is what the newest page is there to avoid. The next run asks for it again.
        const after = store.getThreadRow(listed.id);
        if ((newest.outcome === 'paused' || newest.outcome === 'failed') && (after?.synced_seq ?? 0) === 0) continue;
      }
      for (let pages = 0; pages < SYNC_MAX_PAGES_PER_THREAD; pages++) {
        const fs = store.getThreadsFeedState(identity);
        const t = store.getThreadRow(listed.id);
        if (!fs || fs.epoch === null || !t || t.deleted_at !== null) break;
        if (pages > 0 && !threadNeedsSync(t)) break;
        const expected = { epoch: fs.epoch, afterSeq: t.synced_seq, deliveriesSince: t.synced_deliveries_head };
        let page: ThreadSyncPage;
        try {
          page = await transport.syncThread(t.id, {
            afterSeq: expected.afterSeq, deliveriesSince: expected.deliveriesSince, limit: THREADS_PAGE_DEFAULT_LIMIT,
          }, call);
        } catch (err) {
          // Deleted or unknown on the server: the feed reports what happened to it; the other threads go on.
          if (isThreadsTransportError(err) && (err.hasCode(CODE.thread_deleted) || err.hasCode(CODE.thread_not_found))) break;
          throw err;
        }
        live();
        const res = await store.applyThreadSyncPage(identity, t.id, page, expected);
        if (!res.applied) {
          if (res.reason === 'invalid') {
            this.deps.captureSeamError('threads-feed', new Error('sync page could not be applied'), { errorKind: 'invalid_sync' });
          }
          break;
        }
        if (res.messageIds.length > 0 || res.deliveriesChanged > 0) changed = true;
        if (!res.more) break;
      }
    }
    return changed;
  }
}

function identityKey(id: ThreadsTransportIdentity): string {
  return `${id.origin}\u0000${id.accountId}`;
}
