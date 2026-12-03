/**
 * Swap transitions (all on the NEW row n; o = n.swap_from_connection_id). Each is a compare-and-set.
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline): each function takes the
 * StoreCore; a write runs as one queued transaction and emits after it commits.
 */
import type { SwapState } from '../../../../../shared/types/persistentAgents';
import { UNDELIVERABLE_COPY, a, th, failSwapInTxn, type StoreCore } from './storeCore';
import { getAgentRow, getConnectionRow, queueKeyForConnection } from './reads';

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
 * demoted before n is promoted). Afterwards no row on o is 'queued' or 'ambiguous': queued rows move to
 * n; for a Bridge o, ambiguous rows and on-bridge rows nobody picked up move to n as queued (o's relay
 * mailbox is being deleted, so re-sending is the only delivery path — a duplicate beats a loss); for a
 * native o, ambiguous rows are failed.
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
    if (orow) {
      core.stmt(
        `UPDATE persistent_agent_messages
            SET connection_id = ?, claim_generation = NULL, next_attempt_at = NULL, updated_at = ?
          WHERE connection_id = ? AND direction = 'out' AND send_state = 'queued'`,
      ).run(n, now, orow.id);
      if (orow.kind === 'bridge') {
        core.stmt(
          `UPDATE persistent_agent_messages
              SET connection_id = ?, send_state = 'queued', sent_at = NULL, remote_out_seq = NULL, remote_event_id = NULL,
                  claim_generation = NULL, next_attempt_at = NULL, send_attempts = 0, reconcile_attempts = 0, updated_at = ?
            WHERE connection_id = ? AND direction = 'out'
              AND (send_state = 'ambiguous' OR (send_state = 'on_bridge' AND picked_up_at IS NULL))`,
        ).run(n, now, orow.id);
      } else {
        core.stmt(
          `UPDATE persistent_agent_messages
              SET send_state = 'failed', last_error = ?, next_attempt_at = NULL, updated_at = ?
            WHERE connection_id = ? AND direction = 'out' AND send_state = 'ambiguous'`,
        ).run(UNDELIVERABLE_COPY, now, orow.id);
      }
    }
    const toName = names?.to ?? nrow.connector_id;
    const fromName = names?.from ?? orow?.connector_id ?? 'the previous connection';
    const noteId = core.newId();
    core.stmt(
      `INSERT INTO persistent_agent_messages (id, agent_id, connection_id, direction, author, kind, body,
         remote_event_id, created_at, updated_at)
       VALUES (?, ?, ?, 'local', 'local', 'system', ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    ).run(
      noteId, nrow.agent_id, n,
      `Switched to ${toName} (from ${fromName}). Branch prefix cf/${agent?.handle ?? ''}/ is unchanged.`,
      `swap:${n}`, now, now,
    );
    return {
      result: true,
      emits: [a('connection', nrow.agent_id), th(nrow.agent_id, 'messages', [noteId])],
    };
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
