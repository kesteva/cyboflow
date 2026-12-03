/**
 * DirectorySync against the in-memory thread store double: registration of this machine's agents (a provisional
 * handle when the requested one is taken in the account), refusals, account isolation, and the rename that
 * resolves a handle conflict.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { agentHandleConflict } from '../../../../orchestrator/persistentAgents/rows';
import { HANDLE_CONFLICT_COPY } from '../../../../orchestrator/persistentAgents/persistentAgentStore';
import { FakeThreadsRelay } from '../../connectors/bridge/__tests__/fakeThreadsRelay';
import { HandleTakenError, InvalidAgentInputError } from '../../errors';
import { ConnectorError } from '../../connectorErrors';
import { DirectorySync, REGISTRATION_REFUSED_COPY, registrationOpId, type DirectorySyncDeps } from '../directorySync';
import {
  SharedClock, makeMachine, op, routesSince, seedLocalAgent, uuidIds, type Machine,
} from './threadsHarness';

const machines: Machine[] = [];
afterEach(() => {
  for (const m of machines.splice(0)) m.raw.close();
});

function setup(opts: { relay?: FakeThreadsRelay } = {}) {
  const relay = opts.relay ?? new FakeThreadsRelay();
  const clock = new SharedClock(relay);
  const m = makeMachine(relay, clock, { newId: uuidIds() });
  machines.push(m);
  const registered: string[] = [];
  const deps: DirectorySyncDeps = {
    store: m.store,
    transport: m.transport,
    isRunning: () => m.env.running,
    isThreadsKilled: () => m.env.killed,
    logger: m.logger,
    captureSeamError: (seam, err) => { m.seamErrors.push({ seam, err }); },
    onRegistered: (id) => registered.push(id),
    newClientOpId: () => op('ren'),
  };
  return { relay, clock, m, sync: new DirectorySync(deps), registered };
}

const agentRow = (m: Machine, id: string) => m.store.getAgentRow(id)!;

describe('DirectorySync.registerPending', () => {
  it('registers a local agent: generation, the directory handle, the account stamp, home thread on the relay', async () => {
    const { relay, m, sync, registered } = setup();
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    const r = await sync.registerPending();
    expect(r).toEqual({ outcome: 'done', registered: [a.agentId], conflicts: [], refused: [] });
    const row = agentRow(m, a.agentId);
    expect(row.directory_state).toBe('registered');
    expect(row.relay_generation).toBe(1);
    expect(row.relay_handle).toBe('muse');
    expect(row.registered_at).not.toBeNull();
    expect(row.account_id).toBe(relay.accountId);
    expect(row.origin).toBe(relay.origin);
    expect(agentHandleConflict(row)).toBe(false);
    expect(relay.summary(a.agentId)?.isHome).toBe(true);
    expect(registered).toEqual([a.agentId]);
    expect(m.store.getThreadRow(a.agentId)?.account_id).toBe(relay.accountId);
  });

  it('a second run, and a repeat of a registration whose answer was lost, are no-ops on the relay', async () => {
    const { relay, m, sync } = setup();
    const a = await seedLocalAgent(m, relay);
    relay.inject({ route: 'registerAgent' }, { kind: 'lost_response' });
    const first = await sync.registerPending();
    expect(first.outcome).toBe('failed');
    expect(agentRow(m, a.agentId).directory_state).toBe('local');
    const second = await sync.registerPending();
    expect(second).toMatchObject({ outcome: 'done', registered: [a.agentId] });
    const from = relay.requests.length;
    const third = await sync.registerPending();
    expect(third).toEqual({ outcome: 'done', registered: [], conflicts: [], refused: [] });
    expect(routesSince(relay, m.device.deviceId, from)).toEqual([]);
    expect(relay.accountState()).toBeDefined();
    expect(agentRow(m, a.agentId).relay_generation).toBe(1);
  });

  it('a handle taken in the account registers under a provisional handle and flags the conflict; posting is not blocked', async () => {
    const relay = new FakeThreadsRelay();
    const other = relay.device({ deviceId: 'dev_other' });
    const otherConn = relay.createConnection();
    await other.registerAgent({
      agentId: 'aaaaaaaa-0000-4000-8000-000000000001', clientOpId: op('reg'), handle: 'muse', name: 'Muse', vendor: 'v',
      connectionId: otherConn,
    });
    const { m, sync } = setup({ relay });
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    const r = await sync.registerPending();
    expect(r).toEqual({ outcome: 'done', registered: [a.agentId], conflicts: [a.agentId], refused: [] });
    const row = agentRow(m, a.agentId);
    expect(row.handle).toBe('muse');
    expect(row.directory_state).toBe('handle_conflict');
    expect(row.relay_handle).toMatch(/^muse-[0-9a-f]{4}$/);
    expect(row.directory_error).toBe(HANDLE_CONFLICT_COPY);
    expect(agentHandleConflict(row)).toBe(true);
    // The agent is registered: its home thread exists and a post can be queued.
    await m.store.enqueueThreadPost(m.identity, a.agentId, { body: 'hello', links: [], mentions: [] });
  });

  it('a refused registration keeps its reason and the run goes on to the next agent', async () => {
    const { relay, m, sync } = setup();
    const a = await seedLocalAgent(m, relay, { displayName: 'First' });
    const b = await seedLocalAgent(m, relay, { displayName: 'Second' });
    relay.inject({ route: 'registerAgent', times: 1 }, { kind: 'error', code: 'connection_unavailable', details: { connectionId: a.relayConnectionId } });
    const r = await sync.registerPending();
    expect(r).toEqual({ outcome: 'done', registered: [b.agentId], conflicts: [], refused: [a.agentId] });
    expect(agentRow(m, a.agentId).directory_state).toBe('local');
    expect(agentRow(m, a.agentId).directory_error).toBe(REGISTRATION_REFUSED_COPY);
    expect(agentRow(m, b.agentId).directory_state).toBe('registered');
  });

  it('a transient failure ends the run; the next run registers', async () => {
    const { relay, m, sync } = setup();
    const a = await seedLocalAgent(m, relay);
    relay.inject({ route: 'registerAgent' }, { kind: 'error', code: 'unavailable', details: { retryAfter: 3 }, retryAfterMs: 3000 });
    expect(await sync.registerPending()).toEqual({ outcome: 'failed', code: 'unavailable', retryAfterMs: 3000 });
    expect(await sync.registerPending()).toMatchObject({ outcome: 'done', registered: [a.agentId] });
  });

  it('agents of another account are never registered', async () => {
    const { relay, m, sync } = setup();
    await seedLocalAgent(m, relay, { displayName: 'Elsewhere', accountId: 'acct_other' });
    const from = relay.requests.length;
    expect(await sync.registerPending()).toEqual({ outcome: 'done', registered: [], conflicts: [], refused: [] });
    expect(routesSince(relay, m.device.deviceId, from)).toEqual([]);
  });

  it('makes no request while paused (agents off, threads killed, threads disabled)', async () => {
    const { relay, m, sync } = setup();
    await seedLocalAgent(m, relay);
    m.env.killed = true;
    expect(await sync.registerPending()).toEqual({ outcome: 'paused', reason: 'killed' });
    m.env.killed = false;
    m.env.running = false;
    expect(await sync.registerPending()).toEqual({ outcome: 'paused', reason: 'not_running' });
    m.env.running = true;
    relay.threadsEnabled = false;
    expect(await sync.registerPending()).toEqual({ outcome: 'paused', reason: 'threads_disabled' });
  });

  it('a call during a run causes exactly one more run', async () => {
    const { relay, m, sync } = setup();
    await seedLocalAgent(m, relay, { displayName: 'One' });
    const p1 = sync.registerPending();
    const p2 = sync.registerPending();
    const p3 = sync.registerPending();
    expect(p2).toBe(p1);
    expect(p3).toBe(p1);
    await p1;
    expect(relay.requests.filter((r) => r.route === 'registerAgent')).toHaveLength(1);
  });

  it('uses a clientOpId derived from the agent and its connection', () => {
    expect(registrationOpId('a', 'c_1')).toBe('reg:a:c_1');
  });
});

describe('DirectorySync.renameAgent', () => {
  it('rename then the directory accepts: the conflict clears and the handles agree', async () => {
    const relay = new FakeThreadsRelay();
    const other = relay.device({ deviceId: 'dev_other' });
    await other.registerAgent({
      agentId: 'aaaaaaaa-0000-4000-8000-000000000001', clientOpId: op('reg'), handle: 'muse', name: 'Muse', vendor: 'v',
      connectionId: relay.createConnection(),
    });
    const { m, sync } = setup({ relay });
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    await sync.registerPending();
    const out = await sync.renameAgent(a.agentId, 'muse-two');
    expect(out).toEqual({ handle: 'muse-two', relayHandle: 'muse-two' });
    const row = agentRow(m, a.agentId);
    expect(row.handle).toBe('muse-two');
    expect(row.relay_handle).toBe('muse-two');
    expect(row.directory_state).toBe('registered');
    expect(row.directory_error).toBeNull();
    expect(agentHandleConflict(row)).toBe(false);
  });

  it('a handle taken in the account is HandleTakenError and nothing changes here', async () => {
    const relay = new FakeThreadsRelay();
    const other = relay.device({ deviceId: 'dev_other' });
    await other.registerAgent({
      agentId: 'aaaaaaaa-0000-4000-8000-000000000001', clientOpId: op('reg'), handle: 'taken', name: 'T', vendor: 'v',
      connectionId: relay.createConnection(),
    });
    const { m, sync } = setup({ relay });
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    await sync.registerPending();
    await expect(sync.renameAgent(a.agentId, 'taken')).rejects.toBeInstanceOf(HandleTakenError);
    expect(agentRow(m, a.agentId).handle).toBe('muse');
  });

  it('a handle another local agent uses is refused before any request', async () => {
    const { relay, m, sync } = setup();
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    await seedLocalAgent(m, relay, { displayName: 'Scout' });
    await sync.registerPending();
    const from = relay.requests.length;
    await expect(sync.renameAgent(a.agentId, 'scout')).rejects.toBeInstanceOf(HandleTakenError);
    await expect(sync.renameAgent(a.agentId, 'Not Valid')).rejects.toBeInstanceOf(InvalidAgentInputError);
    expect(routesSince(relay, m.device.deviceId, from)).toEqual([]);
  });

  it('an agent never registered is renamed here only, and its registration asks for the new handle', async () => {
    const { relay, m, sync } = setup();
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    const from = relay.requests.length;
    expect(await sync.renameAgent(a.agentId, 'muse-local')).toEqual({ handle: 'muse-local', relayHandle: null });
    expect(routesSince(relay, m.device.deviceId, from)).toEqual([]);
    await sync.registerPending();
    expect(agentRow(m, a.agentId).relay_handle).toBe('muse-local');
  });

  it('the directory unreachable is a ConnectorError and the local handle is kept', async () => {
    const { relay, m, sync } = setup();
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    await sync.registerPending();
    relay.inject({ route: 'patchAgent' }, { kind: 'network' });
    await expect(sync.renameAgent(a.agentId, 'muse-two')).rejects.toBeInstanceOf(ConnectorError);
    expect(agentRow(m, a.agentId).handle).toBe('muse');
  });
});
