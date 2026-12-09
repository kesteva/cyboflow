/**
 * The per-connection cut-over to agent threads, as this machine records it:
 *
 * - A connection's bind state (unbound → importing → bound, never lowered). The relay's directory reports it in
 *   the connection summary (directoryWrites mirrors it); this machine also records what its own bind call
 *   answered, and an importing state when a protocol-1 call on the connection answered 426 connection_bound
 *   (another computer bound it).
 * - Until a connection is bound, a read-only protocol-1 pull of its mailbox: the inbound it returns is mirrored
 *   into the agent's home thread as pre-cut-over rows (band 0), keyed by the envelope id, so the user still sees
 *   replies and nothing is acknowledged or destroyed. A row that a cut-over import already brought (its record
 *   names the same envelope in importedFrom) is not mirrored again; an import that arrives later is matched to
 *   the mirrored row (threadApply). Receipts land on the pre-cut-over outbound row they name. The pull's
 *   activity, delivery hints and usage are stored as before the cut-over (events and usage tables).
 * - Before the bind, every ambiguous pre-thread send is settled: found by the protocol-1 reconcile (it is on
 *   the mailbox, awaiting import), or else re-posted under its old id when younger than the mailbox's 7-day
 *   retention, or shown failed with Resend.
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline).
 */
import {
  LIVE_RETENTION_MS,
  THREADS_BIND_STATES,
  type ThreadsBindState,
} from '../../../../../shared/types/relayProtocol';
import {
  ACTIVITY_TYPES,
  MESSAGE_KINDS,
  REMOTE_STATUSES,
  USAGE_COVERAGES,
  THREAD_BAND_LEGACY,
  THREAD_BAND_PENDING,
  VERIFIED_FLAGS,
  isOneOf,
  type MessageKind,
  type VerifiedFlag,
} from '../../../../../shared/types/persistentAgents';
import type { InboundBatch } from '../../../services/persistentAgents/connectorContract';
import {
  parseCapabilities,
  parseRemote,
  type AgentRow,
  type ApplyInboundResult,
  type ConnectionRow,
  type PumpTargetRow,
  type ThreadMessageRow,
  type ThreadsIdentity,
} from '../rows';
import { MAX_ERROR_CHARS, THREADS_QUEUE, a, mergeRemoteJson, threadEmit, type Emit, type StoreCore } from './storeCore';
import { cut, finiteOrNull, intOrNull, isValidLink, normalizeIso, sanitizeInboundBody, sanitizeLinks } from './sanitize';
import { getAgentRow, getConnectionRow, queueKeyForConnection, requireConnection } from './reads';
import { getThreadMessageRow, getThreadRow } from './threadReads';
import { ensureHomeThreadInTxn, nextLegacyOrderKey } from './threadWrites';

/** Kept on a pre-thread send that could not be confirmed before the switch to threads and is too old to re-post. */
export const CUTOVER_UNCONFIRMED_COPY = 'Not confirmed before the switch to agent threads. Resend it if it is missing.';

const BIND_RANK: Record<ThreadsBindState, number> = { unbound: 0, importing: 1, bound: 2 };

/** True when the row holds no secret and no mailbox of this machine (a directory mirror). */
const NOT_MIRROR = `COALESCE(CASE WHEN json_valid(c.remote_json) THEN json_extract(c.remote_json, '$.directoryMirror') END, 0) != 1`;

/**
 * Connections whose mailbox this machine reads, read-only, until they are bound: local Bridge connections
 * (current, or a swap target waiting for evidence) that are live and whose bind has not begun.
 */
export function listLegacyPullTargets(core: StoreCore): PumpTargetRow[] {
  return core.stmt(
    `SELECT c.id, c.agent_id, c.connector_id, c.kind, c.state, c.is_current, c.swap_state, c.remote_revoke_state,
            c.created_at, c.last_seen_at, c.remote_status_json, c.rate_limited_until, c.auth_retry_at
       FROM persistent_agent_connections c
       JOIN persistent_agents a ON a.id = c.agent_id
      WHERE c.connect_state IS NULL AND a.archived_at IS NULL AND c.kind = 'bridge' AND ${NOT_MIRROR}
        AND COALESCE(c.bind_state, 'unbound') = 'unbound'
        AND (c.is_current = 1 OR c.swap_state = 'awaiting_verify')
        AND c.state IN ('pending', 'verified', 'stale')
      ORDER BY c.created_at ASC`,
  ).all() as PumpTargetRow[];
}

/** The account a connection's remote_json names, when it is the agent's own; else null (unassigned). */
function rowStamp(agent: AgentRow, conn: ConnectionRow): ThreadsIdentity | null {
  const remote = parseRemote(conn.remote_json);
  if (typeof agent.account_id !== 'string' || typeof agent.origin !== 'string') return null;
  return remote.accountId === agent.account_id && remote.origin === agent.origin
    ? { accountId: agent.account_id, origin: agent.origin }
    : null;
}

function recordKindOf(kind: MessageKind): string {
  return kind === 'delivery_report' ? 'delivery_report' : kind === 'system' ? 'system' : 'message';
}

/**
 * One read-only pull of a connection's mailbox, in ONE transaction: inbound mirrored into the agent's home thread
 * (deduped on the envelope id, against mirrored rows and imported records alike), receipts onto the outbound
 * rows they name, and the connection's facts (cursor, evidence, observed flags, remote patch). With
 * `expectedRelayEpoch` set and different from the row's, a repair committed while the pull was in flight: the
 * content is stored but the connection row is left untouched.
 */
export function applyLegacyPull(
  core: StoreCore, connectionId: string, batch: InboundBatch, opts: { expectedRelayEpoch?: number | null } = {},
): Promise<ApplyInboundResult> {
  return core.write(queueKeyForConnection(core, connectionId), () => {
    const now = core.iso();
    const conn = requireConnection(core, connectionId);
    const agent = getAgentRow(core, conn.agent_id);
    const fenced = opts.expectedRelayEpoch !== undefined && (conn.relay_epoch ?? null) !== (opts.expectedRelayEpoch ?? null);
    const base: ApplyInboundResult = {
      insertedMessageIds: [], receiptsApplied: 0, activityInserted: 0, usageReplaced: 0, evidence: false,
      becameVerified: false, observedAdded: [], fenced,
    };
    if (!agent) return { result: base, emits: [] };
    ensureHomeThreadInTxn(core, agent.id, null, now);
    const thread = getThreadRow(core, agent.id);
    if (!thread) return { result: base, emits: [] };
    const stamp = rowStamp(agent, conn);

    const inserted: string[] = [];
    let unread = false;
    let evidence = false;
    let deliveryReportInserted = false;
    const held = core.stmt(
      `SELECT 1 FROM persistent_agent_thread_messages
        WHERE thread_id = ? AND (legacy_remote_event_id = ? OR imported_from = ?) LIMIT 1`,
    );
    for (const m of batch.messages ?? []) {
      if (typeof m.remoteEventId !== 'string' || m.remoteEventId === '') continue;
      if (held.get(thread.id, m.remoteEventId, m.remoteEventId) !== undefined) continue;
      const author: 'agent' | 'relay' | 'local' = m.author === 'relay' || m.author === 'local' ? m.author : 'agent';
      const kind: MessageKind = isOneOf(MESSAGE_KINDS, m.kind) ? m.kind : 'system';
      const delivery = m.delivery && isValidLink(m.delivery.prUrl)
        ? JSON.stringify({
          prUrl: m.delivery.prUrl,
          ...(typeof m.delivery.summary === 'string' ? { summary: sanitizeInboundBody(m.delivery.summary).slice(0, 2_000) } : {}),
          ...(typeof m.delivery.briefId === 'string' ? { briefId: m.delivery.briefId.slice(0, 200) } : {}),
        })
        : null;
      const id = core.newId();
      core.stmt(
        `INSERT INTO persistent_agent_thread_messages
           (id, thread_id, account_id, origin, band, order_key, record_kind, sender_kind, sender_agent_id, addressed_all,
            addressed_json, body, links_json, delivery_json, at, legacy_direction, legacy_author, legacy_kind,
            legacy_connection_id, legacy_remote_event_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ${THREAD_BAND_LEGACY}, ?, ?, ?, ?, 0, '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id, thread.id, stamp?.accountId ?? null, stamp?.origin ?? null, nextLegacyOrderKey(core, thread.id), recordKindOf(kind),
        author === 'agent' ? 'agent' : 'system', author === 'agent' ? agent.id : null, sanitizeInboundBody(m.body),
        JSON.stringify(sanitizeLinks(m.links)), delivery, m.remoteCreatedAt ? normalizeIso(m.remoteCreatedAt, now) : now,
        author === 'local' ? 'local' : 'in', author, kind, connectionId, m.remoteEventId, now, now,
      );
      inserted.push(id);
      if (author !== 'local') evidence = true;
      if (author === 'agent' && (kind === 'text' || kind === 'delivery_report')) unread = true;
      if (kind === 'delivery_report') deliveryReportInserted = true;
    }

    const receiptIds: string[] = [];
    for (const rc of batch.receipts ?? []) {
      if (typeof rc.localMessageId !== 'string' || rc.localMessageId === '') continue;
      if (rc.event !== 'picked_up' && rc.event !== 'acked' && rc.event !== 'declined') continue;
      const at = normalizeIso(rc.at, now);
      const ack = rc.event === 'picked_up' ? null : rc.event;
      const r = core.stmt(
        `UPDATE persistent_agent_thread_messages
            SET legacy_picked_up_at = COALESCE(legacy_picked_up_at, ?),
                legacy_remote_ack = CASE WHEN ? IS NOT NULL THEN ? ELSE legacy_remote_ack END,
                legacy_remote_ack_at = CASE WHEN ? IS NOT NULL THEN COALESCE(legacy_remote_ack_at, ?) ELSE legacy_remote_ack_at END,
                legacy_send_state = CASE WHEN legacy_send_state IN ('queued', 'ambiguous', 'in_flight', 'creating')
                                         THEN 'on_bridge' ELSE legacy_send_state END,
                legacy_sent_at = COALESCE(legacy_sent_at, ?), updated_at = ?
          WHERE id = ? AND thread_id = ? AND band = ${THREAD_BAND_LEGACY} AND legacy_direction = 'out'`,
      ).run(at, ack, ack, ack, at, at, now, rc.localMessageId, thread.id);
      if (r.changes === 1) receiptIds.push(rc.localMessageId);
    }
    if (receiptIds.length > 0) evidence = true;

    // Activity, delivery hints and usage: connection facts, not thread content, kept as before the cut-over
    // (persistent_agent_events / persistent_agent_usage), so the agent's activity and usage stay current.
    const activityInserted = insertActivity(core, agent.id, connectionId, batch, now);
    if (activityInserted > 0) evidence = true;
    const validHints = insertDeliveryHints(core, agent.id, connectionId, batch, now);
    const usageReplaced = replaceUsage(core, agent.id, connectionId, batch, now);

    const emits: Emit[] = [];
    const touched = [...inserted, ...receiptIds];
    if (touched.length > 0) emits.push(threadEmit(thread, 'messages', touched));
    if (activityInserted > 0) emits.push(threadEmit(thread, 'activity', []));
    if (usageReplaced > 0) emits.push(threadEmit(thread, 'usage', []));
    if (unread) emits.push(a('unread', agent.id));
    const result: ApplyInboundResult = {
      ...base, insertedMessageIds: inserted, receiptsApplied: receiptIds.length, activityInserted, usageReplaced, evidence,
    };
    if (fenced) return { result, emits };

    // The connection's facts (a Bridge connection is verified only by what the connector observed; delivery,
    // activity and usage are observed from what this pull stored).
    const observedNow = new Set<VerifiedFlag>((batch.observed ?? []).filter((f) => isOneOf(VERIFIED_FLAGS, f)));
    if (deliveryReportInserted || validHints > 0) observedNow.add('delivery');
    if (activityInserted > 0) observedNow.add('activity');
    if (usageReplaced > 0) observedNow.add('usage');
    const caps = parseCapabilities(conn.capabilities_json);
    const observedAdded: VerifiedFlag[] = [];
    for (const f of observedNow) {
      if (caps.observed[f] === undefined) {
        caps.observed[f] = now;
        observedAdded.push(f);
      }
    }
    let state = conn.state;
    let verifiedAt = conn.verified_at;
    let authCleared = false;
    if (state === 'pending' && observedNow.has('round-trip')) {
      state = 'verified';
      verifiedAt = verifiedAt ?? now;
    } else if (state === 'stale' && evidence) {
      state = 'verified';
    } else if (state === 'auth_failed') {
      // A read succeeded, so the connection's credential works again.
      state = verifiedAt !== null ? 'verified' : 'pending';
      authCleared = true;
    }
    const remoteJson = mergeRemoteJson(conn.remote_json, batch.remotePatch);
    let lastSeenAt = conn.last_seen_at;
    if (evidence) {
      const seen = batch.lastSeenAt !== undefined ? normalizeIso(batch.lastSeenAt, now) : now;
      lastSeenAt = (conn.last_seen_at ?? '') > seen ? conn.last_seen_at : seen;
    }
    const remoteStatusJson = batch.remoteStatus !== undefined && isOneOf(REMOTE_STATUSES, batch.remoteStatus)
      ? JSON.stringify({ status: batch.remoteStatus, at: now })
      : conn.remote_status_json;
    const relayEpoch = intOrNull(batch.cursorEpoch) ?? conn.relay_epoch;
    core.stmt(
      `UPDATE persistent_agent_connections
          SET inbound_cursor = ?, relay_epoch = ?, capabilities_json = ?, rate_limited_until = NULL, remote_status_json = ?,
              remote_json = ?, last_seen_at = ?, state = ?, verified_at = ?,
              auth_retry_at = CASE WHEN ? = 1 THEN NULL ELSE auth_retry_at END,
              error_kind = CASE WHEN ? = 1 THEN NULL ELSE error_kind END,
              last_error = CASE WHEN ? = 1 THEN NULL ELSE last_error END, updated_at = ?
        WHERE id = ?`,
    ).run(
      batch.nextCursor ?? null, relayEpoch, JSON.stringify(caps), remoteStatusJson, remoteJson, lastSeenAt, state,
      verifiedAt, authCleared ? 1 : 0, authCleared ? 1 : 0, authCleared ? 1 : 0, now, connectionId,
    );
    if (conn.credential_id !== null) {
      const c = core.stmt(
        `UPDATE vendor_credentials SET state = 'ok', last_error = NULL, last_verified_at = ?, updated_at = ?
          WHERE id = ? AND state = 'auth_failed'`,
      ).run(now, now, conn.credential_id);
      if (c.changes === 1) emits.push(a('credentials', null));
    }
    const changed = state !== conn.state || observedAdded.length > 0 || lastSeenAt !== conn.last_seen_at
      || remoteJson !== conn.remote_json || conn.rate_limited_until !== null || remoteStatusJson !== conn.remote_status_json;
    if (changed) emits.push(a('connection', agent.id));
    return {
      result: { ...result, becameVerified: conn.state === 'pending' && state === 'verified', observedAdded },
      emits,
    };
  });
}

/** A verification probe the relay took on a connection that is not bound yet (see recordLegacyProbe). */
export interface LegacyProbeSent {
  /** Its protocol-1 envelope id (`probe:<id>`): the row's id, the id its receipts name and the id an import names. */
  messageId: string;
  body: string;
  /** When it was sent (the envelope's creation time). */
  at: string;
  /** When the relay accepted it. */
  sentAt: string;
}

/**
 * The verification probe the relay just took, written as a pre-cut-over outbound row of the agent's home thread
 * (band 0, is_probe = 1), on the same queue as the read-only mirror: the agent's reply can only be mirrored after
 * this row, so the thread lists the probe first. The row is keyed by the envelope id like a mirrored row, so a
 * later cut-over import links to it (threadApply) instead of adding a second copy, a pickup receipt lands on it,
 * and a repeat (the same probe again) writes nothing. An outbound row never counts as unread, and is_probe = 1
 * keeps it out of the ambiguous-send settling. Returns the row id, or null when nothing was written.
 */
export function recordLegacyProbe(core: StoreCore, connectionId: string, probe: LegacyProbeSent): Promise<string | null> {
  return core.write<string | null>(queueKeyForConnection(core, connectionId), () => {
    const conn = getConnectionRow(core, connectionId);
    const agent = conn ? getAgentRow(core, conn.agent_id) : null;
    if (!conn || !agent || probe.messageId === '') return { result: null, emits: [] };
    const now = core.iso();
    ensureHomeThreadInTxn(core, agent.id, null, now);
    const thread = getThreadRow(core, agent.id);
    if (!thread) return { result: null, emits: [] };
    const held = core.stmt(
      `SELECT 1 FROM persistent_agent_thread_messages
        WHERE id = ? OR (thread_id = ? AND (legacy_remote_event_id = ? OR imported_from = ? OR client_op_id = ?)) LIMIT 1`,
    ).get(probe.messageId, thread.id, probe.messageId, probe.messageId, probe.messageId);
    if (held !== undefined) return { result: null, emits: [] };
    const stamp = rowStamp(agent, conn);
    core.stmt(
      `INSERT INTO persistent_agent_thread_messages
         (id, thread_id, account_id, origin, band, order_key, client_op_id, record_kind, sender_kind, addressed_all,
          addressed_json, body, links_json, at, legacy_direction, legacy_author, legacy_kind, legacy_connection_id,
          legacy_send_state, legacy_remote_event_id, legacy_sent_at, is_probe, created_at, updated_at)
       VALUES (?, ?, ?, ?, ${THREAD_BAND_LEGACY}, ?, ?, 'message', 'user', 1, '[]', ?, '[]', ?, 'out', 'user', 'text', ?,
               'on_bridge', ?, ?, 1, ?, ?)`,
    ).run(
      probe.messageId, thread.id, stamp?.accountId ?? null, stamp?.origin ?? null, nextLegacyOrderKey(core, thread.id),
      probe.messageId, probe.body, normalizeIso(probe.at, now), connectionId, probe.messageId, normalizeIso(probe.sentAt, now),
      now, now,
    );
    return { result: probe.messageId, emits: [threadEmit(thread, 'messages', [probe.messageId])] };
  });
}

const MAX_SUMMARY_CHARS = 500;
const MAX_PAYLOAD_BYTES = 16_384;
const PAYLOAD_PREVIEW_CHARS = 16_000;

/** A pull's activity events (deduped on the connection and the remote event id). Returns how many were new. */
function insertActivity(core: StoreCore, agentId: string, connectionId: string, batch: InboundBatch, now: string): number {
  let n = 0;
  for (const ev of batch.activity ?? []) {
    if (typeof ev.remoteEventId !== 'string' || ev.remoteEventId === '') continue;
    let payload: string | null = null;
    if (ev.payload !== undefined) {
      try {
        payload = JSON.stringify(ev.payload) ?? null;
      } catch {
        payload = null;
      }
      if (payload !== null && Buffer.byteLength(payload, 'utf8') > MAX_PAYLOAD_BYTES) {
        payload = JSON.stringify({ truncated: true, preview: payload.slice(0, PAYLOAD_PREVIEW_CHARS) });
      }
    }
    n += core.stmt(
      `INSERT INTO persistent_agent_events (id, agent_id, connection_id, remote_event_id, remote_scope,
         type, summary, payload_json, occurred_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(connection_id, remote_event_id) DO NOTHING`,
    ).run(
      core.newId(), agentId, connectionId, ev.remoteEventId, typeof ev.remoteScope === 'string' ? ev.remoteScope : null,
      isOneOf(ACTIVITY_TYPES, ev.type) ? ev.type : 'unknown',
      typeof ev.summary === 'string' ? cut(sanitizeInboundBody(ev.summary), MAX_SUMMARY_CHARS) : null,
      payload, normalizeIso(ev.occurredAt, now), now,
    ).changes;
  }
  return n;
}

/** A pull's delivery hints (a PR a delivery report or the activity named). Returns how many were valid. */
function insertDeliveryHints(core: StoreCore, agentId: string, connectionId: string, batch: InboundBatch, now: string): number {
  let valid = 0;
  for (const h of batch.deliveryHints ?? []) {
    if (!isValidLink(h.prUrl) || typeof h.remoteEventId !== 'string' || h.remoteEventId === '') continue;
    valid += 1;
    core.stmt(
      `INSERT INTO persistent_agent_events (id, agent_id, connection_id, remote_event_id, remote_scope,
         type, summary, payload_json, occurred_at, created_at)
       VALUES (?, ?, ?, ?, NULL, 'delivery_hint', NULL, ?, ?, ?)
       ON CONFLICT(connection_id, remote_event_id) DO NOTHING`,
    ).run(
      core.newId(), agentId, connectionId, h.remoteEventId,
      JSON.stringify({ prUrl: h.prUrl, source: h.source === 'activity' ? 'activity' : 'report' }), now, now,
    );
  }
  return valid;
}

/** A pull's usage snapshots: a cumulative snapshot replaces the row, an older one never overwrites a newer one. */
function replaceUsage(core: StoreCore, agentId: string, connectionId: string, batch: InboundBatch, now: string): number {
  let n = 0;
  for (const u of batch.usage ?? []) {
    if (typeof u.remoteScope !== 'string' || u.remoteScope === '') continue;
    n += core.stmt(
      `INSERT INTO persistent_agent_usage (connection_id, remote_scope, agent_id, input_tokens, output_tokens,
         cache_read_tokens, cache_creation_tokens, cost_usd, active_seconds, coverage, computed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(connection_id, remote_scope) DO UPDATE SET
         input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens,
         cache_read_tokens = excluded.cache_read_tokens, cache_creation_tokens = excluded.cache_creation_tokens,
         cost_usd = excluded.cost_usd, active_seconds = excluded.active_seconds, coverage = excluded.coverage,
         computed_at = excluded.computed_at
       WHERE excluded.computed_at >= persistent_agent_usage.computed_at`,
    ).run(
      connectionId, u.remoteScope, agentId, finiteOrNull(u.inputTokens), finiteOrNull(u.outputTokens),
      finiteOrNull(u.cacheReadTokens), finiteOrNull(u.cacheCreationTokens), finiteOrNull(u.costUsd),
      finiteOrNull(u.activeSeconds), isOneOf(USAGE_COVERAGES, u.coverage) ? u.coverage : 'partial',
      normalizeIso(u.computedAt, now),
    ).changes;
  }
  return n;
}

/**
 * Record a connection's bind state as this machine learned it (its own bind call's answer, or 426
 * connection_bound on a protocol-1 call). Never lowered. Returns whether it changed.
 */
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

/** A local agent of this account whose current connection is to be bound. */
export interface BindCandidate {
  agentId: string;
  connectionId: string;
  relayConnectionId: string;
  generation: number;
}

/**
 * Agents of this account the directory knows whose current connection is this machine's own (not a directory
 * mirror), live, and not bound yet.
 */
export function listBindCandidates(core: StoreCore, identity: ThreadsIdentity): BindCandidate[] {
  return (core.stmt(
    `SELECT a.id AS agentId, c.id AS connectionId, c.remote_id AS relayConnectionId, a.relay_generation AS generation
       FROM persistent_agents a JOIN persistent_agent_connections c ON c.agent_id = a.id AND c.is_current = 1
      WHERE a.account_id = ? AND a.origin = ? AND a.archived_at IS NULL AND a.relay_generation IS NOT NULL
        AND a.directory_state != 'local' AND c.kind = 'bridge' AND c.connect_state IS NULL AND c.state != 'revoked'
        AND c.remote_id IS NOT NULL AND ${NOT_MIRROR} AND COALESCE(c.bind_state, 'unbound') != 'bound'
      ORDER BY a.created_at ASC, a.id ASC`,
  ).all(identity.accountId, identity.origin) as BindCandidate[]);
}

/** The agent's pre-thread sends whose outcome is unknown (in its home thread), oldest first. */
export function listLegacyAmbiguous(core: StoreCore, agentId: string): ThreadMessageRow[] {
  return core.stmt(
    `SELECT * FROM persistent_agent_thread_messages
      WHERE thread_id = ? AND band = ${THREAD_BAND_LEGACY} AND legacy_direction = 'out' AND legacy_send_state = 'ambiguous'
        AND is_probe = 0
      ORDER BY order_key ASC`,
  ).all(agentId) as ThreadMessageRow[];
}

export type LegacyAmbiguousOutcome =
  /** The protocol-1 reconcile found it on the mailbox: it is awaiting import. */
  | { kind: 'found'; at: string }
  /** Still unknown: re-posted under its old id when young enough, else shown failed with Resend. */
  | { kind: 'unresolved' };

export type LegacyAmbiguousSettle = 'awaiting_import' | 'reposted' | 'failed' | 'stale';

/**
 * Settle one ambiguous pre-thread send before its connection's bind. An unresolved send younger than
 * the mailbox's retention (LIVE_RETENTION_MS, by its creation time) becomes a pending post with its old id as
 * clientOpId, at the bottom of the home thread (a home-thread post's delivery uses its clientOpId as the envelope
 * id, so the mailbox's dedupe recognises a copy it already holds). An older one is shown failed, frozen just
 * after the pre-cut-over rows, and keeps its text for Resend.
 */
export function settleLegacyAmbiguous(core: StoreCore, messageId: string, outcome: LegacyAmbiguousOutcome): Promise<LegacyAmbiguousSettle> {
  // On the threads queue: it may turn the row into a pending post, which the post outbox claims there.
  return core.write<LegacyAmbiguousSettle>(THREADS_QUEUE, () => {
    const row = getThreadMessageRow(core, messageId);
    if (!row || row.band !== THREAD_BAND_LEGACY || row.legacy_send_state !== 'ambiguous') return { result: 'stale', emits: [] };
    const thread = getThreadRow(core, row.thread_id);
    if (!thread) return { result: 'stale', emits: [] };
    const now = core.iso();
    if (outcome.kind === 'found') {
      core.stmt(
        `UPDATE persistent_agent_thread_messages SET legacy_send_state = 'on_bridge', legacy_sent_at = COALESCE(legacy_sent_at, ?),
           updated_at = ? WHERE id = ?`,
      ).run(outcome.at, now, messageId);
      return { result: 'awaiting_import', emits: [threadEmit(thread, 'messages', [messageId])] };
    }
    const settled = settleUnresolvedLegacySendInTxn(core, row, now);
    return { result: settled, emits: [threadEmit(thread, 'messages', [messageId])] };
  });
}

/** True when a pre-thread send created at `createdAt` is still inside the mailbox's retention (re-postable). */
export function isYoungerThanRetention(core: StoreCore, createdAt: string): boolean {
  const created = Date.parse(createdAt);
  return Number.isFinite(created) && core.now().getTime() - created < LIVE_RETENTION_MS;
}

/**
 * The cut-over rule for a pre-thread send whose outcome cannot be confirmed, INSIDE a caller's transaction: younger
 * than the mailbox's retention (LIVE_RETENTION_MS, by its creation time) and stamped with an account, it becomes a
 * pending post with its old id as clientOpId at the bottom of the home thread; otherwise it is shown failed with
 * Resend, frozen just after the pre-cut-over rows, keeping its text.
 */
export function settleUnresolvedLegacySendInTxn(core: StoreCore, row: ThreadMessageRow, now: string): 'reposted' | 'failed' {
  const order = (core.stmt(
    `SELECT COALESCE(MAX(order_key), 0) AS n FROM persistent_agent_thread_messages WHERE thread_id = ? AND band = ${THREAD_BAND_PENDING}`,
  ).get(row.thread_id) as { n: number }).n + 1;
  const sendable = isYoungerThanRetention(core, row.created_at) && row.account_id !== null && row.origin !== null;
  core.stmt(
    `UPDATE persistent_agent_thread_messages
        SET band = ${THREAD_BAND_PENDING}, order_key = ?, client_op_id = COALESCE(client_op_id, id), sender_kind = 'user',
            addressed_all = 1, mentions_json = '[]', post_state = ?, post_attempts = 0, attempted_epoch = NULL,
            next_attempt_at = NULL, last_error = ?, frozen_after_epoch = ?, frozen_after_seq = ?,
            legacy_send_state = NULL, updated_at = ?
      WHERE id = ?`,
  ).run(
    order, sendable ? 'pending' : 'failed', sendable ? null : cut(CUTOVER_UNCONFIRMED_COPY, MAX_ERROR_CHARS),
    sendable ? null : 0, sendable ? null : 0, now, row.id,
  );
  return sendable ? 'reposted' : 'failed';
}
