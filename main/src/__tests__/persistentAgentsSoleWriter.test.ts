/**
 * Write chokepoint for the persistent-agents tables: every INSERT / UPDATE / DELETE against
 * persistent_agent* or vendor_credentials in PRODUCTION code lives in the store's module directory,
 * orchestrator/persistentAgents/store/ (PersistentAgentStore is its facade and holds no SQL).
 *
 * Production = `.ts`, not `.test.ts` / `.itest.ts`, no `__tests__` / `__test_fixtures__` path segment
 * (the same filter as standaloneInvariant.test.ts), and never the migrations directory. Test fixtures
 * seed rows directly and are deliberately out of scope.
 *
 * TABLES lists every table the chokepoint covers. Each gets its own pattern self-test, and a migration
 * check fails when a persistent-agents migration creates a table missing from TABLES, so a new table can
 * never slip past the pattern unnoticed.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';

const SRC = path.resolve(__dirname, '..');
const MIGRATIONS_DIR = path.join(SRC, 'database', 'migrations');
/** The store's module directory: the only production code allowed to write these tables. */
const ALLOWED_DIR = path.join('orchestrator', 'persistentAgents', 'store') + path.sep;
const FACADE = path.join('orchestrator', 'persistentAgents', 'persistentAgentStore.ts');
/**
 * Every SQLite write form: INSERT [OR <conflict>] INTO, REPLACE INTO, UPDATE [OR <conflict>], DELETE FROM. The
 * conflict-clause forms matter most to sync appliers (INSERT OR IGNORE / OR REPLACE are the usual idempotent
 * upserts), so they are named here rather than left to a reviewer's eye.
 */
const WRITE_RE =
  /(INSERT(\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(\s+OR\s+\w+)?|DELETE\s+FROM)\s+(persistent_agent\w*|vendor_credentials)\b/i;

/** Every table the chokepoint covers. A persistent-agents migration that adds a table must add it here. */
const TABLES = [
  'vendor_credentials',
  'persistent_agents',
  'persistent_agent_connections',
  'persistent_agent_messages',
  'persistent_agent_events',
  'persistent_agent_usage',
  // migration 154: agent threads
  'persistent_agent_threads',
  'persistent_agent_thread_members',
  'persistent_agent_thread_messages',
  'persistent_agent_deliveries',
  'persistent_agent_feed_state',
  'persistent_agent_thread_ranges',
  'persistent_agent_delete_ledger',
] as const;

/** Migration files that create or change persistent-agents tables. */
const MIGRATION_FILE_RE = /^\d{3}_persistent_agent.*\.sql$/;

function isProductionFile(rel: string): boolean {
  if (!rel.endsWith('.ts')) return false;
  if (rel.endsWith('.test.ts') || rel.endsWith('.itest.ts')) return false;
  const segments = rel.split(path.sep);
  if (segments.includes('__tests__') || segments.includes('__test_fixtures__')) return false;
  return !rel.startsWith(path.join('database', 'migrations') + path.sep);
}

function listFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? path.join(prefix, entry.name) : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      out.push(...listFiles(path.join(dir, entry.name), rel));
    } else if (entry.isFile() && isProductionFile(rel)) {
      out.push(rel);
    }
  }
  return out;
}

export function findWriters(root: string): string[] {
  return listFiles(root).filter((rel) => WRITE_RE.test(fs.readFileSync(path.join(root, rel), 'utf-8')));
}

describe('persistent-agents sole writer', () => {
  it('only the store module directory writes the persistent_agent* / vendor_credentials tables', () => {
    const offenders = findWriters(SRC).filter((rel) => !rel.startsWith(ALLOWED_DIR));
    expect(offenders, `move these writes into ${ALLOWED_DIR}: ${offenders.join(', ')}`).toEqual([]);
  });

  it('the scan actually sees writers in the store directory (guards against a vacuous pass)', () => {
    const writers = findWriters(SRC).filter((rel) => rel.startsWith(ALLOWED_DIR));
    expect(writers.length).toBeGreaterThan(0);
    expect(writers).toContain(path.join(ALLOWED_DIR, 'storeCore.ts'));
  });

  it('the PersistentAgentStore facade holds no write', () => {
    expect(WRITE_RE.test(fs.readFileSync(path.join(SRC, FACADE), 'utf-8'))).toBe(false);
  });

  it('the pattern ignores reads', () => {
    expect(WRITE_RE.test('SELECT * FROM persistent_agent_connections')).toBe(false);
  });

  describe.each(TABLES)('the pattern covers %s', (table) => {
    it('every insert, replace, update and delete form matches; SELECT does not', () => {
      expect(WRITE_RE.test(`INSERT INTO ${table} (id) VALUES (?)`)).toBe(true);
      expect(WRITE_RE.test(`INSERT OR IGNORE INTO ${table} (id) VALUES (?)`)).toBe(true);
      expect(WRITE_RE.test(`INSERT OR REPLACE INTO ${table} (id) VALUES (?)`)).toBe(true);
      expect(WRITE_RE.test(`insert or abort into ${table} (id) values (?)`)).toBe(true);
      expect(WRITE_RE.test(`REPLACE INTO ${table} (id) VALUES (?)`)).toBe(true);
      expect(WRITE_RE.test(`UPDATE OR IGNORE ${table} SET x = 1`)).toBe(true);
      expect(WRITE_RE.test(`db.prepare("update ${table} set x = 1")`)).toBe(true);
      expect(WRITE_RE.test(`DELETE FROM ${table} WHERE id = ?`)).toBe(true);
      expect(WRITE_RE.test(`UPDATE\n  ${table}\n  SET x = 1`)).toBe(true);
      expect(WRITE_RE.test(`SELECT * FROM ${table} WHERE id = ?`)).toBe(false);
    });
  });

  it('every table a persistent-agents migration creates is in TABLES', () => {
    const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => MIGRATION_FILE_RE.test(f)).sort();
    expect(files.length).toBeGreaterThan(0);
    const db = new Database(':memory:');
    try {
      for (const f of files) db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf-8'));
      const created = (db.prepare(
        `SELECT name FROM sqlite_master
          WHERE type = 'table' AND (name LIKE 'persistent\\_agent%' ESCAPE '\\' OR name = 'vendor_credentials')
          ORDER BY name`,
      ).all() as Array<{ name: string }>).map((r) => r.name);
      expect(created.length).toBeGreaterThan(0);
      const listed: readonly string[] = TABLES;
      expect(created.filter((t) => !listed.includes(t)), 'add these tables to TABLES').toEqual([]);
    } finally {
      db.close();
    }
  });
});
