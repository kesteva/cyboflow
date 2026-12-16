/**
 * The per-connection cut-over to agent threads, as this machine records it: a connection's bind state (unbound →
 * importing → bound, never lowered by this machine's own answers; the directory's summary sets it as reported,
 * directoryWrites), and the agents whose current connection is still to be bound.
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline).
 */
import { THREADS_BIND_STATES, type ThreadsBindState } from '../../../../../shared/types/relayProtocol';
import { isOneOf } from '../../../../../shared/types/persistentAgents';
import type { ThreadsIdentity } from '../rows';
import { a, type StoreCore } from './storeCore';
import { getConnectionRow, queueKeyForConnection } from './reads';

const BIND_RANK: Record<ThreadsBindState, number> = { unbound: 0, importing: 1, bound: 2 };

/** Record a connection's bind state as this machine's own bind call answered it. Never lowered. Returns whether it changed. */
export function recordConnectionBindState(core: StoreCore, connectionId: string, state: ThreadsBindState): Promise<boolean> {
  return core.write(queueKeyForConnection(core, connectionId), () => {
    const row = getConnectionRow(core, connectionId);
    if (!row) return { result: false, emits: [] };
    const cur: ThreadsBindState = isOneOf(THREADS_BIND_STATES, row.bind_state) ? row.bind_state : 'unbound';
    if (row.bind_state !== null && BIND_RANK[state] <= BIND_RANK[cur]) return { result: false, emits: [] };
    core.stmt('UPDATE persistent_agent_connections SET bind_state = ?, updated_at = ? WHERE id = ?').run(state, core.iso(), connectionId);
    return { result: true, emits: [a('connection', row.agent_id)] };
  });
}

/** An agent of this account whose current connection is to be bound. */
export interface BindCandidate {
  agentId: string;
  connectionId: string;
  relayConnectionId: string;
  generation: number;
}

/**
 * Agents of this account the directory knows whose current Bridge connection is live and not bound yet, whichever
 * computer created it (any computer of the account may finish a bind).
 */
export function listBindCandidates(core: StoreCore, identity: ThreadsIdentity): BindCandidate[] {
  return (core.stmt(
    `SELECT a.id AS agentId, c.id AS connectionId, c.remote_id AS relayConnectionId, a.relay_generation AS generation
       FROM persistent_agents a JOIN persistent_agent_connections c ON c.agent_id = a.id AND c.is_current = 1
      WHERE a.account_id = ? AND a.origin = ? AND a.archived_at IS NULL AND a.relay_generation IS NOT NULL
        AND a.directory_state != 'local' AND c.kind = 'bridge' AND c.connect_state IS NULL AND c.state != 'revoked'
        AND c.remote_id IS NOT NULL AND COALESCE(c.bind_state, 'unbound') != 'bound'
      ORDER BY a.created_at ASC, a.id ASC`,
  ).all(identity.accountId, identity.origin) as BindCandidate[]);
}
