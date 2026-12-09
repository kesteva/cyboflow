/**
 * Migration 160_persistent_agent_directory_name_owed.sql — a name this machine still owes the account directory.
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
const FILE_160 = '160_persistent_agent_directory_name_owed.sql';
const read = (f: string): string => readFileSync(join(MIG_DIR, f), 'utf-8');
const NOW = '2026-12-09T12:00:00.000Z';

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

describe('migration 160 — a name owed to the directory', () => {
  it('adds one nullable integer column, NULL on existing rows, and re-applies cleanly', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    const before = THREADS_MIGRATIONS.filter((f) => f < '160');
    db.exec(read(before[0]));
    for (const f of before.slice(1)) applyLikeRunner(db, read(f));
    db.prepare(
      `INSERT INTO persistent_agents (id, handle, display_name, vendor, created_at, updated_at)
       VALUES ('a', 'muse', 'Muse', 'other', ?, ?)`,
    ).run(NOW, NOW);
    applyLikeRunner(db, read(FILE_160));
    const col = columns(db, 'persistent_agents').find((c) => c.name === 'directory_name_owed');
    expect(col).toBeDefined();
    expect(col?.notnull).toBe(0);
    expect(col?.dflt_value).toBeNull();
    expect(db.prepare('SELECT directory_name_owed FROM persistent_agents').get()).toEqual({ directory_name_owed: null });
    expect(() => applyLikeRunner(db, read(FILE_160))).not.toThrow();
    expect(read(FILE_160)).not.toMatch(/CHECK\s*\(|datetime\(/i);
    db.close();
  });

  it('a fresh DatabaseService.initialize() run lands the column, and the shared threads test database applies it', () => {
    expect(THREADS_MIGRATIONS).toContain(FILE_160);
    const dir = mkdtempSync(join(tmpdir(), 'cyboflow-migration160-'));
    let svc: DatabaseService | undefined;
    try {
      svc = new DatabaseService(join(dir, 'test.db'));
      svc.setMigrationsDirForTesting(MIG_DIR);
      svc.initialize();
      expect(columns(svc.getDb(), 'persistent_agents').map((c) => c.name)).toContain('directory_name_owed');
    } finally {
      try { svc?.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
    const { raw } = makeThreadsTestDb();
    try {
      expect(columns(raw, 'persistent_agents').map((c) => c.name)).toContain('directory_name_owed');
    } finally {
      raw.close();
    }
  });
});
