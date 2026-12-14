import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionHandle } from '../../../connectorContract';
import { ConnectorError } from '../../../connectorErrors';
import { parseBridgeRemote } from '../bridgeRemote';
import { BRIDGE_COPY } from '../copy';
import { fakeDevice } from './fakeCloud';
import {
  connectAgent,
  connectRequest,
  opts,
  setupBridge,
  type BridgeHarness,
} from './fakeCore';
import { FakeRelay } from './fakeRelay';

const SECRET_RE = /cbd_|cbh_|\b[A-Za-z]{3,8}-[A-Za-z]{3,8}-\d{4}\b/;
const ch = (code: number): string => String.fromCharCode(code);

let harnesses: BridgeHarness[] = [];

function make(o: Parameters<typeof setupBridge>[0] = {}): BridgeHarness {
  const h = setupBridge(o);
  harnesses.push(h);
  return h;
}

async function rejection(p: Promise<unknown>): Promise<ConnectorError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ConnectorError) return e;
    throw e;
  }
  throw new Error('expected a ConnectorError');
}

function dump(v: unknown): string {
  if (v instanceof Error) {
    const props: Record<string, unknown> = {};
    for (const k of Object.getOwnPropertyNames(v)) props[k] = (v as unknown as Record<string, unknown>)[k];
    return `${String(v)} ${JSON.stringify(props)} ${v.cause !== undefined ? dump(v.cause) : ''}`;
  }
  return JSON.stringify(v) ?? String(v);
}

beforeEach(() => {
  vi.useFakeTimers();
  harnesses = [];
});

afterEach(() => {
  for (const h of harnesses) h.bridge.dispose();
  vi.useRealTimers();
});

describe('BridgeConnector: connect', () => {
  it('connect relay-mcp returns the pairing payload once and outcome.remote holds no code/token/brief', async () => {
    const h = make();
    const t0 = Date.now();
    const outcome = await h.connector.connect(connectRequest('relay-mcp', { connectionId: 'conn_1' }), opts());
    const post = h.relay.requests[0];
    expect(post.body).toEqual({ transport: 'relay-mcp', label: 'Scout' });
    expect(outcome.pairing).toEqual({
      kind: 'bridge', connectionId: 'conn_1', transport: 'relay-mcp',
      mcpUrl: `https://bridge.test/mcp/${outcome.remoteId}`, httpBase: `https://bridge.test/c/${outcome.remoteId}`,
      pairingCode: h.relay.pairingCodeOf(outcome.remoteId),
      pairingExpiresAt: new Date(t0 + 600_000 - 5_000).toISOString(),
      oneTimeToken: null, instructionBrief: null,
    });
    expect(outcome.facts).toEqual([{ key: 'pairing-issued', label: 'Pairing code issued', at: new Date(t0).toISOString(), status: 'done' }]);
    expect(outcome.inboundCursor).toBeNull();
    expect(outcome.relayEpoch).toBeNull();
    const stored = JSON.stringify(outcome.remote);
    expect(stored).not.toContain(h.relay.pairingCodeOf(outcome.remoteId));
    expect(stored).not.toMatch(SECRET_RE);
    expect(parseBridgeRemote(outcome.remote)).toMatchObject({ relayConnectionId: outcome.remoteId, origin: 'https://cloud.test', accountId: 'acct_1' });
    expect('getPairingInfo' in h.connector).toBe(false);
  });

  it('connect relay-http returns a one-time token and instruction brief', async () => {
    const h = make();
    const outcome = await h.connector.connect(connectRequest('relay-http', { handle: 'scout' }), opts());
    const p = outcome.pairing;
    expect(p?.pairingCode).toBeNull();
    expect(p?.pairingExpiresAt).toBeNull();
    expect(p?.oneTimeToken).toMatch(/^cbh_/);
    expect(p?.instructionBrief).toContain(p?.httpBase);
    expect(p?.instructionBrief).toContain(p?.oneTimeToken ?? 'missing');
    expect(p?.instructionBrief).toContain('cf/scout/');
    expect(outcome.facts[0]).toMatchObject({ key: 'token-issued', label: 'Token issued', status: 'done' });
    expect(JSON.stringify(outcome.remote)).not.toMatch(/cbh_/);
  });

  it('label sanitized (control chars stripped, 100 chars)', async () => {
    const h = make();
    await h.connector.connect(connectRequest('relay-mcp', { displayName: `Sc${ch(7)}out${ch(10)}${'x'.repeat(150)}` }), opts());
    const label = (h.relay.requests[0].body as { label: string }).label;
    expect(label).toHaveLength(100);
    expect(label.startsWith('Scoutxx')).toBe(true);
  });

  it('connection_limit → conflict with copy', async () => {
    const h = make();
    const twenty = (async () => {
      for (let i = 0; i < 20; i += 1) await h.connector.connect(connectRequest('relay-mcp'), opts());
    })();
    await vi.advanceTimersByTimeAsync(5_000);
    await twenty;
    expect(h.relay.connectionCount()).toBe(20);
    const e = await rejection(h.connector.connect(connectRequest('relay-mcp'), opts()));
    expect([e.kind, e.code, e.message]).toEqual(['conflict', 'connection_limit', BRIDGE_COPY.connection_limit]);
  });

  it('connection_init_failed retried once', async () => {
    const h = make();
    h.relay.injectOnce({ method: 'POST', path: /^\/connections$/ }, { kind: 'http', status: 503, error: 'connection_init_failed' });
    await h.connector.connect(connectRequest('relay-mcp'), opts());
    expect(h.relay.count(/^\/connections$/, 'POST')).toBe(2);
    h.relay.injectAlways({ method: 'POST', path: /^\/connections$/ }, { kind: 'http', status: 503, error: 'connection_init_failed' });
    const e = await rejection(h.connector.connect(connectRequest('relay-mcp'), opts()));
    expect([e.kind, e.code]).toEqual(['retryable', 'connection_init_failed']);
    expect(h.relay.count(/^\/connections$/, 'POST')).toBe(4);
  });

  it('rollbackConnect revokes best-effort and never throws', async () => {
    const h = make();
    const req = connectRequest('relay-mcp');
    const outcome = await h.connector.connect(req, opts());
    await h.connector.rollbackConnect(req, outcome, opts());
    expect(h.relay.count(/revoke$/, 'POST')).toBe(1);
    const second = await h.connector.connect(req, opts());
    h.relay.injectOnce({ path: /revoke$/ }, { kind: 'network' });
    await expect(h.connector.rollbackConnect(req, second, opts())).resolves.toBeUndefined();
    await expect(h.connector.rollbackConnect(req, { ...second, remote: {}, remoteId: '' }, opts())).resolves.toBeUndefined();
  });
});

describe('BridgeConnector: disconnect', () => {
  it('disconnect: 200 resolves; revoke_pending x2 then 200 after waits; x3 → retryable 5000; 404 resolves; other account → paused, no request', async () => {
    const h = make();
    const a = await connectAgent(h, 'relay-mcp', { connectionId: 'a' });
    await h.connector.disconnect(h.core.handle('a'), opts());
    expect(h.relay.count(/revoke$/)).toBe(1);

    const b = await connectAgent(h, 'relay-mcp', { connectionId: 'b' });
    h.relay.revokePendingTimes(b.relayId, 2);
    let done = false;
    const p = h.connector.disconnect(h.core.handle('b'), opts()).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(h.relay.count(new RegExp(`${b.relayId}/revoke$`))).toBe(3);

    const c = await connectAgent(h, 'relay-mcp', { connectionId: 'c' });
    h.relay.revokePendingTimes(c.relayId, 3);
    const pending = rejection(h.connector.disconnect(h.core.handle('c'), opts()));
    await vi.advanceTimersByTimeAsync(10_000);
    const e = await pending;
    expect([e.kind, e.code, e.retryAfterMs]).toEqual(['retryable', 'revoke_pending', 5000]);

    const d = await connectAgent(h, 'relay-mcp', { connectionId: 'd' });
    h.relay.injectOnce({ path: new RegExp(`${d.relayId}/revoke$`) }, { kind: 'http', status: 404, error: 'not_found' });
    await expect(h.connector.disconnect(h.core.handle('d'), opts())).resolves.toBeUndefined();

    await connectAgent(h, 'relay-mcp', { connectionId: 'e' });
    h.cloud.device = fakeDevice({ accountId: 'acct_2' });
    const n = h.relay.requests.length;
    const other = await rejection(h.connector.disconnect(h.core.handle('e'), opts()));
    expect([other.kind, other.code]).toEqual(['paused', 'other_account']);
    expect(h.relay.requests.length).toBe(n);
    expect(a.relayId).not.toBe(b.relayId);
  });

  it('swap disconnect returns within 10 s on revoke_pending', async () => {
    const h = make();
    const { row, relayId } = await connectAgent(h);
    h.relay.revokePendingTimes(relayId, 1000);
    const c = new AbortController();
    setTimeout(() => c.abort(), 10_000);
    const before = h.relay.count(/revoke$/);
    let settledAt = -1;
    const t0 = Date.now();
    const p = rejection(h.connector.disconnect(h.core.handle(row.connectionId), { signal: c.signal }))
      .finally(() => { settledAt = Date.now() - t0; });
    await vi.advanceTimersByTimeAsync(10_000);
    const e = await p;
    expect([e.kind, e.code]).toEqual(['retryable', 'revoke_pending']);
    expect(settledAt).toBeLessThanOrEqual(10_000);
    expect(h.relay.count(/revoke$/) - before).toBeLessThanOrEqual(3);
  });

  it('per-connection serialization: concurrent disconnects never overlap', async () => {
    const relay = new FakeRelay();
    let inflight = 0;
    let maxInflight = 0;
    const slow = (async (input: string | URL | Request, init?: RequestInit) => {
      const tracked = /\/revoke$/.test(String(input));
      if (tracked) {
        inflight += 1;
        maxInflight = Math.max(maxInflight, inflight);
        await new Promise((r) => setTimeout(r, 50));
      }
      try {
        return await relay.fetch(input, init);
      } finally {
        if (tracked) inflight -= 1;
      }
    }) as typeof fetch;
    const h = make({ relay, fetch: slow });
    const { row } = await connectAgent(h);
    const handle = h.core.handle(row.connectionId);
    const all = Promise.all([
      h.connector.disconnect(handle, opts()),
      h.connector.disconnect(handle, opts()),
      h.connector.disconnect(handle, opts()),
    ]);
    await vi.advanceTimersByTimeAsync(500);
    await all;
    expect(maxInflight).toBe(1);
    expect(relay.count(/\/revoke$/)).toBe(3);
  });
});

describe('BridgeConnector: facts', () => {
  it('describeFacts per transport from the directory\'s facts (each row waiting and done)', () => {
    const h = make();
    const base = {
      v: 1, origin: 'https://cloud.test', accountId: 'acct_1', relayConnectionId: 'c_x', label: null,
      mcpUrl: 'https://bridge.test/mcp/c_x', httpBase: 'https://bridge.test/c/c_x', relayState: 'active',
    };
    const handle = (remote: Record<string, unknown>, state: ConnectionHandle['state'] = 'pending'): ConnectionHandle => ({
      connectionId: 'f', agentId: 'a', agentHandle: 'scout', agentDisplayName: 'Scout', vendor: 'meta-muse', connectorId: 'bridge',
      connectorVersion: 1, kind: 'bridge', transport: null, state, generation: 1, remoteId: 'c_x', remote, credential: null,
      inboundCursor: null, relayEpoch: null,
    });
    const waitingMcp = h.connector.describeFacts(handle({
      ...base, transport: 'relay-mcp', pairedClient: null, pairCalledAt: null, lastVendorCallAt: null, lastPickupAt: null,
    }));
    expect(waitingMcp).toEqual([
      { key: 'pairing-issued', label: 'Pairing code issued', at: null, status: 'done' },
      { key: 'paired', label: 'Waiting for Muse to sign in with the code…', at: null, status: 'waiting' },
      { key: 'pair-called', label: 'Waiting for the connector to confirm the pairing…', at: null, status: 'waiting' },
      { key: 'picked-up', label: 'Waiting for it to pick up a message…', at: null, status: 'waiting' },
      { key: 'round-trip', label: 'Waiting for its first reply…', at: null, status: 'waiting' },
    ]);
    const doneMcp = h.connector.describeFacts(handle({
      ...base, transport: 'relay-mcp', pairedClient: { name: `${ch(0x202e)}Muse`, redirectHost: 'muse.test', pairedAt: 1_000 },
      pairCalledAt: 'T2', lastVendorCallAt: 'T3', lastPickupAt: 'T4',
    }, 'verified'));
    expect(doneMcp).toEqual([
      { key: 'pairing-issued', label: 'Pairing code issued', at: null, status: 'done' },
      { key: 'paired', label: 'Paired with', at: new Date(1_000).toISOString(), status: 'done', subject: { name: 'Muse', host: 'muse.test' } },
      { key: 'pair-called', label: 'Connector confirmed the pairing', at: 'T2', status: 'done' },
      { key: 'picked-up', label: 'Picked up a message', at: 'T4', status: 'done' },
      { key: 'round-trip', label: 'Round trip verified', at: null, status: 'done' },
    ]);
    const waitingHttp = h.connector.describeFacts(handle({
      ...base, transport: 'relay-http', pairedClient: null, pairCalledAt: null, lastVendorCallAt: null, lastPickupAt: null,
    }));
    expect(waitingHttp).toEqual([
      { key: 'token-issued', label: 'Token issued', at: null, status: 'done' },
      { key: 'first-call', label: 'Waiting for its first call to the mailbox…', at: null, status: 'waiting' },
      { key: 'picked-up', label: 'Waiting for it to pick up a message…', at: null, status: 'waiting' },
      { key: 'round-trip', label: 'Waiting for its first reply…', at: null, status: 'waiting' },
    ]);
    const doneHttp = h.connector.describeFacts(handle({
      ...base, transport: 'relay-http', pairedClient: null, pairCalledAt: null, lastVendorCallAt: 'T3', lastPickupAt: 'T4',
    }, 'stale'));
    // A stale connection was verified once: its round trip stays done.
    expect(doneHttp.map((f) => [f.key, f.label, f.at, f.status])).toEqual([
      ['token-issued', 'Token issued', null, 'done'],
      ['first-call', 'First call received', 'T3', 'done'],
      ['picked-up', 'Picked up a message', 'T4', 'done'],
      ['round-trip', 'Round trip verified', null, 'done'],
    ]);
    expect(h.connector.describeFacts(handle({ v: 3 }))).toEqual([]);
  });

});

describe('BridgeConnector: gates and signals', () => {
  it('other-account handle is paused without network', async () => {
    const h = make();
    const { row } = await connectAgent(h);
    h.cloud.signIn(fakeDevice({ accountId: 'acct_2', deviceId: 'dev_2' }));
    const handle = h.core.handle(row.connectionId);
    const n = h.relay.requests.length;
    const e = await rejection(h.connector.disconnect(handle, opts()));
    expect([e.kind, e.code]).toEqual(['paused', 'other_account']);
    expect(h.relay.requests.length).toBe(n);
    expect(h.connector.availability(handle).state).toBe('other_account');
  });

  it('kill switch read per call', async () => {
    const env: NodeJS.ProcessEnv = {};
    const h = make({ env });
    const { row } = await connectAgent(h);
    const handle = h.core.handle(row.connectionId);
    env.CYBOFLOW_DISABLE_BRIDGE = '1';
    const n = h.relay.requests.length;
    const e = await rejection(h.connector.disconnect(handle, opts()));
    expect([e.kind, e.code, e.message]).toEqual(['paused', 'disabled', BRIDGE_COPY.disabled]);
    await rejection(h.connector.connect(connectRequest('relay-mcp'), opts()));
    expect(h.relay.requests.length).toBe(n);
    delete env.CYBOFLOW_DISABLE_BRIDGE;
    await h.connector.disconnect(handle, opts());
    expect(h.relay.requests.length).toBe(n + 1);
  });

  it('disconnect aborts when o.signal aborts during the budget wait', async () => {
    const h = make();
    const { row } = await connectAgent(h);
    for (let i = 0; i < 19; i += 1) await h.bridge.runtime.budget.acquire('normal', 1000);
    const n = h.relay.requests.length;
    const c = new AbortController();
    const t0 = Date.now();
    let settledAt = -1;
    const p = rejection(h.connector.disconnect(h.core.handle(row.connectionId), { signal: c.signal }))
      .finally(() => { settledAt = Date.now() - t0; });
    await vi.advanceTimersByTimeAsync(5);
    c.abort();
    await vi.advanceTimersByTimeAsync(5);
    const e = await p;
    expect([e.kind, e.code, e.maybeDelivered]).toEqual(['retryable', 'timeout', false]);
    expect(settledAt).toBeLessThanOrEqual(10);
    expect(h.relay.requests.length).toBe(n);
  });

  it('disconnect honours o.signal during fetch', async () => {
    const h = make();
    const { row } = await connectAgent(h);
    h.relay.injectOnce({ path: /revoke$/ }, { kind: 'hang' });
    const c = new AbortController();
    const p = rejection(h.connector.disconnect(h.core.handle(row.connectionId), { signal: c.signal }));
    await vi.advanceTimersByTimeAsync(10);
    c.abort();
    const e = await p;
    expect([e.kind, e.code, e.maybeDelivered]).toEqual(['retryable', 'timeout', false]);
  });

  it('nothing lists, reads or posts on a connection over time: the only calls are create and revoke', async () => {
    const h = make();
    await connectAgent(h, 'relay-mcp', { connectionId: 'a' });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(h.relay.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['POST /connections']);
  });

  it('budget() matches the internal request budget', () => {
    const h = make();
    expect(h.connector.budget({} as ConnectionHandle))
      .toEqual({ key: 'bridge-device', ratePerMinute: 100, capacity: 20 });
  });
});

describe('BridgeConnector: secret hygiene', () => {
  it('no device token, relay-http token or pairing code in any thrown error, log line or capture', async () => {
    const h = make();
    const errors: unknown[] = [];
    const attempt = async (p: Promise<unknown>) => {
      try {
        await p;
      } catch (e) {
        errors.push(e);
      }
    };
    const mcp = await connectAgent(h, 'relay-mcp', { connectionId: 'mcp' });
    const http = await connectAgent(h, 'relay-http', { connectionId: 'http' });
    const bad = [
      JSON.stringify({ connectionId: 7, pairingCode: 'AMBER-RIVER-1234', token: `cbh_${'z'.repeat(40)}` }),
      `{"connectionId":"c_x","pairingCode":"AMBER-RIVER-1234","token":"cbh_${'z'.repeat(40)}","mcpUrl":"u","httpBase":"b"} garbage`,
      `{"connectionId":"c_x","pairingCode":"AMBER-RIVER-1234","token":"cbh_${'z'.repeat(12)}`,
    ];
    for (const body of bad) {
      h.relay.injectOnce({ method: 'POST', path: /^\/connections$/ }, { kind: 'raw', status: 201, body });
      await attempt(h.connector.connect(connectRequest('relay-http'), opts()));
    }
    h.relay.injectOnce({ path: /revoke$/ }, { kind: 'raw', status: 400, body: JSON.stringify({ error: `cbh_${'k'.repeat(30)}` }) });
    await attempt(h.connector.disconnect(h.core.handle('mcp'), opts()));
    h.relay.injectOnce({ path: /revoke$/ }, { kind: 'network' });
    await attempt(h.connector.disconnect(h.core.handle('mcp'), opts()));
    h.relay.revokedDevice = true;
    await attempt(h.connector.disconnect(h.core.handle('http'), opts()));
    expect(errors.length).toBeGreaterThanOrEqual(6);
    for (const e of errors) expect(dump(e)).not.toMatch(SECRET_RE);
    for (const l of h.core.logger.entries) expect(dump(l)).not.toMatch(SECRET_RE);
    for (const c of h.core.captures) expect(`${c.seam} ${dump(c.err)} ${dump(c.tags)}`).not.toMatch(SECRET_RE);
    expect(mcp.relayId).not.toBe(http.relayId);
  });
});
