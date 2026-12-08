/**
 * Migration 155_persistent_agent_frozen_posts.sql — the two columns that pin a post that will not be sent on
 * its own to the place it had in its thread.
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
const FILE_155 = '155_persistent_agent_frozen_posts.sql';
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

describe('migration 155 — frozen post position', () => {
  it('adds two nullable integer columns and re-applies cleanly with a row present', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec(read('151_persistent_agents.sql'));
    applyLikeRunner(db, read('154_persistent_agent_threads.sql'));
    applyLikeRunner(db, read(FILE_155));
    const cols = columns(db, 'persistent_agent_thread_messages').filter((c) => c.name.startsWith('frozen_after_'));
    expect(cols.map((c) => c.name).sort()).toEqual(['frozen_after_epoch', 'frozen_after_seq']);
    for (const c of cols) {
      expect(c.notnull).toBe(0);
      expect(c.dflt_value).toBeNull();
    }
    db.prepare(`INSERT INTO persistent_agent_threads (id, created_at, updated_at) VALUES ('t', ?, ?)`).run(NOW, NOW);
    db.prepare(
      `INSERT INTO persistent_agent_thread_messages (id, thread_id, band, order_key, record_kind, sender_kind, body,
         frozen_after_epoch, frozen_after_seq, created_at, updated_at)
       VALUES ('m', 't', 2, 1, 'message', 'user', 'hi', 1, 4, ?, ?)`,
    ).run(NOW, NOW);
    expect(() => applyLikeRunner(db, read(FILE_155))).not.toThrow();
    expect(db.prepare(`SELECT frozen_after_epoch, frozen_after_seq FROM persistent_agent_thread_messages`).get())
      .toEqual({ frozen_after_epoch: 1, frozen_after_seq: 4 });
    expect(read(FILE_155)).not.toMatch(/CHECK\s*\(|datetime\(/i);
    db.close();
  });

  it('a fresh DatabaseService.initialize() run lands both columns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyboflow-migration155-'));
    let svc: DatabaseService | undefined;
    try {
      svc = new DatabaseService(join(dir, 'test.db'));
      svc.setMigrationsDirForTesting(MIG_DIR);
      svc.initialize();
      const names = columns(svc.getDb(), 'persistent_agent_thread_messages').map((c) => c.name);
      expect(names).toEqual(expect.arrayContaining(['frozen_after_epoch', 'frozen_after_seq']));
    } finally {
      try { svc?.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the shared threads test database applies it', () => {
    expect(THREADS_MIGRATIONS).toContain(FILE_155);
    const { raw } = makeThreadsTestDb();
    try {
      expect(columns(raw, 'persistent_agent_thread_messages').map((c) => c.name)).toContain('frozen_after_seq');
    } finally {
      raw.close();
    }
  });
});
