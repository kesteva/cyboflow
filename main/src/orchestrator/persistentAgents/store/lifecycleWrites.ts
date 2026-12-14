/**
 * Connection lifecycle through the account directory's operations (replace, register over a new connection,
 * repair, disconnect): the local side of each, written once the directory accepted it, and the agent's directory
 * generation every one of them is a compare-and-set on. Nothing here is written before the directory answered:
 * these rows are a cache of the directory.
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline): each function takes the
 * StoreCore; a write runs as one queued transaction and emits after it commits.
 */
import { THREADS_BIND_STATES, type ThreadsBindState } from '../../../../../shared/types/relayProtocol';
import { isOneOf } from '../../../../../shared/types/persistentAgents';
import type { ConnectOutcome } from '../../../services/persistentAgents/connectorContract';
import { AgentNotFoundError } from '../errors';
import type { ConnectionRow, NewConnectionRow } from '../rows';
import { a, insertConnectionRow, mergeRemoteJson, type StoreCore } from './storeCore';
import { getAgentRow, getConnectionRow, getCurrentConnection, queueKeyForConnection } from './reads';
import { remoteJsonOf } from './connectionWrites';

export interface DisconnectAgentResult { connectionId: string; credentialId: string | null; lastReference: boolean }

const isGeneration = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

const BIND_RANK: Record<ThreadsBindState, number> = { unbound: 0, importing: 1, bound: 2 };

function raiseGenerationInTxn(core: StoreCore, agentId: string, generation: number | null, now: string): void {
  if (!isGeneration(generation)) return;
  core.stmt(
    `UPDATE persistent_agents SET relay_generation = MAX(COALESCE(relay_generation, 0), ?), updated_at = ? WHERE id = ?`,
  ).run(generation, now, agentId);
}

/**
 * The directory took a connection this machine just created as the agent's connection (a replace, or the
 * registration of an agent the directory did not know yet): in ONE transaction every other current row is retired
 * (no longer current, revoked; the directory revokes it) before the new one becomes current (idx_pac_current), and
 * the agent takes `generation`. When the feed already brought a row for that relay connection (a mirror), that row
 * becomes current and takes this machine's record of it; otherwise a row with id `connectionId` is inserted.
 * Returns the id of the agent's current row.
 */
export function installConnection(
  core: StoreCore,
  agentId: string,
  input: {
    connectionId: string; row: NewConnectionRow; outcome: ConnectOutcome; generation: number | null;
    bindState: ThreadsBindState | null;
  },
): Promise<{ connectionId: string }> {
  return core.write(agentId, () => {
    const now = core.iso();
    if (!getAgentRow(core, agentId)) throw new AgentNotFoundError(agentId);
    const { outcome } = input;
    const known = core.stmt(
      `SELECT * FROM persistent_agent_connections WHERE agent_id = ? AND remote_id = ? ORDER BY created_at DESC LIMIT 1`,
    ).get(agentId, outcome.remoteId) as ConnectionRow | undefined;
    const id = known?.id ?? input.connectionId;
    core.stmt(
      `UPDATE persistent_agent_connections
          SET is_current = 0, replaced_at = COALESCE(replaced_at, ?), state = 'revoked', swap_state = NULL,
              remote_revoke_state = 'done', remote_revoke_next_at = NULL, updated_at = ?
        WHERE agent_id = ? AND is_current = 1 AND id != ?`,
    ).run(now, now, agentId, id);
    if (!known) insertConnectionRow(core, id, agentId, input.row, now, { isCurrent: 1 });
    const prev: ThreadsBindState = known && isOneOf(THREADS_BIND_STATES, known.bind_state) ? known.bind_state : 'unbound';
    const bind = input.bindState !== null && BIND_RANK[input.bindState] > BIND_RANK[prev] ? input.bindState : known?.bind_state ?? null;
    core.stmt(
      `UPDATE persistent_agent_connections
          SET is_current = 1, connect_state = NULL, swap_state = NULL, swap_error = NULL, remote_id = ?, remote_json = ?,
              transport = ?, inbound_cursor = ?, relay_epoch = ?, verify_json = ?, bind_state = ?, updated_at = ?
        WHERE id = ?`,
    ).run(
      outcome.remoteId, remoteJsonOf(outcome), outcome.transport, outcome.inboundCursor, outcome.relayEpoch,
      JSON.stringify(outcome.facts ?? []), bind, now, id,
    );
    raiseGenerationInTxn(core, agentId, input.generation, now);
    return { result: { connectionId: id }, emits: [a('connection', agentId), a('agents', agentId)] };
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
 * The directory re-paired the connection under a new generation (its answer): the row is pending again, unverified,
 * with the previous pairing's facts cleared as the directory clears them (its last vendor call included: the
 * checklist's "first call" is a call made with the new pairing), and the agent takes the generation.
 */
export function recordThreadsRepair(core: StoreCore, connectionId: string, generation: number): Promise<void> {
  return core.write(queueKeyForConnection(core, connectionId), () => {
    const now = core.iso();
    const row = getConnectionRow(core, connectionId);
    if (!row) return { result: undefined, emits: [] };
    core.stmt(
      `UPDATE persistent_agent_connections
          SET state = CASE WHEN state = 'revoked' THEN state ELSE 'pending' END, verified_at = NULL, last_seen_at = NULL,
              remote_json = ?, error_kind = NULL, last_error = NULL, updated_at = ?
        WHERE id = ?`,
    ).run(
      mergeRemoteJson(row.remote_json, { pairedClient: null, pairCalledAt: null, lastPickupAt: null, lastVendorCallAt: null }),
      now, connectionId,
    );
    raiseGenerationInTxn(core, row.agent_id, generation, now);
    return { result: undefined, emits: [a('connection', row.agent_id)] };
  });
}

/**
 * The agent's current connection `connectionId` was disconnected remotely (the directory accepted the disconnect or
 * reported it already done, or the v1 revoke of a connection it never took answered): revoked here, its remote
 * revoke done, and the agent takes `generation` when one was reported. A current row that changed meanwhile is left
 * alone (the feed brings what happened). Also says whether this was the last live use of its credential.
 */
export function recordDisconnected(
  core: StoreCore, agentId: string, connectionId: string, generation: number | null,
): Promise<DisconnectAgentResult> {
  return core.write(agentId, () => {
    const now = core.iso();
    if (!getAgentRow(core, agentId)) throw new AgentNotFoundError(agentId);
    const cur = getCurrentConnection(core, agentId);
    if (cur && cur.id === connectionId) {
      core.stmt(
        `UPDATE persistent_agent_connections
            SET state = 'revoked', remote_revoke_state = 'done', remote_revoke_next_at = NULL, remote_revoke_error = NULL,
                remote_json = ?, updated_at = ?
          WHERE id = ?`,
      ).run(mergeRemoteJson(cur.remote_json, { relayState: 'revoked' }), now, cur.id);
    }
    raiseGenerationInTxn(core, agentId, generation, now);
    const credentialId = cur?.id === connectionId ? cur.credential_id : null;
    let lastReference = false;
    if (credentialId !== null) {
      const other = core.stmt(
        `SELECT 1 FROM persistent_agent_connections c JOIN persistent_agents a ON a.id = c.agent_id
          WHERE c.credential_id = ? AND c.id != ? AND a.archived_at IS NULL AND c.state != 'revoked' LIMIT 1`,
      ).get(credentialId, connectionId);
      lastReference = other === undefined;
    }
    return { result: { connectionId, credentialId, lastReference }, emits: [a('connection', agentId), a('agents', agentId)] };
  });
}
