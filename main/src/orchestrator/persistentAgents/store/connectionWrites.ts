/**
 * Connection rows: create/complete/abort, state, staleness, descriptor refresh, remote patches, and the boot
 * cleanup of what an older build left (a swap target, a retired connection it was still revoking).
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline): each function takes the
 * StoreCore; a write runs as one queued transaction and emits after it commits.
 */
import {
  BRIDGE_STALE_AFTER_MS,
  type ConnectorCapabilities,
  type VerifiedFlag,
} from '../../../../../shared/types/persistentAgents';
import type { ConnectOutcome } from '../../../services/persistentAgents/connectorContract';
import { ConnectionNotFoundError } from '../errors';
import { parseCapabilities, type ConnectionPatch } from '../rows';
import {
  GLOBAL_QUEUE,
  MAX_ERROR_CHARS,
  a,
  mergeRemoteJson,
  type StoreCore,
  type Emit,
} from './storeCore';
import { dropEmptyHomeThreadInTxn } from './threadWrites';
import { cut } from './sanitize';
import { getConnectionRow, requireConnection, queueKeyForConnection } from './reads';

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

export async function completeConnectionCreate(
  core: StoreCore,
  connectionId: string,
  o: ConnectOutcome,
): Promise<void> {
  return core.write(queueKeyForConnection(core, connectionId), () => {
    const now = core.iso();
    const row = requireConnection(core, connectionId);
    const r = core.stmt(
      `UPDATE persistent_agent_connections
          SET connect_state = NULL, remote_id = ?, remote_json = ?, transport = ?, inbound_cursor = ?,
              relay_epoch = ?, verify_json = ?, updated_at = ?
        WHERE id = ? AND connect_state = 'creating_remote'`,
    ).run(
      o.remoteId, remoteJsonOf(o), o.transport, o.inboundCursor, o.relayEpoch, JSON.stringify(o.facts ?? []),
      now, connectionId,
    );
    if (r.changes !== 1) throw new ConnectionNotFoundError(connectionId);
    return { result: undefined, emits: [a('connection', row.agent_id)] };
  });
}

/** The remote_json a connection is created with: the connector's non-secret record plus its remote id and transport. */
export function remoteJsonOf(o: ConnectOutcome): string {
  return JSON.stringify({ ...o.remote, remoteId: o.remoteId, transport: o.transport });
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

/** Dynamic SET from the present patch keys only (fixed column whitelist; values bound). */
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

/**
 * A retired connection an older build was still revoking (boot cleanup; nothing retries a revoke now): 'done' once
 * the boot's one revoke succeeded, else 'gave_up' (the agent card says so and points to the Devices page). Only on a
 * non-current row still 'pending'.
 */
export async function settleLeftoverRevoke(core: StoreCore, connectionId: string, revoked: boolean): Promise<boolean> {
  return core.write(queueKeyForConnection(core, connectionId), () => {
    const row = getConnectionRow(core, connectionId);
    if (!row || row.is_current === 1 || row.remote_revoke_state !== 'pending') return { result: false, emits: [] };
    core.stmt(
      `UPDATE persistent_agent_connections
          SET remote_revoke_state = ?, remote_revoke_next_at = NULL, updated_at = ?
        WHERE id = ?`,
    ).run(revoked ? 'done' : 'gave_up', core.iso(), connectionId);
    return { result: true, emits: [a('connection', row.agent_id)] };
  });
}

/**
 * A swap target an older build left (a reconnect is now one inline replace; boot cleanup): removed, or, when thread
 * messages still name it, kept as a retired revoked row.
 */
export async function discardSwapTarget(core: StoreCore, connectionId: string): Promise<boolean> {
  return core.write(queueKeyForConnection(core, connectionId), () => {
    const row = getConnectionRow(core, connectionId);
    if (!row || row.swap_state === null) return { result: false, emits: [] };
    const used = core.stmt('SELECT 1 FROM persistent_agent_thread_messages WHERE legacy_connection_id = ? LIMIT 1').get(connectionId);
    if (used === undefined) {
      core.stmt('DELETE FROM persistent_agent_connections WHERE id = ?').run(connectionId);
    } else {
      core.stmt(
        `UPDATE persistent_agent_connections
            SET is_current = 0, swap_state = NULL, swap_error = NULL, state = 'revoked', remote_revoke_state = 'done',
                remote_revoke_next_at = NULL, updated_at = ?
          WHERE id = ?`,
      ).run(core.iso(), connectionId);
    }
    return { result: true, emits: [a('connection', row.agent_id)] };
  });
}
