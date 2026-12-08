/**
 * Thread rows this machine makes itself: an agent's home thread (thread id = agent id, one member, created in
 * the same transaction as the agent), a thread this machine created or changed on cyboflow cloud (from the
 * answer, before the feed brings the same state), and the per-machine "opened here" mark that decides which
 * threads get their bodies synced.
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline).
 */
import { THREAD_BAND_LEGACY, THREAD_BAND_PENDING, THREAD_BAND_SEQUENCED } from '../../../../../shared/types/persistentAgents';
import {
  TURN_LIMIT_MAX,
  TURN_LIMIT_MIN,
  type MarkReadResponse,
  type ThreadPosition,
  type ThreadRoundView,
  type ThreadSummaryView,
} from '../../../../../shared/types/relayProtocol';
import type { ThreadMessageRow, ThreadsIdentity } from '../rows';
import { THREADS_QUEUE, a, threadEmit, type StoreCore } from './storeCore';
import { getFeedStateRow, getThreadMessageRow, getThreadRow } from './threadReads';
import { homeThreadUnread } from './reads';
import { ThreadTouches, applyReadMarkerInTxn, applyThreadSummaryInTxn, stampedFor } from './threadApply';

/**
 * Create the agent's home thread when it does not exist yet. Runs INSIDE the caller's transaction (createAgent).
 * Stamped with the account when one is known; an unstamped home thread takes the account of the first relay
 * report about it. Returns true when it was created.
 */
export function ensureHomeThreadInTxn(core: StoreCore, agentId: string, identity: ThreadsIdentity | null, now: string): boolean {
  const created = core.stmt(
    `INSERT OR IGNORE INTO persistent_agent_threads (id, account_id, origin, is_home, home_agent_id, created_at, updated_at)
     VALUES (?, ?, ?, 1, ?, ?, ?)`,
  ).run(agentId, identity?.accountId ?? null, identity?.origin ?? null, agentId, now, now).changes === 1;
  core.stmt(
    `INSERT OR IGNORE INTO persistent_agent_thread_members (thread_id, agent_id, joined_seq, created_at, updated_at)
     VALUES (?, ?, 0, ?, ?)`,
  ).run(agentId, agentId, now, now);
  return created;
}

/**
 * The agent row is going away before it ever did anything (an aborted create): drop its home thread too,
 * when nothing was ever written to it. Runs INSIDE the caller's transaction.
 */
export function dropEmptyHomeThreadInTxn(core: StoreCore, agentId: string): void {
  core.stmt(
    `DELETE FROM persistent_agent_threads
      WHERE id = ? AND is_home = 1
        AND NOT EXISTS (SELECT 1 FROM persistent_agent_thread_messages WHERE thread_id = ?)`,
  ).run(agentId, agentId);
}

/** The next order key at the end of a thread's pre-cut-over rows (band 0). Runs INSIDE a transaction. */
export function nextLegacyOrderKey(core: StoreCore, threadId: string): number {
  const r = core.stmt(
    `SELECT COALESCE(MAX(order_key), 0) AS n FROM persistent_agent_thread_messages WHERE thread_id = ? AND band = ${THREAD_BAND_LEGACY}`,
  ).get(threadId) as { n: number };
  return r.n + 1;
}

/**
 * The user dismisses a thread deleted everywhere that this machine still shows for what only it held (unsent posts
 * and pre-cut-over rows, kept with their text when the delete was applied): those rows go, and the thread leaves
 * the list (listVisibleThreadRows). The row stays with deleted_at, so a delete this machine still owes the account
 * keeps it deleted. Returns false for a thread that is not deleted.
 */
export function dismissDeletedThread(core: StoreCore, threadId: string): Promise<boolean> {
  return core.write(THREADS_QUEUE, () => {
    const thread = getThreadRow(core, threadId);
    if (!thread || thread.deleted_at === null) return { result: false, emits: [] };
    const ids = (core.stmt(
      `SELECT id FROM persistent_agent_thread_messages WHERE thread_id = ? AND band IN (${THREAD_BAND_LEGACY}, ${THREAD_BAND_PENDING})`,
    ).all(threadId) as Array<{ id: string }>).map((r) => r.id);
    core.stmt(
      `DELETE FROM persistent_agent_thread_messages WHERE thread_id = ? AND band IN (${THREAD_BAND_LEGACY}, ${THREAD_BAND_PENDING})`,
    ).run(threadId);
    const touches = new ThreadTouches();
    touches.touch(thread, ids);
    return { result: true, emits: touches.emits() };
  });
}

/**
 * A note this machine writes itself into an agent's home thread (a local connection switch), as a pre-cut-over
 * row at the end of that band. `noteKey` makes it idempotent (kept in legacy_remote_event_id). Runs INSIDE the
 * caller's transaction; returns the row id, or null when the note was already there or there is no home thread.
 */
export function insertLocalNoteInTxn(
  core: StoreCore, agentId: string, connectionId: string | null, body: string, noteKey: string, now: string,
): string | null {
  const thread = getThreadRow(core, agentId);
  if (!thread) return null;
  const dup = core.stmt(
    `SELECT 1 FROM persistent_agent_thread_messages WHERE thread_id = ? AND band = ${THREAD_BAND_LEGACY} AND legacy_remote_event_id = ?`,
  ).get(agentId, noteKey);
  if (dup !== undefined) return null;
  const id = core.newId();
  core.stmt(
    `INSERT INTO persistent_agent_thread_messages
       (id, thread_id, account_id, origin, band, order_key, record_kind, sender_kind, addressed_all, addressed_json, body,
        links_json, at, legacy_direction, legacy_author, legacy_kind, legacy_connection_id, legacy_remote_event_id,
        created_at, updated_at)
     VALUES (?, ?, NULL, NULL, ${THREAD_BAND_LEGACY}, ?, 'system', 'system', 0, '[]', ?, '[]', ?, 'local', 'local', 'system', ?, ?, ?, ?)`,
  ).run(id, agentId, nextLegacyOrderKey(core, agentId), body, now, connectionId, noteKey, now, now);
  return id;
}

/** The user opened this thread on this machine: from now on its records are synced here. */
export function markThreadOpened(core: StoreCore, threadId: string): Promise<boolean> {
  return core.write(THREADS_QUEUE, () => {
    const row = getThreadRow(core, threadId);
    if (!row || row.opened_at !== null) return { result: false, emits: [] };
    const now = core.iso();
    core.stmt('UPDATE persistent_agent_threads SET opened_at = ?, updated_at = ? WHERE id = ? AND opened_at IS NULL')
      .run(now, now, threadId);
    return { result: true, emits: [threadEmit(row, 'thread', [])] };
  });
}

/** What marking a thread read here did, and the position to send to the account (null: nothing sequenced). */
export interface LocalReadResult {
  /** The thread's unread count on this machine after the mark (the agent's count for a home thread). */
  unread: number;
  /** The newest sequenced position at or before the mark, for POST /threads/:id/read. */
  readThrough: ThreadPosition | null;
}

/**
 * Mark a thread read up to message `upTo` (a local row id; null = everything). Pre-cut-over rows get their
 * local read mark (their unread stays on this machine); the newest sequenced record at or before the mark is
 * returned so the caller can raise the account-level read marker. One transaction.
 */
export function markThreadReadLocally(core: StoreCore, threadId: string, upTo: string | null): Promise<LocalReadResult> {
  return core.write(THREADS_QUEUE, () => {
    const thread = getThreadRow(core, threadId);
    if (!thread) return { result: { unread: 0, readThrough: null }, emits: [] };
    const target: ThreadMessageRow | null = upTo === null ? null : getThreadMessageRow(core, upTo);
    if (upTo !== null && (!target || target.thread_id !== threadId)) {
      return { result: { unread: homeThreadUnread(core, threadId), readThrough: null }, emits: [] };
    }
    const now = core.iso();
    // A legacy target bounds the legacy band; any later row covers it whole.
    const legacyBound = target === null || target.band !== THREAD_BAND_LEGACY ? null : target.order_key;
    const r = core.stmt(
      `UPDATE persistent_agent_thread_messages SET read_at = ?, updated_at = ?
        WHERE thread_id = ? AND band = ${THREAD_BAND_LEGACY} AND read_at IS NULL AND legacy_direction = 'in'
          AND (? IS NULL OR order_key <= ?)`,
    ).run(now, now, threadId, legacyBound, legacyBound);
    let readThrough: ThreadPosition | null = null;
    if (target === null || target.band === THREAD_BAND_SEQUENCED) {
      const row = core.stmt(
        `SELECT epoch, seq FROM persistent_agent_thread_messages
          WHERE thread_id = ? AND band = ${THREAD_BAND_SEQUENCED} AND seq IS NOT NULL AND epoch IS NOT NULL
            AND (? IS NULL OR seq < ? OR (seq = ? AND epoch <= ?))
          ORDER BY seq DESC, epoch DESC LIMIT 1`,
      ).get(threadId, target?.seq ?? null, target?.seq ?? null, target?.seq ?? null, target?.epoch ?? null) as ThreadPosition | undefined;
      readThrough = row ?? (target === null && thread.head_epoch !== null && thread.head_seq !== null
        ? { epoch: thread.head_epoch, seq: thread.head_seq } : null);
    }
    const emits = r.changes > 0 ? [threadEmit(thread, 'read', []), a('unread', thread.home_agent_id)] : [];
    return { result: { unread: homeThreadUnread(core, threadId), readThrough }, emits };
  });
}

/**
 * POST /threads/:id/read answered under account epoch `epoch`: raise the thread's read marker (write order,
 * never lower) and take the unread count. Nothing is written when the account epoch moved or the thread is not
 * this account's. Returns whether it applied.
 */
export function applyThreadReadResponse(
  core: StoreCore, identity: ThreadsIdentity, threadId: string, epoch: number, res: MarkReadResponse,
): Promise<boolean> {
  return core.write(THREADS_QUEUE, () => {
    const fs = getFeedStateRow(core, identity);
    const thread = getThreadRow(core, threadId);
    if (!fs || fs.epoch !== epoch || !thread || !stampedFor(thread, identity)) return { result: false, emits: [] };
    const ok = applyReadMarkerInTxn(core, thread, res.readThrough, res.unread, core.iso());
    return {
      result: ok,
      emits: ok ? [threadEmit(thread, 'read', []), a('unread', thread.home_agent_id), a('threads', null)] : [],
    };
  });
}

/**
 * POST /threads answered under account epoch `epoch`: the new thread's row and members from the answer, unless
 * the feed already brought it (the feed is the authority; nothing it wrote is replaced). Nothing is written when
 * the account epoch moved. Returns whether a row was written.
 */
export function applyThreadCreated(
  core: StoreCore, identity: ThreadsIdentity, epoch: number, summary: ThreadSummaryView,
): Promise<boolean> {
  return core.write(THREADS_QUEUE, () => {
    const fs = getFeedStateRow(core, identity);
    if (!fs || fs.epoch !== epoch || getThreadRow(core, summary.threadId)) return { result: false, emits: [] };
    const r = applyThreadSummaryInTxn(core, identity, summary, { replaceReadMarker: false, newEpoch: null, accountEpoch: epoch }, core.iso());
    if (!r) return { result: false, emits: [] };
    const touches = new ThreadTouches();
    touches.touch(r.row);
    return { result: true, emits: touches.emits() };
  });
}

/**
 * PATCH /threads/:id answered under account epoch `epoch`: the title (a group thread), archived and turn limit
 * the answer carries, on this account's row. Conditional on what this machine held when the call was sent:
 * nothing is written when the epoch moved or the feed cursor is no longer `expected.cursor` (a feed apply in
 * between may have brought another machine's newer change to the same thread, which an older answer must not
 * undo; the feed brings the thread's current state instead). Returns whether it applied (false: the caller kicks
 * the feed).
 */
export function applyThreadPatched(
  core: StoreCore, identity: ThreadsIdentity, epoch: number, summary: ThreadSummaryView, expected: { cursor: string | null },
): Promise<boolean> {
  return core.write(THREADS_QUEUE, () => {
    const fs = getFeedStateRow(core, identity);
    const thread = getThreadRow(core, summary.threadId);
    if (!fs || fs.epoch !== epoch || fs.cursor !== expected.cursor || !thread || !stampedFor(thread, identity)) {
      return { result: false, emits: [] };
    }
    const limit = summary.round?.limit;
    const turnLimit = Number.isSafeInteger(limit) && limit >= TURN_LIMIT_MIN && limit <= TURN_LIMIT_MAX ? limit : thread.turn_limit;
    core.stmt('UPDATE persistent_agent_threads SET title = ?, archived = ?, turn_limit = ?, updated_at = ? WHERE id = ?').run(
      thread.is_home === 1 ? null : typeof summary.title === 'string' ? summary.title : thread.title,
      summary.archived ? 1 : 0, turnLimit, core.iso(), thread.id,
    );
    const touches = new ThreadTouches();
    touches.touch(thread);
    return { result: true, emits: touches.emits() };
  });
}

/**
 * A membership change answered under account epoch `epoch` (POST or DELETE /threads/:id/members): the thread as the
 * answer has it (members, round, head), on this account's live row. The same condition as applyThreadPatched: nothing
 * is written when the epoch moved or the feed cursor is no longer `expected.cursor` (an older answer must not undo a
 * newer change the feed brought meanwhile; the feed then brings the current state). The membership record itself
 * comes with thread sync, like every record. Returns whether it applied.
 */
export function applyThreadMembershipAnswer(
  core: StoreCore, identity: ThreadsIdentity, epoch: number, summary: ThreadSummaryView, expected: { cursor: string | null },
): Promise<boolean> {
  return core.write(THREADS_QUEUE, () => {
    const fs = getFeedStateRow(core, identity);
    const thread = getThreadRow(core, summary.threadId);
    if (!fs || fs.epoch !== epoch || fs.cursor !== expected.cursor || !thread || !stampedFor(thread, identity) || thread.deleted_at !== null) {
      return { result: false, emits: [] };
    }
    const r = applyThreadSummaryInTxn(core, identity, summary, { replaceReadMarker: false, newEpoch: null, accountEpoch: epoch }, core.iso());
    if (!r) return { result: false, emits: [] };
    const touches = new ThreadTouches();
    touches.touch(r.row, r.deletedMessageIds);
    return { result: true, emits: [...touches.emits(), threadEmit(r.row, 'members', [])] };
  });
}

/**
 * POST /threads/:id/continue answered under account epoch `epoch`: the round it opened (number, turns used, pause,
 * held count), on the same condition as applyThreadMembershipAnswer. Returns whether it applied.
 */
export function applyThreadRoundAnswer(
  core: StoreCore, identity: ThreadsIdentity, epoch: number, threadId: string, round: ThreadRoundView,
  expected: { cursor: string | null },
): Promise<boolean> {
  return core.write(THREADS_QUEUE, () => {
    const fs = getFeedStateRow(core, identity);
    const thread = getThreadRow(core, threadId);
    if (!fs || fs.epoch !== epoch || fs.cursor !== expected.cursor || !thread || !stampedFor(thread, identity) || thread.deleted_at !== null) {
      return { result: false, emits: [] };
    }
    const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
    if (!count(round.round) || !count(round.autoUsed) || !count(round.heldCount) || round.round < thread.round) {
      return { result: false, emits: [] };
    }
    const limit = count(round.limit) && round.limit >= TURN_LIMIT_MIN && round.limit <= TURN_LIMIT_MAX ? round.limit : thread.turn_limit;
    core.stmt(
      'UPDATE persistent_agent_threads SET round = ?, auto_used = ?, turn_limit = ?, paused = ?, held_count = ?, updated_at = ? WHERE id = ?',
    ).run(round.round, round.autoUsed, limit, round.paused ? 1 : 0, round.heldCount, core.iso(), thread.id);
    const touches = new ThreadTouches();
    touches.touch(thread);
    return { result: true, emits: touches.emits() };
  });
}
