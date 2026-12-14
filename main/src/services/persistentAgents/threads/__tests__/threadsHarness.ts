/**
 * Test harness for the agent-thread workers: machines (a store over the threads test database, a device of the
 * in-memory thread store double, the workers) that share one clock with that double, a transport whose
 * signed-in device a test can switch, and helpers to set up an account with registered, bound agents.
 */
import type Database from 'better-sqlite3';
import { isHomeThreadId, type ThreadsWriteExpectation } from '../../../../../../shared/types/relayProtocol';
import { PersistentAgentStore } from '../../../../orchestrator/persistentAgents/persistentAgentStore';
import type { ThreadMessageRow, ThreadsIdentity } from '../../../../orchestrator/persistentAgents/rows';
import type { LoggerLike } from '../../../../orchestrator/types';
import { THREADS_HTTP_ROUTE_NAMES, type ThreadsHttpRouteName, type ThreadsTransport } from '../../threadsContract';
import { THREADS_RESPONSE_GUARDS } from '../../connectors/bridge/threadsGuards';
import { FakeThreadsRelay, type FakeThreadsDevice } from '../../connectors/bridge/__tests__/fakeThreadsRelay';
import { makeThreadsTestDb } from '../../__tests__/threadsFixtures';
import { ThreadFeed, type ThreadFeedDeps } from '../threadFeed';
import { PostOutbox, type PostOutboxDeps } from '../postOutbox';
import { HistoryPager } from '../historyPager';
import { ThreadDeletes, type ThreadDeletesDeps } from '../threadDeletes';
import { ThreadManagement } from '../threadManagement';
import { HistorySettings } from '../historySettings';
import { BRIDGE_FIXTURE_DEFINITION } from '../../../../../../shared/types/__tests__/persistentAgentsFixtures';
import type { ConnectInput, PairingPayload } from '../../../../../../shared/types/persistentAgents';
import type { ConnectOutcome, ConnectRequest } from '../../connectorContract';
import type { CreatedAgentConnection, DetachedConnection } from '../../connectionService';
import { createFakeConnector } from '../../__tests__/fakeConnector';
import type { AgentLifecycleConnections } from '../agentLifecycle';

export const AGENT_A = '11111111-2222-4333-8444-555555555555';
export const AGENT_B = '66666666-7777-4888-9999-aaaaaaaaaaaa';
export const GROUP = `th_${'a'.repeat(25)}b`;
export const GROUP_2 = `th_${'a'.repeat(25)}c`;

export const START_MS = Date.parse('2026-12-02T12:00:00.000Z');

/** One clock for the relay double, the stores and the workers. */
export class SharedClock {
  constructor(readonly relay: FakeThreadsRelay) {}
  now = (): Date => new Date(this.relay.nowMs);
  advance(ms: number): void {
    this.relay.advance(ms);
  }
}

export class SpyLogger implements LoggerLike {
  readonly entries: Array<{ level: string; message: string }> = [];
  info(message: string): void { this.entries.push({ level: 'info', message }); }
  warn(message: string): void { this.entries.push({ level: 'warn', message }); }
  error(message: string): void { this.entries.push({ level: 'error', message }); }
  debug(message: string): void { this.entries.push({ level: 'debug', message }); }
}

/** Every answer must pass the thread client's own response guard for that route. */
export function checked(t: ThreadsTransport): ThreadsTransport {
  const routes = new Set<string>(THREADS_HTTP_ROUTE_NAMES);
  return new Proxy(t, {
    get(target, prop, receiver) {
      const v: unknown = Reflect.get(target, prop, receiver);
      if (typeof v !== 'function') return v;
      const fn = v as (...args: unknown[]) => unknown;
      if (typeof prop !== 'string' || !routes.has(prop)) return fn.bind(target);
      return async (...args: unknown[]) => {
        const out = await (fn.apply(target, args) as Promise<unknown>);
        if (!THREADS_RESPONSE_GUARDS[prop as ThreadsHttpRouteName](out)) {
          throw new Error(`the double answered ${prop} with a shape the thread client rejects`);
        }
        return out;
      };
    },
  });
}

/** A transport that forwards to whichever device is signed in on this machine now (a test switches it). */
export class SwitchableTransport {
  current: ThreadsTransport;
  readonly transport: ThreadsTransport;

  constructor(initial: ThreadsTransport) {
    this.current = initial;
    const target = (): ThreadsTransport => this.current;
    this.transport = new Proxy({} as ThreadsTransport, {
      get(_target, prop) {
        const t = target();
        const v: unknown = Reflect.get(t, prop);
        return typeof v === 'function' ? (v as (...args: unknown[]) => unknown).bind(t) : v;
      },
    });
  }

  use(t: ThreadsTransport): void {
    this.current = t;
  }
}

export interface Machine {
  name: string;
  raw: Database.Database;
  store: PersistentAgentStore;
  device: FakeThreadsDevice;
  switcher: SwitchableTransport;
  transport: ThreadsTransport;
  identity: ThreadsIdentity;
  logger: SpyLogger;
  seamErrors: Array<{ seam: string; err: unknown }>;
  env: { running: boolean; killed: boolean; doorbellOpen: boolean };
  feed: ThreadFeed;
  outbox: PostOutbox;
  pager: HistoryPager;
  /** The delete runner (started; tests drive it with runNow()). */
  deletes: ThreadDeletes;
  /** Thread create, change, delete and clear (onChanged is a no-op: tests run the feed themselves). */
  management: ThreadManagement;
  history: HistorySettings;
}

let machineNo = 0;

/** A timer handle that never fires. */
export function inertTimer(): ReturnType<typeof setInterval> {
  const t = setInterval(() => undefined, 1 << 30);
  clearInterval(t);
  return t;
}

export function makeMachine(
  relay: FakeThreadsRelay, clock: SharedClock,
  opts: {
    name?: string; feed?: Partial<ThreadFeedDeps>; outbox?: Partial<PostOutboxDeps>; deletes?: Partial<ThreadDeletesDeps>;
    pagerSeedsSync?: boolean;
    /** Ids the store mints (default: `<name>-NNNNN`; uuidIds() when agents are registered with the relay). */
    newId?: () => string;
  } = {},
): Machine {
  const { raw, db } = makeThreadsTestDb();
  machineNo += 1;
  const tag = opts.name ?? `m${machineNo}`;
  let ids = 0;
  const store = new PersistentAgentStore(db, { now: clock.now, newId: opts.newId ?? (() => `${tag}-${String(++ids).padStart(5, '0')}`) });
  const device = relay.device({ deviceId: `dev_${tag}` });
  const switcher = new SwitchableTransport(checked(device));
  const logger = new SpyLogger();
  const seamErrors: Array<{ seam: string; err: unknown }> = [];
  const env = { running: true, killed: false, doorbellOpen: false };
  const pager = new HistoryPager({
    store,
    transport: switcher.transport,
    isRunning: () => env.running,
    isThreadsKilled: () => env.killed,
    logger,
    captureSeamError: (seam, err) => { seamErrors.push({ seam, err }); },
  });
  const feed = new ThreadFeed({
    store,
    transport: switcher.transport,
    isRunning: () => env.running,
    isThreadsKilled: () => env.killed,
    now: clock.now,
    // Driven by runNow() in these tests; the cadence tests pass real (faked) timers.
    setInterval: () => inertTimer(),
    clearInterval: () => undefined,
    logger,
    captureSeamError: (seam, err) => { seamErrors.push({ seam, err }); },
    doorbellOpen: () => env.doorbellOpen,
    hasPendingPosts: (identity) => store.hasPendingThreadPosts(identity),
    ...(opts.pagerSeedsSync ? { history: pager } : {}),
    ...opts.feed,
  });
  const outbox = new PostOutbox({
    store,
    transport: switcher.transport,
    isRunning: () => env.running,
    isThreadsKilled: () => env.killed,
    now: clock.now,
    jitter: () => 1,
    setInterval: () => inertTimer(),
    clearInterval: () => undefined,
    logger,
    captureSeamError: (seam, err) => { seamErrors.push({ seam, err }); },
    onPosted: () => feed.noteActivity(),
    onRefreshNeeded: () => feed.kick(),
    ...opts.outbox,
  });
  const deletes = new ThreadDeletes({
    store,
    transport: switcher.transport,
    isRunning: () => env.running,
    isThreadsKilled: () => env.killed,
    now: clock.now,
    logger,
    captureSeamError: (seam, err) => { seamErrors.push({ seam, err }); },
    ...opts.deletes,
  });
  deletes.start();
  const management = new ThreadManagement({
    store, transport: switcher.transport, deletes, isRunning: () => env.running, isThreadsKilled: () => env.killed, logger,
  });
  const history = new HistorySettings({
    store, transport: switcher.transport, deletes, isRunning: () => env.running, isThreadsKilled: () => env.killed, logger,
  });
  return {
    name: tag, raw, store, device, switcher, transport: switcher.transport,
    identity: { origin: relay.origin, accountId: relay.accountId }, logger, seamErrors, env, feed, outbox, pager, deletes,
    management, history,
  };
}

let uuidNo = 0;
/** Deterministic lowercase RFC 4122 ids (agent ids must be UUIDs on the relay). */
export function uuidIds(): () => string {
  const machine = (++uuidNo).toString(16).padStart(4, '0');
  let n = 0;
  return () => `00000000-${machine}-4000-8000-${(++n).toString(16).padStart(12, '0')}`;
}

/**
 * A Bridge agent created on this machine the way connect() leaves it: agent row, current connection with its
 * remote create finished (remote_json of the signed-in account, a relay connection the double knows), home
 * thread. Not registered with the directory.
 */
export async function seedLocalAgent(
  m: Machine, relay: FakeThreadsRelay,
  opts: { displayName?: string; handle?: string; transport?: 'relay-mcp' | 'relay-http'; accountId?: string } = {},
): Promise<{ agentId: string; connectionId: string; relayConnectionId: string }> {
  const transport = opts.transport ?? 'relay-mcp';
  const created = await m.store.createAgent({
    agent: { displayName: opts.displayName ?? 'Muse', vendor: 'other', ...(opts.handle ? { handle: opts.handle } : {}) },
    connection: {
      kind: 'bridge', connectorId: 'bridge', connectorVersion: 1, transport, credentialId: null,
      descriptor: BRIDGE_FIXTURE_DEFINITION.capabilities,
    },
  });
  const relayConnectionId = await completeBridgeCreate(m, relay, created.connectionId, { transport, accountId: opts.accountId });
  return { agentId: created.agentId, connectionId: created.connectionId, relayConnectionId };
}

/** Finish a connection's remote create with a relay connection the double knows (as the Bridge's connect does). */
export async function completeBridgeCreate(
  m: Machine, relay: FakeThreadsRelay, connectionId: string,
  opts: { transport?: 'relay-mcp' | 'relay-http'; accountId?: string } = {},
): Promise<string> {
  const transport = opts.transport ?? 'relay-mcp';
  const relayConnectionId = relay.createConnection(transport);
  await m.store.completeConnectionCreate(connectionId, {
    remoteId: relayConnectionId,
    remote: {
      v: 1, origin: relay.origin, accountId: opts.accountId ?? relay.accountId, relayConnectionId, transport, label: null,
      mcpUrl: 'https://cloud.test/mcp', httpBase: 'https://cloud.test/h', pairingIssuedAt: null, pairedClient: null,
      pairCalledAt: null, firstInboundAt: null, firstPickupAt: null, relayState: 'active',
    },
    transport, inboundCursor: null, relayEpoch: null, pairing: null, facts: [],
  });
  return relayConnectionId;
}

let ops = 0;
export const op = (p: string): string => `${p}-${++ops}`;

/** Register and bind agents on the relay through `device` (as the machine that created them would). */
export async function registerAgents(relay: FakeThreadsRelay, device: ThreadsTransport, agents: string[] = [AGENT_A]): Promise<void> {
  const handles = ['duet', 'muse', 'scout'];
  for (const [i, id] of agents.entries()) {
    const conn = relay.createConnection();
    await device.registerAgent({ agentId: id, clientOpId: op('reg'), handle: handles[i] ?? `agent-${i}`, name: handles[i] ?? 'Agent', vendor: 'v', connectionId: conn });
    await device.bindAgent(id, { clientOpId: op('bind'), expectGeneration: 1 });
  }
}

export function expectation(relay: FakeThreadsRelay): ThreadsWriteExpectation {
  return { expectHistoryGeneration: relay.accountState().historyGeneration, expectEpoch: relay.epoch };
}

/** A home thread's own member_joined record: every home thread starts with it, at seq 1. */
export function isHomeJoinRow(row: ThreadMessageRow): boolean {
  if (row.record_kind !== 'system' || !isHomeThreadId(row.thread_id) || row.system_json === null) return false;
  try {
    const sys = JSON.parse(row.system_json) as { code?: unknown; agentId?: unknown };
    return sys.code === 'member_joined' && sys.agentId === row.thread_id;
  } catch {
    return false;
  }
}

/** The double's records of a thread, without a home thread's own join record (see isHomeJoinRow). */
export function relayRecords(relay: FakeThreadsRelay, threadId: string): ReturnType<FakeThreadsRelay['records']> {
  return relay.records(threadId).filter((r) => !(isHomeThreadId(threadId) && r.system?.code === 'member_joined' && r.system.agentId === threadId));
}

/**
 * The machine's local rows of a thread in display order, with what a test usually asserts. A home thread's own
 * join record is left out (see isHomeJoinRow): the tests list what was written after it.
 */
export function localRows(m: Machine, threadId: string): ThreadMessageRow[] {
  return m.store.getThreadMessagePage(threadId, null, 1000).rows.map((r) => r.row).filter((r) => !isHomeJoinRow(r));
}

export function bodies(m: Machine, threadId: string): string[] {
  return localRows(m, threadId).map((r) => r.body);
}

/** The routes this device called since `from` (an index into relay.requests). */
export function routesSince(relay: FakeThreadsRelay, deviceId: string, from: number): string[] {
  return relay.requests.slice(from).filter((r) => r.deviceId === deviceId).map((r) => r.route);
}

/**
 * Run `hook` after the double answered `route` on this machine and before the answer reaches the caller (another
 * machine's change and a feed apply landing while the call was out). Returns a function that removes it.
 */
export function afterAnswer(m: Machine, route: ThreadsHttpRouteName, hook: () => Promise<void>): () => void {
  const inner = m.switcher.current;
  m.switcher.use(new Proxy(inner, {
    get(target, prop, receiver) {
      const v: unknown = Reflect.get(target, prop, receiver);
      if (typeof v !== 'function') return v;
      const fn = v as (...args: unknown[]) => unknown;
      if (prop !== route) return fn.bind(target);
      return async (...args: unknown[]) => {
        const out = await (fn.apply(target, args) as Promise<unknown>);
        await hook();
        return out;
      };
    },
  }));
  return () => m.switcher.use(inner);
}

const stubConnector = createFakeConnector().connector;
/** The pairing code lifecycleConnections hands out. */
export const LIFECYCLE_PAIRING_CODE = 'AMBER-OTTER-1234';
const CODE = LIFECYCLE_PAIRING_CODE;

function pairingFor(connectionId: string, relayConnectionId: string): PairingPayload {
  return {
    kind: 'bridge', connectionId, transport: 'relay-mcp', mcpUrl: `https://cloud.test/mcp/${relayConnectionId}`,
    httpBase: 'https://cloud.test/h', pairingCode: CODE, pairingExpiresAt: '2099-01-01T00:00:00.000Z',
    oneTimeToken: null, instructionBrief: null,
  };
}

/**
 * The connector side of AgentLifecycle (AgentLifecycleConnections) over a machine's store and the relay double's v1
 * create and revoke; `revoked` lists the relay connections it revoked, `remembered` the pairing payloads.
 */
export function lifecycleConnections(m: Machine, relay: FakeThreadsRelay) {
  const remembered = new Map<string, PairingPayload | null>();
  const revoked: string[] = [];
  const outcomeFor = (relayConnectionId: string, connectionId: string): ConnectOutcome => ({
    remoteId: relayConnectionId,
    remote: {
      v: 1, origin: relay.origin, accountId: relay.accountId, relayConnectionId, transport: 'relay-mcp', label: null,
      mcpUrl: `https://cloud.test/mcp/${relayConnectionId}`, httpBase: 'https://cloud.test/h', pairingIssuedAt: null,
      pairedClient: null, pairCalledAt: null, firstInboundAt: null, firstPickupAt: null, relayState: 'active',
    },
    transport: 'relay-mcp', inboundCursor: null, relayEpoch: null, pairing: pairingFor(connectionId, relayConnectionId), facts: [],
  });
  const row = {
    kind: 'bridge' as const, connectorId: 'bridge', connectorVersion: 1, transport: 'relay-mcp' as const, credentialId: null,
    descriptor: BRIDGE_FIXTURE_DEFINITION.capabilities,
  };
  const connections: AgentLifecycleConnections = {
    async createAgentConnection(input: ConnectInput, identity) {
      const created = await m.store.createAgent({ agent: input.agent, connection: row, identity });
      const relayConnectionId = await completeBridgeCreate(m, relay, created.connectionId);
      const outcome = outcomeFor(relayConnectionId, created.connectionId);
      const req: ConnectRequest = {
        connectionId: created.connectionId,
        agent: { id: created.agentId, handle: created.handle, displayName: input.agent.displayName, vendor: input.agent.vendor },
        input: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' }, credential: null,
      };
      const out: CreatedAgentConnection = {
        agentId: created.agentId, connectionId: created.connectionId, handle: created.handle,
        displayName: input.agent.displayName, vendor: input.agent.vendor, relayConnectionId, pairing: outcome.pairing,
        undo: { connector: stubConnector, req, outcome },
      };
      return out;
    },
    async discardCreatedAgent(created, opts) {
      if (opts.revoke) {
        relay.v1Revoke(created.relayConnectionId);
        revoked.push(created.relayConnectionId);
      }
      await m.store.abortConnectionCreate(created.connectionId, 'Not added to the account');
    },
    async createDetachedConnection(agent) {
      const relayConnectionId = relay.createConnection();
      const connectionId = m.store.newId();
      const outcome = outcomeFor(relayConnectionId, connectionId);
      const req: ConnectRequest = {
        connectionId, agent: { id: agent.id, handle: agent.handle, displayName: agent.display_name, vendor: 'other' },
        input: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' }, credential: null,
      };
      const d: DetachedConnection = { connectionId, row, outcome, relayConnectionId, undo: { connector: stubConnector, req, outcome } };
      return d;
    },
    async discardDetached(d) {
      relay.v1Revoke(d.relayConnectionId);
      revoked.push(d.relayConnectionId);
    },
    async revokeUnclaimed(connectionId) {
      const remoteId = m.store.getConnectionRow(connectionId)?.remote_id;
      if (remoteId) {
        relay.v1Revoke(remoteId);
        revoked.push(remoteId);
      }
    },
    rememberPairing(relayConnectionId, _generation, payload) {
      remembered.set(relayConnectionId, payload);
    },
  };
  return { connections, remembered, revoked };
}
