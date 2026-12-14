/**
 * AgentLifecycle against the in-memory thread store double: every connection action runs inline against the
 * directory (connect = create, register, bind; reconnect = create, replace at once; repair; probe; disconnect), the
 * local rows are written only from the directory's answers, and a connection the directory refused is revoked.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectInput } from '../../../../../../shared/types/persistentAgents';
import { FakeThreadsRelay, type FakeThreadsDevice } from '../../connectors/bridge/__tests__/fakeThreadsRelay';
import { decodeFeedCursor, encodeFeedCursor, type DirectoryAgentView } from '../../../../../../shared/types/relayProtocol';
import { ConnectorError } from '../../connectorErrors';
import { THREADS_ACTION_COPY } from '../threadsErrors';
import type { ThreadsTransport } from '../../threadsContract';
import {
  AgentLifecycle, LIFECYCLE_ACTION_DEADLINE_MS, LIFECYCLE_STEP_BACKOFF_CAP_MS, LIFECYCLE_STEP_BACKOFF_MS, LIFECYCLE_STEP_RETRIES,
} from '../agentLifecycle';
import { DirectorySync } from '../directorySync';
import {
  LIFECYCLE_PAIRING_CODE as CODE, SharedClock, afterAnswer, lifecycleConnections, makeMachine, op, seedLocalAgent, uuidIds,
  type Machine,
} from './threadsHarness';

const machines: Machine[] = [];
afterEach(() => {
  for (const m of machines.splice(0)) m.raw.close();
});

/** Records the body of every call it forwards. */
function spying(t: ThreadsTransport): { transport: ThreadsTransport; calls: Array<{ route: string; args: unknown[] }> } {
  const calls: Array<{ route: string; args: unknown[] }> = [];
  const transport = new Proxy(t, {
    get(target, prop, receiver) {
      const v: unknown = Reflect.get(target, prop, receiver);
      if (typeof v !== 'function') return v;
      const fn = v as (...args: unknown[]) => unknown;
      return (...args: unknown[]) => {
        if (typeof prop === 'string' && prop !== 'availability' && prop !== 'identity') calls.push({ route: prop, args });
        return fn.apply(target, args);
      };
    },
  });
  return { transport, calls };
}

async function machine(opts: { relay?: FakeThreadsRelay; sleep?: (ms: number, clock: SharedClock) => Promise<void> } = {}) {
  const relay = opts.relay ?? new FakeThreadsRelay();
  const clock = new SharedClock(relay);
  const slept: number[] = [];
  const m = makeMachine(relay, clock, { newId: uuidIds() });
  machines.push(m);
  const spy = spying(m.transport);
  const fake = lifecycleConnections(m, relay);
  const changed: string[] = [];
  const lifecycle = new AgentLifecycle({
    store: m.store,
    transport: spy.transport,
    connections: fake.connections,
    isRunning: () => m.env.running,
    isThreadsKilled: () => m.env.killed,
    now: clock.now,
    logger: m.logger,
    captureSeamError: (seam, err) => { m.seamErrors.push({ seam, err }); },
    newClientOpId: () => op('lc'),
    onChanged: (id) => changed.push(id),
    sleep: async (ms) => {
      slept.push(ms);
      await opts.sleep?.(ms, clock);
    },
  });
  const other = relay.device({ deviceId: 'dev_other' });
  return { relay, clock, m, lifecycle, spy, other, changed, slept, ...fake };
}

/** One machine with one registered agent whose current connection is bound. */
async function setup() {
  const base = await machine();
  const { relay, m, other } = base;
  const directory = new DirectorySync({
    store: m.store, transport: m.transport, isRunning: () => true, isThreadsKilled: () => false, logger: m.logger,
    captureSeamError: () => undefined, connections: { revokeUnclaimed: async () => undefined },
  });
  const agent = await seedLocalAgent(m, relay, { displayName: 'Muse' });
  await directory.registerPending();
  await other.bindAgent(agent.agentId, { clientOpId: op('bind'), expectGeneration: 1 });
  await m.store.recordConnectionBindState(agent.connectionId, 'bound');
  return { ...base, agent };
}

const input = (name = 'Dot'): ConnectInput => ({
  agent: { displayName: name, vendor: 'other' }, connection: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' },
});

const rows = (m: Machine, agentId: string) =>
  m.raw.prepare('SELECT id, is_current, state, swap_state, remote_id, bind_state FROM persistent_agent_connections WHERE agent_id = ? ORDER BY created_at, rowid')
    .all(agentId) as Array<{ id: string; is_current: number; state: string; swap_state: string | null; remote_id: string; bind_state: string | null }>;
const agentCount = (m: Machine): number => (m.raw.prepare('SELECT COUNT(*) AS n FROM persistent_agents').get() as { n: number }).n;

async function relayAgent(other: FakeThreadsDevice, agentId: string) {
  return (await other.getSnapshot()).agents.find((x) => x.agentId === agentId);
}

async function revokeCurrent(m: Machine, relay: FakeThreadsRelay, agent: { agentId: string; connectionId: string }): Promise<void> {
  await m.store.setConnectionState(agent.connectionId, { state: 'revoked', errorKind: 'revoked', lastError: 'Token revoked' });
  relay.patchConnection(agent.agentId, { state: 'revoked' });
}

describe('AgentLifecycle: connect', () => {
  it('creates, registers and binds, all before it answers; the pairing payload comes back and is remembered', async () => {
    const { m, lifecycle, spy, other, remembered, changed } = await machine();
    const r = await lifecycle.connect(input());
    expect(spy.calls.map((c) => c.route)).toEqual(['registerAgent', 'bindAgent']);
    expect(r.pairing).toMatchObject({ connectionId: r.connectionId, pairingCode: CODE });
    const agent = m.store.getAgentRow(r.agentId)!;
    expect([agent.directory_state, agent.relay_generation]).toEqual(['registered', 1]);
    const [row] = rows(m, r.agentId);
    expect(row).toMatchObject({ id: r.connectionId, is_current: 1, bind_state: 'bound' });
    expect(remembered.get(row.remote_id)).toMatchObject({ pairingCode: CODE });
    expect((await relayAgent(other, r.agentId))?.connection).toMatchObject({ connectionId: row.remote_id, bindState: 'bound' });
    expect(changed).toContain(r.agentId);
  });

  it('refuses while signed out: nothing is created and nothing is sent', async () => {
    const { relay, m, lifecycle } = await machine();
    m.device.signedIn = false;
    const from = relay.requests.length;
    await expect(lifecycle.connect(input())).rejects.toMatchObject({ name: 'ConnectorError', message: THREADS_ACTION_COPY.signedOut });
    expect(agentCount(m)).toBe(0);
    expect(relay.requests.length).toBe(from);
  });

  it('a registration the directory refused revokes the new connection and removes the local rows', async () => {
    const { relay, m, lifecycle, revoked } = await machine();
    relay.inject({ route: 'registerAgent' }, { kind: 'error', code: 'connection_unavailable', details: { reason: 'unknown' } });
    await expect(lifecycle.connect(input())).rejects.toMatchObject({ name: 'ConnectorError', kind: 'conflict' });
    expect(agentCount(m)).toBe(0);
    expect(revoked).toHaveLength(1);
    expect(relay.connectionInfo(revoked[0])?.active).toBe(false);
  });

  it('a registration that could not be confirmed removes the local rows only: the connection is not revoked', async () => {
    const { relay, m, lifecycle, spy, revoked } = await machine();
    relay.inject({ route: 'registerAgent', times: LIFECYCLE_STEP_RETRIES + 1 }, { kind: 'lost_response' });
    await expect(lifecycle.connect(input())).rejects.toMatchObject({ name: 'ConnectorError', kind: 'retryable' });
    // The same clientOpId each time: the repeats are idempotent in the directory.
    const ops = spy.calls.filter((c) => c.route === 'registerAgent').map((c) => (c.args[0] as { clientOpId: string }).clientOpId);
    expect(ops).toHaveLength(LIFECYCLE_STEP_RETRIES + 1);
    expect(new Set(ops).size).toBe(1);
    expect(agentCount(m)).toBe(0);
    expect(revoked).toEqual([]);
  });

  it('a registration that never reached the directory (network errors, no answer) revokes the new connection', async () => {
    const { relay, m, lifecycle, spy, revoked } = await machine();
    relay.inject({ route: 'registerAgent', times: LIFECYCLE_STEP_RETRIES + 1 }, { kind: 'network' });
    await expect(lifecycle.connect(input())).rejects.toMatchObject({ name: 'ConnectorError', kind: 'retryable' });
    expect(spy.calls.filter((c) => c.route === 'registerAgent')).toHaveLength(LIFECYCLE_STEP_RETRIES + 1);
    expect(agentCount(m)).toBe(0);
    expect(revoked).toHaveLength(1);
    expect(relay.connectionInfo(revoked[0])?.active).toBe(false);
  });

  it('repeats wait a backoff, the server\'s retry-after when it named one, capped', async () => {
    const { relay, lifecycle, slept } = await machine();
    relay.inject({ route: 'registerAgent' }, { kind: 'network' });
    relay.inject({ route: 'registerAgent' }, { kind: 'error', code: 'unavailable', details: { retryAfter: 60 }, retryAfterMs: 60_000 });
    const r = await lifecycle.connect(input());
    expect(r.pairing?.pairingCode).toBe(CODE);
    expect(slept).toEqual([LIFECYCLE_STEP_BACKOFF_MS, LIFECYCLE_STEP_BACKOFF_CAP_MS]);
  });

  it('past the deadline no new attempt starts: a bind still running answers as not finished', async () => {
    const { relay, m, lifecycle, spy } = await machine({ sleep: async (ms, clock) => { clock.advance(ms); } });
    relay.inject({ route: 'bindAgent', times: 10 }, { kind: 'error', code: 'unavailable', details: { retryAfter: 1 }, retryAfterMs: 1000 });
    afterAnswer(m, 'registerAgent', async () => { relay.advance(LIFECYCLE_ACTION_DEADLINE_MS - 1500); });
    const r = await lifecycle.connect(input());
    expect(r.pairing).toBeNull();
    // One bind, one repeat after 1 s; the next would start past the deadline.
    expect(spy.calls.filter((c) => c.route === 'bindAgent')).toHaveLength(2);
  });

  it('a lost registration answer is repeated under the same clientOpId and the connect goes on', async () => {
    const { relay, lifecycle } = await machine();
    relay.inject({ route: 'registerAgent' }, { kind: 'lost_response' });
    const r = await lifecycle.connect(input());
    expect(r.pairing?.pairingCode).toBe(CODE);
  });

  it('a bind that did not finish: the agent stays registered and unbound, and no pairing payload is handed out', async () => {
    const { relay, m, lifecycle, remembered } = await machine();
    relay.inject({ route: 'bindAgent', times: 10 }, { kind: 'error', code: 'operation_in_progress' });
    const r = await lifecycle.connect(input());
    expect(r.pairing).toBeNull();
    expect(m.store.getAgentRow(r.agentId)?.directory_state).toBe('registered');
    expect(rows(m, r.agentId)[0]?.bind_state ?? 'unbound').toBe('unbound');
    expect([...remembered.values()]).toEqual([null]);
  });
});

describe('AgentLifecycle: reconnect', () => {
  it('refuses a live connection in the main process (a new pairing code covers it), without a request', async () => {
    const { relay, lifecycle, agent } = await setup();
    const from = relay.requests.length;
    await expect(lifecycle.reconnect({ agentId: agent.agentId, connection: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' } }))
      .rejects.toMatchObject({ name: 'ConnectorError', kind: 'conflict', message: THREADS_ACTION_COPY.generationConflict });
    expect(relay.requests.length).toBe(from);
  });

  it('a revoked connection: a new one is created and replaced at once; it is current and bound, the old one retired, no swap row', async () => {
    const { relay, m, lifecycle, spy, other, agent, remembered } = await setup();
    await revokeCurrent(m, relay, agent);
    const r = await lifecycle.reconnect({ agentId: agent.agentId, connection: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' } });
    const replace = spy.calls.filter((c) => c.route === 'replaceAgent');
    expect(replace).toHaveLength(1);
    expect(replace[0].args[1]).toMatchObject({ expectGeneration: 1 });
    const all = rows(m, agent.agentId);
    expect(all.every((x) => x.swap_state === null)).toBe(true);
    expect(all.filter((x) => x.is_current === 1).map((x) => x.id)).toEqual([r.connectionId]);
    expect(all.find((x) => x.id === agent.connectionId)).toMatchObject({ is_current: 0, state: 'revoked' });
    expect(all.find((x) => x.id === r.connectionId)).toMatchObject({ state: 'pending', bind_state: 'bound' });
    expect(m.store.getAgentRow(agent.agentId)?.relay_generation).toBe(2);
    expect(r.pairing).toMatchObject({ connectionId: r.connectionId, pairingCode: CODE });
    const relayId = all.find((x) => x.id === r.connectionId)?.remote_id ?? '';
    expect(remembered.get(relayId)).toMatchObject({ pairingCode: CODE });
    expect((await relayAgent(other, agent.agentId))?.connection?.connectionId).toBe(relayId);
  });

  it('works when the agent has no current connection at all', async () => {
    const { relay, m, lifecycle, agent } = await setup();
    await revokeCurrent(m, relay, agent);
    m.raw.prepare('UPDATE persistent_agent_connections SET is_current = 0 WHERE id = ?').run(agent.connectionId);
    const r = await lifecycle.reconnect({ agentId: agent.agentId, connection: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' } });
    expect(m.store.getCurrentConnection(agent.agentId)?.id).toBe(r.connectionId);
  });

  it('a definite refusal (another computer changed the agent first) revokes the new connection; nothing local changes', async () => {
    const { relay, m, lifecycle, agent, revoked } = await setup();
    await revokeCurrent(m, relay, agent);
    relay.inject({ route: 'replaceAgent' }, {
      kind: 'error', code: 'generation_conflict', details: { generation: 2, connectionId: agent.relayConnectionId },
    });
    await expect(lifecycle.reconnect({ agentId: agent.agentId, connection: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' } }))
      .rejects.toMatchObject({ kind: 'conflict', code: 'generation_conflict' });
    expect(revoked).toHaveLength(1);
    expect(relay.connectionInfo(revoked[0])?.active).toBe(false);
    expect(rows(m, agent.agentId).map((x) => x.id)).toEqual([agent.connectionId]);
    expect(m.store.getAgentRow(agent.agentId)?.relay_generation).toBe(2);
  });

  it('a replace that never reached the directory revokes the new connection', async () => {
    const { relay, m, lifecycle, agent, revoked } = await setup();
    await revokeCurrent(m, relay, agent);
    relay.inject({ route: 'replaceAgent', times: LIFECYCLE_STEP_RETRIES + 1 }, { kind: 'network' });
    await expect(lifecycle.reconnect({ agentId: agent.agentId, connection: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' } }))
      .rejects.toMatchObject({ kind: 'retryable' });
    expect(revoked).toHaveLength(1);
    expect(rows(m, agent.agentId).map((x) => x.id)).toEqual([agent.connectionId]);
  });

  it('a replace that could not be confirmed revokes nothing (it may be running onto the new connection)', async () => {
    const { relay, m, lifecycle, agent, revoked } = await setup();
    await revokeCurrent(m, relay, agent);
    relay.inject({ route: 'replaceAgent', times: LIFECYCLE_STEP_RETRIES + 1 }, { kind: 'lost_response' });
    await expect(lifecycle.reconnect({ agentId: agent.agentId, connection: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' } }))
      .rejects.toMatchObject({ kind: 'retryable' });
    expect(revoked).toEqual([]);
    expect(rows(m, agent.agentId).map((x) => x.id)).toEqual([agent.connectionId]);
  });

  it('a report written while the replace still runs (generation raised, connection not switched) leaves the new connection current', async () => {
    const { relay, m, lifecycle, agent, other } = await setup();
    await revokeCurrent(m, relay, agent);
    m.feed.start();
    await m.feed.runNow();
    m.feed.stop();
    const r = await lifecycle.reconnect({ agentId: agent.agentId, connection: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' } });
    const view = (await relayAgent(other, agent.agentId))!;
    const held = m.store.getThreadsFeedState(m.identity)!.cursor!;
    const at = decodeFeedCursor(held)!;
    for (const connection of [null, { ...view.connection!, connectionId: agent.relayConnectionId, state: 'revoked' as const }]) {
      const running: DirectoryAgentView = { ...view, generation: 2, connection, operation: 'replace' };
      const cur = m.store.getThreadsFeedState(m.identity)!.cursor!;
      await m.store.applyThreadsFeedPage(m.identity, {
        cursor: encodeFeedCursor({ epoch: at.epoch, changeSeq: decodeFeedCursor(cur)!.changeSeq + 1 }), more: false,
        rows: [{ type: 'agent', changeSeq: decodeFeedCursor(cur)!.changeSeq + 1, agent: running }],
      }, { cursor: cur });
      expect(m.store.getCurrentConnection(agent.agentId)).toMatchObject({ id: r.connectionId, state: 'pending' });
    }
  });

  it('an agent stamped with another account is not registered under this one', async () => {
    const { relay, m, lifecycle, spy } = await machine();
    const agent = await seedLocalAgent(m, relay, { displayName: 'Old' });
    await m.store.setConnectionState(agent.connectionId, { state: 'revoked' });
    m.raw.prepare('UPDATE persistent_agents SET account_id = ?, origin = ? WHERE id = ?').run('acct_other', m.identity.origin, agent.agentId);
    await expect(lifecycle.reconnect({ agentId: agent.agentId, connection: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' } }))
      .rejects.toMatchObject({ name: 'ConnectorError', code: 'other_account' });
    expect(spy.calls).toEqual([]);
    expect(m.store.getAgentRow(agent.agentId)?.relay_generation ?? null).toBeNull();
  });

  it('the feed brought the new connection first: its row is the one that becomes current', async () => {
    const { relay, m, lifecycle, agent } = await setup();
    await revokeCurrent(m, relay, agent);
    m.feed.start();
    await m.feed.runNow();
    let mirrorId: string | undefined;
    afterAnswer(m, 'replaceAgent', async () => {
      await m.feed.runNow();
      mirrorId = rows(m, agent.agentId).find((x) => x.id !== agent.connectionId)?.id;
    });
    const r = await lifecycle.reconnect({ agentId: agent.agentId, connection: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' } });
    m.feed.stop();
    expect(mirrorId).toBeDefined();
    expect(r.connectionId).toBe(mirrorId);
    expect(rows(m, agent.agentId).filter((x) => x.is_current === 1)).toHaveLength(1);
    const remote = JSON.parse(m.store.getConnectionRow(r.connectionId)?.remote_json ?? '{}') as Record<string, unknown>;
    expect(remote.directoryMirror).toBeUndefined();
  });

  it('an agent the directory does not know is registered over the new connection and bound', async () => {
    const { relay, m, lifecycle, spy, other } = await machine();
    const agent = await seedLocalAgent(m, relay, { displayName: 'Old' });
    await m.store.setConnectionState(agent.connectionId, { state: 'revoked' });
    const r = await lifecycle.reconnect({ agentId: agent.agentId, connection: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' } });
    expect(spy.calls.map((c) => c.route)).toEqual(['registerAgent', 'bindAgent']);
    expect(m.store.getAgentRow(agent.agentId)?.directory_state).toBe('registered');
    expect(m.store.getCurrentConnection(agent.agentId)).toMatchObject({ id: r.connectionId, bind_state: 'bound' });
    expect(r.pairing?.pairingCode).toBe(CODE);
    expect((await relayAgent(other, agent.agentId))?.connection?.bindState).toBe('bound');
  });
});

describe('AgentLifecycle: repair, probe', () => {
  it('repair names the generation, bumps it, and reports a conflict from a stale machine', async () => {
    const { relay, m, lifecycle, spy, agent, other } = await setup();
    await other.repairAgent(agent.agentId, { clientOpId: op('rp'), expectGeneration: 1 });
    await expect(lifecycle.repair(agent.agentId)).rejects.toMatchObject({ name: 'ConnectorError', kind: 'conflict', code: 'generation_conflict' });
    expect(m.store.getAgentRow(agent.agentId)?.relay_generation).toBe(2);
    const urlBefore = JSON.parse(m.store.getConnectionRow(agent.connectionId)?.remote_json ?? '{}').mcpUrl;
    // The previous pairing's last vendor call, as the directory reported it.
    m.raw.prepare(
      `UPDATE persistent_agent_connections SET last_seen_at = ?, remote_json = json_set(remote_json, '$.lastVendorCallAt', ?) WHERE id = ?`,
    ).run('2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', agent.connectionId);
    const r = await lifecycle.repair(agent.agentId);
    expect(r).toMatchObject({ connectionId: agent.connectionId, generation: 3, token: null });
    expect(m.store.getCurrentConnection(agent.agentId)?.id).toBe(agent.connectionId);
    expect(JSON.parse(m.store.getConnectionRow(agent.connectionId)?.remote_json ?? '{}').mcpUrl).toBe(urlBefore);
    expect(r.pairingCode).toMatch(/\w/);
    const bodies = spy.calls.filter((c) => c.route === 'repairAgent').map((c) => (c.args[1] as { expectGeneration: number }).expectGeneration);
    expect(bodies).toEqual([1, 2]);
    const row = m.store.getConnectionRow(agent.connectionId)!;
    expect(row.state).toBe('pending');
    expect(row.last_seen_at).toBeNull();
    expect(JSON.parse(row.remote_json ?? '{}')).toMatchObject({
      pairedClient: null, pairCalledAt: null, lastPickupAt: null, lastVendorCallAt: null,
    });
    expect(relay.records(agent.agentId).filter((x) => x.system?.code === 'connection_repaired')).toHaveLength(2);
  });

  it('repair and probe repeat a 503 under the same clientOpId; the repeat of a finished repair answers once more', async () => {
    const { relay, lifecycle, spy, agent } = await setup();
    relay.inject({ route: 'repairAgent' }, { kind: 'error', code: 'unavailable', details: { retryAfter: 1 }, retryAfterMs: 1000 });
    relay.inject({ route: 'probeAgent' }, { kind: 'lost_response' });
    const r = await lifecycle.repair(agent.agentId);
    expect(r.generation).toBe(2);
    await lifecycle.probe(agent.agentId);
    for (const route of ['repairAgent', 'probeAgent']) {
      const ops = spy.calls.filter((c) => c.route === route).map((c) => (c.args[1] as { clientOpId: string }).clientOpId);
      expect(ops).toHaveLength(2);
      expect(new Set(ops).size).toBe(1);
    }
  });

  it('works for an agent adopted from another computer (no "this computer made it" check)', async () => {
    const relay = new FakeThreadsRelay();
    const { m: owner } = await machine({ relay });
    const ownerAgent = await seedLocalAgent(owner, relay, { displayName: 'Muse' });
    await new DirectorySync({
      store: owner.store, transport: owner.transport, isRunning: () => true, isThreadsKilled: () => false, logger: owner.logger,
      captureSeamError: () => undefined, connections: { revokeUnclaimed: async () => undefined },
    }).registerPending();
    const { m, lifecycle } = await machine({ relay });
    m.feed.start();
    await m.feed.runNow();
    m.feed.stop();
    expect(m.store.getAgentRow(ownerAgent.agentId)?.directory_state).toBe('adopted');
    await relay.device({ deviceId: 'dev_binder' }).bindAgent(ownerAgent.agentId, { clientOpId: op('bind'), expectGeneration: 1 });
    const r = await lifecycle.repair(ownerAgent.agentId);
    expect(r.generation).toBe(2);
    expect((await lifecycle.probe(ownerAgent.agentId)).probeId).toMatch(/^pb_/);
  });

  it('a probe pickup comes back through the feed: the connection turns verified', async () => {
    const { relay, m, lifecycle, agent } = await setup();
    m.feed.start();
    await m.feed.runNow();
    expect(m.store.getConnectionRow(agent.connectionId)?.state).toBe('pending');
    const probe = await lifecycle.probe(agent.agentId);
    expect(probe.probeId).toMatch(/^pb_/);
    relay.patchConnection(agent.agentId, { pairedClient: { name: 'Claude', redirectHost: 'claude.ai', pairedAt: relay.nowMs } });
    relay.vendorRead(agent.agentId);
    await m.feed.runNow();
    const row = m.store.getConnectionRow(agent.connectionId)!;
    expect(row.state).toBe('verified');
    expect(JSON.parse(row.remote_json ?? '{}').pairedClient).toMatchObject({ name: 'Claude', redirectHost: 'claude.ai' });
    m.feed.stop();
  });

  it('user actions refuse while signed out, without a request', async () => {
    const { relay, m, lifecycle, agent } = await setup();
    m.device.signedIn = false;
    const from = relay.requests.length;
    await expect(lifecycle.repair(agent.agentId)).rejects.toBeInstanceOf(ConnectorError);
    await expect(lifecycle.probe(agent.agentId)).rejects.toBeInstanceOf(ConnectorError);
    await expect(lifecycle.disconnect(agent.agentId)).rejects.toBeInstanceOf(ConnectorError);
    expect(relay.requests.length).toBe(from);
    expect(m.store.getConnectionRow(agent.connectionId)?.state).toBe('pending');
  });
});

describe('AgentLifecycle: disconnect', () => {
  it('goes through the directory with the generation; the local row is revoked once the directory accepted', async () => {
    const { m, lifecycle, spy, agent, other } = await setup();
    const out = await lifecycle.disconnect(agent.agentId);
    expect(out).toEqual({ connectionId: agent.connectionId, offerForgetCredentialId: null });
    expect(spy.calls.find((c) => c.route === 'disconnectAgent')?.args[1]).toMatchObject({ expectGeneration: 1 });
    const row = m.store.getConnectionRow(agent.connectionId)!;
    expect([row.state, row.remote_revoke_state]).toEqual(['revoked', 'done']);
    expect(m.store.getAgentRow(agent.agentId)?.relay_generation).toBe(2);
    expect((await relayAgent(other, agent.agentId))?.connection).toBeNull();
  });

  it('a failure that outlasts the repeats fails the action: nothing is revoked here and nothing is left to retry', async () => {
    const { relay, m, lifecycle, spy, agent } = await setup();
    relay.inject({ route: 'disconnectAgent', times: LIFECYCLE_STEP_RETRIES + 1 }, {
      kind: 'error', code: 'unavailable', details: { retryAfter: 1 }, retryAfterMs: 1000,
    });
    await expect(lifecycle.disconnect(agent.agentId)).rejects.toMatchObject({ kind: 'retryable' });
    const ops = spy.calls.filter((c) => c.route === 'disconnectAgent').map((c) => (c.args[1] as { clientOpId: string }).clientOpId);
    expect(ops).toHaveLength(LIFECYCLE_STEP_RETRIES + 1);
    expect(new Set(ops).size).toBe(1);
    const row = m.store.getConnectionRow(agent.connectionId)!;
    expect([row.state, row.remote_revoke_state]).toEqual(['pending', null]);
  });

  it('a lost answer is repeated under the same clientOpId and the disconnect completes', async () => {
    const { relay, m, lifecycle, agent, other } = await setup();
    relay.inject({ route: 'disconnectAgent' }, { kind: 'lost_response' });
    await lifecycle.disconnect(agent.agentId);
    expect(m.store.getConnectionRow(agent.connectionId)?.state).toBe('revoked');
    expect((await relayAgent(other, agent.agentId))?.connection).toBeNull();
  });

  it('after another computer re-paired the same connection it is retried at the new generation', async () => {
    const { m, lifecycle, spy, agent, other } = await setup();
    await other.repairAgent(agent.agentId, { clientOpId: op('rp'), expectGeneration: 1 });
    await lifecycle.disconnect(agent.agentId);
    expect(spy.calls.filter((c) => c.route === 'disconnectAgent').map((c) => (c.args[1] as { expectGeneration: number }).expectGeneration))
      .toEqual([1, 2]);
    expect((await relayAgent(other, agent.agentId))?.connection).toBeNull();
    expect(m.store.getAgentRow(agent.agentId)?.relay_generation).toBe(3);
  });

  it('after another computer replaced the connection it fails saying so, leaves the new one alone, and changes nothing here', async () => {
    const { relay, m, lifecycle, spy, agent, other } = await setup();
    const winner = relay.createConnection();
    await other.replaceAgent(agent.agentId, { clientOpId: op('re'), expectGeneration: 1, newConnectionId: winner });
    await expect(lifecycle.disconnect(agent.agentId))
      .rejects.toMatchObject({ kind: 'conflict', message: THREADS_ACTION_COPY.generationConflict });
    expect(spy.calls.filter((c) => c.route === 'disconnectAgent')).toHaveLength(1);
    expect((await relayAgent(other, agent.agentId))?.connection?.connectionId).toBe(winner);
    expect(m.store.getConnectionRow(agent.connectionId)?.state).toBe('pending');
    // The feed shows the agent connected through the winner; disconnecting again (deliberately) disconnects it.
    m.feed.start();
    await m.feed.runNow();
    m.feed.stop();
    expect(m.store.getCurrentConnection(agent.agentId)?.remote_id).toBe(winner);
    await lifecycle.disconnect(agent.agentId);
    expect((await relayAgent(other, agent.agentId))?.connection).toBeNull();
  });

  it('after another computer already disconnected the agent it is simply done', async () => {
    const { m, lifecycle, agent, other } = await setup();
    await other.disconnectAgent(agent.agentId, { clientOpId: op('dis'), expectGeneration: 1 });
    await lifecycle.disconnect(agent.agentId);
    expect(m.store.getConnectionRow(agent.connectionId)?.state).toBe('revoked');
  });

  it('an agent the directory does not know has its unclaimed connection revoked over v1', async () => {
    const { relay, m, lifecycle, revoked } = await machine();
    const agent = await seedLocalAgent(m, relay, { displayName: 'Old' });
    await lifecycle.disconnect(agent.agentId);
    expect(revoked).toEqual([agent.relayConnectionId]);
    expect(relay.connectionInfo(agent.relayConnectionId)?.active).toBe(false);
    expect(m.store.getConnectionRow(agent.connectionId)).toMatchObject({ state: 'revoked', remote_revoke_state: 'done' });
  });
});
