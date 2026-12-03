/**
 * Snapshot and feed-page apply (store/feedWrites.ts): one transaction each, compare-and-set on the stored
 * feed cursor, and the snapshot rules of the thread design (replace, clear, missing threads, restore marks).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { persistentAgentEvents, PERSISTENT_AGENTS_CHANNEL, persistentAgentThreadChannel } from '../../persistentAgentsBridge';
import type { PersistentAgentStore } from '../persistentAgentStore';
import type { ThreadsFeedPage } from '../../../../../shared/types/relayProtocol';
import type { PersistentAgentThreadEvent, PersistentAgentsChangedEvent } from '../../../../../shared/types/persistentAgents';
import { ISO_RE, allTimestampValues } from '../../../services/persistentAgents/__tests__/fakeConnector';
import {
  AGENT_A,
  AGENT_B,
  IDENTITY,
  OTHER_IDENTITY,
  account,
  cursor,
  directoryAgent,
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

beforeEach(() => {
  ({ raw, store } = makeThreadsStore());
});

afterEach(() => {
  for (const v of allTimestampValues(raw)) expect(v.value, `${v.table}.${v.column}`).toMatch(ISO_RE);
  raw.close();
});

function insertAgent(id: string, opts: { directoryState?: string; account?: string | null } = {}): void {
  raw.prepare(
    `INSERT INTO persistent_agents (id, handle, display_name, vendor, created_at, updated_at, directory_state, account_id, origin)
     VALUES (?, ?, 'A', 'anthropic-duet', ?, ?, ?, ?, ?)`,
  ).run(id, `h-${id.slice(0, 4)}`, NOW, NOW, opts.directoryState ?? 'local', opts.account ?? null,
    opts.account ? IDENTITY.origin : null);
}

function insertConnection(id: string, agentId: string, remoteId: string): void {
  raw.prepare(
    `INSERT INTO persistent_agent_connections (id, agent_id, kind, connector_id, connector_version, state, capabilities_json,
       remote_id, is_current, created_at, updated_at)
     VALUES (?, ?, 'bridge', 'bridge', 1, 'verified', '{}', ?, 1, ?, ?)`,
  ).run(id, agentId, remoteId, NOW, NOW);
}

function insertPending(id: string, threadId: string, orderKey: number): void {
  raw.prepare(
    `INSERT INTO persistent_agent_thread_messages (id, thread_id, account_id, origin, band, order_key, client_op_id,
       record_kind, sender_kind, body, post_state, created_at, updated_at)
     VALUES (?, ?, ?, ?, 2, ?, ?, 'message', 'user', 'draft', 'pending', ?, ?)`,
  ).run(id, threadId, IDENTITY.accountId, IDENTITY.origin, orderKey, `op-${id}`, NOW, NOW);
}

function insertLegacy(id: string, threadId: string, orderKey: number): void {
  raw.prepare(
    `INSERT INTO persistent_agent_thread_messages (id, thread_id, band, order_key, record_kind, sender_kind, body,
       legacy_direction, created_at, updated_at)
     VALUES (?, ?, 0, ?, 'message', 'agent', 'old', 'in', ?, ?)`,
  ).run(id, threadId, orderKey, NOW, NOW);
}

let recordNo = 0;
function insertRecord(threadId: string, epoch: number, seq: number, id = `r-${epoch}-${seq}`): string {
  const rid = recId(500_000 + ++recordNo);
  raw.prepare(
    `INSERT INTO persistent_agent_thread_messages (id, thread_id, account_id, origin, band, order_key, record_id, epoch, seq,
       record_kind, sender_kind, body, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, 'message', 'agent', 'x', ?, ?)`,
  ).run(id, threadId, IDENTITY.accountId, IDENTITY.origin, seq, rid, epoch, seq, NOW, NOW);
  raw.prepare(
    `INSERT INTO persistent_agent_deliveries (record_id, agent_id, thread_id, state, created_at, updated_at)
     VALUES (?, ?, ?, 'picked_up', ?, ?)`,
  ).run(rid, AGENT_A, threadId, NOW, NOW);
  return id;
}

function ids(sql: string, ...params: unknown[]): string[] {
  return (raw.prepare(sql).all(...params) as Array<{ id: string }>).map((r) => r.id);
}

function thread(id: string): Record<string, unknown> {
  return raw.prepare('SELECT * FROM persistent_agent_threads WHERE id = ?').get(id) as Record<string, unknown>;
}

/** Agents-level events, and thread events on the given channels (a group thread's channel is its own id). */
function captureEvents(channels: readonly string[]): { a: PersistentAgentsChangedEvent[]; t: PersistentAgentThreadEvent[]; stop(): void } {
  const a: PersistentAgentsChangedEvent[] = [];
  const t: PersistentAgentThreadEvent[] = [];
  const onA = (e: PersistentAgentsChangedEvent): void => { a.push(e); };
  const onT = (e: PersistentAgentThreadEvent): void => { t.push(e); };
  persistentAgentEvents.on(PERSISTENT_AGENTS_CHANNEL, onA);
  for (const c of channels) persistentAgentEvents.on(persistentAgentThreadChannel(c), onT);
  return {
    a, t,
    stop: () => {
      persistentAgentEvents.off(PERSISTENT_AGENTS_CHANNEL, onA);
      for (const c of channels) persistentAgentEvents.off(persistentAgentThreadChannel(c), onT);
    },
  };
}

const G1 = groupId(1);
const G2 = groupId(2);
const G3 = groupId(3);

describe('applyThreadsSnapshot', () => {
  it('a first snapshot stores the account, threads, members and read markers; a stale cursor writes nothing', async () => {
    const r = await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 10, {
      account: account({ history: 'on', historyGeneration: 4, keptBytes: 12 }),
      threads: [summary(G1, {
        head: { epoch: 1, seq: 5 }, headAt: Date.parse(NOW), deliveriesHead: 9, readThrough: { epoch: 1, seq: 3 }, unread: 2,
        members: [{ agentId: AGENT_A, joinedSeq: 0 }, { agentId: AGENT_B, joinedSeq: 2 }],
      })],
    }), { cursor: null });
    expect(r).toEqual({ applied: true, epochChanged: false, deletedThreadIds: [], notInAccountThreadIds: [], outcomeUnknownPostIds: [], becameVerified: [] });
    expect(store.getThreadsFeedState(IDENTITY)).toMatchObject({
      epoch: 1, cursor: cursor(1, 10), history: 'on', history_generation: 4, kept_bytes: 12, threads_enabled: 1,
    });
    expect(thread(G1)).toMatchObject({
      account_id: 'acct-1', is_home: 0, title: 'Plan', head_seq: 5, deliveries_head: 9, read_through_seq: 3,
      unread_count: 2, synced_seq: 0,
    });
    expect(store.listThreadMemberRows([G1]).map((m) => [m.agent_id, m.joined_seq])).toEqual([[AGENT_A, 0], [AGENT_B, 2]]);
    const before = JSON.stringify(raw.prepare('SELECT * FROM persistent_agent_threads').all());
    expect(await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 20, { threads: [] }), { cursor: null }))
      .toEqual({ applied: false, reason: 'fenced' });
    expect(JSON.stringify(raw.prepare('SELECT * FROM persistent_agent_threads').all())).toBe(before);
  });

  it('a snapshot replaces members and the read marker, and keeps pending posts and pre-cut-over rows', async () => {
    await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 1, {
      threads: [summary(AGENT_A, { readThrough: { epoch: 1, seq: 9 }, members: [{ agentId: AGENT_A, joinedSeq: 0 }] })],
    }), { cursor: null });
    insertPending('p1', AGENT_A, 1);
    insertLegacy('l1', AGENT_A, 1);
    insertRecord(AGENT_A, 1, 1);
    await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 2, {
      threads: [summary(AGENT_A, { readThrough: { epoch: 1, seq: 4 }, clearedThrough: { epoch: 1, seq: 1 } })],
    }), { cursor: cursor(1, 1) });
    expect(thread(AGENT_A)).toMatchObject({ read_through_seq: 4, home_agent_id: AGENT_A, is_home: 1, title: null });
    expect(ids('SELECT id FROM persistent_agent_thread_messages ORDER BY id')).toEqual(['l1', 'p1']);
    expect(raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_deliveries').get()).toEqual({ n: 0 });
  });

  it('clearedThrough deletes sequenced records at or below it in WRITE order, across epochs', async () => {
    await store.applyThreadsSnapshot(IDENTITY, snapshot(2, 1, { threads: [summary(G1)] }), { cursor: null });
    insertRecord(G1, 1, 1);
    insertRecord(G1, 1, 90); // older epoch, higher seq: written before the bound
    insertRecord(G1, 2, 50);
    insertRecord(G1, 2, 61); // after the bound
    await store.applyThreadsSnapshot(IDENTITY, snapshot(2, 2, {
      threads: [summary(G1, { clearedThrough: { epoch: 2, seq: 60 } })],
    }), { cursor: cursor(2, 1) });
    expect(ids('SELECT id FROM persistent_agent_thread_messages')).toEqual(['r-2-61']);
    expect(store.listThreadRangeRows(G1, 2).map((r) => [r.from_seq, r.to_seq, r.kind, r.reason])).toEqual([[1, 60, 'gap', 'deleted']]);
    // A bound never lowers: a later summary with an older bound keeps the higher one.
    await store.applyThreadsSnapshot(IDENTITY, snapshot(2, 3, {
      threads: [summary(G1, { clearedThrough: { epoch: 1, seq: 5 } })],
    }), { cursor: cursor(2, 2) });
    expect(thread(G1)).toMatchObject({ cleared_through_epoch: 2, cleared_through_seq: 60 });
  });

  it('a missing thread: deleted when the epoch is unchanged; kept and marked "not in your account" after an epoch change unless deleted', async () => {
    await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 1, { threads: [summary(G1), summary(G2), summary(G3)] }), { cursor: null });
    insertRecord(G1, 1, 1);
    insertPending('p2', G2, 1);
    insertRecord(G3, 1, 1, 'g3-1');
    // Same epoch: G1 missing → deleted locally (the row stays with deleted_at; pending posts stay).
    let r = await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 2, { threads: [summary(G2), summary(G3)] }), { cursor: cursor(1, 1) });
    expect(r).toMatchObject({ applied: true, epochChanged: false, deletedThreadIds: [G1] });
    expect(thread(G1).deleted_at).toBe(NOW);
    expect(ids('SELECT id FROM persistent_agent_thread_messages WHERE thread_id = ?', G1)).toEqual([]);
    // Epoch 2: G2 is in the deleted ids → deleted; G3 just missing → kept, marked, records marked too.
    r = await store.applyThreadsSnapshot(IDENTITY, snapshot(2, 1, { threads: [], deletedThreadIds: [G2] }), { cursor: cursor(1, 2) });
    expect(r).toEqual({ applied: true, epochChanged: true, deletedThreadIds: [G2], notInAccountThreadIds: [G3], outcomeUnknownPostIds: [], becameVerified: [] });
    expect(thread(G2).deleted_at).toBe(NOW);
    expect(ids('SELECT id FROM persistent_agent_thread_messages WHERE thread_id = ?', G2)).toEqual(['p2']);
    expect(thread(G3)).toMatchObject({ deleted_at: null, not_in_account: 1 });
    expect(raw.prepare('SELECT not_in_account FROM persistent_agent_thread_messages WHERE thread_id = ?').get(G3)).toEqual({ not_in_account: 1 });
    expect(store.listThreadRows(IDENTITY).map((t) => t.id)).toEqual([G3]);
    // G2 is deleted but still holds this machine's unsent post: the rail keeps it (read-only) until it is dismissed.
    expect(store.listVisibleThreadRows().map((t) => t.id).sort()).toEqual([G2, G3].sort());
    await store.dismissDeletedThread(G2);
    expect(store.listVisibleThreadRows().map((t) => t.id)).toEqual([G3]);
    // Another account's thread is left in place in what the rail lists, though no longer the account's own.
    raw.prepare(`UPDATE persistent_agent_threads SET account_id = 'acct_other' WHERE id = ?`).run(G3);
    expect(store.listThreadRows(IDENTITY)).toEqual([]);
    expect(store.listVisibleThreadRows().map((t) => t.id)).toEqual([G3]);
  });

  it('a restore brings back a thread this machine deleted: it stays deleted while the ledger owes the account the delete', async () => {
    await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 1, { threads: [summary(G1), summary(G2)] }), { cursor: null });
    // Both deleted here; only G1's delete is in this machine's ledger (accepted and finished under epoch 1).
    await store.recordThreadDeleteIssued(IDENTITY, { opId: 'del-g1', kind: 'delete_thread', threadId: G1 });
    await store.recordThreadDeleteAccepted(IDENTITY, { opId: 'del-g1', bound: { kind: 'delete_thread', threadId: G1, through: { epoch: 1, seq: 0 } }, state: 'done', repeat: false }, 1);
    await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 2, { threads: [], deletedThreadIds: [G1, G2] }), { cursor: cursor(1, 1) });
    expect([thread(G1).deleted_at, thread(G2).deleted_at]).toEqual([NOW, NOW]);
    // Epoch 2 brings both back. G1 stays deleted (the delete runner re-sends it); G2 is the account's again.
    await store.applyThreadsSnapshot(IDENTITY, snapshot(2, 1, { threads: [summary(G1), summary(G2)] }), { cursor: cursor(1, 2) });
    expect(thread(G1)).toMatchObject({ deleted_at: NOW, not_in_account: 0 });
    expect(thread(G2).deleted_at).toBeNull();
    // Once the replay is accepted under epoch 2 and finished, a summary of a thread that survived it applies again.
    await store.recordThreadDeleteAccepted(IDENTITY, { opId: 'del-g1', bound: { kind: 'delete_thread', threadId: G1, through: { epoch: 1, seq: 0 } }, state: 'done', repeat: true }, 2);
    await store.applyThreadsFeedPage(IDENTITY, {
      cursor: cursor(2, 2), more: false, rows: [{ type: 'thread', changeSeq: 2, thread: summary(G1, { title: 'Kept' }) }],
    }, { cursor: cursor(2, 1) });
    expect(thread(G1)).toMatchObject({ deleted_at: null, title: 'Kept' });
  });

  it('a missing home thread is never deleted: left alone while its agent is unregistered, marked after a restore once registered', async () => {
    insertAgent(AGENT_A, { directoryState: 'local' });
    insertAgent(AGENT_B, { directoryState: 'registered' });
    await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 1, { threads: [summary(AGENT_A), summary(AGENT_B)] }), { cursor: null });
    await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 2, { threads: [] }), { cursor: cursor(1, 1) });
    expect(thread(AGENT_A)).toMatchObject({ deleted_at: null, not_in_account: 0 });
    expect(thread(AGENT_B)).toMatchObject({ deleted_at: null, not_in_account: 0 });
    await store.applyThreadsSnapshot(IDENTITY, snapshot(2, 1, { threads: [] }), { cursor: cursor(1, 2) });
    expect(thread(AGENT_A)).toMatchObject({ deleted_at: null, not_in_account: 0 });
    expect(thread(AGENT_B)).toMatchObject({ deleted_at: null, not_in_account: 1 });
  });

  it('records a restore left behind are marked from the epoch boundaries; sync positions restart at the new epoch', async () => {
    await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 1, { threads: [summary(G1, { head: { epoch: 1, seq: 8 } })] }), { cursor: null });
    for (const s of [4, 5, 6, 8]) insertRecord(G1, 1, s);
    raw.prepare('UPDATE persistent_agent_threads SET synced_seq = 8, synced_deliveries_head = 40 WHERE id = ?').run(G1);
    await store.applyThreadsSnapshot(IDENTITY, snapshot(2, 3, {
      threads: [summary(G1, { head: { epoch: 2, seq: 6 }, epochStarts: [{ epoch: 2, firstSeq: 6 }] })],
    }), { cursor: cursor(1, 1) });
    expect(ids('SELECT id FROM persistent_agent_thread_messages WHERE not_in_account = 1 ORDER BY seq')).toEqual(['r-1-6', 'r-1-8']);
    expect(thread(G1)).toMatchObject({ synced_seq: 5, synced_deliveries_head: 0, not_in_account: 0 });
  });

  it('a new epoch stops attempted posts in the same transaction (outcome unknown, frozen in place) and drops older held ranges', async () => {
    await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 1, { threads: [summary(G1, { head: { epoch: 1, seq: 3 } })] }), { cursor: null });
    insertRecord(G1, 1, 3);
    insertPending('attempted', G1, 1);
    insertPending('untried', G1, 2);
    raw.prepare("UPDATE persistent_agent_thread_messages SET attempted_epoch = 1, post_attempts = 1 WHERE id = 'attempted'").run();
    raw.prepare(
      `INSERT INTO persistent_agent_thread_ranges (thread_id, epoch, from_seq, to_seq, kind, reason, created_at, updated_at)
       VALUES (?, 1, 1, 3, 'held', NULL, ?, ?)`,
    ).run(G1, NOW, NOW);
    // The same epoch again changes nothing.
    const same = await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 2, { threads: [summary(G1, { head: { epoch: 1, seq: 3 } })] }), { cursor: cursor(1, 1) });
    expect(same).toMatchObject({ applied: true, epochChanged: false, outcomeUnknownPostIds: [] });
    expect(raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_thread_ranges').get()).toEqual({ n: 1 });
    const events = captureEvents([G1]);
    const res = await store.applyThreadsSnapshot(IDENTITY, snapshot(2, 1, {
      threads: [summary(G1, { head: { epoch: 1, seq: 3 }, epochStarts: [{ epoch: 2, firstSeq: 4 }] })],
    }), { cursor: cursor(1, 2) });
    events.stop();
    expect(res).toMatchObject({ applied: true, epochChanged: true, outcomeUnknownPostIds: ['attempted'] });
    expect(raw.prepare('SELECT id, post_state, frozen_after_epoch, frozen_after_seq FROM persistent_agent_thread_messages WHERE band = 2 ORDER BY order_key').all())
      .toEqual([
        { id: 'attempted', post_state: 'outcome_unknown', frozen_after_epoch: 1, frozen_after_seq: 3 },
        { id: 'untried', post_state: 'pending', frozen_after_epoch: null, frozen_after_seq: null },
      ]);
    expect(raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_thread_ranges').get()).toEqual({ n: 0 });
    expect(events.t.some((e) => e.messageIds.includes('attempted'))).toBe(true);
    // Nothing of what this machine holds is deleted by the restore: the record stays (seq 3 is below the boundary).
    expect(ids('SELECT id FROM persistent_agent_thread_messages WHERE band = 1')).toEqual(['r-1-3']);
  });

  it('directory entries update agents this machine has, for this account only', async () => {
    insertAgent(AGENT_A);
    insertConnection('c1', AGENT_A, 'rc-1');
    insertAgent(AGENT_B, { account: OTHER_IDENTITY.accountId });
    raw.prepare(`UPDATE persistent_agents SET account_id = ?, origin = ? WHERE id = ?`).run(OTHER_IDENTITY.accountId, OTHER_IDENTITY.origin, AGENT_B);
    const unknown = '99999999-8888-4777-8666-555555555555';
    await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 1, {
      agents: [
        directoryAgent(AGENT_A, {
          generation: 7, handleConflict: { requested: 'duet' },
          connection: {
            connectionId: 'rc-1', state: 'verified', transport: 'relay-mcp', endpoints: { mcpUrl: null, httpBase: null }, pairedClient: null, pairCalledAt: null,
            pairedAt: null, lastVendorCallAt: null, lastPickupAt: null, verifiedAt: null, generation: 7,
            bindState: 'bound', deliveryStalled: false,
          },
        }),
        directoryAgent(AGENT_B),
        directoryAgent(unknown),
      ],
    }), { cursor: null });
    expect(raw.prepare('SELECT account_id, origin, relay_generation, directory_state, registered_at FROM persistent_agents WHERE id = ?').get(AGENT_A))
      .toEqual({ account_id: 'acct-1', origin: IDENTITY.origin, relay_generation: 7, directory_state: 'handle_conflict', registered_at: NOW });
    expect(raw.prepare('SELECT bind_state FROM persistent_agent_connections WHERE id = ?').get('c1')).toEqual({ bind_state: 'bound' });
    expect(raw.prepare('SELECT account_id, relay_generation FROM persistent_agents WHERE id = ?').get(AGENT_B))
      .toEqual({ account_id: 'acct-2', relay_generation: null });
    // An agent this machine does not have is adopted (adoption.test.ts has the rules).
    expect(raw.prepare('SELECT directory_state FROM persistent_agents WHERE id = ?').get(unknown)).toEqual({ directory_state: 'adopted' });
  });

  it("another account's thread row is never overwritten", async () => {
    await store.applyThreadsSnapshot(OTHER_IDENTITY, snapshot(1, 1, { threads: [summary(G1, { title: 'Theirs' })] }), { cursor: null });
    await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 1, { threads: [summary(G1, { title: 'Mine' })] }), { cursor: null });
    expect(thread(G1)).toMatchObject({ account_id: 'acct-2', title: 'Theirs' });
  });

  it('a malformed snapshot is refused whole', async () => {
    expect(await store.applyThreadsSnapshot(IDENTITY, { ...snapshot(2, 1), cursor: cursor(1, 1) }, { cursor: null }))
      .toEqual({ applied: false, reason: 'invalid' });
    expect(store.getThreadsFeedState(IDENTITY)).toBeNull();
  });
});

describe('applyThreadsFeedPage', () => {
  async function seed(): Promise<void> {
    await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 10, {
      threads: [summary(G1, { readThrough: { epoch: 1, seq: 5 } }), summary(G2)],
    }), { cursor: null });
  }

  it('applies agent, thread, read marker, deletion and account rows, and advances the cursor; a stale cursor is fenced', async () => {
    await seed();
    insertAgent(AGENT_A);
    insertRecord(G2, 1, 1);
    const page: ThreadsFeedPage = {
      cursor: cursor(1, 15), more: true,
      rows: [
        { type: 'agent', changeSeq: 11, agent: directoryAgent(AGENT_A, { generation: 2 }) },
        { type: 'thread', changeSeq: 12, thread: summary(G1, { title: 'Renamed', readThrough: { epoch: 1, seq: 2 } }) },
        { type: 'readMarker', changeSeq: 13, threadId: G1, readThrough: { epoch: 1, seq: 7 }, unread: 1 },
        { type: 'deleted', changeSeq: 14, threadId: G2, opId: 'op-x' },
        { type: 'account', changeSeq: 15, account: account({ history: 'on', keptBytes: 99 }) },
      ],
    };
    const ev = captureEvents([G1, G2]);
    const r = await store.applyThreadsFeedPage(IDENTITY, page, { cursor: cursor(1, 10) });
    ev.stop();
    expect(r).toEqual({ applied: true, cursor: cursor(1, 15), more: true, deletedThreadIds: [G2], becameVerified: [] });
    // The feed only raises a read marker (the thread row's older one did not lower it); the marker row raised it.
    expect(thread(G1)).toMatchObject({ title: 'Renamed', read_through_seq: 7, unread_count: 1 });
    expect(thread(G2).deleted_at).toBe(NOW);
    expect(store.getThreadsFeedState(IDENTITY)).toMatchObject({ cursor: cursor(1, 15), history: 'on', kept_bytes: 99, last_feed_at: NOW });
    expect(raw.prepare('SELECT relay_generation FROM persistent_agents WHERE id = ?').get(AGENT_A)).toEqual({ relay_generation: 2 });
    // One event per touched thread plus the agents-level ones, never one per row.
    expect(ev.t.map((e) => e.threadId).sort()).toEqual([G1, G2].sort());
    expect(ev.a.map((e) => e.kind).sort()).toEqual(['agents', 'history', 'threads']);
    // The same page again from the old cursor: fenced, nothing written.
    expect(await store.applyThreadsFeedPage(IDENTITY, page, { cursor: cursor(1, 10) })).toEqual({ applied: false, reason: 'fenced' });
  });

  it('a page from another epoch, or before any snapshot, is refused', async () => {
    expect(await store.applyThreadsFeedPage(IDENTITY, { cursor: cursor(1, 2), more: false, rows: [] }, { cursor: cursor(1, 1) }))
      .toEqual({ applied: false, reason: 'fenced' });
    await seed();
    expect(await store.applyThreadsFeedPage(IDENTITY, { cursor: cursor(2, 11), more: false, rows: [] }, { cursor: cursor(1, 10) }))
      .toEqual({ applied: false, reason: 'invalid' });
    expect(await store.applyThreadsFeedPage(IDENTITY, { cursor: cursor(2, 11), more: false, rows: [] }, { cursor: cursor(2, 10) }))
      .toEqual({ applied: false, reason: 'fenced' });
  });

  it('a page of 100 thread rows is one transaction with one event per thread', async () => {
    await seed();
    const rows: ThreadsFeedPage['rows'] = [];
    for (let i = 0; i < 100; i++) rows.push({ type: 'thread', changeSeq: 11 + i, thread: summary(i % 2 === 0 ? G1 : G2, { unread: i }) });
    const ev = captureEvents([G1, G2]);
    await store.applyThreadsFeedPage(IDENTITY, { cursor: cursor(1, 110), more: false, rows }, { cursor: cursor(1, 10) });
    ev.stop();
    expect(ev.t).toHaveLength(2);
    expect(ev.a).toHaveLength(1);
    expect(thread(G2).unread_count).toBe(99);
  });

  it('dropThreadsFeedCursor forgets the cursor; the next snapshot applies from null and keeps the epoch', async () => {
    await seed();
    await store.dropThreadsFeedCursor(IDENTITY, 'resync');
    expect(store.getThreadsFeedState(IDENTITY)).toMatchObject({ cursor: null, epoch: 1, last_error: 'resync' });
    const r = await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 50, { threads: [summary(G1)] }), { cursor: null });
    expect(r).toMatchObject({ applied: true, epochChanged: false, deletedThreadIds: [G2] });
  });

  it('records stay where they are when only the summary changes (records come through thread sync)', async () => {
    await seed();
    insertRecord(G1, 1, 1);
    await store.applyThreadsFeedPage(IDENTITY, {
      cursor: cursor(1, 11), more: false, rows: [{ type: 'thread', changeSeq: 11, thread: summary(G1, { head: { epoch: 1, seq: 3 } }) }],
    }, { cursor: cursor(1, 10) });
    expect(ids('SELECT id FROM persistent_agent_thread_messages')).toEqual(['r-1-1']);
    expect(recordView(G1, 1).recordId).toBe(recId(1));
  });
});

describe('answers to a call (account state, a thread change) are conditional on the feed cursor held when it was sent', () => {
  async function seed(): Promise<void> {
    await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 10, { threads: [summary(G1, { title: 'Plan' })] }), { cursor: null });
  }
  const accountRow = (changeSeq: number, over: Parameters<typeof account>[0]): ThreadsFeedPage => ({
    cursor: cursor(1, changeSeq), more: false, rows: [{ type: 'account', changeSeq, account: account(over) }],
  });

  it('a switch answer lands after the feed applied another machine\'s newer state: not written, the feed state stays', async () => {
    await seed();
    const sentAt = { cursor: store.getThreadsFeedState(IDENTITY)?.cursor ?? null };
    // Another machine switched the option off (after this machine's PUT on), and the feed applied it first.
    await store.applyThreadsFeedPage(IDENTITY, accountRow(11, { history: 'off' }), { cursor: cursor(1, 10) });
    expect(await store.applyThreadsAccountState(IDENTITY, account({ history: 'on' }), sentAt)).toBe(false);
    expect(store.getThreadsFeedState(IDENTITY)).toMatchObject({ history: 'off', cursor: cursor(1, 11) });
    // Sent from the cursor held now: applied.
    expect(await store.applyThreadsAccountState(IDENTITY, account({ history: 'on' }), { cursor: cursor(1, 11) })).toBe(true);
    expect(store.getThreadsFeedState(IDENTITY)?.history).toBe('on');
  });

  it('a state answer from before a history delete never lowers the history generation', async () => {
    await seed();
    const sentAt = { cursor: store.getThreadsFeedState(IDENTITY)?.cursor ?? null };
    await store.applyThreadsFeedPage(IDENTITY, accountRow(11, { historyGeneration: 2 }), { cursor: cursor(1, 10) });
    expect(await store.applyThreadsAccountState(IDENTITY, account({ historyGeneration: 1, keptBytes: 5 }), sentAt)).toBe(false);
    expect(store.getThreadsFeedState(IDENTITY)).toMatchObject({ history_generation: 2, kept_bytes: 0 });
    // Even from the current cursor, the generation is a maximum: the other fields apply, the generation stays.
    expect(await store.applyThreadsAccountState(IDENTITY, account({ historyGeneration: 1, keptBytes: 5 }), { cursor: cursor(1, 11) }))
      .toBe(true);
    expect(store.getThreadsFeedState(IDENTITY)).toMatchObject({ history_generation: 2, kept_bytes: 5 });
  });

  it('a PATCH answer lands after the feed applied another machine\'s newer change to the thread: not written', async () => {
    await seed();
    const sentAt = { cursor: cursor(1, 10) };
    await store.applyThreadsFeedPage(IDENTITY, {
      cursor: cursor(1, 11), more: false,
      rows: [{ type: 'thread', changeSeq: 11, thread: summary(G1, { title: 'Newer', archived: true }) }],
    }, sentAt);
    expect(await store.applyThreadPatched(IDENTITY, 1, summary(G1, { title: 'Older', archived: false }), sentAt)).toBe(false);
    expect(thread(G1)).toMatchObject({ title: 'Newer', archived: 1 });
    expect(await store.applyThreadPatched(IDENTITY, 1, summary(G1, { title: 'Mine', archived: false }), { cursor: cursor(1, 11) }))
      .toBe(true);
    expect(thread(G1)).toMatchObject({ title: 'Mine', archived: 0 });
  });

  const members = (id: string): Array<[string, number]> => store.listThreadMemberRows([id]).map((m) => [m.agent_id, m.joined_seq]);
  const roundCols = (id: string): Record<string, unknown> =>
    raw.prepare('SELECT round, auto_used, turn_limit, paused, held_count FROM persistent_agent_threads WHERE id = ?').get(id) as Record<string, unknown>;
  const joined = summary(G1, {
    head: { epoch: 1, seq: 4 },
    members: [{ agentId: AGENT_A, joinedSeq: 0 }, { agentId: AGENT_B, joinedSeq: 4 }],
    round: { round: 2, autoUsed: 3, limit: 9, paused: true, heldCount: 2 },
  });

  describe('a membership answer (applyThreadMembershipAnswer)', () => {
    it('applies the members, round, pause and held count when the cursor and epoch are the ones held when it was sent', async () => {
      await seed();
      expect(await store.applyThreadMembershipAnswer(IDENTITY, 1, joined, { cursor: cursor(1, 10) })).toBe(true);
      expect(members(G1)).toEqual([[AGENT_A, 0], [AGENT_B, 4]]);
      expect(roundCols(G1)).toEqual({ round: 2, auto_used: 3, turn_limit: 9, paused: 1, held_count: 2 });
      expect(thread(G1)).toMatchObject({ head_seq: 4 });
    });

    it('the feed moved while the call was out: not written, the newer state the feed brought stays', async () => {
      await seed();
      const sentAt = { cursor: cursor(1, 10) };
      // Another machine removed B again, and the feed applied it before this machine's add answer came back.
      await store.applyThreadsFeedPage(IDENTITY, {
        cursor: cursor(1, 11), more: false,
        rows: [{ type: 'thread', changeSeq: 11, thread: summary(G1, { head: { epoch: 1, seq: 5 }, round: { round: 3, autoUsed: 0, limit: 6, paused: false, heldCount: 0 } }) }],
      }, sentAt);
      expect(await store.applyThreadMembershipAnswer(IDENTITY, 1, joined, sentAt)).toBe(false);
      expect(members(G1)).toEqual([[AGENT_A, 0]]);
      expect(roundCols(G1)).toEqual({ round: 3, auto_used: 0, turn_limit: 6, paused: 0, held_count: 0 });
    });

    it('another epoch, another account\'s thread, or a deleted thread: not written', async () => {
      await seed();
      await store.applyThreadsSnapshot(OTHER_IDENTITY, snapshot(1, 1, { threads: [summary(G2)] }), { cursor: null });
      const before = JSON.stringify([members(G1), roundCols(G1), members(G2), roundCols(G2)]);
      expect(await store.applyThreadMembershipAnswer(IDENTITY, 2, joined, { cursor: cursor(1, 10) })).toBe(false);
      expect(await store.applyThreadMembershipAnswer(IDENTITY, 1, { ...joined, threadId: G2 }, { cursor: cursor(1, 10) })).toBe(false);
      expect(JSON.stringify([members(G1), roundCols(G1), members(G2), roundCols(G2)])).toBe(before);
      raw.prepare('UPDATE persistent_agent_threads SET deleted_at = ? WHERE id = ?').run(NOW, G1);
      expect(await store.applyThreadMembershipAnswer(IDENTITY, 1, joined, { cursor: cursor(1, 10) })).toBe(false);
      expect(members(G1)).toEqual([[AGENT_A, 0]]);
    });
  });

  describe('a Continue answer (applyThreadRoundAnswer)', () => {
    const opened = { round: 3, autoUsed: 0, limit: 8, paused: false, heldCount: 0 };
    async function seedPaused(): Promise<void> {
      await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 10, {
        threads: [summary(G1, { round: { round: 2, autoUsed: 6, limit: 6, paused: true, heldCount: 3 } })],
      }), { cursor: null });
    }

    it('applies the round, turns used, limit, pause and held count when the cursor and epoch are the ones held', async () => {
      await seedPaused();
      expect(await store.applyThreadRoundAnswer(IDENTITY, 1, G1, opened, { cursor: cursor(1, 10) })).toBe(true);
      expect(roundCols(G1)).toEqual({ round: 3, auto_used: 0, turn_limit: 8, paused: 0, held_count: 0 });
    });

    it('the feed moved while the call was out: not written', async () => {
      await seedPaused();
      const sentAt = { cursor: cursor(1, 10) };
      await store.applyThreadsFeedPage(IDENTITY, {
        cursor: cursor(1, 11), more: false,
        rows: [{ type: 'thread', changeSeq: 11, thread: summary(G1, { round: { round: 4, autoUsed: 6, limit: 6, paused: true, heldCount: 1 } }) }],
      }, sentAt);
      expect(await store.applyThreadRoundAnswer(IDENTITY, 1, G1, opened, sentAt)).toBe(false);
      expect(roundCols(G1)).toEqual({ round: 4, auto_used: 6, turn_limit: 6, paused: 1, held_count: 1 });
    });

    it('another epoch, another account\'s thread, a deleted thread, or a round below the stored one: not written', async () => {
      await seedPaused();
      await store.applyThreadsSnapshot(OTHER_IDENTITY, snapshot(1, 1, {
        threads: [summary(G2, { round: { round: 2, autoUsed: 6, limit: 6, paused: true, heldCount: 3 } })],
      }), { cursor: null });
      const paused = { round: 2, auto_used: 6, turn_limit: 6, paused: 1, held_count: 3 };
      expect(await store.applyThreadRoundAnswer(IDENTITY, 2, G1, opened, { cursor: cursor(1, 10) })).toBe(false);
      expect(await store.applyThreadRoundAnswer(IDENTITY, 1, G2, opened, { cursor: cursor(1, 10) })).toBe(false);
      expect(await store.applyThreadRoundAnswer(IDENTITY, 1, G1, { ...opened, round: 1 }, { cursor: cursor(1, 10) })).toBe(false);
      expect([roundCols(G1), roundCols(G2)]).toEqual([paused, paused]);
      raw.prepare('UPDATE persistent_agent_threads SET deleted_at = ? WHERE id = ?').run(NOW, G1);
      expect(await store.applyThreadRoundAnswer(IDENTITY, 1, G1, opened, { cursor: cursor(1, 10) })).toBe(false);
      expect(roundCols(G1)).toEqual(paused);
    });
  });
});
