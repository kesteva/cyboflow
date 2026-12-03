/**
 * PostOutbox against the in-memory thread store double, two machines on one account: pending row then the
 * idempotent post, retries with the same clientOpId (a lost response among them), terminal failures that keep
 * the text, the history generation and epoch on every post (409 refresh), the server-restore rule for attempted
 * posts, and never sending under another account.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { THREAD_BAND_PENDING, THREAD_BAND_SEQUENCED } from '../../../../../../shared/types/persistentAgents';
import { FakeThreadsRelay } from '../../connectors/bridge/__tests__/fakeThreadsRelay';
import { THREADS_ERROR_CODES as CODE, THREADS_ROUTE_NAMES as ROUTE } from '../../threadsContract';
import { POST_FAILURE_COPY, POST_LEASE_MS, POST_SWEEP_MS } from '../postOutbox';
import { OUTCOME_UNKNOWN_POST_ERROR } from '../../../../orchestrator/persistentAgents/store/postWrites';
import {
  AGENT_A,
  AGENT_B,
  GROUP,
  SharedClock,
  bodies,
  checked,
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
let m1: Machine;
let m2: Machine;

beforeEach(async () => {
  relay = new FakeThreadsRelay();
  clock = new SharedClock(relay);
  m1 = makeMachine(relay, clock, { name: 'one' });
  m2 = makeMachine(relay, clock, { name: 'two' });
  await registerAgents(relay, m1.device, [AGENT_A, AGENT_B]);
  for (const m of [m1, m2]) {
    m.feed.start();
    m.outbox.start();
    await m.feed.runNow();
    await m.feed.noteThreadOpen(AGENT_A);
  }
});

afterEach(() => {
  for (const m of [m1, m2]) {
    m.feed.stop();
    m.outbox.stop();
    m.raw.close();
  }
});

const userRecords = (threadId: string): string[] =>
  relay.records(threadId).filter((r) => r.sender.kind === 'user').map((r) => r.body);

async function enqueue(m: Machine, body: string, threadId = AGENT_A): Promise<string> {
  return (await m.store.enqueueThreadPost(m.identity, threadId, { body })).messageId;
}

describe('PostOutbox: posting', () => {
  it('sends a pending post once and promotes it in place; the other machine gets it through sync', async () => {
    const id = await enqueue(m1, 'hello');
    expect(localRows(m1, AGENT_A)[0]).toMatchObject({ id, band: THREAD_BAND_PENDING, post_state: 'pending' });
    const r = await m1.outbox.runNow();
    expect(r).toEqual({ outcome: 'idle', sent: 1 });
    const row = localRows(m1, AGENT_A)[0];
    expect(row).toMatchObject({ id, band: THREAD_BAND_SEQUENCED, post_state: 'posted', seq: 2, epoch: 1 });
    expect(userRecords(AGENT_A)).toEqual(['hello']);
    await m2.feed.runNow();
    expect(bodies(m2, AGENT_A)).toEqual(['hello']);
    expect(localRows(m2, AGENT_A)[0].client_op_id).toBe(row.client_op_id);
  });

  it('a lost post response: the retry reuses the clientOpId and the relay keeps one record', async () => {
    const id = await enqueue(m1, 'once');
    relay.inject({ route: ROUTE.postMessage, deviceId: m1.device.deviceId }, { kind: 'lost_response' });
    expect(await m1.outbox.runNow()).toEqual({ outcome: 'waiting', sent: 0 });
    expect(userRecords(AGENT_A)).toEqual(['once']);
    const pending = localRows(m1, AGENT_A)[0];
    expect(pending).toMatchObject({ id, band: THREAD_BAND_PENDING, post_state: 'pending', post_attempts: 1, attempted_epoch: 1 });
    expect(pending.last_error).toBe(POST_FAILURE_COPY.waiting);
    // Not before its backoff.
    expect(await m1.outbox.runNow()).toEqual({ outcome: 'idle', sent: 0 });
    clock.advance(5_000);
    expect(await m1.outbox.runNow()).toEqual({ outcome: 'idle', sent: 1 });
    expect(userRecords(AGENT_A)).toEqual(['once']);
    expect(localRows(m1, AGENT_A)).toHaveLength(1);
    expect(localRows(m1, AGENT_A)[0]).toMatchObject({ id, band: THREAD_BAND_SEQUENCED, post_state: 'posted' });
  });

  it('a lost post response whose record expired before the retry: settled as sent, never failed or offered Resend', async () => {
    const id = await enqueue(m1, 'read already');
    relay.inject({ route: ROUTE.postMessage, deviceId: m1.device.deviceId }, { kind: 'lost_response' });
    expect(await m1.outbox.runNow()).toEqual({ outcome: 'waiting', sent: 0 });
    expect(userRecords(AGENT_A)).toEqual(['read already']);
    // The machine sleeps past the record's 7-day expiry: the relay no longer serves it, so the repeat is refused.
    clock.advance(8 * 24 * 60 * 60_000);
    expect(await m1.outbox.runNow()).toEqual({ outcome: 'idle', sent: 1 });
    expect(relay.requests.filter((r) => r.route === ROUTE.postMessage).map((r) => r.outcome).slice(-1)).not.toEqual(['ok']);
    const row = localRows(m1, AGENT_A).find((r) => r.id === id)!;
    expect(row).toMatchObject({ band: THREAD_BAND_PENDING, post_state: 'posted', last_error: null, next_attempt_at: null });
    await expect(m1.store.resendThreadPost(m1.identity, id)).rejects.toThrow();
    // Nothing is sent again, and the relay still holds the one write.
    expect(await m1.outbox.runNow()).toEqual({ outcome: 'idle', sent: 0 });
    expect(relay.records(AGENT_A).filter((r) => r.sender.kind === 'user')).toHaveLength(1);
  });

  it('sends a thread\'s posts in insert order, one at a time', async () => {
    await enqueue(m1, 'first');
    await enqueue(m1, 'second');
    await enqueue(m1, 'third');
    relay.inject({ route: ROUTE.postMessage }, { kind: 'network' });
    await m1.outbox.runNow();
    expect(userRecords(AGENT_A)).toEqual([]);
    clock.advance(5_000);
    expect((await m1.outbox.runNow()).sent).toBe(3);
    expect(userRecords(AGENT_A)).toEqual(['first', 'second', 'third']);
    expect(bodies(m1, AGENT_A)).toEqual(['first', 'second', 'third']);
  });

  it('a 409 stale_generation is answered by refreshing the generation and sending again', async () => {
    await m2.device.deleteHistory({ opId: op('dh') });
    await enqueue(m1, 'after a history delete');
    const from = relay.requests.length;
    expect((await m1.outbox.runNow()).sent).toBe(1);
    const posts = relay.requests.slice(from).filter((r) => r.route === ROUTE.postMessage).map((r) => r.outcome);
    expect(posts).toEqual([CODE.stale_generation, 'ok']);
    expect(userRecords(AGENT_A)).toEqual(['after a history delete']);
  });

  it('terminal failures keep the text and the reason, frozen where the post was', async () => {
    await m1.device.createThread({ threadId: GROUP, clientOpId: op('ct'), title: 'Plan', memberAgentIds: [AGENT_A], ...expectation(relay) });
    await m1.feed.runNow();
    const deleted = await enqueue(m1, 'to a thread deleted elsewhere', GROUP);
    await m2.device.deleteThread(GROUP, { opId: op('del') });
    await m1.outbox.runNow();
    const invalid = await enqueue(m1, 'refused');
    relay.inject({ route: ROUTE.postMessage }, { kind: 'error', code: CODE.invalid_mention, details: { agentIds: [] } });
    await m1.outbox.runNow();
    const byId = new Map(m1.store.getThreadMessagePage(GROUP, null, 10).rows.concat(m1.store.getThreadMessagePage(AGENT_A, null, 10).rows)
      .map((r) => [r.row.id, r.row]));
    const states = [byId.get(deleted), byId.get(invalid)].map((r) => [r?.post_state, r?.last_error, r?.body]);
    expect(states).toContainEqual(['failed', POST_FAILURE_COPY.invalid, 'refused']);
    expect(states).toContainEqual(['failed', POST_FAILURE_COPY.deleted, 'to a thread deleted elsewhere']);
    // Frozen right after the newest record this machine held then: the agent's join record.
    expect(byId.get(invalid)?.frozen_after_seq).toBe(1);
    // Resend makes it pending again with the same clientOpId.
    await m1.outbox.resend(invalid);
    await m1.outbox.runNow();
    expect(userRecords(AGENT_A)).toEqual(['refused']);
  });

  it('threads switched off on the server: the post stays pending and nothing more is tried until later', async () => {
    await enqueue(m1, 'later');
    relay.threadsEnabled = false;
    expect(await m1.outbox.runNow()).toEqual({ outcome: 'waiting', sent: 0 });
    const from = relay.requests.length;
    expect(await m1.outbox.runNow()).toEqual({ outcome: 'paused', reason: 'threads_disabled', sent: 0 });
    expect(routesSince(relay, m1.device.deviceId, from)).toEqual([]);
    expect(localRows(m1, AGENT_A)[0]).toMatchObject({ post_state: 'pending', last_error: POST_FAILURE_COPY.disabled });
    relay.threadsEnabled = true;
    clock.advance(5 * 60_000);
    expect((await m1.outbox.runNow()).sent).toBe(1);
  });

  it('paused with nothing claimed while killed, signed out, or before the feed set the epoch', async () => {
    const m3 = makeMachine(relay, clock, { name: 'three' });
    m3.outbox.start();
    expect(await m3.outbox.runNow()).toEqual({ outcome: 'paused', reason: 'no_epoch', sent: 0 });
    m3.outbox.stop();
    m3.raw.close();
    await enqueue(m1, 'held back');
    m1.env.killed = true;
    expect((await m1.outbox.runNow())).toEqual({ outcome: 'paused', reason: 'killed', sent: 0 });
    m1.env.killed = false;
    m1.device.signedIn = false;
    expect((await m1.outbox.runNow())).toEqual({ outcome: 'paused', reason: 'signed_out', sent: 0 });
    expect(localRows(m1, AGENT_A)[0].post_attempts).toBe(0);
  });
});

describe('PostOutbox: sweep', () => {
  it('runs only when this account has posts waiting', async () => {
    const kick = vi.spyOn(m1.outbox, 'kick');
    m1.outbox.sweep();
    expect(kick).not.toHaveBeenCalled();
    expect(m1.store.hasPendingThreadPosts(m1.identity)).toBe(false);
    await enqueue(m1, 'waiting');
    expect(m1.store.hasPendingThreadPosts(m1.identity)).toBe(true);
    expect(m1.store.hasPendingThreadPosts({ origin: m1.identity.origin, accountId: 'acct_2' })).toBe(false);
    m1.outbox.sweep();
    expect(kick).toHaveBeenCalledTimes(1);
    m1.env.killed = true;
    m1.outbox.sweep();
    expect(kick).toHaveBeenCalledTimes(1);
  });
});

describe('PostOutbox: timers', () => {
  beforeEach(() => { vi.useFakeTimers({ now: relay.nowMs }); });
  afterEach(() => { vi.useRealTimers(); });

  it('signed out: no sweep timer and no request; a kick after sign-in arms it; threads off on the server drop it again', async () => {
    const m = makeMachine(relay, clock, {
      name: 'timers', outbox: { setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t) },
    });
    try {
      m.device.signedIn = false;
      m.outbox.start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(m.outbox._timer()).toEqual({ kind: 'none' });
      expect(routesSince(relay, m.device.deviceId, 0)).toEqual([]);

      // The sign-in reaches the outbox as a kick (the composition's availability hook).
      m.device.signedIn = true;
      await m.outbox.runNow();
      expect(m.outbox._timer()).toEqual({ kind: 'periodic' });
      expect(vi.getTimerCount()).toBe(1);

      // Threads switched off on the server, as the feed records it (the feed does not kick the outbox, and nothing
      // is pending): the next sweep finds it and drops itself.
      m.feed.start();
      await m.feed.runNow();
      relay.threadsEnabled = false;
      await m.feed.runNow();
      expect(m.store.getThreadsFeedState(m.identity)?.threads_enabled).toBe(0);
      expect(m.outbox._timer()).toEqual({ kind: 'periodic' });
      const before = routesSince(relay, m.device.deviceId, 0).length;
      await vi.advanceTimersByTimeAsync(POST_SWEEP_MS);
      expect(m.outbox._timer()).toEqual({ kind: 'none' });
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(10 * POST_SWEEP_MS);
      expect(routesSince(relay, m.device.deviceId, 0)).toHaveLength(before);
    } finally {
      m.feed.stop();
      m.outbox.stop();
      m.raw.close();
    }
  });

  it('the kill switch set at runtime with nothing pending: the next sweep drops itself; a kick after it is cleared re-arms', async () => {
    const m = makeMachine(relay, clock, {
      name: 'killed', outbox: { setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t) },
    });
    try {
      m.feed.start();
      await m.feed.runNow();
      m.outbox.start();
      expect(m.outbox._timer()).toEqual({ kind: 'periodic' });
      expect(vi.getTimerCount()).toBe(1);
      m.env.killed = true;
      await vi.advanceTimersByTimeAsync(POST_SWEEP_MS);
      expect(m.outbox._timer()).toEqual({ kind: 'none' });
      expect(vi.getTimerCount()).toBe(0);
      m.env.killed = false;
      await m.outbox.runNow();
      expect(m.outbox._timer()).toEqual({ kind: 'periodic' });
    } finally {
      m.feed.stop();
      m.outbox.stop();
      m.raw.close();
    }
  });
});

describe('PostOutbox: accounts', () => {
  it('never sends a post under another account; it waits and goes out once its account is back', async () => {
    const other = new FakeThreadsRelay({ accountId: 'acct_2', nowMs: relay.nowMs });
    const otherDevice = checked(other.device({ deviceId: 'dev_one_b' }));
    await enqueue(m1, 'account one only');
    m1.switcher.use(otherDevice);
    await m1.feed.runNow(); // account two's snapshot: it has an epoch to claim under
    expect(await m1.outbox.runNow()).toEqual({ outcome: 'idle', sent: 0 });
    expect(other.requests.filter((r) => r.route === ROUTE.postMessage)).toEqual([]);
    expect(relay.requests.filter((r) => r.route === ROUTE.postMessage)).toEqual([]);
    expect(localRows(m1, AGENT_A)[0]).toMatchObject({ post_state: 'pending', post_attempts: 0 });
    m1.switcher.use(checked(m1.device));
    expect((await m1.outbox.runNow()).sent).toBe(1);
    expect(userRecords(AGENT_A)).toEqual(['account one only']);
  });

  it('an answer that comes back after another account signed in is not applied; the post is sent again later', async () => {
    const other = new FakeThreadsRelay({ accountId: 'acct_2' });
    const id = await enqueue(m1, 'in flight');
    const original = m1.device;
    m1.switcher.use(new Proxy(original, {
      get(target, prop, receiver) {
        if (prop === 'postMessage') {
          return async (...args: Parameters<typeof original.postMessage>) => {
            const out = await target.postMessage(...args);
            m1.switcher.use(checked(other.device({ deviceId: 'dev_one_b' })));
            return out;
          };
        }
        const v: unknown = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    }));
    expect(await m1.outbox.runNow()).toEqual({ outcome: 'paused', reason: 'identity_changed', sent: 0 });
    expect(localRows(m1, AGENT_A)[0]).toMatchObject({ id, band: THREAD_BAND_PENDING, post_state: 'pending' });
    m1.switcher.use(checked(original));
    clock.advance(POST_LEASE_MS);
    expect((await m1.outbox.runNow()).sent).toBe(1);
    expect(userRecords(AGENT_A)).toEqual(['in flight']);
    expect(localRows(m1, AGENT_A)[0]).toMatchObject({ id, band: THREAD_BAND_SEQUENCED });
  });
});

describe('PostOutbox: server restore', () => {
  it('an attempted post becomes outcome unknown after a restore, is never re-sent on its own, and Resend sends it', async () => {
    relay.vendorPost(AGENT_A, { body: 'before' });
    await m1.feed.runNow();
    const cp = relay.checkpoint();
    // Records written after the restore point, held on this machine.
    relay.vendorPost(AGENT_A, { body: 'left behind' });
    await m1.feed.runNow();
    // A post whose answer was lost: the relay stored it after the restore point; this machine never learned it.
    const id = await enqueue(m1, 'lost answer');
    relay.inject({ route: ROUTE.postMessage, deviceId: m1.device.deviceId }, { kind: 'lost_response' });
    await m1.outbox.runNow();
    expect(userRecords(AGENT_A)).toEqual(['lost answer']);
    expect(localRows(m1, AGENT_A).find((r) => r.id === id)).toMatchObject({ post_state: 'pending', attempted_epoch: 1 });

    relay.restore(cp);
    expect(userRecords(AGENT_A)).toEqual([]);
    clock.advance(60_000);
    const before = relay.requests.length;
    const feed = await m1.feed.runNow();
    expect(feed).toMatchObject({ outcome: 'synced', epochChanged: true });
    expect(await m1.outbox.runNow()).toEqual({ outcome: 'idle', sent: 0 });
    expect(routesSince(relay, m1.device.deviceId, before)).not.toContain(ROUTE.postMessage);
    const rows = localRows(m1, AGENT_A);
    expect(rows.map((r) => [r.body, r.not_in_account, r.post_state])).toEqual([
      ['before', 0, null],
      ['left behind', 1, null],
      ['lost answer', 0, 'outcome_unknown'],
    ]);
    expect(rows[2]).toMatchObject({ id, last_error: OUTCOME_UNKNOWN_POST_ERROR });
    // Further runs leave it alone.
    clock.advance(POST_LEASE_MS);
    await m1.outbox.runNow();
    expect(userRecords(AGENT_A)).toEqual([]);

    await m1.outbox.resend(id);
    await m1.outbox.runNow();
    expect(userRecords(AGENT_A)).toEqual(['lost answer']);
    expect(localRows(m1, AGENT_A).find((r) => r.id === id)).toMatchObject({ band: THREAD_BAND_SEQUENCED, epoch: relay.epoch });
  });

  it('a post answer that arrives after the epoch changed is not applied; the post becomes outcome unknown and is not re-sent', async () => {
    const id = await enqueue(m1, 'answered across a restore');
    const cp = relay.checkpoint();
    const original = m1.device;
    m1.switcher.use(new Proxy(checked(original), {
      get(target, prop, receiver) {
        const v: unknown = Reflect.get(target, prop, receiver);
        if (prop === 'postMessage') {
          return async (...args: unknown[]) => {
            const out: unknown = await (v as (...a: unknown[]) => Promise<unknown>)(...args);
            // While the answer is on its way: a server restore, and this machine takes in its snapshot.
            relay.restore(cp);
            const stored = m1.store.getThreadsFeedState(m1.identity)!.cursor;
            expect((await m1.store.applyThreadsSnapshot(m1.identity, await original.getSnapshot(), { cursor: stored })).applied).toBe(true);
            return out;
          };
        }
        return v;
      },
    }));
    // What each claim found. The new epoch's snapshot stops the post (outcome unknown) before its answer is settled,
    // so the late answer writes nothing (stale) and there is nothing left to claim.
    const atClaim: Array<{ state: string | null; attemptedEpoch: number | null; storedEpoch: number | null }> = [];
    const claim = m1.store.claimThreadPost.bind(m1.store);
    vi.spyOn(m1.store, 'claimThreadPost').mockImplementation((identity, opts) => {
      const row = localRows(m1, AGENT_A).find((r) => r.id === id);
      atClaim.push({
        state: row?.post_state ?? null, attemptedEpoch: row?.attempted_epoch ?? null,
        storedEpoch: m1.store.getThreadsFeedState(m1.identity)?.epoch ?? null,
      });
      return claim(identity, opts);
    });
    const settles = vi.spyOn(m1.store, 'settleThreadPost');

    expect(await m1.outbox.runNow()).toEqual({ outcome: 'idle', sent: 0 });
    expect(await settles.mock.results[0].value).toBe('stale');
    expect(atClaim).toEqual([{ state: 'pending', attemptedEpoch: null, storedEpoch: 1 }]);
    expect(relay.epoch).toBe(2);
    expect(localRows(m1, AGENT_A).find((r) => r.id === id)).toMatchObject({
      band: THREAD_BAND_PENDING, post_state: 'outcome_unknown', last_error: OUTCOME_UNKNOWN_POST_ERROR,
    });
    clock.advance(POST_LEASE_MS);
    await m1.outbox.runNow();
    expect(relay.requests.filter((r) => r.route === ROUTE.postMessage)).toHaveLength(1);
    expect(userRecords(AGENT_A)).toEqual([]);
  });

  it('a 409 stale_epoch: the post waits for the feed and is not re-sent across the epoch', async () => {
    const id = await enqueue(m1, 'during a restore');
    relay.restore(relay.checkpoint());
    const r = await m1.outbox.runNow();
    expect(r).toEqual({ outcome: 'waiting', sent: 0 });
    expect(relay.requests.filter((x) => x.route === ROUTE.postMessage).map((x) => x.outcome)).toEqual([CODE.stale_epoch]);
    await m1.feed.runNow();
    expect(m1.store.getThreadsFeedState(m1.identity)?.epoch).toBe(relay.epoch);
    await m1.outbox.runNow();
    expect(localRows(m1, AGENT_A).find((x) => x.id === id)?.post_state).toBe('outcome_unknown');
    expect(relay.requests.filter((x) => x.route === ROUTE.postMessage)).toHaveLength(1);
  });
});
