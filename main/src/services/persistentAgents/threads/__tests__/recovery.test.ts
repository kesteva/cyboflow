/**
 * A server restore, seen from one machine (design 4.3 and 4.7): the feed's cursor answers `reset`, the machine
 * takes the new epoch's snapshot, records the restore left behind stay where they are marked "not in your
 * account", an attempted post becomes outcome unknown with an explicit Resend (never re-sent on its own), and
 * the delete ledger is re-sent once with the original bounds, so the replay erases nothing written after the
 * original delete. Nothing is re-uploaded.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeThreadsRelay } from '../../connectors/bridge/__tests__/fakeThreadsRelay';
import { THREADS_ROUTE_NAMES as ROUTE } from '../../threadsContract';
import { OUTCOME_UNKNOWN_POST_ERROR } from '../../../../orchestrator/persistentAgents/store/postWrites';
import {
  AGENT_A,
  GROUP,
  SharedClock,
  expectation,
  localRows,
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

describe('a server restore, on one machine', () => {
  it('reset → new snapshot; left-behind records marked; attempted post outcome unknown; the clear re-sent with its original bound', async () => {
    relay.vendorPost(AGENT_A, { body: 'm1' });
    relay.vendorPost(AGENT_A, { body: 'm2' });
    const cp = relay.checkpoint();
    relay.vendorPost(AGENT_A, { body: 'm3' });
    relay.vendorPost(AGENT_A, { body: 'm4' });
    await m.feed.runNow();
    // The user clears the home thread: accepted with the bound (epoch 1, seq 4).
    await m.store.recordThreadDeleteIssued(m.identity, { opId: 'clr-1', kind: 'clear_thread', threadId: AGENT_A });
    await m.deletes.runNow();
    // A reply written after the clear, fetched here.
    relay.vendorPost(AGENT_A, { body: 'm5' });
    await m.feed.runNow();
    expect(shown(AGENT_A)).toEqual([['m5', 1, 5, 0]]);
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
    expect(relay.records(GROUP)).toEqual([]);

    // The ledger replay carries the original bound: it erases the restored m1, m2 (written before the clear)
    // and nothing written in the new epoch, although n1 and n2 reuse seqs 3 and 4.
    expect(await m.deletes.runNow()).toEqual({ outcome: 'done', sent: 0, replayed: 1, failed: 0 });
    expect(relay.records(AGENT_A).map((r) => [r.body, r.epoch, r.seq])).toEqual([['n1', 2, 3], ['n2', 2, 4]]);
    const ledger = m.store.listThreadDeleteLedgerRows(m.identity)[0];
    expect(ledger).toMatchObject({ op_id: 'clr-1', through_epoch: 1, through_seq: 4, sent_epoch: 2 });
    // Replayed once: a second run sends nothing.
    const before = relay.requests.length;
    await m.deletes.runNow();
    expect(routesSince(relay, m.device.deviceId, before).filter((r) => r === ROUTE.deleteThread)).toEqual([]);

    await m.feed.runNow();
    // m5 was written after the clear and lost by the restore: it stays here, marked "not in your account".
    expect(shown(AGENT_A)).toEqual([['n1', 2, 3, 0], ['n2', 2, 4, 0], ['m5', 1, 5, 1]]);
    // Nothing was re-uploaded: the relay holds only what was written after the restore.
    expect(relay.records(AGENT_A).map((r) => r.body)).toEqual(['n1', 'n2']);
    await m.outbox.runNow();
    expect(relay.records(GROUP)).toEqual([]);

    // Resend is the explicit way back: the same clientOpId, posted under the new epoch.
    await m.outbox.resend(post.messageId);
    await m.outbox.runNow();
    expect(relay.records(GROUP).map((r) => [r.body, r.epoch])).toEqual([['did it land?', 2]]);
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
    expect(relay.records(AGENT_A).map((r) => r.body)).toEqual(['after restore']);
    expect(await m.deletes.runNow()).toMatchObject({ replayed: 1 });
    expect(relay.records(AGENT_A).map((r) => r.body)).toEqual(['after restore']);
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
});
