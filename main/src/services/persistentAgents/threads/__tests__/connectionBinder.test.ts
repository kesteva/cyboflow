/**
 * ConnectionBinder against the in-memory thread store double: ambiguous pre-thread sends settled first with the
 * protocol-1 reconcile (found → awaiting import, young → re-posted under the old id, old → failed with Resend),
 * then the bind; a 426 connection_bound means bound elsewhere; a transient reconcile failure leaves the agent
 * for the next run; a generation conflict is retried once.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIVE_RETENTION_MS } from '../../../../../../shared/types/relayProtocol';
import { FakeThreadsRelay } from '../../connectors/bridge/__tests__/fakeThreadsRelay';
import { ConnectorError } from '../../connectorErrors';
import type { ReconcileItem, ReconcileResult } from '../../connectorContract';
import { THREADS_ERROR_CODES } from '../../threadsContract';
import { DirectorySync } from '../directorySync';
import { ConnectionBinder, bindOpId, type LegacyReconcile } from '../connectionBinder';
import { SharedClock, makeMachine, routesSince, seedLocalAgent, uuidIds, type Machine } from './threadsHarness';

const machines: Machine[] = [];
afterEach(() => {
  for (const m of machines.splice(0)) {
    m.feed.stop();
    m.outbox.stop();
    m.raw.close();
  }
});

async function setup(reconcile: LegacyReconcile = () => Promise.resolve([])) {
  const relay = new FakeThreadsRelay();
  const clock = new SharedClock(relay);
  const m = makeMachine(relay, clock, { newId: uuidIds() });
  machines.push(m);
  m.feed.start();
  m.outbox.start();
  const a = await seedLocalAgent(m, relay, { displayName: 'Muse' });
  const common = {
    store: m.store, transport: m.transport, isRunning: () => m.env.running, isThreadsKilled: () => m.env.killed,
    logger: m.logger, captureSeamError: (seam: string, err: unknown) => { m.seamErrors.push({ seam, err }); },
  };
  await new DirectorySync(common).registerPending();
  const bound: string[] = [];
  const binder = new ConnectionBinder({ ...common, now: clock.now, reconcile, onBound: (id) => bound.push(id) });
  return { relay, clock, m, a, binder, bound };
}

function legacyAmbiguous(m: Machine, agentId: string, id: string, connectionId: string, createdAt: string): void {
  m.raw.prepare(
    `INSERT INTO persistent_agent_thread_messages (id, thread_id, account_id, origin, band, order_key, client_op_id, record_kind,
       sender_kind, addressed_all, body, links_json, legacy_direction, legacy_author, legacy_kind, legacy_connection_id,
       legacy_send_state, legacy_remote_event_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, (SELECT COALESCE(MAX(order_key), 0) + 1 FROM persistent_agent_thread_messages WHERE thread_id = ?), ?,
       'message', 'user', 1, ?, '[]', 'out', 'user', 'text', ?, 'ambiguous', ?, ?, ?)`,
  ).run(id, agentId, m.identity.accountId, m.identity.origin, agentId, id, `body ${id}`, connectionId, id, createdAt, createdAt);
}

const msg = (m: Machine, id: string): Record<string, unknown> =>
  m.raw.prepare('SELECT * FROM persistent_agent_thread_messages WHERE id = ?').get(id) as Record<string, unknown>;

describe('ConnectionBinder', () => {
  it('binds a registered agent\'s own connection: done records it bound, and the posts held for it can go', async () => {
    const { relay, m, a, binder, bound } = await setup();
    await m.feed.runNow();
    await m.store.enqueueThreadPost(m.identity, a.agentId, { body: 'held until bound' });
    await m.outbox.runNow();
    expect(relay.records(a.agentId).map((r) => r.body)).not.toContain('held until bound');
    const r = await binder.run();
    expect(r).toEqual({ outcome: 'done', bound: [a.agentId], importing: [], waiting: [] });
    expect(bound).toEqual([a.agentId]);
    expect(m.store.getConnectionRow(a.connectionId)?.bind_state).toBe('bound');
    expect(relay.connectionInfo(a.relayConnectionId)).toMatchObject({ active: true, agentId: a.agentId });
    await m.outbox.runNow();
    expect(relay.records(a.agentId).map((r2) => r2.body)).toContain('held until bound');
    // Nothing left to bind.
    const from = relay.requests.length;
    expect(await binder.run()).toEqual({ outcome: 'done', bound: [], importing: [], waiting: [] });
    expect(routesSince(relay, m.device.deviceId, from)).toEqual([]);
  });

  it('settles ambiguous sends before the bind: found awaits import, a young one is re-posted under its old id, an old one fails', async () => {
    const calls: ReconcileItem[][] = [];
    const reconcile: LegacyReconcile = (_c, items) => {
      calls.push(items);
      return Promise.resolve(items.map((i): ReconcileResult => (i.messageId === 'amb-found'
        ? { messageId: i.messageId, outcome: 'found', receipt: { state: 'on_bridge', acceptedAt: '2026-12-02T11:00:00.000Z' } }
        : { messageId: i.messageId, outcome: 'unknown' })));
    };
    const { relay, clock, m, a, binder } = await setup(reconcile);
    const now = clock.now().getTime();
    legacyAmbiguous(m, a.agentId, 'amb-found', a.connectionId, new Date(now - 60_000).toISOString());
    legacyAmbiguous(m, a.agentId, 'amb-young', a.connectionId, new Date(now - 60_000).toISOString());
    legacyAmbiguous(m, a.agentId, 'amb-old', a.connectionId, new Date(now - LIVE_RETENTION_MS - 60_000).toISOString());
    await binder.run();
    expect(calls).toHaveLength(1);
    // The old one is not checked with the relay at all.
    expect(calls[0].map((i) => i.messageId)).toEqual(['amb-found', 'amb-young']);
    expect(msg(m, 'amb-found')).toMatchObject({ band: 0, legacy_send_state: 'on_bridge' });
    expect(msg(m, 'amb-young')).toMatchObject({ band: 2, post_state: 'pending', client_op_id: 'amb-young' });
    expect(msg(m, 'amb-old')).toMatchObject({ band: 2, post_state: 'failed' });
    expect(m.store.getConnectionRow(a.connectionId)?.bind_state).toBe('bound');
    // The re-post carries the old id as its clientOpId (the home-thread delivery uses it as the envelope id).
    await m.feed.runNow();
    await m.outbox.runNow();
    expect(relay.records(a.agentId).find((r) => r.body === 'body amb-young')?.clientOpId).toBe('amb-young');
  });

  it('with the Bridge reconcile (it re-posts every item it checks and answers found), an old send is never re-posted: it fails with Resend', async () => {
    let relayRef: FakeThreadsRelay | null = null;
    let relayConnectionId = '';
    // BridgeConnector.reconcile: each item is posted to the protocol-1 mailbox under its id, answering found.
    const reconcile: LegacyReconcile = (_c, items) => {
      for (const i of items) relayRef?.v1Outbound(relayConnectionId, { id: i.messageId, body: i.body });
      return Promise.resolve(items.map((i): ReconcileResult => ({
        messageId: i.messageId, outcome: 'found', receipt: { state: 'on_bridge', acceptedAt: '2026-12-02T11:00:00.000Z', remoteEventId: i.messageId },
      })));
    };
    const { relay, clock, m, a, binder } = await setup(reconcile);
    relayRef = relay;
    relayConnectionId = a.relayConnectionId;
    const now = clock.now().getTime();
    legacyAmbiguous(m, a.agentId, 'amb-young', a.connectionId, new Date(now - 60_000).toISOString());
    legacyAmbiguous(m, a.agentId, 'amb-old', a.connectionId, new Date(now - LIVE_RETENTION_MS - 60_000).toISOString());
    relay.completeAgentOperationsImmediately = false;
    await binder.run();
    expect(relay.v1Mailbox(a.relayConnectionId).outbound.map((e) => e.id)).toEqual(['amb-young']);
    expect(msg(m, 'amb-young')).toMatchObject({ band: 0, legacy_send_state: 'on_bridge' });
    expect(msg(m, 'amb-old')).toMatchObject({ band: 2, post_state: 'failed', client_op_id: 'amb-old' });
  });

  it('426 connection_bound from the reconcile: bound elsewhere, the sends are settled unresolved and the bind still runs', async () => {
    const reconcile: LegacyReconcile = () => Promise.reject(new ConnectorError('conflict', 'bound', { code: THREADS_ERROR_CODES.connection_bound }));
    const { clock, m, a, binder } = await setup(reconcile);
    legacyAmbiguous(m, a.agentId, 'amb', a.connectionId, new Date(clock.now().getTime() - 1_000).toISOString());
    const r = await binder.run();
    expect(r).toMatchObject({ outcome: 'done', bound: [a.agentId] });
    expect(msg(m, 'amb')).toMatchObject({ band: 2, post_state: 'pending' });
  });

  it('a transient reconcile failure leaves the agent (and its sends) for a later run, with backoff', async () => {
    const reconcile = vi.fn<LegacyReconcile>(() => Promise.reject(new ConnectorError('retryable', 'down', { code: 'unavailable' })));
    const { relay, clock, m, a, binder } = await setup(reconcile);
    legacyAmbiguous(m, a.agentId, 'amb', a.connectionId, new Date(clock.now().getTime() - 1_000).toISOString());
    const from = relay.requests.length;
    expect(await binder.run()).toEqual({ outcome: 'done', bound: [], importing: [], waiting: [a.agentId] });
    expect(routesSince(relay, m.device.deviceId, from)).toEqual([]);
    expect(msg(m, 'amb')).toMatchObject({ band: 0, legacy_send_state: 'ambiguous' });
    // Backed off: the next run asks nothing.
    await binder.run();
    expect(reconcile).toHaveBeenCalledTimes(1);
    clock.advance(10 * 60_000);
    reconcile.mockImplementation((_c, items) => Promise.resolve(items.map((i) => ({ messageId: i.messageId, outcome: 'not_found' as const }))));
    expect(await binder.run()).toMatchObject({ bound: [a.agentId] });
  });

  it('a generation conflict takes the reported generation and binds once more; running answers record importing', async () => {
    const { relay, m, a, binder } = await setup();
    relay.completeAgentOperationsImmediately = false;
    m.raw.prepare('UPDATE persistent_agents SET relay_generation = 0 WHERE id = ?').run(a.agentId);
    const r = await binder.run();
    expect(r).toMatchObject({ importing: [a.agentId] });
    expect(m.store.getConnectionRow(a.connectionId)?.bind_state).toBe('importing');
    expect(m.store.getAgentRow(a.agentId)?.relay_generation).toBe(1);
    expect(relay.requests.filter((q) => q.route === 'bindAgent').map((q) => q.outcome)).toEqual([THREADS_ERROR_CODES.generation_conflict, 'ok']);
    expect(bindOpId(a.agentId, a.relayConnectionId)).toBe(`bind:${a.agentId}:${a.relayConnectionId}`);
  });

  it('pauses without a request when nobody is signed in or threads are killed', async () => {
    const { m, binder } = await setup();
    m.env.killed = true;
    expect(await binder.run()).toEqual({ outcome: 'paused', reason: 'killed' });
  });
});
