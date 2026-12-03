/**
 * The delete ledger: every clear, thread delete and history delete this machine issues, with its opId and,
 * once the relay accepts it (202), the bound it was accepted with.
 *
 * - The bound is fixed by the FIRST acceptance and never changes: a repeat answered with another bound keeps
 *   the original (a repeat can never erase anything written after the original acceptance).
 * - A row is done when the feed reports the operation finished (its `operation` row with state done). States
 *   only move forward: unsent → pending → done.
 * - Each acceptance (a 202, or the feed reporting the operation) records the account epoch it was seen under
 *   (sent_epoch, never lowered). After an epoch change (a server restore) the unfinished rows and the ones
 *   accepted recently enough that a restore could have rolled them back, whose sent_epoch is below the new
 *   epoch, are re-sent once with their original bounds (the delete runner, services/persistentAgents/threads/
 *   threadDeletes.ts); the next acceptance carries the new epoch. A restore rolls the account back by at most
 *   DELETE_LEDGER_REPLAY_WINDOW_MS, so a done row older than that is pruned.
 * - A delete with nothing left to do on the relay (the thread is already gone) is settled done without a bound
 *   (recordDeleteMoot): it is never re-sent.
 * - A delete the relay refuses as malformed is settled `refused` (recordDeleteRefused), never `done`: nothing was
 *   deleted, and every surface must be able to say so. It is never re-sent on its own (it would be refused again);
 *   the user issues the delete again. A feed `operation` row for it (the relay does hold it) still moves it on.
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline).
 */
import {
  THREADS_DELETE_KINDS,
  isGroupThreadId,
  isHomeThreadId,
  isOpId,
  type DeleteHistoryQuery,
  type DeleteThreadQuery,
  type ThreadsDeleteAccepted,
  type ThreadsDeleteBound,
  type ThreadsDeleteKind,
  type ThreadsFeedRow,
} from '../../../../../shared/types/relayProtocol';
import { isOneOf, type DeleteLedgerState } from '../../../../../shared/types/persistentAgents';
import { InvalidAgentInputError } from '../errors';
import { toDeleteLedgerState, type DeleteLedgerRow, type ThreadsIdentity } from '../rows';
import { compareWriteOrder, maxWriteOrder } from '../../../../../shared/types/relayProtocol';
import { cut } from './sanitize';
import { MAX_ERROR_CHARS, THREADS_QUEUE, type Emit, type StoreCore } from './storeCore';
import { ThreadTouches, deleteClearedInTxn, deleteUnlinkedLegacyInTxn, ownedOrUnstamped, threadClearedThrough } from './threadApply';
import { getFeedStateRow, getThreadRow } from './threadReads';

/** How far back a server restore can roll the account: a delete accepted within it may need replaying. */
export const DELETE_LEDGER_REPLAY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Forward order. refused sits below pending: a feed operation row for the opId means the relay holds it after all. */
const STATE_RANK: Record<DeleteLedgerState, number> = { unsent: 0, refused: 1, pending: 2, done: 3 };

/** One ledger entry to re-send after an epoch change. */
export interface DeleteReplayEntry {
  opId: string;
  kind: ThreadsDeleteKind;
  /** null for delete_history. */
  threadId: string | null;
  /** The bound the relay first accepted; null when no 202 ever arrived (re-sent without one). */
  bound: ThreadsDeleteBound | null;
  state: DeleteLedgerState;
}

/** The query a replay sends: DELETE /threads/:threadId (clear or delete) or DELETE /history. */
export type DeleteReplayRequest =
  | { kind: 'clear_thread' | 'delete_thread'; threadId: string; query: DeleteThreadQuery }
  | { kind: 'delete_history'; query: DeleteHistoryQuery };

export type DeleteAcceptResult =
  /** The bound (and state) were recorded. */
  | 'applied'
  /** The row already had a different bound: the original is kept. */
  | 'kept_original'
  /** No ledger row for this opId under this account. */
  | 'unknown'
  /** The answer does not fit the row (another kind or thread, or a malformed bound). */
  | 'mismatch';

/** A ledger change the renderer shows: a thread's clear or delete on the thread list, a history delete in Settings. */
function ledgerEmits(kind: string): Emit[] {
  return [{ t: 'a', ev: { kind: kind === 'delete_history' ? 'history' : 'threads', agentId: null } }];
}

function getRow(core: StoreCore, identity: ThreadsIdentity, opId: string): DeleteLedgerRow | null {
  return (core.stmt('SELECT * FROM persistent_agent_delete_ledger WHERE op_id = ? AND origin = ? AND account_id = ?')
    .get(opId, identity.origin, identity.accountId) as DeleteLedgerRow | undefined) ?? null;
}

/** The stored bound of a row, or null when none (or it is incomplete). */
export function ledgerBound(row: DeleteLedgerRow): ThreadsDeleteBound | null {
  if (!isOneOf(THREADS_DELETE_KINDS, row.kind)) return null;
  if (row.kind === 'delete_history') {
    return row.history_generation === null ? null : { kind: row.kind, historyGeneration: row.history_generation };
  }
  if (row.thread_id === null || row.through_epoch === null || row.through_seq === null) return null;
  return { kind: row.kind, threadId: row.thread_id, through: { epoch: row.through_epoch, seq: row.through_seq } };
}

function boundFits(row: DeleteLedgerRow, bound: ThreadsDeleteBound): boolean {
  if (bound.kind !== row.kind) return false;
  if (bound.kind === 'delete_history') return Number.isSafeInteger(bound.historyGeneration) && bound.historyGeneration >= 1;
  const t = bound.through;
  return bound.threadId === row.thread_id && typeof t === 'object' && t !== null
    && Number.isSafeInteger(t.epoch) && t.epoch >= 1 && Number.isSafeInteger(t.seq) && t.seq >= 0;
}

function sameBound(a: ThreadsDeleteBound, b: ThreadsDeleteBound): boolean {
  if (a.kind === 'delete_history' || b.kind === 'delete_history') {
    return a.kind === b.kind && a.kind === 'delete_history' && b.kind === 'delete_history' && a.historyGeneration === b.historyGeneration;
  }
  return a.kind === b.kind && a.threadId === b.threadId && a.through.epoch === b.through.epoch && a.through.seq === b.through.seq;
}

function validEpoch(epoch: number | null): number | null {
  return epoch !== null && Number.isSafeInteger(epoch) && epoch >= 1 ? epoch : null;
}

function laterState(a: DeleteLedgerState, b: DeleteLedgerState): DeleteLedgerState {
  return STATE_RANK[b] > STATE_RANK[a] ? b : a;
}

/**
 * Record a bound and a state on a ledger row (INSIDE a transaction): the first bound sticks, the state only
 * moves forward. Shared by a 202 answer and a feed operation row.
 */
function recordBoundInTxn(
  core: StoreCore, row: DeleteLedgerRow, bound: ThreadsDeleteBound, state: DeleteLedgerState, now: string, countAttempt: boolean,
  epoch: number | null,
): DeleteAcceptResult {
  if (!boundFits(row, bound)) return 'mismatch';
  const stored = ledgerBound(row);
  const keep = stored !== null && !sameBound(stored, bound);
  if (keep) core.logger?.warn('[persistent-agents] a delete was answered with another bound; the original is kept');
  const b = stored ?? bound;
  const next = laterState(toDeleteLedgerState(row.state, core.logger), state);
  core.stmt(
    `UPDATE persistent_agent_delete_ledger
        SET through_epoch = ?, through_seq = ?, history_generation = ?, state = ?,
            accepted_at = COALESCE(accepted_at, ?), attempts = attempts + ?, last_error = CASE WHEN ? = 1 THEN NULL ELSE last_error END,
            sent_epoch = CASE WHEN ? IS NULL THEN sent_epoch ELSE MAX(COALESCE(sent_epoch, 0), ?) END,
            updated_at = ?
      WHERE op_id = ?`,
  ).run(
    b.kind === 'delete_history' ? null : b.through.epoch, b.kind === 'delete_history' ? null : b.through.seq,
    b.kind === 'delete_history' ? b.historyGeneration : null, next, now, countAttempt ? 1 : 0, countAttempt ? 1 : 0,
    validEpoch(epoch), validEpoch(epoch), now, row.op_id,
  );
  return keep ? 'kept_original' : 'applied';
}

/**
 * The user issued a delete: a row in state unsent. A clear names a home thread, a thread delete a group
 * thread, a history delete no thread. A repeat with the same opId and the same target returns the row.
 */
export async function recordDeleteIssued(
  core: StoreCore, identity: ThreadsIdentity, input: { opId: string; kind: ThreadsDeleteKind; threadId: string | null },
): Promise<DeleteLedgerRow> {
  const { opId, kind, threadId } = input;
  const targetOk = kind === 'clear_thread' ? isHomeThreadId(threadId)
    : kind === 'delete_thread' ? isGroupThreadId(threadId)
      : kind === 'delete_history' && threadId === null;
  if (!isOpId(opId) || !isOneOf(THREADS_DELETE_KINDS, kind) || !targetOk) {
    throw new InvalidAgentInputError('Invalid delete request.');
  }
  return core.write(THREADS_QUEUE, () => {
    const existing = core.stmt('SELECT * FROM persistent_agent_delete_ledger WHERE op_id = ?').get(opId) as DeleteLedgerRow | undefined;
    if (existing) {
      if (existing.kind !== kind || existing.thread_id !== threadId || existing.origin !== identity.origin
        || existing.account_id !== identity.accountId) {
        throw new InvalidAgentInputError('This delete id is already used for something else.');
      }
      return { result: existing, emits: [] };
    }
    const now = core.iso();
    core.stmt(
      `INSERT INTO persistent_agent_delete_ledger (op_id, origin, account_id, kind, thread_id, state, attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'unsent', 0, ?, ?)`,
    ).run(opId, identity.origin, identity.accountId, kind, threadId, now, now);
    const row = getRow(core, identity, opId);
    if (!row) throw new Error('ledger insert produced no row');
    return { result: row, emits: ledgerEmits(kind) };
  });
}

/**
 * What an accepted bound means for this machine's copy (INSIDE the transaction that recorded it). A clear is
 * applied at once: the bound is fixed, so the local copies of records at or below it (write order) go, sequenced
 * records and the pre-cut-over rows an import linked to one, and the thread's clearedThrough is raised to it. When
 * that raises it (not on a repeat), the thread's unlinked pre-cut-over rows go too: they predate every record, so
 * the clear covers them. A thread delete marks the thread deleting (posts refused) until the feed reports it
 * deleted. A history delete waits for the feed: each thread's summary brings its raised clearedThrough. Pending
 * posts are never touched.
 */
function applyAcceptedBoundLocallyInTxn(core: StoreCore, identity: ThreadsIdentity, bound: ThreadsDeleteBound, now: string): Emit[] {
  if (bound.kind === 'delete_history') return [];
  const thread = getThreadRow(core, bound.threadId);
  if (!thread || !ownedOrUnstamped(thread, identity) || thread.deleted_at !== null) return [];
  const touches = new ThreadTouches();
  if (bound.kind === 'clear_thread') {
    const held = threadClearedThrough(thread);
    const cleared = maxWriteOrder(held, bound.through);
    if (cleared === null) return [];
    const raised = held === null || compareWriteOrder(cleared, held) > 0;
    core.stmt(
      'UPDATE persistent_agent_threads SET cleared_through_epoch = ?, cleared_through_seq = ?, updated_at = ? WHERE id = ?',
    ).run(cleared.epoch, cleared.seq, now, thread.id);
    const epoch = getFeedStateRow(core, identity)?.epoch ?? cleared.epoch;
    const removed = deleteClearedInTxn(core, thread.id, cleared, epoch, now);
    if (raised) removed.push(...deleteUnlinkedLegacyInTxn(core, thread.id, null));
    touches.touch(thread, removed);
  } else if (thread.deleting === 0) {
    core.stmt('UPDATE persistent_agent_threads SET deleting = 1, updated_at = ? WHERE id = ?').run(now, thread.id);
    touches.touch(thread);
  }
  return touches.emits();
}

/**
 * The relay answered 202: record its bound (the first one sticks) and its state, and apply what the bound means
 * for this machine's copy (applyAcceptedBoundLocallyInTxn). `sentEpoch` is the account epoch this machine held
 * when it sent the request (recorded as sent_epoch, never lowered; null = unknown).
 */
export function recordDeleteAccepted(
  core: StoreCore, identity: ThreadsIdentity, accepted: ThreadsDeleteAccepted, sentEpoch: number | null = null,
): Promise<DeleteAcceptResult> {
  return core.write<DeleteAcceptResult>(THREADS_QUEUE, () => {
    const row = getRow(core, identity, accepted.opId);
    if (!row) return { result: 'unknown', emits: [] };
    const state: DeleteLedgerState = accepted.state === 'done' ? 'done' : 'pending';
    const now = core.iso();
    const result = recordBoundInTxn(core, row, accepted.bound, state, now, true, sentEpoch);
    if (result === 'mismatch') return { result, emits: [] };
    const after = getRow(core, identity, accepted.opId);
    const bound = after ? ledgerBound(after) : null;
    return { result, emits: [...ledgerEmits(row.kind), ...(bound ? applyAcceptedBoundLocallyInTxn(core, identity, bound, now) : [])] };
  });
}

/**
 * A delete with nothing left to do on the relay (the thread is already gone there): done, the reason kept, and `epoch` (the account epoch it was sent under) recorded as
 * sent_epoch, so it is not sent again in that epoch.
 */
export function recordDeleteMoot(
  core: StoreCore, identity: ThreadsIdentity, opId: string, reason: string, epoch: number | null = null,
): Promise<boolean> {
  return core.write(THREADS_QUEUE, () => {
    const now = core.iso();
    const e = validEpoch(epoch);
    const r = core.stmt(
      `UPDATE persistent_agent_delete_ledger
          SET state = 'done', attempts = attempts + 1, last_error = ?,
              sent_epoch = CASE WHEN ? IS NULL THEN sent_epoch ELSE MAX(COALESCE(sent_epoch, 0), ?) END, updated_at = ?
        WHERE op_id = ? AND origin = ? AND account_id = ?`,
    ).run(cut(reason, MAX_ERROR_CHARS), e, e, now, opId, identity.origin, identity.accountId);
    return { result: r.changes === 1, emits: r.changes === 1 ? ledgerEmits(getRow(core, identity, opId)?.kind ?? '') : [] };
  });
}

/**
 * The relay refused the delete as malformed: `refused`, the reason kept, `epoch` recorded as sent_epoch. Nothing was
 * deleted; the row is never re-sent on its own and stays until pruned, so the UI can say the delete did not happen.
 */
export function recordDeleteRefused(
  core: StoreCore, identity: ThreadsIdentity, opId: string, reason: string, epoch: number | null = null,
): Promise<boolean> {
  return core.write(THREADS_QUEUE, () => {
    const now = core.iso();
    const e = validEpoch(epoch);
    const r = core.stmt(
      `UPDATE persistent_agent_delete_ledger
          SET state = 'refused', attempts = attempts + 1, last_error = ?,
              sent_epoch = CASE WHEN ? IS NULL THEN sent_epoch ELSE MAX(COALESCE(sent_epoch, 0), ?) END, updated_at = ?
        WHERE op_id = ? AND origin = ? AND account_id = ?`,
    ).run(cut(reason, MAX_ERROR_CHARS), e, e, now, opId, identity.origin, identity.accountId);
    return { result: r.changes === 1, emits: r.changes === 1 ? ledgerEmits(getRow(core, identity, opId)?.kind ?? '') : [] };
  });
}

/** A send failed (it stays in the ledger and is re-sent): attempts + 1, the reason kept. */
export function recordDeleteFailed(core: StoreCore, identity: ThreadsIdentity, opId: string, error: string): Promise<boolean> {
  return core.write(THREADS_QUEUE, () => {
    const now = core.iso();
    const r = core.stmt(
      `UPDATE persistent_agent_delete_ledger SET attempts = attempts + 1, last_error = ?, updated_at = ?
        WHERE op_id = ? AND origin = ? AND account_id = ?`,
    ).run(cut(error, MAX_ERROR_CHARS), now, opId, identity.origin, identity.accountId);
    return { result: r.changes === 1, emits: r.changes === 1 ? ledgerEmits(getRow(core, identity, opId)?.kind ?? '') : [] };
  });
}

/**
 * A feed `operation` row (INSIDE the feed page's transaction): fills a bound the 202 never brought, and moves
 * the state forward (done when the relay finished every step). The relay holds the operation under the feed
 * page's epoch, which is recorded as sent_epoch. Rows for opIds this machine did not issue are ignored.
 */
export function applyDeleteOperationInTxn(
  core: StoreCore, identity: ThreadsIdentity, op: Extract<ThreadsFeedRow, { type: 'operation' }>, now: string, epoch: number,
): 'thread' | 'history' | null {
  const row = getRow(core, identity, op.opId);
  if (!row) return null;
  const result = recordBoundInTxn(core, row, op.bound, op.state === 'done' ? 'done' : 'pending', now, false, epoch);
  if (result === 'mismatch') {
    core.logger?.warn('[persistent-agents] a feed operation row does not fit its ledger entry');
    return null;
  }
  // The state moved (finished, or the relay holds a refused one after all): the renderer reads it again.
  if (getRow(core, identity, op.opId)?.state === row.state) return null;
  return row.kind === 'delete_history' ? 'history' : 'thread';
}

/**
 * After an epoch change: every unfinished delete, and every done one accepted within the replay window, with
 * its original bound, oldest first.
 */
export function listDeletesForReplay(core: StoreCore, identity: ThreadsIdentity, now: Date): DeleteReplayEntry[] {
  const cutoff = new Date(now.getTime() - DELETE_LEDGER_REPLAY_WINDOW_MS).toISOString();
  const rows = core.stmt(
    `SELECT * FROM persistent_agent_delete_ledger
      WHERE origin = ? AND account_id = ?
        AND state != 'refused' AND (state != 'done' OR accepted_at IS NULL OR accepted_at >= ?)
      ORDER BY created_at, rowid`,
  ).all(identity.origin, identity.accountId, cutoff) as DeleteLedgerRow[];
  const out: DeleteReplayEntry[] = [];
  for (const r of rows) {
    if (!isOneOf(THREADS_DELETE_KINDS, r.kind)) continue;
    out.push({ opId: r.op_id, kind: r.kind, threadId: r.thread_id, bound: ledgerBound(r), state: toDeleteLedgerState(r.state, core.logger) });
  }
  return out;
}

/** The request a replay sends: the original bound when there is one, else the opId alone. */
export function deleteReplayRequest(entry: DeleteReplayEntry): DeleteReplayRequest | null {
  const b = entry.bound;
  if (entry.kind === 'delete_history') {
    return { kind: entry.kind, query: b && b.kind === 'delete_history' ? { opId: entry.opId, historyGeneration: b.historyGeneration } : { opId: entry.opId } };
  }
  if (entry.threadId === null) return null;
  const query: DeleteThreadQuery = b && b.kind !== 'delete_history'
    ? { opId: entry.opId, throughEpoch: b.through.epoch, throughSeq: b.through.seq }
    : { opId: entry.opId };
  return { kind: entry.kind, threadId: entry.threadId, query };
}

/**
 * Prune done rows accepted before the replay window (a restore cannot reach them any more), and refused rows not
 * touched within it (the refusal has been on show for that long).
 */
export function pruneDeleteLedger(core: StoreCore, identity: ThreadsIdentity, now: Date): Promise<number> {
  return core.write(THREADS_QUEUE, () => {
    const cutoff = new Date(now.getTime() - DELETE_LEDGER_REPLAY_WINDOW_MS).toISOString();
    const r = core.stmt(
      `DELETE FROM persistent_agent_delete_ledger
        WHERE origin = ? AND account_id = ?
          AND ((state = 'done' AND accepted_at IS NOT NULL AND accepted_at < ?) OR (state = 'refused' AND updated_at < ?))`,
    ).run(identity.origin, identity.accountId, cutoff, cutoff);
    return { result: r.changes, emits: [] };
  });
}

export function listDeleteLedgerRows(core: StoreCore, identity: ThreadsIdentity): DeleteLedgerRow[] {
  return core.stmt('SELECT * FROM persistent_agent_delete_ledger WHERE origin = ? AND account_id = ? ORDER BY created_at, rowid')
    .all(identity.origin, identity.accountId) as DeleteLedgerRow[];
}
