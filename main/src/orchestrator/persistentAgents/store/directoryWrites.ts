/**
 * An agent's place in the account directory: which local agents still have to be registered, what a
 * registration answered (the generation, the directory's handle, a provisional handle when the requested one
 * was taken there), a refusal, and the rename that resolves a handle conflict.
 *
 * Local handles stay unique across this machine (they are the cf/<handle>/ branch prefix). The directory's
 * handle is unique within the account and kept apart, in relay_handle; when the two differ the agent shows as
 * needing a rename (rows.agentHandleConflict). Nothing here renames an agent on its own.
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline): each function takes the
 * StoreCore; a write runs as one queued transaction and emits after it commits.
 */
import { isAgentHandle, type DirectoryAgentView } from '../../../../../shared/types/relayProtocol';
import { PERSISTENT_AGENT_HANDLE_RE } from '../../../../../shared/types/persistentAgents';
import { AgentNotFoundError, HandleTakenError, InvalidAgentInputError } from '../errors';
import { parseRemote, type AgentRow, type ThreadsIdentity } from '../rows';
import { MAX_ERROR_CHARS, a, type StoreCore } from './storeCore';
import { ensureHomeThreadInTxn } from './threadWrites';
import { cut } from './sanitize';
import { getAgentRow } from './reads';

/** Shown on an agent the directory registered under a provisional handle. */
export const HANDLE_CONFLICT_COPY = 'Another agent in your account already uses this handle. Rename this agent to use it.';

/** A local agent the account directory does not know yet, with what POST /agents needs. */
export interface AgentToRegister {
  agentId: string;
  handle: string;
  displayName: string;
  vendor: string;
  /** The relay connection id of its current connection. */
  relayConnectionId: string;
}

/**
 * Local agents of this account the directory does not know yet: directory_state 'local', not archived, with a
 * live current Bridge connection whose remote create finished. An agent stamped with another account is never
 * listed; an unstamped one is listed when its connection was made under this account.
 */
export function listAgentsToRegister(core: StoreCore, identity: ThreadsIdentity): AgentToRegister[] {
  const rows = core.stmt(
    `SELECT a.id, a.handle, a.display_name, a.vendor, a.account_id, a.origin, c.remote_id, c.remote_json
       FROM persistent_agents a
       JOIN persistent_agent_connections c ON c.agent_id = a.id AND c.is_current = 1
      WHERE a.directory_state = 'local' AND a.archived_at IS NULL
        AND c.kind = 'bridge' AND c.connect_state IS NULL AND c.state != 'revoked' AND c.remote_id IS NOT NULL
      ORDER BY a.created_at ASC, a.id ASC`,
  ).all() as Array<{
    id: string; handle: string; display_name: string; vendor: string; account_id: string | null; origin: string | null;
    remote_id: string; remote_json: string | null;
  }>;
  const out: AgentToRegister[] = [];
  for (const r of rows) {
    if (r.account_id !== null || r.origin !== null) {
      if (r.account_id !== identity.accountId || r.origin !== identity.origin) continue;
    } else {
      const remote = parseRemote(r.remote_json);
      if (remote.accountId !== identity.accountId || remote.origin !== identity.origin) continue;
    }
    out.push({ agentId: r.id, handle: r.handle, displayName: r.display_name, vendor: r.vendor, relayConnectionId: r.remote_id });
  }
  return out;
}

/** True when another agent on this machine uses `handle`. */
export function isHandleTakenLocally(core: StoreCore, handle: string, exceptAgentId: string | null): boolean {
  return core.stmt('SELECT 1 FROM persistent_agents WHERE handle = ? AND id IS NOT ?').get(handle, exceptAgentId) !== undefined;
}

const isGeneration = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/**
 * Write what the directory holds for an agent onto its row, INSIDE the caller's transaction: the account stamp
 * (when unstamped), the generation (never lowered), the directory's handle, and the registration state. An
 * adopted agent stays adopted. Returns false (nothing written) for an unknown agent or another account's.
 */
export function writeDirectoryEntryInTxn(
  core: StoreCore, identity: ThreadsIdentity, row: AgentRow, view: DirectoryAgentView, now: string,
): boolean {
  const accountId = row.account_id ?? null;
  const origin = row.origin ?? null;
  const owned = (accountId === null && origin === null) || (accountId === identity.accountId && origin === identity.origin);
  if (!owned) return false;
  const conflict = view.handleConflict !== null && view.handleConflict !== undefined;
  core.stmt(
    `UPDATE persistent_agents
        SET account_id = COALESCE(account_id, ?), origin = COALESCE(origin, ?),
            relay_generation = CASE WHEN ? IS NULL THEN relay_generation
                                    ELSE MAX(COALESCE(relay_generation, 0), ?) END,
            relay_handle = COALESCE(?, relay_handle),
            directory_state = CASE WHEN directory_state = 'adopted' THEN 'adopted' WHEN ? = 1 THEN 'handle_conflict'
                                   ELSE 'registered' END,
            directory_error = CASE WHEN ? = 1 THEN ? ELSE NULL END,
            registered_at = COALESCE(registered_at, ?), updated_at = ?
      WHERE id = ?`,
  ).run(
    identity.accountId, identity.origin,
    isGeneration(view.generation) ? view.generation : null, isGeneration(view.generation) ? view.generation : null,
    isAgentHandle(view.handle) ? view.handle : null,
    conflict ? 1 : 0, conflict ? 1 : 0, HANDLE_CONFLICT_COPY, now, now, row.id,
  );
  return true;
}

/**
 * POST /agents answered for this agent (a new entry or a repeat): record it, stamp the agent and its home
 * thread with the account, and make sure the home thread exists. Returns false when the agent is gone or
 * belongs to another account (nothing written).
 */
export function markAgentRegistered(
  core: StoreCore, identity: ThreadsIdentity, agentId: string, view: DirectoryAgentView,
): Promise<boolean> {
  return core.write(agentId, () => {
    const row = getAgentRow(core, agentId);
    if (!row || view.agentId !== agentId) return { result: false, emits: [] };
    const now = core.iso();
    if (!writeDirectoryEntryInTxn(core, identity, row, view, now)) return { result: false, emits: [] };
    ensureHomeThreadInTxn(core, agentId, identity, now);
    core.stmt(
      `UPDATE persistent_agent_threads SET account_id = ?, origin = ?, updated_at = ?
        WHERE id = ? AND account_id IS NULL AND origin IS NULL`,
    ).run(identity.accountId, identity.origin, now, agentId);
    return { result: true, emits: [a('agents', agentId)] };
  });
}

/** The directory refused to register this agent: keep why, for the agent's card. Only while still unregistered. */
export function recordAgentDirectoryError(core: StoreCore, agentId: string, message: string): Promise<void> {
  return core.write(agentId, () => {
    const r = core.stmt(
      `UPDATE persistent_agents SET directory_error = ?, updated_at = ? WHERE id = ? AND directory_state = 'local'`,
    ).run(cut(message, MAX_ERROR_CHARS), core.iso(), agentId);
    return { result: undefined, emits: r.changes === 1 ? [a('agents', agentId)] : [] };
  });
}

/**
 * Rename an agent on this machine. `relay` is the directory entry the rename was accepted with (PATCH
 * /agents/:id answered), so the directory's handle and generation are recorded with it; without it (an agent
 * never registered) only the local handle changes. Refuses a malformed handle or one another local agent uses.
 */
export function renameAgentHandle(
  core: StoreCore, identity: ThreadsIdentity | null, agentId: string,
  input: { handle: string; relay?: DirectoryAgentView | null },
): Promise<void> {
  if (!PERSISTENT_AGENT_HANDLE_RE.test(input.handle) || !isAgentHandle(input.handle)) {
    return Promise.reject(new InvalidAgentInputError('Use lowercase letters, digits and dashes for the handle.', { field: 'handle' }));
  }
  return core.write(agentId, () => {
    const row = getAgentRow(core, agentId);
    if (!row) throw new AgentNotFoundError(agentId);
    if (isHandleTakenLocally(core, input.handle, agentId)) throw new HandleTakenError(input.handle);
    const now = core.iso();
    core.stmt('UPDATE persistent_agents SET handle = ?, updated_at = ? WHERE id = ?').run(input.handle, now, agentId);
    if (input.relay && identity) {
      const fresh = getAgentRow(core, agentId) ?? row;
      writeDirectoryEntryInTxn(core, identity, fresh, input.relay, now);
    }
    return { result: undefined, emits: [a('agents', agentId)] };
  });
}
