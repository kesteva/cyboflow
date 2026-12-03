/**
 * Two-machine parity on the in-memory thread store double (design 8, the D1 activation list): two full
 * persistent-agents compositions, each with its own database and its own device of one account, share one double.
 *
 * Machine A starts from a pre-cut-over database (migrations up to the one before the cut-over, with pre-thread
 * messages in every send state) and upgrades (migration 157). Its agent's connection still holds protocol-1
 * content in its mailbox. A registers the agent, settles the ambiguous send with the protocol-1 reconcile, binds
 * the connection (the double imports the mailbox), sends the queued post under its old id, and shows every
 * message exactly once. Machine B adopts the agent from the directory and shows the same home thread. A receipt
 * reaches both. Probe, repair and replace work from either machine, each seeing the other's change.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';
import type { ConfigManager } from '../../configManager';
import { dbAdapter } from '../../../orchestrator/__test_fixtures__/dbAdapter';
import { composePersistentAgents, type PersistentAgentsComposition, type PersistentAgentsCompositionDeps } from '../../../persistentAgentsComposition';
import { _resetPersistentAgentsFacadeForTesting } from '../../../orchestrator/persistentAgentsBridge';
import { BRIDGE_DESCRIPTOR } from '../../../../../shared/types/__tests__/persistentAgentsFixtures';
import type { ThreadMessageView } from '../../../../../shared/types/persistentAgents';
import { FakeThreadsRelay } from '../connectors/bridge/__tests__/fakeThreadsRelay';
import { checked } from '../threads/__tests__/threadsHarness';
import type { ReconcileItem, ReconcileResult } from '../connectorContract';
import { THREADS_CUTOVER_MIGRATION, THREADS_MIGRATIONS, readThreadsMigration } from './threadsFixtures';
import { createFakeConnector, emptyBatch, makeLogger, type FakeConnector } from './fakeConnector';
import { mapInboundPage } from '../connectors/bridge/inboundMapper';
import { FEED_DISABLED_RECHECK_MS } from '../threads/threadFeed';
import type { InboundPage, RelayEnvelope } from '../../../../../shared/types/relayProtocol';

const AGENT = 'aaaaaaaa-1111-4222-8333-444444444444';
const MIN = 60_000;

class FakeConfig extends EventEmitter {
  isAgentsAvailable(): boolean { return true; }
  isAgentsEnabled(): boolean { return true; }
  getConfig(): ReturnType<ConfigManager['getConfig']> {
    return { agents: { enabled: true } } as ReturnType<ConfigManager['getConfig']>;
  }
}

interface Machine {
  name: string;
  raw: Database.Database;
  comp: PersistentAgentsComposition;
  fake: FakeConnector;
}

const machines: Machine[] = [];
afterEach(() => {
  for (const m of machines.splice(0)) {
    m.comp.stop();
    m.raw.close();
  }
  _resetPersistentAgentsFacadeForTesting();
});

/** A machine: a database (seeded before the cut-over when `seed` is given), a composition, a device of the account. */
function machine(relay: FakeThreadsRelay, name: string, seed?: (raw: Database.Database) => void): Machine {
  const raw = new Database(':memory:');
  raw.pragma('foreign_keys = ON');
  for (const f of THREADS_MIGRATIONS) {
    if (f === THREADS_CUTOVER_MIGRATION) seed?.(raw);
    raw.exec(readThreadsMigration(f));
  }
  const fake = createFakeConnector({ now: () => new Date(relay.nowMs) });
  const device = checked(relay.device({ deviceId: `dev_${name}` }));
  const deps: PersistentAgentsCompositionDeps = {
    db: dbAdapter(raw),
    configManager: new FakeConfig() as unknown as PersistentAgentsCompositionDeps['configManager'],
    logger: makeLogger(),
    cloud: null,
    captureSeamError: () => undefined,
    encrypt: (p) => Buffer.from(p),
    decrypt: (c) => c.toString(),
    now: () => new Date(relay.nowMs),
    wireConnectors: (ctx) => {
      ctx.register(fake.registration);
      return { start() {}, stop() {}, threads: device };
    },
  };
  const comp = composePersistentAgents(deps);
  const m = { name, raw, comp, fake };
  machines.push(m);
  return m;
}

/** The pre-cut-over state of machine A: one Bridge agent with messages in every send state. */
function seedPreCutover(relay: FakeThreadsRelay, relayConnectionId: string): (raw: Database.Database) => void {
  return (raw) => {
    const at = (minAgo: number): string => new Date(relay.nowMs - minAgo * MIN).toISOString();
    raw.prepare(
      `INSERT INTO persistent_agents (id, handle, display_name, vendor, account_id, origin, created_at, updated_at)
       VALUES (?, 'muse', 'Muse', 'meta-muse', ?, ?, ?, ?)`,
    ).run(AGENT, relay.accountId, relay.origin, at(120), at(120));
    const remote = {
      v: 1, origin: relay.origin, accountId: relay.accountId, relayConnectionId, transport: 'relay-mcp', label: null,
      mcpUrl: 'https://relay.example.test/mcp/x', httpBase: 'https://relay.example.test/http/x', pairingIssuedAt: null,
      pairedClient: null, pairCalledAt: null, firstInboundAt: null, firstPickupAt: null, relayState: 'active',
    };
    raw.prepare(
      `INSERT INTO persistent_agent_connections (id, agent_id, kind, connector_id, connector_version, transport, state,
         capabilities_json, remote_id, remote_json, inbound_cursor, relay_epoch, is_current, verified_at, created_at, updated_at)
       VALUES ('conn-a', ?, 'bridge', 'bridge', 1, 'relay-mcp', 'verified', ?, ?, ?, NULL, 1, 1, ?, ?, ?)`,
    ).run(AGENT, JSON.stringify({ descriptor: BRIDGE_DESCRIPTOR, descriptorVersion: 1, observed: {} }), relayConnectionId,
      JSON.stringify(remote), at(119), at(120), at(120));
    const msg = raw.prepare(
      `INSERT INTO persistent_agent_messages (id, agent_id, connection_id, direction, author, kind, body, links_json,
         remote_event_id, send_state, created_at, updated_at)
       VALUES (?, ?, 'conn-a', ?, ?, 'text', ?, '[]', ?, ?, ?, ?)`,
    );
    msg.run('in-1', AGENT, 'in', 'agent', 'hello from before', 'env-1', null, at(60), at(60));
    msg.run('out-1', AGENT, 'out', 'user', 'question one', 'out-1', 'on_bridge', at(50), at(50));
    msg.run('amb-1', AGENT, 'out', 'user', 'maybe sent', null, 'in_flight', at(40), at(40));
    msg.run('q-1', AGENT, 'out', 'user', 'queued one', null, 'queued', at(30), at(30));
  };
}

/**
 * A protocol-1 inbound page of what a connection's mailbox holds in the double, as the relay serves it to the desktop:
 * a pickup receipt for every outbound envelope the vendor picked up, then the vendor's messages.
 */
function v1Page(relay: FakeThreadsRelay, connectionId: string): InboundPage {
  const box = relay.v1Mailbox(connectionId);
  const items: RelayEnvelope[] = [];
  const iso = (ms: number | undefined): string => new Date(ms ?? relay.nowMs).toISOString();
  for (const e of box.outbound.filter((x) => x.pickedUp)) {
    items.push({
      id: `rcpt:${e.id}:picked_up`, connectionId, direction: 'in', kind: 'receipt', body: '', links: [], relaySeq: items.length + 1,
      createdAt: iso(e.createdAt), pickedUpAt: null, receipt: { refId: e.id, event: 'picked_up', at: iso(e.createdAt) },
    });
  }
  for (const e of box.inbound) {
    items.push({
      id: e.id, connectionId, direction: 'in', kind: 'text', body: e.body, links: e.links ?? [], relaySeq: items.length + 1,
      createdAt: iso(e.createdAt), pickedUpAt: null,
    });
  }
  return { epoch: 1, items, head: items.length };
}

/** The message bodies of a thread (records and posts; system records left out), in display order. */
function bodies(m: Machine): string[] {
  return m.comp.service.getThread({ threadId: AGENT, limit: 200 }).messages
    .filter((v: ThreadMessageView) => v.sender.kind !== 'system')
    .map((v) => v.body);
}

async function settle(...ms: Machine[]): Promise<void> {
  for (let i = 0; i < 3; i++) {
    for (const m of ms) {
      await m.comp.threads?.feed.runNow();
      await m.comp.threads?.binder.run();
      await m.comp.threads?.outbox.runNow();
      await m.comp.threads?.feed.runNow();
    }
  }
}

describe('two machines, one account: the cut-over and parity of the home thread', () => {
  it('first launch with threads off on the server reads paused; then a bind that keeps failing says posts wait for the switch', async () => {
    const relay = new FakeThreadsRelay();
    const relayConnectionId = relay.createConnection();
    relay.threadsEnabled = false;
    const a = machine(relay, 'a', seedPreCutover(relay, relayConnectionId));
    a.fake.script.pushReconcile(async (): Promise<ReconcileResult[]> => [{ messageId: 'amb-1', outcome: 'not_found' }]);
    a.comp.start();
    await settle(a);
    // No snapshot was ever taken, yet the threads read as paused and the queued post says why it waits.
    expect(a.raw.prepare('SELECT cursor, threads_enabled FROM persistent_agent_feed_state').all()).toEqual([{ cursor: null, threads_enabled: 0 }]);
    expect(a.comp.service.threadsStatus().state).toBe('paused');
    const page = a.comp.service.getThread({ threadId: AGENT, limit: 50 });
    expect(page.status).toBe('paused');
    expect(page.messages.find((v) => v.body === 'queued one')?.postState).toBe('pending');

    // Threads on, but the bind keeps failing: the home thread waits for the switch to agent threads.
    relay.threadsEnabled = true;
    relay.advance(FEED_DISABLED_RECHECK_MS + 1);
    relay.inject({ route: 'bindAgent', times: 1_000 }, { kind: 'error', code: 'unavailable', retryAfterMs: 1 });
    await settle(a);
    expect(a.comp.service.threadsStatus().state).toBe('ready');
    expect(a.comp.service.getThread({ threadId: AGENT, limit: 50 }).status).toBe('awaiting_cutover');
    // Threads coming back redoes the registration the off switch stopped.
    expect(a.raw.prepare('SELECT directory_state FROM persistent_agents').get()).toEqual({ directory_state: 'registered' });
    relay.clearFaults();
    for (let i = 0; i < 10 && a.comp.service.getThread({ threadId: AGENT, limit: 50 }).status !== 'ready'; i++) {
      relay.advance(30 * MIN);
      await settle(a);
    }
    expect(a.comp.service.getThread({ threadId: AGENT, limit: 50 }).status).toBe('ready');
  });

  it('a re-post of a held send that reaches the server before the bind\'s import leaves one record, shown once', async () => {
    const relay = new FakeThreadsRelay();
    const relayConnectionId = relay.createConnection();
    // The send A had put on the bridge before the upgrade is still held by the protocol-1 mailbox.
    relay.v1Outbound(relayConnectionId, { id: 'out-1', body: 'question one', createdAt: relay.nowMs - 50 * MIN });
    const a = machine(relay, 'a', seedPreCutover(relay, relayConnectionId));
    a.fake.script.pushReconcile(async (): Promise<ReconcileResult[]> => [{ messageId: 'amb-1', outcome: 'not_found' }]);
    // The bind is held back until the re-post of the same send (its envelope id as clientOpId) has landed.
    relay.inject({ route: 'bindAgent', times: 1_000 }, { kind: 'error', code: 'unavailable', retryAfterMs: 1 });
    a.comp.start();
    await vi.waitFor(() => expect(a.raw.prepare('SELECT directory_state FROM persistent_agents').get())
      .toEqual({ directory_state: 'registered' }), { timeout: 5_000 });
    const w = relay.accountState();
    await checked(relay.device({ deviceId: 'dev_repost' })).postMessage(AGENT, {
      clientOpId: 'out-1', body: 'question one', mentions: [], expectEpoch: w.epoch, expectHistoryGeneration: w.historyGeneration,
    });
    relay.clearFaults();
    for (let i = 0; i < 10 && a.raw.prepare('SELECT bind_state FROM persistent_agent_connections WHERE id = ?').pluck().get('conn-a') !== 'bound'; i++) {
      relay.advance(30 * MIN);
      await settle(a);
    }
    expect(a.raw.prepare('SELECT bind_state FROM persistent_agent_connections WHERE id = ?').get('conn-a')).toEqual({ bind_state: 'bound' });
    await settle(a);
    // No duplicate row: the import skipped the envelope a delivery already held.
    const asked = relay.records(AGENT).filter((r) => r.body === 'question one');
    expect(asked.map((r) => [r.clientOpId, r.importedFrom])).toEqual([['out-1', null]]);
    expect(relay.deliveries(asked[0].recordId)).toHaveLength(1);
    expect(bodies(a).filter((t) => t === 'question one')).toHaveLength(1);
  });

  it('a reply to an agent created here is stored without its thread being opened; an adopted agent\'s thread syncs once opened', async () => {
    const relay = new FakeThreadsRelay();
    const relayConnectionId = relay.createConnection();
    const a = machine(relay, 'a', seedPreCutover(relay, relayConnectionId));
    a.fake.script.pushReconcile(async (): Promise<ReconcileResult[]> => {
      relay.v1Outbound(relayConnectionId, { id: 'amb-1', body: 'maybe sent', createdAt: relay.nowMs - 40 * MIN });
      return [{ messageId: 'amb-1', outcome: 'found', receipt: { state: 'on_bridge', acceptedAt: new Date(relay.nowMs).toISOString() } }];
    });
    a.comp.start();
    await vi.waitFor(() => expect(a.raw.prepare('SELECT bind_state FROM persistent_agent_connections WHERE id = ?').get('conn-a'))
      .toEqual({ bind_state: 'bound' }), { timeout: 5_000 });
    await settle(a);
    const b = machine(relay, 'b');
    b.comp.start();
    await vi.waitFor(() => expect(b.comp.service.listAgents({ includeArchived: false }).map((v) => v.id)).toEqual([AGENT]), { timeout: 5_000 });
    await settle(b);

    relay.vendorPost(AGENT, { body: 'reply after the bind', threadId: AGENT });
    await settle(a, b);
    const stored = (m: Machine): unknown =>
      m.raw.prepare('SELECT band FROM persistent_agent_thread_messages WHERE thread_id = ? AND body = ?').get(AGENT, 'reply after the bind');
    // A created the agent: its thread syncs as protocol 1 pulled every reply, never viewed.
    expect(stored(a)).toEqual({ band: 1 });
    // B adopted it: nothing is fetched until the thread is opened there.
    expect(stored(b)).toBeUndefined();
    b.comp.service.getThread({ threadId: AGENT, limit: 50 });
    await settle(b);
    expect(stored(b)).toEqual({ band: 1 });
  });

  it('A upgrades and binds (import, re-post, receipts); B adopts; both show the same thread; probe, repair and replace work from either', async () => {
    const relay = new FakeThreadsRelay();
    const relayConnectionId = relay.createConnection();
    // What the connection's protocol-1 mailbox holds at the upgrade: a reply A already mirrored, one it never saw,
    // and the send A had put on the bridge.
    relay.v1Inbound(relayConnectionId, { id: 'env-1', body: 'hello from before', createdAt: relay.nowMs - 60 * MIN });
    relay.v1Inbound(relayConnectionId, { id: 'env-2', body: 'reply after upgrade' });
    relay.v1Outbound(relayConnectionId, { id: 'out-1', body: 'question one', createdAt: relay.nowMs - 50 * MIN });

    const a = machine(relay, 'a', seedPreCutover(relay, relayConnectionId));
    // The ambiguous send is found by the protocol-1 reconcile: it reached the mailbox before the upgrade.
    a.fake.script.pushReconcile(async (): Promise<ReconcileResult[]> => {
      relay.v1Outbound(relayConnectionId, { id: 'amb-1', body: 'maybe sent', createdAt: relay.nowMs - 40 * MIN });
      return [{ messageId: 'amb-1', outcome: 'found', receipt: { state: 'on_bridge', acceptedAt: new Date(relay.nowMs).toISOString() } }];
    });
    a.comp.start();
    // Before anything is bound the queued send waits (a pending post), and nothing was sent over protocol 1. Read from
    // the database: reading the thread through the service would mark it opened here.
    expect(a.raw.prepare('SELECT post_state FROM persistent_agent_thread_messages WHERE body = ?').get('queued one'))
      .toEqual({ post_state: 'pending' });
    await vi.waitFor(() => expect(a.raw.prepare('SELECT bind_state FROM persistent_agent_connections WHERE id = ?').get('conn-a'))
      .toEqual({ bind_state: 'bound' }), { timeout: 5_000 });
    await settle(a);
    const reconciled = a.fake.calls.filter((c) => c.method === 'reconcile');
    expect(reconciled.map((c) => (c.args[0] as ReconcileItem[]).map((i) => i.messageId))).toEqual([['amb-1']]);
    expect(a.fake.calls.some((c) => c.method === 'acknowledge')).toBe(false);

    // Every message exactly once on A: pre-cut-over rows matched to their imports, the rest as records.
    expect(bodies(a)).toEqual(['hello from before', 'question one', 'maybe sent', 'reply after upgrade', 'queued one']);
    const recs = relay.records(AGENT).filter((r) => r.sender.kind !== 'system');
    expect(recs.map((r) => [r.body, r.clientOpId, r.importedFrom])).toEqual([
      ['hello from before', null, 'env-1'],
      ['reply after upgrade', null, 'env-2'],
      ['question one', 'out-1', 'out-1'],
      ['maybe sent', 'amb-1', 'amb-1'],
      ['queued one', 'q-1', null],
    ]);

    // B adopts the agent and shows the same home thread.
    const b = machine(relay, 'b');
    b.comp.start();
    await vi.waitFor(() => expect(b.comp.service.listAgents({ includeArchived: false }).map((v) => v.id)).toEqual([AGENT]), { timeout: 5_000 });
    bodies(b);
    await settle(b);
    expect(new Set(bodies(b))).toEqual(new Set(bodies(a)));
    expect(bodies(b)).toHaveLength(5);

    // A pickup of the imported send reaches both machines.
    const out1 = recs.find((r) => r.clientOpId === 'out-1');
    if (!out1) throw new Error('out-1 was not imported');
    expect(relay.setDeliveryState(out1.recordId, AGENT, 'picked_up')).toBe(true);
    await settle(a, b);
    const pickedOn = (m: Machine): string | null =>
      m.comp.service.getThread({ threadId: AGENT, limit: 50 }).messages.find((v) => v.body === 'question one')?.pickedUpAt ?? null;
    expect(pickedOn(a)).not.toBeNull();
    expect(pickedOn(b)).not.toBeNull();

    // A post from B lands on A once.
    await b.comp.service.send({ threadId: AGENT, text: 'from the second computer' });
    await settle(b, a);
    expect(bodies(a).filter((t) => t === 'from the second computer')).toHaveLength(1);

    // Probe from B (it holds no secret and no mailbox for the agent).
    const bConn = b.comp.service.listAgents({ includeArchived: false })[0].connection;
    if (!bConn) throw new Error('B has no connection for the adopted agent');
    const probesBefore = relay.requests.filter((q) => q.route === 'probeAgent' && q.deviceId === 'dev_b').length;
    expect((await b.comp.service.verify({ connectionId: bConn.id })).probeQueued).toBe(true);
    expect(relay.requests.filter((q) => q.route === 'probeAgent' && q.deviceId === 'dev_b')).toHaveLength(probesBefore + 1);

    // Repair from A: a new generation that B follows.
    const pairing = await a.comp.service.repairPairing({ connectionId: 'conn-a' });
    expect(pairing.pairingCode).toEqual(expect.any(String));
    await settle(b);
    const generation = (m: Machine): number | null =>
      (m.raw.prepare('SELECT relay_generation AS g FROM persistent_agents WHERE id = ?').get(AGENT) as { g: number | null }).g;
    expect(generation(a)).toBe(2);
    expect(generation(b)).toBe(2);

    // Replace from B: a new connection created on B, verified by its own mailbox, installed through the directory.
    const replacement = relay.createConnection();
    b.fake.script.pushConnect({
      remoteId: replacement,
      remote: { v: 1, origin: relay.origin, accountId: relay.accountId, relayConnectionId: replacement, transport: 'relay-mcp' },
      transport: 'relay-mcp', inboundCursor: null, relayEpoch: 1, pairing: null, facts: [],
    });
    // B reads the replacement's protocol-1 mailbox (not bound yet) through the real inbound mapping, so the
    // round-trip evidence comes from what the mailbox holds: a pickup of B's probe, then the agent's reply.
    b.fake.connector.pull = async (h, cursor) => (h.remoteId === replacement
      ? mapInboundPage({
        page: v1Page(relay, replacement), requested: { epoch: 1, seq: 0 }, nowMs: relay.nowMs,
        remote: {
          v: 1, origin: relay.origin, accountId: relay.accountId, relayConnectionId: replacement, transport: 'relay-mcp',
          label: null, mcpUrl: 'https://relay.example.test/mcp/r', httpBase: 'https://relay.example.test/http/r',
          pairingIssuedAt: null, pairedClient: null, pairCalledAt: null, firstInboundAt: null, firstPickupAt: null,
          relayState: 'active',
        },
      }).batch
      : emptyBatch({ nextCursor: cursor }));
    const sw = await b.comp.service.switchConnection({ agentId: AGENT, connection: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' } });
    // Nothing verifies it yet: no probe was sent, so there is no pickup.
    expect(b.raw.prepare('SELECT state, is_current FROM persistent_agent_connections WHERE id = ?').get(sw.connectionId))
      .toEqual({ state: 'pending', is_current: 0 });
    // Verify on B: the connection is not bound, so the probe goes to its own mailbox over protocol 1.
    b.fake.script.pushVerify({ facts: [], probe: { body: 'Please reply with lantern.' } });
    b.fake.script.pushReconcile(async (): Promise<ReconcileResult[]> => {
      const items = b.fake.calls.filter((c) => c.method === 'reconcile').at(-1)?.args[0] as ReconcileItem[];
      for (const i of items) relay.v1Outbound(replacement, { id: i.messageId, body: i.body });
      return items.map((i) => ({ messageId: i.messageId, outcome: 'found', receipt: { state: 'on_bridge', acceptedAt: new Date(relay.nowMs).toISOString() } }));
    });
    expect((await b.comp.service.verify({ connectionId: sw.connectionId })).probeQueued).toBe(true);
    const probe = relay.v1Mailbox(replacement).outbound;
    expect(probe).toEqual([expect.objectContaining({ body: 'Please reply with lantern.' })]);
    expect(probe[0].id.startsWith('probe:')).toBe(true);
    // The vendor picks the probe up and replies.
    relay.v1Outbound(replacement, { ...probe[0], pickedUp: true });
    relay.advance(1_000);
    relay.v1Inbound(replacement, { id: 'env-lantern', body: 'lantern' });
    // Another verify reads the mailbox (no second probe inside the window): pickup + reply = round trip.
    expect((await b.comp.service.verify({ connectionId: sw.connectionId })).probeQueued).toBe(false);
    expect(relay.v1Mailbox(replacement).outbound).toHaveLength(1);
    await vi.waitFor(() => expect(b.raw.prepare('SELECT is_current FROM persistent_agent_connections WHERE id = ?').get(sw.connectionId))
      .toEqual({ is_current: 1 }), { timeout: 5_000 });
    expect(relay.connectionInfo(replacement)).toMatchObject({ active: true, agentId: AGENT });
    await settle(a);
    // A follows: its own connection is retired, the agent is connected through B's connection (a mirror on A).
    expect(a.raw.prepare('SELECT is_current, state FROM persistent_agent_connections WHERE id = ?').get('conn-a'))
      .toEqual({ is_current: 0, state: 'revoked' });
    const aConn = a.comp.service.listAgents({ includeArchived: false })[0].connection;
    expect(aConn?.id).not.toBe('conn-a');
    expect(generation(a)).toBe(3);
    // And a probe works from A on the connection it only mirrors.
    if (!aConn) throw new Error('A has no current connection');
    expect((await a.comp.service.verify({ connectionId: aConn.id })).probeQueued).toBe(true);
    // The thread is still the same on both.
    await settle(a, b);
    expect(new Set(bodies(a))).toEqual(new Set(bodies(b)));
  });
});
