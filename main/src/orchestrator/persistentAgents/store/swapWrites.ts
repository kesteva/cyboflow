/**
 * Swap transitions (all on the NEW row n; o = n.swap_from_connection_id). Each is a compare-and-set.
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline): each function takes the
 * StoreCore; a write runs as one queued transaction and emits after it commits.
 */
import { THREAD_BAND_LEGACY, type SwapState } from '../../../../../shared/types/persistentAgents';
import type { ThreadMessageRow } from '../rows';
import { settleUnresolvedLegacySendInTxn } from './cutoverWrites';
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

/**
 * activating → done, in ONE transaction (statement order is load-bearing for idx_pac_current: o is
 * demoted before n is promoted), with a local note in the agent's home thread.
 *
 * The agent's posts belong to its home thread, not to a connection, so nothing is moved, with one exception: an
 * old Bridge connection that was never bound to agent threads had its protocol-1 mailbox deleted by the revoke that
 * precedes this step, taking with it every pre-thread send it still held for the vendor. Its pre-thread sends that
 * nobody picked up (on the bridge or sent, with no pickup) or whose outcome was unknown (ambiguous) are therefore
 * settled by the cut-over's in-flight rule: re-posted to the home thread under their old id when younger than the
 * mailbox's retention, else shown failed with Resend (settleUnresolvedLegacySendInTxn). A row a cut-over import
 * already matched (it carries a record id) is the relay's to deliver and is left alone.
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
    const settled: string[] = [];
    if (orow && orow.kind === 'bridge' && (orow.bind_state ?? 'unbound') === 'unbound') {
      const stranded = core.stmt(
        `SELECT * FROM persistent_agent_thread_messages
          WHERE legacy_connection_id = ? AND band = ${THREAD_BAND_LEGACY} AND legacy_direction = 'out' AND is_probe = 0
            AND record_id IS NULL
            AND (legacy_send_state = 'ambiguous'
                 OR (legacy_send_state IN ('on_bridge', 'sent') AND legacy_picked_up_at IS NULL))
          ORDER BY order_key ASC`,
      ).all(orow.id) as ThreadMessageRow[];
      for (const row of stranded) {
        settleUnresolvedLegacySendInTxn(core, row, now);
        settled.push(row.id);
      }
    }
    const toName = names?.to ?? nrow.connector_id;
    const fromName = names?.from ?? orow?.connector_id ?? 'the previous connection';
    const noteId = insertLocalNoteInTxn(
      core, nrow.agent_id, n,
      `Switched to ${toName} (from ${fromName}). Branch prefix cf/${agent?.handle ?? ''}/ is unchanged.`,
      `swap:${n}`, now,
    );
    const thread = getThreadRow(core, nrow.agent_id);
    const emits: Emit[] = [a('connection', nrow.agent_id)];
    const touched = noteId !== null ? [...settled, noteId] : settled;
    if (touched.length > 0 && thread) emits.push(threadEmit(thread, 'messages', touched));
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
