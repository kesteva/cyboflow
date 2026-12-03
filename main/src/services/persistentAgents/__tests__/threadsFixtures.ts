/**
 * Test database for the agent-thread tables: an in-memory SQLite with migrations 151 (the persistent-agents
 * core), 154 (agent threads), 155 (frozen post position), 156 (the directory's handle) and 157 (the cut-over copy, which drops the pre-thread
 * message table) applied, foreign keys on.
 */
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dbAdapter } from '../../../orchestrator/__test_fixtures__/dbAdapter';
import type { DatabaseLike } from '../../../orchestrator/types';

const MIGRATIONS_DIR = join(__dirname, '..', '..', '..', 'database', 'migrations');
export const THREADS_MIGRATIONS = [
  '151_persistent_agents.sql',
  '154_persistent_agent_threads.sql',
  '155_persistent_agent_frozen_posts.sql',
  '156_persistent_agent_relay_handle.sql',
  '157_persistent_agent_threads_cutover.sql',
] as const;

/**
 * The migrations before the cut-over (157 drops the pre-thread message table): only for the tests of the
 * pre-thread modules that are retired with that table.
 */
export const PRE_CUTOVER_MIGRATIONS = THREADS_MIGRATIONS.slice(0, -1) as ReadonlyArray<(typeof THREADS_MIGRATIONS)[number]>;

export function readThreadsMigration(name: (typeof THREADS_MIGRATIONS)[number]): string {
  return readFileSync(join(MIGRATIONS_DIR, name), 'utf-8');
}

export function makeThreadsTestDb(): { raw: Database.Database; db: DatabaseLike } {
  const raw = new Database(':memory:');
  raw.pragma('foreign_keys = ON');
  for (const name of THREADS_MIGRATIONS) raw.exec(readThreadsMigration(name));
  return { raw, db: dbAdapter(raw) };
}
