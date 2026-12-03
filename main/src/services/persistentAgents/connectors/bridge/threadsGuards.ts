/**
 * Response guards for the thread API (protocol 2): one per HTTP route, checking the shapes the vendored
 * relayProtocol.ts declares. Required fields and their types are checked (ids against the protocol's id
 * patterns, enums against its tables); unknown fields are ignored. A response that fails is a bad_response.
 */
import {
  DIGEST_REASONS,
  SHARE_LAST_OPTIONS,
  HISTORY_OPTIONS,
  THREAD_DELIVERY_STATES,
  THREAD_GAP_REASONS,
  THREAD_RECORD_KINDS,
  THREAD_SENDER_KINDS,
  THREAD_SKIP_REASONS,
  THREAD_SYSTEM_CODES,
  THREADS_AGENT_OPERATIONS,
  THREADS_BIND_STATES,
  THREADS_CONNECTION_STATES,
  THREADS_DELETE_KINDS,
  isAgentHandle,
  isAgentId,
  isRecordId,
  isThreadId,
  type AgentOperationAccepted,
  type ContinueResponse,
  type DirectoryAgentView,
  type GetEventsResponse,
  type MarkReadResponse,
  type MembershipResponse,
  type ProbeAgentResponse,
  type RecordWriteResponse,
  type RegisterAgentResponse,
  type RelayTransport,
  type RepairAgentResponse,
  type ThreadDeliveryView,
  type ThreadMovedView,
  type ThreadSystemCode,
  type ThreadsDeleteKind,
  type ThreadHistoryPage,
  type ThreadPosition,
  type ThreadRecordView,
  type ThreadSummaryView,
  type ThreadSyncPage,
  type ThreadsAccountState,
  type ThreadsDeleteAccepted,
  type ThreadsDeleteBound,
  type ThreadsFeedRow,
  type ThreadsFeedRowType,
  type ThreadsRouteTypes,
  type ThreadsSnapshot,
} from '../../../../../../shared/types/relayProtocol';
import type { ThreadsHttpRouteName } from '../../threadsContract';

// ---- Primitives -------------------------------------------------------------------------------------

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isStr = (v: unknown): v is string => typeof v === 'string';
const isStrOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string';
const isCountOrNull = (v: unknown): v is number | null => v === null || isCount(v);
const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);

function arrayOf<T>(guard: (v: unknown) => v is T): (v: unknown) => v is T[] {
  return (v: unknown): v is T[] => Array.isArray(v) && v.every(guard);
}
function oneOf<T extends string>(values: readonly T[]): (v: unknown) => v is T {
  return (v: unknown): v is T => typeof v === 'string' && (values as readonly string[]).includes(v);
}
/** Membership in a string union the protocol declares inline (no runtime table): the keys of a full Record. */
function keyOf<T extends string>(table: Record<T, true>): (v: unknown) => v is T {
  return (v: unknown): v is T => typeof v === 'string' && Object.prototype.hasOwnProperty.call(table, v);
}

const isTransport = keyOf<RelayTransport>({ 'relay-mcp': true, 'relay-http': true });
const isOperationState = keyOf<ThreadsDeleteAccepted['state']>({ pending: true, done: true });
const isAgentOperationState = keyOf<AgentOperationAccepted['state']>({ running: true, done: true });
const isSenderKind = oneOf(THREAD_SENDER_KINDS);
const isRecordKind = oneOf(THREAD_RECORD_KINDS);
const isSystemCode = oneOf(THREAD_SYSTEM_CODES);
const isDeliveryState = oneOf(THREAD_DELIVERY_STATES);
const isSkipReason = oneOf(THREAD_SKIP_REASONS);
const isGapReason = oneOf(THREAD_GAP_REASONS);
const isHistoryOption = oneOf(HISTORY_OPTIONS);
const isConnectionState = oneOf(THREADS_CONNECTION_STATES);
const isBindState = oneOf(THREADS_BIND_STATES);
const isAgentOperation = oneOf(THREADS_AGENT_OPERATIONS);
const isDeleteKind = oneOf(THREADS_DELETE_KINDS);
const isDigestReason = oneOf(DIGEST_REASONS);

// ---- Views ------------------------------------------------------------------------------------------

export function isThreadPosition(v: unknown): v is ThreadPosition {
  return isObj(v) && isCount(v.epoch) && isCount(v.seq);
}
const isPositionOrNull = (v: unknown): v is ThreadPosition | null => v === null || isThreadPosition(v);

function isEpochStart(v: unknown): boolean {
  return isObj(v) && isCount(v.epoch) && isCount(v.firstSeq);
}

const isShareLast = (v: unknown): boolean => typeof v === 'number' && (SHARE_LAST_OPTIONS as readonly number[]).includes(v);
const isPairingClient = (v: unknown): boolean => v === null || (isObj(v) && isStrOrNull(v.name) && isStr(v.redirectHost));

/** One guard per system record code (a full table, so a new code in the protocol fails the build here). */
const SYSTEM_VIEW_GUARDS: Record<ThreadSystemCode, (v: Obj) => boolean> = {
  member_joined: (v) => isAgentId(v.agentId) && isShareLast(v.shareLast),
  member_left: (v) => isAgentId(v.agentId),
  pairing_completed: (v) => isStr(v.connectionId) && isPairingClient(v.client),
  pair_confirmed: (v) => isStr(v.connectionId),
  connection_replaced: (v) => isStr(v.fromConnectionId) && isStr(v.toConnectionId) && isCount(v.generation),
  connection_repaired: (v) => isStr(v.connectionId) && isCount(v.generation),
  connection_disconnected: (v) => isStr(v.connectionId),
  digest: (v) => isDigestReason(v.reason) && isCount(v.round) && Array.isArray(v.recordIds) && v.recordIds.every(isRecordId)
    && (v.forAgentId === null || isAgentId(v.forAgentId)) && isCount(v.part) && isCount(v.parts),
  moved: (v) => isRecordId(v.recordId) && isThreadId(v.toThreadId),
  legacy_note: () => true,
};

function isSystemView(v: unknown): boolean {
  return isObj(v) && isSystemCode(v.code) && SYSTEM_VIEW_GUARDS[v.code](v);
}

function isRelayDeliveryHint(v: unknown): boolean {
  return isObj(v) && isStr(v.prUrl) && (v.summary === undefined || isStr(v.summary))
    && (v.briefId === undefined || isStr(v.briefId));
}

const isMovedBy = keyOf<ThreadMovedView['by']>({ user: true });

function isMovedView(v: unknown): boolean {
  return isObj(v) && isMovedBy(v.by) && isRecordId(v.sourceRecordId) && isThreadId(v.sourceThreadId);
}

export function isThreadRecordView(v: unknown): v is ThreadRecordView {
  if (!isObj(v)) return false;
  const sender = v.sender;
  const addressed = v.addressed;
  return isRecordId(v.recordId) && isThreadId(v.threadId) && isStrOrNull(v.clientOpId)
    && isCount(v.epoch) && isCount(v.seq) && isCount(v.at) && isCountOrNull(v.expiresAt)
    && isRecordKind(v.kind)
    && isObj(sender) && isSenderKind(sender.kind) && isStrOrNull(sender.agentId)
    && isObj(addressed) && isBool(addressed.all) && isStrArray(addressed.agentIds)
    && isStr(v.body) && isStrArray(v.links)
    && (v.system === null || isSystemView(v.system))
    && (v.delivery === null || isRelayDeliveryHint(v.delivery))
    && isStrOrNull(v.importedFrom)
    && (v.moved === null || isMovedView(v.moved))
    && isBool(v.quotaFallback);
}

export function isThreadDeliveryView(v: unknown): v is ThreadDeliveryView {
  return isObj(v) && isRecordId(v.recordId) && isAgentId(v.agentId) && isDeliveryState(v.state)
    && (v.reason === null || isSkipReason(v.reason)) && isBool(v.addressed) && isCount(v.at);
}

function isRoundView(v: unknown): boolean {
  return isObj(v) && isCount(v.round) && isCount(v.autoUsed) && isCount(v.limit) && isBool(v.paused)
    && isCount(v.heldCount);
}

export function isThreadSummaryView(v: unknown): v is ThreadSummaryView {
  return isObj(v) && isThreadId(v.threadId) && isBool(v.isHome) && isStrOrNull(v.title) && isBool(v.titleUnreadable)
    && isBool(v.archived)
    && isBool(v.deleting) && isPositionOrNull(v.head) && isCountOrNull(v.headAt) && isCount(v.deliveriesHead)
    && isPositionOrNull(v.clearedThrough) && Array.isArray(v.epochStarts) && v.epochStarts.every(isEpochStart)
    && Array.isArray(v.members) && v.members.every((m) => isObj(m) && isAgentId(m.agentId) && isCount(m.joinedSeq))
    && isPositionOrNull(v.readThrough) && isCount(v.unread) && isRoundView(v.round) && isCount(v.createdAt);
}

function isPairedClient(v: unknown): boolean {
  return isObj(v) && isStrOrNull(v.name) && isStr(v.redirectHost) && isCount(v.pairedAt);
}

function isConnectionEndpoints(v: unknown): boolean {
  return isObj(v) && isStrOrNull(v.mcpUrl) && isStrOrNull(v.httpBase);
}

function isConnectionSummary(v: unknown): boolean {
  return isObj(v) && isStr(v.connectionId) && isConnectionState(v.state) && isTransport(v.transport)
    && isConnectionEndpoints(v.endpoints)
    && (v.pairedClient === null || isPairedClient(v.pairedClient))
    && isCountOrNull(v.pairCalledAt) && isCountOrNull(v.pairedAt) && isCountOrNull(v.lastVendorCallAt)
    && isCountOrNull(v.lastPickupAt) && isCountOrNull(v.verifiedAt) && isCount(v.generation)
    && isBindState(v.bindState) && isBool(v.deliveryStalled);
}

export function isDirectoryAgentView(v: unknown): v is DirectoryAgentView {
  return isObj(v) && isAgentId(v.agentId) && isAgentHandle(v.handle) && isStr(v.name) && isStr(v.vendor)
    && isBool(v.archived)
    && (v.handleConflict === null || (isObj(v.handleConflict) && isStr(v.handleConflict.requested)))
    && isCount(v.generation)
    && (v.connection === null || isConnectionSummary(v.connection))
    && (v.operation === null || isAgentOperation(v.operation))
    && isCount(v.createdAt);
}

export function isThreadsAccountState(v: unknown): v is ThreadsAccountState {
  return isObj(v) && isBool(v.threadsEnabled) && isCount(v.epoch) && isHistoryOption(v.history)
    && isCount(v.historyGeneration) && isCount(v.keptBytes) && isCount(v.quotaBytes) && isBool(v.historyFull)
    && isBool(v.storeFull) && isStrOrNull(v.userDisplayName);
}

const isThreadBound = (v: Obj): boolean => isThreadId(v.threadId) && isThreadPosition(v.through);
/** One guard per delete kind (a full table, so a new kind in the protocol fails the build here). */
const DELETE_BOUND_GUARDS: Record<ThreadsDeleteKind, (v: Obj) => boolean> = {
  clear_thread: isThreadBound,
  delete_thread: isThreadBound,
  delete_history: (v) => isCount(v.historyGeneration),
};

export function isThreadsDeleteBound(v: unknown): v is ThreadsDeleteBound {
  return isObj(v) && isDeleteKind(v.kind) && DELETE_BOUND_GUARDS[v.kind](v);
}

export function isThreadsDeleteAccepted(v: unknown): v is ThreadsDeleteAccepted {
  return isObj(v) && isStr(v.opId) && isThreadsDeleteBound(v.bound) && isOperationState(v.state) && isBool(v.repeat);
}

export function isThreadsSnapshot(v: unknown): v is ThreadsSnapshot {
  return isObj(v) && isCount(v.epoch) && isStr(v.cursor) && isThreadsAccountState(v.account)
    && arrayOf(isDirectoryAgentView)(v.agents) && arrayOf(isThreadSummaryView)(v.threads)
    && Array.isArray(v.deletedThreadIds) && v.deletedThreadIds.every(isThreadId);
}

/** One guard per feed row type (a full table, so a new row type in the protocol fails the build here). */
const FEED_ROW_GUARDS: Record<ThreadsFeedRowType, (row: Obj) => boolean> = {
  agent: (r) => isDirectoryAgentView(r.agent),
  thread: (r) => isThreadSummaryView(r.thread),
  readMarker: (r) => isThreadId(r.threadId) && isThreadPosition(r.readThrough) && isCount(r.unread),
  deleted: (r) => isThreadId(r.threadId) && isStrOrNull(r.opId),
  operation: (r) => isStr(r.opId) && isThreadsDeleteBound(r.bound) && isOperationState(r.state),
  account: (r) => isThreadsAccountState(r.account),
};
const isFeedRowType = keyOf<ThreadsFeedRowType>({
  agent: true, thread: true, readMarker: true, deleted: true, operation: true, account: true,
});

export function isThreadsFeedRow(v: unknown): v is ThreadsFeedRow {
  return isObj(v) && isFeedRowType(v.type) && isCount(v.changeSeq) && FEED_ROW_GUARDS[v.type](v);
}

export function isGetEventsResponse(v: unknown): v is GetEventsResponse {
  if (!isObj(v)) return false;
  if (v.resync === true) return true;
  if (v.reset === true) return isCount(v.epoch);
  return isStr(v.cursor) && isBool(v.more) && arrayOf(isThreadsFeedRow)(v.rows);
}

function isGap(v: unknown): boolean {
  return isObj(v) && isCount(v.fromSeq) && isCount(v.toSeq) && v.fromSeq <= v.toSeq && isGapReason(v.reason);
}

export function isThreadHistoryPage(v: unknown): v is ThreadHistoryPage {
  return isObj(v) && isThreadId(v.threadId) && isCount(v.epoch) && arrayOf(isThreadRecordView)(v.records)
    && Array.isArray(v.gaps) && v.gaps.every(isGap) && isBool(v.more)
    && isCountOrNull(v.nextBeforeSeq) && (v.more ? v.nextBeforeSeq !== null : v.nextBeforeSeq === null);
}

export function isThreadSyncPage(v: unknown): v is ThreadSyncPage {
  return isObj(v) && isThreadId(v.threadId) && isCount(v.epoch) && arrayOf(isThreadRecordView)(v.records)
    && Array.isArray(v.gaps) && v.gaps.every(isGap) && arrayOf(isThreadDeliveryView)(v.deliveries)
    && isCount(v.recordsThroughSeq) && isCount(v.deliveriesThrough) && isPositionOrNull(v.head)
    && isCount(v.deliveriesHead) && isBool(v.more);
}

export function isRecordWriteResponse(v: unknown): v is RecordWriteResponse {
  return isObj(v) && isThreadRecordView(v.record) && isBool(v.duplicate);
}

export function isMembershipResponse(v: unknown): v is MembershipResponse {
  return isObj(v) && isThreadSummaryView(v.thread) && isThreadRecordView(v.record) && isBool(v.duplicate);
}

export function isMarkReadResponse(v: unknown): v is MarkReadResponse {
  return isObj(v) && isThreadPosition(v.readThrough) && isCount(v.unread);
}

export function isContinueResponse(v: unknown): v is ContinueResponse {
  return isObj(v) && isRoundView(v.round) && arrayOf(isThreadRecordView)(v.digests) && isBool(v.duplicate);
}

export function isRegisterAgentResponse(v: unknown): v is RegisterAgentResponse {
  return isObj(v) && isDirectoryAgentView(v.agent) && isThreadSummaryView(v.homeThread) && isBool(v.duplicate);
}

export function isAgentOperationAccepted(v: unknown): v is AgentOperationAccepted {
  return isObj(v) && isAgentId(v.agentId) && isAgentOperation(v.operation) && isAgentOperationState(v.state)
    && isCount(v.generation) && isBool(v.duplicate);
}

export function isRepairAgentResponse(v: unknown): v is RepairAgentResponse {
  return isObj(v) && isAgentOperationAccepted(v) && isStr(v.pairingCode) && (v.token === undefined || isStr(v.token));
}

export function isProbeAgentResponse(v: unknown): v is ProbeAgentResponse {
  return isObj(v) && isStr(v.probeId) && isCount(v.queuedAt) && isBool(v.duplicate);
}

/** The response guard of every HTTP route of the thread API. */
export const THREADS_RESPONSE_GUARDS: { [N in ThreadsHttpRouteName]: (v: unknown) => v is ThreadsRouteTypes[N]['response'] } = {
  getState: isThreadsAccountState,
  putSettings: isThreadsAccountState,
  deleteHistory: isThreadsDeleteAccepted,
  getSnapshot: isThreadsSnapshot,
  getEvents: isGetEventsResponse,
  createThread: isThreadSummaryView,
  patchThread: isThreadSummaryView,
  deleteThread: isThreadsDeleteAccepted,
  addMember: isMembershipResponse,
  removeMember: isMembershipResponse,
  postMessage: isRecordWriteResponse,
  getMessages: isThreadHistoryPage,
  syncThread: isThreadSyncPage,
  markRead: isMarkReadResponse,
  continueRound: isContinueResponse,
  moveRecord: isRecordWriteResponse,
  registerAgent: isRegisterAgentResponse,
  patchAgent: isDirectoryAgentView,
  replaceAgent: isAgentOperationAccepted,
  repairAgent: isRepairAgentResponse,
  disconnectAgent: isAgentOperationAccepted,
  probeAgent: isProbeAgentResponse,
  bindAgent: isAgentOperationAccepted,
};
