/**
 * Connection lifecycle through the account directory's operations (replace, repair, disconnect): the local
 * side of each, written once the directory accepted it (or refused it), and the agent's directory generation
 * every one of them is a compare-and-set on.
 *
 * A replace here is a swap without the old local fencing: the directory moves the agent to the new connection
 * (and revokes the old one) in one operation, so the local swap goes connecting → awaiting_verify → activating →
 * done, and activating → done promotes the new row and retires the old one in one transaction. Nothing moves
 * messages and nothing writes a local note: the directory writes the system record into the home thread.
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline): each function takes the
 * StoreCore; a write runs as one queued transaction and emits after it commits.
 */
import type { SwapState } from '../../../../../shared/types/persistentAgents';
import { SWAP_BASE_GENERATION_KEY, swapBaseGenerationOf, type ConnectionRow } from '../rows';
import { a, mergeRemoteJson, type StoreCore } from './storeCore';
import { getConnectionRow, getSwapTarget, queueKeyForConnection } from './reads';

/** The reason a replace another computer won leaves on the swap. */
export const REPLACE_LOST_COPY = 'Another computer changed this agent first.';

/** Swap states a replace through the directory starts or resumes from (the old local steps included). */
export const THREADS_REPLACE_FROM: readonly SwapState[] = [
  'awaiting_verify', 'fencing', 'reconciling', 'revoking_remote', 'activating',
];

const isGeneration = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function raiseGenerationInTxn(core: StoreCore, agentId: string, generation: number, now: string): void {
  if (!isGeneration(generation)) return;
  core.stmt(
    `UPDATE persistent_agents SET relay_generation = MAX(COALESCE(relay_generation, 0), ?), updated_at = ? WHERE id = ?`,
  ).run(generation, now, agentId);
}

/** The swap target n moves to 'activating' (from any THREADS_REPLACE_FROM state). True when it is activating now. */
export function beginThreadsReplace(core: StoreCore, n: string): Promise<boolean> {
  return core.write(queueKeyForConnection(core, n), () => {
    const row = getConnectionRow(core, n);
    if (!row || row.swap_state === null || !(THREADS_REPLACE_FROM as readonly string[]).includes(row.swap_state)
      || row.connect_state !== null || row.state === 'revoked') {
      return { result: false, emits: [] };
    }
    if (row.swap_state === 'activating') return { result: true, emits: [] };
    core.stmt(`UPDATE persistent_agent_connections SET swap_state = 'activating', updated_at = ? WHERE id = ?`).run(core.iso(), n);
    return { result: true, emits: [a('connection', row.agent_id)] };
  });
}

/**
 * Why an activating swap target n waits (null clears it), kept in swap_error while the swap is pending (the switch
 * strip shows it; activating clears it). Only on a target still 'activating'.
 */
export function noteThreadsReplaceWaiting(core: StoreCore, n: string, note: string | null): Promise<boolean> {
  return core.write(queueKeyForConnection(core, n), () => {
    const row = getConnectionRow(core, n);
    if (!row || row.swap_state !== 'activating' || row.swap_error === note) return { result: false, emits: [] };
    core.stmt('UPDATE persistent_agent_connections SET swap_error = ?, updated_at = ? WHERE id = ?').run(note, core.iso(), n);
    return { result: true, emits: [a('connection', row.agent_id)] };
  });
}

/**
 * The directory accepted the replace: in ONE transaction the old current row is retired (no longer current,
 * revoked, its remote revoke done: the directory revokes it) before n is promoted (idx_pac_current), and the
 * agent takes the generation the operation completes with. Only from 'activating'.
 */
export function activateThreadsReplace(core: StoreCore, n: string, generation: number): Promise<boolean> {
  return core.write(queueKeyForConnection(core, n), () => {
    const now = core.iso();
    const row = getConnectionRow(core, n);
    if (!row || row.swap_state !== 'activating') return { result: false, emits: [] };
    core.stmt(
      `UPDATE persistent_agent_connections
          SET is_current = 0, replaced_at = ?, state = 'revoked',
              remote_revoke_state = CASE WHEN remote_revoke_state IN ('pending', 'gave_up') OR remote_revoke_state IS NULL
                                         THEN 'done' ELSE remote_revoke_state END,
              remote_revoke_next_at = NULL, updated_at = ?
        WHERE agent_id = ? AND is_current = 1 AND id != ?`,
    ).run(now, now, row.agent_id, n);
    core.stmt(
      `UPDATE persistent_agent_connections SET is_current = 1, swap_state = NULL, swap_error = NULL, updated_at = ?
        WHERE id = ? AND swap_state = 'activating'`,
    ).run(now, n);
    raiseGenerationInTxn(core, row.agent_id, generation, now);
    return { result: true, emits: [a('connection', row.agent_id), a('agents', row.agent_id)] };
  });
}

/** The directory reported a generation for this agent (an operation answer or a conflict): never lowered. */
export function recordAgentGeneration(core: StoreCore, agentId: string, generation: number): Promise<void> {
  return core.write(agentId, () => {
    raiseGenerationInTxn(core, agentId, generation, core.iso());
    return { result: undefined, emits: [a('agents', agentId)] };
  });
}

/**
 * The directory re-paired the connection under a new generation: the row is pending again with its pairing
 * facts cleared (a new pairing code was issued at `issuedAt`), and the agent takes the generation. The repair
 * was this machine's own (it named `fromGeneration`), so a swap target started under that generation moves to
 * the new one: this machine's own change never makes its own pending replace lose.
 */
export function recordThreadsRepair(
  core: StoreCore, connectionId: string, generation: number, issuedAt: string, fromGeneration: number | null = null,
): Promise<void> {
  return core.write(queueKeyForConnection(core, connectionId), () => {
    const now = core.iso();
    const row = getConnectionRow(core, connectionId);
    if (!row) return { result: undefined, emits: [] };
    core.stmt(
      `UPDATE persistent_agent_connections
          SET state = CASE WHEN state = 'revoked' THEN state ELSE 'pending' END, remote_json = ?, error_kind = NULL,
              last_error = NULL, updated_at = ?
        WHERE id = ?`,
    ).run(
      mergeRemoteJson(row.remote_json, { pairedClient: null, pairCalledAt: null, firstPickupAt: null, pairingIssuedAt: issuedAt }),
      now, connectionId,
    );
    raiseGenerationInTxn(core, row.agent_id, generation, now);
    const swap = getSwapTarget(core, row.agent_id);
    if (swap && fromGeneration !== null && isGeneration(generation) && swapBaseGenerationOf(swap) === fromGeneration) {
      core.stmt('UPDATE persistent_agent_connections SET remote_json = ?, updated_at = ? WHERE id = ?')
        .run(mergeRemoteJson(swap.remote_json, { [SWAP_BASE_GENERATION_KEY]: generation }), now, swap.id);
    }
    return { result: undefined, emits: [a('connection', row.agent_id)] };
  });
}

/**
 * Disconnects whose revoke goes through the directory (POST /agents/:id/disconnect) and is due: the agent's
 * current row (revoked here, remote revoke pending) of an agent the directory knows. Rows of agents never
 * registered, and connections the directory never took (a replace's losing candidate), keep the protocol-1
 * revoke.
 */
export function listRelayRevokesDue(core: StoreCore, nowIso: string): ConnectionRow[] {
  return core.stmt(
    `SELECT c.* FROM persistent_agent_connections c JOIN persistent_agents ag ON ag.id = c.agent_id
      WHERE c.remote_revoke_state = 'pending' AND c.is_current = 1 AND c.remote_id IS NOT NULL
        AND (c.remote_revoke_next_at IS NULL OR c.remote_revoke_next_at <= ?)
        AND ag.relay_generation IS NOT NULL AND ag.directory_state != 'local'
      ORDER BY c.updated_at ASC`,
  ).all(nowIso) as ConnectionRow[];
}
