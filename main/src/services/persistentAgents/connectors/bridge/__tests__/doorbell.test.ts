import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { THREADS_API_BASE, type RelayThreadsDoorbellFrame } from '../../../../../../../shared/types/relayProtocol';
import { account } from '../../../../../orchestrator/persistentAgents/__tests__/threadWireFixtures';
import type { ConnectorWiringContext } from '../../../connectorContract';
import { ThreadsTransportError, type ThreadsTransport } from '../../../threadsContract';
import { DOORBELL_DISABLE_MS, DOORBELL_THREADS_OFF_RECHECK_MS } from '../constants';
import { probeThreadsSocket, threadsDoorbellUrl } from '../doorbell';
import type { DoorbellSocketFactory } from '../doorbellSocket';
import { FakeCloud, fakeDevice } from './fakeCloud';
import { setupBridge, type BridgeHarness, type HarnessOptions } from './fakeCore';
import { FakeRelay } from './fakeRelay';
import { FakeWebSocket } from './fakeWebSocket';

let h: BridgeHarness;
let rings: Array<RelayThreadsDoorbellFrame | null>;
let wanted: boolean;
/** What the thread API's GET /state answers ('missing': a relay without the thread API; 'revoked': a 401). */
let v2State: { threadsEnabled: boolean } | 'missing' | 'revoked';
let v2Paths: string[];

/** A Bridge whose thread wiring wants the account-wide socket (`wanted`), with the thread API's GET /state routed. */
function harness(o: HarnessOptions = {}): BridgeHarness {
  FakeWebSocket.reset();
  const relay = o.relay ?? new FakeRelay();
  v2State = { threadsEnabled: true };
  v2Paths = [];
  const factory: DoorbellSocketFactory = (url, headers) => {
    const s = new FakeWebSocket(url, headers);
    relay.attachSocket(s);
    return s;
  };
  const routed = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname.startsWith(`${THREADS_API_BASE}/`)) {
      v2Paths.push(url.pathname);
      const json = { 'content-type': 'application/json' };
      if (v2State === 'missing') return Promise.resolve(new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: json }));
      if (v2State === 'revoked') return Promise.resolve(new Response(JSON.stringify({ error: 'device_revoked' }), { status: 401, headers: json }));
      return Promise.resolve(new Response(JSON.stringify(account({ threadsEnabled: v2State.threadsEnabled })), { status: 200, headers: json }));
    }
    return relay.fetch(input, init);
  }) as typeof fetch;
  h = setupBridge({ createWebSocket: factory, fetch: routed, ...o, relay });
  rings = [];
  wanted = true;
  const ctx: ConnectorWiringContext = h.core;
  ctx.threadsDoorbell = { wanted: () => wanted, onRing: (f) => { rings.push(f); } };
  return h;
}

/** Let the start delay elapse and open the socket. */
async function open(): Promise<FakeWebSocket> {
  await vi.advanceTimersByTimeAsync(15_000);
  const s = FakeWebSocket.last();
  s.serverOpen();
  return s;
}

/** Three upgrades that fail while GET /state answers: no socket for DOORBELL_DISABLE_MS. */
async function failThreeTimes(): Promise<void> {
  await vi.advanceTimersByTimeAsync(15_000);
  FakeWebSocket.last().failUpgrade();
  await vi.advanceTimersByTimeAsync(2_000);
  FakeWebSocket.last().failUpgrade();
  await vi.advanceTimersByTimeAsync(4_000);
  FakeWebSocket.last().failUpgrade();
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  h?.bridge.dispose();
  vi.useRealTimers();
});

describe('Doorbell: the account-wide thread socket', () => {
  it('opens only while the thread wiring wants it, with or without Bridge connections; closes when it no longer does', async () => {
    harness();
    wanted = false;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(h.bridge.doorbell.state()).toBe('off');
    wanted = true;
    h.bridge.doorbell.reconcile();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(h.bridge.doorbell.state()).toBe('connecting');
    const s = FakeWebSocket.last();
    s.serverOpen();
    expect(h.bridge.doorbell.state()).toBe('open');
    expect(h.bridge.runtime.status()).toEqual({ state: 'ready', doorbell: 'open' });
    wanted = false;
    h.bridge.doorbell.reconcile();
    expect(s.closedWith?.code).toBe(1000);
    expect(h.bridge.doorbell.state()).toBe('off');
  });

  it('url and headers: the thread path with protocol 2; the open is a sweep for the feed', async () => {
    harness();
    await vi.advanceTimersByTimeAsync(15_000);
    const s = FakeWebSocket.last();
    expect(s.url).toBe('wss://cloud.test/bridge/v2/doorbell');
    expect(s.headers).toEqual({
      Authorization: `Bearer ${h.cloud.token}`, 'Cyboflow-Relay-Protocol': '2', 'Cyboflow-App-Version': '9.9.9-test',
    });
    expect(threadsDoorbellUrl('http://localhost:8787')).toBe('ws://localhost:8787/bridge/v2/doorbell');
    expect(threadsDoorbellUrl('http://example.com')).toBeNull();
    expect(h.bridge.doorbell.threadsOpen()).toBe(false);
    s.serverOpen();
    expect(h.bridge.doorbell.threadsOpen()).toBe(true);
    expect(rings).toEqual([null]);
  });

  it('a thread frame reaches the feed once; malformed ones and connection frames are ignored', async () => {
    harness();
    const s = await open();
    rings.length = 0;
    s.serverMessage(JSON.stringify({ v: 2, epoch: 3, seq: 41 }));
    expect(rings).toEqual([{ v: 2, epoch: 3, seq: 41 }]);
    for (const bad of [
      { v: 2, epoch: '3', seq: 1 }, { v: 2, epoch: 3 }, { v: 2, epoch: 0, seq: 1 }, { v: 2, epoch: 1, seq: -1 },
      { v: 3, epoch: 1, seq: 1 }, { v: 2, epoch: 1.5, seq: 1 }, { connectionId: 'c_1', head: 4 },
    ]) s.serverMessage(JSON.stringify(bad));
    s.serverMessage('{nope');
    s.onmessage?.({ data: new Uint8Array([1]) });
    s.serverMessage('pong');
    expect(rings).toHaveLength(1);
  });

  it('ping every 30 s; no message for 65 s closes with 4000 and reconnects', async () => {
    harness();
    const s = await open();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(s.sent).toEqual(['ping']);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(s.sent).toEqual(['ping', 'ping']);
    s.serverMessage('pong');
    await vi.advanceTimersByTimeAsync(64_999);
    expect(s.closedWith).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(s.closedWith?.code).toBe(4000);
    expect(h.bridge.doorbell.state()).toBe('backoff');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('abnormal close reconnects with jittered backoff capped at 60 s (random 0 and 1 bounds)', async () => {
    harness({ random: () => 1 });
    await open();
    const expected = [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000];
    for (const delay of expected) {
      const n = FakeWebSocket.instances.length;
      FakeWebSocket.last().serverClose(1006);
      expect(h.bridge.doorbell.state()).toBe('backoff');
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(FakeWebSocket.instances).toHaveLength(n);
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeWebSocket.instances).toHaveLength(n + 1);
      FakeWebSocket.last().serverOpen();
    }
    h.bridge.dispose();

    harness({ random: () => 0 });
    await open();
    FakeWebSocket.last().serverClose(1006);
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeWebSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('backoff counter resets after 30 s of stable open', async () => {
    harness({ random: () => 1 });
    await open();
    FakeWebSocket.last().serverClose(1006);
    await vi.advanceTimersByTimeAsync(2_000);
    FakeWebSocket.last().serverOpen();
    await vi.advanceTimersByTimeAsync(30_000);
    FakeWebSocket.last().serverClose(1006);
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeWebSocket.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWebSocket.instances).toHaveLength(3);
  });

  it('4401 marks the device revoked and does not reconnect until signedIn', async () => {
    harness();
    await open();
    FakeWebSocket.last().serverClose(4401);
    expect(h.cloud.markRevokedCalls).toEqual(['device_revoked']);
    expect(h.bridge.doorbell.state()).toBe('off');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    h.cloud.signIn();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('4401 for a socket opened by a previous device does not revoke the new one', async () => {
    harness();
    await open();
    h.cloud.device = fakeDevice({ deviceId: 'dev_new' });
    FakeWebSocket.last().serverClose(4401);
    expect(h.cloud.markRevokedCalls).toEqual([]);
  });

  it('4410 marks the account deleted and does not reconnect', async () => {
    harness();
    await open();
    FakeWebSocket.last().serverClose(4410);
    expect(h.cloud.markRevokedCalls).toEqual(['account_deleted']);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('a failed upgrade whose probe answers 401: the device is marked revoked and nothing reconnects', async () => {
    harness();
    await vi.advanceTimersByTimeAsync(15_000);
    v2State = 'revoked';
    FakeWebSocket.last().failUpgrade();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.cloud.markRevokedCalls).toEqual(['device_revoked']);
    expect(h.bridge.doorbell.state()).toBe('off');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('a failed upgrade with a healthy probe x3 → unavailable for 30 min, then tried again', async () => {
    harness({ random: () => 1 });
    await failThreeTimes();
    expect(FakeWebSocket.instances).toHaveLength(3);
    expect(v2Paths).toHaveLength(3);
    expect(h.bridge.doorbell.state()).toBe('unavailable');
    expect(h.core.logger.entries.some((e) => e.level === 'warn' && e.message.includes('thread doorbell upgrade fails'))).toBe(true);
    await vi.advanceTimersByTimeAsync(DOORBELL_DISABLE_MS - 60_000);
    expect(FakeWebSocket.instances).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(4);
  });

  it('stop() during the window, then start(), connects again after the start delay', async () => {
    harness({ random: () => 1 });
    await failThreeTimes();
    expect(h.bridge.doorbell.state()).toBe('unavailable');
    h.bridge.stop();
    h.bridge.start();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(FakeWebSocket.instances).toHaveLength(4);
    FakeWebSocket.last().serverOpen();
    expect(h.bridge.doorbell.state()).toBe('open');
  });

  it('threads off on the server: no socket for the recheck window, then the socket is tried again', async () => {
    harness();
    await vi.advanceTimersByTimeAsync(15_000);
    v2State = { threadsEnabled: false };
    FakeWebSocket.last().failUpgrade();
    await vi.advanceTimersByTimeAsync(1_000);
    // Probed over the thread API, and not counted as an unexplained failure.
    expect(v2Paths).toEqual([`${THREADS_API_BASE}/state`]);
    expect(h.bridge.doorbell.state()).toBe('unavailable');
    expect(h.core.logger.entries.some((e) => e.level === 'warn')).toBe(false);
    v2State = { threadsEnabled: true };
    await vi.advanceTimersByTimeAsync(DOORBELL_THREADS_OFF_RECHECK_MS - 2_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.last().serverOpen();
    expect(h.bridge.doorbell.threadsOpen()).toBe(true);
  });

  it('a relay without the thread API: unavailable until the window ends, and stop leaves no timers', async () => {
    harness();
    await vi.advanceTimersByTimeAsync(15_000);
    v2State = 'missing';
    FakeWebSocket.last().failUpgrade();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(v2Paths).toEqual([`${THREADS_API_BASE}/state`]);
    expect(h.bridge.doorbell.state()).toBe('unavailable');
    h.bridge.doorbell.reconcile();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeWebSocket.instances).toHaveLength(1);
    h.bridge.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('dispose() closes with 1000, leaves no timers and is terminal', async () => {
    harness();
    const s = await open();
    h.bridge.dispose();
    expect(s.closedWith?.code).toBe(1000);
    expect(s.onmessage).toBeNull();
    expect(h.bridge.doorbell.state()).toBe('stopped');
    expect(vi.getTimerCount()).toBe(0);
    expect(() => h.bridge.dispose()).not.toThrow();
    h.bridge.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('closes when the device signs out and reconnects when it is back; pause and stop leave no timers', async () => {
    harness();
    const s = await open();
    h.cloud.setState('locked');
    expect(s.closedWith?.code).toBe(1000);
    expect(h.bridge.doorbell.state()).toBe('off');
    h.cloud.setState('ok');
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.last().serverOpen();
    h.bridge.stop();
    expect(vi.getTimerCount()).toBe(0);
    h.bridge.start();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(FakeWebSocket.instances).toHaveLength(3);
  });

  it('a throwing feed hook never breaks the socket', async () => {
    harness();
    const ctx: ConnectorWiringContext = h.core;
    ctx.threadsDoorbell = { wanted: () => true, onRing: () => { throw new Error('boom'); } };
    await vi.advanceTimersByTimeAsync(15_000);
    const s = FakeWebSocket.last();
    expect(() => s.serverOpen()).not.toThrow();
    expect(() => s.serverMessage(JSON.stringify({ v: 2, epoch: 1, seq: 1 }))).not.toThrow();
    expect(h.bridge.doorbell.state()).toBe('open');
  });

  it('null factory → state unavailable, never throws', async () => {
    FakeWebSocket.reset();
    h = setupBridge({ createWebSocket: null });
    const ctx: ConnectorWiringContext = h.core;
    ctx.threadsDoorbell = { wanted: () => true, onRing: () => undefined };
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.bridge.doorbell.state()).toBe('unavailable');
    expect(h.bridge.doorbell.healthy()).toBe(false);
  });

  it('kill switch → never opens', async () => {
    const relay = new FakeRelay();
    const cloud = new FakeCloud({ fetch: relay.fetch });
    const env: NodeJS.ProcessEnv = { CYBOFLOW_DISABLE_BRIDGE: '1' };
    harness({ relay, cloud, env });
    const tokenCalls = cloud.tokenCalls;
    h.cloud.setState('ok');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(cloud.tokenCalls).toBe(tokenCalls);
    expect(relay.requests).toHaveLength(0);
  });

  it('probeThreadsSocket classifies GET /state', async () => {
    const stub = (r: () => Promise<ReturnType<typeof account>>): Pick<ThreadsTransport, 'getState'> => ({ getState: r });
    expect(await probeThreadsSocket(stub(() => Promise.resolve(account())))).toBe('reachable');
    expect(await probeThreadsSocket(stub(() => Promise.resolve(account({ threadsEnabled: false }))))).toBe('threads_disabled');
    expect(await probeThreadsSocket(stub(() => Promise.reject(ThreadsTransportError.fromCode('threads_disabled'))))).toBe('threads_disabled');
    expect(await probeThreadsSocket(stub(() => Promise.reject(ThreadsTransportError.fromCode('not_found'))))).toBe('unsupported');
    expect(await probeThreadsSocket(stub(() => Promise.reject(ThreadsTransportError.fromCode('unsupported_protocol'))))).toBe('unsupported');
    const network = new ThreadsTransportError({ kind: 'network', code: 'network' });
    await expect(probeThreadsSocket(stub(() => Promise.reject(network)))).rejects.toBe(network);
  });
});
