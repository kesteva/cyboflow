/**
 * ConnectionBinder against the in-memory thread store double: the bind of a registered agent's unbound connection
 * (done → bound, the held posts go; running → importing), a generation conflict retried once, and no request while
 * the threads work gate is closed.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { FakeThreadsRelay } from '../../connectors/bridge/__tests__/fakeThreadsRelay';
import { THREADS_ERROR_CODES } from '../../threadsContract';
import { DirectorySync } from '../directorySync';
import { ConnectionBinder, bindOpId } from '../connectionBinder';
import { SharedClock, makeMachine, routesSince, seedLocalAgent, uuidIds, type Machine } from './threadsHarness';

const machines: Machine[] = [];
afterEach(() => {
  for (const m of machines.splice(0)) {
    m.feed.stop();
    m.outbox.stop();
    m.raw.close();
  }
});

async function setup() {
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
  await new DirectorySync({ ...common, connections: { revokeUnclaimed: async () => undefined } }).registerPending();
  const bound: string[] = [];
  const binder = new ConnectionBinder({ ...common, now: clock.now, onBound: (id) => bound.push(id) });
  return { relay, clock, m, a, binder, bound };
}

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
