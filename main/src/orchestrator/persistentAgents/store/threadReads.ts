/**
 * Agent-thread reads: thread rows, members, deliveries, feed state, held ranges, and the thread message page
 * with the order key each row takes on screen.
 *
 * Display order is decided here, never by a clock: pre-cut-over rows (band 0) in their old order, then the
 * sequenced records (band 1) by seq and then epoch, then pending posts (band 2) in insert order. A post that
 * stopped (failed, or outcome unknown after a server restore) is frozen at the place it had: it keys right
 * after the sequenced position recorded in frozen_after_epoch / frozen_after_seq, before anything that came
 * later (threadOrderKey's `after` part). Reads are synchronous and unqueued.
 */
import {
  THREAD_BAND_LEGACY,
  THREAD_BAND_PENDING,
  THREAD_BAND_SEQUENCED,
  threadOrderKey,
  type ThreadBand,
} from '../../../../../shared/types/persistentAgents';
import type {
  DeliveryRow,
  FeedStateRow,
  ThreadMemberRow,
  ThreadMessageRow,
  ThreadRangeRow,
  ThreadRow,
  ThreadsIdentity,
} from '../rows';
import { toThreadBand } from '../rows';
import type { StoreCore } from './storeCore';

/** A thread message with the order key the screen sorts it by (compare as strings, ascending). */
export interface OrderedThreadMessage {
  row: ThreadMessageRow;
  orderKey: string;
}

export interface ThreadMessagePage {
  /** Oldest → newest. */
  rows: OrderedThreadMessage[];
  /** Older rows exist locally below the first one. */
  hasMore: boolean;
}

/** The parts of an order key (threadOrderKey), as the page query compares them. */
interface OrderKeyParts {
  band: number;
  position: number;
  epoch: number;
  after: number;
}

const ORDER_KEY_RE = /^([0-2]):(\d{16}):(\d{16})(?::(\d{16}))?$/;

/** The parts of a key threadOrderKey produced, or null for anything else. */
export function parseThreadOrderKey(key: string): OrderKeyParts | null {
  const m = ORDER_KEY_RE.exec(key);
  if (!m) return null;
  return { band: Number(m[1]), position: Number(m[2]), epoch: Number(m[3]), after: m[4] === undefined ? 0 : Number(m[4]) };
}

/**
 * The sort columns of a message row, in SQL. A frozen post (band 2 with frozen_after_seq set) sorts in the
 * sequenced band at the position it followed, after that position's record (k_after = insert order + 1 > 0).
 */
const ORDER_COLUMNS = `
  CASE WHEN band = ${THREAD_BAND_PENDING} AND frozen_after_seq IS NOT NULL THEN ${THREAD_BAND_SEQUENCED} ELSE band END AS k_band,
  CASE WHEN band = ${THREAD_BAND_SEQUENCED} THEN COALESCE(seq, order_key)
       WHEN band = ${THREAD_BAND_PENDING} AND frozen_after_seq IS NOT NULL THEN frozen_after_seq
       ELSE order_key END AS k_pos,
  CASE WHEN band = ${THREAD_BAND_SEQUENCED} THEN COALESCE(epoch, 0)
       WHEN band = ${THREAD_BAND_PENDING} AND frozen_after_seq IS NOT NULL THEN COALESCE(frozen_after_epoch, 0)
       ELSE 0 END AS k_epoch,
  CASE WHEN band = ${THREAD_BAND_PENDING} AND frozen_after_seq IS NOT NULL THEN order_key + 1 ELSE 0 END AS k_after`;

type KeyedRow = ThreadMessageRow & { k_band: number; k_pos: number; k_epoch: number; k_after: number };

function toOrdered(r: KeyedRow): OrderedThreadMessage {
  const { k_band, k_pos, k_epoch, k_after, ...row } = r;
  const band: ThreadBand = toThreadBand(k_band);
  const epoch = band === THREAD_BAND_LEGACY || band === THREAD_BAND_PENDING ? null : k_epoch;
  return { row, orderKey: threadOrderKey(band, k_pos, epoch, k_after) };
}

/**
 * The newest `limit` messages of a thread before `before` (an order key from an earlier page; null = from
 * the newest), returned oldest → newest with their order keys. `minBand` leaves out the rows sorting in a lower
 * band (1: no pre-cut-over rows, while older records are still to be fetched: they sort above every one of them).
 */
export function getThreadMessagePage(
  core: StoreCore, threadId: string, before: string | null, limit: number, minBand = 0,
): ThreadMessagePage {
  const n = Math.max(1, Math.floor(limit));
  const cursor = before === null ? null : parseThreadOrderKey(before);
  const conds = ['k_band >= ?'];
  const params: unknown[] = [threadId, minBand];
  if (cursor !== null) {
    conds.push('(k_band, k_pos, k_epoch, k_after) < (?, ?, ?, ?)');
    params.push(cursor.band, cursor.position, cursor.epoch, cursor.after);
  }
  const where = `WHERE ${conds.join(' AND ')}`;
  params.push(n + 1);
  const rows = core.stmt(
    `SELECT * FROM (SELECT m.*, ${ORDER_COLUMNS} FROM persistent_agent_thread_messages m WHERE m.thread_id = ?)
      ${where}
      ORDER BY k_band DESC, k_pos DESC, k_epoch DESC, k_after DESC
      LIMIT ?`,
  ).all(...params) as KeyedRow[];
  const hasMore = rows.length > n;
  return { rows: rows.slice(0, n).reverse().map(toOrdered), hasMore };
}

/** The order key a thread message sorts by (null for an unknown id). */
export function getThreadMessageOrderKey(core: StoreCore, id: string): string | null {
  const r = core.stmt(`SELECT m.*, ${ORDER_COLUMNS} FROM persistent_agent_thread_messages m WHERE m.id = ?`).get(id) as KeyedRow | undefined;
  return r ? toOrdered(r).orderKey : null;
}

export function getThreadRow(core: StoreCore, id: string): ThreadRow | null {
  return (core.stmt('SELECT * FROM persistent_agent_threads WHERE id = ?').get(id) as ThreadRow | undefined) ?? null;
}

/** The account's threads, newest activity first (deleted ones only when asked). */
export function listThreadRows(core: StoreCore, identity: ThreadsIdentity, includeDeleted = false): ThreadRow[] {
  return core.stmt(
    `SELECT * FROM persistent_agent_threads
      WHERE origin = ? AND account_id = ? AND (? = 1 OR deleted_at IS NULL)
      ORDER BY COALESCE(head_at, relay_created_at, created_at) DESC, id`,
  ).all(identity.origin, identity.accountId, includeDeleted ? 1 : 0) as ThreadRow[];
}

/**
 * The threads the rail shows: every thread this machine holds that is not deleted. That is the signed-in
 * account's, any thread not stamped with an account yet (a home thread made before sign-in), and those of
 * another account: signing in as another account leaves them in place and paused (their summary says so, and
 * nothing is posted or synced for them). A thread deleted everywhere still shows while it holds what only this
 * machine has (an unsent post with its reason, pre-cut-over rows), read-only, until the user dismisses it
 * (dismissDeletedThread). Newest first.
 */
export function listVisibleThreadRows(core: StoreCore): ThreadRow[] {
  return core.stmt(
    `SELECT * FROM persistent_agent_threads t
      WHERE t.deleted_at IS NULL
         OR EXISTS (SELECT 1 FROM persistent_agent_thread_messages m
                     WHERE m.thread_id = t.id AND m.band IN (${THREAD_BAND_LEGACY}, ${THREAD_BAND_PENDING}))
      ORDER BY COALESCE(t.head_at, t.relay_created_at, t.created_at) DESC, t.id`,
  ).all() as ThreadRow[];
}

export function listThreadMemberRows(core: StoreCore, threadIds: readonly string[]): ThreadMemberRow[] {
  const out: ThreadMemberRow[] = [];
  const s = core.stmt('SELECT * FROM persistent_agent_thread_members WHERE thread_id = ? ORDER BY joined_seq, agent_id');
  for (const id of new Set(threadIds)) out.push(...(s.all(id) as ThreadMemberRow[]));
  return out;
}

export function listDeliveryRows(core: StoreCore, recordIds: readonly string[]): DeliveryRow[] {
  const out: DeliveryRow[] = [];
  const s = core.stmt('SELECT * FROM persistent_agent_deliveries WHERE record_id = ? ORDER BY agent_id');
  for (const id of new Set(recordIds)) out.push(...(s.all(id) as DeliveryRow[]));
  return out;
}

/**
 * Where an agent's message can be moved from its home thread: this account's group threads that take messages now
 * (not deleted, being deleted, archived or left behind by a server restore) whose current members include the agent.
 * Newest activity first.
 */
export function listMoveTargetThreadIds(core: StoreCore, identity: ThreadsIdentity, agentId: string): string[] {
  return (core.stmt(
    `SELECT t.id FROM persistent_agent_threads t
       JOIN persistent_agent_thread_members m ON m.thread_id = t.id AND m.agent_id = ?
      WHERE t.is_home = 0 AND t.origin = ? AND t.account_id = ? AND t.deleted_at IS NULL AND t.deleting = 0
        AND t.archived = 0 AND t.not_in_account = 0
      ORDER BY COALESCE(t.head_at, t.relay_created_at, t.created_at) DESC, t.id`,
  ).all(agentId, identity.origin, identity.accountId) as Array<{ id: string }>).map((r) => r.id);
}

/** The local message id of each record id this machine holds (records it has not fetched are left out). */
export function mapRecordIdsToMessageIds(core: StoreCore, recordIds: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const s = core.stmt('SELECT id FROM persistent_agent_thread_messages WHERE record_id = ?');
  for (const id of new Set(recordIds)) {
    const r = s.get(id) as { id: string } | undefined;
    if (r) out.set(id, r.id);
  }
  return out;
}

export function getFeedStateRow(core: StoreCore, identity: ThreadsIdentity): FeedStateRow | null {
  return (core.stmt('SELECT * FROM persistent_agent_feed_state WHERE origin = ? AND account_id = ?')
    .get(identity.origin, identity.accountId) as FeedStateRow | undefined) ?? null;
}

/** The held ranges and gaps of a thread fetched under one account epoch, by from_seq. */
export function listThreadRangeRows(core: StoreCore, threadId: string, epoch: number): ThreadRangeRow[] {
  return core.stmt('SELECT * FROM persistent_agent_thread_ranges WHERE thread_id = ? AND epoch = ? ORDER BY from_seq')
    .all(threadId, epoch) as ThreadRangeRow[];
}

/**
 * SQL predicate over a thread aliased `t`: a home thread whose agent's current connection is not bound to agent
 * threads yet. Its posts are held until the bind (design 8): the post outbox does not claim them and they do not
 * keep the feed on its active cadence.
 */
export const HOME_THREAD_HELD_UNTIL_BOUND_SQL = `EXISTS (SELECT 1 FROM persistent_agent_connections hc
                 WHERE t.is_home = 1 AND hc.agent_id = t.home_agent_id AND hc.is_current = 1
                   AND COALESCE(hc.bind_state, 'unbound') != 'bound')`;

/** The thread is a home thread whose agent's current connection is not bound yet (HOME_THREAD_HELD_UNTIL_BOUND_SQL). */
export function isHomeThreadHeldUntilBound(core: StoreCore, threadId: string): boolean {
  return core.stmt(`SELECT 1 FROM persistent_agent_threads t WHERE t.id = ? AND ${HOME_THREAD_HELD_UNTIL_BOUND_SQL}`)
    .get(threadId) !== undefined;
}

/**
 * This account has posts waiting to be sent (pending, due now or later), leaving out the ones held until their
 * home thread's connection is bound (HOME_THREAD_HELD_UNTIL_BOUND_SQL): those wait for the bind, not for a poll.
 */
export function hasPendingThreadPosts(core: StoreCore, identity: ThreadsIdentity): boolean {
  return core.stmt(
    `SELECT 1 FROM persistent_agent_thread_messages m JOIN persistent_agent_threads t ON t.id = m.thread_id
      WHERE m.account_id = ? AND m.origin = ? AND m.band = ${THREAD_BAND_PENDING} AND m.post_state = 'pending'
        AND NOT ${HOME_THREAD_HELD_UNTIL_BOUND_SQL}
      LIMIT 1`,
  ).get(identity.accountId, identity.origin) !== undefined;
}

export function getThreadMessageRow(core: StoreCore, id: string): ThreadMessageRow | null {
  return (core.stmt('SELECT * FROM persistent_agent_thread_messages WHERE id = ?').get(id) as ThreadMessageRow | undefined) ?? null;
}

/** Where the history pager stands for a thread (under one account epoch). */
export interface ThreadHistoryState {
  /**
   * The next older page to ask for: { beforeSeq } below the block of seqs held (or known gaps) that reaches the
   * newest one covered, { beforeSeq: null } to start from the head (nothing covered yet), or null when that
   * block already reaches seq 1 or the thread is empty.
   */
  next: { beforeSeq: number | null } | null;
  /** A closed gap says the account did not keep part of this thread ("Earlier messages were not kept"). */
  earlierNotKept: boolean;
}

export function getThreadHistoryState(core: StoreCore, threadId: string, epoch: number): ThreadHistoryState {
  const ranges = listThreadRangeRows(core, threadId, epoch);
  const earlierNotKept = ranges.some((r) => r.kind === 'gap' && (r.reason === 'expired' || r.reason === 'unreadable'));
  if (ranges.length === 0) {
    const t = getThreadRow(core, threadId);
    return { next: t && t.head_seq !== null && t.head_seq > 0 ? { beforeSeq: null } : null, earlierNotKept };
  }
  const desc = [...ranges].sort((x, y) => y.to_seq - x.to_seq);
  let low = desc[0].from_seq;
  for (const r of desc.slice(1)) {
    if (r.to_seq + 1 < low) break;
    low = Math.min(low, r.from_seq);
  }
  return { next: low <= 1 ? null : { beforeSeq: low }, earlierNotKept };
}
