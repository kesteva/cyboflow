/**
 * Directory adoption and other-machine directory changes, on two machines signed in to one account against the
 * in-memory thread store double: machine B adopts an agent created on A (no pairing, no secret, a read-only
 * mirror of its connection), posts to its home thread, runs lifecycle operations, and follows what A changes;
 * a local handle collision gets a placeholder handle; one entry that cannot be applied never stalls the feed.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { agentHandleConflict, agentRegistration } from '../../../../orchestrator/persistentAgents/rows';
import { FakeThreadsRelay } from '../../connectors/bridge/__tests__/fakeThreadsRelay';
import { AgentLifecycle } from '../agentLifecycle';
import { DirectorySync } from '../directorySync';
import { BRIDGE_FIXTURE_DEFINITION } from '../../../../../../shared/types/__tests__/persistentAgentsFixtures';
import {
  SharedClock, completeBridgeCreate, makeMachine, op, seedLocalAgent, uuidIds, type Machine,
} from './threadsHarness';

const machines: Machine[] = [];
afterEach(() => {
  for (const m of machines.splice(0)) {
    m.feed.stop();
    m.outbox.stop();
    m.raw.close();
  }
});

function lifecycleOf(m: Machine, clock: SharedClock, relay: FakeThreadsRelay): AgentLifecycle {
  return new AgentLifecycle({
    store: m.store,
    transport: m.transport,
    revokeUnregistered: async (id) => {
      const row = m.store.getConnectionRow(id);
      if (row?.remote_id) relay.v1Revoke(row.remote_id);
      await m.store.recordRemoteRevoke(id, { ok: true });
    },
    isRunning: () => true,
    isThreadsKilled: () => false,
    now: clock.now,
    logger: m.logger,
    captureSeamError: (seam, err) => { m.seamErrors.push({ seam, err }); },
  });
}

function directoryOf(m: Machine): DirectorySync {
  return new DirectorySync({
    store: m.store, transport: m.transport, isRunning: () => true, isThreadsKilled: () => false, logger: m.logger,
    captureSeamError: () => undefined,
  });
}

async function twoMachines() {
  const relay = new FakeThreadsRelay();
  const clock = new SharedClock(relay);
  const a = makeMachine(relay, clock, { name: 'a', newId: uuidIds() });
  const b = makeMachine(relay, clock, { name: 'b', newId: uuidIds() });
  machines.push(a, b);
  a.feed.start();
  b.feed.start();
  return { relay, clock, a, b };
}

/** An agent created on A, registered and bound (as A's connect and cut-over leave it). */
async function agentOnA(relay: FakeThreadsRelay, a: Machine, displayName = 'Muse') {
  const agent = await seedLocalAgent(a, relay, { displayName });
  await directoryOf(a).registerPending();
  await a.device.bindAgent(agent.agentId, { clientOpId: op('bind'), expectGeneration: 1 });
  return agent;
}

const count = (m: Machine, sql: string, ...p: unknown[]): number => (m.raw.prepare(sql).get(...p) as { n: number }).n;

describe('directory adoption', () => {
  it('machine B adopts an agent created on A: a read-only mirror, no pairing, no secret, its home thread', async () => {
    const { relay, a, b } = await twoMachines();
    const agent = await agentOnA(relay, a);
    await b.feed.runNow();
    const row = b.store.getAgentRow(agent.agentId)!;
    expect(row).toMatchObject({
      handle: 'muse', display_name: 'Muse', directory_state: 'adopted', relay_generation: 1, relay_handle: 'muse',
      account_id: relay.accountId, origin: relay.origin, directory_error: null,
    });
    const conn = b.store.getCurrentConnection(agent.agentId)!;
    expect(conn).toMatchObject({ kind: 'bridge', connector_id: 'bridge', remote_id: agent.relayConnectionId, credential_id: null, bind_state: 'bound' });
    expect(JSON.parse(conn.remote_json ?? '{}')).toMatchObject({ directoryMirror: true, relayConnectionId: agent.relayConnectionId, accountId: relay.accountId });
    // Never pulled, never handed to the connector: this machine holds no mailbox for it.
    expect(b.store.listLegacyPullTargets()).toEqual([]);
    expect(b.store.listHandleRows('bridge')).toEqual([]);
    expect(b.store.getThreadRow(agent.agentId)).toMatchObject({ is_home: 1, home_agent_id: agent.agentId, account_id: relay.accountId });
  });

  it('B can post to the adopted agent\'s home thread', async () => {
    const { relay, a, b } = await twoMachines();
    const agent = await agentOnA(relay, a);
    await b.feed.runNow();
    await b.store.enqueueThreadPost(b.identity, agent.agentId, { body: 'from b' });
    b.outbox.start();
    expect(await b.outbox.runNow()).toEqual({ outcome: 'idle', sent: 1 });
    expect(relay.records(agent.agentId).filter((r) => r.sender.kind === 'user').map((r) => r.body)).toEqual(['from b']);
  });

  it('a replay never makes a second agent, home thread or current connection', async () => {
    const { relay, a, b } = await twoMachines();
    const agent = await agentOnA(relay, a);
    await b.feed.runNow();
    await b.store.dropThreadsFeedCursor(b.identity, 'test resync');
    await b.feed.runNow();
    await a.device.patchAgent(agent.agentId, { clientOpId: op('pa'), name: 'Muse Two' });
    await b.feed.runNow();
    expect(count(b, 'SELECT COUNT(*) AS n FROM persistent_agents WHERE id = ?', agent.agentId)).toBe(1);
    expect(count(b, 'SELECT COUNT(*) AS n FROM persistent_agent_threads WHERE home_agent_id = ?', agent.agentId)).toBe(1);
    expect(count(b, 'SELECT COUNT(*) AS n FROM persistent_agent_connections WHERE agent_id = ?', agent.agentId)).toBe(1);
    expect(b.store.getAgentRow(agent.agentId)?.display_name).toBe('Muse Two');
  });

  it('a local handle collision yields a placeholder that needs a rename here; the rename stays on this computer', async () => {
    const { relay, a, b } = await twoMachines();
    // B already uses "muse" for an agent of another account.
    await seedLocalAgent(b, relay, { displayName: 'Muse', accountId: 'acct_other' });
    const agent = await agentOnA(relay, a);
    await b.feed.runNow();
    const row = b.store.getAgentRow(agent.agentId)!;
    expect(row.handle).toMatch(/^muse-[0-9a-f]{4}$/);
    expect(row.relay_handle).toBe('muse');
    expect(row.directory_state).toBe('adopted');
    expect(agentHandleConflict(row)).toBe(true);
    expect(agentRegistration(row)).toBe('local_placeholder');
    expect(row.directory_error).toMatch(/Rename/);
    // A later report keeps the placeholder and its reason.
    await a.device.patchAgent(agent.agentId, { clientOpId: op('pa'), name: 'Muse!' });
    await b.feed.runNow();
    expect(b.store.getAgentRow(agent.agentId)).toMatchObject({ handle: row.handle, directory_error: row.directory_error });
    // Rename to use, on B: only B's handle changes. Nothing goes to the account, so A (which owns "muse") keeps it.
    const from = relay.requests.length;
    expect(await directoryOf(b).renameAgent(agent.agentId, { handle: 'muse-b' })).toEqual({ handle: 'muse-b', displayName: 'Muse!', relayHandle: 'muse' });
    expect(relay.requests.slice(from).filter((r) => r.route === 'patchAgent')).toEqual([]);
    const renamed = b.store.getAgentRow(agent.agentId)!;
    expect(renamed).toMatchObject({ handle: 'muse-b', relay_handle: 'muse', directory_error: null });
    expect(agentHandleConflict(renamed)).toBe(false);
    // Later reports keep B's choice: no new rename asked for while the account's handle stays the same.
    await a.device.patchAgent(agent.agentId, { clientOpId: op('pa'), name: 'Muse again' });
    await b.feed.runNow();
    expect(agentRegistration(b.store.getAgentRow(agent.agentId)!)).toBe('ok');
    await a.feed.runNow();
    expect(a.store.getAgentRow(agent.agentId)).toMatchObject({ handle: 'muse', relay_handle: 'muse' });
  });

  it('a name change made on B reaches A, the computer that created the agent, and the reverse', async () => {
    const { relay, a, b } = await twoMachines();
    const agent = await agentOnA(relay, a);
    await b.feed.runNow();
    await directoryOf(b).renameAgent(agent.agentId, { displayName: 'Muse from B' });
    await a.feed.runNow();
    expect(a.store.getAgentRow(agent.agentId)).toMatchObject({ display_name: 'Muse from B', handle: 'muse', directory_state: 'registered' });
    await directoryOf(a).renameAgent(agent.agentId, { displayName: 'Muse from A' });
    await b.feed.runNow();
    expect(b.store.getAgentRow(agent.agentId)).toMatchObject({ display_name: 'Muse from A', handle: 'muse', directory_state: 'adopted' });
  });

  it('a placeholder agent\'s name goes to the account while its handle stays on this computer', async () => {
    const { relay, a, b } = await twoMachines();
    await seedLocalAgent(b, relay, { displayName: 'Muse', accountId: 'acct_other' });
    const agent = await agentOnA(relay, a);
    await b.feed.runNow();
    const placeholder = b.store.getAgentRow(agent.agentId)!.handle;
    // The name alone: it reaches the account, and the placeholder still asks for a rename here.
    await directoryOf(b).renameAgent(agent.agentId, { displayName: 'Muse B' });
    expect(agentRegistration(b.store.getAgentRow(agent.agentId)!)).toBe('local_placeholder');
    expect(b.store.getAgentRow(agent.agentId)).toMatchObject({ handle: placeholder, display_name: 'Muse B' });
    // Both: one request carrying the name; the handle is B's alone.
    const from = relay.requests.length;
    expect(await directoryOf(b).renameAgent(agent.agentId, { displayName: 'Muse Bee', handle: 'muse-b' }))
      .toEqual({ handle: 'muse-b', displayName: 'Muse Bee', relayHandle: 'muse' });
    expect(relay.requests.slice(from).filter((r) => r.route === 'patchAgent')).toHaveLength(1);
    expect(b.store.getAgentRow(agent.agentId)).toMatchObject({ handle: 'muse-b', display_name: 'Muse Bee', relay_handle: 'muse', directory_error: null });
    expect(agentRegistration(b.store.getAgentRow(agent.agentId)!)).toBe('ok');
    await a.feed.runNow();
    expect(a.store.getAgentRow(agent.agentId)).toMatchObject({ handle: 'muse', relay_handle: 'muse', display_name: 'Muse Bee' });
  });

  it('a rename on another computer to a handle this computer uses asks for a rename here, which stays here', async () => {
    const { relay, a, b } = await twoMachines();
    await seedLocalAgent(b, relay, { displayName: 'Scout', accountId: 'acct_other' });
    const agent = await agentOnA(relay, a);
    await b.feed.runNow();
    expect(agentRegistration(b.store.getAgentRow(agent.agentId)!)).toBe('ok');
    // A renames the agent in the account to "scout", which B already uses for another agent.
    await directoryOf(a).renameAgent(agent.agentId, { handle: 'scout' });
    await b.feed.runNow();
    const row = b.store.getAgentRow(agent.agentId)!;
    expect(row).toMatchObject({ handle: 'muse', relay_handle: 'scout' });
    expect(agentRegistration(row)).toBe('local_placeholder');
    const from = relay.requests.length;
    await directoryOf(b).renameAgent(agent.agentId, { handle: 'scout-b' });
    expect(relay.requests.slice(from).filter((r) => r.route === 'patchAgent')).toEqual([]);
    expect(agentRegistration(b.store.getAgentRow(agent.agentId)!)).toBe('ok');
    await a.feed.runNow();
    expect(a.store.getAgentRow(agent.agentId)?.handle).toBe('scout');
  });

  it('an adopted agent the account holds under a stand-in handle is the account\'s conflict: its rename goes to the account', async () => {
    const { relay, a, b } = await twoMachines();
    // "muse" is taken in the account by an agent registered first from B.
    await agentOnA(relay, b, 'Muse');
    const ours = await agentOnA(relay, a, 'Muse');
    await b.feed.runNow();
    const row = b.store.getAgentRow(ours.agentId)!;
    expect(row.directory_state).toBe('adopted');
    expect(row.relay_handle).toMatch(/^muse-[0-9a-f]{4}$/);
    expect(agentRegistration(row)).toBe('handle_conflict');
    await directoryOf(b).renameAgent(ours.agentId, { handle: 'muse-two' });
    expect(relay.requests.filter((r) => r.route === 'patchAgent')).toHaveLength(1);
    expect(agentRegistration(b.store.getAgentRow(ours.agentId)!)).toBe('ok');
    await a.feed.runNow();
    expect(a.store.getAgentRow(ours.agentId)).toMatchObject({ handle: 'muse-two', relay_handle: 'muse-two' });
  });

  it('a provisional handle from registration is never followed on its own', async () => {
    const { relay, a, b } = await twoMachines();
    const theirs = await agentOnA(relay, b, 'Muse');
    const ours = await agentOnA(relay, a, 'Muse');
    await a.feed.runNow();
    const row = a.store.getAgentRow(ours.agentId)!;
    expect(row.handle).toBe('muse');
    expect(row.relay_handle).toMatch(/^muse-[0-9a-f]{4}$/);
    expect(row.directory_state).toBe('handle_conflict');
    // The other machine's agent was adopted here under a placeholder: "muse" is ours locally.
    expect(a.store.getAgentRow(theirs.agentId)?.handle).toMatch(/^muse-[0-9a-f]{4}$/);
  });

  it('a disconnect on A shows revoked on B; a replace on A switches B to a mirror of the new connection', async () => {
    const { relay, clock, a, b } = await twoMachines();
    const first = await agentOnA(relay, a, 'First');
    const second = await agentOnA(relay, a, 'Second');
    await b.feed.runNow();
    const la = lifecycleOf(a, clock, relay);
    await la.disconnect(first.agentId);
    const next = relay.createConnection();
    await a.device.replaceAgent(second.agentId, { clientOpId: op('re'), expectGeneration: 1, newConnectionId: next });
    await b.feed.runNow();
    const gone = b.store.getCurrentConnection(first.agentId)!;
    expect([gone.state, gone.remote_revoke_state]).toEqual(['revoked', 'done']);
    const cur = b.store.getCurrentConnection(second.agentId)!;
    expect([cur.remote_id, cur.is_current]).toEqual([next, 1]);
    expect(count(b, 'SELECT COUNT(*) AS n FROM persistent_agent_connections WHERE agent_id = ? AND is_current = 1', second.agentId)).toBe(1);
    const old = b.raw.prepare('SELECT state, is_current FROM persistent_agent_connections WHERE remote_id = ?').get(second.relayConnectionId);
    expect(old).toEqual({ state: 'revoked', is_current: 0 });
    expect(b.store.getAgentRow(second.agentId)?.relay_generation).toBe(2);
  });

  it('lifecycle operations work from the adopting machine', async () => {
    const { relay, clock, a, b } = await twoMachines();
    const agent = await agentOnA(relay, a);
    await b.feed.runNow();
    const lb = lifecycleOf(b, clock, relay);
    const probe = await lb.probe(agent.agentId);
    expect(probe.probeId).toMatch(/^pb_/);
    relay.vendorRead(agent.agentId);
    await b.feed.runNow();
    expect(b.store.getCurrentConnection(agent.agentId)?.state).toBe('verified');
    const repaired = await lb.repair(agent.agentId);
    expect(repaired.generation).toBe(2);
    await a.feed.runNow();
    expect(a.store.getAgentRow(agent.agentId)?.relay_generation).toBe(2);
    expect(a.store.getCurrentConnection(agent.agentId)?.state).toBe('pending');
    expect((await lb.disconnect(agent.agentId)).remoteRevoke).toBe('done');
    await a.feed.runNow();
    expect(a.store.getCurrentConnection(agent.agentId)?.state).toBe('revoked');
  });

  it('the adopted mirror carries where the vendor pairs, so Pairing details from B show it; a revoke keeps the last known', async () => {
    const { relay, clock, a, b } = await twoMachines();
    const agent = await agentOnA(relay, a);
    await b.feed.runNow();
    const remote = (): Record<string, unknown> => JSON.parse(b.store.getCurrentConnection(agent.agentId)?.remote_json ?? '{}');
    expect(remote()).toMatchObject({
      directoryMirror: true,
      mcpUrl: `https://relay.example.test/mcp/${agent.relayConnectionId}`,
      httpBase: `https://relay.example.test/http/${agent.relayConnectionId}`,
    });
    // A re-pairing from B works through the account and leaves the URLs in place for the pairing view.
    const repaired = await lifecycleOf(b, clock, relay).repair(agent.agentId);
    expect(repaired.pairingCode).toEqual(expect.any(String));
    await b.feed.runNow();
    expect(remote().mcpUrl).toBe(`https://relay.example.test/mcp/${agent.relayConnectionId}`);
    // Revoked elsewhere: the directory names no URLs any more; the last known stay.
    await lifecycleOf(a, clock, relay).disconnect(agent.agentId);
    await b.feed.runNow();
    expect(b.store.getCurrentConnection(agent.agentId)?.state).toBe('revoked');
    expect(remote().mcpUrl).toBe(`https://relay.example.test/mcp/${agent.relayConnectionId}`);
  });

  it('Reconnect from the adopting machine after a disconnect: a new connection made on B is installed through the account', async () => {
    const { relay, clock, a, b } = await twoMachines();
    const agent = await agentOnA(relay, a);
    await b.feed.runNow();
    await lifecycleOf(a, clock, relay).disconnect(agent.agentId);
    await b.feed.runNow();
    expect(b.store.getCurrentConnection(agent.agentId)?.state).toBe('revoked');
    // Reconnect on B: a new connection created over protocol 1 here, then verified (the Bridge's switch).
    const { connectionId: n } = await b.store.createPendingConnection(agent.agentId, {
      kind: 'bridge', connectorId: 'bridge', connectorVersion: 1, transport: 'relay-mcp', credentialId: null,
      descriptor: BRIDGE_FIXTURE_DEFINITION.capabilities,
    });
    const next = await completeBridgeCreate(b, relay, n);
    await b.store.setConnectionState(n, { state: 'verified' });
    expect(await lifecycleOf(b, clock, relay).onConnectionVerified(n)).toMatchObject({ outcome: 'replaced' });
    const cur = b.store.getCurrentConnection(agent.agentId)!;
    expect([cur.id, cur.remote_id]).toEqual([n, next]);
    expect(JSON.parse(cur.remote_json ?? '{}').directoryMirror).toBeUndefined();
    // A follows: the agent is connected again, through B's connection (a mirror on A).
    await a.feed.runNow();
    const onA = a.store.getCurrentConnection(agent.agentId)!;
    expect(onA.remote_id).toBe(next);
    expect(JSON.parse(onA.remote_json ?? '{}').directoryMirror).toBe(true);
  });

  it('a replace from B of a connection A never bound binds it through the account first, then replaces; B keeps its new connection', async () => {
    const { relay, clock, a, b } = await twoMachines();
    const agent = await seedLocalAgent(a, relay, { displayName: 'Muse' });
    await directoryOf(a).registerPending();
    await b.feed.runNow();
    expect(b.store.getCurrentConnection(agent.agentId)?.bind_state ?? 'unbound').not.toBe('bound');
    const { connectionId: n } = await b.store.createPendingConnection(agent.agentId, {
      kind: 'bridge', connectorId: 'bridge', connectorVersion: 1, transport: 'relay-mcp', credentialId: null,
      descriptor: BRIDGE_FIXTURE_DEFINITION.capabilities,
    });
    const next = await completeBridgeCreate(b, relay, n);
    await b.store.setConnectionState(n, { state: 'verified' });
    expect(await lifecycleOf(b, clock, relay).onConnectionVerified(n)).toMatchObject({ outcome: 'replaced' });
    expect(b.store.getCurrentConnection(agent.agentId)?.remote_id).toBe(next);
    expect(relay.connectionInfo(next)?.active).toBe(true);
  });

  it('an archive on another machine reaches B', async () => {
    const { relay, a, b } = await twoMachines();
    const agent = await agentOnA(relay, a);
    await b.feed.runNow();
    await a.device.patchAgent(agent.agentId, { clientOpId: op('pa'), archived: true });
    await b.feed.runNow();
    expect(b.store.getAgentRow(agent.agentId)?.archived_at).not.toBeNull();
  });

  it('one entry that cannot be applied never stalls the feed; it is adopted once it can be', async () => {
    const { relay, a, b } = await twoMachines();
    const bad = await agentOnA(relay, a, 'Bad');
    const good = await agentOnA(relay, a, 'Good');
    b.raw.exec(`CREATE TRIGGER refuse_bad BEFORE INSERT ON persistent_agents WHEN NEW.id = '${bad.agentId}'
                BEGIN SELECT RAISE(ABORT, 'refused'); END;`);
    expect(await b.feed.runNow()).toMatchObject({ outcome: 'synced' });
    expect(b.store.getAgentRow(good.agentId)?.directory_state).toBe('adopted');
    expect(b.store.getAgentRow(bad.agentId)).toBeNull();
    expect(count(b, 'SELECT COUNT(*) AS n FROM persistent_agent_connections WHERE agent_id = ?', bad.agentId)).toBe(0);
    expect(b.store.getThreadsFeedState(b.identity)?.cursor).not.toBeNull();
    b.raw.exec('DROP TRIGGER refuse_bad');
    await a.device.patchAgent(bad.agentId, { clientOpId: op('pa'), name: 'Bad, fixed' });
    await b.feed.runNow();
    expect(b.store.getAgentRow(bad.agentId)).toMatchObject({ directory_state: 'adopted', display_name: 'Bad, fixed' });
  });
});
