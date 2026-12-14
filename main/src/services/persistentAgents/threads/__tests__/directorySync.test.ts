/**
 * DirectorySync against the in-memory thread store double: registration of this machine's agents (a provisional
 * handle when the requested one is taken in the account), refusals, account isolation, and renaming an agent's
 * name and handle (the rename that resolves a handle conflict included).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { agentHandleConflict } from '../../../../orchestrator/persistentAgents/rows';
import { HANDLE_CONFLICT_COPY } from '../../../../orchestrator/persistentAgents/persistentAgentStore';
import { FakeThreadsRelay } from '../../connectors/bridge/__tests__/fakeThreadsRelay';
import { HandleTakenError, InvalidAgentInputError } from '../../errors';
import { ConnectorError } from '../../connectorErrors';
import { DirectorySync, registrationOpId, type DirectorySyncDeps } from '../directorySync';
import type { PatchAgentRequest } from '../../../../../../shared/types/relayProtocol';
import type { ThreadsTransport } from '../../threadsContract';
import {
  SharedClock, lifecycleConnections, makeMachine, op, routesSince, seedLocalAgent, uuidIds, type Machine,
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
  const { connections, revoked } = lifecycleConnections(m, relay);
  const deps: DirectorySyncDeps = {
    store: m.store,
    transport: m.transport,
    connections,
    isRunning: () => m.env.running,
    isThreadsKilled: () => m.env.killed,
    logger: m.logger,
    captureSeamError: (seam, err) => { m.seamErrors.push({ seam, err }); },
    onRegistered: (id) => registered.push(id),
    newClientOpId: () => op('ren'),
  };
  return { relay, clock, m, sync: new DirectorySync(deps), registered, revoked };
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

  it('a refused registration revokes its connection and removes the agent; the run goes on to the next agent', async () => {
    const { relay, m, sync, revoked } = setup();
    const a = await seedLocalAgent(m, relay, { displayName: 'First' });
    const b = await seedLocalAgent(m, relay, { displayName: 'Second' });
    relay.inject({ route: 'registerAgent', times: 1 }, { kind: 'error', code: 'connection_unavailable', details: { connectionId: a.relayConnectionId } });
    const r = await sync.registerPending();
    expect(r).toEqual({ outcome: 'done', registered: [b.agentId], conflicts: [], refused: [a.agentId] });
    expect(revoked).toEqual([a.relayConnectionId]);
    expect(m.store.getAgentRow(a.agentId)).toBeNull();
    expect(agentRow(m, b.agentId).directory_state).toBe('registered');
    // Nothing is left to register again on the next run.
    const from = relay.requests.length;
    expect(await sync.registerPending()).toEqual({ outcome: 'done', registered: [], conflicts: [], refused: [] });
    expect(routesSince(relay, m.device.deviceId, from)).toEqual([]);
  });

  it('a refused registration whose revoke fails still removes the agent', async () => {
    const { relay, m } = setup();
    const a = await seedLocalAgent(m, relay);
    relay.inject({ route: 'registerAgent', times: 1 }, { kind: 'error', code: 'connection_unavailable', details: { connectionId: a.relayConnectionId } });
    const sync = new DirectorySync({
      store: m.store, transport: m.transport, isRunning: () => true, isThreadsKilled: () => false, logger: m.logger,
      captureSeamError: () => undefined,
      connections: { revokeUnclaimed: async () => { throw new Error('offline'); } },
    });
    expect(await sync.registerPending()).toEqual({ outcome: 'done', registered: [], conflicts: [], refused: [a.agentId] });
    expect(m.store.getAgentRow(a.agentId)).toBeNull();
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
    const out = await sync.renameAgent(a.agentId, { handle: 'muse-two' });
    expect(out).toEqual({ handle: 'muse-two', displayName: 'Muse', relayHandle: 'muse-two' });
    const row = agentRow(m, a.agentId);
    expect(row.handle).toBe('muse-two');
    expect(row.relay_handle).toBe('muse-two');
    expect(row.directory_state).toBe('registered');
    expect(row.directory_error).toBeNull();
    expect(agentHandleConflict(row)).toBe(false);
  });

  it('accepting the provisional handle the directory gave clears the conflict', async () => {
    const relay = new FakeThreadsRelay();
    const other = relay.device({ deviceId: 'dev_other' });
    await other.registerAgent({
      agentId: 'aaaaaaaa-0000-4000-8000-000000000001', clientOpId: op('reg'), handle: 'muse', name: 'Muse', vendor: 'v',
      connectionId: relay.createConnection(),
    });
    const { m, sync } = setup({ relay });
    m.feed.start();
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    await sync.registerPending();
    const provisional = agentRow(m, a.agentId).relay_handle!;
    expect(provisional).toMatch(/^muse-[0-9a-f]{4}$/);
    const patches = recordPatches(m);
    expect(await sync.renameAgent(a.agentId, { handle: provisional }))
      .toEqual({ handle: provisional, displayName: 'Muse', relayHandle: provisional });
    expect(patches.map(({ clientOpId: _op, ...rest }) => rest)).toEqual([{ handle: provisional }]);
    const row = agentRow(m, a.agentId);
    expect(row).toMatchObject({ handle: provisional, relay_handle: provisional, directory_state: 'registered', directory_error: null });
    expect(agentHandleConflict(row)).toBe(false);
    // The feed does not bring the conflict back.
    await m.feed.runNow();
    expect(agentHandleConflict(agentRow(m, a.agentId))).toBe(false);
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
    await expect(sync.renameAgent(a.agentId, { handle: 'taken' })).rejects.toBeInstanceOf(HandleTakenError);
    expect(agentRow(m, a.agentId).handle).toBe('muse');
  });

  it('a handle another local agent uses is refused before any request', async () => {
    const { relay, m, sync } = setup();
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    await seedLocalAgent(m, relay, { displayName: 'Scout' });
    await sync.registerPending();
    const from = relay.requests.length;
    await expect(sync.renameAgent(a.agentId, { handle: 'scout' })).rejects.toBeInstanceOf(HandleTakenError);
    await expect(sync.renameAgent(a.agentId, { handle: 'Not Valid' })).rejects.toBeInstanceOf(InvalidAgentInputError);
    expect(routesSince(relay, m.device.deviceId, from)).toEqual([]);
  });

  it('an agent never registered is renamed here only, and its registration asks for the new handle', async () => {
    const { relay, m, sync } = setup();
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    const from = relay.requests.length;
    expect(await sync.renameAgent(a.agentId, { handle: 'muse-local' })).toEqual({ handle: 'muse-local', displayName: 'Muse', relayHandle: null });
    expect(routesSince(relay, m.device.deviceId, from)).toEqual([]);
    await sync.registerPending();
    expect(agentRow(m, a.agentId).relay_handle).toBe('muse-local');
  });

  it('the directory unreachable is a ConnectorError and the local handle is kept', async () => {
    const { relay, m, sync } = setup();
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    await sync.registerPending();
    relay.inject({ route: 'patchAgent' }, { kind: 'network' });
    await expect(sync.renameAgent(a.agentId, { handle: 'muse-two' })).rejects.toBeInstanceOf(ConnectorError);
    expect(agentRow(m, a.agentId).handle).toBe('muse');
  });

  it('a name-only rename of a registered agent sends only the name and changes only the name', async () => {
    const { relay, m, sync } = setup();
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    await sync.registerPending();
    const patches = recordPatches(m);
    expect(await sync.renameAgent(a.agentId, { displayName: '  Muse Prime  ' }))
      .toEqual({ handle: 'muse', displayName: 'Muse Prime', relayHandle: 'muse' });
    expect(patches).toEqual([{ clientOpId: expect.any(String), name: 'Muse Prime' }]);
    expect(agentRow(m, a.agentId)).toMatchObject({ handle: 'muse', display_name: 'Muse Prime', relay_handle: 'muse' });
    expect(await directoryName(m, a.agentId)).toBe('Muse Prime');
  });

  it('a name and a handle go in one request, and both change here', async () => {
    const { relay, m, sync } = setup();
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    await sync.registerPending();
    const patches = recordPatches(m);
    expect(await sync.renameAgent(a.agentId, { displayName: 'Scout', handle: 'scout' }))
      .toEqual({ handle: 'scout', displayName: 'Scout', relayHandle: 'scout' });
    expect(patches).toEqual([{ clientOpId: expect.any(String), handle: 'scout', name: 'Scout' }]);
    expect(agentRow(m, a.agentId)).toMatchObject({ handle: 'scout', display_name: 'Scout', relay_handle: 'scout' });
  });

  it('a field that did not change is not sent', async () => {
    const { relay, m, sync } = setup();
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    await sync.registerPending();
    const patches = recordPatches(m);
    await sync.renameAgent(a.agentId, { displayName: 'Muse Two', handle: 'muse' });
    await sync.renameAgent(a.agentId, { displayName: 'Muse Two', handle: 'muse-two' });
    expect(patches.map(({ clientOpId: _op, ...rest }) => rest)).toEqual([{ name: 'Muse Two' }, { handle: 'muse-two' }]);
    expect(agentRow(m, a.agentId)).toMatchObject({ handle: 'muse-two', display_name: 'Muse Two' });
  });

  it('a name-only rename of an agent in a handle conflict keeps the conflict', async () => {
    const relay = new FakeThreadsRelay();
    const other = relay.device({ deviceId: 'dev_other' });
    await other.registerAgent({
      agentId: 'aaaaaaaa-0000-4000-8000-000000000001', clientOpId: op('reg'), handle: 'muse', name: 'Muse', vendor: 'v',
      connectionId: relay.createConnection(),
    });
    const { m, sync } = setup({ relay });
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    await sync.registerPending();
    const patches = recordPatches(m);
    await sync.renameAgent(a.agentId, { displayName: 'Muse Two' });
    expect(patches.map(({ clientOpId: _op, ...rest }) => rest)).toEqual([{ name: 'Muse Two' }]);
    const row = agentRow(m, a.agentId);
    expect(row).toMatchObject({ display_name: 'Muse Two', handle: 'muse', directory_state: 'handle_conflict' });
    expect(agentHandleConflict(row)).toBe(true);
  });

  it('a handle taken in the account leaves the name unchanged too', async () => {
    const relay = new FakeThreadsRelay();
    const other = relay.device({ deviceId: 'dev_other' });
    await other.registerAgent({
      agentId: 'aaaaaaaa-0000-4000-8000-000000000001', clientOpId: op('reg'), handle: 'taken', name: 'T', vendor: 'v',
      connectionId: relay.createConnection(),
    });
    const { m, sync } = setup({ relay });
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    await sync.registerPending();
    await expect(sync.renameAgent(a.agentId, { displayName: 'Muse Two', handle: 'taken' })).rejects.toBeInstanceOf(HandleTakenError);
    expect(agentRow(m, a.agentId)).toMatchObject({ handle: 'muse', display_name: 'Muse' });
    expect(await directoryName(m, a.agentId)).toBe('Muse');
  });

  it('the directory unreachable keeps the local name', async () => {
    const { relay, m, sync } = setup();
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    await sync.registerPending();
    relay.inject({ route: 'patchAgent' }, { kind: 'network' });
    await expect(sync.renameAgent(a.agentId, { displayName: 'Muse Two' })).rejects.toBeInstanceOf(ConnectorError);
    expect(agentRow(m, a.agentId).display_name).toBe('Muse');
  });

  it('an invalid name is refused before any request, naming the field', async () => {
    const { relay, m, sync } = setup();
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    await sync.registerPending();
    const from = relay.requests.length;
    for (const displayName of ['   ', 'x'.repeat(81), 'bad\u0007name']) {
      await expect(sync.renameAgent(a.agentId, { displayName })).rejects.toMatchObject({ name: 'InvalidAgentInputError', field: 'displayName' });
    }
    await expect(sync.renameAgent(a.agentId, {})).rejects.toBeInstanceOf(InvalidAgentInputError);
    expect(routesSince(relay, m.device.deviceId, from)).toEqual([]);
    expect(agentRow(m, a.agentId).display_name).toBe('Muse');
  });

  it('an agent renamed while its registration is in flight has its new name sent once registration completes', async () => {
    const { relay, m, sync } = setup();
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    const inner = m.switcher.current;
    m.switcher.use(wrapTransport(inner, {
      registerAgent: async (body, o) => {
        const res = await inner.registerAgent(body, o);
        await m.store.renameAgent(null, a.agentId, { displayName: 'Muse Later' });
        return res;
      },
    }));
    const patches = recordPatches(m);
    await sync.registerPending();
    expect(patches.map(({ clientOpId: _op, ...rest }) => rest)).toEqual([{ name: 'Muse Later' }]);
    expect(await directoryName(m, a.agentId)).toBe('Muse Later');
    // Registered with an unchanged name: nothing more is sent.
    const b = await seedLocalAgent(m, relay, { displayName: 'Scout' });
    await sync.registerPending();
    expect(agentRow(m, b.agentId).directory_state).toBe('registered');
    expect(patches).toHaveLength(1);
  });

  it('a rename during registration survives a feed page applied before the registration answer: it is sent, not overwritten', async () => {
    const { relay, m, sync } = setup();
    m.feed.start();
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    const inner = m.switcher.current;
    let afterFeed: { directory_state?: string; display_name: string } | null = null;
    m.switcher.use(wrapTransport(inner, {
      registerAgent: async (body, o) => {
        // 1. POST /agents sent with the name Muse, and it commits in the directory.
        const res = await inner.registerAgent(body, o);
        // 2. Before its answer is applied, the user renames the agent (still 'local': this computer only).
        await m.store.renameAgent(null, a.agentId, { displayName: 'Muse Later' });
        // 3. A feed page carrying the agent under the directory's name Muse is applied first.
        await m.feed.runNow();
        afterFeed = agentRow(m, a.agentId);
        return res;
      },
    }));
    const patches = recordPatches(m);
    // 4. The registration answer is applied: the new name still reaches the directory.
    await sync.registerPending();
    // The feed registered the agent but did not take the directory's older name.
    expect(afterFeed).toMatchObject({ directory_state: 'registered', display_name: 'Muse Later' });
    expect(patches.map(({ clientOpId: _op, ...rest }) => rest)).toEqual([{ name: 'Muse Later' }]);
    expect(agentRow(m, a.agentId)).toMatchObject({ display_name: 'Muse Later', directory_name_owed: null });
    expect(await directoryName(m, a.agentId)).toBe('Muse Later');
    await m.feed.runNow();
    expect(agentRow(m, a.agentId).display_name).toBe('Muse Later');
  });

  it('a name owed to the directory is kept when sending it fails, not taken back by the feed, and sent by the next run', async () => {
    const { relay, m, sync } = setup();
    m.feed.start();
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    const inner = m.switcher.current;
    let renamed = false;
    m.switcher.use(wrapTransport(inner, {
      registerAgent: async (body, o) => {
        const res = await inner.registerAgent(body, o);
        if (!renamed) {
          renamed = true;
          await m.store.renameAgent(null, a.agentId, { displayName: 'Muse Later' });
        }
        return res;
      },
    }));
    relay.inject({ route: 'patchAgent', times: 1 }, { kind: 'network' });
    expect(await sync.registerPending()).toMatchObject({ outcome: 'done', registered: [a.agentId] });
    expect(agentRow(m, a.agentId)).toMatchObject({ display_name: 'Muse Later', directory_name_owed: 1 });
    expect(await directoryName(m, a.agentId)).toBe('Muse');
    // The directory still says Muse: the owed local name is not overwritten.
    await m.feed.runNow();
    expect(agentRow(m, a.agentId).display_name).toBe('Muse Later');
    // A later run sends it, and only then is it no longer owed.
    expect(await sync.registerPending()).toMatchObject({ outcome: 'done', registered: [] });
    expect(await directoryName(m, a.agentId)).toBe('Muse Later');
    expect(agentRow(m, a.agentId)).toMatchObject({ display_name: 'Muse Later', directory_name_owed: null });
  });

  it('a registration whose answer was lost and is repeated with the new name still sends the new name', async () => {
    const { relay, m, sync } = setup();
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    relay.inject({ route: 'registerAgent', times: 1 }, { kind: 'lost_response' });
    expect((await sync.registerPending()).outcome).toBe('failed');
    // Renamed here while the directory already holds the entry under Muse.
    await m.store.renameAgent(null, a.agentId, { displayName: 'Muse Later' });
    const patches = recordPatches(m);
    await sync.registerPending();
    expect(patches.map(({ clientOpId: _op, ...rest }) => rest)).toEqual([{ name: 'Muse Later' }]);
    expect(await directoryName(m, a.agentId)).toBe('Muse Later');
    expect(agentRow(m, a.agentId).directory_name_owed).toBeNull();
  });

  it('a rename before registration starts is carried by the registration itself, with no extra request', async () => {
    const { relay, m, sync } = setup();
    const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
    await m.store.renameAgent(null, a.agentId, { displayName: 'Muse Later' });
    const patches = recordPatches(m);
    await sync.registerPending();
    expect(patches).toEqual([]);
    expect(await directoryName(m, a.agentId)).toBe('Muse Later');
    expect(agentRow(m, a.agentId).directory_name_owed).toBeNull();
  });
});

/** A transport that answers like `inner`, with some methods replaced. */
function wrapTransport(inner: ThreadsTransport, over: Partial<ThreadsTransport>): ThreadsTransport {
  return new Proxy(inner, {
    get(target, prop) {
      if (Object.prototype.hasOwnProperty.call(over, prop)) return Reflect.get(over, prop);
      const v: unknown = Reflect.get(target, prop);
      return typeof v === 'function' ? (v as (...args: unknown[]) => unknown).bind(target) : v;
    },
  });
}

/** Records the body of every PATCH /agents/:id the machine sends from now on. */
function recordPatches(m: Machine): PatchAgentRequest[] {
  const seen: PatchAgentRequest[] = [];
  const inner = m.switcher.current;
  m.switcher.use(wrapTransport(inner, {
    patchAgent: (agentId, body, o) => {
      seen.push(body);
      return inner.patchAgent(agentId, body, o);
    },
  }));
  return seen;
}

/** The agent's name as the account directory holds it. */
async function directoryName(m: Machine, agentId: string): Promise<string | undefined> {
  const snap = await m.device.getSnapshot();
  return snap.agents.find((x) => x.agentId === agentId)?.name;
}
