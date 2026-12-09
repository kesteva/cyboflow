/**
 * PersistentAgentStore — the sole writer of the persistent-agents tables. Real better-sqlite3 (in-memory)
 * with the persistent-agents migrations applied (the agent-thread cut-over included); no mocks of SQL.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import {
  persistentAgentEvents,
  PERSISTENT_AGENTS_CHANNEL,
} from '../../persistentAgentsBridge';
import { PersistentAgentStore } from '../persistentAgentStore';
import { HandleTakenError, SwapInProgressError } from '../errors';
import type { NewConnectionRow } from '../rows';
import { BRIDGE_DESCRIPTOR, CMA_DESCRIPTOR } from '../../../../../shared/types/__tests__/persistentAgentsFixtures';
import type { PersistentAgentsChangedEvent } from '../../../../../shared/types/persistentAgents';
import type { InboundBatch } from '../../../services/persistentAgents/connectorContract';
import {
  ISO_RE,
  allTimestampValues,
  emptyBatch,
  makeClock,
  makeTestDb,
} from '../../../services/persistentAgents/__tests__/fakeConnector';

const BRIDGE_CONN: NewConnectionRow = {
  kind: 'bridge', connectorId: 'bridge', connectorVersion: 1, transport: 'relay-mcp', credentialId: null, descriptor: BRIDGE_DESCRIPTOR,
};
const nativeConn = (credentialId: string | null = null): NewConnectionRow => ({
  kind: 'native', connectorId: 'claude-managed-agents', connectorVersion: 1, transport: 'stream', credentialId, descriptor: CMA_DESCRIPTOR,
});

let raw: Database.Database;
let store: PersistentAgentStore;
let clock: ReturnType<typeof makeClock>;
let ids = 0;
let remote = 0;

beforeEach(() => {
  const t = makeTestDb();
  raw = t.raw;
  clock = makeClock();
  ids = 0;
  store = new PersistentAgentStore(t.db, { now: clock.now, newId: () => `id-${String(++ids).padStart(4, '0')}` });
});

afterEach(() => {
  // Every row written in every case uses the one ISO timestamp shape: asserted across the whole suite.
  for (const v of allTimestampValues(raw)) expect(v.value, `${v.table}.${v.column}`).toMatch(ISO_RE);
  raw.close();
});

async function seedAgent(
  conn: NewConnectionRow = BRIDGE_CONN,
  name = 'Dot Bot',
  opts: { relayEpoch?: number | null } = {},
): Promise<{ agentId: string; connectionId: string }> {
  const { agentId, connectionId } = await store.createAgent({ agent: { displayName: name, vendor: 'openai-dots' }, connection: conn });
  remote += 1;
  await store.completeConnectionCreate(connectionId, {
    remoteId: `r-${remote}`, remote: { mcpUrl: 'https://relay.test/mcp', httpBase: 'https://relay.test/h' },
    transport: conn.transport, inboundCursor: null,
    relayEpoch: opts.relayEpoch === undefined ? (conn.kind === 'bridge' ? 1 : null) : opts.relayEpoch,
    pairing: null, facts: [],
  });
  return { agentId, connectionId };
}

/** A swap target n for the agent, completed (awaiting_verify). */
async function seedSwap(agentId: string, conn: NewConnectionRow = BRIDGE_CONN): Promise<string> {
  const { connectionId } = await store.createPendingConnection(agentId, conn);
  remote += 1;
  await store.completeConnectionCreate(connectionId, {
    remoteId: `r-${remote}`, remote: {}, transport: conn.transport, inboundCursor: null, relayEpoch: 1, pairing: null, facts: [],
  });
  return connectionId;
}

async function toActivating(n: string): Promise<void> {
  expect(await store.markSwapState(n, 'awaiting_verify', 'fencing')).toBe(true);
  expect(await store.markSwapState(n, 'fencing', 'reconciling')).toBe(true);
  expect(await store.markSwapState(n, 'reconciling', 'revoking_remote')).toBe(true);
  expect(await store.markSwapState(n, 'revoking_remote', 'activating')).toBe(true);
}

function threadMsg(id: string): Record<string, unknown> {
  return raw.prepare('SELECT * FROM persistent_agent_thread_messages WHERE id = ?').get(id) as Record<string, unknown>;
}
function conn(id: string): Record<string, unknown> {
  return raw.prepare('SELECT * FROM persistent_agent_connections WHERE id = ?').get(id) as Record<string, unknown>;
}
function count(sql: string, ...p: unknown[]): number {
  return (raw.prepare(sql).get(...p) as { n: number }).n;
}
function setConn(id: string, cols: Record<string, unknown>): void {
  const keys = Object.keys(cols);
  raw.prepare(`UPDATE persistent_agent_connections SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
    .run(...keys.map((k) => cols[k]), id);
}
const agentMsg = (rid: string, over: Partial<InboundBatch['messages'][number]> = {}): InboundBatch['messages'][number] => ({
  remoteEventId: rid, author: 'agent', kind: 'text', body: `hello ${rid}`, links: [], remoteCreatedAt: null, ...over,
});

describe('createAgent', () => {
  it('the home thread of an agent created here counts as opened, so its records sync without it being viewed', async () => {
    const { agentId } = await seedAgent();
    expect(raw.prepare('SELECT is_home, opened_at FROM persistent_agent_threads WHERE id = ?').get(agentId))
      .toEqual({ is_home: 1, opened_at: clock.now().toISOString() });
  });

  it('createAgent derives a unique handle', async () => {
    const a = await store.createAgent({ agent: { displayName: 'Dot Bot', vendor: 'openai-dots' }, connection: BRIDGE_CONN });
    const b = await store.createAgent({ agent: { displayName: 'Dot Bot', vendor: 'openai-dots' }, connection: BRIDGE_CONN });
    expect(a.handle).toBe('dot-bot');
    expect(b.handle).toBe('dot-bot-2');
    await expect(store.createAgent({ agent: { displayName: 'X', vendor: 'other', handle: 'dot-bot' }, connection: BRIDGE_CONN }))
      .rejects.toBeInstanceOf(HandleTakenError);
  });
});

describe('renameAgent', () => {
  const nameOf = (id: string) => store.getAgentRow(id)!;

  it('renames the name only, the handle only, or both', async () => {
    const { agentId } = await seedAgent();
    await store.renameAgent(null, agentId, { displayName: '  Dot Prime  ' });
    expect(nameOf(agentId)).toMatchObject({ display_name: 'Dot Prime', handle: 'dot-bot' });
    await store.renameAgent(null, agentId, { handle: 'dots' });
    expect(nameOf(agentId)).toMatchObject({ display_name: 'Dot Prime', handle: 'dots' });
    await store.renameAgent(null, agentId, { displayName: 'Dash', handle: 'dash' });
    expect(nameOf(agentId)).toMatchObject({ display_name: 'Dash', handle: 'dash' });
  });

  it('refuses an empty, too long or control-character name, naming the field, and changes nothing', async () => {
    const { agentId } = await seedAgent();
    for (const displayName of ['   ', 'x'.repeat(81), 'Dot\u0000Bot']) {
      await expect(store.renameAgent(null, agentId, { displayName, handle: 'dots' }))
        .rejects.toMatchObject({ name: 'InvalidAgentInputError', field: 'displayName' });
    }
    await expect(store.renameAgent(null, agentId, {})).rejects.toMatchObject({ name: 'InvalidAgentInputError' });
    expect(nameOf(agentId)).toMatchObject({ display_name: 'Dot Bot', handle: 'dot-bot' });
  });

  it('a handle another agent uses is refused and leaves the name unchanged too', async () => {
    const { agentId } = await seedAgent();
    await seedAgent(BRIDGE_CONN, 'Scout');
    await expect(store.renameAgent(null, agentId, { displayName: 'Dot Prime', handle: 'scout' })).rejects.toBeInstanceOf(HandleTakenError);
    expect(nameOf(agentId)).toMatchObject({ display_name: 'Dot Bot', handle: 'dot-bot' });
  });
});

describe('repair', () => {
  it('applyRepair resets the cursor', async () => {
    const { connectionId } = await seedAgent();
    setConn(connectionId, { inbound_cursor: 'bridge:v1:1:42', state: 'verified', verified_at: clock.now().toISOString() });
    await store.applyRepair(connectionId, {
      pairing: { kind: 'bridge', connectionId, transport: 'relay-mcp', mcpUrl: 'm', httpBase: 'h', pairingCode: 'A-B-1', pairingExpiresAt: null, oneTimeToken: null, instructionBrief: null },
      relayEpoch: 3, inboundCursor: 'bridge:v1:3:0',
    });
    const c = conn(connectionId);
    expect(c.inbound_cursor).toBe('bridge:v1:3:0');
    expect(c.relay_epoch).toBe(3);
    expect(c.state).toBe('pending');
    expect(c.verified_at).not.toBeNull();
  });
});

describe('swap', () => {
  it('activateSwap promotes n and retires o in one transaction, moves no message, and writes the note once into the home thread', async () => {
    for (const oConn of [BRIDGE_CONN, nativeConn()]) {
      const { agentId, connectionId: o } = await seedAgent(oConn);
      const n = await seedSwap(agentId);
      await toActivating(n);
      expect(await store.activateSwap(n)).toBe(true);
      expect(conn(o)).toMatchObject({ is_current: 0, state: 'revoked' });
      expect(conn(n)).toMatchObject({ is_current: 1, swap_state: null });
      const notes = () => raw.prepare(
        `SELECT body, legacy_direction FROM persistent_agent_thread_messages WHERE thread_id = ? AND legacy_remote_event_id = ?`,
      ).all(agentId, `swap:${n}`) as Array<{ body: string; legacy_direction: string }>;
      expect(notes()).toHaveLength(1);
      expect(notes()[0]).toMatchObject({ legacy_direction: 'local' });
      expect(notes()[0].body).toMatch(/^Switched to /);
      // re-run on a finished swap is a no-op
      expect(await store.activateSwap(n)).toBe(false);
      expect(notes()).toHaveLength(1);
    }
  });

  it('activateSwap on a non-activating swap returns false and writes nothing', async () => {
    const { agentId, connectionId: o } = await seedAgent();
    const n = await seedSwap(agentId);
    const before = JSON.stringify(raw.prepare('SELECT * FROM persistent_agent_connections ORDER BY id').all())
      + JSON.stringify(raw.prepare('SELECT * FROM persistent_agent_thread_messages ORDER BY id').all());
    expect(await store.activateSwap(n)).toBe(false);
    const after = JSON.stringify(raw.prepare('SELECT * FROM persistent_agent_connections ORDER BY id').all())
      + JSON.stringify(raw.prepare('SELECT * FROM persistent_agent_thread_messages ORDER BY id').all());
    expect(after).toBe(before);
    expect(conn(o).is_current).toBe(1);
  });

  it('disconnect between the activating CAS and activateSwap leaves n non-current', async () => {
    const { agentId } = await seedAgent();
    const n = await seedSwap(agentId);
    await toActivating(n);
    await store.disconnectAgent(agentId);
    expect(await store.activateSwap(n)).toBe(false);
    expect(conn(n).is_current).toBe(0);
    expect(conn(n).state).toBe('revoked');
    expect(conn(n).swap_state).toBeNull();
  });

  it('swap target revoked by setConnectionState fails the swap and frees the agent for a new switch', async () => {
    const { agentId } = await seedAgent();
    const n = await seedSwap(agentId);
    await store.setConnectionState(n, { state: 'revoked', errorKind: 'not_found', lastError: 'gone' });
    expect(conn(n).swap_state).toBeNull();
    expect(conn(n).swap_error).toBe('New connection failed before verifying');
    await expect(store.createPendingConnection(agentId, BRIDGE_CONN)).resolves.toHaveProperty('connectionId');
  });

  it('createPendingConnection refuses a second swap', async () => {
    const { agentId } = await seedAgent();
    await seedSwap(agentId);
    await expect(store.createPendingConnection(agentId, BRIDGE_CONN)).rejects.toBeInstanceOf(SwapInProgressError);
  });

  it('failSwap and markSwapState are compare-and-sets', async () => {
    const { agentId } = await seedAgent();
    const n = await seedSwap(agentId);
    expect(await store.markSwapState(n, 'fencing', 'reconciling')).toBe(false);
    expect(await store.markSwapState(n, 'awaiting_verify', 'fencing')).toBe(true);
    expect(await store.failSwap(n, 'x', { revokeNew: true, fromStates: ['connecting', 'awaiting_verify'] })).toBe(false);
    expect(conn(n).swap_state).toBe('fencing');
  });

  it('a revoked connection is not read by the read-only pull', async () => {
    const { agentId, connectionId } = await seedAgent();
    expect(store.listLegacyPullTargets().map((t) => t.id)).toContain(connectionId);
    await store.disconnectAgent(agentId);
    expect(store.listLegacyPullTargets().map((t) => t.id)).not.toContain(connectionId);
  });

});

describe('credentials', () => {
  it('forgetCredential refuses while referenced', async () => {
    const { id } = await store.insertCredential({ vendor: 'anthropic', label: 'k', cipher: Buffer.from('c'), fingerprint: 'f' });
    const { agentId, connectionId } = await seedAgent(nativeConn(id), 'N');
    const r = await store.forgetCredential(id, false);
    expect(r).toEqual({ forgotten: false, referencedBy: [{ agentId, displayName: 'N', connectionId }] });
    expect(store.getCredentialRow(id)).not.toBeNull();
    expect(await store.forgetCredential(id, true)).toEqual({ forgotten: true });
    expect(store.getCredentialRow(id)).toBeNull();
    expect(conn(connectionId).state).toBe('auth_failed');
    expect(conn(connectionId).credential_id).toBeNull();
  });

  it('rotateCredential bumps version and reopens auth_failed connections', async () => {
    const { id } = await store.insertCredential({ vendor: 'anthropic', label: 'k', cipher: Buffer.from('c'), fingerprint: 'f' });
    const { agentId, connectionId } = await seedAgent(nativeConn(id), 'N');
    setConn(connectionId, { state: 'auth_failed', inbound_cursor: 'cur-9' });
    const r = await store.rotateCredential(id, Buffer.from('c2'), 'f2');
    expect(r.version).toBe(2);
    expect(r.reopenedConnectionIds).toEqual([connectionId]);
    expect(conn(connectionId).auth_retry_at).toBe(clock.now().toISOString());
    expect(conn(connectionId).inbound_cursor).toBe('cur-9');
    expect(agentId).toBeTruthy();
  });
});

describe('reads & misc', () => {
  it('markThreadReadLocally marks pre-cut-over rows up to a message; the agent\'s unread follows', async () => {
    const { agentId, connectionId } = await seedAgent();
    const r = await store.applyLegacyPull(connectionId, emptyBatch({
      messages: [agentMsg('a'), agentMsg('b'), agentMsg('rel', { author: 'relay', kind: 'system' }), agentMsg('c')],
    }));
    expect(store.homeThreadUnread(agentId)).toBe(3);
    expect((await store.markThreadReadLocally(agentId, r.insertedMessageIds[1])).unread).toBe(1);
    expect(threadMsg(r.insertedMessageIds[0]).read_at).not.toBeNull();
    expect(threadMsg(r.insertedMessageIds[3]).read_at).toBeNull();
    expect((await store.markThreadReadLocally(agentId, null)).unread).toBe(0);
  });

  it('emit after commit', async () => {
    const seen: Array<number> = [];
    const l = (ev: PersistentAgentsChangedEvent): void => {
      if (ev.kind === 'agents' && ev.agentId) {
        seen.push(count('SELECT COUNT(*) AS n FROM persistent_agents WHERE id = ?', ev.agentId));
      }
    };
    persistentAgentEvents.on(PERSISTENT_AGENTS_CHANNEL, l);
    try {
      await store.createAgent({ agent: { displayName: 'E', vendor: 'other' }, connection: BRIDGE_CONN });
      expect(seen).toEqual([1]);
      const before = seen.length;
      await expect(store.createAgent({ agent: { displayName: 'E2', vendor: 'other', handle: 'e' }, connection: BRIDGE_CONN })).rejects.toBeInstanceOf(HandleTakenError);
      expect(seen.length).toBe(before);
    } finally {
      persistentAgentEvents.off(PERSISTENT_AGENTS_CHANNEL, l);
    }
  });

  it('pruneEvents deletes only rows older than the cutoff', async () => {
    const { agentId, connectionId } = await seedAgent(nativeConn());
    const event = (id: string): void => {
      raw.prepare(
        `INSERT INTO persistent_agent_events (id, agent_id, connection_id, remote_event_id, type, occurred_at, created_at)
         VALUES (?, ?, ?, ?, 'status', ?, ?)`,
      ).run(`ev-${id}`, agentId, connectionId, id, clock.now().toISOString(), clock.now().toISOString());
    };
    event('old');
    clock.advance(31 * 86_400_000);
    event('new');
    const cutoff = new Date(clock.now().getTime() - 30 * 86_400_000).toISOString();
    expect(await store.pruneEvents(cutoff)).toBe(1);
    expect((raw.prepare('SELECT remote_event_id FROM persistent_agent_events').all() as Array<{ remote_event_id: string }>).map((r) => r.remote_event_id)).toEqual(['new']);
  });

  it('every timestamp is ISO', async () => {
    const { agentId, connectionId } = await seedAgent();
    await store.applyLegacyPull(connectionId, emptyBatch({
      messages: [agentMsg('a', { remoteCreatedAt: '2026-10-07 11:00:00' })], remoteStatus: 'working',
    }));
    await store.enqueueThreadPost({ origin: 'https://cloud.test', accountId: 'acct-1' }, agentId, { body: 'x' }).catch(() => undefined);
    await store.markStale(clock.now());
    const values = allTimestampValues(raw);
    expect(values.length).toBeGreaterThan(10);
    for (const v of values) expect(v.value, `${v.table}.${v.column}`).toMatch(ISO_RE);
  });
});
