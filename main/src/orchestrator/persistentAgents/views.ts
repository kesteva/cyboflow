/**
 * Pure row → view builders for persistent agents (main → renderer shapes from shared/types/persistentAgents).
 *
 * The connector lookup is passed in as a function typed with `import type` only, so this orchestrator file
 * never imports services/* at runtime. No secret column is ever read here (CredentialRow has no ciphertext).
 */
import {
  REVOKE_SURFACE_AFTER,
  THREAD_BAND_LEGACY,
  THREAD_BAND_PENDING,
  THREAD_BAND_SEQUENCED,
  threadOrderKey,
  type ActivityView,
  type AgentThreadDeleteStatusView,
  type AgentThreadDeliveryView,
  type AgentThreadDigestView,
  type AgentThreadMemberView,
  type AgentThreadReceiptView,
  type AgentThreadSenderView,
  type AgentThreadSummaryView,
  type AgentView,
  type MessageAuthor,
  type MessageDirection,
  type MessageKind,
  type SendState,
  type ConnectorAvailability,
  type ConnectionView,
  type CredentialReference,
  type CredentialView,
  type LinkView,
  type PairedClientView,
  type PendingSwitchView,
  type RetiredConnectionView,
  type ThreadMessageView,
  type ThreadPostState,
  type ThreadRecordKind,
  type ThreadSenderKind,
  type UsageCoverage,
  type UsageView,
  type VerifyFact,
} from '../../../../shared/types/persistentAgents';
import { TURN_LIMIT_DEFAULT, type ThreadDeliveryState, type ThreadSystemView } from '../../../../shared/types/relayProtocol';
import type { AgentConnector, ConnectionHandle } from '../../services/persistentAgents/connectorContract';
import type { AgentConnectionsData } from './persistentAgentStore';
import {
  parseCapabilities,
  parseLinks,
  parseRemote,
  parseRemoteStatus,
  parseVerifyFacts,
  toActivityType,
  toConnectionHandle,
  toConnectionState,
  toConnectorKind,
  toCredentialState,
  toCredentialVendor,
  toMessageAuthor,
  toMessageDirection,
  toMessageKind,
  toRemoteRevokeState,
  toSendState,
  toSwapState,
  toTransport,
  toUsageCoverage,
  toVendor,
  isHomeThreadRow,
  parseIdList,
  parseSystemView,
  toDeliveryState,
  toPostStateOrNull,
  toRecordKind,
  toSenderKind,
  agentRegistration,
  toSkipReason,
  toThreadBand,
  toDeleteLedgerState,
  type AgentRow,
  type ConnectionRow,
  type CredentialRow,
  type DeleteLedgerRow,
  type DeliveryRow,
  type EventRow,
  type MessageRow,
  type ThreadMemberRow,
  type ThreadMessageRow,
  type ThreadRow,
  type UsageRow,
} from './rows';

/** The slice of a registered connector the views need. */
export type ViewConnector = Pick<AgentConnector, 'definition' | 'availability'> & Partial<Pick<AgentConnector, 'describeFacts'>>;
/** Registered connector by id, or undefined when not registered in this build. */
export type ConnectorLookup = (connectorId: string) => ViewConnector | undefined;

export const CONNECTOR_DISABLED_COPY = 'Connector disabled';
export const DISABLED_AVAILABILITY: ConnectorAvailability = {
  state: 'disabled', message: CONNECTOR_DISABLED_COPY, retryAt: null,
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

export function toLinkViews(urls: readonly string[]): LinkView[] {
  const out: LinkView[] = [];
  for (const url of urls) {
    const domain = hostOf(url);
    if (domain !== null) out.push({ url, domain });
  }
  return out;
}

/** remote_json.pairedClient → view (pairedAt epoch ms or ISO → ISO); anything malformed → null. */
export function toPairedClientView(remote: Record<string, unknown>): PairedClientView | null {
  const p = remote.pairedClient;
  if (!isRecord(p) || typeof p.redirectHost !== 'string') return null;
  let pairedAt: string | null = null;
  if (typeof p.pairedAt === 'number' && Number.isFinite(p.pairedAt)) pairedAt = new Date(p.pairedAt).toISOString();
  else if (typeof p.pairedAt === 'string' && !Number.isNaN(Date.parse(p.pairedAt))) pairedAt = new Date(p.pairedAt).toISOString();
  if (pairedAt === null) return null;
  return { name: typeof p.name === 'string' ? p.name : null, redirectHost: p.redirectHost, pairedAt };
}

export interface ConnectionViewContext {
  lookup: ConnectorLookup;
  agent: AgentRow;
  credentials: ReadonlyMap<string, CredentialRow>;
}

/** The handle for availability(h)/describeFacts(h). */
export function handleForView(conn: ConnectionRow, ctx: ConnectionViewContext): ConnectionHandle {
  const cred = conn.credential_id !== null ? ctx.credentials.get(conn.credential_id) ?? null : null;
  return toConnectionHandle(conn, ctx.agent, cred ? cred.version : null);
}

/** Live facts when the connector implements describeFacts, else the stored verify_json ([] on failure). */
export function factsFor(conn: ConnectionRow, ctx: ConnectionViewContext): VerifyFact[] {
  const connector = ctx.lookup(conn.connector_id);
  if (connector?.describeFacts) {
    try {
      return connector.describeFacts(handleForView(conn, ctx));
    } catch {
      return parseVerifyFacts(conn.verify_json);
    }
  }
  return parseVerifyFacts(conn.verify_json);
}

export function buildConnectionView(conn: ConnectionRow, ctx: ConnectionViewContext): ConnectionView {
  const connector = ctx.lookup(conn.connector_id);
  const remote = parseRemote(conn.remote_json);
  const cred = conn.credential_id !== null ? ctx.credentials.get(conn.credential_id) ?? null : null;
  let availability: ConnectorAvailability = DISABLED_AVAILABILITY;
  if (connector) {
    try {
      availability = connector.availability(handleForView(conn, ctx));
    } catch {
      availability = DISABLED_AVAILABILITY;
    }
  }
  // A connection mirrored from the account directory carries the URLs the directory reported (none once revoked).
  const mcpUrl = typeof remote.mcpUrl === 'string' && remote.mcpUrl !== '' ? remote.mcpUrl : null;
  const httpBase = typeof remote.httpBase === 'string' && remote.httpBase !== '' ? remote.httpBase : null;
  const revokeState = toRemoteRevokeState(conn.remote_revoke_state);
  return {
    id: conn.id,
    kind: toConnectorKind(conn.kind),
    connectorId: conn.connector_id,
    connectorVersion: conn.connector_version,
    connectorDisplayName: connector ? connector.definition.displayName : CONNECTOR_DISABLED_COPY,
    transport: toTransport(conn.transport),
    state: toConnectionState(conn.state),
    isCurrent: conn.is_current === 1,
    lastSeenAt: conn.last_seen_at,
    verifiedAt: conn.verified_at,
    createdAt: conn.created_at,
    remoteStatus: parseRemoteStatus(conn.remote_status_json),
    rateLimitedUntil: conn.rate_limited_until,
    capabilities: parseCapabilities(conn.capabilities_json, connector?.definition.capabilities),
    availability,
    credential: cred
      ? { id: cred.id, label: cred.label, fingerprint: cred.fingerprint, state: toCredentialState(cred.state) }
      : null,
    endpoints: mcpUrl !== null || httpBase !== null ? { mcpUrl, httpBase } : null,
    mirrored: remote.directoryMirror === true,
    pairedClient: toPairedClientView(remote),
    verifyFacts: factsFor(conn, ctx),
    remoteRevoke: revokeState === null
      ? null
      : {
        state: revokeState,
        attempts: conn.remote_revoke_attempts,
        lastError: conn.remote_revoke_error,
        surfaced: conn.remote_revoke_attempts >= REVOKE_SURFACE_AFTER,
      },
    lastError: conn.last_error,
  };
}

export interface AgentViewInput {
  agent: AgentRow;
  connections: AgentConnectionsData;
  unreadCount: number;
  lastMessageAt: string | null;
  credentials: ReadonlyMap<string, CredentialRow>;
}

export function buildAgentView(input: AgentViewInput, lookup: ConnectorLookup): AgentView {
  const ctx: ConnectionViewContext = { lookup, agent: input.agent, credentials: input.credentials };
  const { current, swap, retired } = input.connections;
  let pendingSwitch: PendingSwitchView | null = null;
  if (swap) {
    const swapState = toSwapState(swap.swap_state);
    if (swapState !== null) {
      pendingSwitch = {
        connectionId: swap.id,
        swapState,
        startedAt: swap.swap_started_at ?? swap.created_at,
        waiting: swap.swap_error,
        connection: buildConnectionView(swap, ctx),
      };
    }
  }
  const retiredConnections: RetiredConnectionView[] = [];
  for (const r of retired) {
    const state = r.remote_revoke_state;
    if (state !== 'pending' && state !== 'gave_up') continue;
    const connector = lookup(r.connector_id);
    retiredConnections.push({
      connectionId: r.id,
      connectorDisplayName: connector ? connector.definition.displayName : CONNECTOR_DISABLED_COPY,
      remoteRevoke: { state, attempts: r.remote_revoke_attempts, lastError: r.remote_revoke_error },
    });
  }
  return {
    id: input.agent.id,
    handle: input.agent.handle,
    displayName: input.agent.display_name,
    vendor: toVendor(input.agent.vendor),
    githubLogin: input.agent.github_login,
    archivedAt: input.agent.archived_at,
    createdAt: input.agent.created_at,
    unreadCount: input.unreadCount,
    lastMessageAt: input.lastMessageAt,
    connection: current ? buildConnectionView(current, ctx) : null,
    pendingSwitch,
    lastSwitchError: input.connections.lastSwitchError,
    retiredConnections,
    registration: agentRegistration(input.agent),
    accountHandle: input.agent.relay_handle ?? null,
    adopted: input.agent.directory_state === 'adopted',
  };
}

/** COALESCE(lastMessageAt, createdAt) DESC (ISO strings sort lexically). */
export function sortAgentViews(views: AgentView[]): AgentView[] {
  return [...views].sort((a, b) => {
    const ka = a.lastMessageAt ?? a.createdAt;
    const kb = b.lastMessageAt ?? b.createdAt;
    return ka < kb ? 1 : ka > kb ? -1 : 0;
  });
}

function parseDelivery(json: string | null): ThreadMessageView['delivery'] {
  if (!json) return null;
  try {
    const v: unknown = JSON.parse(json);
    if (!isRecord(v) || typeof v.prUrl !== 'string') return null;
    const prDomain = hostOf(v.prUrl);
    if (prDomain === null) return null;
    return {
      prUrl: v.prUrl,
      prDomain,
      summary: typeof v.summary === 'string' ? v.summary : null,
      briefId: typeof v.briefId === 'string' ? v.briefId : null,
    };
  } catch {
    return null;
  }
}

function legacySender(author: MessageAuthor, agentId: string): AgentThreadSenderView {
  if (author === 'user') return { kind: 'user', agentId: null, handle: null, displayName: null };
  if (author === 'agent') return { kind: 'agent', agentId, handle: null, displayName: null };
  return { kind: 'system', agentId: null, handle: null, displayName: null };
}

/** A row of the pre-thread message table (its thread is the agent's home thread, whose id is the agent id). */
export function buildThreadMessageView(row: MessageRow): ThreadMessageView {
  const direction = toMessageDirection(row.direction);
  const outbound = direction === 'out';
  const author = toMessageAuthor(row.author);
  return {
    id: row.id,
    connectionId: row.connection_id,
    direction,
    author: toMessageAuthor(row.author),
    kind: toMessageKind(row.kind),
    body: row.body,
    links: toLinkViews(parseLinks(row.links_json)),
    delivery: parseDelivery(row.delivery_json),
    createdAt: row.created_at,
    remoteCreatedAt: row.remote_created_at,
    isProbe: row.is_probe === 1,
    sendState: outbound && row.send_state !== null ? toSendState(row.send_state) : null,
    sendAttempts: outbound ? row.send_attempts : 0,
    nextAttemptAt: outbound ? row.next_attempt_at : null,
    lastError: outbound ? row.last_error : null,
    sentAt: outbound ? row.sent_at : null,
    pickedUpAt: outbound ? row.picked_up_at : null,
    remoteAck: outbound && (row.remote_ack === 'acked' || row.remote_ack === 'declined') ? row.remote_ack : null,
    readAt: direction === 'in' ? row.read_at : null,
    threadId: row.agent_id,
    recordId: null,
    band: THREAD_BAND_LEGACY,
    orderKey: threadOrderKey(THREAD_BAND_LEGACY, row._rowid),
    epoch: null,
    seq: null,
    sender: legacySender(author, row.agent_id),
    addressed: { all: author === 'user', agentIds: [] },
    postState: null,
    deliveries: [],
    held: false,
    digested: false,
    receipt: null,
    digest: null,
    moveTargetThreadIds: [],
    systemCode: null,
    system: null,
    movedByUser: false,
    expiresAt: null,
    notInAccount: false,
  };
}

// ---------------------------------------------------------------------------
// Agent threads (migration 154 rows → views)
// ---------------------------------------------------------------------------

/** The agent rows a thread view resolves handles and names from (missing = not on this machine yet). */
export type AgentRowLookup = ReadonlyMap<string, AgentRow>;

export function buildDeliveryView(row: DeliveryRow): AgentThreadDeliveryView {
  const state = toDeliveryState(row.state);
  return {
    agentId: row.agent_id,
    state,
    reason: state === 'skipped' ? toSkipReason(row.reason) : null,
    addressed: row.addressed === 1,
    at: row.at,
  };
}

/** The pre-thread send fields the D1 renderer reads (deriveSendLabel), derived from a post and its deliveries. */
export interface LegacySendFields {
  sendState: SendState | null;
  pickedUpAt: string | null;
  remoteAck: 'acked' | 'declined' | null;
}

const PICKED_UP_STATES: readonly ThreadDeliveryState[] = ['picked_up', 'accepted', 'declined'];
const UNDELIVERED_TERMINAL: readonly ThreadDeliveryState[] = ['skipped', 'expired', 'too_large'];

/**
 * Map a user record's post state and deliveries onto the pre-thread send fields:
 * pending → queued; outcome_unknown → ambiguous; failed → failed; posted → on_bridge, or failed when every
 * delivery ended without a pickup (skipped, expired, too large). The earliest pickup among the deliveries
 * gives pickedUpAt; any accepted delivery gives 'acked', else any declined one 'declined'.
 * A record that is not the user's has no send fields.
 */
export function legacySendFields(
  senderKind: ThreadSenderKind,
  postState: ThreadPostState | null,
  deliveries: readonly AgentThreadDeliveryView[],
): LegacySendFields {
  if (senderKind !== 'user') return { sendState: null, pickedUpAt: null, remoteAck: null };
  let pickedUpAt: string | null = null;
  let accepted = false;
  let declined = false;
  for (const d of deliveries) {
    if (PICKED_UP_STATES.includes(d.state)) {
      const at = d.at ?? '';
      if (pickedUpAt === null || (at !== '' && at < pickedUpAt)) pickedUpAt = d.at ?? pickedUpAt;
    }
    if (d.state === 'accepted') accepted = true;
    if (d.state === 'declined') declined = true;
  }
  const remoteAck = accepted ? 'acked' : declined ? 'declined' : null;
  // A user record seen from another machine carries no post state: it is posted.
  const effective = postState ?? 'posted';
  let sendState: SendState;
  switch (effective) {
    case 'pending': sendState = 'queued'; break;
    case 'outcome_unknown': sendState = 'ambiguous'; break;
    case 'failed': sendState = 'failed'; break;
    case 'posted':
      sendState = deliveries.length > 0 && deliveries.every((d) => UNDELIVERED_TERMINAL.includes(d.state))
        ? 'failed'
        : 'on_bridge';
      break;
  }
  return { sendState, pickedUpAt, remoteAck };
}

function toRemoteAck(v: string | null): 'acked' | 'declined' | null {
  return v === 'acked' || v === 'declined' ? v : null;
}

function recordDirection(sender: ThreadSenderKind): MessageDirection {
  return sender === 'user' ? 'out' : 'in';
}

function recordAuthor(sender: ThreadSenderKind): MessageAuthor {
  return sender === 'user' ? 'user' : sender === 'agent' ? 'agent' : 'relay';
}

function recordMessageKind(kind: ThreadRecordKind): MessageKind {
  return kind === 'message' ? 'text' : kind;
}

/**
 * The receipt line of a user message: the members it went to, leaving out the skipped ones, and how many of those
 * picked it up. Null for a record that is not the user's, or one with no deliveries synced yet.
 */
export function buildReceiptView(
  senderKind: ThreadSenderKind, deliveries: readonly AgentThreadDeliveryView[],
): AgentThreadReceiptView | null {
  if (senderKind !== 'user' || deliveries.length === 0) return null;
  const skipped = deliveries.filter((d) => d.state === 'skipped').length;
  const counted = deliveries.filter((d) => d.state !== 'skipped');
  return { pickedUp: counted.filter((d) => PICKED_UP_STATES.includes(d.state)).length, of: counted.length, skipped };
}

/** Fixed copy of a digest system record. */
export function digestLabel(reason: AgentThreadDigestView['reason'], count: number, part: number, parts: number): string {
  const messages = `${count} ${count === 1 ? 'message' : 'messages'}`;
  const base = reason === 'join'
    ? `Shared the last ${messages} with a new member`
    : `${count} held ${count === 1 ? 'message' : 'messages'} released`;
  return parts > 1 ? `${base} (part ${part} of ${parts})` : base;
}

/** The record ids a digest system record folds (none for any other record). */
export function digestRecordIds(system: ThreadSystemView | null): string[] {
  return system?.code === 'digest' ? [...system.recordIds] : [];
}

function buildDigestView(system: ThreadSystemView | null, messageIds: ReadonlyMap<string, string>): AgentThreadDigestView | null {
  if (system?.code !== 'digest') return null;
  return {
    reason: system.reason,
    round: system.round,
    recordIds: [...system.recordIds],
    messageIds: system.recordIds.map((id) => messageIds.get(id) ?? null),
    forAgentId: system.forAgentId,
    part: system.part,
    parts: system.parts,
    label: digestLabel(system.reason, system.recordIds.length, system.part, system.parts),
  };
}

/**
 * Whether the user can move this row out of its thread (design 6.2): an agent's message or delivery report, in that
 * agent's own home thread (thread id = agent id), sequenced (the relay holds it under a record id), not left behind
 * by a server restore, and not past its expiry (an expired record is no longer served, so it cannot be moved).
 */
export function isMovable(row: ThreadMessageRow, now: string): boolean {
  return row.band === THREAD_BAND_SEQUENCED
    && row.record_id !== null
    && row.sender_kind === 'agent'
    && row.record_kind !== 'system'
    && row.sender_agent_id !== null
    && row.sender_agent_id === row.thread_id
    && row.not_in_account === 0
    && (row.expires_at === null || row.expires_at > now);
}

export interface ThreadMessageViewContext {
  /** This record's deliveries (any order; deliveries of other records are ignored). */
  deliveries: readonly DeliveryRow[];
  agents: AgentRowLookup;
  /** Local message ids by record id, for the records digests fold (absent: none known). */
  messageIdsByRecordId?: ReadonlyMap<string, string>;
  /**
   * For a home thread's page: the group threads its agent is a current member of (store listMoveTargetThreadIds),
   * and the time to judge a record's expiry by (ISO). Absent: nothing can be moved.
   */
  move?: { targetThreadIds: readonly string[]; now: string };
  /**
   * The order key the thread read decided for this row (store/threadReads.ts): it alone knows where a post
   * that stopped was frozen. Absent: derived from the band and position.
   */
  orderKey?: string;
}

/**
 * A row of persistent_agent_thread_messages → ThreadMessageView. Every pre-thread field is filled, so the
 * existing renderer keeps working: band-0 rows read their legacy columns (send state, sent / picked-up time
 * and the remote acknowledgement included, so a copied message keeps its label), other rows derive direction,
 * author, kind and the send fields (legacySendFields) from the record. A band-0 row the cut-over import matched
 * (it carries the record id) also takes a pickup or an acknowledgement from the record's deliveries.
 */
export function buildThreadMessageViewFromRecord(row: ThreadMessageRow, ctx: ThreadMessageViewContext): ThreadMessageView {
  const band = toThreadBand(row.band);
  const senderKind = toSenderKind(row.sender_kind);
  const recordKind = toRecordKind(row.record_kind);
  const postState = toPostStateOrNull(row.post_state);
  const deliveries = ctx.deliveries
    .filter((d) => row.record_id !== null && d.record_id === row.record_id)
    .map(buildDeliveryView)
    .sort((x, y) => (x.agentId < y.agentId ? -1 : x.agentId > y.agentId ? 1 : 0));
  const senderAgent = row.sender_agent_id !== null ? ctx.agents.get(row.sender_agent_id) ?? null : null;
  const system = recordKind === 'system' ? parseSystemView(row.system_json) : null;
  const legacy = band === THREAD_BAND_LEGACY;
  const direction = legacy && row.legacy_direction !== null ? toMessageDirection(row.legacy_direction) : recordDirection(senderKind);
  const outbound = direction === 'out';
  // A pre-cut-over row the bind imported carries the record id: receipts after the import arrive as deliveries.
  const imported = legacy && outbound && deliveries.length > 0 ? legacySendFields('user', 'posted', deliveries) : null;
  const send: LegacySendFields = legacy
    ? {
      sendState: outbound && row.legacy_send_state !== null ? toSendState(row.legacy_send_state) : null,
      pickedUpAt: outbound ? row.legacy_picked_up_at ?? imported?.pickedUpAt ?? null : null,
      remoteAck: outbound ? toRemoteAck(row.legacy_remote_ack) ?? imported?.remoteAck ?? null : null,
    }
    : legacySendFields(senderKind, postState, deliveries);
  const position = band === THREAD_BAND_LEGACY || band === THREAD_BAND_PENDING ? row.order_key : row.seq ?? row.order_key;
  return {
    id: row.id,
    connectionId: legacy ? row.legacy_connection_id : null,
    direction,
    author: legacy && row.legacy_author !== null ? toMessageAuthor(row.legacy_author) : recordAuthor(senderKind),
    kind: legacy && row.legacy_kind !== null ? toMessageKind(row.legacy_kind) : recordMessageKind(recordKind),
    body: row.body,
    links: toLinkViews(parseLinks(row.links_json)),
    delivery: parseDelivery(row.delivery_json),
    createdAt: row.at ?? row.created_at,
    remoteCreatedAt: row.at,
    isProbe: row.is_probe === 1,
    sendState: send.sendState,
    sendAttempts: outbound ? row.post_attempts : 0,
    nextAttemptAt: outbound ? row.next_attempt_at : null,
    lastError: outbound ? row.last_error : null,
    sentAt: !outbound ? null
      : legacy ? row.legacy_sent_at
        : postState !== 'pending' && postState !== 'failed' ? row.at : null,
    pickedUpAt: send.pickedUpAt,
    remoteAck: send.remoteAck,
    readAt: direction === 'in' ? row.read_at : null,
    threadId: row.thread_id,
    recordId: row.record_id,
    band,
    orderKey: ctx.orderKey
      ?? threadOrderKey(band, position, band === THREAD_BAND_LEGACY || band === THREAD_BAND_PENDING ? null : row.epoch),
    // A linked pre-cut-over row stores its record's position only so a clear can find it; it sorts and reads as
    // pre-cut-over.
    epoch: legacy ? null : row.epoch,
    seq: legacy ? null : row.seq,
    sender: {
      kind: senderKind,
      agentId: senderKind === 'agent' ? row.sender_agent_id : null,
      handle: senderKind === 'agent' ? senderAgent?.handle ?? null : null,
      displayName: senderKind === 'agent' ? senderAgent?.display_name ?? null : null,
    },
    addressed: { all: row.addressed_all === 1, agentIds: parseIdList(row.addressed_json) },
    postState,
    deliveries,
    held: deliveries.some((d) => d.state === 'held'),
    digested: deliveries.some((d) => d.state === 'digested') && !deliveries.some((d) => d.state === 'held'),
    receipt: band === THREAD_BAND_LEGACY ? null : buildReceiptView(senderKind, deliveries),
    digest: buildDigestView(system, ctx.messageIdsByRecordId ?? new Map()),
    moveTargetThreadIds: ctx.move && isMovable(row, ctx.move.now) ? [...ctx.move.targetThreadIds] : [],
    systemCode: system?.code ?? null,
    system,
    movedByUser: row.moved_json !== null,
    expiresAt: row.expires_at,
    notInAccount: row.not_in_account === 1,
  };
}

export function buildThreadMemberView(row: ThreadMemberRow, agents: AgentRowLookup): AgentThreadMemberView {
  const agent = agents.get(row.agent_id) ?? null;
  return {
    agentId: row.agent_id,
    handle: agent?.handle ?? null,
    displayName: agent?.display_name ?? null,
    vendor: agent ? toVendor(agent.vendor) : null,
    joinedSeq: row.joined_seq,
  };
}

/** What a clear or delete that has not finished, or was refused, says about why (fixed text, never a server body). */
export const DELETE_STATUS_COPY = {
  refused: 'cyboflow cloud refused it. Nothing was deleted.',
  busy: 'Another delete is still running in your account. This one follows it.',
  rateLimited: 'Too many requests for now. It is tried again shortly.',
  notReached: 'It has not reached cyboflow cloud yet. It is tried again.',
} as const;

/**
 * Why a delete in the ledger has not finished: null while it simply runs (no try failed yet, or the relay took it
 * and is working through it). A refusal has its own fixed reason.
 */
export function deleteLedgerReason(row: Pick<DeleteLedgerRow, 'state' | 'last_error' | 'attempts'>): string | null {
  const state = toDeleteLedgerState(row.state);
  if (state === 'refused') return DELETE_STATUS_COPY.refused;
  if (state !== 'unsent' || row.last_error === null || row.attempts === 0) return null;
  if (row.last_error === 'operation_in_progress') return DELETE_STATUS_COPY.busy;
  if (row.last_error === 'rate_limited') return DELETE_STATUS_COPY.rateLimited;
  return DELETE_STATUS_COPY.notReached;
}

/** The thread's clear or delete as the renderer shows it, from the newest ledger row issued for it (null: none open). */
export function buildThreadDeleteStatus(row: DeleteLedgerRow | null): AgentThreadDeleteStatusView | null {
  if (row === null || row.kind === 'delete_history') return null;
  const state = toDeleteLedgerState(row.state);
  if (state === 'done') return null;
  return {
    action: row.kind === 'clear_thread' ? 'clear' : 'delete',
    state: state === 'refused' ? 'refused' : 'pending',
    reason: deleteLedgerReason(row),
  };
}

export interface ThreadSummaryViewContext {
  /** This thread's member rows (rows of other threads are ignored). */
  members: readonly ThreadMemberRow[];
  agents: AgentRowLookup;
  /** The signed-in account, or null when signed out (then every stamped thread is another account's). */
  identity: { origin: string; accountId: string } | null;
  /** The account no longer holds this thread's older history (derived from the held ranges and gaps). */
  earlierNotKept: boolean;
  /** The newest clear or delete issued here for this thread (null or absent: none). */
  latestDelete?: DeleteLedgerRow | null;
}

export function buildThreadSummaryView(row: ThreadRow, ctx: ThreadSummaryViewContext): AgentThreadSummaryView {
  const home = isHomeThreadRow(row);
  const stamped = row.account_id !== null && row.origin !== null;
  const otherAccount = stamped
    && (ctx.identity === null || ctx.identity.accountId !== row.account_id || ctx.identity.origin !== row.origin);
  const homeAgentId = home ? row.home_agent_id ?? row.id : null;
  // A home thread goes with its agent: archiving the agent archives its private thread on this computer too, so
  // it leaves the rail with the agent. (In a group thread an archived agent stays a member and is skipped.)
  const homeAgentArchived = homeAgentId !== null && (ctx.agents.get(homeAgentId)?.archived_at ?? null) !== null;
  return {
    id: row.id,
    kind: home ? 'home' : 'group',
    title: home ? null : row.title,
    homeAgentId,
    members: ctx.members.filter((m) => m.thread_id === row.id).map((m) => buildThreadMemberView(m, ctx.agents)),
    unreadCount: row.unread_count,
    lastRecordAt: row.head_at,
    round: {
      round: row.round,
      autoUsed: row.auto_used,
      limit: row.turn_limit ?? TURN_LIMIT_DEFAULT,
      paused: row.paused === 1,
      heldCount: row.held_count,
    },
    archived: row.archived === 1 || homeAgentArchived,
    deleting: row.deleting === 1,
    deleteStatus: buildThreadDeleteStatus(ctx.latestDelete ?? null),
    deletedAt: row.deleted_at,
    earlierNotKept: ctx.earlierNotKept,
    notInAccount: row.not_in_account === 1,
    otherAccount,
  };
}

export function buildCredentialView(row: CredentialRow, refs: readonly CredentialReference[]): CredentialView {
  return {
    id: row.id,
    vendor: toCredentialVendor(row.vendor),
    label: row.label,
    fingerprint: row.fingerprint,
    state: toCredentialState(row.state),
    version: row.version,
    lastVerifiedAt: row.last_verified_at,
    createdAt: row.created_at,
    referencedBy: [...refs],
  };
}

export function buildActivityView(row: EventRow): ActivityView {
  return {
    id: row.id,
    connectionId: row.connection_id,
    remoteScope: row.remote_scope,
    type: toActivityType(row.type),
    summary: row.summary,
    payloadJson: row.payload_json,
    occurredAt: row.occurred_at,
  };
}

const COVERAGE_RANK: Record<UsageCoverage, number> = { partial: 0, 'vendor-cumulative': 1, complete: 2 };

export function buildUsageView(agentId: string, rows: readonly UsageRow[]): UsageView {
  const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0, activeSeconds: 0 };
  let coverage: UsageCoverage | 'none' = 'none';
  const out = rows.map((r) => {
    const c = toUsageCoverage(r.coverage);
    if (coverage === 'none' || COVERAGE_RANK[c] < COVERAGE_RANK[coverage]) coverage = c;
    totals.inputTokens += r.input_tokens ?? 0;
    totals.outputTokens += r.output_tokens ?? 0;
    totals.cacheReadTokens += r.cache_read_tokens ?? 0;
    totals.cacheCreationTokens += r.cache_creation_tokens ?? 0;
    totals.costUsd += r.cost_usd ?? 0;
    totals.activeSeconds += r.active_seconds ?? 0;
    return {
      connectionId: r.connection_id,
      remoteScope: r.remote_scope,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      cacheReadTokens: r.cache_read_tokens,
      cacheCreationTokens: r.cache_creation_tokens,
      costUsd: r.cost_usd,
      activeSeconds: r.active_seconds,
      coverage: c,
      computedAt: r.computed_at,
    };
  });
  return { agentId, rows: out, totals, coverage };
}
