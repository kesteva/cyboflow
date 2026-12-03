/**
 * ThreadDeletes against the in-memory thread store double: a delete issued here is sent once (the bound the
 * relay first accepts is kept, with the epoch it was accepted under), deletes go through while the entitlement
 * gate is closed and while threads are switched off, failures back off, a target already gone settles the delete,
 * a delete refused as malformed is kept as refused (never as done, never re-sent on its own),
 * a running delete nobody heard of is asked again, a sign-in change stops a run, and after a server restore the
 * ledger is re-sent once with its original bounds.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeThreadsRelay } from '../../connectors/bridge/__tests__/fakeThreadsRelay';
import { THREADS_ERROR_CODES as CODE, THREADS_ROUTE_NAMES as ROUTE } from '../../threadsContract';
import { DELETE_LEDGER_COPY, DELETE_RECHECK_MS, deleteSendReason } from '../threadDeletes';
import type { DeleteLedgerRow } from '../../../../orchestrator/persistentAgents/rows';
import {
  AGENT_A,
  GROUP,
  SharedClock,
  expectation,
  makeMachine,
  op,
  registerAgents,
  routesSince,
  type Machine,
} from './threadsHarness';

let relay: FakeThreadsRelay;
let clock: SharedClock;
let m: Machine;

beforeEach(async () => {
  relay = new FakeThreadsRelay();
  clock = new SharedClock(relay);
  m = makeMachine(relay, clock, { name: 'del' });
  await registerAgents(relay, m.device, [AGENT_A]);
  await m.device.createThread({ threadId: GROUP, clientOpId: op('ct'), title: 'Plan', memberAgentIds: [AGENT_A], ...expectation(relay) });
  m.feed.start();
  await m.feed.runNow();
});

afterEach(() => {
  m.feed.stop();
  m.deletes.stop();
  m.raw.close();
});

function ledger(opId: string): DeleteLedgerRow {
  const row = m.store.listThreadDeleteLedgerRows(m.identity).find((r) => r.op_id === opId);
  if (!row) throw new Error(`no ledger row ${opId}`);
  return row;
}

const deleteCalls = (from: number): string[] =>
  routesSince(relay, m.device.deviceId, from).filter((r) => r === ROUTE.deleteThread || r === ROUTE.deleteHistory);

describe('ThreadDeletes', () => {
  it('sends an issued clear once, records the bound and the epoch it was accepted under, and the feed marks it done', async () => {
    relay.vendorPost(AGENT_A, { body: 'one' });
    relay.vendorPost(AGENT_A, { body: 'two' });
    await m.store.recordThreadDeleteIssued(m.identity, { opId: 'clr-1', kind: 'clear_thread', threadId: AGENT_A });
    const from = relay.requests.length;
    expect(await m.deletes.runNow()).toEqual({ outcome: 'done', sent: 1, replayed: 0, failed: 0 });
    // The bound is the head: the agent's join record, then the two messages.
    expect(ledger('clr-1')).toMatchObject({ state: 'pending', through_epoch: 1, through_seq: 3, sent_epoch: 1 });
    expect(relay.records(AGENT_A)).toEqual([]);
    // Nothing more to send until something changes.
    expect(await m.deletes.runNow()).toEqual({ outcome: 'done', sent: 0, replayed: 0, failed: 0 });
    expect(deleteCalls(from)).toHaveLength(1);
    relay.completeOperations();
    await m.feed.runNow();
    expect(ledger('clr-1').state).toBe('done');
  });

  it('a delete goes through while the entitlement gate is closed and while threads are switched off on the server', async () => {
    m.device.availabilityOverride = { state: 'not_entitled', message: null, retryAt: null };
    relay.entitled = false;
    relay.threadsEnabled = false;
    await m.store.recordThreadDeleteIssued(m.identity, { opId: 'del-g', kind: 'delete_thread', threadId: GROUP });
    await m.store.recordThreadDeleteIssued(m.identity, { opId: 'del-h', kind: 'delete_history', threadId: null });
    // The history delete waits while the thread delete runs (409 operation_in_progress), and is sent again after it.
    expect(await m.deletes.runNow()).toEqual({ outcome: 'done', sent: 1, replayed: 0, failed: 1 });
    // The bound is the group's head: its one member's join record.
    expect(ledger('del-g')).toMatchObject({ state: 'pending', through_seq: 1 });
    expect(ledger('del-h')).toMatchObject({ state: 'unsent', last_error: CODE.operation_in_progress });
    relay.completeOperations();
    clock.advance(60_000);
    expect(await m.deletes.runNow()).toEqual({ outcome: 'done', sent: 1, replayed: 0, failed: 0 });
    expect(ledger('del-h')).toMatchObject({ state: 'pending', history_generation: 2 });
  });

  it('paused (no request) while signed out, killed or off', async () => {
    await m.store.recordThreadDeleteIssued(m.identity, { opId: 'del-p', kind: 'delete_history', threadId: null });
    m.env.killed = true;
    expect(await m.deletes.runNow()).toMatchObject({ outcome: 'paused', reason: 'killed' });
    m.env.killed = false;
    m.device.signedIn = false;
    expect(await m.deletes.runNow()).toMatchObject({ outcome: 'paused', reason: 'signed_out' });
    m.device.signedIn = true;
    expect(ledger('del-p').state).toBe('unsent');
  });

  it('a failure is kept with its reason and retried after its backoff, with the same opId', async () => {
    await m.store.recordThreadDeleteIssued(m.identity, { opId: 'del-r', kind: 'delete_history', threadId: null });
    relay.inject({ route: ROUTE.deleteHistory }, { kind: 'network' });
    expect(await m.deletes.runNow()).toEqual({ outcome: 'done', sent: 0, replayed: 0, failed: 1 });
    expect(ledger('del-r')).toMatchObject({ state: 'unsent', attempts: 1, last_error: 'network' });
    const from = relay.requests.length;
    expect(await m.deletes.runNow()).toEqual({ outcome: 'done', sent: 0, replayed: 0, failed: 0 });
    expect(deleteCalls(from)).toEqual([]);
    clock.advance(5_000);
    expect(await m.deletes.runNow()).toEqual({ outcome: 'done', sent: 1, replayed: 0, failed: 0 });
    expect(ledger('del-r')).toMatchObject({ state: 'pending', attempts: 2, last_error: null });
  });

  it('a lost answer is sent again and the relay answers the repeat with the original bound', async () => {
    relay.vendorPost(AGENT_A, { body: 'before' });
    await m.store.recordThreadDeleteIssued(m.identity, { opId: 'clr-l', kind: 'clear_thread', threadId: AGENT_A });
    relay.inject({ route: ROUTE.deleteThread }, { kind: 'lost_response' });
    await m.deletes.runNow();
    relay.vendorPost(AGENT_A, { body: 'after' });
    clock.advance(5_000);
    await m.deletes.runNow();
    expect(ledger('clr-l')).toMatchObject({ state: 'pending', through_seq: 2 });
    expect(relay.records(AGENT_A).map((r) => r.body)).toEqual(['after']);
  });

  it('a delete of a thread already gone on the relay is settled done and never sent again', async () => {
    const other = relay.device({ deviceId: 'dev_other' });
    await other.deleteThread(GROUP, { opId: 'theirs' });
    relay.completeOperations();
    await m.store.recordThreadDeleteIssued(m.identity, { opId: 'mine', kind: 'delete_thread', threadId: GROUP });
    expect(await m.deletes.runNow()).toEqual({ outcome: 'done', sent: 0, replayed: 0, failed: 1 });
    expect(ledger('mine')).toMatchObject({ state: 'done', last_error: DELETE_LEDGER_COPY.alreadyGone, sent_epoch: 1 });
    const from = relay.requests.length;
    clock.advance(DELETE_RECHECK_MS * 2);
    await m.deletes.runNow();
    expect(deleteCalls(from)).toEqual([]);
  });

  it('a delete refused as malformed is kept as refused, not done: never re-sent on its own, and a new delete goes out', async () => {
    relay.inject({ route: ROUTE.deleteThread, times: 1 }, { kind: 'error', code: CODE.invalid_request, details: { field: 'throughSeq' } });
    await m.store.recordThreadDeleteIssued(m.identity, { opId: 'bad', kind: 'delete_thread', threadId: GROUP });
    expect(await m.deletes.runNow()).toEqual({ outcome: 'done', sent: 0, replayed: 0, failed: 1 });
    expect(ledger('bad')).toMatchObject({ state: 'refused', last_error: DELETE_LEDGER_COPY.refused, sent_epoch: 1 });
    // Nothing was deleted: the thread is still there, here and on the relay.
    expect(relay.summary(GROUP)).not.toBeNull();
    expect(m.store.getThreadRow(GROUP)).toMatchObject({ deleting: 0, deleted_at: null });
    // Not re-sent on its own, after a long while or after a server restore.
    const from = relay.requests.length;
    clock.advance(DELETE_RECHECK_MS * 2);
    await m.deletes.runNow();
    expect(deleteSendReason(ledger('bad'), 2, clock.now())).toBeNull();
    expect(deleteCalls(from)).toEqual([]);
    // The user deletes again: a new opId, sent and accepted.
    await m.store.recordThreadDeleteIssued(m.identity, { opId: 'again', kind: 'delete_thread', threadId: GROUP });
    expect(await m.deletes.runNow()).toMatchObject({ sent: 1 });
    expect(ledger('again').state).toBe('pending');
    expect(ledger('bad').state).toBe('refused');
  });

  it('a delete still running that nothing was heard of for a while is asked again (and learns it finished)', async () => {
    await m.store.recordThreadDeleteIssued(m.identity, { opId: 'del-q', kind: 'delete_history', threadId: null });
    await m.deletes.runNow();
    // It finishes on the relay; this machine does not read the feed (it is behind, or the row is gone).
    relay.completeOperations();
    const from = relay.requests.length;
    await m.deletes.runNow();
    expect(deleteCalls(from)).toEqual([]);
    clock.advance(DELETE_RECHECK_MS);
    await m.deletes.runNow();
    expect(deleteCalls(from)).toEqual([ROUTE.deleteHistory]);
    expect(ledger('del-q').state).toBe('done');
  });

  it('a sign-in change during a run stops it: the answer is not recorded under the other account', async () => {
    await m.store.recordThreadDeleteIssued(m.identity, { opId: 'del-s', kind: 'delete_history', threadId: null });
    const otherRelay = new FakeThreadsRelay({ accountId: 'acct_2' });
    const realDelete = m.device.deleteHistory.bind(m.device);
    m.device.deleteHistory = async (q, o) => {
      const res = await realDelete(q, o);
      m.switcher.use(otherRelay.device({ deviceId: 'dev_del' }));
      return res;
    };
    expect(await m.deletes.runNow()).toMatchObject({ outcome: 'paused', reason: 'identity_changed' });
    expect(ledger('del-s').state).toBe('unsent');
  });
});

describe('deleteSendReason', () => {
  const base: DeleteLedgerRow = {
    op_id: 'x', origin: 'o', account_id: 'a', kind: 'clear_thread', thread_id: AGENT_A, through_epoch: 1, through_seq: 3,
    history_generation: null, state: 'pending', attempts: 1, last_error: null, accepted_at: '2026-12-02T12:00:00.000Z',
    sent_epoch: 1, created_at: '2026-12-02T12:00:00.000Z', updated_at: '2026-12-02T12:00:00.000Z',
  };
  const now = new Date('2026-12-02T12:01:00.000Z');

  it('unsent → send; accepted under an older epoch → replay; quiet and running → recheck; else nothing', () => {
    expect(deleteSendReason({ ...base, state: 'unsent', through_epoch: null, through_seq: null }, 1, now)).toBe('send');
    expect(deleteSendReason(base, 1, now)).toBeNull();
    expect(deleteSendReason(base, 2, now)).toBe('replay');
    expect(deleteSendReason({ ...base, state: 'done' }, 2, now)).toBe('replay');
    expect(deleteSendReason({ ...base, sent_epoch: null }, null, now)).toBeNull();
    expect(deleteSendReason(base, 1, new Date(now.getTime() + DELETE_RECHECK_MS))).toBe('recheck');
    // Done without a bound (settled): never sent again, whatever the epoch.
    expect(deleteSendReason({ ...base, state: 'done', through_epoch: null, through_seq: null }, 5, now)).toBeNull();
    // A done delete accepted before the replay window: a restore cannot reach it any more.
    expect(deleteSendReason({ ...base, state: 'done', accepted_at: '2026-10-01T12:00:00.000Z' }, 2, now)).toBeNull();
    // Backing off after a failure.
    expect(deleteSendReason({ ...base, last_error: 'network', updated_at: '2026-12-02T12:00:58.000Z' }, 2, now)).toBeNull();
  });
});
