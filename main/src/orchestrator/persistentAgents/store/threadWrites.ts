/**
 * Thread rows this machine makes itself: an agent's home thread (thread id = agent id, one member, created in
 * the same transaction as the agent), and the per-machine "opened here" mark that decides which threads get
 * their bodies synced.
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline).
 */
import type { ThreadsIdentity } from '../rows';
import { THREADS_QUEUE, threadEmit, type StoreCore } from './storeCore';
import { getThreadRow } from './threadReads';

/**
 * Create the agent's home thread when it does not exist yet. Runs INSIDE the caller's transaction (createAgent).
 * Stamped with the account when one is known; an unstamped home thread takes the account of the first relay
 * report about it. Returns true when it was created.
 */
export function ensureHomeThreadInTxn(core: StoreCore, agentId: string, identity: ThreadsIdentity | null, now: string): boolean {
  const created = core.stmt(
    `INSERT OR IGNORE INTO persistent_agent_threads (id, account_id, origin, is_home, home_agent_id, created_at, updated_at)
     VALUES (?, ?, ?, 1, ?, ?, ?)`,
  ).run(agentId, identity?.accountId ?? null, identity?.origin ?? null, agentId, now, now).changes === 1;
  core.stmt(
    `INSERT OR IGNORE INTO persistent_agent_thread_members (thread_id, agent_id, joined_seq, created_at, updated_at)
     VALUES (?, ?, 0, ?, ?)`,
  ).run(agentId, agentId, now, now);
  return created;
}

/**
 * The agent row is going away before it ever did anything (an aborted create): drop its home thread too,
 * when nothing was ever written to it. Runs INSIDE the caller's transaction.
 */
export function dropEmptyHomeThreadInTxn(core: StoreCore, agentId: string): void {
  core.stmt(
    `DELETE FROM persistent_agent_threads
      WHERE id = ? AND is_home = 1
        AND NOT EXISTS (SELECT 1 FROM persistent_agent_thread_messages WHERE thread_id = ?)`,
  ).run(agentId, agentId);
}

/** The user opened this thread on this machine: from now on its records are synced here. */
export function markThreadOpened(core: StoreCore, threadId: string): Promise<boolean> {
  return core.write(THREADS_QUEUE, () => {
    const row = getThreadRow(core, threadId);
    if (!row || row.opened_at !== null) return { result: false, emits: [] };
    const now = core.iso();
    core.stmt('UPDATE persistent_agent_threads SET opened_at = ?, updated_at = ? WHERE id = ? AND opened_at IS NULL')
      .run(now, now, threadId);
    return { result: true, emits: [threadEmit(row, 'thread', [])] };
  });
}
