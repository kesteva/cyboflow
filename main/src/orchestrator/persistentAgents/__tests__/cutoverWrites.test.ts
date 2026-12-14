/**
 * The per-connection cut-over as the store records it: a pre-cut-over row an older build left, matched by the
 * bind's import; the bind state, the bind candidates, and posts held back while a connection is not bound.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { PersistentAgentStore } from '../persistentAgentStore';
import type { ThreadsIdentity } from '../rows';
import { BRIDGE_DESCRIPTOR } from '../../../../../shared/types/__tests__/persistentAgentsFixtures';
import { makeClock } from '../../../services/persistentAgents/__tests__/fakeConnector';
import { makeThreadsTestDb } from '../../../services/persistentAgents/__tests__/threadsFixtures';
import { recId, recordView, snapshot, summary } from './threadWireFixtures';

const ID: ThreadsIdentity = { origin: 'https://cloud.test', accountId: 'acct_1' };
let raw: Database.Database;
let store: PersistentAgentStore;
let clock: ReturnType<typeof makeClock>;
let n = 0;

beforeEach(() => {
  const t = makeThreadsTestDb();
  raw = t.raw;
  clock = makeClock(new Date('2026-12-02T12:00:00.000Z'));
  store = new PersistentAgentStore(t.db, { now: clock.now, newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}` });
});
afterEach(() => raw.close());

async function seed(opts: { registered?: boolean; bind?: string | null } = {}): Promise<{ agentId: string; connectionId: string }> {
  const created = await store.createAgent({
    agent: { displayName: `Dot ${++n}`, vendor: 'openai-dots' },
    connection: { kind: 'bridge', connectorId: 'bridge', connectorVersion: 1, transport: 'relay-mcp', credentialId: null, descriptor: BRIDGE_DESCRIPTOR },
    identity: ID,
  });
  await store.completeConnectionCreate(created.connectionId, {
    remoteId: `relay-${created.connectionId}`, transport: 'relay-mcp', inboundCursor: null, relayEpoch: null, pairing: null, facts: [],
    remote: { v: 1, origin: ID.origin, accountId: ID.accountId, relayConnectionId: `relay-${created.connectionId}`, transport: 'relay-mcp' },
  });
  raw.prepare(`UPDATE persistent_agents SET account_id = ?, origin = ? WHERE id = ?`).run(ID.accountId, ID.origin, created.agentId);
  if (opts.registered) raw.prepare(`UPDATE persistent_agents SET relay_generation = 1, directory_state = 'registered' WHERE id = ?`).run(created.agentId);
  if (opts.bind !== undefined) raw.prepare('UPDATE persistent_agent_connections SET bind_state = ? WHERE id = ?').run(opts.bind, created.connectionId);
  return { agentId: created.agentId, connectionId: created.connectionId };
}

function legacyOut(agentId: string, id: string, connectionId: string, o: { state?: string; createdAt?: string; account?: boolean } = {}): void {
  const at = o.createdAt ?? clock.now().toISOString();
  raw.prepare(
    `INSERT INTO persistent_agent_thread_messages (id, thread_id, account_id, origin, band, order_key, client_op_id, record_kind,
       sender_kind, addressed_all, body, links_json, legacy_direction, legacy_author, legacy_kind, legacy_connection_id,
       legacy_send_state, legacy_remote_event_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, (SELECT COALESCE(MAX(order_key), 0) + 1 FROM persistent_agent_thread_messages WHERE thread_id = ?), ?,
       'message', 'user', 1, ?, '[]', 'out', 'user', 'text', ?, ?, ?, ?, ?)`,
  ).run(
    id, agentId, o.account === false ? null : ID.accountId, o.account === false ? null : ID.origin, agentId, id, `body ${id}`,
    connectionId, o.state ?? 'ambiguous', id, at, at,
  );
}

const row = (id: string): Record<string, unknown> =>
  raw.prepare('SELECT * FROM persistent_agent_thread_messages WHERE id = ?').get(id) as Record<string, unknown>;

describe('a pre-cut-over verification probe row (sent over protocol 1 by an older build)', () => {
  const PROBE = 'probe:00000000-0000-4000-8000-0000000000aa';

  it('the incident: the reply mirrored right after the probe, then an import that lists the reply BEFORE the probe, shows probe then reply, once each', async () => {
    const { agentId, connectionId } = await seed({ registered: true });
    await store.applyThreadsSnapshot(ID, snapshot(1, 1, { threads: [summary(agentId)] }), { cursor: null });
    legacyOut(agentId, PROBE, connectionId, { state: 'on_bridge' });
    raw.prepare(`UPDATE persistent_agent_thread_messages SET is_probe = 1, body = ? WHERE id = ?`)
      .run('This is cyboflow checking the connection.', PROBE);
    // The reply an older build mirrored from the mailbox right after the probe.
    raw.prepare(
      `INSERT INTO persistent_agent_thread_messages (id, thread_id, account_id, origin, band, order_key, record_kind, sender_kind,
         sender_agent_id, addressed_all, body, links_json, at, legacy_direction, legacy_author, legacy_kind, legacy_connection_id,
         legacy_remote_event_id, created_at, updated_at)
       VALUES ('reply-row', ?, ?, ?, 0, (SELECT COALESCE(MAX(order_key), 0) + 1 FROM persistent_agent_thread_messages WHERE thread_id = ?),
         'message', 'agent', ?, 0, 'lantern', '[]', '2026-12-02T11:59:48.000Z', 'in', 'agent', 'text', ?, 'reply-1', 'x', 'x')`,
    ).run(agentId, ID.accountId, ID.origin, agentId, agentId, connectionId);
    // The bind's import: the reply at the earlier relay position, the probe after it.
    const r = await store.applyThreadSyncPage(ID, agentId, {
      threadId: agentId, epoch: 1, gaps: [], deliveries: [], recordsThroughSeq: 2, deliveriesThrough: 0, head: { epoch: 1, seq: 2 },
      deliveriesHead: 0, more: false,
      records: [
        recordView(agentId, 1, { sender: { kind: 'agent', agentId }, body: 'lantern', importedFrom: 'reply-1' }),
        recordView(agentId, 2, {
          sender: { kind: 'user', agentId: null }, addressed: { all: true, agentIds: [] }, clientOpId: PROBE, importedFrom: PROBE,
          body: 'This is cyboflow checking the connection.',
        }),
      ],
    }, { epoch: 1, afterSeq: 0, deliveriesSince: 0 });
    expect(r).toMatchObject({ applied: true });
    const page = store.getThreadMessagePage(agentId, null, 50).rows.map((m) => [m.row.id, m.row.body, m.row.record_id]);
    expect(page).toEqual([
      [PROBE, 'This is cyboflow checking the connection.', recId(2)],
      ['reply-row', 'lantern', recId(1)],
    ]);
    expect(row(PROBE)).toMatchObject({ band: 0, is_probe: 1, seq: 2 });
  });
});

describe('bind state and candidates', () => {
  it('the bind state this machine records is never lowered', async () => {
    const { connectionId } = await seed();
    expect(await store.recordConnectionBindState(connectionId, 'importing')).toBe(true);
    expect(await store.recordConnectionBindState(connectionId, 'unbound')).toBe(false);
    expect(await store.recordConnectionBindState(connectionId, 'bound')).toBe(true);
    expect(store.getConnectionRow(connectionId)?.bind_state).toBe('bound');
  });

  it('candidates: registered agents of this account whose live connection is not bound, whichever computer created it', async () => {
    const a = await seed({ registered: true });
    await seed({ registered: false });
    const bound = await seed({ registered: true, bind: 'bound' });
    const mirror = await seed({ registered: true, bind: 'importing' });
    raw.prepare(`UPDATE persistent_agent_connections SET remote_json = json_set(remote_json, '$.directoryMirror', json('true')) WHERE id = ?`)
      .run(mirror.connectionId);
    expect(store.listBindCandidates(ID).map((c) => c.agentId)).toEqual([a.agentId, mirror.agentId]);
    expect(store.listBindCandidates({ ...ID, accountId: 'acct_2' })).toEqual([]);
    expect(bound.agentId).toBeTruthy();
  });

  it('a post to a home thread waits until its connection is bound', async () => {
    const { agentId, connectionId } = await seed({ registered: true });
    raw.prepare(`INSERT INTO persistent_agent_feed_state (origin, account_id, epoch, history_generation, threads_enabled, created_at, updated_at)
      VALUES (?, ?, 1, 1, 1, 'x', 'x')`).run(ID.origin, ID.accountId);
    await store.enqueueThreadPost(ID, agentId, { body: 'hi' });
    expect(await store.claimThreadPost(ID, { epoch: 1, now: clock.now(), leaseMs: 1_000 })).toBeNull();
    // A held post does not count as pending: it does not keep the feed on its active cadence or the outbox busy.
    expect(store.hasPendingThreadPosts(ID)).toBe(false);
    await store.recordConnectionBindState(connectionId, 'importing');
    expect(store.hasPendingThreadPosts(ID)).toBe(false);
    await store.recordConnectionBindState(connectionId, 'bound');
    expect(store.hasPendingThreadPosts(ID)).toBe(true);
    expect((await store.claimThreadPost(ID, { epoch: 1, now: clock.now(), leaseMs: 1_000 }))?.row.body).toBe('hi');
  });
});
