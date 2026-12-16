import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RELAY_THREADS_PROTOCOL_VERSION,
  THREADS_API_BASE,
  THREADS_ERRORS,
  THREADS_ROUTES,
  matchThreadsRoute,
  type ThreadsErrorCode,
} from '../../../../../../../shared/types/relayProtocol';
import {
  AGENT_A,
  AGENT_B,
  NOW_MS,
  account,
  cursor,
  deliveryView,
  directoryAgent,
  groupId,
  recId,
  recordView,
  snapshot,
  summary,
} from '../../../../../orchestrator/persistentAgents/__tests__/threadWireFixtures';
import {
  THREADS_CODE_FAILURE_KIND,
  THREADS_ERROR_CODES,
  THREADS_HTTP_ROUTE_NAMES,
  THREADS_IDENTITY_CHANGED_CODE,
  ThreadsTransportError,
  type ThreadsHttpRouteName,
  type ThreadsTransport,
} from '../../../threadsContract';
import { THREADS_KILL_SWITCH_ENV } from '../../../flags';
import { BRIDGE_START_DELAY_MS, OFFLINE_GRACE_MS } from '../constants';
import { wireBridgeConnector } from '../index';
import { RelayHttpError, toConnectorError, type RelayErrorKind } from '../relayErrors';
import { THREADS_KILLED_CODE, THREADS_NOT_STARTED_CODE, THREADS_UNAVAILABLE_CODE, toThreadsTransportError } from '../threadsClient';
import { FakeCore, setupBridge, type BridgeHarness } from './fakeCore';
import { FakeCloud, fakeDevice } from './fakeCloud';
import { FakeRelay } from './fakeRelay';

// ---- A scripted thread API server ---------------------------------------------------------------------

interface V2Request {
  name: ThreadsHttpRouteName | 'unknown';
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
}

interface Scripted { status: number; body: string; headers?: Record<string, string> }

const TH = groupId(1);
const PROBE_ID = `pb_${'a'.repeat(26)}`;
const systemRecord = recordView(TH, 4, {
  kind: 'system', sender: { kind: 'system', agentId: null }, body: '',
  system: { code: 'member_joined', agentId: AGENT_B, shareLast: 0 },
});

/** A valid answer for every route. */
const VALID: { [N in ThreadsHttpRouteName]: unknown } = {
  getState: account(),
  putSettings: account({ history: 'on' }),
  deleteHistory: { opId: 'op-1', bound: { kind: 'delete_history', historyGeneration: 2 }, state: 'pending', repeat: false },
  getSnapshot: snapshot(1, 5, { agents: [directoryAgent(AGENT_A)], threads: [summary(AGENT_A)] }),
  getEvents: { cursor: cursor(1, 6), more: false, rows: [{ type: 'thread', changeSeq: 6, thread: summary(TH) }] },
  createThread: summary(TH),
  patchThread: summary(TH, { title: 'Renamed' }),
  deleteThread: { opId: 'op-2', bound: { kind: 'delete_thread', threadId: TH, through: { epoch: 1, seq: 3 } }, state: 'pending', repeat: false },
  addMember: { thread: summary(TH), record: systemRecord, duplicate: false },
  removeMember: { thread: summary(TH), record: systemRecord, duplicate: false },
  postMessage: { record: recordView(TH, 5, { sender: { kind: 'user', agentId: null }, clientOpId: 'op-post' }), duplicate: false },
  getMessages: { threadId: TH, epoch: 1, records: [recordView(TH, 2)], gaps: [{ fromSeq: 1, toSeq: 1, reason: 'expired' }], more: false, nextBeforeSeq: null },
  syncThread: {
    threadId: TH, epoch: 1, records: [], gaps: [], deliveries: [deliveryView(recId(2))], recordsThroughSeq: 2,
    deliveriesThrough: 3, head: { epoch: 1, seq: 2 }, deliveriesHead: 3, more: false,
  },
  markRead: { readThrough: { epoch: 1, seq: 2 }, unread: 0 },
  continueRound: { round: { round: 2, autoUsed: 0, limit: 6, paused: false, heldCount: 0 }, digests: [], duplicate: false },
  moveRecord: { record: recordView(TH, 6), duplicate: false },
  registerAgent: { agent: directoryAgent(AGENT_A), homeThread: summary(AGENT_A), duplicate: false },
  patchAgent: directoryAgent(AGENT_A, { handle: 'duet-2' }),
  replaceAgent: { agentId: AGENT_A, operation: 'replace', state: 'done', generation: 4, duplicate: false },
  repairAgent: { agentId: AGENT_A, operation: 'repair', state: 'done', generation: 4, duplicate: false, pairingCode: 'AMBER-RIVER-1001' },
  disconnectAgent: { agentId: AGENT_A, operation: 'disconnect', state: 'done', generation: 4, duplicate: false },
  probeAgent: { probeId: PROBE_ID, queuedAt: NOW_MS, duplicate: false },
  bindAgent: { agentId: AGENT_A, operation: 'bind', state: 'running', generation: 3, duplicate: false },
};

/** One call per route (a full table: a new route in the protocol fails to compile here). */
const CALLS: { [N in ThreadsHttpRouteName]: (c: ThreadsTransport) => Promise<unknown> } = {
  getState: (c) => c.getState(),
  putSettings: (c) => c.putSettings({ clientOpId: 'op-s', history: 'on' }),
  deleteHistory: (c) => c.deleteHistory({ opId: 'op-1' }),
  getSnapshot: (c) => c.getSnapshot(),
  getEvents: (c) => c.getEvents({ cursor: cursor(1, 5), limit: 100 }),
  createThread: (c) => c.createThread({
    threadId: TH, clientOpId: 'op-c', title: 'Plan', memberAgentIds: [AGENT_A], expectHistoryGeneration: 1, expectEpoch: 1,
  }),
  patchThread: (c) => c.patchThread(TH, { clientOpId: 'op-p', title: 'Renamed', expectHistoryGeneration: 1, expectEpoch: 1 }),
  deleteThread: (c) => c.deleteThread(TH, { opId: 'op-2', throughEpoch: 1, throughSeq: 3 }),
  addMember: (c) => c.addMember(TH, { clientOpId: 'op-a', agentId: AGENT_B, shareLast: 0, expectHistoryGeneration: 1, expectEpoch: 1 }),
  removeMember: (c) => c.removeMember(TH, { agentId: AGENT_B, clientOpId: 'op-r', expectHistoryGeneration: 1, expectEpoch: 1 }),
  postMessage: (c) => c.postMessage(TH, { clientOpId: 'op-post', body: 'hi', mentions: [], expectHistoryGeneration: 1, expectEpoch: 1 }),
  getMessages: (c) => c.getMessages(TH, { beforeSeq: 3, limit: 50 }),
  syncThread: (c) => c.syncThread(TH, { afterSeq: 1, deliveriesSince: 0 }),
  markRead: (c) => c.markRead(TH, { epoch: 1, seq: 2 }),
  continueRound: (c) => c.continueRound(TH, { clientOpId: 'op-k', expectRound: 1, expectHistoryGeneration: 1, expectEpoch: 1 }),
  moveRecord: (c) => c.moveRecord(TH, {
    clientOpId: 'op-m', sourceRecordId: recId(1), mentions: [], expectHistoryGeneration: 1, expectEpoch: 1,
  }),
  registerAgent: (c) => c.registerAgent({
    agentId: AGENT_A, clientOpId: 'op-g', handle: 'duet', name: 'Duet', vendor: 'anthropic-duet', connectionId: 'c_abc',
  }),
  patchAgent: (c) => c.patchAgent(AGENT_A, { clientOpId: 'op-pa', handle: 'duet-2' }),
  replaceAgent: (c) => c.replaceAgent(AGENT_A, { clientOpId: 'op-re', expectGeneration: 3, newConnectionId: 'c_new' }),
  repairAgent: (c) => c.repairAgent(AGENT_A, { clientOpId: 'op-rp', expectGeneration: 3 }),
  disconnectAgent: (c) => c.disconnectAgent(AGENT_A, { clientOpId: 'op-d', expectGeneration: 3 }),
  probeAgent: (c) => c.probeAgent(AGENT_A, { clientOpId: 'op-pr' }),
  bindAgent: (c) => c.bindAgent(AGENT_A, { clientOpId: 'op-b', expectGeneration: 3 }),
};

class ScriptedThreads {
  readonly requests: V2Request[] = [];
  private readonly once = new Map<ThreadsHttpRouteName, Scripted[]>();

  replyOnce(name: ThreadsHttpRouteName, s: Scripted): void {
    const list = this.once.get(name) ?? [];
    list.push(s);
    this.once.set(name, list);
  }

  replyJsonOnce(name: ThreadsHttpRouteName, status: number, body: unknown, headers?: Record<string, string>): void {
    this.replyOnce(name, { status, body: JSON.stringify(body), headers });
  }

  handle(url: URL, init: RequestInit | undefined): Response {
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    const query: Record<string, string> = {};
    url.searchParams.forEach((v, k) => { query[k] = v; });
    const match = matchThreadsRoute(method, url.pathname);
    const name = match && match.name in VALID ? (match.name as ThreadsHttpRouteName) : 'unknown';
    this.requests.push({
      name, method, path: url.pathname, query, headers,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined,
    });
    if (name === 'unknown') return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
    const scripted = this.once.get(name)?.shift();
    if (scripted) {
      return new Response(scripted.body, { status: scripted.status, headers: { 'content-type': 'application/json', ...scripted.headers } });
    }
    return new Response(JSON.stringify(VALID[name]), { status: 200, headers: { 'content-type': 'application/json' } });
  }
}

let h: BridgeHarness;
let v2: ScriptedThreads;

function setup(env: NodeJS.ProcessEnv = {}): ThreadsTransport {
  const relay = new FakeRelay();
  v2 = new ScriptedThreads();
  const routedFetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname.startsWith(`${THREADS_API_BASE}/`)) {
      if (init?.signal?.aborted) return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      return Promise.resolve(v2.handle(url, init));
    }
    return relay.fetch(input, init);
  }) as typeof fetch;
  h = setupBridge({ relay, fetch: routedFetch, env });
  // Thread calls wait out the Bridge's start delay (the boot rule).
  vi.advanceTimersByTime(BRIDGE_START_DELAY_MS);
  return h.bridge.threads;
}

/** Runs a call while letting the device-wide request budget refill (fake timers). */
async function settle<T>(p: Promise<T>): Promise<T> {
  const outcome = p.then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e }));
  await vi.advanceTimersByTimeAsync(1000);
  const r = await outcome;
  if (r.ok) return r.v;
  throw r.e;
}

async function failure(p: Promise<unknown>): Promise<ThreadsTransportError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ThreadsTransportError) return e;
    throw e;
  }
  throw new Error('expected a ThreadsTransportError');
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  h?.bridge.dispose();
  vi.useRealTimers();
});

describe('ThreadsRelayClient routes', () => {
  it('has one method per HTTP route of the protocol', () => {
    const client = setup();
    expect(Object.keys(CALLS).sort()).toEqual([...THREADS_HTTP_ROUTE_NAMES].sort());
    expect(THREADS_HTTP_ROUTE_NAMES).toHaveLength(Object.keys(THREADS_ROUTES).length - 1);
    for (const name of THREADS_HTTP_ROUTE_NAMES) expect(typeof (client as unknown as Record<string, unknown>)[name]).toBe('function');
  });

  it('sends each route with its method and path, protocol 2, the device token, and returns the parsed answer', async () => {
    const client = setup();
    for (const name of THREADS_HTTP_ROUTE_NAMES) {
      const before = v2.requests.length;
      const out = await settle(CALLS[name](client));
      expect(out).toEqual(VALID[name]);
      expect(v2.requests).toHaveLength(before + 1);
      const req = v2.requests[before];
      expect(req.name).toBe(name);
      expect(req.method).toBe(THREADS_ROUTES[name].method);
      expect(req.headers.authorization).toBe(`Bearer ${h.relay.token}`);
      expect(req.headers['cyboflow-relay-protocol']).toBe(String(RELAY_THREADS_PROTOCOL_VERSION));
      expect(req.headers['cyboflow-app-version']).toBe('9.9.9-test');
    }
    // no protocol-1 request was made
    expect(h.relay.requests).toHaveLength(0);
  });

  it('encodes path parameters and queries, and sends bodies as JSON', async () => {
    const client = setup();
    await client.getEvents({ cursor: cursor(2, 41), limit: 100 });
    await client.deleteThread(AGENT_A, { opId: 'op-9', throughEpoch: 2, throughSeq: 0 });
    await client.deleteHistory({ opId: 'op-h' });
    await client.removeMember(TH, { agentId: AGENT_B, clientOpId: 'op-r', expectHistoryGeneration: 1, expectEpoch: 1 });
    await client.syncThread(TH, { afterSeq: 4, deliveriesSince: 12, limit: 50 });
    await client.getMessages(TH, {});
    const post = { clientOpId: 'op-post', body: 'hi @duet', mentions: [AGENT_A], expectHistoryGeneration: 2, expectEpoch: 3 };
    await client.postMessage(TH, post);
    const [events, del, hist, rm, sync, page, posted] = v2.requests;
    expect(events.query).toEqual({ cursor: '2:41', limit: '100' });
    expect(del.path).toBe(`${THREADS_API_BASE}/threads/${AGENT_A}`);
    expect(del.query).toEqual({ opId: 'op-9', throughEpoch: '2', throughSeq: '0' });
    expect(hist.query).toEqual({ opId: 'op-h' });
    expect(rm.query).toEqual({ agentId: AGENT_B, clientOpId: 'op-r', expectEpoch: '1', expectHistoryGeneration: '1' });
    expect(sync.query).toEqual({ afterSeq: '4', deliveriesSince: '12', limit: '50' });
    expect(page.query).toEqual({});
    expect(posted.path).toBe(`${THREADS_API_BASE}/threads/${TH}/messages`);
    expect(posted.body).toEqual(post);
    expect(posted.headers['content-type']).toBe('application/json');
    expect(events.body).toBeUndefined();
  });

  it('refuses a malformed path parameter or query number without a request', async () => {
    const client = setup();
    expect((await failure(client.postMessage('th_../x', {
      clientOpId: 'op', body: 'x', mentions: [], expectHistoryGeneration: 1, expectEpoch: 1,
    }))).kind).toBe('invalid');
    expect((await failure(client.patchAgent('not-an-agent', { clientOpId: 'op' }))).kind).toBe('invalid');
    const neg = await failure(client.getMessages(TH, { beforeSeq: -1 }));
    expect(neg.kind).toBe('invalid');
    expect(neg.maybeReachedServer).toBe(false);
    expect(v2.requests).toHaveLength(0);
  });
});

describe('ThreadsRelayClient response guards', () => {
  it('every route rejects a malformed answer as bad_response', async () => {
    const client = setup();
    for (const name of THREADS_HTTP_ROUTE_NAMES) {
      v2.replyJsonOnce(name, 200, { unexpected: true });
      const e = await failure(settle(CALLS[name](client)));
      expect(e.kind, name).toBe('bad_response');
      expect(e.code).toBe('invalid_shape');
      expect(e.retryable).toBe(true);
    }
  });

  it('every route rejects a non-JSON answer and a wrongly typed nested field', async () => {
    const client = setup();
    v2.replyOnce('getState', { status: 200, body: '<html>' });
    expect((await failure(client.getState())).code).toBe('invalid_json');
    v2.replyJsonOnce('getMessages', 200, { ...(VALID.getMessages as object), records: [{ ...recordView(TH, 2), seq: -1 }] });
    expect((await failure(client.getMessages(TH, {}))).kind).toBe('bad_response');
    v2.replyJsonOnce('getEvents', 200, { cursor: cursor(1, 2), more: false, rows: [{ type: 'mystery', changeSeq: 2 }] });
    expect((await failure(client.getEvents({ cursor: cursor(1, 1) }))).kind).toBe('bad_response');
    v2.replyJsonOnce('syncThread', 200, { ...(VALID.syncThread as object), deliveries: [{ ...deliveryView(recId(2)), state: 'lost' }] });
    expect((await failure(client.syncThread(TH, { afterSeq: 0, deliveriesSince: 0 }))).kind).toBe('bad_response');
  });

  it('accepts the resync and reset feed answers', async () => {
    const client = setup();
    v2.replyJsonOnce('getEvents', 200, { resync: true });
    expect(await client.getEvents({ cursor: cursor(1, 1) })).toEqual({ resync: true });
    v2.replyJsonOnce('getEvents', 200, { reset: true, epoch: 3 });
    expect(await client.getEvents({ cursor: cursor(1, 1) })).toEqual({ reset: true, epoch: 3 });
  });
});

describe('ThreadsRelayClient gates', () => {
  it('lets lifecycle calls through a closed entitlement gate and refuses the rest without network', async () => {
    const client = setup();
    h.bridge.runtime.onNotEntitled();
    expect(h.bridge.runtime.status()).toEqual({ state: 'not_entitled' });
    await client.getState();
    await client.putSettings({ clientOpId: 'op-off', history: 'off' });
    await client.deleteHistory({ opId: 'op-1' });
    await client.deleteThread(TH, { opId: 'op-2' });
    expect(v2.requests.map((r) => r.name)).toEqual(['getState', 'putSettings', 'deleteHistory', 'deleteThread']);

    const refused = await failure(client.postMessage(TH, {
      clientOpId: 'op', body: 'x', mentions: [], expectHistoryGeneration: 1, expectEpoch: 1,
    }));
    expect(refused.kind).toBe('paused');
    expect(refused.code).toBe('not_entitled');
    expect(refused.maybeReachedServer).toBe(false);
    // switching the option ON (or anything besides the bare switch-off body) needs the entitlement
    expect((await failure(client.putSettings({ clientOpId: 'op-on', history: 'on' }))).kind).toBe('paused');
    expect((await failure(client.putSettings({ clientOpId: 'op-x', history: 'off', userDisplayName: null }))).kind).toBe('paused');
    expect(v2.requests).toHaveLength(4);
  });

  it('availability answers for lifecycle calls separately: a closed entitlement gate holds back only the rest', () => {
    const client = setup();
    expect(client.availability({ lifecycle: true }).state).toBe('ok');
    h.bridge.runtime.onNotEntitled();
    expect(client.availability().state).toBe('not_entitled');
    expect(client.availability({ lifecycle: true })).toEqual({ state: 'ok', message: null, retryAt: null });
    // the update gate holds back neither
    h.bridge.runtime.onUpdateRequired(2, 2);
    expect(client.availability().state).toBe('ok');
    expect(client.availability({ lifecycle: true }).state).toBe('ok');
  });

  it('lifecycle availability still reports a stopped Bridge, a signed-out device and the kill switch', () => {
    const killed = setup({ [THREADS_KILL_SWITCH_ENV]: '1' });
    expect(killed.availability({ lifecycle: true }).state).toBe('disabled');
    h.bridge.dispose();
    const client = setup();
    h.cloud.signOut();
    expect(client.availability({ lifecycle: true }).state).toBe('signed_out');
    h.bridge.stop();
    expect(client.availability({ lifecycle: true }).state).toBe('disabled');
  });

  it('a lifecycle success does not reopen the protocol-1 entitlement gate', async () => {
    const client = setup();
    h.bridge.runtime.onNotEntitled();
    await client.getState();
    expect(h.bridge.runtime.status()).toEqual({ state: 'not_entitled' });
  });

  it('the protocol-1 update gate does not block thread calls', async () => {
    const client = setup();
    h.bridge.runtime.onUpdateRequired(2, 2);
    expect(h.bridge.runtime.status().state).toBe('needs_update');
    expect(client.availability().state).toBe('ok');
    await client.getSnapshot();
    expect(v2.requests).toHaveLength(1);
    const v1 = await h.bridge.relay.createConnection({ transport: 'relay-mcp' }).catch((e: unknown) => e);
    expect(v1).toBeInstanceOf(RelayHttpError);
    expect((v1 as RelayHttpError).kind).toBe('paused');
  });

  it('signed out: no request, paused', async () => {
    const client = setup();
    h.cloud.token = null;
    const e = await failure(client.getState());
    expect(e.kind).toBe('paused');
    expect(e.code).toBe('signed_out');
    expect(v2.requests).toHaveLength(0);
    expect(client.identity()).toEqual({ origin: 'https://cloud.test', accountId: 'acct_1', deviceId: 'dev_1' });
  });

  it('a call pinned to an identity is sent only as that origin, account and device', async () => {
    const client = setup();
    const before = client.identity()!;
    expect(await client.getSnapshot({ expectIdentity: before })).toEqual(VALID.getSnapshot);
    // a sign-in switch between reading the identity and sending
    h.cloud.signIn(fakeDevice({ accountId: 'acct_2', deviceId: 'dev_2' }));
    const e = await failure(client.getSnapshot({ expectIdentity: before }));
    expect([e.kind, e.code, e.maybeReachedServer]).toEqual(['paused', THREADS_IDENTITY_CHANGED_CODE, false]);
    expect((await failure(client.getState({ expectIdentity: { ...client.identity()!, origin: 'https://other.test' } }))).code)
      .toBe(THREADS_IDENTITY_CHANGED_CODE);
    expect(v2.requests).toHaveLength(1);
    // the new identity is accepted, and a pin that names nothing different changes nothing
    await client.getState({ expectIdentity: client.identity()! });
    await client.getState();
    expect(v2.requests).toHaveLength(3);
    // a refused call never touches the runtime
    expect(h.bridge.runtime.status().state).toBe('ready');
  });

  it('the agent-threads kill switch sends nothing and reports disabled', async () => {
    const client = setup({ [THREADS_KILL_SWITCH_ENV]: '1' });
    expect(client.availability().state).toBe('disabled');
    const e = await failure(client.getState());
    expect(e.kind).toBe('paused');
    expect(e.code).toBe(THREADS_KILLED_CODE);
    expect(v2.requests).toHaveLength(0);
    // the Bridge itself is unaffected
    expect(h.bridge.runtime.availability().state).toBe('ok');
  });

  it('inside the Bridge\'s start delay thread calls are refused without network', async () => {
    const client = setup();
    h.bridge.stop();
    h.bridge.start();
    expect(client.availability()).toMatchObject({ state: 'unavailable' });
    const e = await failure(client.getSnapshot());
    expect(e).toMatchObject({ kind: 'paused', code: THREADS_NOT_STARTED_CODE });
    expect(v2.requests).toHaveLength(0);
    vi.advanceTimersByTime(BRIDGE_START_DELAY_MS);
    expect(client.availability().state).toBe('ok');
  });

  it('a stopped Bridge refuses thread calls without network', async () => {
    const client = setup();
    h.bridge.stop();
    const e = await failure(client.getSnapshot());
    expect(e.kind).toBe('paused');
    expect(client.availability().state).toBe('disabled');
    expect(v2.requests).toHaveLength(0);
  });
});

// ---- Errors -------------------------------------------------------------------------------------------

type Field = (typeof THREADS_ERRORS)[ThreadsErrorCode]['fields'][number];
const SAMPLE: Record<Field, unknown> = {
  historyGeneration: 4, epoch: 2, generation: 5, connectionId: 'c_abc', round: 3, operation: 'replace', threadId: TH,
  max: 8, agentId: AGENT_A, agentIds: [AGENT_B], handle: 'duet', recordId: recId(9), retryAfter: 7,
  inReplyToThreadId: groupId(2), field: 'clientOpId', required: 'bridge', min: 2,
  clientOpId: 'op-conflict', reason: 'revoked',
};

function detailsFor(code: ThreadsErrorCode): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const fields: readonly Field[] = THREADS_ERRORS[code].fields;
  for (const f of fields) out[f] = SAMPLE[f];
  return out;
}

describe('ThreadsRelayClient error table', () => {
  it.each(Object.keys(THREADS_ERRORS) as ThreadsErrorCode[])('%s maps to its failure kind with typed details', async (code) => {
    const client = setup();
    const details = detailsFor(code);
    v2.replyJsonOnce('postMessage', THREADS_ERRORS[code].status, { error: code, message: 'x', details });
    const e = await failure(CALLS.postMessage(client));
    expect(e.kind).toBe(THREADS_CODE_FAILURE_KIND[code]);
    expect(e.threadsCode).toBe(code);
    expect(e.code).toBe(code);
    expect(e.hasCode(code)).toBe(true);
    expect(e.httpStatus).toBe(THREADS_ERRORS[code].status);
    expect(e.detailsOf(code)).toEqual(details);
    expect(e.message).not.toContain('x"');
    // Thread failures never move the protocol-1 runtime, except the account-wide device and entitlement facts.
    const st = h.bridge.runtime.status();
    if (THREADS_CODE_FAILURE_KIND[code] === 'device_auth') expect(st.state).toBe('needs_sign_in');
    else if (THREADS_CODE_FAILURE_KIND[code] === 'not_entitled') expect(st.state).toBe('not_entitled');
    else expect(st.state).toBe('ready');
    expect(h.bridge.runtime.budget.blockedUntil()).toBe(0);
  });

  it('drops a detail field that fails validation and keeps the code', async () => {
    const client = setup();
    v2.replyJsonOnce('postMessage', 409, { error: THREADS_ERROR_CODES.stale_generation, details: { historyGeneration: 'nine', extra: 1 } });
    const e = await failure(CALLS.postMessage(client));
    expect(e.hasCode(THREADS_ERROR_CODES.stale_generation)).toBe(true);
    expect(e.detailsOf(THREADS_ERROR_CODES.stale_generation)).toEqual({});
    expect(e.detailsOf(THREADS_ERROR_CODES.stale_epoch)).toBeNull();
    expect(e.kind).toBe('stale');
  });

  it('a code answered with a status other than its table status falls back to the status rules', async () => {
    const client = setup();
    v2.replyJsonOnce('postMessage', 409, { error: THREADS_ERROR_CODES.thread_deleted });
    const e = await failure(CALLS.postMessage(client));
    expect(e.threadsCode).toBeNull();
    expect(e.kind).toBe('unexpected');
    expect(e.httpStatus).toBe(409);
  });

  it('retry delays come from Retry-After, else details.retryAfter in seconds', async () => {
    const client = setup();
    v2.replyJsonOnce('getSnapshot', 503, { error: THREADS_ERROR_CODES.recovering, details: { retryAfter: 7 } });
    const a = await failure(client.getSnapshot());
    expect(a.kind).toBe('unavailable');
    expect(a.retryAfterMs).toBe(7000);
    expect(a.retryable).toBe(true);
    v2.replyJsonOnce('getSnapshot', 503, { error: THREADS_ERROR_CODES.recovering, details: { retryAfter: 7 } }, { 'Retry-After': '3' });
    expect((await failure(client.getSnapshot())).retryAfterMs).toBe(3000);
    v2.replyJsonOnce('getSnapshot', 429, { error: THREADS_ERROR_CODES.rate_limited }, { 'Retry-After': '9' });
    const rl = await failure(client.getSnapshot());
    expect(rl.kind).toBe('rate_limited');
    expect(rl.retryAfterMs).toBe(9000);
  });

  it('threads switched off on the server leave the protocol-1 Bridge untouched', async () => {
    const client = setup();
    v2.replyJsonOnce('getSnapshot', 503, { error: THREADS_ERROR_CODES.threads_disabled });
    const e = await failure(client.getSnapshot());
    expect(e.kind).toBe('threads_disabled');
    expect(e.retryable).toBe(false);
    expect(e.retryAfterMs).not.toBeNull();
    expect(h.bridge.runtime.budget.blockedUntil()).toBe(0);
    vi.advanceTimersByTime(10 * 60_000);
    expect(h.bridge.runtime.status().state).toBe('ready');
    await h.bridge.relay.createConnection({ transport: 'relay-mcp' });
    expect(h.relay.requests).toHaveLength(1);
  });

  it('a relay with no thread API (404 not_found where a route names no resource) reads as threads switched off, never a refusal', async () => {
    const client = setup();
    v2.replyJsonOnce('registerAgent', 404, { error: 'not_found' });
    const reg = await failure(CALLS.registerAgent(client));
    expect([reg.kind, reg.code, reg.httpStatus]).toEqual(['threads_disabled', THREADS_UNAVAILABLE_CODE, 404]);
    v2.replyOnce('getSnapshot', { status: 404, body: 'Not Found' });
    expect((await failure(client.getSnapshot())).kind).toBe('threads_disabled');
    // A route that names a thread or an agent keeps the protocol's not_found: that resource may really be missing.
    v2.replyJsonOnce('postMessage', 404, { error: 'not_found' });
    expect((await failure(CALLS.postMessage(client))).kind).toBe(THREADS_CODE_FAILURE_KIND.not_found);
    v2.replyJsonOnce('registerAgent', 409, { error: THREADS_ERROR_CODES.connection_unavailable, details: { connectionId: 'c_x' } });
    expect((await failure(CALLS.registerAgent(client))).kind).toBe('conflict');
    expect(h.bridge.runtime.status().state).toBe('ready');
  });

  it('an unsupported thread protocol is update_required for the caller, not for the Bridge', async () => {
    const client = setup();
    v2.replyJsonOnce('getState', 426, { error: THREADS_ERROR_CODES.unsupported_protocol, details: { min: 3, max: 3 } });
    const e = await failure(client.getState());
    expect(e.kind).toBe('update_required');
    expect(e.detailsOf(THREADS_ERROR_CODES.unsupported_protocol)).toEqual({ min: 3, max: 3 });
    expect(h.bridge.runtime.status().state).toBe('ready');
  });

  it('a lost response is a network failure that may have reached the server', async () => {
    const client = setup();
    const fetchSpy = vi.spyOn(v2, 'handle').mockImplementationOnce(() => { throw new TypeError('fetch failed'); });
    const e = await failure(client.postMessage(TH, {
      clientOpId: 'op', body: 'x', mentions: [], expectHistoryGeneration: 1, expectEpoch: 1,
    }));
    expect(e.kind).toBe('network');
    expect(e.maybeReachedServer).toBe(true);
    expect(e.retryable).toBe(true);
    fetchSpy.mockRestore();
    // a thread network failure never starts the Bridge's offline clock
    vi.advanceTimersByTime(OFFLINE_GRACE_MS + 1);
    expect(h.bridge.runtime.status().state).toBe('ready');
    expect(h.bridge.runtime.budget.blockedUntil()).toBe(0);
  });

  it('a malformed answer or a 5xx without a protocol code never moves the Bridge runtime', async () => {
    const client = setup();
    v2.replyJsonOnce('getSnapshot', 200, { unexpected: true });
    expect((await failure(client.getSnapshot())).code).toBe('invalid_shape');
    v2.replyOnce('getState', { status: 200, body: '<html>' });
    expect((await failure(client.getState())).code).toBe('invalid_json');
    v2.replyJsonOnce('getSnapshot', 503, {}, { 'Retry-After': '30' });
    expect((await failure(client.getSnapshot())).kind).toBe('unavailable');
    v2.replyJsonOnce('getSnapshot', 500, {});
    expect((await failure(client.getSnapshot())).kind).toBe('server_error');
    expect(h.bridge.runtime.budget.blockedUntil()).toBe(0);
    vi.advanceTimersByTime(OFFLINE_GRACE_MS + 1);
    expect(h.bridge.runtime.status().state).toBe('ready');
  });

  it('control: a transient failure reported to the runtime does show degraded after the offline grace', () => {
    setup();
    h.bridge.runtime.onTransientFailure('network', 0);
    expect(h.bridge.runtime.status().state).toBe('ready');
    vi.advanceTimersByTime(OFFLINE_GRACE_MS + 1);
    expect(h.bridge.runtime.status().state).toBe('degraded');
  });

  it('an aborted call rejects as a network failure', async () => {
    const client = setup();
    const ac = new AbortController();
    ac.abort();
    const e = await failure(client.getState({ signal: ac.signal }));
    expect(e.kind).toBe('network');
  });

  it('maps every non-protocol relay error kind', () => {
    const kinds: RelayErrorKind[] = ['signed_out', 'network', 'server_error', 'not_found', 'too_large', 'unexpected'];
    expect(kinds.map((kind) => toThreadsTransportError(new RelayHttpError({ status: 0, code: kind, kind })).kind))
      .toEqual(['paused', 'network', 'server_error', 'not_found', 'invalid', 'unexpected']);
    expect(toThreadsTransportError(new Error('boom')).kind).toBe('unexpected');
    expect(toThreadsTransportError(new Error('boom')).message).not.toContain('boom');
  });
});

describe('thread relay kinds as connector errors', () => {
  it('maps each new relay kind to a ConnectorError kind', () => {
    const mk = (kind: RelayErrorKind, code: string): RelayHttpError => new RelayHttpError({ status: 409, code, kind });
    expect(toConnectorError(mk('threads_stale', 'stale_epoch'), 'connect').kind).toBe('conflict');
    expect(toConnectorError(mk('threads_conflict', 'not_member'), 'connect').code).toBe('not_member');
    expect(toConnectorError(mk('store_full', 'store_full'), 'connect').kind).toBe('conflict');
    expect(toConnectorError(mk('threads_gone', 'thread_deleted'), 'connect').kind).toBe('not_found');
    expect(toConnectorError(mk('threads_disabled', 'threads_disabled'), 'connect').kind).toBe('retryable');
  });
});

describe('Bridge wiring', () => {
  it('returns the thread transport with a cloud account handle, and nothing in a release build', () => {
    const relay = new FakeRelay();
    const cloud = new FakeCloud({ fetch: relay.fetch });
    const withCloud = wireBridgeConnector(new FakeCore(cloud), { createWebSocket: null, env: {} });
    expect(withCloud.threads).toBeDefined();
    expect(withCloud.threads?.identity()).toEqual({ origin: 'https://cloud.test', accountId: 'acct_1', deviceId: 'dev_1' });
    const release = wireBridgeConnector(new FakeCore(null), { createWebSocket: null, env: {} });
    expect(release.threads).toBeUndefined();
  });
});
