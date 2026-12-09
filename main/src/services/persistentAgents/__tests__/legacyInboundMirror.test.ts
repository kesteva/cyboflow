/**
 * LegacyInboundMirror: the read-only protocol-1 pull of connections not bound yet. It mirrors into the home
 * thread, never acknowledges, follows the cursor, stops at 426 connection_bound (recorded, never "update
 * required"), skips bound connections, and drains read-only before a revoke.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectorError } from '../connectorErrors';
import { THREADS_ERROR_CODES } from '../threadsContract';
import { LegacyInboundMirror, isConnectionBound } from '../legacyInboundMirror';
import { createFakeConnector, emptyBatch, makeHarness, type FakeConnector, type Harness } from './fakeConnector';

let h: Harness;
const mirrors: LegacyInboundMirror[] = [];
afterEach(() => {
  for (const m of mirrors.splice(0)) m.stop();
  h?.raw.close();
});

function setup(): { fake: FakeConnector; mirror: LegacyInboundMirror; verified: string[]; bound: string[]; paired: string[] } {
  const fake = createFakeConnector();
  h = makeHarness({ connectors: [fake], cutover: true });
  const verified: string[] = [];
  const bound: string[] = [];
  const paired: string[] = [];
  const mirror = new LegacyInboundMirror({
    store: h.store, registry: h.registry, buildHandle: h.buildHandle, budget: h.budget, isRunning: () => true,
    now: h.clock.now, logger: h.logger, captureSeamError: () => undefined,
    setInterval: () => { const t = setInterval(() => undefined, 1 << 30); clearInterval(t); return t; },
    clearInterval: () => undefined,
    connections: {
      onConnectionVerified: (id) => verified.push(id),
      onAuthFailure: async () => undefined,
      onConnectionGone: async () => undefined,
    },
    onBound: (id) => bound.push(id),
    onPairingConfirmed: (id) => paired.push(id),
  });
  mirrors.push(mirror);
  mirror.start();
  return { fake, mirror, verified, bound, paired };
}

async function connect(): Promise<{ agentId: string; connectionId: string }> {
  return h.connections.connect({ agent: { displayName: 'Dot', vendor: 'openai-dots' }, connection: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' } });
}

const reply = (id: string, body: string) => ({ remoteEventId: id, author: 'agent' as const, kind: 'text' as const, body, links: [], remoteCreatedAt: null });
const pulls = (f: FakeConnector) => f.calls.filter((c) => c.method === 'pull');

describe('LegacyInboundMirror', () => {
  it('mirrors each page into the home thread, follows the cursor, reads on while there is more, and never acknowledges', async () => {
    const { fake, mirror, verified } = setup();
    const { agentId, connectionId } = await connect();
    fake.script.pushPull(emptyBatch({ messages: [reply('env-1', 'one')], nextCursor: 'c1', hasMore: true }));
    fake.script.pushPull(emptyBatch({ messages: [reply('env-2', 'two')], nextCursor: 'c2', observed: ['round-trip'] }));
    mirror.kick(connectionId);
    await vi.waitFor(() => expect(pulls(fake)).toHaveLength(2));
    await vi.waitFor(() => expect(h.store.getConnectionRow(connectionId)?.inbound_cursor).toBe('c2'));
    expect(pulls(fake).map((c) => c.args[0])).toEqual([null, 'c1']);
    expect(fake.calls.some((c) => c.method === 'acknowledge')).toBe(false);
    const rows = h.store.getThreadMessagePage(agentId, null, 10).rows.map((r) => [r.row.band, r.row.legacy_remote_event_id, r.row.body]);
    expect(rows).toEqual([[0, 'env-1', 'one'], [0, 'env-2', 'two']]);
    expect(verified).toEqual([connectionId]);
  });

  it('426 connection_bound: recorded importing, reported once, and the connection is no longer read', async () => {
    const { fake, mirror, bound } = setup();
    const { connectionId } = await connect();
    const err = new ConnectorError('conflict', 'bound', { code: THREADS_ERROR_CODES.connection_bound });
    expect(isConnectionBound(err)).toBe(true);
    fake.script.pushPull(err);
    mirror.kick(connectionId);
    await vi.waitFor(() => expect(bound).toEqual([connectionId]));
    expect(h.store.getConnectionRow(connectionId)?.bind_state).toBe('importing');
    mirror.kick(connectionId);
    await new Promise((r) => setTimeout(r, 5));
    expect(pulls(fake)).toHaveLength(1);
    expect(h.store.listLegacyPullTargets()).toEqual([]);
  });

  it('a bound connection, or a directory mirror, is never read', async () => {
    const { fake, mirror } = setup();
    const { connectionId } = await connect();
    await h.store.recordConnectionBindState(connectionId, 'bound');
    mirror.kickAll();
    mirror.kick(connectionId);
    await new Promise((r) => setTimeout(r, 5));
    expect(pulls(fake)).toHaveLength(0);
  });

  it('reports the pairing once: the read that first carries the confirmation or the paired client, not the reads after it', async () => {
    const { fake, mirror, paired } = setup();
    const { connectionId } = await connect();
    // The connector puts the confirmation in the patch only while it is not stored yet: later reads carry none.
    fake.script.pushPull(emptyBatch({ messages: [reply('sys:pair:1', 'paired')], nextCursor: 'c1', remotePatch: { pairCalledAt: '2026-12-02T11:00:00.000Z' } }));
    fake.script.pushPull(emptyBatch({ messages: [reply('env-2', 'two')], nextCursor: 'c2' }));
    fake.script.pushPull(emptyBatch({ nextCursor: 'c2', remotePatch: { firstInboundAt: '2026-12-02T11:01:00.000Z' } }));
    for (let i = 1; i <= 3; i += 1) {
      mirror.kick(connectionId);
      await vi.waitFor(() => expect(pulls(fake)).toHaveLength(i));
      await vi.waitFor(() => expect(mirror._entries().get(connectionId)?.inFlight).toBeNull());
    }
    expect(paired).toEqual([connectionId]);
    expect(h.store.getConnectionRow(connectionId)?.remote_json).toContain('"pairCalledAt":"2026-12-02T11:00:00.000Z"');
  });

  it('a newly paired client counts as the pairing too (also on the drain before a revoke); a null one does not', async () => {
    const { fake, mirror, paired } = setup();
    const { connectionId } = await connect();
    fake.script.pushPull(emptyBatch({ nextCursor: 'c1', remotePatch: { pairedClient: null } }));
    fake.script.pushPull(emptyBatch({ nextCursor: 'c2', remotePatch: { pairedClient: { name: 'Claude', redirectHost: 'claude.ai', pairedAt: 1 } } }));
    expect(await mirror.drainNow(connectionId)).toEqual({ pages: 1, complete: true });
    expect(paired).toEqual([]);
    expect(await mirror.drainNow(connectionId)).toEqual({ pages: 1, complete: true });
    expect(paired).toEqual([connectionId]);
  });

  it('drainNow reads what the mailbox still holds, read-only', async () => {
    const { fake, mirror } = setup();
    const { agentId, connectionId } = await connect();
    fake.script.pushPull(emptyBatch({ messages: [reply('env-1', 'one')], nextCursor: 'c1', hasMore: true }));
    fake.script.pushPull(emptyBatch({ messages: [reply('env-2', 'two')], nextCursor: 'c2' }));
    expect(await mirror.drainNow(connectionId)).toEqual({ pages: 2, complete: true });
    expect(fake.calls.some((c) => c.method === 'acknowledge')).toBe(false);
    expect(h.store.getThreadMessagePage(agentId, null, 10).rows).toHaveLength(2);
  });
});
