/**
 * AgentLifecycle against the in-memory thread store double: replace, repair, disconnect and probe as directory
 * operations with a compare-and-set on the agent's generation, the losing side of a replace revoking the
 * connection it had just created, resumption, and verification evidence arriving through the feed.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { BRIDGE_FIXTURE_DEFINITION } from '../../../../../../shared/types/__tests__/persistentAgentsFixtures';
import { FakeThreadsRelay, type FakeThreadsDevice } from '../../connectors/bridge/__tests__/fakeThreadsRelay';
import { ConnectorError } from '../../connectorErrors';
import { DIRECTORY_PROBE_SENT_AT_KEY } from '../../connectionService';
import { THREADS_ACTION_COPY } from '../threadsErrors';
import type { ThreadsTransport } from '../../threadsContract';
import { AgentLifecycle, REPLACE_LOST_COPY, REPLACE_WAITING_FOR_BIND_COPY, replaceOpId, type AgentLifecycleDeps } from '../agentLifecycle';
import { DirectorySync } from '../directorySync';
import {
  SharedClock, completeBridgeCreate, makeMachine, op, routesSince, seedLocalAgent, uuidIds, type Machine,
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

/**
 * One machine with one registered agent. Its current connection is bound to agent threads unless `bound` is false
 * (the directory refuses to replace a connection not bound yet).
 */
async function setup(opts: { verified?: string[]; bound?: boolean; bindOwnConnections?: AgentLifecycleDeps['bindOwnConnections'] } = {}) {
  const relay = new FakeThreadsRelay();
  const clock = new SharedClock(relay);
  const verified = opts.verified ?? [];
  const m = makeMachine(relay, clock, { newId: uuidIds(), feed: { onConnectionVerified: (id) => verified.push(id) } });
  machines.push(m);
  const spy = spying(m.transport);
  const revoked: string[] = [];
  const deps: AgentLifecycleDeps = {
    store: m.store,
    transport: spy.transport,
    revokeUnregistered: async (id) => {
      const row = m.store.getConnectionRow(id);
      if (row?.remote_id) relay.v1Revoke(row.remote_id);
      await m.store.recordRemoteRevoke(id, { ok: true });
      revoked.push(id);
    },
    isRunning: () => m.env.running,
    isThreadsKilled: () => m.env.killed,
    now: clock.now,
    logger: m.logger,
    captureSeamError: (seam, err) => { m.seamErrors.push({ seam, err }); },
    newClientOpId: () => op('lc'),
    ...(opts.bindOwnConnections ? { bindOwnConnections: opts.bindOwnConnections } : {}),
  };
  const lifecycle = new AgentLifecycle(deps);
  const directory = new DirectorySync({
    store: m.store, transport: m.transport, isRunning: () => true, isThreadsKilled: () => false, logger: m.logger,
    captureSeamError: () => undefined,
  });
  const agent = await seedLocalAgent(m, relay, { displayName: 'Muse' });
  await directory.registerPending();
  const other = relay.device({ deviceId: 'dev_other' });
  if (opts.bound !== false) {
    await other.bindAgent(agent.agentId, { clientOpId: op('bind'), expectGeneration: 1 });
    await m.store.recordConnectionBindState(agent.connectionId, 'bound');
  }
  return { relay, clock, m, lifecycle, deps, spy, revoked, agent, other, verified };
}

/** A swap target created over protocol 1 on this machine, its connection verified (waiting for the replace). */
async function startSwap(m: Machine, relay: FakeThreadsRelay, agentId: string): Promise<{ n: string; relayConnectionId: string }> {
  const { connectionId } = await m.store.createPendingConnection(agentId, {
    kind: 'bridge', connectorId: 'bridge', connectorVersion: 1, transport: 'relay-mcp', credentialId: null,
    descriptor: BRIDGE_FIXTURE_DEFINITION.capabilities,
  });
  const relayConnectionId = await completeBridgeCreate(m, relay, connectionId);
  await m.store.setConnectionState(connectionId, { state: 'verified' });
  return { n: connectionId, relayConnectionId };
}

/** A swap target created over protocol 1 on this machine and not verified yet (the vendor has not answered). */
async function startUnverifiedSwap(m: Machine, relay: FakeThreadsRelay, agentId: string): Promise<{ n: string; relayConnectionId: string }> {
  const { connectionId } = await m.store.createPendingConnection(agentId, {
    kind: 'bridge', connectorId: 'bridge', connectorVersion: 1, transport: 'relay-mcp', credentialId: null,
    descriptor: BRIDGE_FIXTURE_DEFINITION.capabilities,
  });
  const relayConnectionId = await completeBridgeCreate(m, relay, connectionId);
  return { n: connectionId, relayConnectionId };
}

/** The agent's current connection revoked, here and in the directory (the incident: a revoked token). */
async function revokeCurrent(m: Machine, relay: FakeThreadsRelay, agent: { agentId: string; connectionId: string }): Promise<void> {
  await m.store.setConnectionState(agent.connectionId, { state: 'revoked', errorKind: 'revoked', lastError: 'Token revoked' });
  relay.patchConnection(agent.agentId, { state: 'revoked' });
}

const currentRows = (m: Machine, agentId: string) =>
  m.raw.prepare('SELECT id FROM persistent_agent_connections WHERE agent_id = ? AND is_current = 1').all(agentId) as Array<{ id: string }>;

async function relayAgent(other: FakeThreadsDevice, agentId: string) {
  return (await other.getSnapshot()).agents.find((x) => x.agentId === agentId)!;
}

describe('AgentLifecycle: replace', () => {
  it('a current connection not bound yet is bound first (this machine\'s binder), then the replace goes ahead; nothing is revoked', async () => {
    const holder: { bind: () => Promise<void> } = { bind: async () => undefined };
    const { relay, m, lifecycle, revoked, agent, other } = await setup({ bound: false, bindOwnConnections: () => holder.bind() });
    let binderRuns = 0;
    holder.bind = async () => {
      binderRuns += 1;
      await m.transport.bindAgent(agent.agentId, { clientOpId: op('bind'), expectGeneration: 1 });
      await m.store.recordConnectionBindState(agent.connectionId, 'bound');
    };
    const { n, relayConnectionId } = await startSwap(m, relay, agent.agentId);
    expect(await lifecycle.onConnectionVerified(n)).toEqual({ outcome: 'replaced', generation: 2 });
    expect(binderRuns).toBe(1);
    expect(revoked).toEqual([]);
    expect(currentRows(m, agent.agentId)).toEqual([{ id: n }]);
    expect(m.store.getConnectionRow(n)?.swap_error).toBeNull();
    expect((await relayAgent(other, agent.agentId)).connection?.connectionId).toBe(relayConnectionId);
  });

  it('while the current connection cannot be bound yet the swap waits, keeps the new connection and says why; it resumes once bound', async () => {
    const { relay, m, lifecycle, revoked, agent, other } = await setup({ bound: false, bindOwnConnections: async () => undefined });
    const { n, relayConnectionId } = await startSwap(m, relay, agent.agentId);
    expect(await lifecycle.onConnectionVerified(n)).toMatchObject({ outcome: 'retry', code: 'connection_unavailable' });
    const nrow = m.store.getConnectionRow(n)!;
    expect([nrow.swap_state, nrow.state, nrow.swap_error, nrow.remote_revoke_state]).toEqual(['activating', 'verified', REPLACE_WAITING_FOR_BIND_COPY, null]);
    expect(revoked).toEqual([]);
    expect(relay.connectionInfo(relayConnectionId)?.active).toBe(true);
    // Not a failed switch: the agent's last switch error stays empty, and the pending switch carries the reason.
    const view = m.store.listAgentsWithConnections(false).connections.get(agent.agentId);
    expect(view?.lastSwitchError).toBeNull();
    // The binder binds it later; the periodic resume finishes the replace.
    await other.bindAgent(agent.agentId, { clientOpId: op('bind'), expectGeneration: 1 });
    await m.store.recordConnectionBindState(agent.connectionId, 'bound');
    expect(await lifecycle.resumePending()).toEqual([{ outcome: 'replaced', generation: 2 }]);
    expect(m.store.getConnectionRow(n)?.swap_error).toBeNull();
    expect(revoked).toEqual([]);
  });

  it('a verified swap target is installed through the directory; exactly one current row remains', async () => {
    const { relay, m, lifecycle, spy, agent, other } = await setup();
    const { n, relayConnectionId } = await startSwap(m, relay, agent.agentId);
    expect(m.store.getConnectionRow(n)?.swap_state).toBe('awaiting_verify');
    expect(await lifecycle.onConnectionVerified(n)).toEqual({ outcome: 'replaced', generation: 2 });
    expect(spy.calls.find((c) => c.route === 'replaceAgent')?.args[1]).toEqual({
      clientOpId: replaceOpId(n), expectGeneration: 1, newConnectionId: relayConnectionId,
    });
    expect(currentRows(m, agent.agentId)).toEqual([{ id: n }]);
    const nrow = m.store.getConnectionRow(n)!;
    expect(nrow.swap_state).toBeNull();
    const old = m.store.getConnectionRow(agent.connectionId)!;
    expect([old.is_current, old.state, old.remote_revoke_state]).toEqual([0, 'revoked', 'done']);
    expect(old.replaced_at).not.toBeNull();
    expect(m.store.getAgentRow(agent.agentId)?.relay_generation).toBe(2);
    expect((await relayAgent(other, agent.agentId)).connection?.connectionId).toBe(relayConnectionId);
    // No local note: the directory writes the system record into the home thread.
    expect(relay.records(agent.agentId).map((r) => r.system?.code)).toEqual(['member_joined', 'connection_replaced']);
  });

  it('on a stale generation the loser revokes the connection it had just created, with no other side effect', async () => {
    const { relay, m, lifecycle, revoked, agent, other } = await setup();
    const { n, relayConnectionId } = await startSwap(m, relay, agent.agentId);
    const winner = relay.createConnection();
    await other.replaceAgent(agent.agentId, { clientOpId: op('re'), expectGeneration: 1, newConnectionId: winner });
    expect(await lifecycle.onConnectionVerified(n)).toEqual({ outcome: 'lost', code: 'generation_conflict' });
    const nrow = m.store.getConnectionRow(n)!;
    expect([nrow.is_current, nrow.state, nrow.swap_state, nrow.swap_error]).toEqual([0, 'revoked', null, REPLACE_LOST_COPY]);
    expect(revoked).toEqual([n]);
    expect(relay.connectionInfo(relayConnectionId)?.active).toBe(false);
    expect(currentRows(m, agent.agentId)).toEqual([{ id: agent.connectionId }]);
    expect((await relayAgent(other, agent.agentId)).connection?.connectionId).toBe(winner);
    expect(m.store.getAgentRow(agent.agentId)?.relay_generation).toBe(2);
  });

  it('another computer replaces while the swap pairs: the feed fails the swap, its candidate is revoked, the winner stays', async () => {
    const { relay, clock, m, lifecycle, deps, spy, revoked, agent, other } = await setup();
    m.feed.start();
    const { n, relayConnectionId } = await startSwap(m, relay, agent.agentId);
    // A report of the unchanged current connection leaves the swap waiting.
    await m.feed.runNow();
    expect(m.store.getConnectionRow(n)?.swap_state).toBe('awaiting_verify');
    const winner = relay.createConnection();
    await other.replaceAgent(agent.agentId, { clientOpId: op('re'), expectGeneration: 1, newConnectionId: winner });
    await m.feed.runNow();
    const nrow = m.store.getConnectionRow(n)!;
    expect([nrow.is_current, nrow.state, nrow.swap_state, nrow.swap_error, nrow.remote_revoke_state])
      .toEqual([0, 'revoked', null, REPLACE_LOST_COPY, 'pending']);
    expect(m.store.getCurrentConnection(agent.agentId)?.remote_id).toBe(winner);
    expect(m.store.getAgentRow(agent.agentId)?.relay_generation).toBe(2);
    // Verification arriving now finds no swap: nothing is sent to the directory.
    expect(await lifecycle.onConnectionVerified(n)).toEqual({ outcome: 'skipped' });
    expect(spy.calls.filter((c) => c.route === 'replaceAgent')).toEqual([]);
    // The protocol-1 revoke retries pick the candidate up.
    expect(m.store.listRevokeDue(clock.now().toISOString()).map((r) => r.id)).toEqual([n]);
    await deps.revokeUnregistered(n);
    expect(revoked).toEqual([n]);
    expect(relay.connectionInfo(relayConnectionId)?.active).toBe(false);
    expect(relay.connectionInfo(winner)?.active).toBe(true);
    expect((await relayAgent(other, agent.agentId)).connection?.connectionId).toBe(winner);
    expect(currentRows(m, agent.agentId).map((r) => m.store.getConnectionRow(r.id)?.remote_id)).toEqual([winner]);
    m.feed.stop();
  });

  it('another computer disconnects while the swap pairs: the feed fails the swap, the agent is not reconnected', async () => {
    const { relay, m, lifecycle, spy, agent, other } = await setup();
    m.feed.start();
    const { n } = await startSwap(m, relay, agent.agentId);
    await other.disconnectAgent(agent.agentId, { clientOpId: op('dis'), expectGeneration: 1 });
    await m.feed.runNow();
    expect(m.store.getConnectionRow(n)).toMatchObject({ swap_state: null, swap_error: REPLACE_LOST_COPY, state: 'revoked' });
    expect(await lifecycle.onConnectionVerified(n)).toEqual({ outcome: 'skipped' });
    expect(spy.calls.filter((c) => c.route === 'replaceAgent')).toEqual([]);
    expect((await relayAgent(other, agent.agentId)).connection).toBeNull();
    m.feed.stop();
  });

  it('the replace names the generation the swap began under, not one the feed raised since', async () => {
    const { relay, m, lifecycle, spy, revoked, agent, other } = await setup();
    m.feed.start();
    const { n, relayConnectionId } = await startSwap(m, relay, agent.agentId);
    // Re-paired elsewhere: same connection, new generation. The feed raises the generation held here.
    await other.repairAgent(agent.agentId, { clientOpId: op('rp'), expectGeneration: 1 });
    await m.feed.runNow();
    expect(m.store.getAgentRow(agent.agentId)?.relay_generation).toBe(2);
    expect(m.store.getConnectionRow(n)?.swap_state).toBe('awaiting_verify');
    expect(await lifecycle.onConnectionVerified(n)).toEqual({ outcome: 'lost', code: 'generation_conflict' });
    expect(spy.calls.find((c) => c.route === 'replaceAgent')?.args[1]).toMatchObject({ expectGeneration: 1 });
    expect(revoked).toEqual([n]);
    expect(relay.connectionInfo(relayConnectionId)?.active).toBe(false);
    expect((await relayAgent(other, agent.agentId)).connection?.connectionId).toBe(agent.relayConnectionId);
    expect(currentRows(m, agent.agentId)).toEqual([{ id: agent.connectionId }]);
    m.feed.stop();
  });

  it('this machine\'s own repair during a swap does not make its own replace lose', async () => {
    const { relay, m, lifecycle, spy, agent } = await setup();
    const { n } = await startSwap(m, relay, agent.agentId);
    expect((await lifecycle.repair(agent.agentId)).generation).toBe(2);
    expect(await lifecycle.onConnectionVerified(n)).toEqual({ outcome: 'replaced', generation: 3 });
    expect(spy.calls.find((c) => c.route === 'replaceAgent')?.args[1]).toMatchObject({ expectGeneration: 2 });
  });

  it('a lost answer leaves the swap activating; resuming it gets the original answer, not a second replace', async () => {
    const { relay, m, lifecycle, agent, other } = await setup();
    const { n } = await startSwap(m, relay, agent.agentId);
    relay.inject({ route: 'replaceAgent' }, { kind: 'lost_response' });
    expect(await lifecycle.onConnectionVerified(n)).toMatchObject({ outcome: 'retry', code: 'network' });
    expect(m.store.getConnectionRow(n)?.swap_state).toBe('activating');
    expect(await lifecycle.resumePending()).toEqual([{ outcome: 'replaced', generation: 2 }]);
    expect((await relayAgent(other, agent.agentId)).generation).toBe(2);
    expect(currentRows(m, agent.agentId)).toEqual([{ id: n }]);
  });

  it('a resume the directory no longer dedupes, after it already switched the agent to n, installs n and revokes nothing', async () => {
    const { relay, m, lifecycle, spy, revoked, agent, other } = await setup();
    const { n, relayConnectionId } = await startSwap(m, relay, agent.agentId);
    await m.store.beginThreadsReplace(n);
    // The replace was accepted under another clientOpId (the original answer and its dedupe memory are gone).
    await other.replaceAgent(agent.agentId, { clientOpId: op('lost'), expectGeneration: 1, newConnectionId: relayConnectionId });
    expect(await lifecycle.resumePending()).toEqual([{ outcome: 'replaced', generation: 2 }]);
    expect(spy.calls.find((c) => c.route === 'replaceAgent')?.args[1]).toMatchObject({ clientOpId: replaceOpId(n), expectGeneration: 1 });
    expect(revoked).toEqual([]);
    expect(relay.connectionInfo(relayConnectionId)).toEqual({ active: true, agentId: agent.agentId });
    expect(currentRows(m, agent.agentId)).toEqual([{ id: n }]);
    const nrow = m.store.getConnectionRow(n)!;
    expect([nrow.state, nrow.swap_state, nrow.swap_error, nrow.remote_revoke_state]).toEqual(['verified', null, null, null]);
    expect(m.store.getConnectionRow(agent.connectionId)).toMatchObject({ is_current: 0, state: 'revoked' });
    expect(m.store.getAgentRow(agent.agentId)?.relay_generation).toBe(2);
    expect((await relayAgent(other, agent.agentId)).connection?.connectionId).toBe(relayConnectionId);
  });

  it('a replace still running in the directory: a feed page from that window moves nothing back, nor does completion', async () => {
    const { relay, clock, m, lifecycle, agent, other } = await setup();
    m.feed.start();
    await m.feed.runNow();
    relay.completeAgentOperationsImmediately = false;
    relay.applyAgentOperationsOnComplete = true;
    const { n, relayConnectionId } = await startSwap(m, relay, agent.agentId);
    expect(await lifecycle.onConnectionVerified(n)).toEqual({ outcome: 'replaced', generation: 2 });
    // The directory still shows the operation with the old connection and generation.
    expect(await relayAgent(other, agent.agentId)).toMatchObject({
      operation: 'replace', generation: 1, connection: { connectionId: agent.relayConnectionId },
    });
    const rows = () => m.raw.prepare(
      `SELECT id, is_current, swap_state, remote_revoke_state, replaced_at, CASE WHEN state = 'revoked' THEN 1 ELSE 0 END AS revoked
         FROM persistent_agent_connections WHERE agent_id = ? ORDER BY id`,
    ).all(agent.agentId);
    const agentRow = () => {
      const r = m.store.getAgentRow(agent.agentId)!;
      return [r.handle, r.relay_generation, r.relay_handle, r.directory_state, r.directory_error];
    };
    const promoted = { rows: rows(), agent: agentRow() };
    expect(currentRows(m, agent.agentId)).toEqual([{ id: n }]);
    expect(m.store.getConnectionRow(n)).toMatchObject({ state: 'verified', remote_revoke_state: null });

    // The page from the running window is older than what this machine holds: no row is even touched.
    const touched = () => m.raw.prepare(
      `SELECT id, updated_at, remote_json, verified_at, last_seen_at FROM persistent_agent_connections WHERE agent_id = ? ORDER BY id`,
    ).all(agent.agentId);
    const untouched = { conns: touched(), agent: m.store.getAgentRow(agent.agentId)?.updated_at };
    clock.advance(5_000);
    await m.feed.runNow();
    expect({ rows: rows(), agent: agentRow() }).toEqual(promoted);
    expect({ conns: touched(), agent: m.store.getAgentRow(agent.agentId)?.updated_at }).toEqual(untouched);
    expect(m.store.getConnectionRow(n)?.state).toBe('verified');

    relay.completeAgentOperations();
    expect(await relayAgent(other, agent.agentId)).toMatchObject({
      operation: null, generation: 2, connection: { connectionId: relayConnectionId },
    });
    await m.feed.runNow();
    expect({ rows: rows(), agent: agentRow() }).toEqual(promoted);
    expect(relay.connectionInfo(relayConnectionId)?.active).toBe(true);
    expect(relay.records(agent.agentId).map((r) => r.system?.code)).toEqual(['member_joined', 'connection_replaced']);
    m.feed.stop();
  });

  it('a swap a previous process left in an old local step is resumed as a replace through the directory', async () => {
    const { relay, m, lifecycle, agent } = await setup();
    const { n } = await startSwap(m, relay, agent.agentId);
    m.raw.prepare(`UPDATE persistent_agent_connections SET swap_state = 'reconciling' WHERE id = ?`).run(n);
    expect(await lifecycle.resumePending()).toEqual([{ outcome: 'replaced', generation: 2 }]);
  });

  it('another operation running on the agent keeps the swap waiting until it completes', async () => {
    const { relay, m, lifecycle, agent, other } = await setup();
    relay.completeAgentOperationsImmediately = false;
    await other.bindAgent(agent.agentId, { clientOpId: op('bind'), expectGeneration: 1 });
    const { n } = await startSwap(m, relay, agent.agentId);
    expect(await lifecycle.onConnectionVerified(n)).toMatchObject({ outcome: 'retry', code: 'operation_in_progress' });
    relay.completeAgentOperations();
    relay.completeAgentOperationsImmediately = true;
    expect(await lifecycle.resumePending()).toEqual([{ outcome: 'replaced', generation: 2 }]);
  });

  it('an agent the directory does not know is not replaced through it', async () => {
    const { relay, m, lifecycle } = await setup();
    const local = await seedLocalAgent(m, relay, { displayName: 'Unregistered' });
    const { n } = await startSwap(m, relay, local.agentId);
    const from = relay.requests.length;
    expect(await lifecycle.onConnectionVerified(n)).toEqual({ outcome: 'not_registered' });
    expect(routesSince(relay, m.device.deviceId, from)).toEqual([]);
    expect(m.store.getConnectionRow(n)?.swap_state).toBe('awaiting_verify');
  });
});

describe('AgentLifecycle: early replace (no live connection to protect)', () => {
  it('a new connection behind a REVOKED current one is replaced as soon as it exists, before it verified', async () => {
    const { relay, m, lifecycle, spy, revoked, agent, other } = await setup();
    await revokeCurrent(m, relay, agent);
    const { n, relayConnectionId } = await startUnverifiedSwap(m, relay, agent.agentId);
    expect(m.store.getConnectionRow(n)).toMatchObject({ swap_state: 'awaiting_verify', state: 'pending' });
    expect(await lifecycle.onSwapTargetCreated(n)).toEqual({ outcome: 'replaced', generation: 2 });
    expect(spy.calls.find((c) => c.route === 'replaceAgent')?.args[1]).toEqual({
      clientOpId: replaceOpId(n), expectGeneration: 1, newConnectionId: relayConnectionId,
    });
    expect(currentRows(m, agent.agentId)).toEqual([{ id: n }]);
    const nrow = m.store.getConnectionRow(n)!;
    expect([nrow.state, nrow.swap_state, nrow.swap_error, nrow.remote_revoke_state]).toEqual(['pending', null, null, null]);
    expect(m.store.getConnectionRow(agent.connectionId)).toMatchObject({ is_current: 0, state: 'revoked' });
    expect(revoked).toEqual([]);
    expect((await relayAgent(other, agent.agentId)).connection).toMatchObject({ connectionId: relayConnectionId, bindState: 'bound' });
  });

  it('a swap already parked in awaiting_verify behind a revoked current one is picked up by resumePending', async () => {
    const { relay, m, lifecycle, agent, other } = await setup();
    const { n, relayConnectionId } = await startUnverifiedSwap(m, relay, agent.agentId);
    // The current connection was revoked after the switch started (an older build only waited for verification).
    await revokeCurrent(m, relay, agent);
    expect(await lifecycle.resumePending()).toEqual([{ outcome: 'replaced', generation: 2 }]);
    expect(currentRows(m, agent.agentId)).toEqual([{ id: n }]);
    expect((await relayAgent(other, agent.agentId)).connection?.connectionId).toBe(relayConnectionId);
  });

  it('a swap of an agent with NO current connection is replaced by resumePending without waiting for verification', async () => {
    const { relay, m, lifecycle, agent } = await setup();
    const { n } = await startUnverifiedSwap(m, relay, agent.agentId);
    m.raw.prepare('UPDATE persistent_agent_connections SET is_current = 0 WHERE id = ?').run(agent.connectionId);
    expect(m.store.getCurrentConnection(agent.agentId)).toBeNull();
    expect(await lifecycle.resumePending()).toEqual([{ outcome: 'replaced', generation: 2 }]);
    expect(currentRows(m, agent.agentId)).toEqual([{ id: n }]);
    expect(m.store.getConnectionRow(n)?.state).toBe('pending');
  });

  it('behind a LIVE current connection an unverified swap still waits; it is replaced once it verified', async () => {
    const { relay, m, lifecycle, spy, agent } = await setup();
    expect(m.store.getCurrentConnection(agent.agentId)?.state).toBe('pending');
    const { n } = await startUnverifiedSwap(m, relay, agent.agentId);
    expect(await lifecycle.onSwapTargetCreated(n)).toEqual({ outcome: 'skipped' });
    expect(await lifecycle.resumePending()).toEqual([]);
    for (const state of ['verified', 'stale'] as const) {
      await m.store.setConnectionState(agent.connectionId, { state });
      expect(await lifecycle.onSwapTargetCreated(n)).toEqual({ outcome: 'skipped' });
      expect(await lifecycle.resumePending()).toEqual([]);
    }
    expect(spy.calls.filter((c) => c.route === 'replaceAgent')).toEqual([]);
    expect(m.store.getConnectionRow(n)?.swap_state).toBe('awaiting_verify');
    expect(currentRows(m, agent.agentId)).toEqual([{ id: agent.connectionId }]);
    await m.store.setConnectionState(n, { state: 'verified' });
    expect(await lifecycle.resumePending()).toEqual([{ outcome: 'replaced', generation: 2 }]);
    expect(currentRows(m, agent.agentId)).toEqual([{ id: n }]);
  });

  it('an early replace refused with the NEW connection unavailable keeps the pairing: parked, then retried', async () => {
    const { relay, m, lifecycle, revoked, agent } = await setup();
    await revokeCurrent(m, relay, agent);
    const { n, relayConnectionId } = await startUnverifiedSwap(m, relay, agent.agentId);
    relay.inject({ route: 'replaceAgent' }, {
      kind: 'error', code: 'connection_unavailable', details: { connectionId: relayConnectionId, reason: 'unknown' },
    });
    expect(await lifecycle.onSwapTargetCreated(n)).toMatchObject({ outcome: 'retry', code: 'connection_unavailable' });
    const nrow = m.store.getConnectionRow(n)!;
    expect([nrow.is_current, nrow.state, nrow.swap_state, nrow.swap_error, nrow.remote_revoke_state])
      .toEqual([0, 'pending', 'awaiting_verify', null, null]);
    expect(revoked).toEqual([]);
    expect(relay.connectionInfo(relayConnectionId)?.active).toBe(true);
    // Still a pending switch the user can cancel, and the read-only pull still reads the new connection.
    expect(m.store.getSwapTarget(agent.agentId)?.id).toBe(n);
    expect(m.store.listLegacyPullTargets().map((r) => r.id)).toContain(n);
    // The next maintenance pass tries again.
    expect(await lifecycle.resumePending()).toEqual([{ outcome: 'replaced', generation: 2 }]);
    expect(currentRows(m, agent.agentId)).toEqual([{ id: n }]);
    expect(revoked).toEqual([]);
  });

  it('an early replace whose answer was lost is parked, and the retry gets the original answer', async () => {
    const { relay, m, lifecycle, agent, other } = await setup();
    await revokeCurrent(m, relay, agent);
    const { n } = await startUnverifiedSwap(m, relay, agent.agentId);
    relay.inject({ route: 'replaceAgent' }, { kind: 'lost_response' });
    expect(await lifecycle.onSwapTargetCreated(n)).toMatchObject({ outcome: 'retry', code: 'network' });
    expect(m.store.getConnectionRow(n)?.swap_state).toBe('awaiting_verify');
    expect(await lifecycle.resumePending()).toEqual([{ outcome: 'replaced', generation: 2 }]);
    expect((await relayAgent(other, agent.agentId)).generation).toBe(2);
  });

  it('signed out, an early replace sends nothing and leaves the parked swap untouched', async () => {
    const { relay, m, lifecycle, agent } = await setup();
    await revokeCurrent(m, relay, agent);
    const { n } = await startUnverifiedSwap(m, relay, agent.agentId);
    m.device.signedIn = false;
    const before = m.store.getConnectionRow(n);
    const from = relay.requests.length;
    expect(await lifecycle.resumePending()).toEqual([{ outcome: 'retry', code: 'signed_out', retryAfterMs: null }]);
    expect(relay.requests.length).toBe(from);
    expect(m.store.getConnectionRow(n)).toEqual(before);
    m.device.signedIn = true;
    expect(await lifecycle.resumePending()).toEqual([{ outcome: 'replaced', generation: 2 }]);
  });

  it('an early replace still loses to a change another computer made first (generation_conflict)', async () => {
    const { relay, m, lifecycle, revoked, agent, other } = await setup();
    await revokeCurrent(m, relay, agent);
    const { n, relayConnectionId } = await startUnverifiedSwap(m, relay, agent.agentId);
    const winner = relay.createConnection();
    await other.replaceAgent(agent.agentId, { clientOpId: op('re'), expectGeneration: 1, newConnectionId: winner });
    expect(await lifecycle.onSwapTargetCreated(n)).toEqual({ outcome: 'lost', code: 'generation_conflict' });
    const nrow = m.store.getConnectionRow(n)!;
    expect([nrow.is_current, nrow.state, nrow.swap_state, nrow.swap_error]).toEqual([0, 'revoked', null, REPLACE_LOST_COPY]);
    expect(revoked).toEqual([n]);
    expect(relay.connectionInfo(relayConnectionId)?.active).toBe(false);
    expect((await relayAgent(other, agent.agentId)).connection?.connectionId).toBe(winner);
  });
});

describe('AgentLifecycle: repair, disconnect, probe', () => {
  it('repair names the generation, bumps it, and reports a conflict from a stale machine', async () => {
    const { relay, m, lifecycle, spy, agent, other } = await setup();
    await other.repairAgent(agent.agentId, { clientOpId: op('rp'), expectGeneration: 1 });
    await expect(lifecycle.repair(agent.agentId)).rejects.toMatchObject({ name: 'ConnectorError', kind: 'conflict', code: 'generation_conflict' });
    expect(m.store.getAgentRow(agent.agentId)?.relay_generation).toBe(2);
    const urlBefore = JSON.parse(m.store.getConnectionRow(agent.connectionId)?.remote_json ?? '{}').mcpUrl;
    const r = await lifecycle.repair(agent.agentId);
    expect(r).toMatchObject({ connectionId: agent.connectionId, generation: 3, token: null });
    // The same connection keeps its id and connector URL.
    expect(m.store.getCurrentConnection(agent.agentId)?.id).toBe(agent.connectionId);
    expect(urlBefore).toEqual(expect.stringContaining('http'));
    expect(JSON.parse(m.store.getConnectionRow(agent.connectionId)?.remote_json ?? '{}').mcpUrl).toBe(urlBefore);
    expect(r.pairingCode).toMatch(/\w/);
    const bodies = spy.calls.filter((c) => c.route === 'repairAgent').map((c) => (c.args[1] as { expectGeneration: number }).expectGeneration);
    expect(bodies).toEqual([1, 2]);
    const row = m.store.getConnectionRow(agent.connectionId)!;
    expect(row.state).toBe('pending');
    expect(JSON.parse(row.remote_json ?? '{}')).toMatchObject({ pairedClient: null, pairCalledAt: null });
    expect(relay.records(agent.agentId).filter((x) => x.system?.code === 'connection_repaired')).toHaveLength(2);
  });

  it('disconnect revokes here, then through the directory with the generation', async () => {
    const { m, lifecycle, spy, agent, other } = await setup();
    const out = await lifecycle.disconnect(agent.agentId);
    expect(out).toEqual({ connectionId: agent.connectionId, remoteRevoke: 'done', offerForgetCredentialId: null, supersededBy: null });
    expect(spy.calls.find((c) => c.route === 'disconnectAgent')?.args[1]).toMatchObject({ expectGeneration: 1 });
    const row = m.store.getConnectionRow(agent.connectionId)!;
    expect([row.state, row.remote_revoke_state]).toEqual(['revoked', 'done']);
    expect((await relayAgent(other, agent.agentId)).connection).toBeNull();
  });

  it('a transient failure keeps the revoke pending; the retry goes through the same operation', async () => {
    const { relay, clock, m, lifecycle, agent, other } = await setup();
    relay.inject({ route: 'disconnectAgent' }, { kind: 'error', code: 'unavailable', details: { retryAfter: 1 }, retryAfterMs: 1000 });
    expect((await lifecycle.disconnect(agent.agentId)).remoteRevoke).toBe('pending');
    const row = m.store.getConnectionRow(agent.connectionId)!;
    expect([row.state, row.remote_revoke_state, row.remote_revoke_attempts]).toEqual(['revoked', 'pending', 1]);
    expect(m.store.listRelayRevokesDue(clock.now().toISOString())).toEqual([]);
    clock.advance(31_000);
    await lifecycle.runRevokeRetries();
    expect(m.store.getConnectionRow(agent.connectionId)?.remote_revoke_state).toBe('done');
    expect((await relayAgent(other, agent.agentId)).connection).toBeNull();
  });

  it('a disconnect after another machine re-paired the same connection is retried at the new generation', async () => {
    const { m, lifecycle, spy, agent, other } = await setup();
    await other.repairAgent(agent.agentId, { clientOpId: op('rp'), expectGeneration: 1 });
    expect((await lifecycle.disconnect(agent.agentId)).remoteRevoke).toBe('done');
    expect(spy.calls.filter((c) => c.route === 'disconnectAgent').map((c) => (c.args[1] as { expectGeneration: number }).expectGeneration))
      .toEqual([1, 2]);
    expect((await relayAgent(other, agent.agentId)).connection).toBeNull();
    expect(m.store.getAgentRow(agent.agentId)?.relay_generation).toBe(3);
  });

  it('a disconnect after another machine replaced the connection leaves the new one alone and says so', async () => {
    const { relay, m, lifecycle, spy, agent, other } = await setup();
    m.feed.start();
    const winner = relay.createConnection();
    await other.replaceAgent(agent.agentId, { clientOpId: op('re'), expectGeneration: 1, newConnectionId: winner });
    const out = await lifecycle.disconnect(agent.agentId);
    expect(out).toEqual({
      connectionId: agent.connectionId, remoteRevoke: 'done', offerForgetCredentialId: null,
      supersededBy: { connectionId: winner, message: THREADS_ACTION_COPY.generationConflict },
    });
    // One attempt: the new connection is never disconnected on the user's behalf.
    expect(spy.calls.filter((c) => c.route === 'disconnectAgent')).toHaveLength(1);
    expect((await relayAgent(other, agent.agentId)).connection?.connectionId).toBe(winner);
    expect(m.store.getConnectionRow(agent.connectionId)?.remote_revoke_state).toBe('done');
    // The feed shows the agent connected through the winner; disconnecting again (deliberately) disconnects it.
    await m.feed.runNow();
    expect(m.store.getCurrentConnection(agent.agentId)?.remote_id).toBe(winner);
    const again = await lifecycle.disconnect(agent.agentId);
    expect([again.remoteRevoke, again.supersededBy]).toEqual(['done', null]);
    expect((await relayAgent(other, agent.agentId)).connection).toBeNull();
    m.feed.stop();
  });

  it('a disconnect after another machine already disconnected the agent is simply done', async () => {
    const { lifecycle, agent, other } = await setup();
    await other.disconnectAgent(agent.agentId, { clientOpId: op('dis'), expectGeneration: 1 });
    const out = await lifecycle.disconnect(agent.agentId);
    expect([out.remoteRevoke, out.supersededBy]).toEqual(['done', null]);
  });

  it('a disconnect during a swap revokes the cancelled candidate over protocol 1', async () => {
    const { relay, m, lifecycle, revoked, agent } = await setup();
    const { n, relayConnectionId } = await startSwap(m, relay, agent.agentId);
    await lifecycle.disconnect(agent.agentId);
    expect(revoked).toEqual([n]);
    expect(relay.connectionInfo(relayConnectionId)?.active).toBe(false);
  });

  it('a probe pickup comes back through the feed: the connection turns verified and the cue fires', async () => {
    const verified: string[] = [];
    const { relay, m, lifecycle, agent } = await setup({ verified });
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
    expect(row.verified_at).not.toBeNull();
    expect(JSON.parse(row.remote_json ?? '{}').pairedClient).toMatchObject({ name: 'Claude', redirectHost: 'claude.ai' });
    expect(verified).toEqual([agent.connectionId]);
    await m.feed.runNow();
    expect(verified).toEqual([agent.connectionId]);
    m.feed.stop();
  });

  it('a directory probe records when it went out on the current connection; a refused one records nothing', async () => {
    const { m, lifecycle, agent } = await setup();
    const remoteOf = () => JSON.parse(m.store.getConnectionRow(agent.connectionId)?.remote_json ?? '{}') as Record<string, unknown>;
    expect(remoteOf()[DIRECTORY_PROBE_SENT_AT_KEY]).toBeUndefined();
    const probe = await lifecycle.probe(agent.agentId);
    expect(remoteOf()[DIRECTORY_PROBE_SENT_AT_KEY]).toBe(probe.queuedAt);
    m.device.signedIn = false;
    await expect(lifecycle.probe(agent.agentId)).rejects.toBeInstanceOf(ConnectorError);
    expect(remoteOf()[DIRECTORY_PROBE_SENT_AT_KEY]).toBe(probe.queuedAt);
  });

  it('verify returns the stored evidence and queues a probe for the current connection', async () => {
    const { lifecycle, agent } = await setup();
    const v = await lifecycle.verify(agent.connectionId);
    expect(v).toMatchObject({ connectionId: agent.connectionId, state: 'pending' });
    expect(v.probe?.probeId).toMatch(/^pb_/);
  });

  it('user actions refuse while signed out, without a request', async () => {
    const { relay, m, lifecycle, agent } = await setup();
    m.device.signedIn = false;
    const from = relay.requests.length;
    await expect(lifecycle.repair(agent.agentId)).rejects.toBeInstanceOf(ConnectorError);
    await expect(lifecycle.probe(agent.agentId)).rejects.toBeInstanceOf(ConnectorError);
    expect(relay.requests.length).toBe(from);
  });
});
