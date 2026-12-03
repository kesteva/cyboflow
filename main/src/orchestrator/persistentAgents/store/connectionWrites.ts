/**
 * Connection rows: create/complete/abort, state, staleness, verify outcomes, repair, descriptor refresh,
 * remote patches, disconnect and the durable remote-revoke record.
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline): each function takes the
 * StoreCore; a write runs as one queued transaction and emits after it commits.
 */
import {
  VERIFIED_FLAGS,
  BRIDGE_STALE_AFTER_MS,
  isOneOf,
  type ConnectorCapabilities,
  type VerifiedFlag,
} from '../../../../../shared/types/persistentAgents';
import type {
  ConnectOutcome,
  RepairOutcome,
  VerifyOutcome,
} from '../../../services/persistentAgents/connectorContract';
import { AgentNotFoundError, AgentNotSendableError, ConnectionNotFoundError, SwapInProgressError } from '../errors';
import {
  PROBE_SENT_AT_KEY, SWAP_BASE_GENERATION_KEY, parseCapabilities, parseRemote, swapBaseGenerationOf, type ConnectionPatch,
  type NewConnectionRow,
} from '../rows';
import {
  GLOBAL_QUEUE,
  MAX_ERROR_CHARS,
  a,
  insertConnectionRow,
  mergeRemoteJson,
  failSwapInTxn,
  type StoreCore,
  type Emit,
} from './storeCore';
import { dropEmptyHomeThreadInTxn } from './threadWrites';
import { cut, intOrNull } from './sanitize';
import {
  getAgentRow,
  getConnectionRow,
  getCurrentConnection,
  getSwapTarget,
  requireConnection,
  queueKeyForConnection,
} from './reads';

/** At most one protocol-1 verification probe per connection in this window. */
export const PROBE_WINDOW_MS = 10 * 60_000;

export interface DisconnectAgentResult { connectionId: string; credentialId: string | null; lastReference: boolean }

export type RemoteRevokeRecord =
  | { ok: true }
  | { ok: false; error: string; nextAt: string | null; countAttempt?: boolean };

/** Observed flags whose chip row is still declared by `d` (an undeclared row's confirmation is dropped). */
function isFlagDeclared(flag: VerifiedFlag, d: ConnectorCapabilities): boolean {
  switch (flag) {
    case 'round-trip': return d.messaging === 'two-way';
    case 'delivery': return true;
    case 'activity': return d.activityStream;
    case 'usage': return d.usage;
    case 'control': return d.control.length > 0;
    case 'attachments': return d.attachments;
  }
}

/**
 * A swap target: inserted non-current with swap_state 'connecting'. For an agent the account directory knows,
 * the generation it holds now is recorded on the target (rows.swapBaseGenerationOf): the replace that installs
 * the target names it, so a change another computer made meanwhile makes the replace lose.
 */
export async function createPendingConnection(
  core: StoreCore,
  agentId: string,
  conn: NewConnectionRow,
): Promise<{ connectionId: string }> {
  const connectionId = core.newId();
  return core.write(agentId, () => {
    const now = core.iso();
    const agent = getAgentRow(core, agentId);
    if (!agent) throw new AgentNotFoundError(agentId);
    if (agent.archived_at !== null) throw new AgentNotSendableError('archived');
    if (getSwapTarget(core, agentId)) throw new SwapInProgressError(agentId);
    const current = getCurrentConnection(core, agentId);
    if (!current) throw new AgentNotSendableError('no_connection');
    // A new switch supersedes the error of an earlier aborted one.
    core.stmt(
      `UPDATE persistent_agent_connections SET swap_error = NULL, updated_at = ?
        WHERE agent_id = ? AND swap_error IS NOT NULL`,
    ).run(now, agentId);
    insertConnectionRow(core, connectionId, agentId, conn, now, { isCurrent: 0, swapState: 'connecting', swapFrom: current.id });
    if (typeof agent.relay_generation === 'number' && (agent.directory_state ?? 'local') !== 'local') {
      core.stmt('UPDATE persistent_agent_connections SET remote_json = ? WHERE id = ?')
        .run(mergeRemoteJson(null, { [SWAP_BASE_GENERATION_KEY]: agent.relay_generation }), connectionId);
    }
    return { result: { connectionId }, emits: [a('connection', agentId)] };
  });
}

export async function completeConnectionCreate(
  core: StoreCore,
  connectionId: string,
  o: ConnectOutcome,
): Promise<void> {
  return core.write(queueKeyForConnection(core, connectionId), () => {
    const now = core.iso();
    const row = requireConnection(core, connectionId);
    // A swap target keeps the generation it was started under (createPendingConnection).
    const base = swapBaseGenerationOf(row);
    const remoteJson = JSON.stringify({
      ...o.remote, remoteId: o.remoteId, transport: o.transport, ...(base !== null ? { [SWAP_BASE_GENERATION_KEY]: base } : {}),
    });
    // A row cancelled while its remote create was outstanding is already 'revoked': the remote object
    // that now exists is queued for revoke in the same statement, so it is never orphaned.
    const r = core.stmt(
      `UPDATE persistent_agent_connections
          SET connect_state = NULL, remote_id = ?, remote_json = ?, transport = ?, inbound_cursor = ?,
              relay_epoch = ?, verify_json = ?,
              swap_state = CASE WHEN swap_state = 'connecting' THEN 'awaiting_verify' ELSE swap_state END,
              remote_revoke_state = CASE WHEN state = 'revoked' AND remote_revoke_state IS NULL
                                         THEN 'pending' ELSE remote_revoke_state END,
              remote_revoke_next_at = CASE WHEN state = 'revoked' AND remote_revoke_state IS NULL
                                           THEN ? ELSE remote_revoke_next_at END,
              updated_at = ?
        WHERE id = ? AND connect_state = 'creating_remote'`,
    ).run(
      o.remoteId, remoteJson, o.transport, o.inboundCursor, o.relayEpoch, JSON.stringify(o.facts ?? []),
      now, now, connectionId,
    );
    if (r.changes !== 1) throw new ConnectionNotFoundError(connectionId);
    return { result: undefined, emits: [a('connection', row.agent_id)] };
  });
}

export async function abortConnectionCreate(
  core: StoreCore,
  connectionId: string,
  reason: string,
): Promise<{ agentDeleted: boolean }> {
  return core.write<{ agentDeleted: boolean }>(queueKeyForConnection(core, connectionId), () => {
    const now = core.iso();
    const row = getConnectionRow(core, connectionId);
    if (!row) return { result: { agentDeleted: false }, emits: [] };
    const count = (sql: string, ...p: unknown[]): number => (core.stmt(sql).get(...p) as { n: number }).n;
    const connMessages = count('SELECT COUNT(*) AS n FROM persistent_agent_thread_messages WHERE legacy_connection_id = ?', connectionId);
    const agentMessages = count('SELECT COUNT(*) AS n FROM persistent_agent_thread_messages WHERE thread_id = ?', row.agent_id);
    const others = count('SELECT COUNT(*) AS n FROM persistent_agent_connections WHERE agent_id = ? AND id != ?', row.agent_id, connectionId);
    if (row.is_current === 1 && others === 0 && agentMessages === 0) {
      core.stmt('DELETE FROM persistent_agents WHERE id = ?').run(row.agent_id);
      dropEmptyHomeThreadInTxn(core, row.agent_id);
      return { result: { agentDeleted: true }, emits: [a('agents', row.agent_id)] };
    }
    if (connMessages === 0) {
      core.stmt('DELETE FROM persistent_agent_connections WHERE id = ?').run(connectionId);
      if (row.swap_from_connection_id !== null) {
        core.stmt('UPDATE persistent_agent_connections SET swap_error = ?, updated_at = ? WHERE id = ?')
          .run(cut(reason, MAX_ERROR_CHARS), now, row.swap_from_connection_id);
      }
    } else {
      core.stmt(
        `UPDATE persistent_agent_connections
            SET state = 'revoked', is_current = 0, swap_state = NULL, swap_error = ?, connect_state = NULL, updated_at = ?
          WHERE id = ?`,
      ).run(cut(reason, MAX_ERROR_CHARS), now, connectionId);
    }
    return { result: { agentDeleted: false }, emits: [a('connection', row.agent_id)] };
  });
}

/**
 * Dynamic SET from the present patch keys only (fixed column whitelist; values bound). A swap target
 * that turns revoked/auth_failed before it verified fails its swap in the same transaction.
 */
export async function setConnectionState(core: StoreCore, connectionId: string, patch: ConnectionPatch): Promise<void> {
  return core.write(queueKeyForConnection(core, connectionId), () => {
    const now = core.iso();
    const conn = requireConnection(core, connectionId);
    const sets: string[] = [];
    const values: unknown[] = [];
    const set = (col: string, v: unknown): void => { sets.push(`${col} = ?`); values.push(v); };
    if (patch.state !== undefined) set('state', patch.state);
    if (patch.errorKind !== undefined) set('error_kind', cut(patch.errorKind, 64));
    if (patch.lastError !== undefined) set('last_error', cut(patch.lastError, MAX_ERROR_CHARS));
    if (patch.rateLimitedUntil !== undefined) set('rate_limited_until', patch.rateLimitedUntil);
    if (patch.authRetryAt !== undefined) set('auth_retry_at', patch.authRetryAt);
    if (patch.remoteStatus !== undefined) {
      set('remote_status_json', patch.remoteStatus === null ? null : JSON.stringify({ status: patch.remoteStatus, at: now }));
    }
    const emits: Emit[] = [];
    if (sets.length > 0) {
      set('updated_at', now);
      core.stmt(`UPDATE persistent_agent_connections SET ${sets.join(', ')} WHERE id = ?`).run(...values, connectionId);
    }
    if (patch.state === 'auth_failed' && patch.credentialStateIfAuth !== undefined && conn.credential_id !== null) {
      core.stmt('UPDATE vendor_credentials SET state = ?, last_error = ?, updated_at = ? WHERE id = ?')
        .run(patch.credentialStateIfAuth, cut(patch.lastError ?? null, MAX_ERROR_CHARS), now, conn.credential_id);
      emits.push(a('credentials', null));
    }
    if ((patch.state === 'revoked' || patch.state === 'auth_failed')
      && (conn.swap_state === 'connecting' || conn.swap_state === 'awaiting_verify')) {
      const fresh = requireConnection(core, connectionId);
      failSwapInTxn(core, fresh, 'New connection failed before verifying', true, now);
    }
    emits.push(a('connection', conn.agent_id));
    return { result: undefined, emits };
  });
}

/** Bridge connections verified with no inbound evidence for > 24 h become 'stale' (persisted). */
export async function markStale(core: StoreCore, nowDate: Date): Promise<string[]> {
  return core.write(GLOBAL_QUEUE, () => {
    const cutoff = new Date(nowDate.getTime() - BRIDGE_STALE_AFTER_MS).toISOString();
    const rows = core.stmt(
      `UPDATE persistent_agent_connections SET state = 'stale', updated_at = ?
        WHERE kind = 'bridge' AND state = 'verified'
          AND COALESCE(last_seen_at, verified_at, created_at) < ?
      RETURNING id, agent_id`,
    ).all(nowDate.toISOString(), cutoff) as Array<{ id: string; agent_id: string }>;
    return {
      result: rows.map((r) => r.id),
      emits: rows.map((r) => a('connection', r.agent_id)),
    };
  });
}

/** A connection-verification probe the caller is to send over protocol 1 (its envelope id and text). */
export interface ProtocolOneProbe { messageId: string; body: string }

/**
 * Store a verify outcome (facts, remote patch, observed flags). When the connector asks for a probe and the
 * connection is this machine's own Bridge connection that is not bound to agent threads yet, and no probe went to
 * it in the last PROBE_WINDOW_MS, the probe is returned for the caller to send over protocol 1 (its envelope
 * becomes the pickup that, with a reply, is the round-trip evidence: a replace target, a local swap target, or the
 * first connection of an agent the directory does not know yet). A bound connection is probed through the
 * account directory instead (POST /agents/:id/probe), so none is returned for it. The window is recorded on the
 * connection in the same transaction (PROBE_SENT_AT_KEY); clearProbeWindow releases it when the send failed.
 */
export async function applyVerifyOutcome(
  core: StoreCore,
  connectionId: string,
  v: VerifyOutcome,
): Promise<{ probe: ProtocolOneProbe | null }> {
  return core.write(queueKeyForConnection(core, connectionId), () => {
    const now = core.iso();
    const conn = requireConnection(core, connectionId);
    const caps = parseCapabilities(conn.capabilities_json);
    for (const f of v.observed ?? []) {
      if (isOneOf(VERIFIED_FLAGS, f) && caps.observed[f] === undefined) caps.observed[f] = now;
    }
    let probe: ProtocolOneProbe | null = null;
    const remote = parseRemote(conn.remote_json);
    if (v.probe && typeof v.probe.body === 'string' && v.probe.body !== '' && conn.kind === 'bridge'
      && conn.state !== 'revoked' && conn.connect_state === null && conn.remote_id !== null
      && remote.directoryMirror !== true && (conn.bind_state ?? 'unbound') === 'unbound') {
      const sentAt = remote[PROBE_SENT_AT_KEY];
      const last = typeof sentAt === 'string' ? Date.parse(sentAt) : Number.NaN;
      if (!Number.isFinite(last) || core.now().getTime() - last >= PROBE_WINDOW_MS) {
        probe = { messageId: `probe:${core.newId()}`, body: v.probe.body };
      }
    }
    const remoteJson = mergeRemoteJson(
      mergeRemoteJson(conn.remote_json, v.remotePatch),
      probe ? { [PROBE_SENT_AT_KEY]: now } : undefined,
    );
    core.stmt(
      `UPDATE persistent_agent_connections SET remote_json = ?, verify_json = ?, capabilities_json = ?, updated_at = ?
        WHERE id = ?`,
    ).run(remoteJson, JSON.stringify(v.facts ?? []), JSON.stringify(caps), now, connectionId);
    return { result: { probe }, emits: [a('connection', conn.agent_id)] };
  });
}

/** The protocol-1 probe could not be sent: the next verify may send one at once. */
export async function clearProbeWindow(core: StoreCore, connectionId: string): Promise<void> {
  return core.write(queueKeyForConnection(core, connectionId), () => {
    const conn = getConnectionRow(core, connectionId);
    if (!conn || typeof parseRemote(conn.remote_json)[PROBE_SENT_AT_KEY] !== 'string') return { result: undefined, emits: [] };
    core.stmt('UPDATE persistent_agent_connections SET remote_json = ?, updated_at = ? WHERE id = ?')
      .run(mergeRemoteJson(conn.remote_json, { [PROBE_SENT_AT_KEY]: null }), core.iso(), connectionId);
    return { result: undefined, emits: [] };
  });
}

/** New pairing: back to 'pending'; verified_at and observed flags are kept. */
export async function applyRepair(core: StoreCore, connectionId: string, r: RepairOutcome): Promise<void> {
  return core.write(queueKeyForConnection(core, connectionId), () => {
    const now = core.iso();
    const conn = requireConnection(core, connectionId);
    core.stmt(
      `UPDATE persistent_agent_connections
          SET state = 'pending', remote_json = ?, relay_epoch = COALESCE(?, relay_epoch),
              inbound_cursor = COALESCE(?, inbound_cursor), error_kind = NULL, last_error = NULL, updated_at = ?
        WHERE id = ?`,
    ).run(
      mergeRemoteJson(conn.remote_json, r.remotePatch), intOrNull(r.relayEpoch),
      typeof r.inboundCursor === 'string' ? r.inboundCursor : null, now, connectionId,
    );
    return { result: undefined, emits: [a('connection', conn.agent_id)] };
  });
}

/** A registered connector advanced its version: new descriptor; confirmations of undeclared rows dropped. */
export async function refreshDescriptor(
  core: StoreCore,
  connectionId: string,
  descriptor: ConnectorCapabilities,
  version: number,
): Promise<void> {
  return core.write(queueKeyForConnection(core, connectionId), () => {
    const conn = getConnectionRow(core, connectionId);
    if (!conn || version <= conn.connector_version) return { result: undefined, emits: [] };
    const caps = parseCapabilities(conn.capabilities_json, descriptor);
    const observed: Partial<Record<VerifiedFlag, string>> = {};
    for (const [f, at] of Object.entries(caps.observed) as Array<[VerifiedFlag, string]>) {
      if (isFlagDeclared(f, descriptor)) observed[f] = at;
    }
    core.stmt(
      `UPDATE persistent_agent_connections SET connector_version = ?, capabilities_json = ?, updated_at = ? WHERE id = ?`,
    ).run(version, JSON.stringify({ descriptor, descriptorVersion: version, observed }), core.iso(), connectionId);
    return { result: undefined, emits: [a('connection', conn.agent_id)] };
  });
}

/** Out-of-band non-secret remote_json merge (a null value stores null). */
export async function patchRemote(
  core: StoreCore,
  connectionId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  return core.write(queueKeyForConnection(core, connectionId), () => {
    const conn = requireConnection(core, connectionId);
    const merged = mergeRemoteJson(conn.remote_json, patch);
    if (merged === conn.remote_json) return { result: undefined, emits: [] };
    core.stmt('UPDATE persistent_agent_connections SET remote_json = ?, updated_at = ? WHERE id = ?')
      .run(merged, core.iso(), connectionId);
    return { result: undefined, emits: [a('connection', conn.agent_id)] };
  });
}

export async function beginRemoteRevoke(core: StoreCore, connectionId: string, nextAt: string): Promise<void> {
  return core.write(queueKeyForConnection(core, connectionId), () => {
    const row = getConnectionRow(core, connectionId);
    if (!row) return { result: undefined, emits: [] };
    const r = core.stmt(
      `UPDATE persistent_agent_connections SET remote_revoke_state = 'pending', remote_revoke_next_at = ?, updated_at = ?
        WHERE id = ? AND remote_revoke_state IS NULL`,
    ).run(nextAt, core.iso(), connectionId);
    return { result: undefined, emits: r.changes === 1 ? [a('connection', row.agent_id)] : [] };
  });
}

/** ok → done. Failure: attempts+1 (unless countAttempt === false); nextAt null → gave_up. Never regresses 'done'. */
export async function recordRemoteRevoke(core: StoreCore, connectionId: string, r: RemoteRevokeRecord): Promise<void> {
  return core.write(queueKeyForConnection(core, connectionId), () => {
    const now = core.iso();
    const row = getConnectionRow(core, connectionId);
    if (!row) return { result: undefined, emits: [] };
    if (r.ok) {
      core.stmt(
        `UPDATE persistent_agent_connections
            SET remote_revoke_state = 'done', remote_revoke_error = NULL, remote_revoke_next_at = NULL, updated_at = ?
          WHERE id = ?`,
      ).run(now, connectionId);
    } else {
      core.stmt(
        `UPDATE persistent_agent_connections
            SET remote_revoke_attempts = remote_revoke_attempts + ?, remote_revoke_error = ?,
                remote_revoke_next_at = ?, remote_revoke_state = CASE WHEN ? IS NULL THEN 'gave_up' ELSE 'pending' END,
                updated_at = ?
          WHERE id = ? AND (remote_revoke_state IS NULL OR remote_revoke_state != 'done')`,
      ).run(r.countAttempt === false ? 0 : 1, cut(r.error, MAX_ERROR_CHARS), r.nextAt, r.nextAt, now, connectionId);
    }
    return { result: undefined, emits: [a('connection', row.agent_id)] };
  });
}

/**
 * Current connection → revoked (+ remote revoke pending); an in-progress swap fails. Queued outbound stays queued.
 * A connection whose remote create is still outstanding keeps remote_revoke_state NULL: the remote object
 * appears a moment later and completeConnectionCreate queues its revoke (otherwise it would be orphaned).
 */
export async function disconnectAgent(core: StoreCore, agentId: string): Promise<DisconnectAgentResult> {
  return core.write(agentId, () => {
    const now = core.iso();
    if (!getAgentRow(core, agentId)) throw new AgentNotFoundError(agentId);
    const cur = getCurrentConnection(core, agentId);
    if (!cur) throw new AgentNotSendableError('no_connection');
    core.stmt(
      `UPDATE persistent_agent_connections
          SET state = 'revoked',
              remote_revoke_state = CASE WHEN remote_revoke_state IS NOT NULL THEN remote_revoke_state
                                         WHEN connect_state = 'creating_remote' THEN NULL
                                         WHEN remote_id IS NULL THEN 'done' ELSE 'pending' END,
              remote_revoke_next_at = CASE WHEN remote_revoke_state IS NOT NULL THEN remote_revoke_next_at
                                           WHEN connect_state = 'creating_remote' THEN NULL ELSE ? END,
              updated_at = ?
        WHERE id = ?`,
    ).run(now, now, cur.id);
    const swap = getSwapTarget(core, agentId);
    if (swap) failSwapInTxn(core, swap, 'Disconnected', true, now);
    let lastReference = false;
    if (cur.credential_id !== null) {
      const other = core.stmt(
        `SELECT 1 FROM persistent_agent_connections c JOIN persistent_agents a ON a.id = c.agent_id
          WHERE c.credential_id = ? AND c.id != ? AND a.archived_at IS NULL AND c.state != 'revoked' LIMIT 1`,
      ).get(cur.credential_id, cur.id);
      lastReference = other === undefined;
    }
    return {
      result: { connectionId: cur.id, credentialId: cur.credential_id, lastReference },
      emits: [a('connection', agentId)],
    };
  });
}
