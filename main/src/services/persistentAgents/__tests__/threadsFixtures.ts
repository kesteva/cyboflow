/**
 * Test database for the agent-thread tables: an in-memory SQLite with migrations 151 (the persistent-agents
 * core), 154 (agent threads), 155 (frozen post position), 156 (the directory's handle), 157 (the cut-over copy, which drops the
 * pre-thread message table), 158 (the epoch a delete was last accepted under), 159 (home threads of agents created
 * here count as opened), 160 (a name owed to the directory) and 161 (one fresh feed snapshot) applied, foreign keys on.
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
  '158_persistent_agent_delete_replay.sql',
  '159_persistent_agent_home_threads_opened.sql',
  '160_persistent_agent_directory_name_owed.sql',
  '161_persistent_agent_feed_resnapshot.sql',
] as const;

/** The cut-over copy (a pre-cut-over database is seeded before it runs). */
export const THREADS_CUTOVER_MIGRATION = '157_persistent_agent_threads_cutover.sql';

export function readThreadsMigration(name: (typeof THREADS_MIGRATIONS)[number]): string {
  return readFileSync(join(MIGRATIONS_DIR, name), 'utf-8');
}

export function makeThreadsTestDb(): { raw: Database.Database; db: DatabaseLike } {
  const raw = new Database(':memory:');
  raw.pragma('foreign_keys = ON');
  for (const name of THREADS_MIGRATIONS) raw.exec(readThreadsMigration(name));
  return { raw, db: dbAdapter(raw) };
}
