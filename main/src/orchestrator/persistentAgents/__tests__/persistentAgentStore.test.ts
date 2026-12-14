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
import { HandleTakenError } from '../errors';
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

describe('connections the directory took or retired', () => {
  const outcome = (remoteId: string) => ({
    remoteId, remote: { mcpUrl: 'https://relay.test/mcp', httpBase: 'https://relay.test/h' }, transport: 'relay-mcp' as const,
    inboundCursor: null, relayEpoch: null, pairing: null, facts: [],
  });

  it('installConnection retires the current row and makes the new one current, in one transaction, with the generation', async () => {
    const { agentId, connectionId: o } = await seedAgent();
    const r = await store.installConnection(agentId, {
      connectionId: 'new-row', row: BRIDGE_CONN, outcome: outcome('r-new'), generation: 4, bindState: 'bound',
    });
    expect(r).toEqual({ connectionId: 'new-row' });
    expect(conn(o)).toMatchObject({ is_current: 0, state: 'revoked', remote_revoke_state: 'done' });
    expect(conn('new-row')).toMatchObject({
      is_current: 1, state: 'pending', connect_state: null, swap_state: null, remote_id: 'r-new', bind_state: 'bound',
    });
    expect(JSON.parse(String(conn('new-row').remote_json))).toMatchObject({ remoteId: 'r-new', mcpUrl: 'https://relay.test/mcp' });
    expect(store.getAgentRow(agentId)?.relay_generation).toBe(4);
  });

  it('installConnection promotes a row the feed already brought for that relay connection instead of adding one', async () => {
    const { agentId, connectionId: o } = await seedAgent();
    await store.installConnection(agentId, { connectionId: 'first', row: BRIDGE_CONN, outcome: outcome('r-x'), generation: 2, bindState: 'importing' });
    setConn('first', { is_current: 0, remote_json: JSON.stringify({ directoryMirror: true }) });
    setConn(o, { is_current: 1 });
    const r = await store.installConnection(agentId, { connectionId: 'second', row: BRIDGE_CONN, outcome: outcome('r-x'), generation: 3, bindState: null });
    expect(r).toEqual({ connectionId: 'first' });
    expect(conn('second')).toBeUndefined();
    expect(conn('first')).toMatchObject({ is_current: 1, bind_state: 'importing' });
    expect(JSON.parse(String(conn('first').remote_json)).directoryMirror).toBeUndefined();
    expect(conn(o)).toMatchObject({ is_current: 0, state: 'revoked' });
  });

  it('recordDisconnected revokes the current row once the remote side accepted; a row that changed meanwhile is left alone', async () => {
    const { agentId, connectionId } = await seedAgent();
    await store.recordDisconnected(agentId, 'someone-else', 5);
    expect(conn(connectionId).state).toBe('pending');
    expect(store.getAgentRow(agentId)?.relay_generation).toBe(5);
    const res = await store.recordDisconnected(agentId, connectionId, null);
    expect(res).toEqual({ connectionId, credentialId: null, lastReference: false });
    expect(conn(connectionId)).toMatchObject({ state: 'revoked', remote_revoke_state: 'done' });
    expect(JSON.parse(String(conn(connectionId).remote_json)).relayState).toBe('revoked');
    // The read-only pull stops reading a revoked connection.
    expect(store.listLegacyPullTargets().map((t) => t.id)).not.toContain(connectionId);
  });

  it('recordDisconnected offers to forget a credential only for its last live reference', async () => {
    const { id: credentialId } = await store.insertCredential({ vendor: 'anthropic', label: 'k', cipher: Buffer.from('c'), fingerprint: 'fp' });
    const a = await seedAgent(nativeConn(credentialId), 'A');
    const b = await seedAgent(nativeConn(credentialId), 'B');
    expect((await store.recordDisconnected(a.agentId, a.connectionId, null)).lastReference).toBe(false);
    expect(await store.recordDisconnected(b.agentId, b.connectionId, null)).toMatchObject({ credentialId, lastReference: true });
  });

  it('discardSwapTarget removes a leftover swap target, or retires it when thread messages name it', async () => {
    const { agentId, connectionId } = await seedAgent();
    const insertSwap = (id: string, remoteId: string): void => {
      raw.prepare(
        `INSERT INTO persistent_agent_connections (id, agent_id, kind, connector_id, connector_version, transport, state,
           capabilities_json, is_current, generation, remote_id, swap_state, swap_from_connection_id, created_at, updated_at)
         VALUES (?, ?, 'bridge', 'bridge', 1, 'relay-mcp', 'pending', '{}', 0, 1, ?, 'awaiting_verify', ?, ?, ?)`,
      ).run(id, agentId, remoteId, connectionId, clock.now().toISOString(), clock.now().toISOString());
    };
    insertSwap('leftover', 'r-left');
    expect(store.listResumableSwaps().map((r) => r.id)).toEqual(['leftover']);
    expect(await store.discardSwapTarget('leftover')).toBe(true);
    expect(conn('leftover')).toBeUndefined();
    insertSwap('used', 'r-used');
    raw.prepare(
      `INSERT INTO persistent_agent_thread_messages (id, thread_id, band, order_key, record_kind, sender_kind, body,
         legacy_direction, legacy_connection_id, created_at, updated_at)
       VALUES ('m1', ?, 0, 1, 'message', 'agent', 'hi', 'in', 'used', ?, ?)`,
    ).run(agentId, clock.now().toISOString(), clock.now().toISOString());
    expect(await store.discardSwapTarget('used')).toBe(true);
    expect(conn('used')).toMatchObject({ is_current: 0, swap_state: null, state: 'revoked', remote_revoke_state: 'done' });
    expect(await store.discardSwapTarget(connectionId)).toBe(false);
    expect(conn(connectionId).is_current).toBe(1);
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
