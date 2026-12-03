/**
 * Migration 157_persistent_agent_threads_cutover.sql — the pre-thread messages copied into each agent's home
 * thread (order frozen, per-row account stamp, explicit send-state mapping), then the old table dropped.
 */
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseService } from '../database';
import { splitSqlStatements } from '../splitSqlStatements';
import { makeThreadsTestDb, THREADS_MIGRATIONS } from '../../services/persistentAgents/__tests__/threadsFixtures';

const MIG_DIR = join(__dirname, '..', 'migrations');
const FILE_157 = '157_persistent_agent_threads_cutover.sql';
const read = (f: string): string => readFileSync(join(MIG_DIR, f), 'utf-8');
const BEFORE = [
  '151_persistent_agents.sql',
  '154_persistent_agent_threads.sql',
  '155_persistent_agent_frozen_posts.sql',
  '156_persistent_agent_relay_handle.sql',
];

function applyLikeRunner(db: Database.Database, sql: string): void {
  for (const statement of splitSqlStatements(sql)) {
    try {
      db.exec(statement);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('duplicate column name:') && !/already exists/i.test(msg)) throw err;
    }
  }
}

function db156(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(read(BEFORE[0]));
  for (const f of BEFORE.slice(1)) applyLikeRunner(db, read(f));
  return db;
}

const remote = (accountId: string, origin = 'https://cloud.test'): string =>
  JSON.stringify({ v: 1, accountId, origin, relayConnectionId: `r-${accountId}`, transport: 'relay-mcp' });

function agent(db: Database.Database, id: string, handle: string, account: string | null): void {
  db.prepare(
    `INSERT INTO persistent_agents (id, handle, display_name, vendor, account_id, origin, created_at, updated_at)
     VALUES (?, ?, ?, 'other', ?, ?, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`,
  ).run(id, handle, handle, account, account === null ? null : 'https://cloud.test');
}

function connection(db: Database.Database, id: string, agentId: string, remoteJson: string | null, current: 0 | 1): void {
  db.prepare(
    `INSERT INTO persistent_agent_connections (id, agent_id, kind, connector_id, connector_version, state, capabilities_json,
       is_current, remote_id, remote_json, created_at, updated_at)
     VALUES (?, ?, 'bridge', 'bridge', 1, 'verified', '{}', ?, ?, ?, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`,
  ).run(id, agentId, current, `remote-${id}`, remoteJson);
}

let n = 0;
function message(
  db: Database.Database, id: string, agentId: string, conn: string | null,
  o: { direction?: string; author?: string; kind?: string; send?: string | null; probe?: 0 | 1; at?: string; remoteEventId?: string },
): void {
  n += 1;
  const at = o.at ?? `2026-11-02T00:00:${String(n % 60).padStart(2, '0')}.000Z`;
  db.prepare(
    `INSERT INTO persistent_agent_messages (id, agent_id, connection_id, direction, author, kind, body, links_json,
       remote_event_id, is_probe, send_state, picked_up_at, read_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, NULL, ?, ?)`,
  ).run(
    id, agentId, conn, o.direction ?? 'in', o.author ?? 'agent', o.kind ?? 'text', `body ${id}`, o.remoteEventId ?? null,
    o.probe ?? 0, o.send ?? null, o.send === 'on_bridge' ? at : null, at, at,
  );
}

type Row = Record<string, unknown>;
const rows = (db: Database.Database, threadId: string): Row[] =>
  db.prepare('SELECT * FROM persistent_agent_thread_messages WHERE thread_id = ? ORDER BY band, order_key').all(threadId) as Row[];
const tableExists = (db: Database.Database, name: string): boolean =>
  db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;

describe('migration 157 — the cut-over copy', () => {
  it('copies every row into the home thread in the old order, maps send states, re-posts queued sends, drops the table', () => {
    const db = db156();
    agent(db, 'a1', 'dot', 'acct-1');
    connection(db, 'c-old', 'a1', remote('acct-1'), 0);
    connection(db, 'c1', 'a1', remote('acct-1'), 1);
    connection(db, 'c-other', 'a1', remote('acct-2'), 0);
    // Out of insertion order on purpose: the copy orders by (created_at, rowid).
    message(db, 'm3', 'a1', 'c1', { at: '2026-11-02T00:00:03.000Z', remoteEventId: 'env-3' });
    message(db, 'm1', 'a1', 'c-old', { direction: 'out', author: 'user', send: 'on_bridge', at: '2026-11-02T00:00:01.000Z' });
    message(db, 'm2', 'a1', 'c-other', { at: '2026-11-02T00:00:02.000Z', remoteEventId: 'env-2' });
    message(db, 'm4', 'a1', 'c1', { direction: 'out', author: 'user', send: 'in_flight', at: '2026-11-02T00:00:04.000Z' });
    message(db, 'm5', 'a1', 'c1', { direction: 'out', author: 'user', send: 'creating', at: '2026-11-02T00:00:05.000Z' });
    message(db, 'm6', 'a1', 'c1', { direction: 'out', author: 'user', send: 'queued', at: '2026-11-02T00:00:06.000Z' });
    message(db, 'm7', 'a1', 'c1', { direction: 'out', author: 'local', send: 'queued', probe: 1, at: '2026-11-02T00:00:07.000Z' });
    message(db, 'm8', 'a1', 'c1', { direction: 'out', author: 'user', send: 'failed', at: '2026-11-02T00:00:08.000Z' });
    message(db, 'm9', 'a1', null, { direction: 'local', author: 'local', kind: 'system', at: '2026-11-02T00:00:09.000Z' });
    message(db, 'm10', 'a1', 'c1', { direction: 'out', author: 'user', send: 'queued', at: '2026-11-02T00:00:10.000Z' });

    applyLikeRunner(db, read(FILE_157));

    expect(tableExists(db, 'persistent_agent_messages')).toBe(false);
    expect(db.prepare('SELECT id, is_home, home_agent_id, account_id, origin FROM persistent_agent_threads').all())
      .toEqual([{ id: 'a1', is_home: 1, home_agent_id: 'a1', account_id: 'acct-1', origin: 'https://cloud.test' }]);
    expect(db.prepare('SELECT thread_id, agent_id FROM persistent_agent_thread_members').all()).toEqual([{ thread_id: 'a1', agent_id: 'a1' }]);

    const got = rows(db, 'a1');
    const legacy = got.filter((r) => r.band === 0);
    expect(legacy.map((r) => r.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm7', 'm8', 'm9']);
    expect(legacy.map((r) => r.order_key)).toEqual([...legacy.map((r) => r.order_key)].sort((x, y) => Number(x) - Number(y)));
    const byId = new Map(got.map((r) => [r.id, r]));
    expect(byId.get('m1')).toMatchObject({ legacy_send_state: 'on_bridge', client_op_id: 'm1', legacy_remote_event_id: 'm1', sender_kind: 'user', account_id: 'acct-1' });
    expect(byId.get('m4')).toMatchObject({ legacy_send_state: 'ambiguous', client_op_id: 'm4' });
    expect(byId.get('m5')).toMatchObject({ legacy_send_state: 'ambiguous' });
    expect(byId.get('m7')).toMatchObject({ legacy_send_state: 'failed', is_probe: 1 });
    expect(byId.get('m8')).toMatchObject({ legacy_send_state: 'failed' });
    expect(byId.get('m3')).toMatchObject({ legacy_send_state: null, client_op_id: null, legacy_remote_event_id: 'env-3', sender_kind: 'agent', sender_agent_id: 'a1' });
    // No connection: no account can be established for it.
    expect(byId.get('m9')).toMatchObject({ record_kind: 'system', sender_kind: 'system', account_id: null });
    // A row carried by another account's connection stays local and unassigned.
    expect(byId.get('m2')).toMatchObject({ account_id: null, origin: null });

    const pending = got.filter((r) => r.band === 2);
    expect(pending.map((r) => r.id)).toEqual(['m6', 'm10']);
    for (const p of pending) {
      expect(p).toMatchObject({ post_state: 'pending', client_op_id: p.id, account_id: 'acct-1', origin: 'https://cloud.test', sender_kind: 'user' });
    }
    db.close();
  });

  it('re-applying copies nothing and does not error (the source is created empty and dropped again)', () => {
    const db = db156();
    agent(db, 'a1', 'dot', 'acct-1');
    connection(db, 'c1', 'a1', remote('acct-1'), 1);
    message(db, 'm1', 'a1', 'c1', {});
    applyLikeRunner(db, read(FILE_157));
    db.prepare(`DELETE FROM persistent_agent_thread_messages WHERE id = 'm1'`).run();
    expect(() => applyLikeRunner(db, read(FILE_157))).not.toThrow();
    expect(rows(db, 'a1')).toEqual([]);
    expect(tableExists(db, 'persistent_agent_messages')).toBe(false);
    expect(read(FILE_157)).not.toMatch(/CHECK\s*\(|datetime\(/i);
    db.close();
  });

  it('an agent created after 154 keeps its home thread; an unstamped agent gets an unstamped one', () => {
    const db = db156();
    agent(db, 'a1', 'dot', null);
    db.prepare(
      `INSERT INTO persistent_agent_threads (id, account_id, origin, is_home, home_agent_id, title, created_at, updated_at)
       VALUES ('a1', NULL, NULL, 1, 'a1', NULL, 'x', 'x')`,
    ).run();
    agent(db, 'a2', 'muse', null);
    applyLikeRunner(db, read(FILE_157));
    expect(db.prepare('SELECT id, created_at, account_id FROM persistent_agent_threads ORDER BY id').all()).toEqual([
      { id: 'a1', created_at: 'x', account_id: null },
      { id: 'a2', created_at: '2026-11-01T00:00:00.000Z', account_id: null },
    ]);
    db.close();
  });

  it('a fresh DatabaseService.initialize() run leaves no pre-thread table', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyboflow-migration157-'));
    let svc: DatabaseService | undefined;
    try {
      svc = new DatabaseService(join(dir, 'test.db'));
      svc.setMigrationsDirForTesting(MIG_DIR);
      svc.initialize();
      expect(tableExists(svc.getDb(), 'persistent_agent_messages')).toBe(false);
      expect(tableExists(svc.getDb(), 'persistent_agent_thread_messages')).toBe(true);
    } finally {
      try { svc?.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the shared threads test database applies it', () => {
    expect(THREADS_MIGRATIONS).toContain(FILE_157);
    const { raw } = makeThreadsTestDb();
    try {
      expect(tableExists(raw, 'persistent_agent_messages')).toBe(false);
    } finally {
      raw.close();
    }
  });
});
