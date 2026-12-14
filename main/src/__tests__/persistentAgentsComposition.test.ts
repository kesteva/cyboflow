/**
 * persistentAgentsComposition: boot gating, the thread workers (feed, post outbox, directory registration) wired
 * to the connector wiring's thread transport, the live config toggle (off → on restarts the workers and the
 * connector wiring), quit stop, and the wiring context.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { EventEmitter } from 'node:events';
import type Database from 'better-sqlite3';
import type { ConfigManager } from '../services/configManager';
import {
  composePersistentAgents,
  type PersistentAgentsComposition,
  type PersistentAgentsCompositionDeps,
} from '../persistentAgentsComposition';
import {
  _resetPersistentAgentsFacadeForTesting,
  peekPersistentAgentsFacade,
  persistentAgentEvents,
  PERSISTENT_AGENTS_CHANNEL,
} from '../orchestrator/persistentAgentsBridge';
import { PERSISTENT_AGENTS_KILL_SWITCH_ENV, THREADS_KILL_SWITCH_ENV, isThreadsKilled } from '../services/persistentAgents/flags';
import type { ConnectorWiringContext } from '../services/persistentAgents/connectorContract';
import type { PersistentAgentsChangedEvent } from '../../../shared/types/persistentAgents';
import { BRIDGE_DESCRIPTOR } from '../../../shared/types/__tests__/persistentAgentsFixtures';
import { createFakeConnector, makeLogger, type FakeConnector } from '../services/persistentAgents/__tests__/fakeConnector';
import { makeThreadsTestDb } from '../services/persistentAgents/__tests__/threadsFixtures';
import { FakeThreadsRelay, type FakeThreadsDevice } from '../services/persistentAgents/connectors/bridge/__tests__/fakeThreadsRelay';
import { AGENT_A, registerAgents } from '../services/persistentAgents/threads/__tests__/threadsHarness';
import { THREADS_ERROR_CODES } from '../services/persistentAgents/threadsContract';
import { LIFECYCLE_STEP_RETRIES } from '../services/persistentAgents/threads/agentLifecycle';
import { PersistentAgentStore } from '../orchestrator/persistentAgents/persistentAgentStore';

const NOW = '2026-10-07T12:00:00.000Z';

class FakeConfig extends EventEmitter {
  enabled = true;
  available = true;
  isAgentsAvailable(): boolean { return this.available; }
  isAgentsEnabled(): boolean { return this.available && this.enabled; }
  getConfig(): ReturnType<ConfigManager['getConfig']> {
    return { agents: { enabled: this.enabled } } as ReturnType<ConfigManager['getConfig']>;
  }
  toggle(enabled: boolean): void {
    this.enabled = enabled;
    this.emit('config-updated', this.getConfig());
  }
}

let raw: Database.Database;
let deps: PersistentAgentsCompositionDeps;
let config: FakeConfig;
let fake: FakeConnector;
let wiringCalls: string[];
let ctxSeen: ConnectorWiringContext | null;
let decrypt: Mock;
let encrypt: Mock;
let relay: FakeThreadsRelay;
let device: FakeThreadsDevice;
const comps: PersistentAgentsComposition[] = [];

function compose(over: Partial<PersistentAgentsCompositionDeps> = {}): PersistentAgentsComposition {
  const c = composePersistentAgents({ ...deps, ...over });
  comps.push(c);
  return c;
}

function seedRows(): void {
  const ins = (sql: string, ...p: unknown[]): void => { raw.prepare(sql).run(...p); };
  ins(`INSERT INTO persistent_agents (id, handle, display_name, vendor, created_at, updated_at) VALUES ('a1', 'dot', 'Dot', 'openai-dots', ?, ?)`, NOW, NOW);
  ins(`INSERT INTO persistent_agent_connections (id, agent_id, kind, connector_id, connector_version, transport, state, capabilities_json, is_current, remote_id, relay_epoch, created_at, updated_at, verified_at)
       VALUES ('c1', 'a1', 'bridge', 'bridge', 1, 'relay-mcp', 'verified', ?, 1, 'r1', 1, ?, ?, ?)`,
  JSON.stringify({ descriptor: BRIDGE_DESCRIPTOR, descriptorVersion: 1, observed: {} }), NOW, NOW, NOW);
}

beforeEach(() => {
  const t = makeThreadsTestDb();
  raw = t.raw;
  relay = new FakeThreadsRelay({ nowMs: Date.now() });
  device = relay.device({ deviceId: 'dev_composition' });
  config = new FakeConfig();
  fake = createFakeConnector();
  wiringCalls = [];
  ctxSeen = null;
  decrypt = vi.fn(() => 'secret');
  encrypt = vi.fn(() => Buffer.from('c'));
  deps = {
    db: t.db,
    // on/off return `this` (a full ConfigManager); the composition only uses the picked methods.
    configManager: config as unknown as PersistentAgentsCompositionDeps['configManager'],
    logger: makeLogger(),
    cloud: null,
    captureSeamError: vi.fn(),
    encrypt,
    decrypt,
    wireConnectors: (ctx) => {
      ctxSeen = ctx;
      ctx.register(fake.registration);
      return { start: () => { wiringCalls.push('start'); }, stop: () => { wiringCalls.push('stop'); }, threads: device };
    },
  };
});

afterEach(() => {
  for (const c of comps.splice(0)) c.stop();
  delete process.env[PERSISTENT_AGENTS_KILL_SWITCH_ENV];
  delete process.env[THREADS_KILL_SWITCH_ENV];
  _resetPersistentAgentsFacadeForTesting();
  vi.useRealTimers();
  raw.close();
});

describe('composePersistentAgents', () => {
  it('construction injects the facade and touches no keychain', () => {
    const c = compose();
    expect(peekPersistentAgentsFacade()).toBe(c.service);
    expect(decrypt).not.toHaveBeenCalled();
    expect(encrypt).not.toHaveBeenCalled();
  });

  it('start() while not running arms no timer and boots nothing', () => {
    vi.useFakeTimers();
    config.enabled = false;
    seedRows();
    const c = compose();
    c.start();
    expect(vi.getTimerCount()).toBe(0);
    expect(wiringCalls).toEqual([]);
    expect(relay.requests).toEqual([]);
    expect(c.service.status()).toMatchObject({ devBuild: true, configEnabled: false, enabled: false, running: false });
  });

  it('running boots the feed, the post outbox and the wiring, and never pulls a mailbox', async () => {
    seedRows();
    const c = compose();
    c.start();
    expect(wiringCalls).toEqual(['start']);
    expect(c.threads).not.toBeNull();
    await vi.waitFor(() => expect(relay.requests.some((r) => r.route === 'getSnapshot')).toBe(true));
    expect(fake.calls.filter((x) => x.method === 'pull')).toEqual([]);
    expect(decrypt).not.toHaveBeenCalled();
  });

  it('an applied feed run kicks the delete runner: a delete in the ledger is sent', async () => {
    const c = compose();
    expect(c.threads?.deletes).toBeDefined();
    const identity = { origin: relay.origin, accountId: relay.accountId };
    const store = new PersistentAgentStore(deps.db);
    await store.recordThreadDeleteIssued(identity, { opId: 'del-boot', kind: 'delete_history', threadId: null });
    c.start();
    await vi.waitFor(() => expect(relay.requests.some((r) => r.route === 'deleteHistory')).toBe(true));
    await vi.waitFor(() => expect(store.listThreadDeleteLedgerRows(identity)[0]).toMatchObject({ state: 'pending', sent_epoch: 1 }));
  });

  it('kill switch → status().killed and no boot', () => {
    vi.useFakeTimers();
    process.env[PERSISTENT_AGENTS_KILL_SWITCH_ENV] = '1';
    seedRows();
    const c = compose();
    c.start();
    expect(c.service.status()).toMatchObject({ enabled: true, killed: true, running: false });
    expect(vi.getTimerCount()).toBe(0);
    expect(wiringCalls).toEqual([]);
  });

  it('without a thread transport no thread worker exists', () => {
    const c = compose({ wireConnectors: (ctx) => { ctx.register(fake.registration); return { start() {}, stop() {} }; } });
    expect(c.threads).toBeNull();
  });

  it('threads kill switch → status().threadsDisabled, read on every call; the core still runs', () => {
    const c = compose();
    expect(c.service.status().threadsDisabled).toBe(false);
    process.env[THREADS_KILL_SWITCH_ENV] = '1';
    expect(c.service.status()).toMatchObject({ threadsDisabled: true, running: true });
    process.env[THREADS_KILL_SWITCH_ENV] = '0';
    expect(c.service.status().threadsDisabled).toBe(false);
    expect(isThreadsKilled({ [THREADS_KILL_SWITCH_ENV]: '1' })).toBe(true);
    expect(isThreadsKilled({})).toBe(false);
  });

  it('config toggle stops then restarts the wiring and emits status', () => {
    vi.useFakeTimers();
    const events: PersistentAgentsChangedEvent[] = [];
    const l = (e: PersistentAgentsChangedEvent): void => { events.push(e); };
    persistentAgentEvents.on(PERSISTENT_AGENTS_CHANNEL, l);
    const c = compose();
    c.start();
    config.toggle(false);
    config.toggle(true);
    persistentAgentEvents.off(PERSISTENT_AGENTS_CHANNEL, l);
    expect(wiringCalls).toEqual(['start', 'stop', 'start']);
    expect(events.filter((e) => e.kind === 'status').length).toBeGreaterThanOrEqual(3);
    expect(c.service.status().running).toBe(true);
  });

  it('a toggle on after a cold start boots once', () => {
    vi.useFakeTimers();
    config.enabled = false;
    const c = compose();
    c.start();
    expect(wiringCalls).toEqual([]);
    config.toggle(true);
    config.toggle(true);
    expect(wiringCalls).toEqual(['start']);
  });

  it('stop() is synchronous and idempotent and leaves no timers', () => {
    vi.useFakeTimers();
    const c = compose();
    c.start();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    const t0 = performance.now();
    c.stop();
    expect(performance.now() - t0).toBeLessThan(50);
    c.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(wiringCalls).toEqual(['start', 'stop', 'stop']);
    expect(config.listenerCount('config-updated')).toBe(0);
  });

  it('disable → enable → send is posted to the account thread store', async () => {
    await registerAgents(relay, relay.device({ deviceId: 'dev_other' }), [AGENT_A]);
    const c = compose();
    c.start();
    // The feed adopts the agent from the directory (with its home thread).
    await vi.waitFor(() => expect(c.service.listAgents({ includeArchived: false }).map((a) => a.id)).toEqual([AGENT_A]));
    config.toggle(false);
    await expect(c.service.send({ agentId: AGENT_A, text: 'while off' })).rejects.toMatchObject({ name: 'PersistentAgentsDisabledError' });
    config.toggle(true);
    await c.service.send({ agentId: AGENT_A, text: 'after on' });
    await vi.waitFor(() => expect(relay.records(AGENT_A).map((r) => r.body)).toContain('after on'));
    expect(fake.calls.filter((x) => x.method === 'send')).toHaveLength(0);
  });

  it('a new agent is registered inline; a bind that did not finish there is finished later; its post waits for the bind, then goes', async () => {
    const relayConnectionId = relay.createConnection();
    fake.script.pushConnect({
      remoteId: relayConnectionId,
      remote: { v: 1, origin: relay.origin, accountId: relay.accountId, relayConnectionId, transport: 'relay-mcp' },
      transport: 'relay-mcp', inboundCursor: null, relayEpoch: 1, pairing: null, facts: [],
    });
    // The connect's own bind (its first attempt and its repeats) and the binder's runs meanwhile fail.
    relay.inject({ route: 'bindAgent', times: 50 }, { kind: 'error', code: THREADS_ERROR_CODES.unavailable });
    const c = compose();
    c.start();
    const { agentId, connectionId, pairing } = await c.service.connect({ agent: { displayName: 'Dot', vendor: 'openai-dots' }, connection: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' } });
    expect(pairing).toBeNull();
    expect(raw.prepare('SELECT directory_state FROM persistent_agents WHERE id = ?').get(agentId)).toEqual({ directory_state: 'registered' });
    await c.service.send({ agentId, text: 'after the bind' });
    // The first bind failed: the post is held while the connection is not bound.
    await vi.waitFor(() => expect(relay.requests.some((r) => r.route === 'bindAgent')).toBe(true));
    expect(relay.records(agentId).map((r) => r.body)).not.toContain('after the bind');
    expect(relay.requests.filter((r) => r.route === 'bindAgent').length).toBeGreaterThan(LIFECYCLE_STEP_RETRIES);
    // A sign-in change (the Bridge's availability) runs the bind again once its backoff has passed.
    relay.clearFaults();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 301_000 });
    ctxSeen?.notifyAvailabilityChanged('bridge');
    await vi.waitFor(() => expect(raw.prepare('SELECT bind_state FROM persistent_agent_connections WHERE id = ?').get(connectionId)).toEqual({ bind_state: 'bound' }), { timeout: 5_000 });
    await vi.waitFor(() => expect(relay.records(agentId).map((r) => r.body)).toContain('after the bind'), { timeout: 10_000 });
  });

  it('Reconnect of an agent whose connection was revoked: replaced at once; no automatic test message, the manual one verifies it', async () => {
    const pushRelayConnect = (): string => {
      const relayConnectionId = relay.createConnection();
      fake.script.pushConnect({
        remoteId: relayConnectionId,
        remote: { v: 1, origin: relay.origin, accountId: relay.accountId, relayConnectionId, transport: 'relay-mcp' },
        transport: 'relay-mcp', inboundCursor: null, relayEpoch: 1, pairing: null, facts: [],
      });
      return relayConnectionId;
    };
    pushRelayConnect();
    const c = compose();
    c.start();
    const { agentId, connectionId: old } = await c.service.connect({ agent: { displayName: 'Muse', vendor: 'meta-muse' }, connection: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' } });
    const bindOf = (id: string): unknown => (raw.prepare('SELECT bind_state FROM persistent_agent_connections WHERE id = ?').get(id) as { bind_state: unknown }).bind_state;
    // Bound before connect answered.
    expect(bindOf(old)).toBe('bound');
    // A live connection is never replaced: Reconnect is refused.
    await expect(c.service.switchConnection({ agentId, connection: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' } }))
      .rejects.toMatchObject({ name: 'ConnectorError', kind: 'conflict' });
    // The token is revoked (here and in the directory): the agent has no live connection.
    raw.prepare(`UPDATE persistent_agent_connections SET state = 'revoked' WHERE id = ?`).run(old);
    relay.patchConnection(agentId, { state: 'revoked' });

    const next = pushRelayConnect();
    const { connectionId: n } = await c.service.switchConnection({ agentId, connection: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' } });
    // Done when the call answers: the new connection is the agent's, here and in the directory.
    expect(c.service.listAgents({ includeArchived: false }).find((a) => a.id === agentId)?.connection?.id).toBe(n);
    expect(raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_connections WHERE swap_state IS NOT NULL').get()).toEqual({ n: 0 });
    const device2 = relay.device({ deviceId: 'dev_check' });
    expect((await device2.getSnapshot()).agents.find((x) => x.agentId === agentId)?.connection?.connectionId).toBe(next);

    // The vendor pairs with it: the feed brings the pairing, and this computer sends no test message on its own.
    relay.patchConnection(agentId, { pairedClient: { name: 'Muse', redirectHost: 'muse.example', pairedAt: relay.nowMs } });
    await c.threads?.feed.runNow();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(relay.requests.filter((r) => r.route === 'probeAgent')).toHaveLength(0);
    // "Send a test message": one directory probe; the vendor's next read picks it up and the connection is verified.
    expect((await c.service.verify({ connectionId: n })).probeQueued).toBe(true);
    expect(relay.requests.filter((r) => r.route === 'probeAgent')).toHaveLength(1);
    relay.vendorRead(agentId);
    await c.threads?.feed.runNow();
    expect(c.service.listAgents({ includeArchived: false }).find((a) => a.id === agentId)?.connection?.state).toBe('verified');
  });

  it('signed out: no thread timer, socket or request; signing in starts the feed and the outbox', async () => {
    vi.useFakeTimers();
    // The timers the core holds with no thread transport at all (maintenance, retention).
    const core = compose({ wireConnectors: (ctx) => { ctx.register(fake.registration); return { start() {}, stop() {} }; } });
    core.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const coreTimers = vi.getTimerCount();
    core.stop();
    _resetPersistentAgentsFacadeForTesting();

    device.signedIn = false;
    const c = compose();
    c.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(vi.getTimerCount()).toBe(coreTimers);
    expect(c.threads?.feed._state().timer).toEqual({ kind: 'none' });
    expect(c.threads?.outbox._timer()).toEqual({ kind: 'none' });
    expect(ctxSeen?.threadsDoorbell?.wanted()).toBe(false);
    expect(relay.requests).toEqual([]);

    device.signedIn = true;
    ctxSeen?.notifyAvailabilityChanged('bridge');
    await vi.advanceTimersByTimeAsync(10);
    expect(relay.requests.some((r) => r.route === 'getSnapshot')).toBe(true);
    expect(c.threads?.feed._state().timer).toEqual({ kind: 'periodic' });
    expect(c.threads?.outbox._timer()).toEqual({ kind: 'periodic' });
    expect(ctxSeen?.threadsDoorbell?.wanted()).toBe(true);
  });

  it('a clear still running when the call returns shows as pending on the thread until the feed reports it done', async () => {
    await registerAgents(relay, relay.device({ deviceId: 'dev_other' }), [AGENT_A]);
    const c = compose();
    c.start();
    await vi.waitFor(() => expect(c.service.listThreads().map((t) => t.id)).toEqual([AGENT_A]));
    const events: PersistentAgentsChangedEvent[] = [];
    const l = (e: PersistentAgentsChangedEvent): void => { events.push(e); };
    persistentAgentEvents.on(PERSISTENT_AGENTS_CHANNEL, l);
    try {
      const out = await c.service.deleteThread({ threadId: AGENT_A });
      expect(out).toMatchObject({ action: 'clear', state: 'pending' });
      expect(c.service.listThreads()[0].deleteStatus).toEqual({ action: 'clear', state: 'pending', reason: null });
      expect(events.some((e) => e.kind === 'threads')).toBe(true);

      // The relay finishes it and the feed reports that: the pending state goes, and the renderer is told.
      events.length = 0;
      relay.completeOperations();
      await c.threads?.feed.runNow();
      expect(c.service.listThreads()[0].deleteStatus).toBeNull();
      expect(events.some((e) => e.kind === 'threads')).toBe(true);

      // A clear that cannot reach cyboflow cloud stays pending with why; one it refuses says nothing was deleted.
      relay.inject({ route: 'deleteThread', times: 1 }, { kind: 'network' });
      expect(await c.service.deleteThread({ threadId: AGENT_A })).toMatchObject({ state: 'unsent' });
      expect(c.service.listThreads()[0].deleteStatus).toEqual({
        action: 'clear', state: 'pending', reason: 'It has not reached cyboflow cloud yet. It is tried again.',
      });
      relay.inject({ route: 'deleteThread', times: 1 }, { kind: 'error', code: THREADS_ERROR_CODES.invalid_request });
      expect(await c.service.deleteThread({ threadId: AGENT_A })).toMatchObject({ state: 'refused' });
      expect(c.service.listThreads()[0].deleteStatus).toEqual({
        action: 'clear', state: 'refused', reason: 'cyboflow cloud refused it. Nothing was deleted.',
      });
    } finally {
      persistentAgentEvents.off(PERSISTENT_AGENTS_CHANNEL, l);
    }
  });

  it('the doorbell wants the account thread socket while running and signed in', () => {
    compose();
    expect(ctxSeen?.threadsDoorbell?.wanted()).toBe(true);
    config.enabled = false;
    expect(ctxSeen?.threadsDoorbell?.wanted()).toBe(false);
  });

  it('boot recovery never aborts a connect this process started after boot', async () => {
    const relayConnectionId = relay.createConnection();
    fake.script.pushConnect({
      remoteId: relayConnectionId,
      remote: { v: 1, origin: relay.origin, accountId: relay.accountId, relayConnectionId, transport: 'relay-mcp' },
      transport: 'relay-mcp', inboundCursor: null, relayEpoch: 1, pairing: null, facts: [],
    });
    const c = compose();
    c.start();
    const r = await c.service.connect({ agent: { displayName: 'Fresh', vendor: 'openai-dots' }, connection: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(raw.prepare('SELECT connect_state FROM persistent_agent_connections WHERE id = ?').get(r.connectionId)).toEqual({ connect_state: null });
  });

  it('two compositions in one process do not share a registry', () => {
    const a = compose();
    const other = createFakeConnector({ kind: 'native' });
    const b = compose({ wireConnectors: (ctx) => { ctx.register(other.registration); return { start() {}, stop() {} }; } });
    expect(a.registry).not.toBe(b.registry);
    expect(a.registry.list().map((d) => d.id)).toEqual(['bridge']);
    expect(b.registry.list().map((d) => d.id)).toEqual(['claude-managed-agents']);
  });

  it('ctx.listHandles returns live current/swap rows of one connector only', () => {
    compose();
    const ins = (sql: string, ...p: unknown[]): void => { raw.prepare(sql).run(...p); };
    const caps = JSON.stringify({ descriptor: BRIDGE_DESCRIPTOR, descriptorVersion: 1, observed: {} });
    ins(`INSERT INTO persistent_agents (id, handle, display_name, vendor, created_at, updated_at) VALUES ('a1', 'a1', 'A', 'other', ?, ?)`, NOW, NOW);
    ins(`INSERT INTO persistent_agents (id, handle, display_name, vendor, archived_at, created_at, updated_at) VALUES ('a2', 'a2', 'B', 'other', ?, ?, ?)`, NOW, NOW, NOW);
    ins(`INSERT INTO persistent_agents (id, handle, display_name, vendor, created_at, updated_at) VALUES ('a3', 'a3', 'C', 'other', ?, ?)`, NOW, NOW);
    const conn = (id: string, agent: string, extra: { state?: string; current?: number; swap?: string | null; connect?: string | null; connector?: string }): void => {
      ins(`INSERT INTO persistent_agent_connections (id, agent_id, kind, connector_id, connector_version, state, capabilities_json, is_current, swap_state, connect_state, created_at, updated_at)
           VALUES (?, ?, 'bridge', ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      id, agent, extra.connector ?? 'bridge', extra.state ?? 'verified', caps, extra.current ?? 0, extra.swap ?? null, extra.connect ?? null, NOW, NOW);
    };
    conn('live', 'a1', { current: 1 });
    conn('swap', 'a1', { swap: 'awaiting_verify' });
    conn('revoked', 'a1', {});
    conn('archived', 'a2', { current: 1 });
    conn('creating', 'a3', { current: 1, connect: 'creating_remote' });
    conn('otherConnector', 'a3', { swap: 'awaiting_verify', connector: 'other-one' });
    raw.prepare(`UPDATE persistent_agent_connections SET state = 'revoked' WHERE id = 'revoked'`).run();
    expect(ctxSeen?.listHandles('bridge').map((h) => h.connectionId).sort()).toEqual(['live', 'swap']);
  });

  it('ctx.notifyAvailabilityChanged emits a connection change for every agent', () => {
    compose();
    const events: PersistentAgentsChangedEvent[] = [];
    const l = (e: PersistentAgentsChangedEvent): void => { events.push(e); };
    persistentAgentEvents.on(PERSISTENT_AGENTS_CHANNEL, l);
    ctxSeen?.notifyAvailabilityChanged('bridge');
    persistentAgentEvents.off(PERSISTENT_AGENTS_CHANNEL, l);
    expect(events).toEqual([{ kind: 'connection', agentId: null }]);
  });

  it('ctx.onConnectionsChanged fires for agents/connection changes only and unsubscribes', () => {
    compose();
    const listener = vi.fn();
    const off = ctxSeen?.onConnectionsChanged(listener);
    persistentAgentEvents.emit(PERSISTENT_AGENTS_CHANNEL, { kind: 'connection', agentId: 'x' });
    persistentAgentEvents.emit(PERSISTENT_AGENTS_CHANNEL, { kind: 'unread', agentId: 'x' });
    persistentAgentEvents.emit(PERSISTENT_AGENTS_CHANNEL, { kind: 'agents', agentId: null });
    off?.();
    persistentAgentEvents.emit(PERSISTENT_AGENTS_CHANNEL, { kind: 'agents', agentId: null });
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
