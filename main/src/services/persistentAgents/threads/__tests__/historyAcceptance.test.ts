/**
 * Acceptance for several threads, the history option, deletes and restore handling, on the in-memory thread store
 * double with two machines of one account (each its own database, device and workers; one shared clock):
 *
 * - a machine offline for 8 days (and a feed cursor below the pruned floor) comes back;
 * - the history option off, then on, then off;
 * - a thread delete and a history delete while the second machine is stale and its feed cursor is below the floor;
 * - an account switch with pending posts (and a pending delete);
 * - the quota fallback;
 * - a simulated restore with records left behind, a pending attempted post, and a ledger replay that must not erase
 *   anything written after the original delete.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeThreadsRelay } from '../../connectors/bridge/__tests__/fakeThreadsRelay';
import { THREADS_ROUTE_NAMES as ROUTE } from '../../threadsContract';
import { HISTORY_DISCLOSURE_VERSION } from '../../../../../../shared/types/persistentAgents';
import { THREAD_RECORD_TTL_MS } from '../../../../../../shared/types/relayProtocol';
import { OUTCOME_UNKNOWN_POST_ERROR, THREAD_DELETED_POST_ERROR } from '../../../../orchestrator/persistentAgents/store/postWrites';
import {
  AGENT_A,
  SharedClock,
  bodies,
  checked,
  localRows,
  makeMachine,
  registerAgents,
  routesSince,
  type Machine,
} from './threadsHarness';

const DAY = 24 * 60 * 60 * 1000;
const ACK = { acknowledgedDisclosureVersion: HISTORY_DISCLOSURE_VERSION };

let relay: FakeThreadsRelay;
let clock: SharedClock;
let a: Machine;
let b: Machine;
const extra: Machine[] = [];

beforeEach(async () => {
  relay = new FakeThreadsRelay();
  clock = new SharedClock(relay);
  a = makeMachine(relay, clock, { name: 'a' });
  b = makeMachine(relay, clock, { name: 'b' });
  await registerAgents(relay, a.device, [AGENT_A]);
  for (const m of [a, b]) {
    m.feed.start();
    m.outbox.start();
    await m.feed.runNow();
    await m.feed.noteThreadOpen(AGENT_A);
  }
});

afterEach(() => {
  for (const m of [a, b, ...extra.splice(0)]) {
    m.feed.stop();
    m.outbox.stop();
    m.deletes.stop();
    m.raw.close();
  }
});

async function sync(...ms: Machine[]): Promise<void> {
  for (const m of ms) {
    await m.feed.runNow();
    await m.deletes.runNow();
    await m.outbox.runNow();
    await m.feed.runNow();
  }
}

const shown = (m: Machine, threadId: string): Array<[string, number]> =>
  localRows(m, threadId).filter((r) => r.band === 1).map((r) => [r.body, r.not_in_account]);
/** The messages the relay holds in a thread (system records, such as a group's join records, left out). */
const onRelay = (threadId: string): string[] => relay.records(threadId).filter((r) => r.kind !== 'system').map((r) => r.body);

describe('several threads, the history option, deletes and restores: two machines', () => {
  it('a machine offline for 8 days comes back: its own copy is kept, what expired meanwhile is a closed gap, the rest syncs', async () => {
    relay.vendorPost(AGENT_A, { body: 'seen by both' });
    await sync(a, b);
    // B goes offline. Meanwhile the vendor writes; one message expires before B is back.
    b.device.signedIn = false;
    const offlinePost = await b.store.enqueueThreadPost(b.identity, AGENT_A, { body: 'typed while offline' });
    clock.advance(12 * 60 * 60 * 1000);
    relay.vendorPost(AGENT_A, { body: 'missed while offline' });
    await sync(a);
    clock.advance(8 * DAY);
    relay.vendorPost(AGENT_A, { body: 'fresh' });
    relay.sweep();
    // Old deletions are pruned too: B's month-old cursor is below the floor.
    relay.pruneDeletions();
    await sync(a);
    expect(bodies(a, AGENT_A)).toEqual(['seen by both', 'missed while offline', 'fresh']);
    expect(onRelay(AGENT_A)).toEqual(['fresh']);

    b.device.signedIn = true;
    const from = relay.requests.length;
    await sync(b);
    expect(routesSince(relay, b.device.deviceId, from)).toContain(ROUTE.getSnapshot);
    // B's local copy is never pruned; the expired message is a gap ("Earlier messages were not kept").
    expect(bodies(b, AGENT_A)).toEqual(['seen by both', 'fresh', 'typed while offline']);
    expect(b.pager.view(AGENT_A).earlierNotKept).toBe(true);
    // The post typed offline went out once B was back, and reaches A.
    expect(localRows(b, AGENT_A).find((r) => r.id === offlinePost.messageId)?.post_state).toBe('posted');
    await sync(a);
    expect(bodies(a, AGENT_A)).toContain('typed while offline');
    // Expiry is fixed when a record is written: the fresh one expires 7 days after it was written.
    const fresh = relay.records(AGENT_A).find((r) => r.body === 'fresh');
    expect(fresh && fresh.expiresAt !== null ? fresh.expiresAt - fresh.at : null).toBe(THREAD_RECORD_TTL_MS);
  });

  it('the history option off, then on, then off: each record keeps the expiry it was written with, on both machines', async () => {
    relay.vendorPost(AGENT_A, { body: 'off 1' });
    await a.history.setEnabled({ enabled: true, ...ACK });
    relay.vendorPost(AGENT_A, { body: 'on 1' });
    await sync(b);
    expect(b.history.current()).toMatchObject({ enabled: true });
    await b.history.setEnabled({ enabled: false });
    relay.vendorPost(AGENT_A, { body: 'off 2' });
    await sync(a, b);
    expect(a.history.current()).toMatchObject({ enabled: false });
    for (const m of [a, b]) {
      expect(localRows(m, AGENT_A).map((r) => [r.body, r.expires_at === null])).toEqual([['off 1', false], ['on 1', true], ['off 2', false]]);
    }
    // Eight days later only the kept record is left on the relay; both machines keep their copies.
    clock.advance(8 * DAY);
    relay.sweep();
    expect(onRelay(AGENT_A)).toEqual(['on 1']);
    await sync(a, b);
    expect(bodies(b, AGENT_A)).toEqual(['off 1', 'on 1', 'off 2']);
  });

  it('a thread delete and a history delete while B is stale and its cursor below the floor: B drops both on its resync', async () => {
    const { threadId } = await a.management.create({ memberAgentIds: [AGENT_A], title: 'Doomed' });
    await a.history.setEnabled({ enabled: true, ...ACK });
    relay.vendorPost(AGENT_A, { body: 'kept 1' });
    relay.vendorPost(AGENT_A, { body: 'kept 2' });
    await sync(b);
    await b.feed.noteThreadOpen(threadId);
    await sync(b);
    expect(bodies(b, AGENT_A)).toEqual(['kept 1', 'kept 2']);
    // B goes stale with a post it has not sent yet.
    b.env.running = false;
    await b.store.enqueueThreadPost(b.identity, threadId, { body: 'stale post' });

    const del = await a.management.remove({ threadId });
    // The relay takes one delete at a time against a history delete (operation arbitration): the thread delete runs
    // to its end first.
    relay.completeOperations();
    const hist = await a.history.deleteHistory();
    relay.vendorPost(AGENT_A, { body: 'after the deletes' });
    relay.completeOperations();
    await sync(a);
    expect(a.store.listThreadDeleteLedgerRows(a.identity).map((r) => [r.op_id, r.state])).toEqual([[del.opId, 'done'], [hist.opId, 'done']]);
    expect(bodies(a, AGENT_A)).toEqual(['after the deletes']);
    relay.pruneDeletions();

    b.env.running = true;
    const from = relay.requests.length;
    await sync(b);
    expect(routesSince(relay, b.device.deviceId, from)).toContain(ROUTE.getSnapshot);
    expect(b.store.getThreadRow(threadId)?.deleted_at).not.toBeNull();
    expect(bodies(b, AGENT_A)).toEqual(['after the deletes']);
    expect(b.history.current()).toMatchObject({ historyGeneration: 2, enabled: true });
    // B learned of the delete from its snapshot before it tried to send: the post fails with that reason, text kept.
    expect(localRows(b, threadId).map((r) => [r.body, r.post_state, r.last_error])).toEqual([['stale post', 'failed', THREAD_DELETED_POST_ERROR]]);
    expect(relay.requests.filter((r) => r.deviceId === b.device.deviceId && r.route === ROUTE.postMessage)).toEqual([]);
    expect(relay.summary(threadId)).toBeNull();
    // B never issued a delete: its ledger is empty.
    expect(b.store.listThreadDeleteLedgerRows(b.identity)).toEqual([]);
  });

  it('an account switch with pending posts: nothing is sent under the other account; back on the first, they go out', async () => {
    const other = new FakeThreadsRelay({ accountId: 'acct_2', nowMs: relay.nowMs });
    const first = a.switcher.current;
    const post = await a.store.enqueueThreadPost(a.identity, AGENT_A, { body: 'for account one' });
    await a.store.recordThreadDeleteIssued(a.identity, { opId: 'clr-acct1', kind: 'clear_thread', threadId: AGENT_A });

    a.switcher.use(checked(other.device({ deviceId: 'dev_a2' })));
    await sync(a);
    expect(other.requests.filter((r) => r.route === ROUTE.postMessage || r.route === ROUTE.deleteThread)).toEqual([]);
    expect(relay.requests.filter((r) => r.deviceId === 'dev_a2')).toEqual([]);
    // Account one's rows stay in place, paused: the post waits, the thread is still there.
    expect(localRows(a, AGENT_A).find((r) => r.id === post.messageId)?.post_state).toBe('pending');
    expect(a.store.getThreadRow(AGENT_A)).toMatchObject({ account_id: relay.accountId, deleted_at: null });
    expect(a.history.current()).toMatchObject({ known: true, historyGeneration: 1 });
    await expect(a.store.enqueueThreadPost({ origin: other.origin, accountId: other.accountId }, AGENT_A, { body: 'x' }))
      .rejects.toMatchObject({ reason: 'other_account' });

    a.switcher.use(first);
    await sync(a);
    expect(onRelay(AGENT_A)).toEqual(['for account one']);
    expect(a.store.listThreadDeleteLedgerRows(a.identity)[0]).toMatchObject({ op_id: 'clr-acct1', state: 'pending' });
  });

  it('the quota fallback: past the kept quota records get a 7-day expiry, flagged on both machines, posting goes on', async () => {
    await a.history.setEnabled({ enabled: true, ...ACK });
    relay.setQuota(4);
    relay.vendorPost(AGENT_A, { body: 'kept' });
    await b.store.enqueueThreadPost(b.identity, AGENT_A, { body: 'falls back' });
    await sync(b, a);
    for (const m of [a, b]) {
      expect(m.history.current()).toMatchObject({ historyFull: true, keptBytes: 4, quotaBytes: 4, enabled: true });
      expect(localRows(m, AGENT_A).map((r) => [r.body, r.expires_at === null, r.quota_fallback])).toEqual([
        ['kept', true, 0], ['falls back', false, 1],
      ]);
    }
  });

  it('a simulated restore: left-behind records stay marked, an attempted post is outcome unknown, the replay erases nothing newer', async () => {
    const { threadId } = await a.management.create({ memberAgentIds: [AGENT_A], title: 'Plan' });
    for (const m of [a, b]) {
      await m.feed.runNow();
      await m.feed.noteThreadOpen(threadId);
    }
    relay.vendorPost(AGENT_A, { body: 'm1' });
    relay.vendorPost(AGENT_A, { body: 'm2' });
    const cp = relay.checkpoint();
    relay.vendorPost(AGENT_A, { body: 'm3' });
    relay.vendorPost(AGENT_A, { body: 'm4' });
    await sync(a, b);
    // A clears the home thread (bound: epoch 1, seq 5: the agent's join record, then m1 to m4); B follows.
    const clear = await a.management.remove({ threadId: AGENT_A });
    relay.vendorPost(AGENT_A, { body: 'm5 after the clear' });
    await sync(a, b);
    expect(shown(b, AGENT_A)).toEqual([['m5 after the clear', 0]]);
    // A posts in the group thread; the answer is lost (the relay has it, A does not know).
    const post = await a.store.enqueueThreadPost(a.identity, threadId, { body: 'did it land?' });
    relay.inject({ route: ROUTE.postMessage, deviceId: a.device.deviceId }, { kind: 'lost_response' });
    await a.outbox.runNow();

    // Restore to the checkpoint, the delete fences included: only A's ledger still knows the clear.
    relay.restore(cp, { fencesLost: true });
    relay.vendorPost(AGENT_A, { body: 'n1 after the restore' });

    await sync(b);
    // B keeps what the restore left behind, marked "not in your account", and gets the new record.
    expect(shown(b, AGENT_A)).toEqual([['n1 after the restore', 0], ['m5 after the clear', 1]]);

    await sync(a);
    expect(localRows(a, threadId).find((r) => r.id === post.messageId)).toMatchObject({
      post_state: 'outcome_unknown', last_error: OUTCOME_UNKNOWN_POST_ERROR,
    });
    expect(a.store.listThreadDeleteLedgerRows(a.identity).find((r) => r.op_id === clear.opId)).toMatchObject({
      through_epoch: 1, through_seq: 5, sent_epoch: 2,
    });
    // The replay erased the restored join record, m1 and m2, and nothing written after the clear, though n1 reuses seq 4.
    expect(relay.records(AGENT_A).map((r) => [r.body, r.epoch, r.seq])).toEqual([['n1 after the restore', 2, 4]]);
    expect(onRelay(threadId)).toEqual([]);
    // The group's member join record (written at the create, before the checkpoint) survived the restore.
    expect(relay.records(threadId).map((r) => r.system?.code)).toEqual(['member_joined']);

    await sync(b, a);
    expect(shown(a, AGENT_A)).toEqual([['n1 after the restore', 0], ['m5 after the clear', 1]]);
    expect(shown(b, AGENT_A)).toEqual([['n1 after the restore', 0], ['m5 after the clear', 1]]);
    // Nothing was re-uploaded, and the attempted post was not re-sent on its own.
    expect(onRelay(AGENT_A)).toEqual(['n1 after the restore']);
    expect(onRelay(threadId)).toEqual([]);
    // Resend is explicit.
    await a.outbox.resend(post.messageId);
    await sync(a, b);
    expect(onRelay(threadId)).toEqual(['did it land?']);
    expect(localRows(b, threadId).filter((r) => r.record_kind !== 'system').map((r) => r.body)).toEqual(['did it land?']);
  });
});
