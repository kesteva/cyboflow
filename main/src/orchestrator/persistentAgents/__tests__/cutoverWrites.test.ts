/**
 * The per-connection cut-over as the store records it: the read-only mirror of a connection's mailbox into the
 * home thread (keyed by envelope id, never twice, imports matched), its bind state, the bind candidates, the
 * settling of ambiguous pre-thread sends, and posts held back while a connection is not bound.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { LIVE_RETENTION_MS } from '../../../../../shared/types/relayProtocol';
import { PersistentAgentStore, CUTOVER_UNCONFIRMED_COPY } from '../persistentAgentStore';
import type { ThreadsIdentity } from '../rows';
import { BRIDGE_DESCRIPTOR } from '../../../../../shared/types/__tests__/persistentAgentsFixtures';
import { emptyBatch, makeClock } from '../../../services/persistentAgents/__tests__/fakeConnector';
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

describe('applyLegacyPull (the read-only mirror)', () => {
  it('mirrors inbound into the home thread as pre-cut-over rows keyed by envelope id, once, and applies receipts and facts', async () => {
    const { agentId, connectionId } = await seed();
    legacyOut(agentId, 'out-1', connectionId, { state: 'on_bridge' });
    const batch = emptyBatch({
      messages: [{ remoteEventId: 'env-1', author: 'agent', kind: 'text', body: 'hello', links: [], remoteCreatedAt: '2026-12-02T11:00:00.000Z' }],
      receipts: [{ localMessageId: 'out-1', remoteEventId: 'r1', event: 'picked_up', at: '2026-12-02T11:30:00.000Z' }],
      nextCursor: 'bridge:v1:1:5', observed: ['round-trip'],
    });
    const res = await store.applyLegacyPull(connectionId, batch);
    expect(res).toMatchObject({ evidence: true, becameVerified: true, receiptsApplied: 1 });
    expect(res.insertedMessageIds).toHaveLength(1);
    expect(row(res.insertedMessageIds[0])).toMatchObject({
      thread_id: agentId, band: 0, legacy_direction: 'in', legacy_author: 'agent', legacy_remote_event_id: 'env-1',
      sender_kind: 'agent', sender_agent_id: agentId, body: 'hello', account_id: ID.accountId,
    });
    expect(row('out-1')).toMatchObject({ legacy_picked_up_at: '2026-12-02T11:30:00.000Z' });
    expect(store.getConnectionRow(connectionId)).toMatchObject({ inbound_cursor: 'bridge:v1:1:5', state: 'verified' });
    // Never twice: a repeat of the same envelope, or one an import already brought, is not mirrored again.
    expect((await store.applyLegacyPull(connectionId, batch)).insertedMessageIds).toEqual([]);
    raw.prepare(
      `INSERT INTO persistent_agent_thread_messages (id, thread_id, band, order_key, record_id, epoch, seq, record_kind, sender_kind, body,
         imported_from, created_at, updated_at)
       VALUES ('imp', ?, 1, 1, 'rec_aaaaaaaaaaaaaaaaaaaaaaaaab', 1, 1, 'message', 'agent', 'imported', 'env-2', 'x', 'x')`,
    ).run(agentId);
    const again = await store.applyLegacyPull(connectionId, emptyBatch({
      messages: [{ remoteEventId: 'env-2', author: 'agent', kind: 'text', body: 'imported', links: [], remoteCreatedAt: null }],
    }));
    expect(again.insertedMessageIds).toEqual([]);
    expect(store.homeThreadUnread(agentId)).toBe(1);
  });

  it('a pull a repair overtook stores its content but leaves the connection row alone', async () => {
    const { connectionId } = await seed();
    raw.prepare('UPDATE persistent_agent_connections SET relay_epoch = 2 WHERE id = ?').run(connectionId);
    const res = await store.applyLegacyPull(connectionId, emptyBatch({
      messages: [{ remoteEventId: 'env-9', author: 'agent', kind: 'text', body: 'x', links: [], remoteCreatedAt: null }],
      nextCursor: 'bridge:v1:1:9',
    }), { expectedRelayEpoch: 1 });
    expect(res.fenced).toBe(true);
    expect(res.insertedMessageIds).toHaveLength(1);
    expect(store.getConnectionRow(connectionId)?.inbound_cursor).toBeNull();
  });
});

describe('recordLegacyProbe (a verification probe the relay took)', () => {
  const PROBE = 'probe:00000000-0000-4000-8000-0000000000aa';
  const probeSent = (over: Partial<{ messageId: string; at: string }> = {}) => ({
    messageId: PROBE, body: 'This is cyboflow checking the connection.', at: '2026-12-02T11:59:31.000Z',
    sentAt: '2026-12-02T11:59:31.500Z', ...over,
  });

  it('writes one pre-cut-over outbound probe row keyed by the envelope id: not unread, not an ambiguous send, never twice', async () => {
    const { agentId, connectionId } = await seed();
    expect(await store.recordLegacyProbe(connectionId, probeSent())).toBe(PROBE);
    expect(row(PROBE)).toMatchObject({
      thread_id: agentId, band: 0, order_key: 1, client_op_id: PROBE, record_kind: 'message', sender_kind: 'user',
      body: 'This is cyboflow checking the connection.', at: '2026-12-02T11:59:31.000Z', legacy_direction: 'out',
      legacy_author: 'user', legacy_kind: 'text', legacy_connection_id: connectionId, legacy_send_state: 'on_bridge',
      legacy_remote_event_id: PROBE, legacy_sent_at: '2026-12-02T11:59:31.500Z', is_probe: 1, record_id: null,
      post_state: null, account_id: ID.accountId, origin: ID.origin,
    });
    expect(store.homeThreadUnread(agentId)).toBe(0);
    expect(store.listLegacyAmbiguous(agentId)).toEqual([]);
    // The same probe again (a repeated answer, a retry inside the window) writes nothing.
    expect(await store.recordLegacyProbe(connectionId, probeSent())).toBeNull();
    expect(raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_thread_messages WHERE thread_id = ?').get(agentId)).toEqual({ n: 1 });
    // A pickup receipt names the envelope id: it lands on the probe row.
    await store.applyLegacyPull(connectionId, emptyBatch({
      receipts: [{ localMessageId: PROBE, remoteEventId: `rcpt:picked_up:${PROBE}`, event: 'picked_up', at: '2026-12-02T11:59:40.000Z' }],
    }));
    expect(row(PROBE)).toMatchObject({ legacy_picked_up_at: '2026-12-02T11:59:40.000Z', legacy_send_state: 'on_bridge' });
  });

  it('a probe an import already brought is not written again', async () => {
    const { agentId, connectionId } = await seed();
    raw.prepare(
      `INSERT INTO persistent_agent_thread_messages (id, thread_id, band, order_key, record_id, epoch, seq, record_kind, sender_kind, body,
         imported_from, created_at, updated_at)
       VALUES ('imp', ?, 1, 1, 'rec_aaaaaaaaaaaaaaaaaaaaaaaaab', 1, 1, 'message', 'user', 'probe', ?, 'x', 'x')`,
    ).run(agentId, PROBE);
    expect(await store.recordLegacyProbe(connectionId, probeSent())).toBeNull();
    expect(raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_thread_messages WHERE thread_id = ?').get(agentId)).toEqual({ n: 1 });
  });

  it('the incident: the reply mirrored right after the probe, then an import that lists the reply BEFORE the probe, shows probe then reply, once each', async () => {
    const { agentId, connectionId } = await seed({ registered: true });
    await store.applyThreadsSnapshot(ID, snapshot(1, 1, { threads: [summary(agentId)] }), { cursor: null });
    await store.recordLegacyProbe(connectionId, probeSent());
    const mirrored = await store.applyLegacyPull(connectionId, emptyBatch({
      messages: [{ remoteEventId: 'reply-1', author: 'agent', kind: 'text', body: 'lantern', links: [], remoteCreatedAt: '2026-12-02T11:59:48.000Z' }],
    }));
    expect(mirrored.insertedMessageIds).toHaveLength(1);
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
      [mirrored.insertedMessageIds[0], 'lantern', recId(1)],
    ]);
    expect(row(PROBE)).toMatchObject({ band: 0, is_probe: 1, seq: 2 });
  });
});

describe('bind state, targets and candidates', () => {
  it('the bind state is never lowered; a bound or importing connection is no longer read', async () => {
    const { connectionId } = await seed();
    expect(store.listLegacyPullTargets().map((t) => t.id)).toEqual([connectionId]);
    expect(await store.recordConnectionBindState(connectionId, 'importing')).toBe(true);
    expect(store.listLegacyPullTargets()).toEqual([]);
    expect(await store.recordConnectionBindState(connectionId, 'unbound')).toBe(false);
    expect(await store.recordConnectionBindState(connectionId, 'bound')).toBe(true);
    expect(store.getConnectionRow(connectionId)?.bind_state).toBe('bound');
  });

  it('candidates: registered agents of this account whose own connection is not bound', async () => {
    const a = await seed({ registered: true });
    await seed({ registered: false });
    const bound = await seed({ registered: true, bind: 'bound' });
    expect(store.listBindCandidates(ID).map((c) => c.agentId)).toEqual([a.agentId]);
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

describe('applyLegacyPull: activity, delivery hints and usage', () => {
  it('stores them as before the cut-over, deduped, and derives the delivery, activity and usage flags', async () => {
    const { agentId, connectionId } = await seed();
    raw.prepare(`UPDATE persistent_agent_connections SET state = 'stale', verified_at = ? WHERE id = ?`).run(clock.now().toISOString(), connectionId);
    const batch = emptyBatch({
      activity: [{ remoteEventId: 'act-1', remoteScope: 'run-1', type: 'tool_call', summary: 'ran tests', payload: { n: 1 }, occurredAt: '2026-12-02T11:00:00.000Z' }],
      deliveryHints: [
        { prUrl: 'https://github.com/o/r/pull/1', source: 'report', remoteEventId: 'hint-1' },
        { prUrl: 'javascript:alert(1)', source: 'report', remoteEventId: 'hint-bad' },
      ],
      usage: [{ remoteScope: 'run-1', inputTokens: 10, outputTokens: 5, coverage: 'complete', computedAt: '2026-12-02T11:00:00.000Z' }],
    });
    const res = await store.applyLegacyPull(connectionId, batch);
    expect(res).toMatchObject({ activityInserted: 1, usageReplaced: 1, evidence: true });
    // Activity is evidence: a stale connection is verified again.
    expect(store.getConnectionRow(connectionId)?.state).toBe('verified');
    const observed = JSON.parse(String(store.getConnectionRow(connectionId)?.capabilities_json)).observed as Record<string, string>;
    expect(Object.keys(observed).sort()).toEqual(['activity', 'delivery', 'usage']);
    expect(store.listActivity(agentId, null, 10).map((e) => [e.type, e.remote_event_id]).sort()).toEqual([
      ['delivery_hint', 'hint-1'], ['tool_call', 'act-1'],
    ]);
    expect(store.listUsage(agentId)).toEqual([expect.objectContaining({ remote_scope: 'run-1', input_tokens: 10, output_tokens: 5 })]);

    // A repeat stores nothing twice; an older usage snapshot never overwrites a newer one, a newer one replaces it.
    expect(await store.applyLegacyPull(connectionId, batch)).toMatchObject({ activityInserted: 0 });
    await store.applyLegacyPull(connectionId, emptyBatch({
      usage: [{ remoteScope: 'run-1', inputTokens: 1, coverage: 'complete', computedAt: '2026-12-02T10:00:00.000Z' }],
    }));
    expect(store.listUsage(agentId)[0]).toMatchObject({ input_tokens: 10 });
    await store.applyLegacyPull(connectionId, emptyBatch({
      usage: [{ remoteScope: 'run-1', inputTokens: 20, coverage: 'complete', computedAt: '2026-12-02T11:30:00.000Z' }],
    }));
    expect(store.listUsage(agentId)[0]).toMatchObject({ input_tokens: 20 });
    expect(raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_events WHERE connection_id = ?').get(connectionId)).toEqual({ n: 2 });
  });
});

describe('settleLegacyAmbiguous', () => {
  it('found → awaiting import; young unresolved → a pending post under its old id; old or unassigned → failed with Resend', async () => {
    const { agentId, connectionId } = await seed({ registered: true });
    const old = new Date(clock.now().getTime() - LIVE_RETENTION_MS - 1_000).toISOString();
    legacyOut(agentId, 'found', connectionId);
    legacyOut(agentId, 'young', connectionId);
    legacyOut(agentId, 'old', connectionId, { createdAt: old });
    legacyOut(agentId, 'orphan', connectionId, { account: false });
    expect(store.listLegacyAmbiguous(agentId).map((r) => r.id)).toEqual(['found', 'young', 'old', 'orphan']);
    expect(await store.settleLegacyAmbiguous('found', { kind: 'found', at: '2026-12-02T11:00:00.000Z' })).toBe('awaiting_import');
    expect(row('found')).toMatchObject({ band: 0, legacy_send_state: 'on_bridge', legacy_sent_at: '2026-12-02T11:00:00.000Z' });
    expect(await store.settleLegacyAmbiguous('young', { kind: 'unresolved' })).toBe('reposted');
    expect(row('young')).toMatchObject({ band: 2, post_state: 'pending', client_op_id: 'young', frozen_after_seq: null });
    expect(await store.settleLegacyAmbiguous('old', { kind: 'unresolved' })).toBe('failed');
    expect(row('old')).toMatchObject({ band: 2, post_state: 'failed', last_error: CUTOVER_UNCONFIRMED_COPY, frozen_after_seq: 0 });
    expect(await store.settleLegacyAmbiguous('orphan', { kind: 'unresolved' })).toBe('failed');
    expect(await store.settleLegacyAmbiguous('found', { kind: 'unresolved' })).toBe('stale');
    expect(store.listLegacyAmbiguous(agentId)).toEqual([]);
    // Resend works on the failed one (same id), at the bottom.
    await store.resendThreadPost(ID, 'old');
    expect(row('old')).toMatchObject({ post_state: 'pending', client_op_id: 'old' });
  });
});

describe('activateSwap: the old Bridge connection was never bound, so its revoke deleted its protocol-1 mailbox', () => {
  async function swapTo(agentId: string): Promise<string> {
    const { connectionId: target } = await store.createPendingConnection(agentId, {
      kind: 'bridge', connectorId: 'bridge', connectorVersion: 1, transport: 'relay-mcp', credentialId: null, descriptor: BRIDGE_DESCRIPTOR,
    });
    await store.completeConnectionCreate(target, {
      remoteId: `relay-${target}`, remote: {}, transport: 'relay-mcp', inboundCursor: null, relayEpoch: 1, pairing: null, facts: [],
    });
    for (const [from, to] of [['awaiting_verify', 'fencing'], ['fencing', 'reconciling'], ['reconciling', 'revoking_remote'], ['revoking_remote', 'activating']] as const) {
      expect(await store.markSwapState(target, from, to)).toBe(true);
    }
    return target;
  }

  it('its sends nobody picked up (or of unknown outcome) are re-posted under their old id when young, else failed with Resend', async () => {
    const { agentId, connectionId } = await seed();
    const old = new Date(clock.now().getTime() - LIVE_RETENTION_MS - 1_000).toISOString();
    legacyOut(agentId, 'unpicked', connectionId, { state: 'on_bridge' });
    legacyOut(agentId, 'sent', connectionId, { state: 'sent' });
    legacyOut(agentId, 'amb', connectionId, { state: 'ambiguous' });
    legacyOut(agentId, 'unpicked-old', connectionId, { state: 'on_bridge', createdAt: old });
    legacyOut(agentId, 'picked', connectionId, { state: 'on_bridge' });
    raw.prepare(`UPDATE persistent_agent_thread_messages SET legacy_picked_up_at = ? WHERE id = 'picked'`).run(clock.now().toISOString());
    legacyOut(agentId, 'imported', connectionId, { state: 'on_bridge' });
    raw.prepare(`UPDATE persistent_agent_thread_messages SET record_id = 'rec_00000000000000000000000001' WHERE id = 'imported'`).run();
    legacyOut(agentId, 'probe', connectionId, { state: 'on_bridge' });
    raw.prepare(`UPDATE persistent_agent_thread_messages SET is_probe = 1 WHERE id = 'probe'`).run();
    legacyOut(agentId, 'failed', connectionId, { state: 'failed' });

    const target = await swapTo(agentId);
    expect(await store.activateSwap(target)).toBe(true);

    for (const id of ['unpicked', 'sent', 'amb']) {
      expect(row(id), id).toMatchObject({ band: 2, post_state: 'pending', client_op_id: id, legacy_send_state: null });
    }
    expect(row('unpicked-old')).toMatchObject({ band: 2, post_state: 'failed', last_error: CUTOVER_UNCONFIRMED_COPY, client_op_id: 'unpicked-old' });
    for (const [id, state] of [['picked', 'on_bridge'], ['imported', 'on_bridge'], ['probe', 'on_bridge'], ['failed', 'failed']]) {
      expect(row(id), id).toMatchObject({ band: 0, legacy_send_state: state });
    }
    // The re-posts are held until the agent's connection is bound, then go out under their old ids.
    expect(await store.claimThreadPost(ID, { epoch: 1, now: clock.now(), leaseMs: 1_000 })).toBeNull();
  });

  it('an old connection whose bind began leaves its rows to the relay, which imported them', async () => {
    const { agentId, connectionId } = await seed({ bind: 'importing' });
    legacyOut(agentId, 'unpicked', connectionId, { state: 'on_bridge' });
    const target = await swapTo(agentId);
    expect(await store.activateSwap(target)).toBe(true);
    expect(row('unpicked')).toMatchObject({ band: 0, legacy_send_state: 'on_bridge' });
  });
});
