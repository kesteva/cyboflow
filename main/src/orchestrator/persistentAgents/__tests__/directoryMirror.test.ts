/**
 * The directory's connection summary mirrored onto the local connection row (store/directoryWrites.ts,
 * mirrorConnectionSummaryInTxn) through snapshot and feed applies, as reported: state, verification and vendor-call
 * times, pairing facts, bind state, and the generation.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import type { ThreadsConnectionSummaryView } from '../../../../../shared/types/relayProtocol';
import type { PersistentAgentStore } from '../persistentAgentStore';
import { AGENT_A, IDENTITY, NOW_MS, cursor, directoryAgent, makeThreadsStore, snapshot } from './threadWireFixtures';

let raw: Database.Database;
let store: PersistentAgentStore;
const NOW = '2026-12-02T12:00:00.000Z';
const RELAY_CONN = 'c_relay_1';

beforeEach(() => {
  ({ raw, store } = makeThreadsStore());
  raw.prepare(
    `INSERT INTO persistent_agents (id, handle, display_name, vendor, created_at, updated_at, directory_state, account_id, origin,
       relay_generation)
     VALUES (?, 'duet', 'Duet', 'other', ?, ?, 'registered', ?, ?, 1)`,
  ).run(AGENT_A, NOW, NOW, IDENTITY.accountId, IDENTITY.origin);
  raw.prepare(
    `INSERT INTO persistent_agent_connections (id, agent_id, kind, connector_id, connector_version, state, capabilities_json,
       remote_id, remote_json, is_current, verified_at, created_at, updated_at)
     VALUES ('conn-1', ?, 'bridge', 'bridge', 1, 'pending', '{}', ?, ?, 1, NULL, ?, ?)`,
  ).run(AGENT_A, RELAY_CONN, JSON.stringify({ v: 1 }), NOW, NOW);
});

afterEach(() => raw.close());

function conn(over: Partial<ThreadsConnectionSummaryView> = {}): ThreadsConnectionSummaryView {
  return {
    connectionId: RELAY_CONN, state: 'pending', transport: 'relay-mcp', endpoints: { mcpUrl: null, httpBase: null }, pairedClient: null, pairCalledAt: null, pairedAt: null,
    lastVendorCallAt: null, lastPickupAt: null, verifiedAt: null, generation: 1, bindState: 'unbound', deliveryStalled: false,
    ...over,
  };
}

const row = () => store.getConnectionRow('conn-1')!;

async function applySnapshot(c: ThreadsConnectionSummaryView, generation = 1) {
  const fs = store.getThreadsFeedState(IDENTITY);
  return store.applyThreadsSnapshot(IDENTITY, snapshot(1, 1, {
    agents: [directoryAgent(AGENT_A, { generation, connection: c })],
  }), { cursor: fs?.cursor ?? null });
}

async function applyPage(c: ThreadsConnectionSummaryView, from: number, generation = 1) {
  return store.applyThreadsFeedPage(IDENTITY, {
    cursor: cursor(1, from + 1), more: false,
    rows: [{ type: 'agent', changeSeq: from + 1, agent: directoryAgent(AGENT_A, { generation, connection: c }) }],
  }, { cursor: cursor(1, from) });
}

describe('directory connection summary mirror', () => {
  it('mirrors state, verification and vendor-call times, pairing facts and bind state as reported', async () => {
    expect(await applySnapshot(conn({ pairCalledAt: NOW_MS - 5_000 }))).toMatchObject({ applied: true });
    expect(JSON.parse(row().remote_json ?? '{}')).toMatchObject({
      pairCalledAt: new Date(NOW_MS - 5_000).toISOString(), lastPickupAt: null, lastVendorCallAt: null, relayState: 'active',
    });
    await applyPage(conn({
      state: 'verified', verifiedAt: NOW_MS, lastPickupAt: NOW_MS, lastVendorCallAt: NOW_MS + 10, bindState: 'bound',
      pairedClient: { name: 'Claude\u202e', redirectHost: 'claude.ai', pairedAt: NOW_MS - 1 },
    }), 1);
    const r = row();
    expect(r.state).toBe('verified');
    expect(r.verified_at).toBe(new Date(NOW_MS).toISOString());
    expect(r.last_seen_at).toBe(new Date(NOW_MS + 10).toISOString());
    expect(r.bind_state).toBe('bound');
    expect(JSON.parse(r.remote_json ?? '{}')).toMatchObject({
      pairedClient: { name: 'Claude', redirectHost: 'claude.ai', pairedAt: NOW_MS - 1 },
      lastPickupAt: new Date(NOW_MS).toISOString(), lastVendorCallAt: new Date(NOW_MS + 10).toISOString(),
    });
  });

  it('takes every report as given: earlier times and nulls, a lower bind state, over a revoked row; a malformed paired client is skipped', async () => {
    await applySnapshot(conn({ state: 'verified', verifiedAt: NOW_MS, lastVendorCallAt: NOW_MS, lastPickupAt: NOW_MS, bindState: 'bound' }));
    await applyPage(conn({ state: 'stale', verifiedAt: NOW_MS - 50_000, lastVendorCallAt: NOW_MS - 50_000, bindState: 'importing',
      pairedClient: { name: 'x', redirectHost: 'bad host/with spaces', pairedAt: 1 } }), 1);
    expect(row()).toMatchObject({
      state: 'stale', verified_at: new Date(NOW_MS - 50_000).toISOString(), last_seen_at: new Date(NOW_MS - 50_000).toISOString(),
      bind_state: 'importing',
    });
    expect(JSON.parse(row().remote_json ?? '{}')).toMatchObject({ pairedClient: null, lastPickupAt: null });
    // A re-pair (here or elsewhere) is the directory's pending with no verification.
    await applyPage(conn({ state: 'pending', bindState: 'bound' }), 2, 2);
    expect(row()).toMatchObject({ state: 'pending', verified_at: null, last_seen_at: null });
    // A row revoked here follows the directory, which still has the connection.
    raw.prepare(`UPDATE persistent_agent_connections SET state = 'revoked' WHERE id = 'conn-1'`).run();
    await applyPage(conn({ state: 'verified', verifiedAt: NOW_MS, bindState: 'bound' }), 3, 2);
    expect(row().state).toBe('verified');
    expect(JSON.parse(row().remote_json ?? '{}').relayState).toBe('active');
    await applyPage(conn({ state: 'revoked', bindState: 'bound' }), 4, 2);
    expect(row().state).toBe('revoked');
    expect(JSON.parse(row().remote_json ?? '{}').relayState).toBe('revoked');
  });

  it('while a replace runs, the summary of the old connection changes nothing on the new current row', async () => {
    raw.prepare(`UPDATE persistent_agent_connections SET is_current = 0, state = 'revoked' WHERE id = 'conn-1'`).run();
    raw.prepare(
      `INSERT INTO persistent_agent_connections (id, agent_id, kind, connector_id, connector_version, state, capabilities_json,
         remote_id, remote_json, is_current, created_at, updated_at)
       VALUES ('conn-2', ?, 'bridge', 'bridge', 1, 'pending', '{}', 'c_relay_2', '{}', 1, ?, ?)`,
    ).run(AGENT_A, NOW, NOW);
    await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 1, {
      agents: [directoryAgent(AGENT_A, { generation: 2, operation: 'replace', connection: conn({ state: 'verified', verifiedAt: NOW_MS }) })],
    }), { cursor: null });
    expect(store.getConnectionRow('conn-1')).toMatchObject({ state: 'revoked', is_current: 0, verified_at: null });
    expect(store.getConnectionRow('conn-2')).toMatchObject({ state: 'pending', is_current: 1 });
  });

  it('records the directory generation and never lowers it', async () => {
    await applySnapshot(conn(), 4);
    expect(store.getAgentRow(AGENT_A)?.relay_generation).toBe(4);
    await applyPage(conn(), 1, 3);
    expect(store.getAgentRow(AGENT_A)?.relay_generation).toBe(4);
  });

  it('a summary naming another connection mirrors it as the current one; the summary of the old one is not applied to it', async () => {
    await applySnapshot(conn({ connectionId: 'c_unknown', state: 'verified', verifiedAt: NOW_MS }));
    expect([row().state, row().is_current, row().verified_at]).toEqual(['revoked', 0, null]);
    const mirror = store.getCurrentConnection(AGENT_A)!;
    expect([mirror.remote_id, mirror.state]).toEqual(['c_unknown', 'verified']);
  });
});

describe('directory name follow', () => {
  async function applyNamed(name: string, from: number, generation: number) {
    return store.applyThreadsFeedPage(IDENTITY, {
      cursor: cursor(1, from + 1), more: false,
      rows: [{ type: 'agent', changeSeq: from + 1, agent: directoryAgent(AGENT_A, { generation, name, connection: conn() }) }],
    }, { cursor: cursor(1, from) });
  }

  it('an agent this machine registered (not adopted) takes a name changed in the directory', async () => {
    await applySnapshot(conn(), 2);
    await applyNamed('Duet Prime', 1, 2);
    expect(store.getAgentRow(AGENT_A)).toMatchObject({ display_name: 'Duet Prime', handle: 'duet', directory_state: 'registered' });
  });

  it('a stale report (a generation below the held one) does not change the name', async () => {
    await applySnapshot(conn(), 2);
    await applyNamed('Duet Prime', 1, 2);
    await applyNamed('Duet Old', 2, 1);
    expect(store.getAgentRow(AGENT_A)?.display_name).toBe('Duet Prime');
  });
});
