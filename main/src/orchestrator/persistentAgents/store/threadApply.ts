/**
 * Row helpers that apply what the relay reports about threads. Every function runs INSIDE a caller's
 * transaction (feedWrites, threadSyncWrites, postWrites) and writes nothing outside it.
 *
 * Rules they share:
 * - A thread row belongs to the account it is stamped with; a report for another account's row is ignored.
 *   An unstamped row (a home thread made before sign-in) takes the stamp of the first report about it.
 * - Bounds and markers compare in WRITE order (compareWriteOrder: epoch first, then seq) and never lower.
 * - Pending posts (band 2) are never deleted by a clear, a delete or a snapshot. Sequenced records (band 1) at or
 *   below a bound are, and so are pre-cut-over rows (band 0) a cut-over import linked to a record at or below it
 *   (the link stores the record's position on the row). When a clear is first applied here (the bound rises above
 *   the one held), the thread's unlinked pre-cut-over rows go too: they all predate any record, so every bound
 *   covers them (deleteUnlinkedLegacyInTxn).
 * - A user record is matched on its client_op_id (this machine's own post, promoted in place under the same row
 *   id), then on its record id, then a cut-over import on the pre-cut-over row it came from, or on the post
 *   that re-posted that envelope under its old id (clientOpId = the envelope id). Only a user record's clientOpId
 *   names that one record: the records cyboflow cloud writes for one act carry the act's id on every one of them
 *   (a create's join record per member, a join digest after its join record, the parts of a Continue's digest),
 *   so every other record is matched on its record id alone and stored without the id.
 * - A delivery moves forward only (THREAD_DELIVERY_STATE_RANK), except on_bridge → queued, the one backward
 *   move the relay itself makes (a replace or a restore re-queues it), mirrored as reported.
 * - Inbound text is untrusted: bodies and links are sanitised and stored as inert text.
 */
import {
  THREAD_DELIVERY_STATES,
  THREAD_RECORD_KINDS,
  THREAD_SENDER_KINDS,
  compareWriteOrder,
  deliveryStateAdvances,
  isAgentId,
  isClientOpId,
  isCleared,
  isEnvelopeId,
  isGroupThreadId,
  isHomeThreadId,
  isLeftBehindByRestore,
  isRecordId,
  maxWriteOrder,
  type DirectoryAgentView,
  type ThreadDeliveryView,
  type ThreadEpochStart,
  type ThreadGapReason,
  type ThreadPosition,
  type ThreadRecordView,
  type ThreadSummaryView,
} from '../../../../../shared/types/relayProtocol';
import {
  THREAD_BAND_LEGACY,
  THREAD_BAND_PENDING,
  THREAD_BAND_SEQUENCED,
  isOneOf,
  type ThreadRangeKind,
} from '../../../../../shared/types/persistentAgents';
import {
  parseEpochStarts,
  toDeliveryState,
  type AgentRow,
  type DeliveryRow,
  type ThreadMessageRow,
  type ThreadRangeRow,
  type ThreadRow,
  type ThreadsIdentity,
} from '../rows';
import { isValidLink, sanitizeInboundBody, sanitizeLinks } from './sanitize';
import { threadEmit, type Emit, type StoreCore } from './storeCore';
import { getThreadRow, listThreadRangeRows } from './threadReads';
import {
  adoptAgentInTxn,
  applyDirectoryChangesInTxn,
  isStaleDirectoryReport,
  mirrorConnectionSummaryInTxn,
  writeDirectoryEntryInTxn,
} from './directoryWrites';

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

/** Relay epoch-ms → the ISO text every column holds; null for a missing or invalid time. */
export function msToIso(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

export function isPosition(p: ThreadPosition | null | undefined): p is ThreadPosition {
  return p !== null && p !== undefined && isPosInt(p.epoch) && isNonNegInt(p.seq);
}

export function stampedFor(row: { account_id: string | null; origin: string | null }, identity: ThreadsIdentity): boolean {
  return row.account_id === identity.accountId && row.origin === identity.origin;
}

/** The row is this account's, or carries no account yet. */
export function ownedOrUnstamped(row: { account_id: string | null; origin: string | null }, identity: ThreadsIdentity): boolean {
  return (row.account_id === null && row.origin === null) || stampedFor(row, identity);
}

export function threadClearedThrough(row: ThreadRow): ThreadPosition | null {
  return row.cleared_through_epoch !== null && row.cleared_through_seq !== null
    ? { epoch: row.cleared_through_epoch, seq: row.cleared_through_seq }
    : null;
}

export function threadHead(row: ThreadRow): ThreadPosition | null {
  return row.head_epoch !== null && row.head_seq !== null ? { epoch: row.head_epoch, seq: row.head_seq } : null;
}

function threadReadThrough(row: ThreadRow): ThreadPosition | null {
  return row.read_through_epoch !== null && row.read_through_seq !== null
    ? { epoch: row.read_through_epoch, seq: row.read_through_seq }
    : null;
}

/** Runs of consecutive seqs, ascending. */
export function seqRuns(seqs: readonly number[]): Array<[number, number]> {
  const sorted = [...new Set(seqs)].sort((x, y) => x - y);
  const runs: Array<[number, number]> = [];
  for (const s of sorted) {
    const last = runs[runs.length - 1];
    if (last && s === last[1] + 1) last[1] = s;
    else runs.push([s, s]);
  }
  return runs;
}

// ---------------------------------------------------------------------------
// Touch accumulator: one event per touched thread, never one per row
// ---------------------------------------------------------------------------

interface ThreadTouch {
  thread: { id: string; home_agent_id: string | null };
  messageIds: Set<string>;
  deliveries: boolean;
}

export class ThreadTouches {
  private readonly touched = new Map<string, ThreadTouch>();
  threadsChanged = false;
  agentsChanged = false;
  historyChanged = false;

  touch(thread: { id: string; home_agent_id: string | null }, messageIds: readonly string[] = [], deliveries = false): void {
    let t = this.touched.get(thread.id);
    if (!t) {
      t = { thread: { id: thread.id, home_agent_id: thread.home_agent_id }, messageIds: new Set(), deliveries: false };
      this.touched.set(thread.id, t);
    }
    for (const id of messageIds) t.messageIds.add(id);
    if (deliveries) t.deliveries = true;
  }

  has(threadId: string): boolean {
    return this.touched.has(threadId);
  }

  /** One thread event per touched thread (messages > deliveries > thread), then the agents-level ones. */
  emits(): Emit[] {
    const out: Emit[] = [];
    for (const t of this.touched.values()) {
      const ids = [...t.messageIds];
      out.push(threadEmit(t.thread, ids.length > 0 ? 'messages' : t.deliveries ? 'deliveries' : 'thread', ids));
    }
    if (this.threadsChanged || this.touched.size > 0) out.push({ t: 'a', ev: { kind: 'threads', agentId: null } });
    if (this.agentsChanged) out.push({ t: 'a', ev: { kind: 'agents', agentId: null } });
    if (this.historyChanged) out.push({ t: 'a', ev: { kind: 'history', agentId: null } });
    return out;
  }
}

// ---------------------------------------------------------------------------
// Held ranges and gaps
// ---------------------------------------------------------------------------

interface RangePiece {
  from: number;
  to: number;
  kind: ThreadRangeKind;
  reason: ThreadGapReason | null;
  createdAt: string;
}

/**
 * Record that `from..to` of a thread (seqs as fetched under account epoch `epoch`) is held here (`held`) or
 * is a closed gap the relay reported (`gap` with its reason). The newest report wins where it overlaps an
 * older one; neighbours of the same kind and reason merge.
 */
export function paintRangeInTxn(
  core: StoreCore, threadId: string, epoch: number,
  from: number, to: number, kind: ThreadRangeKind, reason: ThreadGapReason | null, now: string,
): void {
  if (!isPosInt(from) || !isPosInt(to) || to < from || !isPosInt(epoch)) return;
  const pieces: RangePiece[] = [];
  for (const r of listThreadRangeRows(core, threadId, epoch) as ThreadRangeRow[]) {
    const old: RangePiece = {
      from: r.from_seq, to: r.to_seq, kind: r.kind === 'held' ? 'held' : 'gap',
      reason: r.kind === 'held' ? null : (r.reason === 'deleted' || r.reason === 'unreadable' ? r.reason : 'expired'),
      createdAt: r.created_at,
    };
    if (old.to < from || old.from > to) pieces.push(old);
    else {
      if (old.from < from) pieces.push({ ...old, to: from - 1 });
      if (old.to > to) pieces.push({ ...old, from: to + 1 });
    }
  }
  pieces.push({ from, to, kind, reason: kind === 'held' ? null : reason ?? 'expired', createdAt: now });
  pieces.sort((x, y) => x.from - y.from);
  const merged: RangePiece[] = [];
  for (const p of pieces) {
    const last = merged[merged.length - 1];
    if (last && last.kind === p.kind && last.reason === p.reason && last.to + 1 >= p.from) {
      last.to = Math.max(last.to, p.to);
      if (p.createdAt < last.createdAt) last.createdAt = p.createdAt;
    } else merged.push({ ...p });
  }
  core.stmt('DELETE FROM persistent_agent_thread_ranges WHERE thread_id = ? AND epoch = ?').run(threadId, epoch);
  const ins = core.stmt(
    `INSERT INTO persistent_agent_thread_ranges (thread_id, epoch, from_seq, to_seq, kind, reason, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const p of merged) ins.run(threadId, epoch, p.from, p.to, p.kind, p.reason, p.createdAt, now);
}

// ---------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------

export interface SummaryApplyOptions {
  /** A snapshot replaces the read marker; the feed only raises it. */
  replaceReadMarker: boolean;
  /**
   * Set when this snapshot arrives under a NEW epoch (a server restore): this machine's sync positions are
   * pulled back to where the new epoch starts, and delivery changes are fetched again.
   */
  newEpoch: number | null;
  /** The account epoch now (for painting a clear as a gap). */
  accountEpoch: number;
}

export interface SummaryApplyResult {
  row: ThreadRow;
  deletedMessageIds: string[];
  leftBehindMessageIds: string[];
}

/**
 * Upsert one thread summary: the thread row, its current members, then the clear (local sequenced records at
 * or below clearedThrough are deleted, in write order) and the restore marks (a record a later epoch boundary
 * starts at or before is "not in your account"). Returns null when the summary is malformed or the row
 * belongs to another account.
 */
export function applyThreadSummaryInTxn(
  core: StoreCore, identity: ThreadsIdentity, s: ThreadSummaryView, opts: SummaryApplyOptions, now: string,
): SummaryApplyResult | null {
  const id = s.threadId;
  const homeOk = s.isHome ? isHomeThreadId(id) : isGroupThreadId(id);
  if (!homeOk || !isNonNegInt(s.deliveriesHead)) {
    core.logger?.warn('[persistent-agents] ignored a malformed thread summary');
    return null;
  }
  const existing = getThreadRow(core, id);
  if (existing && !ownedOrUnstamped(existing, identity)) {
    core.logger?.warn('[persistent-agents] ignored a thread summary for a thread of another account');
    return null;
  }
  if (existing && existing.deleted_at !== null && threadDeleteOwedInTxn(core, identity, id, opts.accountEpoch)) {
    // This machine deleted the thread and its ledger still owes the account that delete (a server restore brought
    // the thread back; the delete runner re-sends it with its original bound). It stays deleted here meanwhile:
    // its content is not fetched again and nothing can be posted to it.
    return { row: existing, deletedMessageIds: [], leftBehindMessageIds: [] };
  }
  const head = isPosition(s.head) ? s.head : null;
  const held = existing ? threadClearedThrough(existing) : null;
  const reportedClear = isPosition(s.clearedThrough) ? s.clearedThrough : null;
  const cleared = maxWriteOrder(held, reportedClear);
  // A clear (or a history delete) made elsewhere reaches this machine now: the bound rises above the one held.
  const clearRaised = reportedClear !== null && (held === null || compareWriteOrder(reportedClear, held) > 0);
  const reported = isPosition(s.readThrough) ? s.readThrough : null;
  const read = opts.replaceReadMarker ? reported : maxWriteOrder(existing ? threadReadThrough(existing) : null, reported);
  const starts: ThreadEpochStart[] = (Array.isArray(s.epochStarts) ? s.epochStarts : [])
    .filter((e) => isPosInt(e.epoch) && isPosInt(e.firstSeq))
    .map((e) => ({ epoch: e.epoch, firstSeq: e.firstSeq }));
  const round = s.round;
  core.stmt(
    `INSERT INTO persistent_agent_threads
       (id, account_id, origin, is_home, home_agent_id, title, archived, deleting, head_epoch, head_seq, head_at,
        deliveries_head, cleared_through_epoch, cleared_through_seq, epoch_starts_json, read_through_epoch,
        read_through_seq, unread_count, round, auto_used, turn_limit, paused, held_count, not_in_account, deleted_at,
        relay_created_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       account_id = excluded.account_id, origin = excluded.origin, is_home = excluded.is_home,
       home_agent_id = excluded.home_agent_id, title = excluded.title, archived = excluded.archived,
       deleting = excluded.deleting, head_epoch = excluded.head_epoch, head_seq = excluded.head_seq,
       head_at = excluded.head_at, deliveries_head = excluded.deliveries_head,
       cleared_through_epoch = excluded.cleared_through_epoch, cleared_through_seq = excluded.cleared_through_seq,
       epoch_starts_json = excluded.epoch_starts_json, read_through_epoch = excluded.read_through_epoch,
       read_through_seq = excluded.read_through_seq, unread_count = excluded.unread_count, round = excluded.round,
       auto_used = excluded.auto_used, turn_limit = excluded.turn_limit, paused = excluded.paused,
       held_count = excluded.held_count, not_in_account = 0, deleted_at = NULL,
       relay_created_at = excluded.relay_created_at, updated_at = excluded.updated_at`,
  ).run(
    id, identity.accountId, identity.origin, s.isHome ? 1 : 0, s.isHome ? id : null, s.isHome ? null : s.title,
    s.archived ? 1 : 0, s.deleting ? 1 : 0, head?.epoch ?? null, head?.seq ?? null, msToIso(s.headAt),
    s.deliveriesHead, cleared?.epoch ?? null, cleared?.seq ?? null, JSON.stringify(starts), read?.epoch ?? null,
    read?.seq ?? null, isNonNegInt(s.unread) ? s.unread : 0, isNonNegInt(round?.round) ? round.round : 0,
    isNonNegInt(round?.autoUsed) ? round.autoUsed : 0, isNonNegInt(round?.limit) ? round.limit : null,
    round?.paused ? 1 : 0, isNonNegInt(round?.heldCount) ? round.heldCount : 0, msToIso(s.createdAt), now, now,
  );
  if (opts.newEpoch !== null && existing) {
    // Seqs restart where the new epoch begins: anything fetched above that point belongs to the old line.
    const start = starts.find((e) => e.epoch === opts.newEpoch);
    const ceiling = start ? start.firstSeq - 1 : head?.seq ?? 0;
    core.stmt(
      `UPDATE persistent_agent_threads SET synced_seq = MIN(synced_seq, ?), synced_deliveries_head = 0, updated_at = ?
        WHERE id = ?`,
    ).run(Math.max(0, ceiling), now, id);
  }
  replaceMembersInTxn(core, id, s.members, now);
  const deletedMessageIds = deleteClearedInTxn(core, id, cleared, opts.accountEpoch, now);
  // Only rows stamped with this account: an unassigned pre-cut-over row was never in it (design 5.3).
  if (clearRaised && s.isHome) deletedMessageIds.push(...deleteUnlinkedLegacyInTxn(core, id, identity));
  const leftBehindMessageIds = markLeftBehindInTxn(core, id, starts, now);
  const row = getThreadRow(core, id);
  if (!row) throw new Error('thread upsert produced no row');
  return { row, deletedMessageIds, leftBehindMessageIds };
}

/**
 * This machine's delete ledger holds a "Delete thread everywhere" for `threadId` that the account at epoch
 * `accountEpoch` may not have yet: not refused, and either not finished or last accepted under an older epoch (a
 * server restore since; the delete runner replays it).
 */
function threadDeleteOwedInTxn(core: StoreCore, identity: ThreadsIdentity, threadId: string, accountEpoch: number): boolean {
  return core.stmt(
    `SELECT 1 FROM persistent_agent_delete_ledger
      WHERE origin = ? AND account_id = ? AND thread_id = ? AND kind = 'delete_thread' AND state != 'refused'
        AND (state != 'done' OR sent_epoch IS NULL OR sent_epoch < ?)
      LIMIT 1`,
  ).get(identity.origin, identity.accountId, threadId, accountEpoch) !== undefined;
}

export function replaceMembersInTxn(
  core: StoreCore, threadId: string, members: ThreadSummaryView['members'], now: string,
): void {
  core.stmt('DELETE FROM persistent_agent_thread_members WHERE thread_id = ?').run(threadId);
  const ins = core.stmt(
    `INSERT OR IGNORE INTO persistent_agent_thread_members (thread_id, agent_id, joined_seq, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (const m of Array.isArray(members) ? members : []) {
    if (!isAgentId(m.agentId)) continue;
    ins.run(threadId, m.agentId, isNonNegInt(m.joinedSeq) ? m.joinedSeq : 0, now, now);
  }
}

/**
 * Delete the thread's local copies of records at or below `bound` in write order, with their deliveries: the
 * sequenced records, and the pre-cut-over rows a cut-over import linked to such a record. Pending posts and
 * unlinked pre-cut-over rows stay (deleteUnlinkedLegacyInTxn removes the latter when a clear is first applied).
 * When the bound is in the current epoch, seqs 1..bound.seq are painted as a `deleted` gap, so the history pager
 * does not count them as held.
 */
export function deleteClearedInTxn(
  core: StoreCore, threadId: string, bound: ThreadPosition | null, accountEpoch: number, now: string,
): string[] {
  if (bound === null) return [];
  const rows = core.stmt(
    `SELECT id, record_id FROM persistent_agent_thread_messages
      WHERE thread_id = ? AND seq IS NOT NULL AND epoch IS NOT NULL
        AND (band = ${THREAD_BAND_SEQUENCED} OR (band = ${THREAD_BAND_LEGACY} AND record_id IS NOT NULL))
        AND (epoch < ? OR (epoch = ? AND seq <= ?))`,
  ).all(threadId, bound.epoch, bound.epoch, bound.seq) as Array<{ id: string; record_id: string | null }>;
  const delDeliveries = core.stmt('DELETE FROM persistent_agent_deliveries WHERE record_id = ?');
  const delMessage = core.stmt('DELETE FROM persistent_agent_thread_messages WHERE id = ?');
  for (const r of rows) {
    if (r.record_id !== null) delDeliveries.run(r.record_id);
    delMessage.run(r.id);
  }
  if (bound.epoch === accountEpoch && bound.seq >= 1) {
    paintRangeInTxn(core, threadId, accountEpoch, 1, bound.seq, 'gap', 'deleted', now);
  }
  return rows.map((r) => r.id);
}

/**
 * A clear was first applied here (its bound rose above the one held): delete the thread's pre-cut-over rows no
 * import linked to a record. Every one of them predates any record of the thread, so every bound covers them.
 * `onlyStamped` keeps the rows not stamped with that account (unassigned rows, design 5.3); null deletes them all
 * (this machine's own Clear of a thread it shows). A row a protocol-1 mailbox still holds comes back through the
 * read-only pull or the bind's import.
 */
export function deleteUnlinkedLegacyInTxn(core: StoreCore, threadId: string, onlyStamped: ThreadsIdentity | null): string[] {
  const where = `thread_id = ? AND band = ${THREAD_BAND_LEGACY} AND record_id IS NULL`
    + (onlyStamped === null ? '' : ' AND account_id = ? AND origin = ?');
  const params: unknown[] = onlyStamped === null ? [threadId] : [threadId, onlyStamped.accountId, onlyStamped.origin];
  const ids = (core.stmt(`SELECT id FROM persistent_agent_thread_messages WHERE ${where}`).all(...params) as Array<{ id: string }>)
    .map((r) => r.id);
  if (ids.length > 0) core.stmt(`DELETE FROM persistent_agent_thread_messages WHERE ${where}`).run(...params);
  return ids;
}

/**
 * Mark the thread's sequenced records a server restore left behind: some boundary (e2, f) has e2 > epoch and
 * f <= seq (isLeftBehindByRestore). Monotonic: a record once left behind stays so.
 */
export function markLeftBehindInTxn(
  core: StoreCore, threadId: string, starts: readonly ThreadEpochStart[], now: string,
): string[] {
  const ids: string[] = [];
  const find = core.stmt(
    `SELECT id FROM persistent_agent_thread_messages
      WHERE thread_id = ? AND band = ${THREAD_BAND_SEQUENCED} AND seq IS NOT NULL AND epoch IS NOT NULL
        AND epoch < ? AND seq >= ? AND not_in_account = 0`,
  );
  const mark = core.stmt('UPDATE persistent_agent_thread_messages SET not_in_account = 1, updated_at = ? WHERE id = ?');
  for (const b of starts) {
    for (const r of find.all(threadId, b.epoch, b.firstSeq) as Array<{ id: string }>) {
      mark.run(now, r.id);
      ids.push(r.id);
    }
  }
  return ids;
}

/**
 * The thread was deleted (everywhere): its sequenced records and the pre-cut-over rows linked to one (copies of
 * what the account erased), deliveries, members and ranges go; the row stays with deleted_at, and so do its pending
 * posts and unlinked pre-cut-over rows (they keep their text until the user dismisses them).
 */
export function deleteThreadLocallyInTxn(core: StoreCore, threadId: string, now: string): string[] {
  const copies = `thread_id = ? AND (band = ${THREAD_BAND_SEQUENCED} OR (band = ${THREAD_BAND_LEGACY} AND record_id IS NOT NULL))`;
  const ids = (core.stmt(`SELECT id FROM persistent_agent_thread_messages WHERE ${copies}`)
    .all(threadId) as Array<{ id: string }>).map((r) => r.id);
  core.stmt(`DELETE FROM persistent_agent_thread_messages WHERE ${copies}`).run(threadId);
  core.stmt('DELETE FROM persistent_agent_deliveries WHERE thread_id = ?').run(threadId);
  core.stmt('DELETE FROM persistent_agent_thread_members WHERE thread_id = ?').run(threadId);
  core.stmt('DELETE FROM persistent_agent_thread_ranges WHERE thread_id = ?').run(threadId);
  core.stmt(
    `UPDATE persistent_agent_threads SET deleted_at = COALESCE(deleted_at, ?), deleting = 0, updated_at = ? WHERE id = ?`,
  ).run(now, now, threadId);
  return ids;
}

/** Kept after a server restore although the account no longer has it: the thread and its records. */
export function markThreadNotInAccountInTxn(core: StoreCore, threadId: string, now: string): string[] {
  const ids = (core.stmt(
    `SELECT id FROM persistent_agent_thread_messages
      WHERE thread_id = ? AND band = ${THREAD_BAND_SEQUENCED} AND not_in_account = 0`,
  ).all(threadId) as Array<{ id: string }>).map((r) => r.id);
  core.stmt(
    `UPDATE persistent_agent_thread_messages SET not_in_account = 1, updated_at = ?
      WHERE thread_id = ? AND band = ${THREAD_BAND_SEQUENCED} AND not_in_account = 0`,
  ).run(now, threadId);
  core.stmt('UPDATE persistent_agent_threads SET not_in_account = 1, updated_at = ? WHERE id = ?').run(now, threadId);
  return ids;
}

/** Raise the account-level read marker (write order, never lower) and take the reported unread count. */
export function applyReadMarkerInTxn(
  core: StoreCore, row: ThreadRow, readThrough: ThreadPosition, unread: number, now: string,
): boolean {
  if (!isPosition(readThrough)) return false;
  const next = maxWriteOrder(threadReadThrough(row), readThrough);
  core.stmt(
    `UPDATE persistent_agent_threads SET read_through_epoch = ?, read_through_seq = ?, unread_count = ?, updated_at = ?
      WHERE id = ?`,
  ).run(next?.epoch ?? null, next?.seq ?? null, isNonNegInt(unread) ? unread : row.unread_count, now, row.id);
  return true;
}

// ---------------------------------------------------------------------------
// Directory
// ---------------------------------------------------------------------------

/**
 * One directory entry, applied on its own (a savepoint inside the caller's transaction, so a failure here never
 * stalls the rest of a snapshot or feed page): an agent this machine does not have is adopted (adoptAgentInTxn);
 * one it has is stamped with the account when unstamped, takes the directory's generation, handle and
 * registration, follows what other computers changed (applyDirectoryChangesInTxn), and mirrors the summary of
 * its connection (state, verification, pairing facts, bind state). An agent stamped for another account is left
 * alone, and so is a report whose generation is below the one held (isStaleDirectoryReport). A connection that became verified by this report is added to `verified` (the swap and verification cue).
 * Returns whether anything was applied.
 */
export function applyDirectoryAgentInTxn(
  core: StoreCore, identity: ThreadsIdentity, agent: DirectoryAgentView, now: string, verified?: string[],
): boolean {
  if (!isAgentId(agent.agentId)) return false;
  const found: string[] = [];
  let applied: boolean;
  try {
    applied = core.nested(() => {
      const row = core.stmt('SELECT * FROM persistent_agents WHERE id = ?').get(agent.agentId) as AgentRow | undefined;
      if (!row) return adoptAgentInTxn(core, identity, agent, now);
      // Older than what is held (written before an operation this machine already applied completed): its handle,
      // registration state and connection summary would move the row back.
      if (isStaleDirectoryReport(row, agent)) return false;
      if (!writeDirectoryEntryInTxn(core, identity, row, agent, msToIso(agent.createdAt) ?? now)) return false;
      core.stmt('UPDATE persistent_agents SET updated_at = ? WHERE id = ?').run(now, agent.agentId);
      applyDirectoryChangesInTxn(core, row, agent, now, identity);
      if (agent.connection && typeof agent.connection === 'object') {
        const became = mirrorConnectionSummaryInTxn(core, agent.agentId, agent.connection, now);
        if (became !== null) found.push(became);
      }
      return true;
    });
  } catch (err) {
    core.logger?.warn('[persistent-agents] a directory entry could not be applied; the rest of the page was', {
      error: err instanceof Error ? err.name : 'unknown',
    });
    return false;
  }
  if (applied) verified?.push(...found);
  return applied;
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export type RecordApplyKind =
  /** A new row. */
  | 'inserted'
  /** This machine's pending post became the record, in place (same row id). */
  | 'promoted'
  /** A cut-over import matched the pre-cut-over row it came from (that row now carries the record id). */
  | 'linked'
  /** Already held. */
  | 'present'
  /** The record is at or below the thread's clear: any local copy was removed, nothing stored. */
  | 'removed'
  /** Malformed, or not this thread's. */
  | 'skipped';

export interface RecordApplyResult {
  kind: RecordApplyKind;
  /** The local row id (null for skipped / removed). */
  id: string | null;
  /** Ids of rows the apply deleted (stale copies, a cleared pending post). */
  removedIds: string[];
}

interface RecordColumns {
  record_kind: string;
  sender_kind: string;
  sender_agent_id: string | null;
  addressed_all: number;
  addressed_json: string;
  body: string;
  links_json: string;
  system_json: string | null;
  delivery_json: string | null;
  moved_json: string | null;
  imported_from: string | null;
  quota_fallback: number;
  at: string | null;
  expires_at: string | null;
  not_in_account: number;
}

function recordColumns(rec: ThreadRecordView, starts: readonly ThreadEpochStart[]): RecordColumns {
  const delivery = rec.delivery && isValidLink(rec.delivery.prUrl)
    ? JSON.stringify({
      prUrl: rec.delivery.prUrl,
      ...(typeof rec.delivery.summary === 'string' ? { summary: sanitizeInboundBody(rec.delivery.summary) } : {}),
      ...(typeof rec.delivery.briefId === 'string' ? { briefId: rec.delivery.briefId } : {}),
    })
    : null;
  const addressed = Array.isArray(rec.addressed?.agentIds) ? rec.addressed.agentIds.filter(isAgentId) : [];
  return {
    record_kind: rec.kind,
    sender_kind: rec.sender.kind,
    sender_agent_id: isAgentId(rec.sender.agentId) ? rec.sender.agentId : null,
    addressed_all: rec.addressed?.all ? 1 : 0,
    addressed_json: JSON.stringify(addressed),
    body: sanitizeInboundBody(rec.body),
    links_json: JSON.stringify(sanitizeLinks(rec.links)),
    system_json: rec.kind === 'system' && rec.system ? JSON.stringify(rec.system) : null,
    delivery_json: delivery,
    moved_json: rec.moved ? JSON.stringify(rec.moved) : null,
    imported_from: isEnvelopeId(rec.importedFrom) ? rec.importedFrom : null,
    quota_fallback: rec.quotaFallback ? 1 : 0,
    at: msToIso(rec.at),
    expires_at: rec.expiresAt === null ? null : msToIso(rec.expiresAt),
    not_in_account: isLeftBehindByRestore({ epoch: rec.epoch, seq: rec.seq }, starts) ? 1 : 0,
  };
}

function wellFormed(rec: ThreadRecordView, threadId: string): boolean {
  return rec.threadId === threadId
    && isRecordId(rec.recordId)
    && isPosInt(rec.epoch)
    && isPosInt(rec.seq)
    && isOneOf(THREAD_RECORD_KINDS, rec.kind)
    && typeof rec.sender === 'object' && rec.sender !== null && isOneOf(THREAD_SENDER_KINDS, rec.sender.kind)
    && (rec.clientOpId === null || isClientOpId(rec.clientOpId));
}

/**
 * Free position (epoch, seq) of a thread for the row `keepId`: a stale sequenced row holding it under another record
 * id cannot be right and is dropped; a linked pre-cut-over row holding it keeps its text and loses the position.
 */
function releasePositionInTxn(
  core: StoreCore, threadId: string, epoch: number, seq: number, keepId: string, removedIds: string[],
): void {
  const squatter = core.stmt(
    'SELECT * FROM persistent_agent_thread_messages WHERE thread_id = ? AND epoch = ? AND seq = ? AND id != ?',
  ).get(threadId, epoch, seq, keepId) as ThreadMessageRow | undefined;
  if (!squatter) return;
  if (squatter.band === THREAD_BAND_SEQUENCED) {
    deleteMessageRow(core, squatter);
    removedIds.push(squatter.id);
  } else {
    core.stmt('UPDATE persistent_agent_thread_messages SET epoch = NULL, seq = NULL WHERE id = ?').run(squatter.id);
  }
}

function deleteMessageRow(core: StoreCore, row: ThreadMessageRow): void {
  if (row.record_id !== null) core.stmt('DELETE FROM persistent_agent_deliveries WHERE record_id = ?').run(row.record_id);
  core.stmt('DELETE FROM persistent_agent_thread_messages WHERE id = ?').run(row.id);
}

/**
 * Apply one record view to its thread (see the module comment for the matching order). `identity` stamps a
 * new row. Never lowers anything: a record already held is left as it is (records are immutable).
 */
export function applyRecordInTxn(
  core: StoreCore, identity: ThreadsIdentity, thread: ThreadRow, rec: ThreadRecordView, now: string,
): RecordApplyResult {
  if (!wellFormed(rec, thread.id)) return { kind: 'skipped', id: null, removedIds: [] };
  // A post (or an import of one) is the only record its clientOpId names alone (see the module comment).
  const opId = rec.sender.kind === 'user' ? rec.clientOpId : null;
  const byOp = opId === null ? undefined : core.stmt(
    'SELECT * FROM persistent_agent_thread_messages WHERE thread_id = ? AND client_op_id = ?',
  ).get(thread.id, opId) as ThreadMessageRow | undefined;
  const byRec = core.stmt('SELECT * FROM persistent_agent_thread_messages WHERE record_id = ?')
    .get(rec.recordId) as ThreadMessageRow | undefined;
  if (byRec && byRec.thread_id !== thread.id) return { kind: 'skipped', id: null, removedIds: [] };
  const removedIds: string[] = [];

  if (isCleared({ epoch: rec.epoch, seq: rec.seq }, threadClearedThrough(thread))) {
    // Every local copy of an erased record goes, a pre-cut-over row the import came from included.
    const legacyCopy = rec.importedFrom !== null && isEnvelopeId(rec.importedFrom)
      ? core.stmt(
        `SELECT * FROM persistent_agent_thread_messages
          WHERE thread_id = ? AND band = ${THREAD_BAND_LEGACY} AND legacy_remote_event_id = ? AND record_id IS NULL`,
      ).all(thread.id, rec.importedFrom) as ThreadMessageRow[]
      : [];
    for (const r of [byOp, byRec, ...legacyCopy]) {
      if (r && !removedIds.includes(r.id)) {
        deleteMessageRow(core, r);
        removedIds.push(r.id);
      }
    }
    return { kind: 'removed', id: null, removedIds };
  }

  let target: ThreadMessageRow | undefined = byOp ?? byRec;
  if (byOp && byRec && byOp.id !== byRec.id && byRec.band === THREAD_BAND_SEQUENCED) {
    deleteMessageRow(core, byRec);
    removedIds.push(byRec.id);
    target = byOp;
  }
  if (!target && rec.importedFrom !== null && isEnvelopeId(rec.importedFrom)) {
    // An import names the protocol-1 envelope it came from: the pre-cut-over row mirrored or copied under that
    // envelope id, or else a pre-thread send this machine re-posted under its old id (its clientOpId), which is
    // promoted in place so the message shows once, whichever of the import and the re-post arrived first.
    target = (core.stmt(
      `SELECT * FROM persistent_agent_thread_messages
        WHERE thread_id = ? AND band = ${THREAD_BAND_LEGACY} AND legacy_remote_event_id = ? AND record_id IS NULL
        ORDER BY order_key LIMIT 1`,
    ).get(thread.id, rec.importedFrom) as ThreadMessageRow | undefined) ?? (core.stmt(
      `SELECT * FROM persistent_agent_thread_messages
        WHERE thread_id = ? AND band = ${THREAD_BAND_PENDING} AND client_op_id = ? AND record_id IS NULL LIMIT 1`,
    ).get(thread.id, rec.importedFrom) as ThreadMessageRow | undefined);
  }

  if (target && target.band === THREAD_BAND_LEGACY) {
    if (target.record_id !== null && (target.record_id !== rec.recordId || target.seq !== null)) {
      return { kind: 'present', id: target.id, removedIds };
    }
    // The row keeps band 0 and its frozen order; it also takes the record's position, so a clear or a history
    // delete covering that record removes this copy too (deleteClearedInTxn).
    releasePositionInTxn(core, thread.id, rec.epoch, rec.seq, target.id, removedIds);
    core.stmt('UPDATE persistent_agent_thread_messages SET record_id = ?, epoch = ?, seq = ?, updated_at = ? WHERE id = ?')
      .run(rec.recordId, rec.epoch, rec.seq, now, target.id);
    return { kind: target.record_id === null ? 'linked' : 'present', id: target.id, removedIds };
  }
  if (target && target.band === THREAD_BAND_SEQUENCED) return { kind: 'present', id: target.id, removedIds };

  releasePositionInTxn(core, thread.id, rec.epoch, rec.seq, target?.id ?? '', removedIds);

  const c = recordColumns(rec, parseEpochStarts(thread.epoch_starts_json));
  if (target && target.band === THREAD_BAND_PENDING) {
    core.stmt(
      `UPDATE persistent_agent_thread_messages
          SET band = ${THREAD_BAND_SEQUENCED}, order_key = ?, record_id = ?, client_op_id = COALESCE(client_op_id, ?),
              epoch = ?, seq = ?, record_kind = ?, sender_kind = ?, sender_agent_id = ?, addressed_all = ?,
              addressed_json = ?, body = ?, links_json = ?, system_json = ?, delivery_json = ?, moved_json = ?,
              imported_from = ?, quota_fallback = ?, at = ?, expires_at = ?, not_in_account = ?,
              post_state = 'posted', next_attempt_at = NULL, last_error = NULL,
              frozen_after_epoch = NULL, frozen_after_seq = NULL, updated_at = ?
        WHERE id = ?`,
    ).run(
      rec.seq, rec.recordId, opId, rec.epoch, rec.seq, c.record_kind, c.sender_kind, c.sender_agent_id,
      c.addressed_all, c.addressed_json, c.body, c.links_json, c.system_json, c.delivery_json, c.moved_json,
      c.imported_from, c.quota_fallback, c.at, c.expires_at, c.not_in_account, now, target.id,
    );
    return { kind: 'promoted', id: target.id, removedIds };
  }

  const id = core.newId();
  core.stmt(
    `INSERT INTO persistent_agent_thread_messages
       (id, thread_id, account_id, origin, band, order_key, record_id, client_op_id, epoch, seq, record_kind,
        sender_kind, sender_agent_id, addressed_all, addressed_json, body, links_json, system_json, delivery_json,
        moved_json, imported_from, quota_fallback, at, expires_at, not_in_account, created_at, updated_at)
     VALUES (?, ?, ?, ?, ${THREAD_BAND_SEQUENCED}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, thread.id, identity.accountId, identity.origin, rec.seq, rec.recordId, opId, rec.epoch, rec.seq,
    c.record_kind, c.sender_kind, c.sender_agent_id, c.addressed_all, c.addressed_json, c.body, c.links_json,
    c.system_json, c.delivery_json, c.moved_json, c.imported_from, c.quota_fallback, c.at, c.expires_at,
    c.not_in_account, now, now,
  );
  return { kind: 'inserted', id, removedIds };
}

// ---------------------------------------------------------------------------
// Deliveries
// ---------------------------------------------------------------------------

/**
 * Upsert one delivery keyed (record id, agent id); no message row is needed. Returns true when anything
 * changed. A state moves forward only, except on_bridge → queued (mirrored from the relay).
 */
export function applyDeliveryInTxn(core: StoreCore, threadId: string, d: ThreadDeliveryView, now: string): boolean {
  if (!isRecordId(d.recordId) || !isAgentId(d.agentId) || !isOneOf(THREAD_DELIVERY_STATES, d.state)) return false;
  const reason = d.state === 'skipped' ? d.reason ?? null : null;
  const at = msToIso(d.at);
  const cur = core.stmt('SELECT * FROM persistent_agent_deliveries WHERE record_id = ? AND agent_id = ?')
    .get(d.recordId, d.agentId) as DeliveryRow | undefined;
  if (!cur) {
    core.stmt(
      `INSERT INTO persistent_agent_deliveries (record_id, agent_id, thread_id, state, reason, addressed, at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(d.recordId, d.agentId, threadId, d.state, reason, d.addressed ? 1 : 0, at, now, now);
    return true;
  }
  const from = toDeliveryState(cur.state);
  const moves = from !== d.state && (deliveryStateAdvances(from, d.state) || (from === 'on_bridge' && d.state === 'queued'));
  const same = from === d.state;
  if (!moves && !same) return false;
  if (same && cur.reason === reason && cur.addressed === (d.addressed ? 1 : 0) && cur.at === at) return false;
  core.stmt(
    `UPDATE persistent_agent_deliveries SET state = ?, reason = ?, addressed = ?, at = ?, updated_at = ?
      WHERE record_id = ? AND agent_id = ?`,
  ).run(d.state, reason, d.addressed ? 1 : 0, at, now, d.recordId, d.agentId);
  return true;
}
