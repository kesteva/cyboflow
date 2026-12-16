/**
 * Migration 161_persistent_agent_feed_resnapshot.sql — the stored account feed cursor is cleared once, so the next
 * feed run takes a snapshot and mirrors every agent's connection summary as the directory reports it.
 */
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseService } from '../database';
import { splitSqlStatements } from '../splitSqlStatements';
import { THREADS_MIGRATIONS } from '../../services/persistentAgents/__tests__/threadsFixtures';

const MIG_DIR = join(__dirname, '..', 'migrations');
const FILE_161 = '161_persistent_agent_feed_resnapshot.sql';
const read = (f: string): string => readFileSync(join(MIG_DIR, f), 'utf-8');
const AT = '2026-12-01T00:00:00.000Z';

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

describe('migration 161 — one fresh snapshot of the account feed', () => {
  it('clears every stored cursor and keeps the rest of the feed state; a re-run is harmless', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    const before = THREADS_MIGRATIONS.filter((f) => f < '161');
    db.exec(read(before[0]));
    for (const f of before.slice(1)) applyLikeRunner(db, read(f));
    const insert = db.prepare(
      `INSERT INTO persistent_agent_feed_state (origin, account_id, epoch, cursor, threads_enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)`,
    );
    insert.run('https://cloud.test', 'acct_1', 3, 'cursor-a', AT, AT);
    insert.run('https://cloud.test', 'acct_2', 1, null, AT, AT);
    applyLikeRunner(db, read(FILE_161));
    const rows = () => db.prepare('SELECT account_id, epoch, cursor, threads_enabled FROM persistent_agent_feed_state ORDER BY account_id').all();
    expect(rows()).toEqual([
      { account_id: 'acct_1', epoch: 3, cursor: null, threads_enabled: 1 },
      { account_id: 'acct_2', epoch: 1, cursor: null, threads_enabled: 1 },
    ]);
    expect(() => applyLikeRunner(db, read(FILE_161))).not.toThrow();
    expect(rows()).toHaveLength(2);
    db.close();
  });

  it('runs in a fresh DatabaseService.initialize() and the shared threads test database applies it', () => {
    expect(THREADS_MIGRATIONS).toContain(FILE_161);
    const dir = mkdtempSync(join(tmpdir(), 'cyboflow-migration161-'));
    let svc: DatabaseService | undefined;
    try {
      svc = new DatabaseService(join(dir, 'test.db'));
      svc.setMigrationsDirForTesting(MIG_DIR);
      expect(() => svc?.initialize()).not.toThrow();
    } finally {
      try { svc?.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
