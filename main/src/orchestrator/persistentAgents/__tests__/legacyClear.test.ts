/**
 * A clear of a home thread, and a history delete, reach the pre-cut-over rows (band 0) too (store/threadApply.ts,
 * store/deleteLedgerWrites.ts): an import-linked row goes with the record it copies, and the unlinked ones go when
 * the clear is first applied here. Pending posts keep the existing rule.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import type { PersistentAgentStore } from '../persistentAgentStore';
import type { ThreadPosition, ThreadSyncPage } from '../../../../../shared/types/relayProtocol';
import { ISO_RE, allTimestampValues } from '../../../services/persistentAgents/__tests__/fakeConnector';
import { AGENT_A, IDENTITY, cursor, makeThreadsStore, recId, recordView, snapshot, summary } from './threadWireFixtures';

let raw: Database.Database;
let store: PersistentAgentStore;
const NOW = '2026-12-02T12:00:00.000Z';
let feedAt = 1;

beforeEach(async () => {
  ({ raw, store } = makeThreadsStore());
  feedAt = 1;
  await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 1, { threads: [summary(AGENT_A, { head: { epoch: 1, seq: 3 } })] }), { cursor: null });
});

afterEach(() => {
  for (const v of allTimestampValues(raw)) expect(v.value, `${v.table}.${v.column}`).toMatch(ISO_RE);
  raw.close();
});

/** A pre-cut-over row: migrated or mirrored, stamped with the account unless `unassigned`. */
function insertLegacy(id: string, orderKey: number, opts: { envelopeId?: string; unassigned?: boolean } = {}): void {
  raw.prepare(
    `INSERT INTO persistent_agent_thread_messages (id, thread_id, account_id, origin, band, order_key, record_kind, sender_kind,
       body, legacy_direction, legacy_remote_event_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, ?, 'message', 'agent', 'old', 'in', ?, ?, ?)`,
  ).run(id, AGENT_A, opts.unassigned ? null : IDENTITY.accountId, opts.unassigned ? null : IDENTITY.origin, orderKey,
    opts.envelopeId ?? null, NOW, NOW);
}

function insertPending(id: string, orderKey: number): void {
  raw.prepare(
    `INSERT INTO persistent_agent_thread_messages (id, thread_id, account_id, origin, band, order_key, client_op_id,
       record_kind, sender_kind, body, post_state, created_at, updated_at)
     VALUES (?, ?, ?, ?, 2, ?, ?, 'message', 'user', 'draft', 'pending', ?, ?)`,
  ).run(id, AGENT_A, IDENTITY.accountId, IDENTITY.origin, orderKey, `op-${id}`, NOW, NOW);
}

function ids(): string[] {
  return (raw.prepare('SELECT id FROM persistent_agent_thread_messages WHERE thread_id = ? ORDER BY band, order_key')
    .all(AGENT_A) as Array<{ id: string }>).map((r) => r.id);
}

async function sync(records: ThreadSyncPage['records'], head: number): Promise<void> {
  await store.applyThreadSyncPage(IDENTITY, AGENT_A, {
    threadId: AGENT_A, epoch: 1, records, gaps: [], deliveries: [], recordsThroughSeq: head, deliveriesThrough: 0,
    head: { epoch: 1, seq: head }, deliveriesHead: 0, more: false,
  }, { epoch: 1, afterSeq: 0, deliveriesSince: 0 });
}

async function clearHere(opId: string, seq: number): Promise<void> {
  await store.recordThreadDeleteIssued(IDENTITY, { opId, kind: 'clear_thread', threadId: AGENT_A });
  await store.recordThreadDeleteAccepted(IDENTITY, {
    opId, bound: { kind: 'clear_thread', threadId: AGENT_A, through: { epoch: 1, seq } }, state: 'pending', repeat: false,
  }, 1);
}

/** Another computer's clear, or a history delete: the feed brings the thread's raised clearedThrough. */
async function feedSummary(clearedThrough: ThreadPosition | null, head = 3): Promise<void> {
  const from = cursor(1, feedAt);
  feedAt += 1;
  await store.applyThreadsFeedPage(IDENTITY, {
    cursor: cursor(1, feedAt), more: false,
    rows: [{ type: 'thread', changeSeq: feedAt, thread: summary(AGENT_A, { head: { epoch: 1, seq: head }, clearedThrough }) }],
  }, { cursor: from });
}

describe('a clear reaches the pre-cut-over rows', () => {
  it('an import link stores the record position on the band-0 row, which keeps its band and order', async () => {
    insertLegacy('l1', 7, { envelopeId: 'env-1' });
    await sync([recordView(AGENT_A, 1, { importedFrom: 'env-1' })], 1);
    expect(raw.prepare('SELECT band, order_key, record_id, epoch, seq FROM persistent_agent_thread_messages WHERE id = ?').get('l1'))
      .toEqual({ band: 0, order_key: 7, record_id: recId(1), epoch: 1, seq: 1 });
  });

  it('this machine\'s Clear removes migrated, mirrored and import-linked rows it covers; pending posts stay', async () => {
    insertLegacy('migrated', 1);
    insertLegacy('migrated-other-account', 2, { unassigned: true });
    insertLegacy('mirrored', 3, { envelopeId: 'env-9' });
    insertLegacy('linked-1', 4, { envelopeId: 'env-1' });
    insertPending('p1', 1);
    await sync([recordView(AGENT_A, 1, { importedFrom: 'env-1' }), recordView(AGENT_A, 2)], 2);
    expect(ids()).toEqual(['migrated', 'migrated-other-account', 'mirrored', 'linked-1', 'id-0001', 'p1']);
    await clearHere('clr-1', 2);
    expect(ids()).toEqual(['p1']);
  });

  it('a linked row imported above the bound stays; one at or below it goes', async () => {
    insertLegacy('linked-1', 1, { envelopeId: 'env-1' });
    insertLegacy('linked-3', 2, { envelopeId: 'env-3' });
    await sync([recordView(AGENT_A, 1, { importedFrom: 'env-1' }), recordView(AGENT_A, 3, { importedFrom: 'env-3' })], 3);
    await clearHere('clr-2', 2);
    expect(ids()).toEqual(['linked-3']);
  });

  it('a Clear accepted before the bind import keeps what the import brings above the bound', async () => {
    insertLegacy('waiting', 1, { envelopeId: 'env-4' });
    await clearHere('clr-3', 3);
    expect(ids()).toEqual([]);
    await sync([recordView(AGENT_A, 4, { importedFrom: 'env-4', body: 'imported' })], 4);
    expect(raw.prepare('SELECT band, record_id, body FROM persistent_agent_thread_messages WHERE thread_id = ?').all(AGENT_A))
      .toEqual([{ band: 1, record_id: recId(4), body: 'imported' }]);
  });

  it('a repeat of the same Clear does not remove rows mirrored since', async () => {
    await clearHere('clr-4', 3);
    insertLegacy('mirrored-later', 1, { envelopeId: 'env-7' });
    await store.recordThreadDeleteAccepted(IDENTITY, {
      opId: 'clr-4', bound: { kind: 'clear_thread', threadId: AGENT_A, through: { epoch: 1, seq: 3 } }, state: 'pending', repeat: true,
    }, 1);
    expect(ids()).toEqual(['mirrored-later']);
  });

  it('a clear or history delete from the feed removes this account\'s rows, leaves unassigned ones, and runs once per raise', async () => {
    insertLegacy('stamped', 1);
    insertLegacy('unassigned', 2, { unassigned: true });
    insertLegacy('linked-2', 3, { envelopeId: 'env-2' });
    await sync([recordView(AGENT_A, 2, { importedFrom: 'env-2' })], 3);
    await feedSummary({ epoch: 1, seq: 3 });
    expect(ids()).toEqual(['unassigned']);
    // A summary repeating the same clearedThrough (any later change to the thread) leaves rows mirrored since.
    insertLegacy('mirrored-later', 4, { envelopeId: 'env-8' });
    await feedSummary({ epoch: 1, seq: 3 }, 4);
    expect(ids()).toEqual(['unassigned', 'mirrored-later']);
    // A thread never cleared leaves them too.
    expect(raw.prepare('SELECT cleared_through_seq AS s FROM persistent_agent_threads WHERE id = ?').get(AGENT_A)).toEqual({ s: 3 });
  });

  it('a summary with no clear leaves every pre-cut-over row', async () => {
    insertLegacy('stamped', 1);
    await feedSummary(null);
    expect(ids()).toEqual(['stamped']);
  });

  it('a cleared import arriving late removes the pre-cut-over row it came from', async () => {
    await feedSummary({ epoch: 1, seq: 3 });
    insertLegacy('mirrored-after', 1, { envelopeId: 'env-5', unassigned: true });
    await sync([recordView(AGENT_A, 2, { importedFrom: 'env-5' })], 3);
    expect(ids()).toEqual([]);
  });
});
