/**
 * Thread sync and history pages (store/threadSyncWrites.ts), and the thread read's order keys
 * (store/threadReads.ts).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import type { PersistentAgentStore } from '../persistentAgentStore';
import type { ThreadSyncPage } from '../../../../../shared/types/relayProtocol';
import { threadOrderKey } from '../../../../../shared/types/persistentAgents';
import { ISO_RE, allTimestampValues } from '../../../services/persistentAgents/__tests__/fakeConnector';
import {
  AGENT_A,
  AGENT_B,
  IDENTITY,
  deliveryView,
  groupId,
  makeThreadsStore,
  recId,
  recordView,
  snapshot,
  summary,
} from './threadWireFixtures';

let raw: Database.Database;
let store: PersistentAgentStore;
const NOW = '2026-12-02T12:00:00.000Z';
const G1 = groupId(1);

beforeEach(async () => {
  ({ raw, store } = makeThreadsStore());
  await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 1, { threads: [summary(G1), summary(AGENT_A)] }), { cursor: null });
});

afterEach(() => {
  for (const v of allTimestampValues(raw)) expect(v.value, `${v.table}.${v.column}`).toMatch(ISO_RE);
  raw.close();
});

function syncPage(over: Partial<ThreadSyncPage> = {}): ThreadSyncPage {
  return {
    threadId: G1, epoch: 1, records: [], gaps: [], deliveries: [], recordsThroughSeq: 0, deliveriesThrough: 0,
    head: null, deliveriesHead: 0, more: false, ...over,
  };
}

function insertPending(id: string, threadId: string, orderKey: number, opts: { state?: string; frozen?: [number, number] } = {}): void {
  raw.prepare(
    `INSERT INTO persistent_agent_thread_messages (id, thread_id, account_id, origin, band, order_key, client_op_id,
       record_kind, sender_kind, body, post_state, frozen_after_epoch, frozen_after_seq, created_at, updated_at)
     VALUES (?, ?, ?, ?, 2, ?, ?, 'message', 'user', 'draft', ?, ?, ?, ?, ?)`,
  ).run(id, threadId, IDENTITY.accountId, IDENTITY.origin, orderKey, `op-${id}`, opts.state ?? 'pending',
    opts.frozen?.[0] ?? null, opts.frozen?.[1] ?? null, NOW, NOW);
}

function insertLegacy(id: string, threadId: string, orderKey: number, envelopeId: string | null = null): void {
  raw.prepare(
    `INSERT INTO persistent_agent_thread_messages (id, thread_id, band, order_key, record_kind, sender_kind, body,
       legacy_direction, legacy_remote_event_id, created_at, updated_at)
     VALUES (?, ?, 0, ?, 'message', 'agent', 'old', 'in', ?, ?, ?)`,
  ).run(id, threadId, orderKey, envelopeId, NOW, NOW);
}

function row(id: string): Record<string, unknown> {
  return raw.prepare('SELECT * FROM persistent_agent_thread_messages WHERE id = ?').get(id) as Record<string, unknown>;
}

function delivery(recordId: string, agentId = AGENT_A): Record<string, unknown> | undefined {
  return raw.prepare('SELECT state, reason FROM persistent_agent_deliveries WHERE record_id = ? AND agent_id = ?').get(recordId, agentId) as
    Record<string, unknown> | undefined;
}

describe('applyThreadSyncPage', () => {
  it('a pending post is promoted in place on its clientOpId (same row id, now in seq order); a repeat is a no-op', async () => {
    insertPending('p1', G1, 1);
    const page = syncPage({
      records: [
        recordView(G1, 1),
        recordView(G1, 2, { clientOpId: 'op-p1', sender: { kind: 'user', agentId: null }, body: 'draft' }),
      ],
      recordsThroughSeq: 2, head: { epoch: 1, seq: 2 }, deliveries: [deliveryView(recId(2))], deliveriesThrough: 5, deliveriesHead: 5,
    });
    const r = await store.applyThreadSyncPage(IDENTITY, G1, page, { epoch: 1, afterSeq: 0, deliveriesSince: 0 });
    expect(r).toMatchObject({ applied: true, deliveriesChanged: 1, more: false });
    expect(row('p1')).toMatchObject({
      band: 1, order_key: 2, seq: 2, epoch: 1, record_id: recId(2), post_state: 'posted', client_op_id: 'op-p1',
    });
    expect(raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_thread_messages').get()).toEqual({ n: 2 });
    expect(raw.prepare('SELECT synced_seq, synced_deliveries_head, head_seq, deliveries_head FROM persistent_agent_threads WHERE id = ?').get(G1))
      .toEqual({ synced_seq: 2, synced_deliveries_head: 5, head_seq: 2, deliveries_head: 5 });
    expect(store.listThreadRangeRows(G1, 1).map((x) => [x.from_seq, x.to_seq, x.kind])).toEqual([[1, 2, 'held']]);
    const keys = store.getThreadMessagePage(G1, null, 10).rows.map((m) => m.orderKey);
    expect(keys).toEqual([threadOrderKey(1, 1, 1), threadOrderKey(1, 2, 1)]);
    // The same page again from the same positions is fenced (the positions moved); nothing changes.
    expect(await store.applyThreadSyncPage(IDENTITY, G1, page, { epoch: 1, afterSeq: 0, deliveriesSince: 0 }))
      .toEqual({ applied: false, reason: 'fenced' });
    // Re-applied from the new positions it matches by record id and inserts nothing.
    const again = await store.applyThreadSyncPage(IDENTITY, G1, { ...page, deliveries: [] }, { epoch: 1, afterSeq: 2, deliveriesSince: 5 });
    expect(again).toMatchObject({ applied: true, messageIds: [] });
    expect(raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_thread_messages').get()).toEqual({ n: 2 });
  });

  it('never lowers the head: a feed summary that raised it after the page was computed keeps its higher head', async () => {
    const head = (): unknown => raw.prepare('SELECT head_epoch, head_seq, synced_seq FROM persistent_agent_threads WHERE id = ?').get(G1);
    await store.applyThreadSyncPage(IDENTITY, G1, syncPage({
      records: [1, 2, 3, 4, 5].map((s) => recordView(G1, s)), recordsThroughSeq: 5, head: { epoch: 1, seq: 5 },
    }), { epoch: 1, afterSeq: 0, deliveriesSince: 0 });
    // The syncer asks from afterSeq 5; the relay computes its answer at head (1,7)...
    const answer = syncPage({ records: [6, 7].map((s) => recordView(G1, s)), recordsThroughSeq: 7, head: { epoch: 1, seq: 7 } });
    // ...meanwhile a feed page announces head (1,10)...
    await store.applyThreadsFeedPage(IDENTITY, {
      cursor: '1:2', more: false, rows: [{ type: 'thread', changeSeq: 2, thread: summary(G1, { head: { epoch: 1, seq: 10 } }) }],
    }, { cursor: '1:1' });
    // ...then the older answer lands: the records apply, the synced position moves, the head stays at 10.
    expect(await store.applyThreadSyncPage(IDENTITY, G1, answer, { epoch: 1, afterSeq: 5, deliveriesSince: 0 }))
      .toMatchObject({ applied: true });
    expect(head()).toEqual({ head_epoch: 1, head_seq: 10, synced_seq: 7 });
    // A page with a higher head raises it; a page with no head or a malformed one leaves it.
    await store.applyThreadSyncPage(IDENTITY, G1, syncPage({ recordsThroughSeq: 7, head: { epoch: 1, seq: 12 } }),
      { epoch: 1, afterSeq: 7, deliveriesSince: 0 });
    expect(head()).toEqual({ head_epoch: 1, head_seq: 12, synced_seq: 7 });
    await store.applyThreadSyncPage(IDENTITY, G1, syncPage({ recordsThroughSeq: 7, head: null }), { epoch: 1, afterSeq: 7, deliveriesSince: 0 });
    await store.applyThreadSyncPage(IDENTITY, G1, syncPage({ recordsThroughSeq: 7, head: { epoch: 0, seq: 99 } }),
      { epoch: 1, afterSeq: 7, deliveriesSince: 0 });
    expect(head()).toEqual({ head_epoch: 1, head_seq: 12, synced_seq: 7 });
  });

  it('deliveries are keyed by record id, need no message row, and never move back (except on_bridge → queued)', async () => {
    const r1 = recId(1);
    const apply = (deliveries: ThreadSyncPage['deliveries'], since: number, through: number) =>
      store.applyThreadSyncPage(IDENTITY, G1, syncPage({ deliveries, deliveriesThrough: through }), { epoch: 1, afterSeq: 0, deliveriesSince: since });
    await apply([deliveryView(r1, { state: 'picked_up' }), deliveryView(r1, { agentId: AGENT_B, state: 'on_bridge' })], 0, 1);
    expect(delivery(r1)).toEqual({ state: 'picked_up', reason: null });
    await apply([deliveryView(r1, { state: 'on_bridge' }), deliveryView(r1, { agentId: AGENT_B, state: 'queued' })], 1, 2);
    expect(delivery(r1)).toEqual({ state: 'picked_up', reason: null });
    expect(delivery(r1, AGENT_B)).toEqual({ state: 'queued', reason: null });
    await apply([deliveryView(r1, { state: 'expired' }), deliveryView(r1, { agentId: AGENT_B, state: 'skipped', reason: 'removed' })], 2, 3);
    expect(delivery(r1)).toEqual({ state: 'picked_up', reason: null });
    expect(delivery(r1, AGENT_B)).toEqual({ state: 'skipped', reason: 'removed' });
    await apply([deliveryView(r1, { state: 'accepted' })], 3, 4);
    expect(delivery(r1)).toEqual({ state: 'accepted', reason: null });
    expect(raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_thread_messages').get()).toEqual({ n: 0 });
  });

  it('gaps and held runs are recorded under the account epoch', async () => {
    await store.applyThreadSyncPage(IDENTITY, G1, syncPage({
      records: [recordView(G1, 4), recordView(G1, 5), recordView(G1, 8)],
      gaps: [{ fromSeq: 1, toSeq: 3, reason: 'expired' }, { fromSeq: 6, toSeq: 7, reason: 'unreadable' }],
      recordsThroughSeq: 8,
    }), { epoch: 1, afterSeq: 0, deliveriesSince: 0 });
    expect(store.listThreadRangeRows(G1, 1).map((x) => [x.from_seq, x.to_seq, x.kind, x.reason])).toEqual([
      [1, 3, 'gap', 'expired'], [4, 5, 'held', null], [6, 7, 'gap', 'unreadable'], [8, 8, 'held', null],
    ]);
  });

  it('a cut-over import is matched to the pre-cut-over row it came from instead of being inserted', async () => {
    insertLegacy('l1', AGENT_A, 1, 'env-1');
    await store.applyThreadSyncPage(IDENTITY, AGENT_A, syncPage({
      threadId: AGENT_A, records: [recordView(AGENT_A, 1, { importedFrom: 'env-1' })], recordsThroughSeq: 1,
    }), { epoch: 1, afterSeq: 0, deliveriesSince: 0 });
    expect(row('l1')).toMatchObject({ band: 0, record_id: recId(1), epoch: 1, seq: 1 });
    expect(raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_thread_messages').get()).toEqual({ n: 1 });
  });

  it('an import that arrives after the send it came from was re-posted under its old id promotes that post instead of adding a row', async () => {
    for (const state of ['pending', 'failed']) {
      const id = `re-${state}`;
      raw.prepare(
        `INSERT INTO persistent_agent_thread_messages (id, thread_id, account_id, origin, band, order_key, client_op_id,
           record_kind, sender_kind, body, post_state, created_at, updated_at)
         VALUES (?, ?, ?, ?, 2, (SELECT COALESCE(MAX(order_key), 0) + 1 FROM persistent_agent_thread_messages WHERE thread_id = ?), ?,
           'message', 'user', 'maybe sent', ?, ?, ?)`,
      ).run(id, AGENT_A, IDENTITY.accountId, IDENTITY.origin, AGENT_A, id, state, NOW, NOW);
    }
    await store.applyThreadSyncPage(IDENTITY, AGENT_A, syncPage({
      threadId: AGENT_A,
      records: [
        recordView(AGENT_A, 1, { importedFrom: 're-pending', clientOpId: null, sender: { kind: 'user', agentId: null }, body: 'maybe sent' }),
        recordView(AGENT_A, 2, { importedFrom: 're-failed', clientOpId: null, sender: { kind: 'user', agentId: null }, body: 'maybe sent' }),
      ],
      recordsThroughSeq: 2,
    }), { epoch: 1, afterSeq: 0, deliveriesSince: 0 });
    expect(row('re-pending')).toMatchObject({ band: 1, record_id: recId(1), seq: 1, post_state: 'posted', client_op_id: 're-pending' });
    expect(row('re-failed')).toMatchObject({ band: 1, record_id: recId(2), seq: 2, post_state: 'posted', client_op_id: 're-failed' });
    expect(raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_thread_messages WHERE thread_id = ?').get(AGENT_A)).toEqual({ n: 2 });
  });

  it('a record at or below the clear is not stored; a page under another epoch or for an unknown thread is refused', async () => {
    await store.applyThreadsFeedPage(IDENTITY, {
      cursor: '1:2', more: false, rows: [{ type: 'thread', changeSeq: 2, thread: summary(G1, { clearedThrough: { epoch: 1, seq: 1 } }) }],
    }, { cursor: '1:1' });
    const r = await store.applyThreadSyncPage(IDENTITY, G1, syncPage({ records: [recordView(G1, 1), recordView(G1, 2)], recordsThroughSeq: 2 }),
      { epoch: 1, afterSeq: 0, deliveriesSince: 0 });
    expect(r).toMatchObject({ applied: true, messageIds: ['id-0001'] });
    expect(raw.prepare('SELECT seq FROM persistent_agent_thread_messages').all()).toEqual([{ seq: 2 }]);
    expect(await store.applyThreadSyncPage(IDENTITY, G1, syncPage({ epoch: 2, recordsThroughSeq: 2 }), { epoch: 2, afterSeq: 2, deliveriesSince: 0 }))
      .toEqual({ applied: false, reason: 'fenced' });
    expect(await store.applyThreadSyncPage(IDENTITY, groupId(9), syncPage({ threadId: groupId(9) }), { epoch: 1, afterSeq: 0, deliveriesSince: 0 }))
      .toEqual({ applied: false, reason: 'unknown_thread' });
  });

  it("records written for one act share the act's clientOpId: each is stored; only a user record is matched on it", async () => {
    // A create's join record per member, then a post by this machine: the joins carry the create's id, and a pending
    // post that happens to have been given the same id is still promoted by the user record alone.
    insertPending('p1', G1, 1);
    const joined = (seq: number, agentId: string): ReturnType<typeof recordView> => recordView(G1, seq, {
      clientOpId: 'op-p1', kind: 'system', sender: { kind: 'system', agentId: null }, body: '',
      system: { code: 'member_joined', agentId, shareLast: 0 },
    });
    const page = syncPage({
      records: [
        joined(1, AGENT_A),
        joined(2, AGENT_B),
        recordView(G1, 3, { clientOpId: 'op-p1', sender: { kind: 'user', agentId: null }, body: 'draft' }),
      ],
      recordsThroughSeq: 3, head: { epoch: 1, seq: 3 },
    });
    expect(await store.applyThreadSyncPage(IDENTITY, G1, page, { epoch: 1, afterSeq: 0, deliveriesSince: 0 }))
      .toMatchObject({ applied: true });
    expect(raw.prepare('SELECT id, seq, record_kind, client_op_id FROM persistent_agent_thread_messages ORDER BY seq').all()).toEqual([
      { id: expect.any(String), seq: 1, record_kind: 'system', client_op_id: null },
      { id: expect.any(String), seq: 2, record_kind: 'system', client_op_id: null },
      { id: 'p1', seq: 3, record_kind: 'message', client_op_id: 'op-p1' },
    ]);
    expect(row('p1')).toMatchObject({ band: 1, record_id: recId(3), post_state: 'posted' });
    // Re-applied (a history page over the same records), nothing is added.
    await store.applyThreadHistoryPage(IDENTITY, G1, {
      threadId: G1, epoch: 1, records: page.records, gaps: [], more: false, nextBeforeSeq: null,
    }, { epoch: 1 });
    expect(raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_thread_messages').get()).toEqual({ n: 3 });
  });

  it('a record a restore left behind is stored marked', async () => {
    await store.applyThreadsFeedPage(IDENTITY, {
      cursor: '1:2', more: false, rows: [{ type: 'thread', changeSeq: 2, thread: summary(G1, { epochStarts: [{ epoch: 2, firstSeq: 3 }] }) }],
    }, { cursor: '1:1' });
    await store.applyThreadHistoryPage(IDENTITY, G1, {
      threadId: G1, epoch: 1, records: [recordView(G1, 2), recordView(G1, 3)], gaps: [], more: false, nextBeforeSeq: null,
    }, { epoch: 1 });
    expect(raw.prepare('SELECT seq, not_in_account FROM persistent_agent_thread_messages ORDER BY seq').all())
      .toEqual([{ seq: 2, not_in_account: 0 }, { seq: 3, not_in_account: 1 }]);
  });
});

describe('applyThreadHistoryPage', () => {
  it('stores older records and gaps, checked against the epoch only', async () => {
    const r = await store.applyThreadHistoryPage(IDENTITY, G1, {
      threadId: G1, epoch: 1, records: [recordView(G1, 3), recordView(G1, 4)], gaps: [{ fromSeq: 1, toSeq: 2, reason: 'deleted' }], more: false, nextBeforeSeq: null,
    }, { epoch: 1 });
    expect(r).toMatchObject({ applied: true, more: false });
    expect(store.listThreadRangeRows(G1, 1).map((x) => [x.from_seq, x.to_seq, x.kind])).toEqual([[1, 2, 'gap'], [3, 4, 'held']]);
    expect(await store.applyThreadHistoryPage(IDENTITY, G1, { threadId: G1, epoch: 2, records: [], gaps: [], more: false, nextBeforeSeq: null }, { epoch: 2 }))
      .toEqual({ applied: false, reason: 'fenced' });
  });
});

describe('applyThreadHistoryPage with seedSync', () => {
  it('starts thread sync above a first page from the head, only while nothing was synced', async () => {
    await store.applyThreadHistoryPage(IDENTITY, G1, {
      threadId: G1, epoch: 1, records: [recordView(G1, 9), recordView(G1, 10)], gaps: [{ fromSeq: 11, toSeq: 11, reason: 'expired' }], more: true, nextBeforeSeq: 9,
    }, { epoch: 1, seedSync: true });
    expect(store.getThreadRow(G1)?.synced_seq).toBe(11);
    await store.applyThreadHistoryPage(IDENTITY, G1, {
      threadId: G1, epoch: 1, records: [recordView(G1, 20)], gaps: [], more: true, nextBeforeSeq: 20,
    }, { epoch: 1, seedSync: true });
    expect(store.getThreadRow(G1)?.synced_seq).toBe(11);
    await store.applyThreadHistoryPage(IDENTITY, AGENT_A, {
      threadId: AGENT_A, epoch: 1, records: [recordView(AGENT_A, 4)], gaps: [], more: true, nextBeforeSeq: 4,
    }, { epoch: 1 });
    expect(store.getThreadRow(AGENT_A)?.synced_seq).toBe(0);
  });
});

describe('getThreadMessagePage: the order key is decided in the read', () => {
  it('pre-cut-over rows, then records by seq then epoch, a stopped post frozen where it was, then pending posts in insert order', async () => {
    insertLegacy('l2', G1, 2);
    insertLegacy('l1', G1, 1);
    insertPending('p-late', G1, 3);
    insertPending('p-early', G1, 1);
    insertPending('f1', G1, 2, { state: 'failed', frozen: [1, 2] });
    await store.applyThreadHistoryPage(IDENTITY, G1, {
      threadId: G1, epoch: 1, records: [1, 2, 3].map((s) => recordView(G1, s)), gaps: [], more: false, nextBeforeSeq: null,
    }, { epoch: 1 });
    const page = store.getThreadMessagePage(G1, null, 50);
    const seqOrId = page.rows.map((m) => m.row.seq ?? m.row.id);
    expect(seqOrId).toEqual(['l1', 'l2', 1, 2, 'f1', 3, 'p-early', 'p-late']);
    const keys = page.rows.map((m) => m.orderKey);
    expect([...keys].sort()).toEqual(keys);
    expect(page.rows.find((m) => m.row.id === 'f1')?.orderKey).toBe(threadOrderKey(1, 2, 1, 3));
    expect(page.hasMore).toBe(false);
  });

  it('pages backward by order key', async () => {
    insertLegacy('l1', G1, 1);
    insertPending('p1', G1, 1);
    await store.applyThreadHistoryPage(IDENTITY, G1, {
      threadId: G1, epoch: 1, records: [1, 2, 3].map((s) => recordView(G1, s)), gaps: [], more: false, nextBeforeSeq: null,
    }, { epoch: 1 });
    const newest = store.getThreadMessagePage(G1, null, 2);
    expect(newest.rows.map((m) => m.row.seq ?? m.row.id)).toEqual([3, 'p1']);
    expect(newest.hasMore).toBe(true);
    const older = store.getThreadMessagePage(G1, newest.rows[0].orderKey, 2);
    expect(older.rows.map((m) => m.row.seq ?? m.row.id)).toEqual([1, 2]);
    const oldest = store.getThreadMessagePage(G1, older.rows[0].orderKey, 2);
    expect(oldest).toMatchObject({ hasMore: false });
    expect(oldest.rows.map((m) => m.row.id)).toEqual(['l1']);
  });
});
