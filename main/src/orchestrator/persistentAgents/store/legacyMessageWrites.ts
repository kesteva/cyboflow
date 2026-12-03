/**
 * The protocol-1 message table (persistent_agent_messages: thread and outbox in one): inbound batches,
 * outbound enqueue/claim/settle/reconcile, boot requeue and read marks. Retired once every connection is
 * served by agent threads.
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline): each function takes the
 * StoreCore; a write runs as one queued transaction and emits after it commits.
 */
import {
  ACTIVITY_TYPES,
  MESSAGE_KINDS,
  REMOTE_STATUSES,
  USAGE_COVERAGES,
  VERIFIED_FLAGS,
  isOneOf,
  type MessageKind,
  type VerifiedFlag,
} from '../../../../../shared/types/persistentAgents';
import type { InboundBatch, ReconcileResult } from '../../../services/persistentAgents/connectorContract';
import { AgentNotFoundError, AgentNotSendableError, ConnectionNotFoundError } from '../errors';
import {
  parseCapabilities,
  toConnectorKind,
  type ApplyInboundResult,
  type ClaimedMessage,
  type ConnectionRow,
  type SettleOutcome,
  type SettleResult,
} from '../rows';
import {
  GLOBAL_QUEUE,
  MAX_ERROR_CHARS,
  UNDELIVERABLE_COPY,
  a,
  th,
  insertOutboundRow,
  mergeRemoteJson,
  type StoreCore,
  type Emit,
} from './storeCore';
import {
  sanitizeInboundBody,
  isValidLink,
  sanitizeLinks,
  normalizeIso,
  cut,
  finiteOrNull,
  intOrNull,
} from './sanitize';
import {
  getAgentRow,
  getConnectionRow,
  getCurrentConnection,
  getMessageRow,
  unreadCount,
  requireConnection,
  queueKeyForConnection,
  CLAIM_INNER_SELECT,
} from './reads';

const MAX_SUMMARY_CHARS = 500;
const MAX_PAYLOAD_BYTES = 16_384;
const PAYLOAD_PREVIEW_CHARS = 16_000;
const RECONCILE_GIVE_UP_AFTER = 5;

/**
 * One pull's worth of inbound content, in ONE transaction (nothing is acked before it commits).
 * With `expectedRelayEpoch` set and different from the row's relay_epoch, a repair committed while
 * this pull was in flight: content is stored (dedupe-safe) but the connection row is left untouched.
 */
export async function applyInboundBatch(
  core: StoreCore,
  connectionId: string,
  batch: InboundBatch,
  opts: { expectedRelayEpoch?: number | null } = {},
): Promise<ApplyInboundResult> {
  return core.write(queueKeyForConnection(core, connectionId), () => {
    const now = core.iso();
    const conn = requireConnection(core, connectionId);
    const agentId = conn.agent_id;
    const kind = toConnectorKind(conn.kind, core.logger);
    const fenced = opts.expectedRelayEpoch !== undefined
      && (conn.relay_epoch ?? null) !== (opts.expectedRelayEpoch ?? null);

    // 2. messages
    const inserted: string[] = [];
    let unreadInserted = false;
    let agentEvidence = false;
    let roundTripCandidate = false;
    let deliveryReportInserted = false;
    for (const m of batch.messages ?? []) {
      if (typeof m.remoteEventId !== 'string' || m.remoteEventId === '') continue;
      const author: 'agent' | 'relay' | 'local' = m.author === 'relay' || m.author === 'local' ? m.author : 'agent';
      const mkind: MessageKind = isOneOf(MESSAGE_KINDS, m.kind) ? m.kind : 'system';
      const direction = author === 'local' ? 'local' : 'in';
      const body = sanitizeInboundBody(m.body);
      const links = sanitizeLinks(m.links);
      const delivery = m.delivery && isValidLink(m.delivery.prUrl)
        ? JSON.stringify({
          prUrl: m.delivery.prUrl,
          ...(typeof m.delivery.summary === 'string' ? { summary: sanitizeInboundBody(m.delivery.summary).slice(0, 2_000) } : {}),
          ...(typeof m.delivery.briefId === 'string' ? { briefId: m.delivery.briefId.slice(0, 200) } : {}),
        })
        : null;
      const id = core.newId();
      const r = core.stmt(
        `INSERT INTO persistent_agent_messages
           (id, agent_id, connection_id, direction, author, kind, body, links_json, delivery_json,
            relay_seq, relay_epoch, remote_event_id, remote_created_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      ).run(
        id, agentId, connectionId, direction, author, mkind, body, JSON.stringify(links), delivery,
        intOrNull(m.relaySeq), intOrNull(m.relayEpoch), m.remoteEventId,
        m.remoteCreatedAt ? normalizeIso(m.remoteCreatedAt, now) : null, now, now,
      );
      if (r.changes !== 1) continue;
      inserted.push(id);
      if (author !== 'local') agentEvidence = true;
      if (author === 'agent' && (mkind === 'text' || mkind === 'delivery_report')) {
        unreadInserted = true;
        roundTripCandidate = true;
      }
      if (mkind === 'delivery_report') deliveryReportInserted = true;
    }

    // 3. receipts (scoped to this connection's agent)
    const sentState = kind === 'bridge' ? 'on_bridge' : 'sent';
    const receiptIds: string[] = [];
    for (const rc of batch.receipts ?? []) {
      if (typeof rc.localMessageId !== 'string' || rc.localMessageId === '') continue;
      if (rc.event !== 'picked_up' && rc.event !== 'acked' && rc.event !== 'declined') continue;
      const at = normalizeIso(rc.at, now);
      const ack = rc.event === 'picked_up' ? null : rc.event;
      const r = core.stmt(
        `UPDATE persistent_agent_messages
            SET picked_up_at  = COALESCE(picked_up_at, ?),
                remote_ack    = CASE WHEN ? IS NOT NULL THEN ? ELSE remote_ack END,
                remote_ack_at = CASE WHEN ? IS NOT NULL THEN COALESCE(remote_ack_at, ?) ELSE remote_ack_at END,
                send_state    = CASE WHEN send_state IN ('queued','ambiguous','in_flight','creating') THEN ? ELSE send_state END,
                sent_at       = COALESCE(sent_at, ?),
                connection_id = CASE WHEN send_state IN ('queued','ambiguous') THEN ? ELSE connection_id END,
                updated_at    = ?
          WHERE id = ? AND agent_id = ? AND direction = 'out'`,
      ).run(at, ack, ack, ack, at, sentState, at, connectionId, now, rc.localMessageId, agentId);
      if (r.changes === 1) receiptIds.push(rc.localMessageId);
    }

    // 4. activity
    let activityInserted = 0;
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
      const r = core.stmt(
        `INSERT INTO persistent_agent_events (id, agent_id, connection_id, remote_event_id, remote_scope,
           type, summary, payload_json, occurred_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(connection_id, remote_event_id) DO NOTHING`,
      ).run(
        core.newId(), agentId, connectionId, ev.remoteEventId, typeof ev.remoteScope === 'string' ? ev.remoteScope : null,
        isOneOf(ACTIVITY_TYPES, ev.type) ? ev.type : 'unknown',
        typeof ev.summary === 'string' ? cut(sanitizeInboundBody(ev.summary), MAX_SUMMARY_CHARS) : null,
        payload, normalizeIso(ev.occurredAt, now), now,
      );
      activityInserted += r.changes;
    }

    // 5. delivery hints
    let validHints = 0;
    for (const h of batch.deliveryHints ?? []) {
      if (!isValidLink(h.prUrl) || typeof h.remoteEventId !== 'string' || h.remoteEventId === '') continue;
      validHints += 1;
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

    // 6. usage (a cumulative snapshot replaces the row; an older one never overwrites a newer one)
    let usageReplaced = 0;
    for (const u of batch.usage ?? []) {
      if (typeof u.remoteScope !== 'string' || u.remoteScope === '') continue;
      const r = core.stmt(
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
      );
      usageReplaced += r.changes;
    }

    const evidence = agentEvidence || receiptIds.length > 0 || activityInserted > 0;
    const emits: Emit[] = [];
    if (inserted.length > 0) emits.push(th(agentId, 'messages', inserted));
    if (receiptIds.length > 0) emits.push(th(agentId, 'receipts', receiptIds));
    if (activityInserted > 0) emits.push(th(agentId, 'activity', []));
    if (usageReplaced > 0) emits.push(th(agentId, 'usage', []));
    if (unreadInserted) emits.push(a('unread', agentId));

    const base: ApplyInboundResult = {
      insertedMessageIds: inserted, receiptsApplied: receiptIds.length, activityInserted, usageReplaced,
      evidence, becameVerified: false, observedAdded: [], fenced,
    };
    if (fenced) return { result: base, emits };

    // 7. observed flags (round-trip is derived only for native connections; a Bridge connection is
    //    verified only by what the connector observed)
    const observedNow = new Set<VerifiedFlag>((batch.observed ?? []).filter((f) => isOneOf(VERIFIED_FLAGS, f)));
    if (kind === 'native' && roundTripCandidate) {
      const sentBefore = core.stmt(
        `SELECT 1 FROM persistent_agent_messages WHERE connection_id = ? AND direction = 'out' AND sent_at IS NOT NULL LIMIT 1`,
      ).get(connectionId);
      if (sentBefore !== undefined) observedNow.add('round-trip');
    }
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

    // 8. connection update
    let state = conn.state;
    let verifiedAt = conn.verified_at;
    let authRetryAt = conn.auth_retry_at;
    let errorKind = conn.error_kind;
    let lastError = conn.last_error;
    if (state === 'pending' && observedNow.has('round-trip')) {
      state = 'verified';
      verifiedAt = verifiedAt ?? now;
    } else if (state === 'stale' && evidence) {
      state = 'verified';
    } else if (state === 'auth_failed') {
      state = verifiedAt !== null ? 'verified' : 'pending';
      authRetryAt = null;
      errorKind = null;
      lastError = null;
    }
    const remoteJson = mergeRemoteJson(conn.remote_json, batch.remotePatch);
    let lastSeenAt = conn.last_seen_at;
    if (evidence) {
      if (batch.lastSeenAt !== undefined) {
        const batchSeen = normalizeIso(batch.lastSeenAt, now);
        lastSeenAt = (conn.last_seen_at ?? '') > batchSeen ? conn.last_seen_at : batchSeen;
      } else {
        lastSeenAt = now;
      }
    }
    const remoteStatusJson = batch.remoteStatus !== undefined && isOneOf(REMOTE_STATUSES, batch.remoteStatus)
      ? JSON.stringify({ status: batch.remoteStatus, at: now })
      : conn.remote_status_json;
    const relayEpoch = typeof batch.cursorEpoch === 'number' && Number.isInteger(batch.cursorEpoch)
      ? batch.cursorEpoch
      : conn.relay_epoch;
    core.stmt(
      `UPDATE persistent_agent_connections
          SET inbound_cursor = ?, relay_epoch = ?, capabilities_json = ?, rate_limited_until = NULL,
              remote_status_json = ?, remote_json = ?, last_seen_at = ?, state = ?, verified_at = ?,
              auth_retry_at = ?, error_kind = ?, last_error = ?, updated_at = ?
        WHERE id = ?`,
    ).run(
      batch.nextCursor ?? null, relayEpoch, JSON.stringify(caps), remoteStatusJson, remoteJson, lastSeenAt,
      state, verifiedAt, authRetryAt, errorKind, lastError, now, connectionId,
    );

    // 9. a pull succeeded, so the connection's credential works again
    let credentialFlipped = false;
    if (conn.credential_id !== null) {
      const c = core.stmt(
        `UPDATE vendor_credentials SET state = 'ok', last_error = NULL, last_verified_at = ?, updated_at = ?
          WHERE id = ? AND state = 'auth_failed'`,
      ).run(now, now, conn.credential_id);
      credentialFlipped = c.changes === 1;
    }

    const connectionChanged = state !== conn.state || observedAdded.length > 0 || lastSeenAt !== conn.last_seen_at
      || remoteJson !== conn.remote_json || conn.rate_limited_until !== null
      || remoteStatusJson !== conn.remote_status_json;
    if (connectionChanged) emits.push(a('connection', agentId));
    if (credentialFlipped) emits.push(a('credentials', null));
    return {
      result: { ...base, becameVerified: conn.state === 'pending' && state === 'verified', observedAdded },
      emits,
    };
  });
}

export async function enqueueOutbound(
  core: StoreCore,
  agentId: string,
  m: { kind: 'text' | 'brief'; body: string; links: string[]; isProbe?: boolean; connectionId?: string; author?: 'user' | 'local' },
): Promise<{ messageId: string }> {
  return core.write(agentId, () => {
    const now = core.iso();
    const agent = getAgentRow(core, agentId);
    if (!agent) throw new AgentNotFoundError(agentId);
    if (agent.archived_at !== null) throw new AgentNotSendableError('archived');
    let target: ConnectionRow | null;
    if (m.connectionId !== undefined) {
      target = getConnectionRow(core, m.connectionId);
      if (!target || target.agent_id !== agentId) throw new ConnectionNotFoundError(m.connectionId);
    } else {
      target = getCurrentConnection(core, agentId);
    }
    if (!target) throw new AgentNotSendableError('no_connection');
    if (target.state === 'revoked' && m.isProbe !== true) throw new AgentNotSendableError('revoked');
    const id = insertOutboundRow(core, agentId, target.id, {
      kind: m.kind, body: m.body, links: m.links, isProbe: m.isProbe === true, author: m.author ?? 'user',
    }, now);
    return { result: { messageId: id }, emits: [th(agentId, 'messages', [id])] };
  });
}

/** Single-statement claim of the oldest claimable queued row (plain `?` params). No emit. */
export async function claimOutbound(core: StoreCore, agentId: string, nowDate: Date): Promise<ClaimedMessage | null> {
  return core.write(agentId, () => {
    const nowIso = nowDate.toISOString();
    const row = core.stmt(
      `UPDATE persistent_agent_messages
          SET send_state = 'in_flight',
              send_attempts = send_attempts + 1,
              claim_generation = (SELECT c.generation FROM persistent_agent_connections c
                                   WHERE c.id = persistent_agent_messages.connection_id),
              updated_at = ?
        WHERE id = (${CLAIM_INNER_SELECT})
          AND send_state = 'queued'
      RETURNING rowid AS _rowid, *`,
    ).get(nowIso, agentId, nowIso, nowIso) as ClaimedMessage | undefined;
    return { result: row ?? null, emits: [] };
  });
}

export async function settleOutbound(
  core: StoreCore,
  messageId: string,
  claim: { connectionId: string; generation: number },
  outcome: SettleOutcome,
): Promise<SettleResult> {
  const row0 = getMessageRow(core, messageId);
  return core.write(row0?.agent_id ?? GLOBAL_QUEUE, () => {
    const now = core.iso();
    const row = getMessageRow(core, messageId);
    if (!row) return { result: 'ignored', emits: [] };
    const claimConn = getConnectionRow(core, claim.connectionId);
    const matching = row.send_state === 'in_flight' && row.connection_id === claim.connectionId
      && row.claim_generation === claim.generation;
    const emit = [th(row.agent_id, 'messages', [messageId])];

    const applySuccess = (receipt: Extract<SettleOutcome, { ok: true }>['receipt'], connectionId: string): void => {
      core.stmt(
        `UPDATE persistent_agent_messages
            SET send_state = ?, sent_at = ?, remote_event_id = COALESCE(?, remote_event_id), remote_out_seq = ?,
                connection_id = ?, last_error = NULL, next_attempt_at = NULL, updated_at = ?
          WHERE id = ?`,
      ).run(
        receipt.state === 'on_bridge' ? 'on_bridge' : 'sent', normalizeIso(receipt.acceptedAt, now),
        receipt.remoteEventId ?? null, intOrNull(receipt.remoteOutSeq), connectionId, now, messageId,
      );
    };

    if (matching) {
      const fenced = !claimConn || claimConn.generation !== claim.generation;
      if (outcome.ok) {
        applySuccess(outcome.receipt, claim.connectionId);
      } else {
        const err = cut(outcome.error, MAX_ERROR_CHARS);
        if (outcome.maybeDelivered) {
          core.stmt(
            `UPDATE persistent_agent_messages SET send_state = 'ambiguous', next_attempt_at = ?, last_error = ?, updated_at = ?
              WHERE id = ?`,
          ).run(fenced ? null : outcome.nextAttemptAt, err, now, messageId);
        } else {
          switch (outcome.kind) {
            case 'invalid':
            case 'permanent':
              core.stmt(
                `UPDATE persistent_agent_messages SET send_state = 'failed', next_attempt_at = NULL, last_error = ?, updated_at = ?
                  WHERE id = ?`,
              ).run(err, now, messageId);
              break;
            case 'not_found':
            case 'revoked':
              core.stmt(
                `UPDATE persistent_agent_messages SET send_state = 'queued', next_attempt_at = NULL, last_error = ?, updated_at = ?
                  WHERE id = ?`,
              ).run(err, now, messageId);
              break;
            case 'paused':
            case 'auth':
            case 'device_auth':
            case 'not_entitled':
            case 'upgrade_required':
              // Not an attempt the message could have succeeded at: refund it.
              core.stmt(
                `UPDATE persistent_agent_messages
                    SET send_state = 'queued', next_attempt_at = NULL, send_attempts = MAX(send_attempts - 1, 0),
                        last_error = ?, updated_at = ?
                  WHERE id = ?`,
              ).run(err, now, messageId);
              break;
            case 'rate_limited':
            case 'retryable':
            case 'conflict':
              core.stmt(
                `UPDATE persistent_agent_messages SET send_state = 'queued', next_attempt_at = ?, last_error = ?, updated_at = ?
                  WHERE id = ?`,
              ).run(fenced ? null : outcome.nextAttemptAt, err, now, messageId);
              break;
          }
        }
      }
      return { result: fenced ? 'applied_fenced' : 'applied', emits: emit };
    }

    if (!outcome.ok) return { result: 'ignored', emits: [] };
    const claimLive = claimConn !== null && claimConn.is_current === 1 && claimConn.state !== 'revoked';
    if ((row.send_state === 'queued' || row.send_state === 'ambiguous')
      && (outcome.receipt.state === 'sent' || claimLive)) {
      applySuccess(outcome.receipt, claim.connectionId);
      return { result: 'applied_fenced', emits: emit };
    }
    core.stmt(
      `INSERT INTO persistent_agent_events (id, agent_id, connection_id, remote_event_id, remote_scope, type,
         summary, payload_json, occurred_at, created_at)
       VALUES (?, ?, ?, ?, NULL, 'late_receipt', NULL, ?, ?, ?)
       ON CONFLICT(connection_id, remote_event_id) DO NOTHING`,
    ).run(
      core.newId(), row.agent_id, claim.connectionId, `late:${messageId}:${claim.generation}`,
      JSON.stringify({ messageId, state: outcome.receipt.state, acceptedAt: normalizeIso(outcome.receipt.acceptedAt, now) }),
      now, now,
    );
    return { result: 'late_receipt', emits: emit };
  });
}

/** Boot: every in-flight send may or may not have reached the server. */
export async function requeueInFlightAsAmbiguous(core: StoreCore): Promise<number> {
  return core.write(GLOBAL_QUEUE, () => {
    const r = core.stmt(
      `UPDATE persistent_agent_messages SET send_state = 'ambiguous', next_attempt_at = NULL, updated_at = ?
        WHERE direction = 'out' AND send_state IN ('in_flight', 'creating')`,
    ).run(core.iso());
    return { result: r.changes, emits: r.changes > 0 ? [a('agents', null)] : [] };
  });
}

export async function demoteInFlightToAmbiguous(core: StoreCore, connectionId: string): Promise<number> {
  return core.write(queueKeyForConnection(core, connectionId), () => {
    const row = getConnectionRow(core, connectionId);
    const r = core.stmt(
      `UPDATE persistent_agent_messages SET send_state = 'ambiguous', next_attempt_at = NULL, updated_at = ?
        WHERE direction = 'out' AND send_state IN ('in_flight', 'creating') AND connection_id = ?`,
    ).run(core.iso(), connectionId);
    const emits = r.changes > 0 && row ? [th(row.agent_id, 'messages', [])] : [];
    return { result: r.changes, emits };
  });
}

export async function applyReconcile(
  core: StoreCore,
  connectionId: string,
  results: readonly ReconcileResult[],
  nextAttemptAt: (attempts: number) => string,
): Promise<void> {
  return core.write(queueKeyForConnection(core, connectionId), () => {
    const now = core.iso();
    const conn = getConnectionRow(core, connectionId);
    if (!conn) return { result: undefined, emits: [] };
    const ids: string[] = [];
    for (const res of results) {
      const row = core.stmt(
        `SELECT reconcile_attempts FROM persistent_agent_messages
          WHERE id = ? AND connection_id = ? AND direction = 'out' AND send_state = 'ambiguous'`,
      ).get(res.messageId, connectionId) as { reconcile_attempts: number } | undefined;
      if (!row) continue;
      if (res.outcome === 'found') {
        core.stmt(
          `UPDATE persistent_agent_messages
              SET send_state = ?, sent_at = COALESCE(sent_at, ?), remote_event_id = COALESCE(?, remote_event_id),
                  remote_out_seq = COALESCE(?, remote_out_seq), reconcile_attempts = 0, next_attempt_at = NULL,
                  last_error = NULL, updated_at = ?
            WHERE id = ?`,
        ).run(
          res.receipt.state === 'on_bridge' ? 'on_bridge' : 'sent', normalizeIso(res.receipt.acceptedAt, now),
          res.receipt.remoteEventId ?? null, intOrNull(res.receipt.remoteOutSeq), now, res.messageId,
        );
      } else if (res.outcome === 'not_found') {
        core.stmt(
          `UPDATE persistent_agent_messages
              SET send_state = 'queued', next_attempt_at = NULL, reconcile_attempts = 0, updated_at = ?
            WHERE id = ?`,
        ).run(now, res.messageId);
      } else {
        const attempts = row.reconcile_attempts + 1;
        if (conn.is_current === 0 && attempts >= RECONCILE_GIVE_UP_AFTER) {
          core.stmt(
            `UPDATE persistent_agent_messages
                SET send_state = 'failed', reconcile_attempts = ?, next_attempt_at = NULL, last_error = ?, updated_at = ?
              WHERE id = ?`,
          ).run(attempts, UNDELIVERABLE_COPY, now, res.messageId);
        } else {
          core.stmt(
            `UPDATE persistent_agent_messages SET reconcile_attempts = ?, next_attempt_at = ?, updated_at = ?
              WHERE id = ?`,
          ).run(attempts, nextAttemptAt(attempts), now, res.messageId);
        }
      }
      ids.push(res.messageId);
    }
    return { result: undefined, emits: ids.length > 0 ? [th(conn.agent_id, 'messages', ids)] : [] };
  });
}

export async function markThreadRead(
  core: StoreCore,
  agentId: string,
  upToMessageId?: string,
): Promise<{ unread: number }> {
  return core.write(agentId, () => {
    const now = core.iso();
    const upTo = upToMessageId ?? null;
    const r = core.stmt(
      `UPDATE persistent_agent_messages SET read_at = ?, updated_at = ?
        WHERE agent_id = ? AND direction = 'in' AND read_at IS NULL
          AND (? IS NULL OR (created_at, rowid) <= (SELECT created_at, rowid FROM persistent_agent_messages WHERE id = ?))`,
    ).run(now, now, agentId, upTo, upTo);
    const unread = unreadCount(core, agentId);
    const emits = r.changes > 0
      ? [th(agentId, 'read', []), a('unread', agentId)]
      : [];
    return { result: { unread }, emits };
  });
}
