/**
 * Row shapes of the persistent-agents tables (migrations 151 and 154) and the pure row → domain helpers the store,
 * the views and the services share. Snake_case fields mirror the DDL exactly.
 *
 * Enums are code-validated (the migration has no CHECK constraints): every mapper narrows with `isOneOf`
 * and falls back to a SAFE default for an unknown value (connection state → 'revoked', send state →
 * 'failed', message kind → 'system'), warning once through the optional logger.
 *
 * Imports: shared types, and `import type` only from services/persistentAgents/connectorContract (erased
 * by tsc, so orchestrator/** keeps its no-runtime-services rule).
 */
import {
  ACTIVITY_TYPES,
  CONNECTION_STATES,
  CONNECTOR_KINDS,
  MESSAGE_AUTHORS,
  MESSAGE_DIRECTIONS,
  MESSAGE_KINDS,
  PERSISTENT_AGENT_TRANSPORTS,
  PERSISTENT_AGENT_VENDORS,
  REMOTE_REVOKE_STATES,
  REMOTE_STATUSES,
  SEND_STATES,
  SWAP_STATES,
  USAGE_COVERAGES,
  VENDOR_CREDENTIAL_STATES,
  VENDOR_CREDENTIAL_VENDORS,
  VERIFIED_FLAGS,
  isOneOf,
  type ActivityType,
  type ConnectionCapabilitiesSnapshot,
  type ConnectionState,
  type ConnectorCapabilities,
  type ConnectorErrorKind,
  type ConnectorKind,
  type MessageAuthor,
  type MessageDirection,
  type MessageKind,
  type PersistentAgentTransport,
  type PersistentAgentVendor,
  type RemoteRevokeState,
  type RemoteStatus,
  type SendState,
  type SwapState,
  type UsageCoverage,
  type VendorCredentialState,
  type VendorCredentialVendor,
  type VerifiedFlag,
  type VerifyFact,
} from '../../../../shared/types/persistentAgents';
import {
  AGENT_DIRECTORY_STATES,
  DELETE_LEDGER_STATES,
  THREAD_BAND_LEGACY,
  THREAD_BANDS,
  THREAD_RANGE_KINDS,
  type AgentDirectoryState,
  type DeleteLedgerState,
  type ThreadBand,
  type ThreadRangeKind,
} from '../../../../shared/types/persistentAgents';
import {
  SHARE_LAST_OPTIONS,
  THREAD_DELIVERY_STATES,
  THREAD_GAP_REASONS,
  THREAD_POST_STATES,
  THREAD_RECORD_KINDS,
  THREAD_SENDER_KINDS,
  THREAD_SKIP_REASONS,
  DIGEST_REASONS,
  isAgentId,
  type ThreadDeliveryState,
  type ThreadEpochStart,
  type ThreadGapReason,
  type ThreadPostState,
  type ThreadRecordKind,
  type ThreadSenderKind,
  type ThreadSkipReason,
  type ThreadSystemView,
} from '../../../../shared/types/relayProtocol';
import type { ConnectionHandle, SendReceipt } from '../../services/persistentAgents/connectorContract';
import type { LoggerLike } from '../types';

// ---------------------------------------------------------------------------
// Rows (exactly the DDL columns)
// ---------------------------------------------------------------------------

export interface AgentRow {
  id: string;
  handle: string;
  display_name: string;
  vendor: string;
  github_login: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  // Migration 154. Optional in the type only so row literals that predate it still type-check; a row read
  // from the database always carries them.
  account_id?: string | null;
  origin?: string | null;
  relay_generation?: number | null;
  directory_state?: string;
  directory_error?: string | null;
  registered_at?: string | null;
  /** Migration 156: the agent's handle in the account directory (NULL until the directory reported it). */
  relay_handle?: string | null;
  /**
   * Migration 160: 1 while a name given on this machine has not reached the account directory yet (a rename while
   * the agent was not registered); NULL otherwise. The feed does not take the directory's name over it.
   */
  directory_name_owed?: number | null;
}

export interface ConnectionRow {
  id: string;
  agent_id: string;
  kind: string;
  connector_id: string;
  connector_version: number;
  transport: string | null;
  state: string;
  credential_id: string | null;
  remote_id: string | null;
  remote_json: string | null;
  inbound_cursor: string | null;
  relay_epoch: number | null;
  capabilities_json: string;
  verify_json: string | null;
  is_current: number;
  generation: number;
  connect_state: string | null;
  swap_state: string | null;
  swap_from_connection_id: string | null;
  swap_started_at: string | null;
  swap_error: string | null;
  remote_revoke_state: string | null;
  remote_revoke_attempts: number;
  remote_revoke_next_at: string | null;
  remote_revoke_error: string | null;
  remote_status_json: string | null;
  rate_limited_until: string | null;
  auth_retry_at: string | null;
  error_kind: string | null;
  last_error: string | null;
  last_seen_at: string | null;
  verified_at: string | null;
  replaced_at: string | null;
  created_at: string;
  updated_at: string;
  /** Migration 154 (optional in the type only, like AgentRow's 154 columns). */
  bind_state?: string | null;
}

export interface MessageRow {
  _rowid: number;
  id: string;
  agent_id: string;
  connection_id: string | null;
  direction: string;
  author: string;
  kind: string;
  body: string;
  links_json: string | null;
  delivery_json: string | null;
  attachments_json: string | null;
  brief_entity_type: string | null;
  brief_entity_id: string | null;
  remote_ref: string | null;
  relay_seq: number | null;
  relay_epoch: number | null;
  remote_out_seq: number | null;
  remote_event_id: string | null;
  remote_created_at: string | null;
  is_probe: number;
  send_state: string | null;
  send_attempts: number;
  reconcile_attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  content_hash: string | null;
  claim_generation: number | null;
  sent_at: string | null;
  picked_up_at: string | null;
  remote_ack: string | null;
  remote_ack_at: string | null;
  read_at: string | null;
  client_correlation_id: string | null;
  intent_id: string | null;
  assignment_generation: number | null;
  created_at: string;
  updated_at: string;
}

/** A vendor_credentials row WITHOUT its ciphertext (only getCredentialCiphertext returns that). */
export interface CredentialRow {
  id: string;
  vendor: string;
  label: string;
  fingerprint: string;
  state: string;
  version: number;
  last_error: string | null;
  last_verified_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface EventRow {
  id: string;
  agent_id: string;
  connection_id: string;
  remote_event_id: string;
  remote_scope: string | null;
  type: string;
  summary: string | null;
  payload_json: string | null;
  occurred_at: string;
  created_at: string;
}

export interface UsageRow {
  connection_id: string;
  remote_scope: string;
  agent_id: string;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  cost_usd: number | null;
  active_seconds: number | null;
  coverage: string;
  computed_at: string;
}

// ---- Agent threads (migration 154) -------------------------------------------------------------

export interface ThreadRow {
  id: string;
  account_id: string | null;
  origin: string | null;
  is_home: number;
  home_agent_id: string | null;
  title: string | null;
  archived: number;
  deleting: number;
  head_epoch: number | null;
  head_seq: number | null;
  head_at: string | null;
  deliveries_head: number;
  synced_seq: number;
  synced_deliveries_head: number;
  cleared_through_epoch: number | null;
  cleared_through_seq: number | null;
  epoch_starts_json: string | null;
  read_through_epoch: number | null;
  read_through_seq: number | null;
  unread_count: number;
  round: number;
  auto_used: number;
  turn_limit: number | null;
  paused: number;
  held_count: number;
  opened_at: string | null;
  not_in_account: number;
  deleted_at: string | null;
  relay_created_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ThreadMemberRow {
  thread_id: string;
  agent_id: string;
  joined_seq: number;
  created_at: string;
  updated_at: string;
}

export interface ThreadMessageRow {
  id: string;
  thread_id: string;
  account_id: string | null;
  origin: string | null;
  band: number;
  order_key: number;
  record_id: string | null;
  client_op_id: string | null;
  epoch: number | null;
  seq: number | null;
  record_kind: string;
  sender_kind: string;
  sender_agent_id: string | null;
  addressed_all: number;
  addressed_json: string | null;
  mentions_json: string | null;
  body: string;
  links_json: string | null;
  system_json: string | null;
  delivery_json: string | null;
  moved_json: string | null;
  imported_from: string | null;
  quota_fallback: number;
  at: string | null;
  expires_at: string | null;
  post_state: string | null;
  post_attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  attempted_epoch: number | null;
  not_in_account: number;
  legacy_direction: string | null;
  legacy_author: string | null;
  legacy_kind: string | null;
  legacy_connection_id: string | null;
  legacy_send_state: string | null;
  legacy_remote_event_id: string | null;
  legacy_sent_at: string | null;
  legacy_picked_up_at: string | null;
  legacy_remote_ack: string | null;
  legacy_remote_ack_at: string | null;
  is_probe: number;
  read_at: string | null;
  created_at: string;
  updated_at: string;
  /** Migration 155: a post that stopped (failed, or outcome unknown) stays right after this position. */
  frozen_after_epoch: number | null;
  frozen_after_seq: number | null;
}

export interface DeliveryRow {
  record_id: string;
  agent_id: string;
  thread_id: string;
  state: string;
  reason: string | null;
  addressed: number;
  at: string | null;
  created_at: string;
  updated_at: string;
}

export interface FeedStateRow {
  origin: string;
  account_id: string;
  epoch: number | null;
  cursor: string | null;
  threads_enabled: number;
  history: string | null;
  history_generation: number | null;
  kept_bytes: number | null;
  quota_bytes: number | null;
  history_full: number;
  store_full: number;
  user_display_name: string | null;
  snapshot_at: string | null;
  last_feed_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface ThreadRangeRow {
  thread_id: string;
  epoch: number;
  from_seq: number;
  to_seq: number;
  kind: string;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface DeleteLedgerRow {
  op_id: string;
  origin: string;
  account_id: string;
  kind: string;
  thread_id: string | null;
  through_epoch: number | null;
  through_seq: number | null;
  history_generation: number | null;
  state: string;
  attempts: number;
  last_error: string | null;
  accepted_at: string | null;
  /** The account epoch this machine last saw the delete accepted under (migration 158); null until accepted. */
  sent_epoch: number | null;
  created_at: string;
  updated_at: string;
}

// ---------------------------------------------------------------------------
// Store operation shapes
// ---------------------------------------------------------------------------

/** The cloud account a thread write or read belongs to (agent-thread rows carry it). */
export interface ThreadsIdentity {
  origin: string;
  accountId: string;
}

/** What createAgent / createPendingConnection insert for the new connection row. */
export interface NewConnectionRow {
  kind: ConnectorKind;
  connectorId: string;
  connectorVersion: number;
  transport: PersistentAgentTransport | null;
  credentialId: string | null;
  descriptor: ConnectorCapabilities;
}

/** A claimed outbound row: claim_generation is always set by the claim. */
export type ClaimedMessage = MessageRow & { claim_generation: number };

export type SettleOutcome =
  | { ok: true; receipt: SendReceipt }
  | { ok: false; kind: ConnectorErrorKind; maybeDelivered: boolean; error: string; nextAttemptAt: string | null };
export type SettleResult = 'applied' | 'applied_fenced' | 'late_receipt' | 'ignored';

export interface ConnectionPatch {
  state?: ConnectionState;
  errorKind?: string | null;
  lastError?: string | null;
  rateLimitedUntil?: string | null;
  authRetryAt?: string | null;
  remoteStatus?: RemoteStatus | null;
  /** With state 'auth_failed': also marks the connection's credential row. */
  credentialStateIfAuth?: 'auth_failed' | 'undecryptable';
}

export interface ApplyInboundResult {
  insertedMessageIds: string[];
  receiptsApplied: number;
  activityInserted: number;
  usageReplaced: number;
  /** Anything agent-originated arrived (agent/relay messages, receipts, activity). */
  evidence: boolean;
  /** pending → verified in this transaction. */
  becameVerified: boolean;
  observedAdded: VerifiedFlag[];
  /** A repair committed while this pull was in flight: content stored, connection row untouched. */
  fenced: boolean;
}

/** One pump target (listPumpTargets). */
export interface PumpTargetRow {
  id: string;
  agent_id: string;
  connector_id: string;
  kind: string;
  state: string;
  is_current: number;
  swap_state: string | null;
  remote_revoke_state: string | null;
  created_at: string;
  last_seen_at: string | null;
  remote_status_json: string | null;
  rate_limited_until: string | null;
  auth_retry_at: string | null;
}

// ---------------------------------------------------------------------------
// Enum narrowing (safe defaults)
// ---------------------------------------------------------------------------

function narrow<T extends string>(
  values: readonly T[],
  v: unknown,
  fallback: T,
  what: string,
  logger?: LoggerLike,
): T {
  if (isOneOf(values, v)) return v;
  logger?.warn('[persistent-agents] unknown enum value in a row; using a safe default', { what, fallback });
  return fallback;
}

export const toConnectionState = (v: unknown, logger?: LoggerLike): ConnectionState =>
  narrow(CONNECTION_STATES, v, 'revoked', 'connection.state', logger);
export const toSendState = (v: unknown, logger?: LoggerLike): SendState =>
  narrow(SEND_STATES, v, 'failed', 'message.send_state', logger);
export const toMessageKind = (v: unknown, logger?: LoggerLike): MessageKind =>
  narrow(MESSAGE_KINDS, v, 'system', 'message.kind', logger);
export const toMessageDirection = (v: unknown, logger?: LoggerLike): MessageDirection =>
  narrow(MESSAGE_DIRECTIONS, v, 'local', 'message.direction', logger);
export const toMessageAuthor = (v: unknown, logger?: LoggerLike): MessageAuthor =>
  narrow(MESSAGE_AUTHORS, v, 'local', 'message.author', logger);
export const toConnectorKind = (v: unknown, logger?: LoggerLike): ConnectorKind =>
  narrow(CONNECTOR_KINDS, v, 'native', 'connection.kind', logger);
export const toVendor = (v: unknown, logger?: LoggerLike): PersistentAgentVendor =>
  narrow(PERSISTENT_AGENT_VENDORS, v, 'other', 'agent.vendor', logger);
export const toCredentialVendor = (v: unknown, logger?: LoggerLike): VendorCredentialVendor =>
  narrow(VENDOR_CREDENTIAL_VENDORS, v, 'anthropic', 'credential.vendor', logger);
export const toCredentialState = (v: unknown, logger?: LoggerLike): VendorCredentialState =>
  narrow(VENDOR_CREDENTIAL_STATES, v, 'undecryptable', 'credential.state', logger);
export const toActivityType = (v: unknown): ActivityType => (isOneOf(ACTIVITY_TYPES, v) ? v : 'unknown');
export const toUsageCoverage = (v: unknown): UsageCoverage => (isOneOf(USAGE_COVERAGES, v) ? v : 'partial');

// Agent threads. Safe defaults never claim more than is known: an unknown delivery state reads as 'queued'
// (nothing happened yet), an unknown own-post state as 'outcome_unknown' (never re-sent on its own, the user
// decides), an unknown sender as 'system' (never the user), an unknown band as the pre-cut-over band.
export const toDeliveryState = (v: unknown, logger?: LoggerLike): ThreadDeliveryState =>
  narrow(THREAD_DELIVERY_STATES, v, 'queued', 'delivery.state', logger);
export const toPostState = (v: unknown, logger?: LoggerLike): ThreadPostState =>
  narrow(THREAD_POST_STATES, v, 'outcome_unknown', 'thread_message.post_state', logger);
export const toSenderKind = (v: unknown, logger?: LoggerLike): ThreadSenderKind =>
  narrow(THREAD_SENDER_KINDS, v, 'system', 'thread_message.sender_kind', logger);
export const toRecordKind = (v: unknown, logger?: LoggerLike): ThreadRecordKind =>
  narrow(THREAD_RECORD_KINDS, v, 'system', 'thread_message.record_kind', logger);
export const toDirectoryState = (v: unknown, logger?: LoggerLike): AgentDirectoryState =>
  narrow(AGENT_DIRECTORY_STATES, v, 'local', 'agent.directory_state', logger);
/** Shown on an agent whose account handle another agent on this machine already uses (a local placeholder). */
export const HANDLE_PLACEHOLDER_COPY =
  'Another agent on this computer already uses this handle. Rename this agent to use it here.';

/** Shown on an agent the directory registered under a provisional handle. */
export const HANDLE_CONFLICT_COPY = 'Another agent in your account already uses this handle. Rename this agent to use it.';

/**
 * Why an agent needs a new handle, if it does. Two different cases, fixed in different places:
 * - 'handle_conflict': the account directory stored it under a provisional handle, because another agent of the
 *   account holds the one it asked for. Account-wide: its rename goes to the directory.
 * - 'local_placeholder': the directory's handle is fine, but another agent on THIS machine already uses it, so
 *   it works here under a placeholder (an adopted agent, or a rename made on another computer that this machine
 *   could not follow). Local only: its rename stays on this machine and never renames it for the other
 *   computers. Once renamed here (directory_error cleared), a local handle that differs from the account's is the
 *   user's choice and is no longer flagged, until the account's handle changes again.
 */
export type AgentRegistration = 'ok' | 'handle_conflict' | 'local_placeholder';

export function agentRegistration(
  row: Pick<AgentRow, 'handle' | 'directory_state' | 'relay_handle' | 'directory_error'>,
): AgentRegistration {
  // An adopted agent stays 'adopted'; its directory conflict is recorded by its reason alone.
  if (row.directory_state === 'handle_conflict' || row.directory_error === HANDLE_CONFLICT_COPY) return 'handle_conflict';
  const relay = row.relay_handle ?? null;
  if (relay !== null && relay !== row.handle && (row.directory_error ?? null) !== null) return 'local_placeholder';
  return 'ok';
}

/** The agent needs a new handle, of either kind (see {@link agentRegistration}). */
export function agentHandleConflict(
  row: Pick<AgentRow, 'handle' | 'directory_state' | 'relay_handle' | 'directory_error'>,
): boolean {
  return agentRegistration(row) !== 'ok';
}
export const toRangeKind = (v: unknown, logger?: LoggerLike): ThreadRangeKind =>
  narrow(THREAD_RANGE_KINDS, v, 'gap', 'thread_range.kind', logger);
export const toGapReason = (v: unknown): ThreadGapReason => (isOneOf(THREAD_GAP_REASONS, v) ? v : 'expired');
/** An unknown ledger state keeps the delete in play: a repeat with its bound is always safe. */
export const toDeleteLedgerState = (v: unknown, logger?: LoggerLike): DeleteLedgerState =>
  narrow(DELETE_LEDGER_STATES, v, 'pending', 'delete_ledger.state', logger);

export function toSkipReason(v: unknown): ThreadSkipReason | null {
  return isOneOf(THREAD_SKIP_REASONS, v) ? v : null;
}
export function toPostStateOrNull(v: unknown, logger?: LoggerLike): ThreadPostState | null {
  return v === null || v === undefined ? null : toPostState(v, logger);
}
export function toThreadBand(v: unknown): ThreadBand {
  return THREAD_BANDS.find((b) => b === v) ?? THREAD_BAND_LEGACY;
}

export function toTransport(v: unknown): PersistentAgentTransport | null {
  return isOneOf(PERSISTENT_AGENT_TRANSPORTS, v) ? v : null;
}
export function toSwapState(v: unknown): SwapState | null {
  return isOneOf(SWAP_STATES, v) ? v : null;
}
export function toRemoteRevokeState(v: unknown): RemoteRevokeState | null {
  return isOneOf(REMOTE_REVOKE_STATES, v) ? v : null;
}

// ---------------------------------------------------------------------------
// JSON column helpers
// ---------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** remote_json → object ({} when null or unparsable). */
export function parseRemote(json: string | null): Record<string, unknown> {
  if (!json) return {};
  try {
    const v: unknown = JSON.parse(json);
    return isRecord(v) ? v : {};
  } catch {
    return {};
  }
}

/**
 * The remote_json key of a swap target that holds the agent's directory generation when the swap began: a
 * replace through the directory is a compare-and-set on it, so a change another computer made while the new
 * connection was pairing makes the replace lose instead of overwriting that change.
 */
export const SWAP_BASE_GENERATION_KEY = 'swapBaseGeneration';

/**
 * The remote_json key holding when this machine last sent a connection-verification probe over protocol 1 to a
 * connection not bound to agent threads yet (applyVerifyOutcome): at most one probe per connection per window.
 */
export const PROBE_SENT_AT_KEY = 'probeSentAt';

/** The directory generation a swap target was started under (null when none was recorded). */
export function swapBaseGenerationOf(row: Pick<ConnectionRow, 'remote_json'>): number | null {
  const v = parseRemote(row.remote_json)[SWAP_BASE_GENERATION_KEY];
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

/** remote_status_json {status, at} → RemoteStatus | null. */
export function parseRemoteStatus(json: string | null): RemoteStatus | null {
  if (!json) return null;
  try {
    const v: unknown = JSON.parse(json);
    return isRecord(v) && isOneOf(REMOTE_STATUSES, v.status) ? v.status : null;
  } catch {
    return null;
  }
}

export const ALL_FALSE_DESCRIPTOR: ConnectorCapabilities = {
  messaging: 'inbound-only',
  inbound: [],
  activityStream: false,
  usage: false,
  control: [],
  taskBriefs: 'message',
  deliveries: 'github-only',
  attachments: false,
};

function isDescriptor(v: unknown): v is ConnectorCapabilities {
  return isRecord(v)
    && (v.messaging === 'two-way' || v.messaging === 'inbound-only')
    && Array.isArray(v.inbound)
    && typeof v.activityStream === 'boolean'
    && typeof v.usage === 'boolean'
    && Array.isArray(v.control)
    && (v.taskBriefs === 'structured' || v.taskBriefs === 'message')
    && (v.deliveries === 'api' || v.deliveries === 'agent-reported' || v.deliveries === 'github-only')
    && typeof v.attachments === 'boolean';
}

/** capabilities_json → snapshot; unparsable → {descriptor: fallback, descriptorVersion: 0, observed: {}}. */
export function parseCapabilities(
  json: string | null,
  fallback: ConnectorCapabilities = ALL_FALSE_DESCRIPTOR,
): ConnectionCapabilitiesSnapshot {
  const bad: ConnectionCapabilitiesSnapshot = { descriptor: fallback, descriptorVersion: 0, observed: {} };
  if (!json) return bad;
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return bad;
  }
  if (!isRecord(v) || !isDescriptor(v.descriptor)) return bad;
  const observed: Partial<Record<VerifiedFlag, string>> = {};
  if (isRecord(v.observed)) {
    for (const [k, at] of Object.entries(v.observed)) {
      if (isOneOf(VERIFIED_FLAGS, k) && typeof at === 'string') observed[k] = at;
    }
  }
  return {
    descriptor: v.descriptor,
    descriptorVersion: typeof v.descriptorVersion === 'number' ? v.descriptorVersion : 0,
    observed,
  };
}

/** verify_json → VerifyFact[] ([] on any parse problem). */
export function parseVerifyFacts(json: string | null): VerifyFact[] {
  if (!json) return [];
  try {
    const v: unknown = JSON.parse(json);
    if (!Array.isArray(v)) return [];
    return v.filter((f): f is VerifyFact => isRecord(f)
      && typeof f.key === 'string'
      && typeof f.label === 'string'
      && (f.at === null || typeof f.at === 'string')
      && (f.status === 'done' || f.status === 'waiting' || f.status === 'failed'));
  } catch {
    return [];
  }
}

/** links_json → string[] ([] on any problem). */
export function parseLinks(json: string | null): string[] {
  if (!json) return [];
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? v.filter((l): l is string => typeof l === 'string') : [];
  } catch {
    return [];
  }
}

/** A JSON array of ids → string[] ([] on any problem; non-string entries dropped). */
export function parseIdList(json: string | null): string[] {
  return parseLinks(json);
}

function parseJsonRecord(json: string | null): Record<string, unknown> | null {
  if (!json) return null;
  try {
    const v: unknown = JSON.parse(json);
    return isRecord(v) ? v : null;
  } catch {
    return null;
  }
}

const isStr = (v: unknown): v is string => typeof v === 'string';
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

/** epoch_starts_json → ThreadEpochStart[] (malformed entries dropped). */
export function parseEpochStarts(json: string | null): ThreadEpochStart[] {
  if (!json) return [];
  try {
    const v: unknown = JSON.parse(json);
    if (!Array.isArray(v)) return [];
    return v.filter((e): e is ThreadEpochStart => isRecord(e) && isInt(e.epoch) && isInt(e.firstSeq))
      .map((e) => ({ epoch: e.epoch, firstSeq: e.firstSeq }));
  } catch {
    return [];
  }
}

/** system_json → the typed system payload, validated per code (anything malformed → null). */
export function parseSystemView(json: string | null): ThreadSystemView | null {
  const v = parseJsonRecord(json);
  if (!v) return null;
  switch (v.code) {
    case 'member_joined': {
      const shareLast = SHARE_LAST_OPTIONS.find((o) => o === v.shareLast);
      return isStr(v.agentId) && shareLast !== undefined ? { code: v.code, agentId: v.agentId, shareLast } : null;
    }
    case 'member_left':
      return isStr(v.agentId) ? { code: v.code, agentId: v.agentId } : null;
    case 'pairing_completed': {
      if (!isStr(v.connectionId)) return null;
      const c = v.client;
      if (c === null) return { code: v.code, connectionId: v.connectionId, client: null };
      if (!isRecord(c) || !isStr(c.redirectHost) || !(c.name === null || isStr(c.name))) return null;
      return { code: v.code, connectionId: v.connectionId, client: { name: c.name, redirectHost: c.redirectHost } };
    }
    case 'pair_confirmed':
    case 'connection_disconnected':
      return isStr(v.connectionId) ? { code: v.code, connectionId: v.connectionId } : null;
    case 'connection_replaced':
      return isStr(v.fromConnectionId) && isStr(v.toConnectionId) && isInt(v.generation)
        ? { code: v.code, fromConnectionId: v.fromConnectionId, toConnectionId: v.toConnectionId, generation: v.generation }
        : null;
    case 'connection_repaired':
      return isStr(v.connectionId) && isInt(v.generation)
        ? { code: v.code, connectionId: v.connectionId, generation: v.generation }
        : null;
    case 'digest': {
      if (!isOneOf(DIGEST_REASONS, v.reason) || !isInt(v.round) || !isInt(v.part) || !isInt(v.parts)) return null;
      if (!Array.isArray(v.recordIds) || !v.recordIds.every(isStr)) return null;
      if (!(v.forAgentId === null || isStr(v.forAgentId))) return null;
      return {
        code: v.code, reason: v.reason, round: v.round, recordIds: [...v.recordIds], forAgentId: v.forAgentId,
        part: v.part, parts: v.parts,
      };
    }
    case 'moved':
      return isStr(v.recordId) && isStr(v.toThreadId) ? { code: v.code, recordId: v.recordId, toThreadId: v.toThreadId } : null;
    case 'legacy_note':
      return { code: v.code };
    default:
      return null;
  }
}

/**
 * True when the account directory knows this agent (registered here, or adopted from another computer): its
 * connection lifecycle and its posts go through the directory and its home thread on cyboflow cloud.
 */
export function isDirectoryAgent(row: Pick<AgentRow, 'relay_generation' | 'directory_state'>): boolean {
  return typeof row.relay_generation === 'number' && (row.directory_state ?? 'local') !== 'local';
}

/** True for a home thread row (its id is an agent id and the row says so). */
export function isHomeThreadRow(row: Pick<ThreadRow, 'id' | 'is_home'>): boolean {
  return row.is_home === 1 && isAgentId(row.id);
}

// ---------------------------------------------------------------------------
// Handle
// ---------------------------------------------------------------------------

/** Build the connector-facing handle from the rows. Never holds a secret. */
export function toConnectionHandle(
  conn: ConnectionRow,
  agent: AgentRow,
  credentialVersion: number | null,
): ConnectionHandle {
  return {
    connectionId: conn.id,
    agentId: agent.id,
    agentHandle: agent.handle,
    agentDisplayName: agent.display_name,
    vendor: toVendor(agent.vendor),
    connectorId: conn.connector_id,
    connectorVersion: conn.connector_version,
    kind: toConnectorKind(conn.kind),
    transport: toTransport(conn.transport),
    state: toConnectionState(conn.state),
    generation: conn.generation,
    remoteId: conn.remote_id,
    remote: parseRemote(conn.remote_json),
    credential: conn.credential_id !== null && credentialVersion !== null
      ? { id: conn.credential_id, version: credentialVersion }
      : null,
    inboundCursor: conn.inbound_cursor,
    relayEpoch: conn.relay_epoch,
  };
}
