/**
 * HistoryPager against the in-memory thread store double: the newest page first for an opened thread (thread
 * sync then starts above it), older pages on demand, the held ranges, closed gaps with their reasons, coalescing,
 * and the identity and epoch checks.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { THREAD_RECORD_TTL_MS, type GetMessagesQuery, type SyncThreadQuery } from '../../../../../../shared/types/relayProtocol';
import { FakeThreadsRelay } from '../../connectors/bridge/__tests__/fakeThreadsRelay';
import { THREADS_ERROR_CODES as CODE, THREADS_ROUTE_NAMES as ROUTE } from '../../threadsContract';
import {
  AGENT_A,
  SharedClock,
  bodies,
  checked,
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
  m2 = makeMachine(relay, clock, { name: 'two', pagerSeedsSync: true });
  await registerAgents(relay, m1.device, [AGENT_A]);
});

afterEach(() => {
  for (const m of [m1, m2]) {
    m.feed.stop();
    m.raw.close();
  }
});

function vendorPosts(n: number, prefix = 'm'): void {
  for (let i = 1; i <= n; i++) relay.vendorPost(AGENT_A, { body: `${prefix}${i}` });
}

/** Bootstrap machine two and open the agent's home thread there. */
async function openOnTwo(): Promise<void> {
  m2.feed.start();
  await m2.feed.runNow();
  await m2.feed.noteThreadOpen(AGENT_A);
  await m2.feed.runNow();
}

const seqs = (m: Machine): number[] => localRows(m, AGENT_A).map((r) => r.seq ?? -1);

describe('HistoryPager', () => {
  it('opening a long thread fetches the newest page only; older pages come on demand', async () => {
    // The agent's join record (seq 1) and 119 messages (seqs 2 to 120).
    vendorPosts(119);
    const from = relay.requests.length;
    await openOnTwo();
    // Opening kicks a run (newest page, then sync above it); the explicit run after it reads the feed again.
    expect(routesSince(relay, m2.device.deviceId, from)).toEqual([
      ROUTE.getSnapshot, ROUTE.getEvents, ROUTE.getEvents, ROUTE.getMessages, ROUTE.syncThread, ROUTE.getEvents,
    ]);
    expect(seqs(m2)).toEqual(Array.from({ length: 50 }, (_, i) => 71 + i));
    expect(m2.pager.view(AGENT_A)).toEqual({ hasMore: true, earlierNotKept: false, ranges: [{ fromSeq: 71, toSeq: 120, kind: 'held', reason: null }] });

    // New records arrive through sync, above the newest page.
    vendorPosts(2, 'new');
    await m2.feed.runNow();
    expect(bodies(m2, AGENT_A).slice(-2)).toEqual(['new1', 'new2']);

    const first = await m2.pager.loadOlder(AGENT_A);
    expect(first).toMatchObject({ outcome: 'loaded', added: 50, view: { hasMore: true } });
    const second = await m2.pager.loadOlder(AGENT_A);
    expect(second).toMatchObject({ outcome: 'loaded', added: 20, view: { hasMore: false, earlierNotKept: false } });
    expect(seqs(m2)).toEqual(Array.from({ length: 121 }, (_, i) => i + 2));
    expect(m2.pager.view(AGENT_A).ranges).toEqual([{ fromSeq: 1, toSeq: 122, kind: 'held', reason: null }]);
    const from2 = relay.requests.length;
    expect((await m2.pager.loadOlder(AGENT_A)).outcome).toBe('complete');
    expect(routesSince(relay, m2.device.deviceId, from2)).toEqual([]);
  });

  it('reports closed gaps with their reasons: expired and unreadable (not kept), deleted (a clear)', async () => {
    // The agent's join record and two old messages (seqs 1 to 3) expire.
    vendorPosts(2, 'old');
    clock.advance(THREAD_RECORD_TTL_MS + 1);
    relay.sweep();
    vendorPosts(3, 'fresh');
    const unreadable = relay.records(AGENT_A).find((r) => r.body === 'fresh2')!;
    relay.markUnreadable(unreadable.recordId);
    await openOnTwo();
    expect(bodies(m2, AGENT_A)).toEqual(['fresh1', 'fresh3']);
    expect(m2.pager.view(AGENT_A)).toEqual({
      hasMore: false,
      earlierNotKept: true,
      ranges: [
        { fromSeq: 1, toSeq: 3, kind: 'gap', reason: 'expired' },
        { fromSeq: 4, toSeq: 4, kind: 'held', reason: null },
        { fromSeq: 5, toSeq: 5, kind: 'gap', reason: 'unreadable' },
        { fromSeq: 6, toSeq: 6, kind: 'held', reason: null },
      ],
    });

    // A clear on the other machine: the cleared part is a `deleted` gap, which is not "not kept".
    const m3 = makeMachine(relay, clock, { name: 'three', pagerSeedsSync: true });
    await m1.device.deleteThread(AGENT_A, { opId: op('clear') });
    vendorPosts(1, 'after');
    m3.feed.start();
    await m3.feed.runNow();
    await m3.feed.noteThreadOpen(AGENT_A);
    await m3.feed.runNow();
    expect(bodies(m3, AGENT_A)).toEqual(['after1']);
    const v = m3.pager.view(AGENT_A);
    expect(v.ranges).toEqual([
      { fromSeq: 1, toSeq: 6, kind: 'gap', reason: 'deleted' },
      { fromSeq: 7, toSeq: 7, kind: 'held', reason: null },
    ]);
    expect(v).toMatchObject({ hasMore: false, earlierNotKept: false });
    m3.feed.stop();
    m3.raw.close();
  });

  it('two concurrent requests for a thread send one', async () => {
    vendorPosts(80);
    await openOnTwo();
    const from = relay.requests.length;
    const [a, b] = await Promise.all([m2.pager.loadOlder(AGENT_A), m2.pager.loadOlder(AGENT_A)]);
    expect(a).toBe(b);
    expect(routesSince(relay, m2.device.deviceId, from)).toEqual([ROUTE.getMessages]);
  });

  it('asks below the held block that reaches the newest record, whatever else is held', async () => {
    // The agent's join record (seq 1) and 149 messages.
    vendorPosts(149);
    await openOnTwo();
    // A stray older page this machine holds, not joined to the newest block.
    const epoch = relay.epoch;
    const stray = await m2.device.getMessages(AGENT_A, { beforeSeq: 21, limit: 10 });
    expect((await m2.store.applyThreadHistoryPage(m2.identity, AGENT_A, stray, { epoch })).applied).toBe(true);
    const asked: GetMessagesQuery[] = [];
    const original = m2.device;
    m2.switcher.use(new Proxy(checked(original), {
      get(target, prop, receiver) {
        const v: unknown = Reflect.get(target, prop, receiver);
        if (prop === 'getMessages') {
          return (threadId: string, q: GetMessagesQuery, o: unknown) => {
            asked.push(q);
            return (v as (...a: unknown[]) => unknown)(threadId, q, o);
          };
        }
        return v;
      },
    }));
    await m2.pager.loadOlder(AGENT_A);
    expect(asked).toEqual([{ beforeSeq: 101, limit: 50 }]);
    expect(await m2.pager.loadOlder(AGENT_A)).toMatchObject({ outcome: 'loaded', view: { hasMore: false } });
    expect(asked[1]).toEqual({ beforeSeq: 51, limit: 50 });
    expect((await m2.pager.loadOlder(AGENT_A)).outcome).toBe('complete');
    expect(asked).toHaveLength(2);
    expect(seqs(m2)).toEqual(Array.from({ length: 149 }, (_, i) => i + 2));
  });

  it('paused with no request while signed out or killed; nothing applied after another account signed in', async () => {
    vendorPosts(80);
    await openOnTwo();
    const from = relay.requests.length;
    m2.device.signedIn = false;
    expect(await m2.pager.loadOlder(AGENT_A)).toEqual({ outcome: 'paused', reason: 'signed_out' });
    m2.device.signedIn = true;
    m2.env.killed = true;
    expect(await m2.pager.loadOlder(AGENT_A)).toEqual({ outcome: 'paused', reason: 'killed' });
    m2.env.killed = false;
    expect(routesSince(relay, m2.device.deviceId, from)).toEqual([]);

    const other = new FakeThreadsRelay({ accountId: 'acct_2' });
    const original = m2.device;
    m2.switcher.use(new Proxy(original, {
      get(target, prop, receiver) {
        if (prop === 'getMessages') {
          return async (...args: Parameters<typeof original.getMessages>) => {
            const out = await target.getMessages(...args);
            m2.switcher.use(checked(other.device()));
            return out;
          };
        }
        const v: unknown = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    }));
    const before = seqs(m2);
    expect(await m2.pager.loadOlder(AGENT_A)).toEqual({ outcome: 'paused', reason: 'identity_changed' });
    expect(seqs(m2)).toEqual(before);
  });

  it('a page asked under an older epoch writes nothing', async () => {
    vendorPosts(80);
    await openOnTwo();
    const original = m2.device;
    m2.switcher.use(new Proxy(original, {
      get(target, prop, receiver) {
        if (prop === 'getMessages') {
          return async (...args: Parameters<typeof original.getMessages>) => {
            const out = await target.getMessages(...args);
            relay.restore(relay.checkpoint());
            const stored = m2.store.getThreadsFeedState(m2.identity)!.cursor;
            await m2.store.applyThreadsSnapshot(m2.identity, await target.getSnapshot(), { cursor: stored });
            return out;
          };
        }
        const v: unknown = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    }));
    const before = seqs(m2);
    expect(await m2.pager.loadOlder(AGENT_A)).toEqual({ outcome: 'failed', code: 'fenced' });
    expect(seqs(m2)).toEqual(before);
  });

  it('an unknown or another account\'s thread is refused without a request', async () => {
    await openOnTwo();
    const from = relay.requests.length;
    expect(await m2.pager.loadOlder(`th_${'z'.repeat(26)}`)).toEqual({ outcome: 'failed', code: 'unknown_thread' });
    expect(routesSince(relay, m2.device.deviceId, from)).toEqual([]);
  });
});

describe('ThreadFeed with the pager: the newest page first', () => {
  /** Records the query of every thread sync machine two sends. */
  function recordSyncs(): SyncThreadQuery[] {
    const asked: SyncThreadQuery[] = [];
    const original = m2.device;
    m2.switcher.use(new Proxy(checked(original), {
      get(target, prop, receiver) {
        const v: unknown = Reflect.get(target, prop, receiver);
        if (prop === 'syncThread') {
          return (threadId: string, q: SyncThreadQuery, o: unknown) => {
            asked.push(q);
            return (v as (...a: unknown[]) => unknown)(threadId, q, o);
          };
        }
        return v;
      },
    }));
    return asked;
  }

  it('when the newest page fails, the thread is left for the next run instead of synced from its first record', async () => {
    vendorPosts(119);
    m2.feed.start();
    await m2.feed.runNow();
    const asked = recordSyncs();
    expect(await m2.store.markThreadOpened(AGENT_A)).toBe(true);
    for (const fault of [{ kind: 'network' } as const, { kind: 'error', code: CODE.rate_limited, retryAfterMs: 1_000 } as const]) {
      relay.inject({ route: ROUTE.getMessages, deviceId: m2.device.deviceId }, fault);
      const from = relay.requests.length;
      expect((await m2.feed.runNow()).outcome).toBe('synced');
      expect(routesSince(relay, m2.device.deviceId, from)).toEqual([ROUTE.getEvents, ROUTE.getMessages]);
      expect(asked).toEqual([]);
      expect(m2.store.getThreadRow(AGENT_A)?.synced_seq).toBe(0);
      expect(localRows(m2, AGENT_A)).toEqual([]);
    }

    // The next run asks for the newest page again; sync then starts above it.
    await m2.feed.runNow();
    expect(asked.map((q) => q.afterSeq)).toEqual([120]);
    expect(seqs(m2)).toEqual(Array.from({ length: 50 }, (_, i) => 71 + i));
  });

  it('a newest page fenced by an epoch change is not followed by a sync from the first record', async () => {
    vendorPosts(119);
    m2.feed.start();
    await m2.feed.runNow();
    expect(await m2.store.markThreadOpened(AGENT_A)).toBe(true);
    const asked: SyncThreadQuery[] = [];
    const original = m2.device;
    let restored = false;
    m2.switcher.use(new Proxy(original, {
      get(target, prop, receiver) {
        if (prop === 'getMessages') {
          return async (...args: Parameters<typeof original.getMessages>) => {
            const out = await target.getMessages(...args);
            if (!restored) {
              // A server restore lands, and its snapshot is applied, while the page is on its way.
              restored = true;
              relay.restore(relay.checkpoint());
              const stored = m2.store.getThreadsFeedState(m2.identity)!.cursor;
              await m2.store.applyThreadsSnapshot(m2.identity, await target.getSnapshot(), { cursor: stored });
            }
            return out;
          };
        }
        if (prop === 'syncThread') {
          return (...args: Parameters<typeof original.syncThread>) => {
            asked.push(args[1]);
            return target.syncThread(...args);
          };
        }
        const v: unknown = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    }));
    await m2.feed.runNow();
    expect(asked.filter((q) => q.afterSeq === 0)).toEqual([]);
    expect(localRows(m2, AGENT_A)).toEqual([]);
    await m2.feed.runNow();
    expect(asked.map((q) => q.afterSeq)).toEqual([120]);
    expect(seqs(m2)).toEqual(Array.from({ length: 50 }, (_, i) => 71 + i));
  });
});
