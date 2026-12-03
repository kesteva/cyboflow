/**
 * A server restore, seen from one machine (design 4.3 and 4.7): the feed's cursor answers `reset`, the machine
 * takes the new epoch's snapshot, records the restore left behind stay where they are marked "not in your
 * account", an attempted post becomes outcome unknown with an explicit Resend (never re-sent on its own), and
 * the delete ledger is re-sent once with the original bounds, so the replay erases nothing written after the
 * original delete (a clear, a history delete whose bound is only a generation, a thread delete whose tombstone the
 * restore lost, and a delete whose answer lands after the new epoch's snapshot). Nothing is re-uploaded.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeThreadsRelay } from '../../connectors/bridge/__tests__/fakeThreadsRelay';
import { THREADS_ROUTE_NAMES as ROUTE, type ThreadsTransport } from '../../threadsContract';
import type { DeleteHistoryQuery, DeleteThreadQuery } from '../../../../../../shared/types/relayProtocol';
import { DELETE_LEDGER_COPY } from '../threadDeletes';
import { OUTCOME_UNKNOWN_POST_ERROR } from '../../../../orchestrator/persistentAgents/store/postWrites';
import {
  AGENT_A,
  GROUP,
  SharedClock,
  afterAnswer,
  expectation,
  localRows,
  makeMachine,
  op,
  registerAgents,
  routesSince,
  type Machine,
  relayRecords,
} from './threadsHarness';

let relay: FakeThreadsRelay;
let clock: SharedClock;
let m: Machine;

beforeEach(async () => {
  relay = new FakeThreadsRelay();
  clock = new SharedClock(relay);
  m = makeMachine(relay, clock, { name: 'rec' });
  await registerAgents(relay, m.device, [AGENT_A]);
  await m.device.createThread({ threadId: GROUP, clientOpId: op('ct'), title: 'Plan', memberAgentIds: [AGENT_A], ...expectation(relay) });
  m.feed.start();
  m.outbox.start();
  await m.feed.runNow();
  await m.feed.noteThreadOpen(AGENT_A);
  await m.feed.noteThreadOpen(GROUP);
});

afterEach(() => {
  m.feed.stop();
  m.outbox.stop();
  m.deletes.stop();
  m.raw.close();
});

const shown = (threadId: string): Array<[string, number | null, number | null, number]> =>
  localRows(m, threadId).filter((r) => r.band === 1).map((r) => [r.body, r.epoch, r.seq, r.not_in_account]);
const byBody = <T extends [string, ...unknown[]]>(rows: T[]): T[] => [...rows].sort((x, y) => x[0].localeCompare(y[0]));
/** What the relay holds in the group thread: a system record by its code, any other by its body. */
const groupContent = (): string[] => relay.records(GROUP).map((r) => r.system?.code ?? r.body);
const ledgerRow = (opId: string) => m.store.listThreadDeleteLedgerRows(m.identity).find((r) => r.op_id === opId);

/** Record the queries this machine's delete calls send (the bound a replay carries). */
function spyDeletes(): Array<DeleteHistoryQuery | DeleteThreadQuery> {
  const seen: Array<DeleteHistoryQuery | DeleteThreadQuery> = [];
  const inner = m.switcher.current;
  m.switcher.use(new Proxy(inner, {
    get(target, prop, receiver) {
      const v: unknown = Reflect.get(target, prop, receiver);
      if (typeof v !== 'function') return v;
      const fn = v as (...args: unknown[]) => unknown;
      if (prop === ROUTE.deleteHistory) {
        return (q: DeleteHistoryQuery, o?: unknown) => { seen.push({ ...q }); return fn.call(target, q, o); };
      }
      if (prop === ROUTE.deleteThread) {
        return (id: string, q: DeleteThreadQuery, o?: unknown) => { seen.push({ ...q }); return fn.call(target, id, q, o); };
      }
      return fn.bind(target);
    },
  }) as ThreadsTransport);
  return seen;
}

describe('a server restore, on one machine', () => {
  it('reset → new snapshot; left-behind records marked; attempted post outcome unknown; the clear re-sent with its original bound', async () => {
    relay.vendorPost(AGENT_A, { body: 'm1' });
    relay.vendorPost(AGENT_A, { body: 'm2' });
    const cp = relay.checkpoint();
    relay.vendorPost(AGENT_A, { body: 'm3' });
    relay.vendorPost(AGENT_A, { body: 'm4' });
    await m.feed.runNow();
    // The user clears the home thread: accepted with the bound (epoch 1, seq 5: the agent's join record, m1 to m4).
    await m.store.recordThreadDeleteIssued(m.identity, { opId: 'clr-1', kind: 'clear_thread', threadId: AGENT_A });
    await m.deletes.runNow();
    // A reply written after the clear, fetched here.
    relay.vendorPost(AGENT_A, { body: 'm5' });
    await m.feed.runNow();
    expect(shown(AGENT_A)).toEqual([['m5', 1, 6, 0]]);
    // A post whose answer is lost: the relay has it, this machine does not know.
    const post = await m.store.enqueueThreadPost(m.identity, GROUP, { body: 'did it land?' });
    relay.inject({ route: ROUTE.postMessage }, { kind: 'lost_response' });
    await m.outbox.runNow();

    // The account store is restored to the checkpoint, and the store that keeps the delete fences with it: only
    // this machine's ledger still knows the clear.
    relay.restore(cp, { fencesLost: true });
    expect(relay.epoch).toBe(2);
    relay.vendorPost(AGENT_A, { body: 'n1' });
    relay.vendorPost(AGENT_A, { body: 'n2' });

    const from = relay.requests.length;
    expect(await m.feed.runNow()).toEqual({ outcome: 'synced', changed: true, epochChanged: true });
    expect(routesSince(relay, m.device.deviceId, from)).toContain(ROUTE.getSnapshot);
    expect(m.store.getThreadsFeedState(m.identity)?.epoch).toBe(2);
    // The attempted post: outcome unknown, kept with its text, never re-sent on its own.
    const p = localRows(m, GROUP).find((r) => r.id === post.messageId);
    expect(p).toMatchObject({ post_state: 'outcome_unknown', last_error: OUTCOME_UNKNOWN_POST_ERROR, body: 'did it land?' });
    // The group keeps only its member's join record: the post was lost with the restore.
    expect(groupContent()).toEqual(['member_joined']);

    // The ledger replay carries the original bound: it erases the restored m1, m2 (written before the clear)
    // and nothing written in the new epoch, although n1 and n2 reuse seqs 4 and 5.
    expect(await m.deletes.runNow()).toEqual({ outcome: 'done', sent: 0, replayed: 1, failed: 0 });
    expect(relayRecords(relay, AGENT_A).map((r) => [r.body, r.epoch, r.seq])).toEqual([['n1', 2, 4], ['n2', 2, 5]]);
    const ledger = m.store.listThreadDeleteLedgerRows(m.identity)[0];
    expect(ledger).toMatchObject({ op_id: 'clr-1', through_epoch: 1, through_seq: 5, sent_epoch: 2 });
    // Replayed once: a second run sends nothing.
    const before = relay.requests.length;
    await m.deletes.runNow();
    expect(routesSince(relay, m.device.deviceId, before).filter((r) => r === ROUTE.deleteThread)).toEqual([]);

    await m.feed.runNow();
    // m5 was written after the clear and lost by the restore: it stays here, marked "not in your account".
    expect(shown(AGENT_A)).toEqual([['n1', 2, 4, 0], ['n2', 2, 5, 0], ['m5', 1, 6, 1]]);
    // Nothing was re-uploaded: the relay holds only what was written after the restore.
    expect(relayRecords(relay, AGENT_A).map((r) => r.body)).toEqual(['n1', 'n2']);
    await m.outbox.runNow();
    expect(groupContent()).toEqual(['member_joined']);

    // Resend is the explicit way back: the same clientOpId, posted under the new epoch.
    await m.outbox.resend(post.messageId);
    await m.outbox.runNow();
    expect(relay.records(GROUP).filter((r) => r.kind !== 'system').map((r) => [r.body, r.epoch])).toEqual([['did it land?', 2]]);
    expect(localRows(m, GROUP).find((r) => r.id === post.messageId)).toMatchObject({ post_state: 'posted', epoch: 2 });
  });

  it('with the restore fences intact the relay re-applies the clear itself, and the replay is a repeat', async () => {
    relay.vendorPost(AGENT_A, { body: 'kept?' });
    const cp = relay.checkpoint();
    await m.store.recordThreadDeleteIssued(m.identity, { opId: 'clr-2', kind: 'clear_thread', threadId: AGENT_A });
    await m.deletes.runNow();
    relay.restore(cp);
    relay.vendorPost(AGENT_A, { body: 'after restore' });
    await m.feed.runNow();
    expect(relayRecords(relay, AGENT_A).map((r) => r.body)).toEqual(['after restore']);
    expect(await m.deletes.runNow()).toMatchObject({ replayed: 1 });
    expect(relayRecords(relay, AGENT_A).map((r) => r.body)).toEqual(['after restore']);
    await m.feed.runNow();
    expect(shown(AGENT_A).map(([b]) => b)).toEqual(['after restore']);
  });

  it('while the server is still recovering nothing is applied; the snapshot comes once it answers', async () => {
    const cp = relay.checkpoint();
    relay.restore(cp, { recovering: true });
    expect(await m.feed.runNow()).toMatchObject({ outcome: 'failed', code: 'recovering' });
    expect(m.store.getThreadsFeedState(m.identity)?.epoch).toBe(1);
    relay.finishRecovery();
    clock.advance(10_000);
    expect(await m.feed.runNow()).toMatchObject({ outcome: 'synced', epochChanged: true });
    expect(m.store.getThreadsFeedState(m.identity)?.epoch).toBe(2);
  });

  it('a history delete re-sent after a restore carries its generation and erases nothing written after it, there or here', async () => {
    relay.vendorPost(AGENT_A, { body: 'm1' });
    relay.vendorPost(AGENT_A, { body: 'm2' });
    const cp = relay.checkpoint();
    await m.feed.runNow();
    await m.store.recordThreadDeleteIssued(m.identity, { opId: 'hdel-1', kind: 'delete_history', threadId: null });
    expect(await m.deletes.runNow()).toMatchObject({ sent: 1 });
    relay.completeOperations();
    await m.feed.runNow();
    expect(shown(AGENT_A)).toEqual([]);
    expect(ledgerRow('hdel-1')).toMatchObject({ state: 'done', history_generation: 2, sent_epoch: 1 });
    // Written after the delete and fetched here, then lost by the restore.
    relay.vendorPost(AGENT_A, { body: 'after 1' });
    relay.vendorPost(AGENT_A, { body: 'after 2' });
    await m.feed.runNow();
    expect(shown(AGENT_A)).toEqual([['after 1', 1, 4, 0], ['after 2', 1, 5, 0]]);

    // Restored to before the delete, with the fences: the account holds m1 and m2 again, at generation 1.
    relay.restore(cp, { fencesLost: true });
    expect(relay.accountState().historyGeneration).toBe(1);
    relay.vendorPost(AGENT_A, { body: 'n1' });
    expect(await m.feed.runNow()).toMatchObject({ epochChanged: true });

    const seen = spyDeletes();
    expect(await m.deletes.runNow()).toEqual({ outcome: 'done', sent: 0, replayed: 1, failed: 0 });
    // Re-sent with its original bound (the generation it was accepted with), not as a new delete.
    expect(seen).toEqual([{ opId: 'hdel-1', historyGeneration: 2 }]);
    expect(ledgerRow('hdel-1')).toMatchObject({ history_generation: 2, sent_epoch: 2 });
    // On the relay: what predates the delete is erased again; what was written after the restore stays.
    expect(relayRecords(relay, AGENT_A).map((r) => [r.body, r.epoch, r.seq])).toEqual([['n1', 2, 4]]);
    expect(relay.accountState().historyGeneration).toBe(2);
    // Replayed once: a second run sends nothing.
    await m.deletes.runNow();
    expect(seen).toHaveLength(1);

    await m.feed.runNow();
    expect(m.store.getThreadsFeedState(m.identity)?.history_generation).toBe(2);
    // Here: m1 and m2 are gone; what was written after the original delete stays, marked "not in your account",
    // although the replay raised the thread's clearedThrough.
    expect(m.store.getThreadRow(AGENT_A)).toMatchObject({ cleared_through_epoch: 1, cleared_through_seq: 3 });
    expect(byBody(shown(AGENT_A))).toEqual([['after 1', 1, 4, 1], ['after 2', 1, 5, 1], ['n1', 2, 4, 0]]);
    // Nothing was re-uploaded.
    expect(relayRecords(relay, AGENT_A).map((r) => r.body)).toEqual(['n1']);
  });

  it('a thread delete whose tombstone the restore lost is re-sent with its bound and deletes the thread again', async () => {
    relay.vendorPost(AGENT_A, { body: 'g1', threadId: GROUP });
    const cp = relay.checkpoint();
    await m.feed.runNow();
    await m.store.recordThreadDeleteIssued(m.identity, { opId: 'del-1', kind: 'delete_thread', threadId: GROUP });
    await m.deletes.runNow();
    relay.completeOperations();
    await m.feed.runNow();
    expect(relay.summary(GROUP)).toBeNull();
    expect(m.store.getThreadRow(GROUP)?.deleted_at).not.toBeNull();
    const bound = ledgerRow('del-1');
    // The head: the member's join record is seq 1, g1 seq 2.
    expect(bound).toMatchObject({ state: 'done', through_epoch: 1, through_seq: 2, sent_epoch: 1 });

    // The restore brings the thread back with its records, and no tombstone.
    relay.restore(cp, { fencesLost: true });
    expect(groupContent()).toEqual(['member_joined', 'g1']);
    await m.feed.runNow();
    // Still deleted here: a thread this machine deleted is not brought back by the snapshot.
    expect(m.store.getThreadRow(GROUP)?.deleted_at).not.toBeNull();
    expect(m.store.listVisibleThreadRows().map((t) => t.id)).not.toContain(GROUP);

    const seen = spyDeletes();
    expect(await m.deletes.runNow()).toEqual({ outcome: 'done', sent: 0, replayed: 1, failed: 0 });
    expect(seen).toEqual([{ opId: 'del-1', throughEpoch: 1, throughSeq: 2 }]);
    relay.completeOperations();
    expect(relay.summary(GROUP)).toBeNull();
    expect(relay.records(GROUP)).toEqual([]);
    await m.feed.runNow();
    expect(ledgerRow('del-1')).toMatchObject({ state: 'done', sent_epoch: 2 });
    expect(m.store.getThreadRow(GROUP)).toMatchObject({ not_in_account: 0 });
    expect(m.store.getThreadRow(GROUP)?.deleted_at).not.toBeNull();
    await m.deletes.runNow();
    expect(seen).toHaveLength(1);
  });

  it('a thread delete the restored account never knew (thread_not_found) is settled: nothing is left to erase', async () => {
    const cp = relay.checkpoint();
    const LATE = `th_${'b'.repeat(26)}`;
    await m.device.createThread({ threadId: LATE, clientOpId: op('ct'), title: 'Late', memberAgentIds: [AGENT_A], ...expectation(relay) });
    relay.vendorPost(AGENT_A, { body: 'late 1', threadId: LATE });
    await m.feed.runNow();
    await m.store.recordThreadDeleteIssued(m.identity, { opId: 'del-2', kind: 'delete_thread', threadId: LATE });
    await m.deletes.runNow();
    relay.completeOperations();
    await m.feed.runNow();
    expect(m.store.getThreadRow(LATE)?.deleted_at).not.toBeNull();

    relay.restore(cp, { fencesLost: true });
    await m.feed.runNow();
    const seen = spyDeletes();
    expect(await m.deletes.runNow()).toEqual({ outcome: 'done', sent: 0, replayed: 0, failed: 1 });
    // Bounded at the head the delete first got: the member's join record (seq 1) and late 1 (seq 2).
    expect(seen).toEqual([{ opId: 'del-2', throughEpoch: 1, throughSeq: 2 }]);
    expect(relay.requests.filter((r) => r.route === ROUTE.deleteThread).map((r) => r.outcome).at(-1)).toBe('thread_not_found');
    expect(ledgerRow('del-2')).toMatchObject({ state: 'done', last_error: DELETE_LEDGER_COPY.alreadyGone, sent_epoch: 2 });
    // Not sent again, and still deleted here (not kept as "not in your account").
    await m.deletes.runNow();
    expect(seen).toHaveLength(1);
    expect(m.store.getThreadRow(LATE)).toMatchObject({ not_in_account: 0 });
    expect(m.store.getThreadRow(LATE)?.deleted_at).not.toBeNull();
  });

  it('a delete accepted before a restore whose answer lands after the new snapshot is re-sent under the new epoch', async () => {
    relay.vendorPost(AGENT_A, { body: 'm1' });
    relay.vendorPost(AGENT_A, { body: 'm2' });
    const cp = relay.checkpoint();
    await m.feed.runNow();
    await m.store.recordThreadDeleteIssued(m.identity, { opId: 'clr-3', kind: 'clear_thread', threadId: AGENT_A });
    // The relay accepts the clear; before its answer reaches this machine the server is restored and the feed
    // applies the new epoch's snapshot.
    const restoreHook = afterAnswer(m, ROUTE.deleteThread, async () => {
      relay.restore(cp, { fencesLost: true });
      relay.vendorPost(AGENT_A, { body: 'n1' });
      await m.feed.runNow();
    });
    expect(await m.deletes.runNow()).toMatchObject({ sent: 1 });
    restoreHook();
    expect(m.store.getThreadsFeedState(m.identity)?.epoch).toBe(2);
    // The answer is recorded with the epoch it was sent under: the restored account may have lost it.
    expect(ledgerRow('clr-3')).toMatchObject({ through_epoch: 1, through_seq: 3, sent_epoch: 1 });
    expect(relayRecords(relay, AGENT_A).map((r) => r.body)).toEqual(['m1', 'm2', 'n1']);

    const seen = spyDeletes();
    expect(await m.deletes.runNow()).toEqual({ outcome: 'done', sent: 0, replayed: 1, failed: 0 });
    expect(seen).toEqual([{ opId: 'clr-3', throughEpoch: 1, throughSeq: 3 }]);
    expect(relayRecords(relay, AGENT_A).map((r) => [r.body, r.epoch, r.seq])).toEqual([['n1', 2, 4]]);
    expect(ledgerRow('clr-3')).toMatchObject({ sent_epoch: 2 });
    await m.feed.runNow();
    expect(shown(AGENT_A)).toEqual([['n1', 2, 4, 0]]);
    await m.deletes.runNow();
    expect(seen).toHaveLength(1);
  });
});
