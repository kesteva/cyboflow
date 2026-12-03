/**
 * Migration 158_persistent_agent_delete_replay.sql — the account epoch a delete was last accepted under.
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
const FILE_158 = '158_persistent_agent_delete_replay.sql';
const read = (f: string): string => readFileSync(join(MIG_DIR, f), 'utf-8');
const NOW = '2026-12-02T12:00:00.000Z';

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

function columns(db: Database.Database, table: string): Array<{ name: string; notnull: number; dflt_value: unknown }> {
  return db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; notnull: number; dflt_value: unknown }>;
}

describe('migration 158 — the epoch a delete was last accepted under', () => {
  it('adds one nullable integer column and re-applies cleanly with a row present', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec(read('151_persistent_agents.sql'));
    applyLikeRunner(db, read('154_persistent_agent_threads.sql'));
    applyLikeRunner(db, read(FILE_158));
    const col = columns(db, 'persistent_agent_delete_ledger').find((c) => c.name === 'sent_epoch');
    expect(col).toBeDefined();
    expect(col?.notnull).toBe(0);
    expect(col?.dflt_value).toBeNull();
    db.prepare(
      `INSERT INTO persistent_agent_delete_ledger (op_id, origin, account_id, kind, state, sent_epoch, created_at, updated_at)
       VALUES ('del-1', 'https://cloud.test', 'acct', 'delete_history', 'pending', 3, ?, ?)`,
    ).run(NOW, NOW);
    expect(() => applyLikeRunner(db, read(FILE_158))).not.toThrow();
    expect(db.prepare('SELECT op_id, sent_epoch FROM persistent_agent_delete_ledger').get()).toEqual({ op_id: 'del-1', sent_epoch: 3 });
    expect(read(FILE_158)).not.toMatch(/CHECK\s*\(|datetime\(/i);
    db.close();
  });

  it('a fresh DatabaseService.initialize() run lands the column', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyboflow-migration158-'));
    let svc: DatabaseService | undefined;
    try {
      svc = new DatabaseService(join(dir, 'test.db'));
      svc.setMigrationsDirForTesting(MIG_DIR);
      svc.initialize();
      expect(columns(svc.getDb(), 'persistent_agent_delete_ledger').map((c) => c.name)).toContain('sent_epoch');
    } finally {
      try { svc?.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the shared threads test database applies it', () => {
    expect(THREADS_MIGRATIONS).toContain(FILE_158);
    const { raw } = makeThreadsTestDb();
    try {
      expect(columns(raw, 'persistent_agent_delete_ledger').map((c) => c.name)).toContain('sent_epoch');
    } finally {
      raw.close();
    }
  });
});
