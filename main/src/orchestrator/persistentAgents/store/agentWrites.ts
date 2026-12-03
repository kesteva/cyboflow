/**
 * Agent rows: create (with its first connection) and archive.
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline): each function takes the
 * StoreCore; a write runs as one queued transaction and emits after it commits.
 */
import { PERSISTENT_AGENT_HANDLE_RE, type NewAgentInput } from '../../../../../shared/types/persistentAgents';
import { AgentNotFoundError, HandleTakenError, InvalidAgentInputError } from '../errors';
import type { NewConnectionRow, ThreadsIdentity } from '../rows';
import { a, insertConnectionRow, failSwapInTxn, type StoreCore } from './storeCore';
import { ensureHomeThreadInTxn } from './threadWrites';
import { slugifyHandle } from './sanitize';
import { getAgentRow, getCurrentConnection, getSwapTarget } from './reads';

/**
 * A new agent with its first connection and its home thread (thread id = agent id), in one transaction. The
 * home thread is stamped with `identity` when the caller knows the signed-in account; otherwise it takes the
 * account of the first relay report about it.
 */
export async function createAgent(
  core: StoreCore,
  input: { agent: NewAgentInput; connection: NewConnectionRow; identity?: ThreadsIdentity | null },
): Promise<{ agentId: string; connectionId: string; handle: string }> {
  const explicit = input.agent.handle;
  if (explicit !== undefined && !PERSISTENT_AGENT_HANDLE_RE.test(explicit)) {
    throw new InvalidAgentInputError('Use lowercase letters, digits and dashes for the handle.', { field: 'handle' });
  }
  const agentId = core.newId();
  const connectionId = core.newId();
  return core.write(agentId, () => {
    const now = core.iso();
    const taken = (h: string): boolean =>
      core.stmt('SELECT 1 FROM persistent_agents WHERE handle = ?').get(h) !== undefined;
    let handle: string;
    if (explicit !== undefined) {
      if (taken(explicit)) throw new HandleTakenError(explicit);
      handle = explicit;
    } else {
      const base = slugifyHandle(input.agent.displayName);
      handle = base;
      for (let i = 2; taken(handle); i++) {
        const suffix = `-${i}`;
        handle = `${base.slice(0, 32 - suffix.length).replace(/-+$/g, '')}${suffix}`;
      }
    }
    core.stmt(
      `INSERT INTO persistent_agents (id, handle, display_name, vendor, github_login, archived_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
    ).run(agentId, handle, input.agent.displayName.trim(), input.agent.vendor, input.agent.githubLogin ?? null, now, now);
    insertConnectionRow(core, connectionId, agentId, input.connection, now, { isCurrent: 1, swapState: null, swapFrom: null });
    ensureHomeThreadInTxn(core, agentId, input.identity ?? null, now);
    // Created here, so its thread syncs here from the start, as every reply was stored under protocol 1. Only
    // here: an adopted agent's thread (directoryWrites) syncs once it is opened on this machine.
    core.stmt('UPDATE persistent_agent_threads SET opened_at = ? WHERE id = ? AND opened_at IS NULL').run(now, agentId);
    return { result: { agentId, connectionId, handle }, emits: [a('agents', agentId), a('threads', agentId)] };
  });
}

/** Requires the current connection to be revoked (or absent); fails a pending reconnect. */
export async function archiveAgent(core: StoreCore, agentId: string): Promise<void> {
  await core.write(agentId, () => {
    const now = core.iso();
    const agent = getAgentRow(core, agentId);
    if (!agent) throw new AgentNotFoundError(agentId);
    const cur = getCurrentConnection(core, agentId);
    if (cur && cur.state !== 'revoked') throw new InvalidAgentInputError('Disconnect this agent before archiving it.');
    const swap = getSwapTarget(core, agentId);
    if (swap) failSwapInTxn(core, swap, 'Archived', true, now);
    core.stmt('UPDATE persistent_agents SET archived_at = COALESCE(archived_at, ?), updated_at = ? WHERE id = ?')
      .run(now, now, agentId);
    return { result: undefined, emits: [a('agents', agentId)] };
  });
  const q = core.queues.get(agentId);
  if (q && q.size === 0 && q.pending === 0) core.queues.delete(agentId);
}
