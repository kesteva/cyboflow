/**
 * Migration 159_persistent_agent_home_threads_opened.sql — the home threads of agents this machine created (an agent
 * from before the cut-over included) count as opened, so their records sync here without the thread being viewed;
 * an adopted agent's home thread keeps the lazy rule.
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
const FILE_159 = '159_persistent_agent_home_threads_opened.sql';
const read = (f: string): string => readFileSync(join(MIG_DIR, f), 'utf-8');
const CREATED = '2026-11-01T00:00:00.000Z';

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

function agent(db: Database.Database, id: string, handle: string, directoryState?: string): void {
  db.prepare(
    `INSERT INTO persistent_agents (id, handle, display_name, vendor, created_at, updated_at) VALUES (?, ?, ?, 'other', ?, ?)`,
  ).run(id, handle, handle, CREATED, CREATED);
  if (directoryState !== undefined) {
    db.prepare('UPDATE persistent_agents SET directory_state = ? WHERE id = ?').run(directoryState, id);
  }
}

const openedAt = (db: Database.Database, id: string): unknown =>
  (db.prepare('SELECT opened_at FROM persistent_agent_threads WHERE id = ?').get(id) as { opened_at: unknown }).opened_at;

describe('migration 159 — home threads of agents created here count as opened', () => {
  it('a v1 agent\'s home thread is opened after the cut-over; an adopted agent\'s is not; a time already set is kept', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    const upTo157 = THREADS_MIGRATIONS.filter((f) => f < '158');
    db.exec(read(upTo157[0]));
    for (const f of upTo157.slice(1, -1)) applyLikeRunner(db, read(f));
    // An existing user's agent from before the cut-over: 157 makes its home thread.
    agent(db, 'v1-agent', 'muse');
    applyLikeRunner(db, read(upTo157[upTo157.length - 1]));
    // After 157 (a developer database): an adopted agent, and an agent created here whose thread was already opened.
    agent(db, 'adopted-agent', 'duet', 'adopted');
    agent(db, 'viewed-agent', 'ink', 'registered');
    const home = db.prepare(
      `INSERT INTO persistent_agent_threads (id, is_home, home_agent_id, opened_at, created_at, updated_at) VALUES (?, 1, ?, ?, ?, ?)`,
    );
    home.run('adopted-agent', 'adopted-agent', null, CREATED, CREATED);
    home.run('viewed-agent', 'viewed-agent', '2026-11-20T00:00:00.000Z', CREATED, CREATED);
    expect(openedAt(db, 'v1-agent')).toBeNull();
    applyLikeRunner(db, read('158_persistent_agent_delete_replay.sql'));
    applyLikeRunner(db, read(FILE_159));
    expect(openedAt(db, 'v1-agent')).toBe(CREATED);
    expect(openedAt(db, 'adopted-agent')).toBeNull();
    expect(openedAt(db, 'viewed-agent')).toBe('2026-11-20T00:00:00.000Z');
    expect(() => applyLikeRunner(db, read(FILE_159))).not.toThrow();
    expect(openedAt(db, 'adopted-agent')).toBeNull();
    expect(read(FILE_159)).not.toMatch(/CHECK\s*\(|datetime\(/i);
    db.close();
  });

  it('runs in a fresh DatabaseService.initialize() and the shared threads test database applies it', () => {
    expect(THREADS_MIGRATIONS).toContain(FILE_159);
    const dir = mkdtempSync(join(tmpdir(), 'cyboflow-migration159-'));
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
