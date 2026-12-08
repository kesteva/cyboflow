/**
 * Migration 154_persistent_agent_threads.sql — the additive agent-thread tables and account stamping.
 *
 * (a)-(g) run 151 + 154 over an empty in-memory DB with foreign keys on; (h) and (i) go through the real
 * DatabaseService.initialize() chain (a fresh install, then a ledger-wiped re-apply of 154 with data present).
 */
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseService } from '../database';
import { splitSqlStatements } from '../splitSqlStatements';
import { makeThreadsTestDb } from '../../services/persistentAgents/__tests__/threadsFixtures';

const MIG_DIR = join(__dirname, '..', 'migrations');
const FILE_151 = '151_persistent_agents.sql';
const FILE_154 = '154_persistent_agent_threads.sql';
const SQL_151 = readFileSync(join(MIG_DIR, FILE_151), 'utf-8');
const SQL_154 = readFileSync(join(MIG_DIR, FILE_154), 'utf-8');

const TABLES = [
  'persistent_agent_threads',
  'persistent_agent_thread_members',
  'persistent_agent_thread_messages',
  'persistent_agent_deliveries',
  'persistent_agent_feed_state',
  'persistent_agent_thread_ranges',
  'persistent_agent_delete_ledger',
];
const INDEXES = [
  'idx_pat_account', 'idx_pat_home', 'idx_patm_agent', 'idx_patmsg_position', 'idx_patmsg_record',
  'idx_patmsg_client_op', 'idx_patmsg_order', 'idx_patmsg_post', 'idx_patmsg_imported', 'idx_patmsg_legacy_event',
  'idx_pad_thread', 'idx_padl_account', 'idx_pa_account',
];
const AGENT_COLUMNS = [
  'account_id', 'origin', 'relay_generation', 'directory_state', 'directory_error', 'registered_at',
];
const NOW = '2026-12-02T12:00:00.000Z';

/**
 * Apply a file the way the boot runner does: statement by statement, skipping only an ALTER … ADD that hits
 * "duplicate column name" and a CREATE that hits "already exists".
 */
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

function db151(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(SQL_151);
  return db;
}

function freshDb(): Database.Database {
  const db = db151();
  applyLikeRunner(db, SQL_154);
  return db;
}

function insertAgent(db: Database.Database, id: string, handle = id): void {
  db.prepare(
    `INSERT INTO persistent_agents (id, handle, display_name, vendor, created_at, updated_at)
     VALUES (?, ?, 'Agent', 'openai-dots', ?, ?)`,
  ).run(id, handle, NOW, NOW);
}

function insertConnection(db: Database.Database, id: string, agentId: string, remoteJson: string | null, isCurrent: 0 | 1 = 1): void {
  db.prepare(
    `INSERT INTO persistent_agent_connections
       (id, agent_id, kind, connector_id, connector_version, state, capabilities_json, remote_json, is_current,
        created_at, updated_at)
     VALUES (?, ?, 'bridge', 'bridge', 1, 'verified', '{}', ?, ?, ?, ?)`,
  ).run(id, agentId, remoteJson, isCurrent, NOW, NOW);
}

function insertThread(db: Database.Database, id: string): void {
  db.prepare(`INSERT INTO persistent_agent_threads (id, created_at, updated_at) VALUES (?, ?, ?)`).run(id, NOW, NOW);
}

function insertMessage(
  db: Database.Database,
  id: string,
  threadId: string,
  opts: { band?: number; epoch?: number | null; seq?: number | null; recordId?: string | null; clientOpId?: string | null } = {},
): void {
  db.prepare(
    `INSERT INTO persistent_agent_thread_messages
       (id, thread_id, band, order_key, record_id, client_op_id, epoch, seq, record_kind, sender_kind, body,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'message', 'user', 'hi', ?, ?)`,
  ).run(id, threadId, opts.band ?? 1, opts.seq ?? 0, opts.recordId ?? null, opts.clientOpId ?? null,
    opts.epoch ?? null, opts.seq ?? null, NOW, NOW);
}

function columns(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
}

function count(db: Database.Database, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

function stamp(db: Database.Database, id: string): { account_id: string | null; origin: string | null } {
  return db.prepare('SELECT account_id, origin FROM persistent_agents WHERE id = ?').get(id) as {
    account_id: string | null; origin: string | null;
  };
}

/** Schema and every row of the persistent-agents tables, for a before/after comparison. */
function dump(db: Database.Database): unknown {
  const schema = db.prepare(`SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name`).all();
  const tables = (db.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'persistent\\_agent%' ESCAPE '\\' ORDER BY name`,
  ).all() as Array<{ name: string }>).map((r) => r.name);
  const rows: Record<string, unknown[]> = {};
  for (const t of tables) rows[t] = db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all();
  return { schema, rows };
}

const BRIDGE_REMOTE = JSON.stringify({ remoteId: 'r1', transport: 'relay-mcp', origin: 'https://cloud.test', accountId: 'acct-1' });

describe('migration 154 — agent threads', () => {
  it('(a) creates the seven tables, every named index and the new columns; no CHECK, no now() default', () => {
    const db = freshDb();
    const names = (db.prepare(`SELECT name FROM sqlite_master`).all() as Array<{ name: string }>).map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining([...TABLES, ...INDEXES]));
    const ddl = (db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table'`).all() as Array<{ sql: string }>)
      .map((r) => r.sql).join('\n');
    expect(ddl).not.toMatch(/CHECK/i);
    for (const table of [...TABLES, 'persistent_agents', 'persistent_agent_connections']) {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ dflt_value: string | null }>;
      for (const c of cols) expect(c.dflt_value ?? '').not.toMatch(/now|CURRENT/i);
    }
    expect(columns(db, 'persistent_agents')).toEqual(expect.arrayContaining(AGENT_COLUMNS));
    expect(columns(db, 'persistent_agent_connections')).toContain('bind_state');
    expect(columns(db, 'persistent_agent_thread_messages')).toEqual(expect.arrayContaining([
      'record_id', 'client_op_id', 'epoch', 'seq', 'band', 'order_key', 'post_state', 'attempted_epoch',
      'account_id', 'origin', 'legacy_send_state', 'legacy_sent_at', 'legacy_picked_up_at', 'legacy_remote_ack',
      'legacy_remote_ack_at',
    ]));
    db.close();
  });

  it('(b) applied twice by the per-statement runner: no error, and nothing changes the second time', () => {
    const db = freshDb();
    insertAgent(db, 'a1');
    insertConnection(db, 'c1', 'a1', BRIDGE_REMOTE);
    insertAgent(db, 'a2');
    insertConnection(db, 'c2', 'a2', '{not json');
    insertThread(db, 'a1');
    insertMessage(db, 'm1', 'a1', { epoch: 1, seq: 1, recordId: 'rec_a', clientOpId: 'op-1' });
    db.prepare(`UPDATE persistent_agents SET account_id = NULL, origin = NULL WHERE id = 'a1'`).run();
    applyLikeRunner(db, SQL_154); // stamps a1 (it now has a stamp-able connection and no stamp)
    const before = dump(db);
    expect(() => applyLikeRunner(db, SQL_154)).not.toThrow();
    expect(dump(db)).toEqual(before);
    db.close();
  });

  it('(c) the three unique indexes: position where sequenced, record id, and (thread, clientOpId)', () => {
    const db = freshDb();
    insertThread(db, 't1');
    insertThread(db, 't2');
    insertMessage(db, 'm1', 't1', { epoch: 1, seq: 1, recordId: 'rec_1', clientOpId: 'op-1' });
    // Same seq in another epoch (a restore reused it) and in another thread are fine.
    expect(() => insertMessage(db, 'm2', 't1', { epoch: 2, seq: 1 })).not.toThrow();
    expect(() => insertMessage(db, 'm3', 't2', { epoch: 1, seq: 1 })).not.toThrow();
    expect(() => insertMessage(db, 'm4', 't1', { epoch: 1, seq: 1 })).toThrow(/UNIQUE/);
    // Pending posts are not sequenced: any number of them.
    expect(() => insertMessage(db, 'p1', 't1', { band: 2 })).not.toThrow();
    expect(() => insertMessage(db, 'p2', 't1', { band: 2 })).not.toThrow();
    expect(() => insertMessage(db, 'm5', 't2', { epoch: 1, seq: 2, recordId: 'rec_1' })).toThrow(/UNIQUE/);
    expect(() => insertMessage(db, 'p3', 't1', { band: 2, clientOpId: 'op-1' })).toThrow(/UNIQUE/);
    expect(() => insertMessage(db, 'p4', 't2', { band: 2, clientOpId: 'op-1' })).not.toThrow();
    db.close();
  });

  it('(d) stamps an agent from its current Bridge connection and leaves a stamped row untouched', () => {
    const db = db151();
    insertAgent(db, 'bridge');
    insertConnection(db, 'c-old', 'bridge', JSON.stringify({ origin: 'https://old.test', accountId: 'acct-old' }), 0);
    insertConnection(db, 'c-cur', 'bridge', BRIDGE_REMOTE, 1);
    insertAgent(db, 'native');
    insertConnection(db, 'c-native', 'native', JSON.stringify({ remoteId: 'x' }));
    insertAgent(db, 'broken');
    insertConnection(db, 'c-broken', 'broken', '{not json');
    insertAgent(db, 'empty');
    insertConnection(db, 'c-empty', 'empty', JSON.stringify({ origin: '', accountId: 'acct-1' }));
    insertAgent(db, 'none');
    applyLikeRunner(db, SQL_154);

    expect(stamp(db, 'bridge')).toEqual({ account_id: 'acct-1', origin: 'https://cloud.test' });
    for (const id of ['native', 'broken', 'empty', 'none']) expect(stamp(db, id)).toEqual({ account_id: null, origin: null });

    db.prepare(`UPDATE persistent_agents SET account_id = 'acct-kept', origin = 'https://kept.test' WHERE id = 'bridge'`).run();
    applyLikeRunner(db, SQL_154);
    expect(stamp(db, 'bridge')).toEqual({ account_id: 'acct-kept', origin: 'https://kept.test' });
    db.close();
  });

  it('(e) persistent_agents is extended in place: rows, children and machine-wide handle uniqueness survive', () => {
    const db = db151();
    insertAgent(db, 'a1', 'dot');
    insertConnection(db, 'c1', 'a1', BRIDGE_REMOTE);
    db.prepare(
      `INSERT INTO persistent_agent_messages (id, agent_id, connection_id, direction, author, kind, body, created_at, updated_at)
       VALUES ('m1', 'a1', 'c1', 'in', 'agent', 'text', 'hi', ?, ?)`,
    ).run(NOW, NOW);
    applyLikeRunner(db, SQL_154);
    expect(count(db, 'persistent_agents')).toBe(1);
    expect(count(db, 'persistent_agent_connections')).toBe(1);
    expect(count(db, 'persistent_agent_messages')).toBe(1);
    expect(db.prepare(
      `SELECT directory_state, relay_generation, directory_error, registered_at FROM persistent_agents WHERE id = 'a1'`,
    ).get()).toEqual({ directory_state: 'local', relay_generation: null, directory_error: null, registered_at: null });
    expect(db.prepare(`SELECT bind_state FROM persistent_agent_connections WHERE id = 'c1'`).get()).toEqual({ bind_state: null });
    // Same handle under another account is still refused: the handle is the machine-wide branch prefix.
    expect(() => db.prepare(
      `INSERT INTO persistent_agents (id, handle, display_name, vendor, account_id, created_at, updated_at)
       VALUES ('a2', 'dot', 'Other', 'other', 'acct-2', ?, ?)`,
    ).run(NOW, NOW)).toThrow(/UNIQUE/);
    db.close();
  });

  it('(f) members and deliveries need no agent or message row; deleting a thread cascades to its rows', () => {
    const db = freshDb();
    insertThread(db, 't1');
    db.prepare(
      `INSERT INTO persistent_agent_thread_members (thread_id, agent_id, joined_seq, created_at, updated_at)
       VALUES ('t1', 'agent-from-elsewhere', 3, ?, ?)`,
    ).run(NOW, NOW);
    db.prepare(
      `INSERT INTO persistent_agent_deliveries (record_id, agent_id, thread_id, state, created_at, updated_at)
       VALUES ('rec_not_paged_in', 'agent-from-elsewhere', 't1', 'queued', ?, ?)`,
    ).run(NOW, NOW);
    insertMessage(db, 'm1', 't1', { epoch: 1, seq: 1 });
    db.prepare(
      `INSERT INTO persistent_agent_thread_ranges (thread_id, epoch, from_seq, to_seq, kind, created_at, updated_at)
       VALUES ('t1', 1, 1, 1, 'held', ?, ?)`,
    ).run(NOW, NOW);
    db.prepare(
      `INSERT INTO persistent_agent_delete_ledger (op_id, origin, account_id, kind, thread_id, state, created_at, updated_at)
       VALUES ('op-del', 'https://cloud.test', 'acct-1', 'delete_thread', 't1', 'unsent', ?, ?)`,
    ).run(NOW, NOW);
    db.prepare(`DELETE FROM persistent_agent_threads WHERE id = 't1'`).run();
    for (const t of ['persistent_agent_thread_members', 'persistent_agent_deliveries', 'persistent_agent_thread_messages',
      'persistent_agent_thread_ranges']) {
      expect(count(db, t)).toBe(0);
    }
    expect(count(db, 'persistent_agent_delete_ledger')).toBe(1);
    db.close();
  });

  it('(g) one feed state per (origin, account)', () => {
    const db = freshDb();
    const ins = db.prepare(
      `INSERT INTO persistent_agent_feed_state (origin, account_id, created_at, updated_at) VALUES (?, ?, ?, ?)`,
    );
    ins.run('https://cloud.test', 'acct-1', NOW, NOW);
    ins.run('https://cloud.test', 'acct-2', NOW, NOW);
    ins.run('https://staging.test', 'acct-1', NOW, NOW);
    expect(() => ins.run('https://cloud.test', 'acct-1', NOW, NOW)).toThrow(/UNIQUE/);
    db.close();
  });

  it('(h) a fresh DatabaseService.initialize() run lands every table and column', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyboflow-migration154-'));
    let svc: DatabaseService | undefined;
    try {
      svc = new DatabaseService(join(dir, 'test.db'));
      svc.setMigrationsDirForTesting(MIG_DIR);
      svc.initialize();
      const db = svc.getDb();
      const names = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>)
        .map((r) => r.name);
      expect(names).toEqual(expect.arrayContaining(TABLES));
      expect(columns(db, 'persistent_agents')).toEqual(expect.arrayContaining(AGENT_COLUMNS));
      expect(columns(db, 'persistent_agent_connections')).toContain('bind_state');
    } finally {
      try { svc?.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('(i) a ledger-wiped re-apply through the real runner keeps every row and stamp', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyboflow-migration154-replay-'));
    const path = join(dir, 'test.db');
    let svc: DatabaseService | undefined;
    try {
      svc = new DatabaseService(path);
      svc.setMigrationsDirForTesting(MIG_DIR);
      svc.initialize();
      const db = svc.getDb();
      insertAgent(db, 'a1');
      insertConnection(db, 'c1', 'a1', BRIDGE_REMOTE);
      db.prepare(`UPDATE persistent_agents SET account_id = 'acct-kept', origin = 'https://kept.test' WHERE id = 'a1'`).run();
      insertThread(db, 'a1');
      insertMessage(db, 'm1', 'a1', { epoch: 1, seq: 1, recordId: 'rec_a' });
      db.prepare(`DELETE FROM user_preferences WHERE key = ?`).run(`file_migration_applied:${FILE_154}`);
      svc.close();
      svc = undefined;

      svc = new DatabaseService(path);
      svc.setMigrationsDirForTesting(MIG_DIR);
      expect(() => svc?.initialize()).not.toThrow();
      const again = svc.getDb();
      expect(again.prepare(`SELECT value FROM user_preferences WHERE key = ?`).get(`file_migration_applied:${FILE_154}`))
        .toBeDefined();
      expect(stamp(again, 'a1')).toEqual({ account_id: 'acct-kept', origin: 'https://kept.test' });
      expect(count(again, 'persistent_agent_thread_messages')).toBe(1);
    } finally {
      try { svc?.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('(j) the shared threads test database applies 151 + 154', () => {
    const { raw } = makeThreadsTestDb();
    try {
      for (const t of TABLES) expect(count(raw, t)).toBe(0);
      expect(columns(raw, 'persistent_agents')).toEqual(expect.arrayContaining(AGENT_COLUMNS));
      expect(raw.pragma('foreign_keys', { simple: true })).toBe(1);
    } finally {
      raw.close();
    }
  });
});
