/**
 * Swap transitions (all on the NEW row n; o = n.swap_from_connection_id). Each is a compare-and-set.
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline): each function takes the
 * StoreCore; a write runs as one queued transaction and emits after it commits.
 */
import type { SwapState } from '../../../../../shared/types/persistentAgents';
import { a, failSwapInTxn, threadEmit, type Emit, type StoreCore } from './storeCore';
import { getAgentRow, getConnectionRow, queueKeyForConnection } from './reads';
import { getThreadRow } from './threadReads';
import { insertLocalNoteInTxn } from './threadWrites';

/** Swap states every disconnect may cancel. */
export const ALL_SWAP_STATES: readonly SwapState[] = [
  'connecting', 'awaiting_verify', 'fencing', 'reconciling', 'revoking_remote', 'activating',
];

export async function markSwapState(core: StoreCore, n: string, from: SwapState, to: SwapState): Promise<boolean> {
  return core.write(queueKeyForConnection(core, n), () => {
    const row = getConnectionRow(core, n);
    if (!row) return { result: false, emits: [] };
    const r = core.stmt(
      'UPDATE persistent_agent_connections SET swap_state = ?, updated_at = ? WHERE id = ? AND swap_state = ?',
    ).run(to, core.iso(), n, from);
    return { result: r.changes === 1, emits: r.changes === 1 ? [a('connection', row.agent_id)] : [] };
  });
}

/** fencing → reconciling, bumping o's generation (settles of earlier claims become fenced). */
export async function fenceSwap(core: StoreCore, n: string): Promise<boolean> {
  return core.write(queueKeyForConnection(core, n), () => {
    const now = core.iso();
    const row = getConnectionRow(core, n);
    if (!row || row.swap_state !== 'fencing') return { result: false, emits: [] };
    if (row.swap_from_connection_id !== null) {
      core.stmt('UPDATE persistent_agent_connections SET generation = generation + 1, updated_at = ? WHERE id = ?')
        .run(now, row.swap_from_connection_id);
    }
    core.stmt(
      `UPDATE persistent_agent_connections SET swap_state = 'reconciling', updated_at = ? WHERE id = ? AND swap_state = 'fencing'`,
    ).run(now, n);
    return { result: true, emits: [a('connection', row.agent_id)] };
  });
}

/**
 * activating → done, in ONE transaction (statement order is load-bearing for idx_pac_current: o is
 * demoted before n is promoted), with a local note in the agent's home thread. Messages are not moved: the
 * agent's posts belong to its home thread, not to a connection.
 */
export async function activateSwap(core: StoreCore, n: string, names?: { from: string; to: string }): Promise<boolean> {
  return core.write(queueKeyForConnection(core, n), () => {
    const now = core.iso();
    const nrow = getConnectionRow(core, n);
    if (!nrow || nrow.swap_state !== 'activating') return { result: false, emits: [] };
    const agent = getAgentRow(core, nrow.agent_id);
    const o = nrow.swap_from_connection_id;
    const orow = o !== null ? getConnectionRow(core, o) : null;
    if (orow) {
      core.stmt(
        `UPDATE persistent_agent_connections SET is_current = 0, replaced_at = ?, state = 'revoked', updated_at = ?
          WHERE id = ? AND is_current = 1`,
      ).run(now, now, orow.id);
    }
    core.stmt(
      `UPDATE persistent_agent_connections SET is_current = 1, swap_state = NULL, swap_error = NULL, updated_at = ?
        WHERE id = ? AND swap_state = 'activating'`,
    ).run(now, n);
    const toName = names?.to ?? nrow.connector_id;
    const fromName = names?.from ?? orow?.connector_id ?? 'the previous connection';
    const noteId = insertLocalNoteInTxn(
      core, nrow.agent_id, n,
      `Switched to ${toName} (from ${fromName}). Branch prefix cf/${agent?.handle ?? ''}/ is unchanged.`,
      `swap:${n}`, now,
    );
    const thread = getThreadRow(core, nrow.agent_id);
    const emits: Emit[] = [a('connection', nrow.agent_id)];
    if (noteId !== null && thread) emits.push(threadEmit(thread, 'messages', [noteId]));
    return { result: true, emits };
  });
}

export async function failSwap(
  core: StoreCore,
  n: string,
  reason: string,
  opts: { revokeNew: boolean; fromStates: readonly SwapState[] },
): Promise<boolean> {
  return core.write(queueKeyForConnection(core, n), () => {
    const nrow = getConnectionRow(core, n);
    if (!nrow || nrow.swap_state === null || !(opts.fromStates as readonly string[]).includes(nrow.swap_state)) {
      return { result: false, emits: [] };
    }
    const ok = failSwapInTxn(core, nrow, reason, opts.revokeNew, core.iso());
    return { result: ok, emits: ok ? [a('connection', nrow.agent_id)] : [] };
  });
}
