/**
 * Applying a thread sync page (new records forward, plus delivery changes) and a history page (older records
 * backward), each in ONE transaction.
 *
 * A user record is matched on client_op_id, then record id (a pending post is promoted in place); any other
 * record on its record id alone (threadApply.ts says why). Deliveries are
 * keyed by record id, and the page's held runs and closed gaps are recorded in the thread's ranges under the
 * account epoch. A result is checked against the account, origin and epoch it was requested under, and a sync
 * page also against the positions it resumed from: anything else writes nothing and reports `fenced`.
 */
import {
  THREAD_GAP_REASONS,
  maxWriteOrder,
  type ThreadGap,
  type ThreadHistoryPage,
  type ThreadRecordView,
  type ThreadSyncPage,
} from '../../../../../shared/types/relayProtocol';
import { isOneOf } from '../../../../../shared/types/persistentAgents';
import type { ThreadRow, ThreadsIdentity } from '../rows';
import { THREADS_QUEUE, type StoreCore } from './storeCore';
import {
  ThreadTouches,
  applyDeliveryInTxn,
  applyRecordInTxn,
  isPosition,
  paintRangeInTxn,
  seqRuns,
  stampedFor,
  threadHead,
} from './threadApply';
import { getFeedStateRow, getThreadRow } from './threadReads';

export type ThreadPageRefusal = { applied: false; reason: 'fenced' | 'unknown_thread' | 'invalid' };

export type ThreadPageApplyResult =
  | ThreadPageRefusal
  | {
    applied: true;
    /** Rows inserted, promoted or linked by this page. */
    messageIds: string[];
    deliveriesChanged: number;
    more: boolean;
  };

/** The thread, when it is this account's, alive, and the account is still on `epoch`. */
function liveThread(core: StoreCore, identity: ThreadsIdentity, threadId: string, epoch: number): ThreadRow | ThreadPageRefusal {
  const fs = getFeedStateRow(core, identity);
  if (!fs || fs.epoch !== epoch) return { applied: false, reason: 'fenced' };
  const t = getThreadRow(core, threadId);
  if (!t || !stampedFor(t, identity) || t.deleted_at !== null) return { applied: false, reason: 'unknown_thread' };
  return t;
}

interface RecordsApplied {
  messageIds: string[];
  removedIds: string[];
  heldSeqs: number[];
}

function applyRecordsAndGaps(
  core: StoreCore, identity: ThreadsIdentity, thread: ThreadRow, epoch: number,
  records: readonly ThreadRecordView[], gaps: readonly ThreadGap[], now: string,
): RecordsApplied {
  const out: RecordsApplied = { messageIds: [], removedIds: [], heldSeqs: [] };
  for (const g of gaps) {
    if (!isOneOf(THREAD_GAP_REASONS, g.reason)) continue;
    paintRangeInTxn(core, thread.id, epoch, g.fromSeq, g.toSeq, 'gap', g.reason, now);
  }
  for (const rec of records) {
    const r = applyRecordInTxn(core, identity, thread, rec, now);
    out.removedIds.push(...r.removedIds);
    if (r.kind === 'inserted' || r.kind === 'promoted' || r.kind === 'linked') out.messageIds.push(r.id ?? '');
    if (r.kind !== 'skipped' && r.kind !== 'removed') out.heldSeqs.push(rec.seq);
  }
  for (const [from, to] of seqRuns(out.heldSeqs)) paintRangeInTxn(core, thread.id, epoch, from, to, 'held', null, now);
  out.messageIds = out.messageIds.filter((id) => id !== '');
  return out;
}

/**
 * One page of GET /threads/:id/sync. `expected` is what the request was made with: the account epoch, and
 * the thread's synced_seq / synced_deliveries_head it resumed from. On success those advance to the page's
 * resume positions, and the thread's head and deliveriesHead are raised to the page's values (never lowered).
 */
export function applyThreadSyncPage(
  core: StoreCore, identity: ThreadsIdentity, threadId: string, page: ThreadSyncPage,
  expected: { epoch: number; afterSeq: number; deliveriesSince: number },
): Promise<ThreadPageApplyResult> {
  return core.write<ThreadPageApplyResult>(THREADS_QUEUE, () => {
    if (page.threadId !== threadId || page.epoch !== expected.epoch || !Array.isArray(page.records)
      || !Array.isArray(page.deliveries) || !Array.isArray(page.gaps)
      || !Number.isSafeInteger(page.recordsThroughSeq) || page.recordsThroughSeq < expected.afterSeq
      || !Number.isSafeInteger(page.deliveriesThrough) || page.deliveriesThrough < expected.deliveriesSince) {
      return { result: { applied: false, reason: 'invalid' } as const, emits: [] };
    }
    const t = liveThread(core, identity, threadId, expected.epoch);
    if (!('id' in t)) return { result: t, emits: [] };
    if (t.synced_seq !== expected.afterSeq || t.synced_deliveries_head !== expected.deliveriesSince) {
      return { result: { applied: false, reason: 'fenced' } as const, emits: [] };
    }
    const now = core.iso();
    const applied = applyRecordsAndGaps(core, identity, t, expected.epoch, page.records, page.gaps, now);
    let deliveriesChanged = 0;
    for (const d of page.deliveries) if (applyDeliveryInTxn(core, threadId, d, now)) deliveriesChanged += 1;
    // The head is raised only, in write order: a feed summary applied after this page was computed may already
    // have announced a later head, and lowering it would hide the records above until something else changed.
    const head = maxWriteOrder(threadHead(t), isPosition(page.head) ? page.head : null);
    core.stmt(
      `UPDATE persistent_agent_threads
          SET synced_seq = ?, synced_deliveries_head = ?, head_epoch = ?, head_seq = ?,
              deliveries_head = MAX(deliveries_head, ?), updated_at = ?
        WHERE id = ?`,
    ).run(
      page.recordsThroughSeq, page.deliveriesThrough, head?.epoch ?? null, head?.seq ?? null,
      Number.isSafeInteger(page.deliveriesHead) ? page.deliveriesHead : 0, now, threadId,
    );
    const touches = new ThreadTouches();
    if (applied.messageIds.length > 0 || applied.removedIds.length > 0 || deliveriesChanged > 0) {
      touches.touch(t, [...applied.messageIds, ...applied.removedIds], deliveriesChanged > 0);
    }
    return {
      result: { applied: true, messageIds: applied.messageIds, deliveriesChanged, more: page.more === true } as const,
      emits: touches.emits(),
    };
  });
}

/**
 * One page of GET /threads/:id/messages (backward): its records and gaps, checked against the epoch.
 *
 * `seedSync`: the page was asked from the head (no beforeSeq) for a thread this machine has never synced, so
 * thread sync starts above it instead of from the thread's first record (recent first, older pages on demand).
 * The sync position moves only while it is still 0.
 */
export function applyHistoryPage(
  core: StoreCore, identity: ThreadsIdentity, threadId: string, page: ThreadHistoryPage,
  expected: { epoch: number; seedSync?: boolean },
): Promise<ThreadPageApplyResult> {
  return core.write<ThreadPageApplyResult>(THREADS_QUEUE, () => {
    if (page.threadId !== threadId || page.epoch !== expected.epoch || !Array.isArray(page.records) || !Array.isArray(page.gaps)) {
      return { result: { applied: false, reason: 'invalid' } as const, emits: [] };
    }
    const t = liveThread(core, identity, threadId, expected.epoch);
    if (!('id' in t)) return { result: t, emits: [] };
    const now = core.iso();
    const applied = applyRecordsAndGaps(core, identity, t, expected.epoch, page.records, page.gaps, now);
    if (expected.seedSync && t.synced_seq === 0) {
      const top = Math.max(0, ...page.records.map((r) => r.seq), ...page.gaps.map((g) => g.toSeq));
      if (Number.isSafeInteger(top) && top > 0) {
        core.stmt('UPDATE persistent_agent_threads SET synced_seq = ?, updated_at = ? WHERE id = ? AND synced_seq = 0')
          .run(top, now, threadId);
      }
    }
    const touches = new ThreadTouches();
    if (applied.messageIds.length > 0 || applied.removedIds.length > 0) touches.touch(t, [...applied.messageIds, ...applied.removedIds]);
    return {
      result: { applied: true, messageIds: applied.messageIds, deliveriesChanged: 0, more: page.more === true } as const,
      emits: touches.emits(),
    };
  });
}
