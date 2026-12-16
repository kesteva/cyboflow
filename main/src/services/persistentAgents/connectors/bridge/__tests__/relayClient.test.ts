import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RelayClient } from '../relayClient';
import { RelayHttpError } from '../relayErrors';
import { fakeDevice, FakeCloud } from './fakeCloud';
import { setupBridge, type BridgeHarness } from './fakeCore';
import { FakeRelay } from './fakeRelay';

const SECRET_RE = /cbd_|cbh_|\b[A-Za-z]{3,8}-[A-Za-z]{3,8}-\d{4}\b/;

async function caught(p: Promise<unknown>): Promise<RelayHttpError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof RelayHttpError) return e;
    throw e;
  }
  throw new Error('expected a RelayHttpError');
}

function dump(v: unknown): string {
  if (v instanceof Error) {
    const props: Record<string, unknown> = {};
    for (const k of Object.getOwnPropertyNames(v)) props[k] = (v as unknown as Record<string, unknown>)[k];
    return `${String(v)} ${JSON.stringify(props)} ${v.cause !== undefined ? dump(v.cause) : ''}`;
  }
  return JSON.stringify(v) ?? String(v);
}

let h: BridgeHarness;

/** A protocol-1 request: the create, the call the desktop makes most on /bridge/v1. */
function create(): Promise<unknown> {
  return h.bridge.relay.createConnection({ transport: 'relay-mcp' });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  h?.bridge.dispose();
  vi.useRealTimers();
});

describe('RelayClient', () => {
  it('sends bearer and protocol headers on both protocol-1 calls (create and revoke)', async () => {
    h = setupBridge();
    const { relay, bridge } = h;
    const created = await bridge.relay.createConnection({ transport: 'relay-mcp', label: 'Scout' });
    await bridge.relay.revoke(created.connectionId);
    const methods = relay.requests.map((r) => `${r.method} ${r.path.replace(/\?.*$/, '').replace(/c_[a-z2-7]+/, ':id')}`);
    expect(methods).toEqual(['POST /connections', 'POST /connections/:id/revoke']);
    for (const r of relay.requests) {
      expect(r.headers.authorization).toBe(`Bearer ${relay.token}`);
      expect(r.headers['cyboflow-relay-protocol']).toBe('1');
      expect(r.headers['cyboflow-app-version']).toBe('9.9.9-test');
      expect(r.status).not.toBe('fault');
    }
    // revoke sends no body and no content type
    const revoke = relay.requests[relay.requests.length - 1];
    expect(revoke.body).toBeUndefined();
    expect(revoke.headers['content-type']).toBeUndefined();
  });

  it('targets device origin + /bridge/v1 and encodes ids; an unsafe id is rejected without a request', async () => {
    h = setupBridge();
    await create();
    expect(h.relay.requests[0].url.startsWith('https://cloud.test/bridge/v1/')).toBe(true);
    const e = await caught(h.bridge.relay.revoke('c/../x'));
    expect(e.kind).toBe('invalid_request');
    expect(h.relay.requests).toHaveLength(1);
  });

  it('signed out: no request', async () => {
    h = setupBridge();
    h.cloud.token = null;
    const e = await caught(create());
    expect(e.kind).toBe('signed_out');
    expect(h.relay.requests).toHaveLength(0);
  });

  it('426 maps to update_required with range from body', async () => {
    h = setupBridge();
    const spy = vi.spyOn(h.bridge.runtime, 'onUpdateRequired');
    h.relay.protocolRange = { min: 2, max: 3 };
    const e = await caught(create());
    expect(e.kind).toBe('update_required');
    expect(e.protocolRange).toEqual({ min: 2, max: 3 });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(h.bridge.runtime.status()).toEqual({ state: 'needs_update', min: 2, max: 3 });
  });

  it('426 maps to update_required with range from headers when body lacks details', async () => {
    h = setupBridge();
    h.relay.injectOnce({ path: /^\/connections$/ }, {
      kind: 'http', status: 426, error: 'unsupported_protocol',
      headers: { 'Cyboflow-Relay-Protocol-Min': '4', 'Cyboflow-Relay-Protocol-Max': '5' },
    });
    const e = await caught(create());
    expect(e.protocolRange).toEqual({ min: 4, max: 5 });
  });

  it('401 device_revoked marks the device revoked (once)', async () => {
    h = setupBridge();
    h.relay.revokedDevice = true;
    const e = await caught(create());
    expect(e.kind).toBe('device_revoked');
    expect(h.cloud.markRevokedCalls).toEqual(['device_revoked']);
    const again = await caught(create());
    expect(again.kind).toBe('paused');
    expect(h.relay.requests).toHaveLength(1);
    expect(h.cloud.markRevokedCalls).toEqual(['device_revoked']);
    expect(h.bridge.runtime.status()).toEqual({ state: 'needs_sign_in', reason: 'device_revoked' });
  });

  it('401 unauthorized → markRevoked(unauthorized)', async () => {
    h = setupBridge();
    h.relay.token = `cbd_${'b'.repeat(43)}`;
    const e = await caught(create());
    expect(e.kind).toBe('unauthorized');
    expect(h.cloud.markRevokedCalls).toEqual(['unauthorized']);
    expect(h.bridge.runtime.status()).toEqual({ state: 'needs_sign_in', reason: 'unauthorized' });
  });

  it('401 for a request made by a previous device does not revoke the new one', async () => {
    const relay = new FakeRelay();
    const cloud = new FakeCloud({ fetch: relay.fetch });
    relay.revokedDevice = true;
    const swapping = ((input: string | URL | Request, init?: RequestInit) => {
      cloud.device = fakeDevice({ deviceId: 'dev_2' });
      return relay.fetch(input, init);
    }) as typeof fetch;
    h = setupBridge({ relay, cloud, fetch: swapping });
    const e = await caught(create());
    expect(e.kind).toBe('device_revoked');
    expect(cloud.markRevokedCalls).toEqual([]);
  });

  it('403 not_entitled pauses without sign-out', async () => {
    h = setupBridge();
    h.relay.entitled = false;
    const e = await caught(create());
    expect(e.kind).toBe('not_entitled');
    expect(h.cloud.markRevokedCalls).toEqual([]);
    expect(h.bridge.runtime.status()).toEqual({ state: 'not_entitled' });
  });

  it('409 details are parsed', async () => {
    h = setupBridge();
    h.relay.injectOnce({ method: 'POST', path: /^\/connections$/ }, { kind: 'http', status: 409, error: 'connection_limit', details: { max: 20 } });
    const limit = await caught(h.bridge.relay.createConnection({ transport: 'relay-mcp' }));
    expect(limit.kind).toBe('connection_limit');
    expect(limit.details.max).toBe(20);
  });

  it('429 with Retry-After blocks globally', async () => {
    h = setupBridge();
    h.relay.injectOnce({ path: /^\/connections$/ }, { kind: 'http', status: 429, error: 'rate_limited', retryAfterSec: 7 });
    const e = await caught(create());
    expect(e.kind).toBe('rate_limited');
    expect(e.retryAfterMs).toBe(7000);
    await vi.advanceTimersByTimeAsync(6000);
    const blocked = await caught(create());
    expect(blocked.kind).toBe('rate_limited');
    expect(h.relay.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    await create();
    expect(h.relay.requests).toHaveLength(2);
  });

  it('429 without Retry-After uses default backoff (30 s, 60 s; success resets)', async () => {
    h = setupBridge();
    const inject = () => h.relay.injectOnce({ path: /^\/connections$/ }, { kind: 'http', status: 429, error: 'rate_limited' });
    inject();
    expect((await caught(create())).retryAfterMs).toBe(30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    inject();
    expect((await caught(create())).retryAfterMs).toBe(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    await create();
    inject();
    expect((await caught(create())).retryAfterMs).toBe(30_000);
  });

  it('503 accounts_unavailable never signs out', async () => {
    h = setupBridge();
    h.relay.accountsDown = true;
    const e = await caught(create());
    expect(e.kind).toBe('unavailable');
    expect(e.retryAfterMs).toBe(5000);
    expect(h.cloud.markRevokedCalls).toEqual([]);
    expect(h.cloud.getState()).toBe('ok');
  });

  it('503 relay_disabled without header backs off 60 s', async () => {
    h = setupBridge();
    h.relay.disabled = true;
    const e = await caught(create());
    expect(e.kind).toBe('unavailable');
    expect(e.code).toBe('relay_disabled');
    expect(e.retryAfterMs).toBe(60_000);
    expect(h.bridge.runtime.budget.blockedUntil()).toBe(Date.now() + 60_000);
  });

  it('503 revoke_pending is not a global block', async () => {
    h = setupBridge();
    const { connectionId } = await h.bridge.relay.createConnection({ transport: 'relay-mcp' });
    h.relay.revokePendingTimes(connectionId, 1);
    const e = await caught(h.bridge.relay.revoke(connectionId));
    expect(e.kind).toBe('revoke_pending');
    expect(e.retryAfterMs).toBe(5000);
    await expect(create()).resolves.toBeDefined();
  });

  it('5xx is server_error and retryable', async () => {
    h = setupBridge();
    h.relay.injectOnce({ path: /^\/connections$/ }, { kind: 'http', status: 502, error: 'internal_error' });
    const e = await caught(create());
    expect(e.kind).toBe('server_error');
    expect(e.retryable).toBe(true);
    expect(e.retryAfterMs).toBe(5000);
  });

  it('network and timeout errors', async () => {
    h = setupBridge();
    h.relay.injectOnce({}, { kind: 'network' });
    const net = await caught(create());
    expect([net.kind, net.code]).toEqual(['network', 'network']);
    h.relay.injectOnce({}, { kind: 'timeout' });
    const to = await caught(create());
    expect([to.kind, to.code]).toEqual(['network', 'timeout']);
    h.relay.injectOnce({}, { kind: 'hang' });
    const pending = caught(create());
    await vi.advanceTimersByTimeAsync(0);
    h.bridge.stop();
    const aborted = await pending;
    expect([aborted.kind, aborted.code]).toEqual(['network', 'aborted']);
  });

  it('a caller signal aborting during the fetch rejects with code timeout', async () => {
    h = setupBridge();
    h.relay.injectOnce({}, { kind: 'hang' });
    const c = new AbortController();
    const pending = caught(h.bridge.relay.createConnection({ transport: 'relay-mcp' }, { signal: c.signal }));
    await vi.advanceTimersByTimeAsync(0);
    c.abort();
    const e = await pending;
    expect([e.kind, e.code, e.sent]).toEqual(['network', 'timeout', true]);
  });

  it('non-JSON 2xx and shape violations are bad_response', async () => {
    h = setupBridge();
    h.relay.injectOnce({}, { kind: 'non_json' });
    expect((await caught(create())).kind).toBe('bad_response');
    const { connectionId } = await h.bridge.relay.createConnection({ transport: 'relay-mcp' });
    h.relay.injectOnce({ path: /revoke/ }, { kind: 'raw', status: 200, body: JSON.stringify({ revoked: 'yes' }) });
    const e = await caught(h.bridge.relay.revoke(connectionId));
    expect([e.kind, e.code]).toEqual(['bad_response', 'invalid_shape']);
  });

  it('oversized response is rejected', async () => {
    const relay = new FakeRelay();
    const cloud = new FakeCloud({ fetch: relay.fetch });
    h = setupBridge({ relay, cloud });
    const client = new RelayClient({
      cloud, fetch: relay.fetch, appVersion: 'x', hooks: h.bridge.runtime, logger: h.core.logger,
      budget: () => h.bridge.runtime.budget, abortSignal: () => h.bridge.runtime.signal, maxResponseBytes: 64,
    });
    relay.injectOnce({}, { kind: 'raw', status: 200, body: '{}', headers: { 'content-length': '999999' } });
    const declared = await caught(client.createConnection({ transport: 'relay-mcp' }));
    expect([declared.kind, declared.code]).toEqual(['bad_response', 'response_too_large']);
    relay.injectOnce({}, { kind: 'raw', status: 201, body: JSON.stringify({ connectionId: 'c_x', pad: 'x'.repeat(200) }) });
    const actual = await caught(client.createConnection({ transport: 'relay-mcp' }));
    expect([actual.kind, actual.code]).toEqual(['bad_response', 'response_too_large']);
  });

  it('budget: the 21st immediate request waits for refill', async () => {
    h = setupBridge();
    const { connectionId } = await h.bridge.relay.createConnection({ transport: 'relay-mcp' });
    const burst = Array.from({ length: 19 }, () => h.bridge.relay.revoke(connectionId));
    await Promise.all(burst);
    expect(h.relay.requests).toHaveLength(20);
    const next = h.bridge.relay.revoke(connectionId);
    await vi.advanceTimersByTimeAsync(599);
    expect(h.relay.requests).toHaveLength(20);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.relay.requests).toHaveLength(21);
    await next;
  });

  it('token, relay-http tokens and pairing codes never appear in errors, logs or captures', async () => {
    h = setupBridge();
    const errors: unknown[] = [];
    const attempt = async (p: Promise<unknown>) => {
      try {
        await p;
      } catch (e) {
        errors.push(e);
      }
    };
    const leak = `cbh_${'z'.repeat(40)} AMBER-RIVER-1234 cbd_${'q'.repeat(43)}`;
    const { connectionId } = await h.bridge.relay.createConnection({ transport: 'relay-http' });
    const malformed = [
      JSON.stringify({ connectionId: 5, pairingCode: 'AMBER-RIVER-1234', token: `cbh_${'z'.repeat(40)}` }),
      `{"connectionId":"c_x","pairingCode":"AMBER-RIVER-1234","token":"cbh_${'z'.repeat(40)}"} trailing`,
      `{"connectionId":"c_x","pairingCode":"AMBER-RIVER-1234","token":"cbh_${'z'.repeat(10)}`,
    ];
    for (const body of malformed) {
      h.relay.injectOnce({ method: 'POST', path: /^\/connections$/ }, { kind: 'raw', status: 201, body });
      await attempt(h.bridge.relay.createConnection({ transport: 'relay-http' }));
      h.relay.injectOnce({ path: /revoke/ }, { kind: 'raw', status: 200, body });
      await attempt(h.bridge.relay.revoke(connectionId));
    }
    h.relay.injectOnce({}, { kind: 'raw', status: 400, body: JSON.stringify({ error: leak, details: { field: leak } }) });
    await attempt(create());
    h.relay.injectOnce({}, { kind: 'raw', status: 418, body: leak });
    await attempt(create());
    h.relay.injectOnce({}, { kind: 'network' });
    await attempt(create());
    h.relay.revokedDevice = true;
    await attempt(create());
    expect(errors.length).toBeGreaterThanOrEqual(9);
    for (const e of errors) expect(dump(e)).not.toMatch(SECRET_RE);
    for (const l of h.core.logger.entries) expect(dump(l)).not.toMatch(SECRET_RE);
    expect(h.core.captures.length).toBeGreaterThan(0);
    for (const c of h.core.captures) expect(`${dump(c.err)} ${dump(c.tags)} ${c.seam}`).not.toMatch(SECRET_RE);
  });

  it('unsafe origin refused; a loopback http origin is allowed', async () => {
    h = setupBridge();
    h.cloud.device = fakeDevice({ origin: 'http://example.com' });
    const e = await caught(create());
    expect([e.kind, e.code]).toEqual(['invalid_request', 'unsafe_origin']);
    expect(h.relay.requests).toHaveLength(0);
    expect(h.core.captures.some((c) => c.tags?.relayCode === 'unsafe_origin')).toBe(true);
    h.bridge.dispose();

    const relay = new FakeRelay({ origin: 'http://localhost:8787' });
    const cloud = new FakeCloud({ fetch: relay.fetch, device: fakeDevice({ origin: 'http://localhost:8787' }) });
    h = setupBridge({ relay, cloud });
    await create();
    expect(relay.requests[0].url.startsWith('http://localhost:8787/bridge/v1/connections')).toBe(true);
  });
});
