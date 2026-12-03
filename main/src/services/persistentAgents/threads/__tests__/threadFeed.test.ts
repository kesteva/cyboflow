/**
 * ThreadFeed against the in-memory thread store double, two machines on one account: bootstrap by snapshot,
 * the feed, resync and reset leading to a new snapshot, thread sync of opened threads, the identity and epoch
 * checks on every result, the pauses, and the cadence.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { THREADS_DOORBELL_POLL_MS, encodeFeedCursor } from '../../../../../../shared/types/relayProtocol';
import { FakeThreadsRelay } from '../../connectors/bridge/__tests__/fakeThreadsRelay';
import { THREADS_ROUTE_NAMES as ROUTE, type ThreadsTransport } from '../../threadsContract';
import {
  FEED_ACTIVE_POLL_MS,
  FEED_ACTIVE_WINDOW_MS,
  FEED_DISABLED_RECHECK_MS,
  FEED_IDLE_POLL_MAX_MS,
  ThreadFeed,
  threadNeedsSync,
} from '../threadFeed';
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
});

afterEach(() => {
  m1.feed.stop();
  m2.feed.stop();
  m1.raw.close();
  m2.raw.close();
});

async function userPost(body: string, threadId = AGENT_A, device: ThreadsTransport = m1.device): Promise<void> {
  await device.postMessage(threadId, { clientOpId: op('p'), body, mentions: [], ...expectation(relay) });
}

describe('ThreadFeed: bootstrap and feed', () => {
  it('a second machine bootstraps by snapshot, then syncs a thread once it is opened there', async () => {
    await userPost('hello');
    relay.vendorPost(AGENT_A, { body: 'hi back' });
    m2.feed.start();
    const from = relay.requests.length;
    const r = await m2.feed.runNow();
    expect(r).toEqual({ outcome: 'synced', changed: true, epochChanged: false });
    expect(routesSince(relay, m2.device.deviceId, from)).toEqual([ROUTE.getSnapshot, ROUTE.getEvents]);
    const fs = m2.store.getThreadsFeedState(m2.identity);
    expect(fs?.epoch).toBe(relay.epoch);
    expect(fs?.cursor).toBe(encodeFeedCursor({ epoch: relay.epoch, changeSeq: relay.changeSeq }));
    // Summaries only: a thread never opened here costs nothing but its summary (the agent's join record, then
    // the two messages).
    expect(m2.store.getThreadRow(AGENT_A)?.head_seq).toBe(3);
    expect(localRows(m2, AGENT_A)).toEqual([]);

    await m2.feed.noteThreadOpen(AGENT_A);
    await m2.feed.runNow();
    expect(bodies(m2, AGENT_A)).toEqual(['hello', 'hi back']);
    const rows = localRows(m2, AGENT_A);
    expect(rows.map((x) => [x.epoch, x.seq])).toEqual([[1, 2], [1, 3]]);
    // The user record's delivery came through thread sync.
    expect(m2.store.listThreadDeliveryRows([rows[0].record_id ?? '']).map((d) => d.agent_id)).toEqual([AGENT_A]);
    expect(threadNeedsSync(m2.store.getThreadRow(AGENT_A)!)).toBe(false);
    // The other agent's home thread was never opened: still nothing local.
    expect(localRows(m2, AGENT_B)).toEqual([]);
  });

  it('follows the feed: a head or deliveriesHead change on an opened thread triggers a sync', async () => {
    m2.feed.start();
    await m2.feed.runNow();
    await m2.feed.noteThreadOpen(AGENT_A);
    await m2.feed.runNow();
    relay.vendorPost(AGENT_A, { body: 'one' });
    let from = relay.requests.length;
    await m2.feed.runNow();
    expect(routesSince(relay, m2.device.deviceId, from)).toEqual([ROUTE.getEvents, ROUTE.syncThread]);
    expect(bodies(m2, AGENT_A)).toEqual(['one']);

    // A delivery change alone (the vendor picks up a user post) moves deliveriesHead.
    await userPost('to the agent');
    await m2.feed.runNow();
    const rec = localRows(m2, AGENT_A).find((x) => x.body === 'to the agent')!;
    relay.handOff();
    relay.vendorRead(AGENT_A);
    from = relay.requests.length;
    await m2.feed.runNow();
    expect(routesSince(relay, m2.device.deviceId, from)).toEqual([ROUTE.getEvents, ROUTE.syncThread]);
    expect(m2.store.listThreadDeliveryRows([rec.record_id ?? '']).map((d) => d.state)).toEqual(['picked_up']);

    // Nothing moved: one feed read, no sync.
    from = relay.requests.length;
    expect(await m2.feed.runNow()).toEqual({ outcome: 'synced', changed: false, epochChanged: false });
    expect(routesSince(relay, m2.device.deviceId, from)).toEqual([ROUTE.getEvents]);
  });

  it('a thread whose last delivery row was erased (a clear) syncs once and is not synced again on every run', async () => {
    m2.feed.start();
    await m2.feed.runNow();
    await m2.feed.noteThreadOpen(AGENT_A);
    await userPost('waiting for the agent');
    await m2.feed.runNow();
    expect(bodies(m2, AGENT_A)).toEqual(['waiting for the agent']);
    // The clear skips the waiting delivery (deliveriesHead moves) and then erases the record with its delivery.
    await m1.device.deleteThread(AGENT_A, { opId: op('clr') });
    relay.completeOperations();
    let from = relay.requests.length;
    await m2.feed.runNow();
    expect(routesSince(relay, m2.device.deviceId, from)).toContain(ROUTE.syncThread);
    expect(threadNeedsSync(m2.store.getThreadRow(AGENT_A)!)).toBe(false);
    for (let i = 0; i < 3; i++) {
      from = relay.requests.length;
      await m2.feed.runNow();
      expect(routesSince(relay, m2.device.deviceId, from)).toEqual([ROUTE.getEvents]);
    }
  });

  it('a feed cursor below the pruned floor gets resync and leads to a new snapshot in the same run', async () => {
    m2.feed.start();
    await m2.feed.runNow();
    await m2.feed.noteThreadOpen(AGENT_A);
    await m2.feed.runNow();
    m2.feed.stop();
    relay.vendorPost(AGENT_A, { body: 'while away' });
    await m1.device.createThread({ threadId: GROUP, clientOpId: op('ct'), title: 'Plan', memberAgentIds: [AGENT_A], ...expectation(relay) });
    await m1.device.deleteThread(GROUP, { opId: op('del') });
    relay.completeOperations();
    relay.pruneDeletions();

    m2.feed.start();
    const from = relay.requests.length;
    const r = await m2.feed.runNow();
    expect(r.outcome).toBe('synced');
    expect(routesSince(relay, m2.device.deviceId, from)).toEqual([ROUTE.getEvents, ROUTE.getSnapshot, ROUTE.getEvents, ROUTE.syncThread]);
    expect(bodies(m2, AGENT_A)).toEqual(['while away']);
    expect(m2.store.getThreadsFeedState(m2.identity)?.cursor).toBe(encodeFeedCursor({ epoch: relay.epoch, changeSeq: relay.changeSeq }));
  });

  it('a thread cleared on the other machine while this one was offline loses the cleared records only', async () => {
    m2.feed.start();
    await m2.feed.runNow();
    await m2.feed.noteThreadOpen(AGENT_A);
    relay.vendorPost(AGENT_A, { body: 'a' });
    relay.vendorPost(AGENT_A, { body: 'b' });
    await userPost('c');
    await m2.feed.runNow();
    expect(bodies(m2, AGENT_A)).toEqual(['a', 'b', 'c']);
    // A group thread with a post that machine two holds, deleted while machine two is offline.
    await m1.device.createThread({ threadId: GROUP, clientOpId: op('ct'), title: 'Plan', memberAgentIds: [AGENT_A, AGENT_B], ...expectation(relay) });
    await userPost('in the group', GROUP);
    await m2.feed.runNow();
    await m2.feed.noteThreadOpen(GROUP);
    await m2.feed.runNow();
    // The group arrives with one join record per member before its first message.
    expect(localRows(m2, GROUP).map((r) => [r.seq, r.record_kind, r.body])).toEqual([[1, 'system', ''], [2, 'system', ''], [3, 'message', 'in the group']]);

    m2.feed.stop();
    await m1.device.deleteThread(AGENT_A, { opId: op('clear') });
    await m1.device.deleteThread(GROUP, { opId: op('delete') });
    relay.completeOperations();
    relay.vendorPost(AGENT_A, { body: 'after the clear' });

    m2.feed.start();
    await m2.feed.runNow();
    expect(bodies(m2, AGENT_A)).toEqual(['after the clear']);
    expect(m2.store.getThreadRow(AGENT_A)?.cleared_through_seq).toBe(4);
    expect(m2.store.getThreadRow(GROUP)?.deleted_at).not.toBeNull();
    expect(localRows(m2, GROUP)).toEqual([]);
  });

  it('a server restore: the reset leads to a snapshot under the new epoch and records written after the restore point are marked', async () => {
    m2.feed.start();
    await m2.feed.runNow();
    await m2.feed.noteThreadOpen(AGENT_A);
    relay.vendorPost(AGENT_A, { body: 'kept' });
    await m2.feed.runNow();
    const cp = relay.checkpoint();
    relay.vendorPost(AGENT_A, { body: 'after the restore point' });
    await m2.feed.runNow();
    expect(bodies(m2, AGENT_A)).toEqual(['kept', 'after the restore point']);

    relay.restore(cp);
    relay.vendorPost(AGENT_A, { body: 'new epoch' });
    const from = relay.requests.length;
    const r = await m2.feed.runNow();
    expect(r).toEqual({ outcome: 'synced', changed: true, epochChanged: true });
    expect(routesSince(relay, m2.device.deviceId, from)).toEqual([ROUTE.getEvents, ROUTE.getSnapshot, ROUTE.getEvents, ROUTE.syncThread]);
    expect(m2.store.getThreadsFeedState(m2.identity)?.epoch).toBe(relay.epoch);
    const rows = localRows(m2, AGENT_A);
    expect(rows.map((x) => [x.body, x.epoch, x.seq, x.not_in_account])).toEqual([
      ['kept', 1, 2, 0],
      ['after the restore point', 1, 3, 1],
      ['new epoch', 2, 3, 0],
    ]);
  });
});

describe('ThreadFeed: identity, epoch and pauses', () => {
  it('drops a result that arrives after another account signed in, and leaves the first account alone', async () => {
    const other = new FakeThreadsRelay({ accountId: 'acct_2' });
    const otherDevice = other.device({ deviceId: 'dev_two_b' });
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const original = m2.device;
    const slow = new Proxy(original, {
      get(target, prop, receiver) {
        if (prop === 'getSnapshot') {
          return async (...args: Parameters<typeof original.getSnapshot>) => {
            const out = await target.getSnapshot(...args);
            await hold;
            return out;
          };
        }
        const v: unknown = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    m2.switcher.use(slow);
    m2.feed.start();
    const run = m2.feed.runNow();
    await Promise.resolve();
    m2.switcher.use(checked(otherDevice));
    release();
    expect(await run).toEqual({ outcome: 'paused', reason: 'identity_changed' });
    expect(m2.store.getThreadsFeedState(m2.identity)).toBeNull();

    // The next run serves the account now signed in.
    const r = await m2.feed.runNow();
    expect(r.outcome).toBe('synced');
    expect(m2.store.getThreadsFeedState({ origin: other.origin, accountId: 'acct_2' })?.epoch).toBe(1);
    expect(m2.store.getThreadsFeedState(m2.identity)).toBeNull();
    expect(m2.store.listThreadRows(m2.identity)).toEqual([]);
  });

  it('pins every call to the identity the run started under', async () => {
    m2.feed.start();
    await m2.feed.runNow();
    const seen: unknown[] = [];
    const original = m2.device;
    m2.switcher.use(new Proxy(original, {
      get(target, prop, receiver) {
        const v: unknown = Reflect.get(target, prop, receiver);
        if (typeof v !== 'function') return v;
        return (...args: unknown[]) => {
          seen.push(args[args.length - 1]);
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }));
    await m2.feed.runNow();
    const pinned = seen.filter((o) => typeof o === 'object' && o !== null && 'expectIdentity' in o);
    expect(pinned.length).toBeGreaterThan(0);
    for (const o of pinned) expect(o).toEqual({ expectIdentity: original.identity() });
  });

  it('paused with no request while signed out, killed, not running or the transport refuses', async () => {
    m2.feed.start();
    const from = relay.requests.length;
    m2.device.signedIn = false;
    expect(await m2.feed.runNow()).toEqual({ outcome: 'paused', reason: 'signed_out' });
    m2.device.signedIn = true;
    m2.env.killed = true;
    expect(await m2.feed.runNow()).toEqual({ outcome: 'paused', reason: 'killed' });
    m2.env.killed = false;
    m2.env.running = false;
    expect(await m2.feed.runNow()).toEqual({ outcome: 'paused', reason: 'not_running' });
    m2.env.running = true;
    m2.device.availabilityOverride = { state: 'locked', message: null, retryAt: null };
    expect(await m2.feed.runNow()).toEqual({ outcome: 'paused', reason: 'unavailable' });
    expect(routesSince(relay, m2.device.deviceId, from)).toEqual([]);
    expect(m2.store.getThreadsFeedState(m2.identity)).toBeNull();
    m2.feed.stop();
    expect(await m2.feed.runNow()).toEqual({ outcome: 'paused', reason: 'stopped' });
  });

  it('threads switched off on the server: paused, then only GET /state until they are back', async () => {
    m2.feed.start();
    await m2.feed.runNow();
    relay.threadsEnabled = false;
    let from = relay.requests.length;
    expect(await m2.feed.runNow()).toEqual({ outcome: 'paused', reason: 'threads_disabled' });
    expect(routesSince(relay, m2.device.deviceId, from)).toEqual([ROUTE.getEvents]);
    from = relay.requests.length;
    expect(await m2.feed.runNow()).toEqual({ outcome: 'paused', reason: 'threads_disabled' });
    expect(routesSince(relay, m2.device.deviceId, from)).toEqual([]);
    clock.advance(FEED_DISABLED_RECHECK_MS);
    expect(await m2.feed.runNow()).toEqual({ outcome: 'paused', reason: 'threads_disabled' });
    expect(routesSince(relay, m2.device.deviceId, from)).toEqual([ROUTE.getState]);
    relay.threadsEnabled = true;
    relay.vendorPost(AGENT_A, { body: 'back' });
    clock.advance(FEED_DISABLED_RECHECK_MS);
    from = relay.requests.length;
    expect((await m2.feed.runNow()).outcome).toBe('synced');
    expect(routesSince(relay, m2.device.deviceId, from)).toEqual([ROUTE.getState, ROUTE.getEvents]);
    expect(m2.store.getThreadRow(AGENT_A)?.head_seq).toBe(2);
  });

  it('a sync answer that arrives after the epoch changed writes nothing', async () => {
    m2.feed.start();
    await m2.feed.runNow();
    await m2.feed.noteThreadOpen(AGENT_A);
    // The agent's join record is synced first; only the later sync is held.
    await m2.feed.runNow();
    const syncedJoin = m2.store.getThreadRow(AGENT_A)?.synced_seq;
    relay.vendorPost(AGENT_A, { body: 'x' });
    let release: () => void = () => undefined;
    let held = 0;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const original = m2.device;
    m2.switcher.use(new Proxy(original, {
      get(target, prop, receiver) {
        if (prop === 'syncThread') {
          return async (...args: Parameters<typeof original.syncThread>) => {
            const out = await target.syncThread(...args);
            held += 1;
            await hold;
            return out;
          };
        }
        const v: unknown = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    }));
    const run = m2.feed.runNow();
    for (let i = 0; i < 50 && held === 0; i++) await Promise.resolve();
    expect(held).toBe(1);
    // Meanwhile a server restore, and a snapshot under the new epoch is applied.
    relay.restore(relay.checkpoint());
    const stored = m2.store.getThreadsFeedState(m2.identity)!.cursor;
    const snap = await original.getSnapshot();
    expect((await m2.store.applyThreadsSnapshot(m2.identity, snap, { cursor: stored })).applied).toBe(true);
    release();
    await run;
    expect(localRows(m2, AGENT_A)).toEqual([]);
    expect(m2.store.getThreadRow(AGENT_A)?.synced_seq).toBeLessThanOrEqual(syncedJoin ?? 0);
  });

  it('an unexpected failure is reported once and backs off', async () => {
    const broken = new Proxy(m2.device, {
      get(target, prop, receiver) {
        if (prop === 'getSnapshot') return () => Promise.reject(new TypeError('boom'));
        const v: unknown = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    m2.switcher.use(broken);
    m2.feed.start();
    expect(await m2.feed.runNow()).toEqual({ outcome: 'failed', code: 'unexpected' });
    expect(m2.seamErrors.map((e) => e.seam)).toEqual(['threads-feed']);
    expect(m2.feed._state().nextDueAt).toBe(clock.now().getTime() + FEED_IDLE_POLL_MAX_MS);
  });

  it('a ring at or below the stored cursor is ignored; a newer one reads the feed', async () => {
    m2.feed.start();
    await m2.feed.runNow();
    const kick = vi.spyOn(m2.feed, 'kick');
    m2.feed.noteRing({ v: 2, epoch: relay.epoch, seq: relay.changeSeq });
    expect(kick).not.toHaveBeenCalled();
    m2.feed.noteRing({ v: 2, epoch: relay.epoch, seq: relay.changeSeq + 1 });
    m2.feed.noteRing({ v: 2, epoch: relay.epoch + 1, seq: 0 });
    m2.feed.noteRing(null);
    expect(kick).toHaveBeenCalledTimes(3);
  });
});

describe('ThreadFeed: conditional commit of feed pages and snapshots', () => {
  /** Holds the first call of `route` after its answer arrived, until release() (nothing else is held). */
  function holdFirst(m: Machine, route: 'getEvents' | 'getSnapshot'): { held: () => number; release: () => void; asked: Array<string | null> } {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let held = 0;
    const asked: Array<string | null> = [];
    const original = m.device;
    m.switcher.use(new Proxy(checked(original), {
      get(target, prop, receiver) {
        const v: unknown = Reflect.get(target, prop, receiver);
        if (prop === 'getEvents' || prop === 'getSnapshot') {
          return async (...args: unknown[]) => {
            asked.push(prop === 'getEvents' ? (args[0] as { cursor: string }).cursor : null);
            const out: unknown = await (v as (...a: unknown[]) => Promise<unknown>)(...args);
            if (prop === route && held === 0) {
              held += 1;
              await gate;
            }
            return out;
          };
        }
        return v;
      },
    }));
    return { held: () => held, release, asked };
  }

  it('a feed page whose cursor moved while it was on its way writes nothing; the run reads on from the stored cursor', async () => {
    m2.feed.start();
    await m2.feed.runNow();
    const c0 = m2.store.getThreadsFeedState(m2.identity)!.cursor!;
    await m1.device.createThread({ threadId: GROUP, clientOpId: op('ct'), title: 'Plan', memberAgentIds: [AGENT_A], ...expectation(relay) });
    const h = holdFirst(m2, 'getEvents');
    const applies = vi.spyOn(m2.store, 'applyThreadsFeedPage');
    const run = m2.feed.runNow();
    for (let i = 0; i < 50 && h.held() === 0; i++) await Promise.resolve();
    expect(h.held()).toBe(1);

    // Meanwhile the same page is applied directly (another reader of this store), and the account moves on.
    const page = await m2.device.getEvents({ cursor: c0, limit: 100 });
    if ('resync' in page || 'reset' in page) throw new Error('expected a feed page');
    expect(await m2.store.applyThreadsFeedPage(m2.identity, page, { cursor: c0 })).toMatchObject({ applied: true });
    const c1 = m2.store.getThreadsFeedState(m2.identity)!.cursor!;
    expect(c1).not.toBe(c0);
    await m1.device.patchThread(GROUP, { clientOpId: op('pt'), title: 'Renamed', ...expectation(relay) });

    h.release();
    expect((await run).outcome).toBe('synced');
    // The held page was refused (nothing written); the next read started from the stored cursor, not from c0.
    const results = await Promise.all(applies.mock.results.map((r) => r.value as Promise<{ applied: boolean; reason?: string }>));
    expect(results[0]).toMatchObject({ applied: true }); // the direct apply
    expect(results[1]).toEqual({ applied: false, reason: 'fenced' }); // the held page
    expect(results.slice(2).every((r) => r.applied)).toBe(true);
    expect(h.asked).toEqual([c0, c1]);
    expect(m2.store.getThreadsFeedState(m2.identity)?.cursor).toBe(encodeFeedCursor({ epoch: relay.epoch, changeSeq: relay.changeSeq }));
    expect(m2.store.listThreadRows(m2.identity).filter((t) => t.id === GROUP).map((t) => t.title)).toEqual(['Renamed']);
  });

  it('a snapshot whose cursor moved while it was on its way writes nothing; the run goes on with the feed', async () => {
    relay.vendorPost(AGENT_A, { body: 'before' });
    const h = holdFirst(m2, 'getSnapshot');
    const applies = vi.spyOn(m2.store, 'applyThreadsSnapshot');
    m2.feed.start();
    const run = m2.feed.runNow();
    for (let i = 0; i < 50 && h.held() === 0; i++) await Promise.resolve();
    expect(h.held()).toBe(1);

    // Meanwhile a snapshot is applied directly, and the account moves on past it.
    const snap = await m2.device.getSnapshot();
    expect(await m2.store.applyThreadsSnapshot(m2.identity, snap, { cursor: null })).toMatchObject({ applied: true });
    const c1 = m2.store.getThreadsFeedState(m2.identity)!.cursor!;
    relay.vendorPost(AGENT_A, { body: 'after' });

    h.release();
    expect((await run).outcome).toBe('synced');
    const results = await Promise.all(applies.mock.results.map((r) => r.value as Promise<{ applied: boolean; reason?: string }>));
    expect(results).toEqual([expect.objectContaining({ applied: true }), { applied: false, reason: 'fenced' }]);
    // No second snapshot: the next iteration read the feed from the cursor the direct apply stored.
    expect(h.asked).toEqual([null, c1]);
    expect(m2.store.getThreadsFeedState(m2.identity)?.cursor).toBe(encodeFeedCursor({ epoch: relay.epoch, changeSeq: relay.changeSeq }));
    expect(m2.store.listThreadRows(m2.identity).filter((t) => t.id === AGENT_A).map((t) => t.head_seq)).toEqual([3]);
  });
});

describe('ThreadFeed: doorbell rings', () => {
  it('a ring from the other machine\'s post brings the feed forward; a ring it already has is ignored', async () => {
    m2.feed.start();
    await m2.feed.runNow();
    await m2.feed.noteThreadOpen(AGENT_A);
    await m2.feed.runNow();
    const off = relay.onDoorbell((f) => m2.feed.noteRing(f));
    let from = relay.requests.length;
    await userPost('from machine one');
    await m2.feed.runNow();
    expect(bodies(m2, AGENT_A)).toEqual(['from machine one']);
    expect(routesSince(relay, m2.device.deviceId, from).filter((r) => r === ROUTE.syncThread)).toHaveLength(1);
    from = relay.requests.length;
    m2.feed.noteRing({ v: 2, epoch: relay.epoch, seq: relay.changeSeq });
    await Promise.resolve();
    expect(routesSince(relay, m2.device.deviceId, from)).toEqual([]);
    off();
  });
});

describe('ThreadFeed: cadence', () => {
  let feed: ThreadFeed;
  let cm: Machine;
  let env: { running: boolean; killed: boolean; doorbellOpen: boolean };
  let reads: () => number;
  const asked = (): string[] => relay.requests.filter((r) => r.deviceId === cm.device.deviceId).map((r) => r.route);

  beforeEach(() => {
    vi.useFakeTimers({ now: relay.nowMs });
    const m = makeMachine(relay, clock, {
      name: 'cadence',
      feed: { now: () => new Date(Date.now()), setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t) },
    });
    cm = m;
    feed = m.feed;
    env = m.env;
    reads = () => relay.requests.filter((r) => r.deviceId === m.device.deviceId && (r.route === ROUTE.getEvents || r.route === ROUTE.getSnapshot)).length;
  });

  afterEach(() => {
    feed.stop();
    vi.useRealTimers();
  });

  it('reads every 5 s while active, then backs off 60, 120, 240, 300 s', async () => {
    feed.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads()).toBe(2); // snapshot, then the feed
    // The snapshot changed things: active for 10 minutes.
    await vi.advanceTimersByTimeAsync(FEED_ACTIVE_POLL_MS);
    expect(reads()).toBe(3);
    await vi.advanceTimersByTimeAsync(FEED_ACTIVE_WINDOW_MS);
    const atIdle = reads();
    const gaps: number[] = [];
    let last = Date.now();
    let seen = atIdle;
    while (gaps.length < 5) {
      await vi.advanceTimersByTimeAsync(1_000);
      if (reads() > seen) {
        seen = reads();
        gaps.push(Math.round((Date.now() - last) / 1_000) * 1_000);
        last = Date.now();
      }
    }
    expect(gaps.slice(1)).toEqual([120_000, 240_000, 300_000, 300_000]);
  });

  it('reads every 60 s while the doorbell socket is open', async () => {
    env.doorbellOpen = true;
    feed.start();
    await vi.advanceTimersByTimeAsync(1_000);
    const n = reads();
    await vi.advanceTimersByTimeAsync(THREADS_DOORBELL_POLL_MS - 1_000);
    expect(reads()).toBe(n);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads()).toBe(n + 1);
  });

  it('a kick during a run causes exactly one rerun', async () => {
    feed.start();
    await vi.advanceTimersByTimeAsync(1_000);
    const n = reads();
    const p = feed.runNow();
    feed.kick();
    feed.kick();
    await p;
    expect(reads()).toBe(n + 2);
  });

  it('signed out: no timer is armed and nothing is asked; the kick a sign-in brings arms the tick, a sign-out drops it', async () => {
    cm.device.signedIn = false;
    feed.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(feed._state().timer).toEqual({ kind: 'none' });
    expect(asked()).toEqual([]);

    // Signing in reaches the feed as a kick (the composition's availability hook).
    cm.device.signedIn = true;
    feed.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(asked()).toEqual([ROUTE.getSnapshot, ROUTE.getEvents]);
    expect(feed._state().timer).toEqual({ kind: 'periodic' });
    expect(vi.getTimerCount()).toBe(1);

    // Signed out again: the next due read finds nobody signed in and the tick is gone.
    cm.device.signedIn = false;
    await vi.advanceTimersByTimeAsync(FEED_ACTIVE_POLL_MS);
    expect(vi.getTimerCount()).toBe(0);
    const n = asked().length;
    await vi.advanceTimersByTimeAsync(FEED_IDLE_POLL_MAX_MS * 2);
    expect(asked()).toHaveLength(n);
  });

  it('the transport closed (locked): no timer until a kick finds it open again', async () => {
    cm.device.availabilityOverride = { state: 'locked', message: null, retryAt: null };
    feed.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(asked()).toEqual([]);
    cm.device.availabilityOverride = null;
    feed.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(asked()).toEqual([ROUTE.getSnapshot, ROUTE.getEvents]);
    expect(feed._state().timer).toEqual({ kind: 'periodic' });
  });

  it('the transport blocked until a known time: one wake-up then, not the tick', async () => {
    const until = Date.now() + 30_000;
    cm.device.availabilityOverride = { state: 'unavailable', message: null, retryAt: new Date(until).toISOString() };
    feed.start();
    expect(feed._state().timer).toEqual({ kind: 'at', atMs: until });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(asked()).toEqual([]);
    cm.device.availabilityOverride = null;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asked()).toEqual([ROUTE.getSnapshot, ROUTE.getEvents]);
    expect(feed._state().timer).toEqual({ kind: 'periodic' });
  });

  it('threads switched off on the server: the tick gives way to one wake-up at the next state check', async () => {
    feed.start();
    await vi.advanceTimersByTimeAsync(1_000);
    relay.threadsEnabled = false;
    await vi.advanceTimersByTimeAsync(FEED_ACTIVE_POLL_MS);
    expect(feed._state().lastResult).toEqual({ outcome: 'paused', reason: 'threads_disabled' });
    expect(feed._state().timer).toEqual({ kind: 'at', atMs: Date.now() + FEED_DISABLED_RECHECK_MS });
    expect(vi.getTimerCount()).toBe(1);
    const n = asked().length;
    await vi.advanceTimersByTimeAsync(FEED_DISABLED_RECHECK_MS - 1_000);
    expect(asked()).toHaveLength(n);
    relay.threadsEnabled = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asked().slice(n)[0]).toBe(ROUTE.getState);
    expect(asked().slice(n)).toContain(ROUTE.getEvents);
    expect(feed._state().timer).toEqual({ kind: 'periodic' });
  });

  it('threads switched off and the state check failing: the wake-up waits out the failure backoff, not the timer floor', async () => {
    feed.start();
    await vi.advanceTimersByTimeAsync(1_000);
    relay.threadsEnabled = false;
    await vi.advanceTimersByTimeAsync(FEED_ACTIVE_POLL_MS);
    expect(feed._state().lastResult).toEqual({ outcome: 'paused', reason: 'threads_disabled' });
    const states = (): number => asked().filter((r) => r === ROUTE.getState).length;
    const before = states();

    // Every state check from here fails at the network.
    relay.inject({ route: ROUTE.getState, deviceId: cm.device.deviceId, times: 10 }, { kind: 'network' });
    await vi.advanceTimersByTimeAsync(FEED_DISABLED_RECHECK_MS);
    expect(states()).toBe(before + 1);
    expect(feed._state().lastResult?.outcome).toBe('failed');
    const firstRetry = feed._state().nextDueAt;
    expect(firstRetry).toBeGreaterThan(Date.now() + 1_000);
    expect(feed._state().timer).toEqual({ kind: 'at', atMs: firstRetry });

    // Not one more check before the backoff has elapsed (the timer floor is 1 s).
    await vi.advanceTimersByTimeAsync(firstRetry - Date.now() - 1);
    expect(states()).toBe(before + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(states()).toBe(before + 2);

    // The next failure backs off again, and the wake-up follows it.
    const secondRetry = feed._state().nextDueAt;
    expect(secondRetry - Date.now()).toBeGreaterThan(1_000);
    expect(feed._state().timer).toEqual({ kind: 'at', atMs: secondRetry });
    await vi.advanceTimersByTimeAsync(secondRetry - Date.now() - 1);
    expect(states()).toBe(before + 2);
  });

  it('threads off in the store before any state check, which fails: no state check every second', async () => {
    feed.start();
    await vi.advanceTimersByTimeAsync(1_000);
    relay.threadsEnabled = false;
    await vi.advanceTimersByTimeAsync(FEED_ACTIVE_POLL_MS);
    expect(feed._state().lastResult).toEqual({ outcome: 'paused', reason: 'threads_disabled' });
    // An app restart: a new feed over the same store has no recheck time in memory, only the stored row saying off.
    feed.stop();
    const restarted = new ThreadFeed({
      store: cm.store,
      transport: cm.switcher.transport,
      isRunning: () => env.running,
      isThreadsKilled: () => env.killed,
      now: () => new Date(Date.now()),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (t) => clearInterval(t),
      logger: cm.logger,
      captureSeamError: () => undefined,
    });
    try {
      const states = (): number => asked().filter((r) => r === ROUTE.getState).length;
      const before = states();
      relay.inject({ route: ROUTE.getState, deviceId: cm.device.deviceId, times: 10 }, { kind: 'network' });
      restarted.start();
      expect(restarted._state().timer).toEqual({ kind: 'at', atMs: Date.now() });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(states()).toBe(before + 1);
      expect(restarted._state().lastResult?.outcome).toBe('failed');
      const retry = restarted._state().nextDueAt;
      expect(retry).toBeGreaterThan(Date.now() + 1_000);
      expect(restarted._state().timer).toEqual({ kind: 'at', atMs: retry });
      await vi.advanceTimersByTimeAsync(retry - Date.now() - 1);
      expect(states()).toBe(before + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(states()).toBe(before + 2);
    } finally {
      restarted.stop();
    }
  });

  it('stop() leaves no timers', async () => {
    feed.start();
    await vi.advanceTimersByTimeAsync(3_000);
    feed.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
