/**
 * The delete ledger (store/deleteLedgerWrites.ts): deletes this machine issued, their accepted bounds, done
 * from the feed, and the replay list after an epoch change.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import type { PersistentAgentStore } from '../persistentAgentStore';
import { DELETE_LEDGER_REPLAY_WINDOW_MS, deleteReplayRequest } from '../persistentAgentStore';
import { InvalidAgentInputError } from '../errors';
import type { ThreadsDeleteAccepted } from '../../../../../shared/types/relayProtocol';
import { ISO_RE, allTimestampValues } from '../../../services/persistentAgents/__tests__/fakeConnector';
import { AGENT_A, IDENTITY, NOW_MS, OTHER_IDENTITY, cursor, groupId, makeThreadsStore, snapshot, summary } from './threadWireFixtures';

let raw: Database.Database;
let store: PersistentAgentStore;
let clock: { advance(ms: number): void };
const G1 = groupId(1);
const DAY = 24 * 60 * 60 * 1000;

beforeEach(async () => {
  ({ raw, store, clock } = makeThreadsStore());
  await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 1, { threads: [summary(G1), summary(AGENT_A)] }), { cursor: null });
});

afterEach(() => {
  for (const v of allTimestampValues(raw)) expect(v.value, `${v.table}.${v.column}`).toMatch(ISO_RE);
  raw.close();
});

const clearBound = (seq: number, epoch = 1): ThreadsDeleteAccepted['bound'] => ({ kind: 'clear_thread', threadId: AGENT_A, through: { epoch, seq } });

function ledger(opId: string): Record<string, unknown> {
  return raw.prepare('SELECT * FROM persistent_agent_delete_ledger WHERE op_id = ?').get(opId) as Record<string, unknown>;
}

describe('delete ledger', () => {
  it('issued → pending with the bound from the 202 → done when the feed reports the operation finished', async () => {
    const row = await store.recordThreadDeleteIssued(IDENTITY, { opId: 'del-1', kind: 'clear_thread', threadId: AGENT_A });
    expect(row).toMatchObject({ state: 'unsent', kind: 'clear_thread', thread_id: AGENT_A, through_seq: null, attempts: 0 });
    expect(await store.recordThreadDeleteAccepted(IDENTITY, { opId: 'del-1', bound: clearBound(4), state: 'pending', repeat: false }))
      .toBe('applied');
    expect(ledger('del-1')).toMatchObject({ state: 'pending', through_epoch: 1, through_seq: 4, attempts: 1 });
    expect(ledger('del-1').accepted_at).toMatch(ISO_RE);
    await store.applyThreadsFeedPage(IDENTITY, {
      cursor: cursor(1, 3), more: false,
      rows: [
        { type: 'operation', changeSeq: 2, opId: 'del-1', bound: clearBound(4), state: 'pending' },
        { type: 'operation', changeSeq: 3, opId: 'del-1', bound: clearBound(4), state: 'done' },
      ],
    }, { cursor: cursor(1, 1) });
    expect(ledger('del-1')).toMatchObject({ state: 'done', through_seq: 4 });
    // done never moves back, not even on a late 202 that says pending.
    await store.recordThreadDeleteAccepted(IDENTITY, { opId: 'del-1', bound: clearBound(4), state: 'pending', repeat: true });
    expect(ledger('del-1').state).toBe('done');
  });

  it('the first bound sticks: a repeat answered with another bound keeps the original', async () => {
    await store.recordThreadDeleteIssued(IDENTITY, { opId: 'del-2', kind: 'clear_thread', threadId: AGENT_A });
    await store.recordThreadDeleteAccepted(IDENTITY, { opId: 'del-2', bound: clearBound(4), state: 'pending', repeat: false });
    expect(await store.recordThreadDeleteAccepted(IDENTITY, { opId: 'del-2', bound: clearBound(9, 2), state: 'pending', repeat: true }))
      .toBe('kept_original');
    expect(ledger('del-2')).toMatchObject({ through_epoch: 1, through_seq: 4 });
  });

  it('a feed operation row fills the bound of a delete whose 202 never arrived; rows for unknown opIds or another account are ignored', async () => {
    await store.recordThreadDeleteIssued(IDENTITY, { opId: 'del-3', kind: 'delete_thread', threadId: G1 });
    await store.recordThreadDeleteIssued(OTHER_IDENTITY, { opId: 'del-other', kind: 'delete_history', threadId: null });
    await store.applyThreadsFeedPage(IDENTITY, {
      cursor: cursor(1, 4), more: false,
      rows: [
        { type: 'operation', changeSeq: 2, opId: 'del-3', bound: { kind: 'delete_thread', threadId: G1, through: { epoch: 1, seq: 7 } }, state: 'pending' },
        { type: 'operation', changeSeq: 3, opId: 'not-mine', bound: { kind: 'delete_history', historyGeneration: 2 }, state: 'done' },
        { type: 'operation', changeSeq: 4, opId: 'del-other', bound: { kind: 'delete_history', historyGeneration: 2 }, state: 'done' },
      ],
    }, { cursor: cursor(1, 1) });
    expect(ledger('del-3')).toMatchObject({ state: 'pending', through_epoch: 1, through_seq: 7, attempts: 0 });
    expect(ledger('del-other')).toMatchObject({ state: 'unsent', history_generation: null });
    expect(raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_delete_ledger').get()).toEqual({ n: 2 });
  });

  it('an answer that does not fit the row, or an unknown opId, records nothing', async () => {
    await store.recordThreadDeleteIssued(IDENTITY, { opId: 'del-4', kind: 'clear_thread', threadId: AGENT_A });
    expect(await store.recordThreadDeleteAccepted(IDENTITY, { opId: 'del-4', bound: { kind: 'delete_history', historyGeneration: 3 }, state: 'done', repeat: false }))
      .toBe('mismatch');
    expect(await store.recordThreadDeleteAccepted(IDENTITY, { opId: 'del-4', bound: { kind: 'clear_thread', threadId: G1, through: { epoch: 1, seq: 1 } }, state: 'done', repeat: false }))
      .toBe('mismatch');
    expect(await store.recordThreadDeleteAccepted(IDENTITY, { opId: 'nope', bound: clearBound(1), state: 'done', repeat: false })).toBe('unknown');
    expect(ledger('del-4')).toMatchObject({ state: 'unsent', through_seq: null });
  });

  it('validates the opId and the target, and an opId is never reused for another target', async () => {
    const bad = [
      { opId: 'rec_x', kind: 'clear_thread', threadId: AGENT_A },
      { opId: 'ok-1', kind: 'clear_thread', threadId: G1 },
      { opId: 'ok-2', kind: 'delete_thread', threadId: AGENT_A },
      { opId: 'ok-3', kind: 'delete_history', threadId: G1 },
    ] as const;
    for (const input of bad) await expect(store.recordThreadDeleteIssued(IDENTITY, input)).rejects.toBeInstanceOf(InvalidAgentInputError);
    const first = await store.recordThreadDeleteIssued(IDENTITY, { opId: 'del-5', kind: 'delete_thread', threadId: G1 });
    expect(await store.recordThreadDeleteIssued(IDENTITY, { opId: 'del-5', kind: 'delete_thread', threadId: G1 })).toEqual(first);
    await expect(store.recordThreadDeleteIssued(IDENTITY, { opId: 'del-5', kind: 'delete_history', threadId: null }))
      .rejects.toBeInstanceOf(InvalidAgentInputError);
  });

  it('failures count attempts and keep the reason until the next acceptance', async () => {
    await store.recordThreadDeleteIssued(IDENTITY, { opId: 'del-6', kind: 'delete_history', threadId: null });
    expect(await store.recordThreadDeleteFailed(IDENTITY, 'del-6', 'unavailable')).toBe(true);
    expect(ledger('del-6')).toMatchObject({ attempts: 1, last_error: 'unavailable', state: 'unsent' });
    await store.recordThreadDeleteAccepted(IDENTITY, { opId: 'del-6', bound: { kind: 'delete_history', historyGeneration: 5 }, state: 'pending', repeat: false });
    expect(ledger('del-6')).toMatchObject({ attempts: 2, last_error: null, history_generation: 5 });
  });

  it('records the epoch each acceptance was seen under (never lowered); a moot delete is done with its reason', async () => {
    await store.recordThreadDeleteIssued(IDENTITY, { opId: 'e-1', kind: 'clear_thread', threadId: AGENT_A });
    expect(ledger('e-1').sent_epoch).toBeNull();
    await store.recordThreadDeleteAccepted(IDENTITY, { opId: 'e-1', bound: clearBound(4), state: 'pending', repeat: false }, 1);
    expect(ledger('e-1')).toMatchObject({ sent_epoch: 1, state: 'pending' });
    // A replay after a restore, answered under epoch 3 with the original bound.
    await store.recordThreadDeleteAccepted(IDENTITY, { opId: 'e-1', bound: clearBound(4), state: 'pending', repeat: true }, 3);
    expect(ledger('e-1')).toMatchObject({ sent_epoch: 3, through_epoch: 1, through_seq: 4 });
    // An older answer arriving late, or one with no known epoch, never lowers it.
    await store.recordThreadDeleteAccepted(IDENTITY, { opId: 'e-1', bound: clearBound(4), state: 'pending', repeat: true }, 2);
    await store.recordThreadDeleteAccepted(IDENTITY, { opId: 'e-1', bound: clearBound(4), state: 'pending', repeat: true });
    expect(ledger('e-1').sent_epoch).toBe(3);
    // The feed reporting the operation records the page's epoch.
    await store.recordThreadDeleteIssued(IDENTITY, { opId: 'e-2', kind: 'delete_thread', threadId: G1 });
    await store.applyThreadsFeedPage(IDENTITY, {
      cursor: cursor(1, 2), more: false,
      rows: [{ type: 'operation', changeSeq: 2, opId: 'e-2', bound: { kind: 'delete_thread', threadId: G1, through: { epoch: 1, seq: 2 } }, state: 'done' }],
    }, { cursor: cursor(1, 1) });
    expect(ledger('e-2')).toMatchObject({ sent_epoch: 1, state: 'done' });
    await store.recordThreadDeleteIssued(IDENTITY, { opId: 'e-3', kind: 'delete_thread', threadId: G1 });
    expect(await store.recordThreadDeleteMoot(IDENTITY, 'e-3', 'Already deleted', 1)).toBe(true);
    expect(ledger('e-3')).toMatchObject({ state: 'done', last_error: 'Already deleted', sent_epoch: 1, attempts: 1, through_seq: null });
    expect(await store.recordThreadDeleteMoot(OTHER_IDENTITY, 'e-3', 'x', 1)).toBe(false);
    // Refused as malformed: refused, never done; a feed operation row for it (the relay holds it) moves it on.
    await store.recordThreadDeleteIssued(IDENTITY, { opId: 'e-4', kind: 'delete_thread', threadId: G1 });
    expect(await store.recordThreadDeleteRefused(IDENTITY, 'e-4', 'Refused', 1)).toBe(true);
    expect(ledger('e-4')).toMatchObject({ state: 'refused', last_error: 'Refused', sent_epoch: 1, attempts: 1 });
    expect(store.listThreadDeletesForReplay(IDENTITY, new Date(NOW_MS)).map((e) => e.opId)).not.toContain('e-4');
    await store.applyThreadsFeedPage(IDENTITY, {
      cursor: cursor(1, 3), more: false,
      rows: [{ type: 'operation', changeSeq: 3, opId: 'e-4', bound: { kind: 'delete_thread', threadId: G1, through: { epoch: 1, seq: 2 } }, state: 'pending' }],
    }, { cursor: cursor(1, 2) });
    expect(ledger('e-4').state).toBe('pending');
  });

  it('an accepted bound is applied here: a clear removes the sequenced records at or below it, a thread delete marks deleting', async () => {
    await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 2, { threads: [summary(G1), summary(AGENT_A, { head: { epoch: 1, seq: 3 } })] }), { cursor: cursor(1, 1) });
    const ins = raw.prepare(
      `INSERT INTO persistent_agent_thread_messages (id, thread_id, account_id, origin, band, order_key, record_id, epoch, seq,
         record_kind, sender_kind, body, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, 1, ?, 'message', 'agent', 'x', '2026-12-02T12:00:00.000Z', '2026-12-02T12:00:00.000Z')`,
    );
    for (const seq of [1, 2, 3]) ins.run(`m${seq}`, AGENT_A, IDENTITY.accountId, IDENTITY.origin, seq, `rec_${'a'.repeat(25)}${seq + 1}`, seq);
    await store.recordThreadDeleteIssued(IDENTITY, { opId: 'loc-1', kind: 'clear_thread', threadId: AGENT_A });
    await store.recordThreadDeleteAccepted(IDENTITY, { opId: 'loc-1', bound: clearBound(2), state: 'pending', repeat: false }, 1);
    expect((raw.prepare('SELECT id FROM persistent_agent_thread_messages WHERE thread_id = ? ORDER BY seq').all(AGENT_A) as Array<{ id: string }>).map((r) => r.id))
      .toEqual(['m3']);
    expect(raw.prepare('SELECT cleared_through_epoch AS e, cleared_through_seq AS s, deleted_at FROM persistent_agent_threads WHERE id = ?').get(AGENT_A))
      .toEqual({ e: 1, s: 2, deleted_at: null });
    await store.recordThreadDeleteIssued(IDENTITY, { opId: 'loc-2', kind: 'delete_thread', threadId: G1 });
    await store.recordThreadDeleteAccepted(IDENTITY, { opId: 'loc-2', bound: { kind: 'delete_thread', threadId: G1, through: { epoch: 1, seq: 0 } }, state: 'pending', repeat: false });
    expect(raw.prepare('SELECT deleting, deleted_at FROM persistent_agent_threads WHERE id = ?').get(G1)).toEqual({ deleting: 1, deleted_at: null });
  });

  it('after an epoch change: unfinished and recently accepted deletes are listed with their original bounds; old done ones are pruned', async () => {
    await store.recordThreadDeleteIssued(IDENTITY, { opId: 'old', kind: 'clear_thread', threadId: AGENT_A });
    await store.recordThreadDeleteAccepted(IDENTITY, { opId: 'old', bound: clearBound(2), state: 'done', repeat: false });
    clock.advance(DELETE_LEDGER_REPLAY_WINDOW_MS + DAY);
    await store.recordThreadDeleteIssued(IDENTITY, { opId: 'recent', kind: 'clear_thread', threadId: AGENT_A });
    await store.recordThreadDeleteAccepted(IDENTITY, { opId: 'recent', bound: clearBound(6), state: 'done', repeat: false });
    await store.recordThreadDeleteIssued(IDENTITY, { opId: 'running', kind: 'delete_history', threadId: null });
    await store.recordThreadDeleteAccepted(IDENTITY, { opId: 'running', bound: { kind: 'delete_history', historyGeneration: 3 }, state: 'pending', repeat: false });
    await store.recordThreadDeleteIssued(IDENTITY, { opId: 'never-answered', kind: 'delete_thread', threadId: G1 });
    await store.recordThreadDeleteIssued(OTHER_IDENTITY, { opId: 'theirs', kind: 'delete_history', threadId: null });
    const now = new Date(NOW_MS + DELETE_LEDGER_REPLAY_WINDOW_MS + DAY);
    const replay = store.listThreadDeletesForReplay(IDENTITY, now);
    expect(replay.map((e) => [e.opId, e.state])).toEqual([['recent', 'done'], ['running', 'pending'], ['never-answered', 'unsent']]);
    expect(replay.map(deleteReplayRequest)).toEqual([
      { kind: 'clear_thread', threadId: AGENT_A, query: { opId: 'recent', throughEpoch: 1, throughSeq: 6 } },
      { kind: 'delete_history', query: { opId: 'running', historyGeneration: 3 } },
      { kind: 'delete_thread', threadId: G1, query: { opId: 'never-answered' } },
    ]);
    expect(await store.pruneThreadDeleteLedger(IDENTITY, now)).toBe(1);
    expect(store.listThreadDeleteLedgerRows(IDENTITY).map((r) => r.op_id)).toEqual(['recent', 'running', 'never-answered']);
    expect(store.listThreadDeleteLedgerRows(OTHER_IDENTITY).map((r) => r.op_id)).toEqual(['theirs']);
  });
});
