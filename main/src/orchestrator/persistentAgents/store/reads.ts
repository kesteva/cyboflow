/**
 * Every read of the persistent-agents tables: synchronous, unqueued, no writes.
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline): each function takes the
 * StoreCore; a write runs as one queued transaction and emits after it commits.
 */
import { REVOKE_SURFACE_AFTER, THREAD_BAND_LEGACY } from '../../../../../shared/types/persistentAgents';
import { ConnectionNotFoundError } from '../errors';
import type { AgentRow, ConnectionRow, CredentialRow, EventRow, MessageRow, PumpTargetRow, UsageRow } from '../rows';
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

const UNREAD_PREDICATE = `direction = 'in' AND read_at IS NULL AND author = 'agent' AND kind IN ('text', 'delivery_report')`;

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

/** The claim's predicates (claimOutbound, hasClaimable, peekClaimableConnection). Plain `?` params: agent, now, now. */
export const CLAIM_INNER_SELECT = `
       SELECT m.id
         FROM persistent_agent_messages m
         JOIN persistent_agent_connections c ON c.id = m.connection_id
         JOIN persistent_agents a ON a.id = m.agent_id
        WHERE m.agent_id = ?
          AND m.direction = 'out'
          AND m.send_state = 'queued'
          AND (m.next_attempt_at IS NULL OR m.next_attempt_at <= ?)
          AND a.archived_at IS NULL
          AND c.state NOT IN ('revoked', 'auth_failed')
          AND c.connect_state IS NULL
          AND (c.rate_limited_until IS NULL OR c.rate_limited_until <= ?)
          AND (c.is_current = 1 OR m.is_probe = 1)
          AND NOT EXISTS (SELECT 1 FROM persistent_agent_connections s
                           WHERE s.agent_id = m.agent_id
                             AND s.swap_state IN ('fencing', 'reconciling', 'revoking_remote', 'activating'))
        ORDER BY m.created_at ASC, m.rowid ASC
        LIMIT 1`;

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

export function getMessageRow(core: StoreCore, id: string): MessageRow | null {
  return (core.stmt('SELECT rowid AS _rowid, * FROM persistent_agent_messages WHERE id = ?')
    .get(id) as MessageRow | undefined) ?? null;
}

export function listConnectionsForConnector(core: StoreCore, connectorId: string): ConnectionRow[] {
  return core.stmt('SELECT * FROM persistent_agent_connections WHERE connector_id = ?').all(connectorId) as ConnectionRow[];
}

/** The pre-thread table's unread count (retired with that table; kept for its own tests). */
export function unreadCount(core: StoreCore, agentId: string): number {
  return (core.stmt(`SELECT COUNT(*) AS n FROM persistent_agent_messages WHERE agent_id = ? AND ${UNREAD_PREDICATE}`)
    .get(agentId) as { n: number }).n;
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
    if (c.swap_error !== null && (lastSwitchAt.get(c.agent_id) ?? '') <= c.updated_at) {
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

/** Newest `limit` messages before `before` (a message id), returned oldest → newest. */
export function getThreadPage(
  core: StoreCore,
  agentId: string,
  before: string | null,
  limit: number,
): { rows: MessageRow[]; hasMore: boolean } {
  const rows = core.stmt(
    `SELECT rowid AS _rowid, * FROM persistent_agent_messages
      WHERE agent_id = ?
        AND (? IS NULL OR (created_at, rowid) < (SELECT created_at, rowid FROM persistent_agent_messages WHERE id = ?))
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?`,
  ).all(agentId, before, before, limit + 1) as MessageRow[];
  const hasMore = rows.length > limit;
  return { rows: rows.slice(0, limit).reverse(), hasMore };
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
 * Connections the pump pulls: live current/swap-target rows, plus every Bridge row whose remote revoke
 * is still pending (its relay mailbox is alive until the revoke lands, so it keeps being drained).
 */
export function listPumpTargets(core: StoreCore): PumpTargetRow[] {
  return core.stmt(
    `SELECT c.id, c.agent_id, c.connector_id, c.kind, c.state, c.is_current, c.swap_state, c.remote_revoke_state,
            c.created_at, c.last_seen_at, c.remote_status_json, c.rate_limited_until, c.auth_retry_at
       FROM persistent_agent_connections c
       JOIN persistent_agents a ON a.id = c.agent_id
      WHERE c.connect_state IS NULL
        AND a.archived_at IS NULL
        AND COALESCE(CASE WHEN json_valid(c.remote_json) THEN json_extract(c.remote_json, '$.directoryMirror') END, 0) != 1
        AND (
              ((c.is_current = 1 OR c.swap_state = 'awaiting_verify')
                AND (c.state IN ('pending', 'verified', 'stale') OR (c.state = 'auth_failed' AND c.auth_retry_at IS NOT NULL)))
           OR (c.kind = 'bridge' AND c.remote_revoke_state = 'pending')
            )
      ORDER BY c.created_at ASC`,
  ).all() as PumpTargetRow[];
}

/** Agents with outbound rows a run can act on now (rows parked on a revoked/auth_failed connection excluded). */
export function listAgentsWithDueOutbound(core: StoreCore, nowIso: string): string[] {
  return (core.stmt(
    `SELECT DISTINCT m.agent_id
       FROM persistent_agent_messages m
       JOIN persistent_agent_connections c ON c.id = m.connection_id
       JOIN persistent_agents a ON a.id = m.agent_id
      WHERE m.direction = 'out' AND m.send_state IN ('queued', 'ambiguous')
        AND (m.next_attempt_at IS NULL OR m.next_attempt_at <= ?)
        AND a.archived_at IS NULL
        AND c.state NOT IN ('revoked', 'auth_failed')
        AND c.connect_state IS NULL
        AND (c.rate_limited_until IS NULL OR c.rate_limited_until <= ?)`,
  ).all(nowIso, nowIso) as Array<{ agent_id: string }>).map((r) => r.agent_id);
}

/** Exactly the claim's predicates: would claimOutbound(agentId, now) return a row? */
export function hasClaimable(core: StoreCore, agentId: string, nowIso: string): boolean {
  return core.stmt(CLAIM_INNER_SELECT).get(agentId, nowIso, nowIso) !== undefined;
}

/**
 * The connection of the row claimOutbound(agentId, now) would claim next (null when none): a probe on a
 * swap target is sent through that target, not through the current connection.
 */
export function peekClaimableConnection(core: StoreCore, agentId: string, nowIso: string): string | null {
  const r = core.stmt(
    `SELECT connection_id FROM persistent_agent_messages WHERE id = (${CLAIM_INNER_SELECT})`,
  ).get(agentId, nowIso, nowIso) as { connection_id: string | null } | undefined;
  return r?.connection_id ?? null;
}

/** Ambiguous rows due for reconcile; `nowIso` null ignores their schedule (swap reconcile). */
export function listAmbiguous(
  core: StoreCore,
  connectionId: string,
  nowIso: string | null,
  limit: number,
): MessageRow[] {
  return core.stmt(
    `SELECT rowid AS _rowid, * FROM persistent_agent_messages
      WHERE connection_id = ? AND direction = 'out' AND send_state = 'ambiguous'
        AND (? IS NULL OR next_attempt_at IS NULL OR next_attempt_at <= ?)
      ORDER BY created_at ASC, rowid ASC LIMIT ?`,
  ).all(connectionId, nowIso, nowIso, limit) as MessageRow[];
}

export function countInFlight(core: StoreCore, connectionId: string): number {
  return (core.stmt(
    `SELECT COUNT(*) AS n FROM persistent_agent_messages
      WHERE connection_id = ? AND direction = 'out' AND send_state IN ('in_flight', 'creating')`,
  ).get(connectionId) as { n: number }).n;
}

export function hasQueuedProbe(core: StoreCore, connectionId: string): boolean {
  return core.stmt(
    `SELECT 1 FROM persistent_agent_messages
      WHERE connection_id = ? AND is_probe = 1 AND send_state IN ('queued', 'in_flight', 'creating') LIMIT 1`,
  ).get(connectionId) !== undefined;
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

export function lastOutboundAtByAgent(core: StoreCore): Map<string, string> {
  const m = new Map<string, string>();
  for (const r of core.stmt(
    `SELECT agent_id, MAX(created_at) AS at FROM persistent_agent_messages WHERE direction = 'out' AND author = 'user' GROUP BY agent_id`,
  ).all() as Array<{ agent_id: string; at: string }>) m.set(r.agent_id, r.at);
  return m;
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
