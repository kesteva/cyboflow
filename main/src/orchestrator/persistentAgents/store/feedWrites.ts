/**
 * Applying the account's thread snapshot and feed pages, each in ONE transaction.
 *
 * Snapshot (a new machine, a resync, or a new epoch after a server restore): replaces the directory mirror,
 * the threads, their members, summaries and read markers for this account and origin. It never touches
 * pending posts or pre-cut-over rows. For each thread, local sequenced records at or below clearedThrough
 * are deleted (write order). A thread of this account missing from the snapshot is deleted locally when the
 * epoch is unchanged or its id is among the deleted ids; after an epoch change any other missing thread is
 * kept and marked "not in your account". Local records a restore left behind are marked from each thread's
 * epoch boundaries. Under a new epoch, in the same transaction, posts this machine had attempted before it become
 * outcome unknown (never re-sent on their own: Resend), and the held ranges recorded under older epochs are
 * dropped (the history pager starts again from the head). Nothing is re-uploaded: the deletes in the delete ledger
 * are re-sent with their original bounds by the delete runner, and local records the restore left behind stay
 * where they are, marked "not in your account".
 *
 * Feed page: the current state of the entities that changed (agents, thread summaries with members, read
 * markers, deletions, delete operations (into the delete ledger), the account state). No bodies, no deliveries: those come through thread sync.
 *
 * Both are compare-and-set on the stored feed cursor the request was made from: a result that arrives
 * after another apply moved the cursor (or under another epoch) writes nothing and reports `fenced`.
 */
import {
  decodeFeedCursor,
  isThreadId,
  type ThreadsAccountState,
  type ThreadsFeedPage,
  type ThreadsSnapshot,
} from '../../../../../shared/types/relayProtocol';
import type { FeedStateRow, ThreadsIdentity } from '../rows';
import { cut } from './sanitize';
import { MAX_ERROR_CHARS, THREADS_QUEUE, type StoreCore } from './storeCore';
import {
  ThreadTouches,
  applyDirectoryAgentInTxn,
  applyReadMarkerInTxn,
  applyThreadSummaryInTxn,
  deleteThreadLocallyInTxn,
  markThreadNotInAccountInTxn,
  stampedFor,
} from './threadApply';
import { getFeedStateRow, getThreadRow } from './threadReads';
import { applyDeleteOperationInTxn } from './deleteLedgerWrites';
import { stopAttemptedPostsInTxn } from './postWrites';

export type FeedApplyRefusal = { applied: false; reason: 'fenced' | 'invalid' };

export type SnapshotApplyResult =
  | FeedApplyRefusal
  | {
    applied: true;
    /** The snapshot came under a different epoch than the one stored (a server restore). */
    epochChanged: boolean;
    /** Threads deleted locally by this snapshot. */
    deletedThreadIds: string[];
    /** Threads kept but marked "not in your account". */
    notInAccountThreadIds: string[];
    /** Posts attempted before the epoch change, now outcome unknown (a new epoch only). */
    outcomeUnknownPostIds: string[];
    /** Local connections the directory reported verified for the first time (round-trip evidence). */
    becameVerified: string[];
  };

export type FeedPageApplyResult =
  | FeedApplyRefusal
  | {
    applied: true; cursor: string; more: boolean; deletedThreadIds: string[];
    /** Local connections the directory reported verified for the first time (round-trip evidence). */
    becameVerified: string[];
  };

function accountColumns(a: ThreadsAccountState): unknown[] {
  return [
    a.threadsEnabled ? 1 : 0, a.history, a.historyGeneration, a.keptBytes, a.quotaBytes,
    a.historyFull ? 1 : 0, a.storeFull ? 1 : 0, a.userDisplayName === null ? null : cut(a.userDisplayName, 200),
  ];
}

function accountDiffers(row: FeedStateRow | null, a: ThreadsAccountState): boolean {
  if (!row) return true;
  const [te, h, hg, kb, qb, hf, sf, dn] = accountColumns(a);
  return row.threads_enabled !== te || row.history !== h || row.history_generation !== hg || row.kept_bytes !== kb
    || row.quota_bytes !== qb || row.history_full !== hf || row.store_full !== sf || row.user_display_name !== dn;
}

function writeAccountInTxn(core: StoreCore, identity: ThreadsIdentity, a: ThreadsAccountState, now: string): void {
  core.stmt(
    `INSERT INTO persistent_agent_feed_state
       (origin, account_id, threads_enabled, history, history_generation, kept_bytes, quota_bytes, history_full,
        store_full, user_display_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(origin, account_id) DO UPDATE SET
       threads_enabled = excluded.threads_enabled, history = excluded.history,
       history_generation = excluded.history_generation, kept_bytes = excluded.kept_bytes,
       quota_bytes = excluded.quota_bytes, history_full = excluded.history_full, store_full = excluded.store_full,
       user_display_name = excluded.user_display_name, updated_at = excluded.updated_at`,
  ).run(identity.origin, identity.accountId, ...accountColumns(a), now, now);
}

function isAccountState(a: unknown): a is ThreadsAccountState {
  if (typeof a !== 'object' || a === null) return false;
  const o = a as Record<string, unknown>;
  return typeof o.threadsEnabled === 'boolean' && (o.history === 'off' || o.history === 'on')
    && Number.isSafeInteger(o.historyGeneration) && Number.isSafeInteger(o.keptBytes) && Number.isSafeInteger(o.quotaBytes)
    && typeof o.historyFull === 'boolean' && typeof o.storeFull === 'boolean'
    && (o.userDisplayName === null || typeof o.userDisplayName === 'string');
}

export function applySnapshot(
  core: StoreCore, identity: ThreadsIdentity, snapshot: ThreadsSnapshot, expected: { cursor: string | null },
): Promise<SnapshotApplyResult> {
  return core.write<SnapshotApplyResult>(THREADS_QUEUE, () => {
    const decoded = decodeFeedCursor(snapshot.cursor);
    if (!Number.isSafeInteger(snapshot.epoch) || snapshot.epoch < 1 || decoded === null || decoded.epoch !== snapshot.epoch
      || !isAccountState(snapshot.account)) {
      return { result: { applied: false, reason: 'invalid' } as const, emits: [] };
    }
    const fs = getFeedStateRow(core, identity);
    if ((fs?.cursor ?? null) !== expected.cursor) return { result: { applied: false, reason: 'fenced' } as const, emits: [] };
    const now = core.iso();
    const touches = new ThreadTouches();
    const prevEpoch = fs?.epoch ?? null;
    // No stored epoch = nothing was synced under any epoch: never evidence enough to delete.
    const epochUnchanged = prevEpoch !== null && prevEpoch === snapshot.epoch;
    const newEpoch = prevEpoch !== null && !epochUnchanged ? snapshot.epoch : null;

    touches.historyChanged = accountDiffers(fs, snapshot.account);
    writeAccountInTxn(core, identity, snapshot.account, now);
    core.stmt(
      `UPDATE persistent_agent_feed_state SET epoch = ?, cursor = ?, snapshot_at = ?, last_error = NULL, updated_at = ?
        WHERE origin = ? AND account_id = ?`,
    ).run(snapshot.epoch, snapshot.cursor, now, now, identity.origin, identity.accountId);

    const becameVerified: string[] = [];
    for (const agent of snapshot.agents) {
      if (applyDirectoryAgentInTxn(core, identity, agent, now, becameVerified)) touches.agentsChanged = true;
    }

    const present = new Set<string>();
    for (const s of snapshot.threads) {
      const r = applyThreadSummaryInTxn(core, identity, s, { replaceReadMarker: true, newEpoch, accountEpoch: snapshot.epoch }, now);
      if (!r) continue;
      present.add(r.row.id);
      touches.touch(r.row, [...r.deletedMessageIds, ...r.leftBehindMessageIds]);
    }

    const deletedIds = new Set(snapshot.deletedThreadIds.filter(isThreadId));
    const deletedThreadIds: string[] = [];
    const notInAccountThreadIds: string[] = [];
    const local = core.stmt(
      `SELECT id, is_home, home_agent_id, deleted_at, not_in_account FROM persistent_agent_threads
        WHERE origin = ? AND account_id = ?`,
    ).all(identity.origin, identity.accountId) as Array<{
      id: string; is_home: number; home_agent_id: string | null; deleted_at: string | null; not_in_account: number;
    }>;
    for (const t of local) {
      if (present.has(t.id) || t.deleted_at !== null) continue;
      if (deletedIds.has(t.id)) {
        touches.touch(t, deleteThreadLocallyInTxn(core, t.id, now));
        deletedThreadIds.push(t.id);
      } else if (t.is_home === 1) {
        // A home thread is never deleted, only cleared. Missing means its agent is not registered yet
        // (left alone) or, after a restore, was registered after the restore point.
        const agent = core.stmt('SELECT directory_state FROM persistent_agents WHERE id = ?')
          .get(t.home_agent_id ?? t.id) as { directory_state: string } | undefined;
        if (newEpoch !== null && agent && agent.directory_state !== 'local' && t.not_in_account === 0) {
          touches.touch(t, markThreadNotInAccountInTxn(core, t.id, now));
          notInAccountThreadIds.push(t.id);
        }
      } else if (epochUnchanged) {
        touches.touch(t, deleteThreadLocallyInTxn(core, t.id, now));
        deletedThreadIds.push(t.id);
      } else if (t.not_in_account === 0) {
        touches.touch(t, markThreadNotInAccountInTxn(core, t.id, now));
        notInAccountThreadIds.push(t.id);
      }
    }
    let outcomeUnknownPostIds: string[] = [];
    if (newEpoch !== null) {
      outcomeUnknownPostIds = stopAttemptedPostsInTxn(core, identity, newEpoch, now, touches);
      // Held ranges are positions under one epoch: the old ones say nothing about the new line of seqs.
      core.stmt(
        `DELETE FROM persistent_agent_thread_ranges
          WHERE epoch != ? AND thread_id IN (SELECT id FROM persistent_agent_threads WHERE origin = ? AND account_id = ?)`,
      ).run(newEpoch, identity.origin, identity.accountId);
    }
    touches.threadsChanged = true;
    return {
      result: {
        applied: true, epochChanged: newEpoch !== null, deletedThreadIds, notInAccountThreadIds, outcomeUnknownPostIds, becameVerified,
      } as const,
      emits: touches.emits(),
    };
  });
}

export function applyFeedPage(
  core: StoreCore, identity: ThreadsIdentity, page: ThreadsFeedPage, expected: { cursor: string },
): Promise<FeedPageApplyResult> {
  return core.write<FeedPageApplyResult>(THREADS_QUEUE, () => {
    const fs = getFeedStateRow(core, identity);
    const from = decodeFeedCursor(expected.cursor);
    const to = decodeFeedCursor(page.cursor);
    if (from === null || to === null || to.epoch !== from.epoch || to.changeSeq < from.changeSeq || !Array.isArray(page.rows)) {
      return { result: { applied: false, reason: 'invalid' } as const, emits: [] };
    }
    if (!fs || fs.cursor !== expected.cursor || fs.epoch !== from.epoch) {
      return { result: { applied: false, reason: 'fenced' } as const, emits: [] };
    }
    const epoch = from.epoch;
    const now = core.iso();
    const touches = new ThreadTouches();
    const deletedThreadIds: string[] = [];
    const becameVerified: string[] = [];
    for (const row of page.rows) {
      switch (row.type) {
        case 'agent':
          if (applyDirectoryAgentInTxn(core, identity, row.agent, now, becameVerified)) touches.agentsChanged = true;
          break;
        case 'thread': {
          const r = applyThreadSummaryInTxn(core, identity, row.thread, { replaceReadMarker: false, newEpoch: null, accountEpoch: epoch }, now);
          if (r) touches.touch(r.row, [...r.deletedMessageIds, ...r.leftBehindMessageIds]);
          break;
        }
        case 'readMarker': {
          const t = getThreadRow(core, row.threadId);
          if (t && stampedFor(t, identity) && applyReadMarkerInTxn(core, t, row.readThrough, row.unread, now)) touches.touch(t);
          break;
        }
        case 'deleted': {
          const t = getThreadRow(core, row.threadId);
          if (t && stampedFor(t, identity) && t.deleted_at === null) {
            touches.touch(t, deleteThreadLocallyInTxn(core, t.id, now));
            deletedThreadIds.push(t.id);
          }
          break;
        }
        case 'operation':
          // The state of a delete: fills this machine's delete ledger (bound, done).
          switch (applyDeleteOperationInTxn(core, identity, row, now, epoch)) {
            case 'thread': touches.threadsChanged = true; break;
            case 'history': touches.historyChanged = true; break;
            default: break;
          }
          break;
        case 'account':
          if (isAccountState(row.account)) {
            if (accountDiffers(getFeedStateRow(core, identity), row.account)) touches.historyChanged = true;
            writeAccountInTxn(core, identity, row.account, now);
          }
          break;
      }
    }
    core.stmt(
      `UPDATE persistent_agent_feed_state SET cursor = ?, last_feed_at = ?, last_error = NULL, updated_at = ?
        WHERE origin = ? AND account_id = ?`,
    ).run(page.cursor, now, now, identity.origin, identity.accountId);
    return {
      result: { applied: true, cursor: page.cursor, more: page.more === true, deletedThreadIds, becameVerified } as const,
      emits: touches.emits(),
    };
  });
}

/**
 * GET /state or PUT /settings answered: the account state (option, sizes, quota, history generation). Conditional
 * on what this machine held when the call was sent: applied only when it is from the epoch held here (another
 * epoch means a restore the feed has not taken in yet) AND the feed cursor is still `expected.cursor`. A feed or
 * snapshot apply in between may have written a newer account state (another machine switched the option, or
 * deleted history), which an older answer must not overwrite; the feed brings the current state instead (the
 * account row changed, so it is in a later page). The history generation never goes down. Returns whether it
 * applied (false: the caller kicks the feed).
 */
export function applyAccountState(
  core: StoreCore, identity: ThreadsIdentity, state: ThreadsAccountState, expected: { cursor: string | null },
): Promise<boolean> {
  return core.write(THREADS_QUEUE, () => {
    const fs = getFeedStateRow(core, identity);
    if (!fs || fs.epoch === null || !isAccountState(state) || state.epoch !== fs.epoch || fs.cursor !== expected.cursor) {
      return { result: false, emits: [] };
    }
    const next: ThreadsAccountState = fs.history_generation !== null && fs.history_generation > state.historyGeneration
      ? { ...state, historyGeneration: fs.history_generation }
      : state;
    const changed = accountDiffers(fs, next);
    writeAccountInTxn(core, identity, next, core.iso());
    return { result: true, emits: changed ? [{ t: 'a', ev: { kind: 'history', agentId: null } }] : [] };
  });
}

/**
 * The server said whether agent threads are switched on for this account (GET /state, or a `threads_disabled`
 * answer), possibly before any snapshot was taken here: record it on the account row, so the threads read as paused
 * (or no longer paused) whatever the feed has applied. Off creates the row when there is none yet; on only lifts an
 * off this machine recorded (the next snapshot brings the rest of the account state). Returns whether it changed.
 */
export function recordThreadsSwitch(core: StoreCore, identity: ThreadsIdentity, enabled: boolean): Promise<boolean> {
  return core.write(THREADS_QUEUE, () => {
    const fs = getFeedStateRow(core, identity);
    const value = enabled ? 1 : 0;
    if (fs ? fs.threads_enabled === value : enabled) return { result: false, emits: [] };
    const now = core.iso();
    core.stmt(
      `INSERT INTO persistent_agent_feed_state (origin, account_id, threads_enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(origin, account_id) DO UPDATE SET threads_enabled = excluded.threads_enabled, updated_at = excluded.updated_at`,
    ).run(identity.origin, identity.accountId, value, now, now);
    return { result: true, emits: [{ t: 'a', ev: { kind: 'threads', agentId: null } }] };
  });
}

/**
 * Forget the feed position (a `resync` or `reset` answer): the next round takes a snapshot. Rows stay; the
 * snapshot reconciles them.
 */
export function dropFeedCursor(core: StoreCore, identity: ThreadsIdentity, error: string | null): Promise<void> {
  return core.write(THREADS_QUEUE, () => {
    const now = core.iso();
    core.stmt(
      `UPDATE persistent_agent_feed_state SET cursor = NULL, last_error = ?, updated_at = ? WHERE origin = ? AND account_id = ?`,
    ).run(cut(error, MAX_ERROR_CHARS), now, identity.origin, identity.accountId);
    return { result: undefined, emits: [] };
  });
}
