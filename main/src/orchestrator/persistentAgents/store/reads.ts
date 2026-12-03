/**
 * Every read of the persistent-agents tables: synchronous, unqueued, no writes.
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline): each function takes the
 * StoreCore; a write runs as one queued transaction and emits after it commits.
 */
import { REVOKE_SURFACE_AFTER, THREAD_BAND_LEGACY } from '../../../../../shared/types/persistentAgents';
import { ConnectionNotFoundError } from '../errors';
import type { AgentRow, ConnectionRow, CredentialRow, EventRow, UsageRow } from '../rows';
import { GLOBAL_QUEUE, type StoreCore } from './storeCore';

export interface AgentConnectionsData {
  current: ConnectionRow | null;
  swap: ConnectionRow | null;
  retired: ConnectionRow[];
  lastSwitchError: string | null;
}

export interface AgentListData {
  agents: AgentRow[];
  connections: Map<string, AgentConnectionsData>;
  unread: Map<string, number>;
  lastMessageAt: Map<string, string>;
  credentials: Map<string, CredentialRow>;
}

export interface CredentialReferenceRow { credential_id: string; connection_id: string; agent_id: string; display_name: string }


/** A pre-cut-over row of a home thread that is unread here (unread on those rows stays local). */
const LEGACY_UNREAD_PREDICATE = `band = ${THREAD_BAND_LEGACY} AND legacy_direction = 'in' AND read_at IS NULL
  AND legacy_author = 'agent' AND legacy_kind IN ('text', 'delivery_report')`;

/**
 * An agent's unread count: its home thread's account-level unread (sequenced records, as the relay reports
 * it) plus its pre-cut-over rows nobody read on this machine.
 */
export function homeThreadUnread(core: StoreCore, agentId: string): number {
  const t = core.stmt('SELECT unread_count FROM persistent_agent_threads WHERE id = ?').get(agentId) as { unread_count: number } | undefined;
  const legacy = (core.stmt(
    `SELECT COUNT(*) AS n FROM persistent_agent_thread_messages WHERE thread_id = ? AND ${LEGACY_UNREAD_PREDICATE}`,
  ).get(agentId) as { n: number }).n;
  return (t?.unread_count ?? 0) + legacy;
}

/** The write-queue key of a connection: its agent, else the global queue. */
export function queueKeyForConnection(core: StoreCore, connectionId: string): string {
  return getConnectionRow(core, connectionId)?.agent_id ?? GLOBAL_QUEUE;
}

export function requireConnection(core: StoreCore, connectionId: string): ConnectionRow {
  const row = getConnectionRow(core, connectionId);
  if (!row) throw new ConnectionNotFoundError(connectionId);
  return row;
}

export function getAgentRow(core: StoreCore, id: string): AgentRow | null {
  return (core.stmt('SELECT * FROM persistent_agents WHERE id = ?').get(id) as AgentRow | undefined) ?? null;
}

export function getConnectionRow(core: StoreCore, id: string): ConnectionRow | null {
  return (core.stmt('SELECT * FROM persistent_agent_connections WHERE id = ?').get(id) as ConnectionRow | undefined) ?? null;
}

export function getCurrentConnection(core: StoreCore, agentId: string): ConnectionRow | null {
  return (core.stmt('SELECT * FROM persistent_agent_connections WHERE agent_id = ? AND is_current = 1')
    .get(agentId) as ConnectionRow | undefined) ?? null;
}

export function getSwapTarget(core: StoreCore, agentId: string): ConnectionRow | null {
  return (core.stmt('SELECT * FROM persistent_agent_connections WHERE agent_id = ? AND swap_state IS NOT NULL')
    .get(agentId) as ConnectionRow | undefined) ?? null;
}

export function listConnectionsForConnector(core: StoreCore, connectorId: string): ConnectionRow[] {
  return core.stmt('SELECT * FROM persistent_agent_connections WHERE connector_id = ?').all(connectorId) as ConnectionRow[];
}

/** Everything listAgents needs, one query per table, joined in JS. */
export function listAgentsWithConnections(core: StoreCore, includeArchived: boolean): AgentListData {
  const agents = core.stmt(
    `SELECT * FROM persistent_agents WHERE (? = 1 OR archived_at IS NULL) ORDER BY created_at ASC, rowid ASC`,
  ).all(includeArchived ? 1 : 0) as AgentRow[];
  const conns = core.stmt(
    `SELECT * FROM persistent_agent_connections
      WHERE is_current = 1 OR swap_state IS NOT NULL OR swap_error IS NOT NULL
         OR (is_current = 0 AND swap_state IS NULL
             AND (remote_revoke_state = 'gave_up' OR (remote_revoke_state = 'pending' AND remote_revoke_attempts >= ?)))
      ORDER BY created_at ASC, rowid ASC`,
  ).all(REVOKE_SURFACE_AFTER) as ConnectionRow[];
  const connections = new Map<string, AgentConnectionsData>();
  const lastSwitchAt = new Map<string, string>();
  for (const a of agents) connections.set(a.id, { current: null, swap: null, retired: [], lastSwitchError: null });
  for (const c of conns) {
    const entry = connections.get(c.agent_id);
    if (!entry) continue;
    if (c.is_current === 1) entry.current = c;
    if (c.swap_state !== null) entry.swap = c;
    if (c.is_current === 0 && c.swap_state === null
      && (c.remote_revoke_state === 'gave_up'
        || (c.remote_revoke_state === 'pending' && c.remote_revoke_attempts >= REVOKE_SURFACE_AFTER))) {
      entry.retired.push(c);
    }
    // A pending swap's swap_error says why it waits (PendingSwitchView.waiting), not how a switch ended.
    if (c.swap_error !== null && c.swap_state === null && (lastSwitchAt.get(c.agent_id) ?? '') <= c.updated_at) {
      lastSwitchAt.set(c.agent_id, c.updated_at);
      entry.lastSwitchError = c.swap_error;
    }
  }
  // From each agent's home thread (thread id = agent id).
  const unread = new Map<string, number>();
  for (const r of core.stmt(
    `SELECT home_agent_id AS agent_id, unread_count AS n FROM persistent_agent_threads WHERE is_home = 1 AND home_agent_id IS NOT NULL`,
  ).all() as Array<{ agent_id: string; n: number }>) if (r.n > 0) unread.set(r.agent_id, r.n);
  for (const r of core.stmt(
    `SELECT thread_id AS agent_id, COUNT(*) AS n FROM persistent_agent_thread_messages WHERE ${LEGACY_UNREAD_PREDICATE} GROUP BY thread_id`,
  ).all() as Array<{ agent_id: string; n: number }>) unread.set(r.agent_id, (unread.get(r.agent_id) ?? 0) + r.n);
  const lastMessageAt = new Map<string, string>();
  const later = (agentId: string, at: string | null): void => {
    if (at === null) return;
    const cur = lastMessageAt.get(agentId);
    if (cur === undefined || at > cur) lastMessageAt.set(agentId, at);
  };
  for (const r of core.stmt(
    `SELECT thread_id AS agent_id, MAX(COALESCE(at, created_at)) AS at FROM persistent_agent_thread_messages GROUP BY thread_id`,
  ).all() as Array<{ agent_id: string; at: string | null }>) later(r.agent_id, r.at);
  for (const r of core.stmt(
    `SELECT home_agent_id AS agent_id, head_at AS at FROM persistent_agent_threads WHERE is_home = 1 AND home_agent_id IS NOT NULL`,
  ).all() as Array<{ agent_id: string; at: string | null }>) later(r.agent_id, r.at);
  const credentials = new Map<string, CredentialRow>();
  for (const c of listCredentialRows(core)) credentials.set(c.id, c);
  return { agents, connections, unread, lastMessageAt, credentials };
}

export function listActivity(core: StoreCore, agentId: string, scope: string | null, limit: number): EventRow[] {
  return core.stmt(
    `SELECT * FROM persistent_agent_events
      WHERE agent_id = ? AND type != 'late_receipt' AND (? IS NULL OR remote_scope = ?)
      ORDER BY occurred_at DESC, rowid DESC LIMIT ?`,
  ).all(agentId, scope, scope, limit) as EventRow[];
}

export function listUsage(core: StoreCore, agentId: string): UsageRow[] {
  return core.stmt('SELECT * FROM persistent_agent_usage WHERE agent_id = ? ORDER BY computed_at ASC')
    .all(agentId) as UsageRow[];
}

/**
 * Protocol-1 revokes that are due. The current connection of an agent the account directory knows is left out:
 * its revoke goes through the directory's disconnect (lifecycleWrites.listRelayRevokesDue).
 */
export function listRevokeDue(core: StoreCore, nowIso: string): ConnectionRow[] {
  return core.stmt(
    `SELECT c.* FROM persistent_agent_connections c JOIN persistent_agents ag ON ag.id = c.agent_id
      WHERE c.remote_revoke_state = 'pending' AND (c.remote_revoke_next_at IS NULL OR c.remote_revoke_next_at <= ?)
        AND COALESCE(CASE WHEN json_valid(c.remote_json) THEN json_extract(c.remote_json, '$.directoryMirror') END, 0) != 1
        AND NOT (c.is_current = 1 AND ag.relay_generation IS NOT NULL AND ag.directory_state != 'local')
      ORDER BY c.remote_revoke_next_at ASC`,
  ).all(nowIso) as ConnectionRow[];
}

export function listResumableSwaps(core: StoreCore): ConnectionRow[] {
  return core.stmt('SELECT * FROM persistent_agent_connections WHERE swap_state IS NOT NULL').all() as ConnectionRow[];
}

export function listCreatingRemote(core: StoreCore): ConnectionRow[] {
  return core.stmt(`SELECT * FROM persistent_agent_connections WHERE connect_state = 'creating_remote'`).all() as ConnectionRow[];
}

export function findConnectionIdByRemoteId(core: StoreCore, connectorId: string, remoteId: string): string | null {
  const r = core.stmt('SELECT id FROM persistent_agent_connections WHERE connector_id = ? AND remote_id = ?')
    .get(connectorId, remoteId) as { id: string } | undefined;
  return r?.id ?? null;
}

/**
 * The connector wiring's directory: live, non-revoked current or swap rows of one connector. A row that only
 * mirrors the account directory (an agent adopted from another computer, or a connection another computer
 * installed) is never listed: this machine holds no mailbox for it. The pump and the protocol-1 revoke skip
 * those rows too.
 */
export function listHandleRows(core: StoreCore, connectorId: string): ConnectionRow[] {
  return core.stmt(
    `SELECT c.* FROM persistent_agent_connections c JOIN persistent_agents a ON a.id = c.agent_id
      WHERE c.connector_id = ? AND c.connect_state IS NULL AND a.archived_at IS NULL AND c.state != 'revoked'
        AND (c.is_current = 1 OR c.swap_state IS NOT NULL)
        AND COALESCE(CASE WHEN json_valid(c.remote_json) THEN json_extract(c.remote_json, '$.directoryMirror') END, 0) != 1
      ORDER BY c.created_at ASC`,
  ).all(connectorId) as ConnectionRow[];
}

/** The ONLY method that returns ciphertext (read solely by CredentialService.secret). */
export function getCredentialCiphertext(
  core: StoreCore,
  id: string,
): { cipher: Buffer; version: number; state: string } | null {
  const r = core.stmt('SELECT secret_ciphertext, version, state FROM vendor_credentials WHERE id = ?')
    .get(id) as { secret_ciphertext: Buffer; version: number; state: string } | undefined;
  return r ? { cipher: r.secret_ciphertext, version: r.version, state: r.state } : null;
}

export function getCredentialRow(core: StoreCore, id: string): CredentialRow | null {
  return (core.stmt(
    `SELECT id, vendor, label, fingerprint, state, version, last_error, last_verified_at, created_at, updated_at
       FROM vendor_credentials WHERE id = ?`,
  ).get(id) as CredentialRow | undefined) ?? null;
}

export function listCredentialRows(core: StoreCore): CredentialRow[] {
  return core.stmt(
    `SELECT id, vendor, label, fingerprint, state, version, last_error, last_verified_at, created_at, updated_at
       FROM vendor_credentials ORDER BY created_at ASC, rowid ASC`,
  ).all() as CredentialRow[];
}

/** Live references (agent not archived; connection not revoked unless it is a swap target). */
export function listCredentialReferenceRows(core: StoreCore, credentialId?: string): CredentialReferenceRow[] {
  return core.stmt(
    `SELECT c.credential_id, c.id AS connection_id, a.id AS agent_id, a.display_name
       FROM persistent_agent_connections c JOIN persistent_agents a ON a.id = c.agent_id
      WHERE c.credential_id IS NOT NULL AND (? IS NULL OR c.credential_id = ?) AND a.archived_at IS NULL
        AND (c.state != 'revoked' OR c.swap_state IS NOT NULL)
      ORDER BY c.created_at ASC`,
  ).all(credentialId ?? null, credentialId ?? null) as CredentialReferenceRow[];
}

/** Non-revoked connections using a credential (undecryptable fan-out). */
export function listConnectionIdsForCredential(core: StoreCore, credentialId: string): string[] {
  return (core.stmt(
    `SELECT id FROM persistent_agent_connections WHERE credential_id = ? AND state != 'revoked'`,
  ).all(credentialId) as Array<{ id: string }>).map((r) => r.id);
}
