/**
 * The agent-thread transport: what the thread services (feed consumer, post outbox, history pager, directory
 * sync) call to reach the account's thread store on cyboflow cloud. It has one method per HTTP route of the
 * protocol-2 thread API in the vendored shared/types/relayProtocol.ts (THREADS_ROUTES); the doorbell is a
 * socket, not a request, and is not part of it. Every method resolves with that route's response type
 * (ThreadsRouteTypes) or rejects with a ThreadsTransportError.
 *
 * The Bridge implements it (connectors/bridge/threadsClient.ts) on its shared request pipeline; tests use an
 * in-memory double. The thread services depend on this file only, never on Bridge internals.
 *
 * Wire names come from the protocol file only: routes through THREADS_ROUTE_NAMES, error codes through
 * THREADS_ERROR_CODES, both mirrored from the protocol's own tables so a rename there fails the build here.
 */
import type { ConnectorAvailability } from '../../../../shared/types/persistentAgents';
import {
  THREADS_ERRORS,
  THREADS_ROUTES,
  type AddMemberRequest,
  type AgentOperationAccepted,
  type BindAgentRequest,
  type ContinueRequest,
  type ContinueResponse,
  type CreateThreadRequest,
  type DeleteHistoryQuery,
  type DeleteThreadQuery,
  type DirectoryAgentView,
  type DisconnectAgentRequest,
  type GetEventsQuery,
  type GetEventsResponse,
  type GetMessagesQuery,
  type MarkReadRequest,
  type MarkReadResponse,
  type MembershipResponse,
  type MoveRecordRequest,
  type MoveRecordResponse,
  type PatchAgentRequest,
  type PatchThreadRequest,
  type PostMessageRequest,
  type PostMessageResponse,
  type ProbeAgentRequest,
  type ProbeAgentResponse,
  type PutSettingsRequest,
  type RegisterAgentRequest,
  type RegisterAgentResponse,
  type RemoveMemberQuery,
  type RepairAgentRequest,
  type RepairAgentResponse,
  type ReplaceAgentRequest,
  type SyncThreadQuery,
  type ThreadHistoryPage,
  type ThreadSummaryView,
  type ThreadSyncPage,
  type ThreadsAccountState,
  type ThreadsDeleteAccepted,
  type ThreadsErrorCode,
  type ThreadsErrorDetails,
  type ThreadsRouteName,
  type ThreadsRouteTypes,
  type ThreadsSnapshot,
} from '../../../../shared/types/relayProtocol';

// ---- Names ------------------------------------------------------------------------------------------

function mirrorKeys<T extends object>(table: T): { readonly [K in keyof T]: K } {
  const out: Partial<Record<keyof T, keyof T>> = {};
  for (const k of Object.keys(table) as Array<keyof T>) out[k] = k;
  return out as { readonly [K in keyof T]: K };
}

/** Every route name of the thread API, as a value: THREADS_ROUTE_NAMES.postMessage === 'postMessage'. */
export const THREADS_ROUTE_NAMES = mirrorKeys(THREADS_ROUTES);
/** Every error code of the thread API, as a value: THREADS_ERROR_CODES.thread_deleted === 'thread_deleted'. */
export const THREADS_ERROR_CODES = mirrorKeys(THREADS_ERRORS);

/** The routes that are HTTP requests (the doorbell is a socket upgrade). */
export type ThreadsHttpRouteName = Exclude<ThreadsRouteName, typeof THREADS_ROUTE_NAMES.doorbell>;
export const THREADS_HTTP_ROUTE_NAMES: readonly ThreadsHttpRouteName[] = (Object.keys(THREADS_ROUTES) as ThreadsRouteName[])
  .filter((n): n is ThreadsHttpRouteName => n !== THREADS_ROUTE_NAMES.doorbell);

export type ThreadsResponse<N extends ThreadsHttpRouteName> = ThreadsRouteTypes[N]['response'];

// ---- Transport --------------------------------------------------------------------------------------

/** The signed-in device a transport's next request would use. */
export interface ThreadsTransportIdentity {
  origin: string;
  accountId: string;
  deviceId: string;
}

/** Local code of a call refused because it would have been sent as another identity than expectIdentity. */
export const THREADS_IDENTITY_CHANGED_CODE = 'identity_changed';

/** True when two identities name the same origin, account and device. */
export function sameThreadsIdentity(a: ThreadsTransportIdentity, b: ThreadsTransportIdentity): boolean {
  return a.origin === b.origin && a.accountId === b.accountId && a.deviceId === b.deviceId;
}

export interface ThreadsCallOptions {
  /** Aborts the call (the budget wait included); the call then rejects with kind 'network'. */
  signal?: AbortSignal;
  /**
   * The identity the caller will apply the result under, read from identity() when the work started. The
   * transport compares it with the device it is about to send as, in the same step that reads the device
   * token, and refuses without network (kind 'paused', code THREADS_IDENTITY_CHANGED_CODE) on any difference.
   * A result that resolves is therefore known to come from that origin and account, however long the call
   * waited and whatever sign-in change happened meanwhile. Every caller that applies a result to one account's
   * local state passes it.
   */
  expectIdentity?: ThreadsTransportIdentity;
}

export interface ThreadsAvailabilityOptions {
  /**
   * Answer for the lifecycle calls instead: getState, putSettings with the bare switch-off body
   * (isSettingsSwitchOff), deleteHistory and deleteThread. The protocol admits them without the entitlement
   * (THREADS_ROUTES_WITHOUT_ENTITLEMENT), so a closed entitlement gate does not hold them back. A service must
   * check availability({ lifecycle: true }) before one of those calls, never the plain form, or it would hold
   * back a delete or the switch-off that would in fact be sent.
   */
  lifecycle?: boolean;
}

export interface ThreadsTransport {
  /**
   * Synchronous, no network: whether a call may be made now (a refusal is a 'paused' error without network).
   * Without options it answers for the calls that need the entitlement; see ThreadsAvailabilityOptions.lifecycle.
   */
  availability(o?: ThreadsAvailabilityOptions): ConnectorAvailability;
  /**
   * The device and account the next request would use; null when signed out. It can change between two
   * calls (a sign-in switch), so it says nothing about which account answered an earlier call: pass the value
   * read here as ThreadsCallOptions.expectIdentity to pin a call to it.
   */
  identity(): ThreadsTransportIdentity | null;

  getState(o?: ThreadsCallOptions): Promise<ThreadsAccountState>;
  putSettings(body: PutSettingsRequest, o?: ThreadsCallOptions): Promise<ThreadsAccountState>;
  deleteHistory(query: DeleteHistoryQuery, o?: ThreadsCallOptions): Promise<ThreadsDeleteAccepted>;
  getSnapshot(o?: ThreadsCallOptions): Promise<ThreadsSnapshot>;
  getEvents(query: GetEventsQuery, o?: ThreadsCallOptions): Promise<GetEventsResponse>;
  createThread(body: CreateThreadRequest, o?: ThreadsCallOptions): Promise<ThreadSummaryView>;
  patchThread(threadId: string, body: PatchThreadRequest, o?: ThreadsCallOptions): Promise<ThreadSummaryView>;
  deleteThread(threadId: string, query: DeleteThreadQuery, o?: ThreadsCallOptions): Promise<ThreadsDeleteAccepted>;
  addMember(threadId: string, body: AddMemberRequest, o?: ThreadsCallOptions): Promise<MembershipResponse>;
  removeMember(threadId: string, query: RemoveMemberQuery, o?: ThreadsCallOptions): Promise<MembershipResponse>;
  postMessage(threadId: string, body: PostMessageRequest, o?: ThreadsCallOptions): Promise<PostMessageResponse>;
  getMessages(threadId: string, query: GetMessagesQuery, o?: ThreadsCallOptions): Promise<ThreadHistoryPage>;
  syncThread(threadId: string, query: SyncThreadQuery, o?: ThreadsCallOptions): Promise<ThreadSyncPage>;
  markRead(threadId: string, body: MarkReadRequest, o?: ThreadsCallOptions): Promise<MarkReadResponse>;
  continueRound(threadId: string, body: ContinueRequest, o?: ThreadsCallOptions): Promise<ContinueResponse>;
  moveRecord(threadId: string, body: MoveRecordRequest, o?: ThreadsCallOptions): Promise<MoveRecordResponse>;
  registerAgent(body: RegisterAgentRequest, o?: ThreadsCallOptions): Promise<RegisterAgentResponse>;
  patchAgent(agentId: string, body: PatchAgentRequest, o?: ThreadsCallOptions): Promise<DirectoryAgentView>;
  replaceAgent(agentId: string, body: ReplaceAgentRequest, o?: ThreadsCallOptions): Promise<AgentOperationAccepted>;
  repairAgent(agentId: string, body: RepairAgentRequest, o?: ThreadsCallOptions): Promise<RepairAgentResponse>;
  disconnectAgent(agentId: string, body: DisconnectAgentRequest, o?: ThreadsCallOptions): Promise<AgentOperationAccepted>;
  probeAgent(agentId: string, body: ProbeAgentRequest, o?: ThreadsCallOptions): Promise<ProbeAgentResponse>;
  bindAgent(agentId: string, body: BindAgentRequest, o?: ThreadsCallOptions): Promise<AgentOperationAccepted>;
}

/** Compile-time check: the transport has a method for every HTTP route, resolving with that route's response. */
type RouteMethods = { [N in ThreadsHttpRouteName]: (...args: never[]) => Promise<ThreadsResponse<N>> };
type CoversEveryRoute<T extends RouteMethods> = T;
export type ThreadsTransportRouteCheck = CoversEveryRoute<ThreadsTransport>;

// ---- Errors -----------------------------------------------------------------------------------------

/**
 * How a failed thread call should be handled:
 * - paused: refused without network (signed out, locked, stopped, a kill switch, a closed entitlement gate);
 * - device_auth / not_entitled / update_required: the device, account or app must change first;
 * - rate_limited / unavailable / network / server_error / bad_response: retry later (retryAfterMs when known);
 * - threads_disabled: threads are switched off on the server; wait for them to come back;
 * - stale: the write named a history generation, epoch or round that is no longer current (refresh, retry);
 * - conflict: refused because of the current state (limits, membership, generation compare-and-set, …);
 * - gone: the thread was deleted; not_found: unknown; invalid: malformed or too large;
 * - store_full: the account's store is past its cap; appends are refused until space is freed;
 * - unexpected: anything else.
 */
export const THREADS_FAILURE_KINDS = [
  'paused', 'device_auth', 'not_entitled', 'update_required', 'rate_limited', 'unavailable', 'threads_disabled',
  'network', 'server_error', 'bad_response', 'stale', 'conflict', 'gone', 'not_found', 'invalid', 'store_full',
  'unexpected',
] as const;
export type ThreadsFailureKind = (typeof THREADS_FAILURE_KINDS)[number];

/** The failure kind of every error code of the protocol's error table. */
export const THREADS_CODE_FAILURE_KIND = {
  stale_generation: 'stale',
  stale_epoch: 'stale',
  generation_conflict: 'conflict',
  stale_round: 'stale',
  operation_in_progress: 'conflict',
  thread_not_found: 'not_found',
  thread_deleted: 'gone',
  thread_deleting: 'conflict',
  thread_archived: 'conflict',
  thread_limit: 'conflict',
  member_limit: 'conflict',
  already_member: 'conflict',
  not_member: 'conflict',
  last_member: 'conflict',
  invalid_mention: 'invalid',
  handle_taken: 'conflict',
  home_thread: 'conflict',
  move_source_invalid: 'conflict',
  connection_unavailable: 'conflict',
  connection_bound: 'conflict',
  message_too_large: 'invalid',
  store_full: 'store_full',
  threads_disabled: 'threads_disabled',
  recovering: 'unavailable',
  unavailable: 'unavailable',
  not_a_member: 'conflict',
  conflicting_thread: 'conflict',
  thread_paused: 'conflict',
  outcome_unknown: 'unavailable',
  invalid_request: 'invalid',
  unauthorized: 'device_auth',
  device_revoked: 'device_auth',
  not_entitled: 'not_entitled',
  not_found: 'not_found',
  unsupported_protocol: 'update_required',
  rate_limited: 'rate_limited',
  accounts_unavailable: 'unavailable',
  relay_disabled: 'unavailable',
  account_deleted: 'gone',
  websocket_required: 'invalid',
  agent_unavailable: 'conflict',
  client_op_conflict: 'conflict',
} as const satisfies Record<ThreadsErrorCode, ThreadsFailureKind>;

const RETRYABLE_FAILURES: ReadonlySet<ThreadsFailureKind> = new Set<ThreadsFailureKind>([
  'rate_limited', 'unavailable', 'network', 'server_error', 'bad_response',
]);

export interface ThreadsTransportErrorInit {
  kind: ThreadsFailureKind;
  /** The protocol error code, or a short local code (e.g. 'timeout', 'signed_out', 'invalid_shape'). */
  code: string;
  threadsCode?: ThreadsErrorCode | null;
  /** The `details` fields the server sent for threadsCode that passed validation (never the raw body). */
  details?: Readonly<Record<string, unknown>>;
  httpStatus?: number | null;
  retryAfterMs?: number | null;
  /** True when the request may have been applied on the server (a lost response, a timeout after sending). */
  maybeReachedServer?: boolean;
}

/**
 * The one error a ThreadsTransport rejects with. MESSAGE HYGIENE: the message is fixed text plus the HTTP status
 * and the error code only; never a body, URL or header.
 */
export class ThreadsTransportError extends Error {
  readonly kind: ThreadsFailureKind;
  readonly code: string;
  readonly threadsCode: ThreadsErrorCode | null;
  readonly httpStatus: number | null;
  readonly retryAfterMs: number | null;
  readonly maybeReachedServer: boolean;
  private readonly rawDetails: Readonly<Record<string, unknown>>;

  constructor(init: ThreadsTransportErrorInit) {
    const status = init.httpStatus ?? null;
    super(status !== null ? `Thread request failed (${status} ${init.code})` : `Thread request not completed (${init.code})`);
    this.name = 'ThreadsTransportError';
    this.kind = init.kind;
    this.code = init.code;
    this.threadsCode = init.threadsCode ?? null;
    this.httpStatus = status;
    this.retryAfterMs = init.retryAfterMs ?? null;
    this.maybeReachedServer = init.maybeReachedServer ?? status !== null;
    this.rawDetails = init.details ?? {};
  }

  /** A server answer with a protocol error code: kind from THREADS_CODE_FAILURE_KIND, status from the table. */
  static fromCode<C extends ThreadsErrorCode>(
    code: C,
    init: { details?: Partial<ThreadsErrorDetails[C]>; retryAfterMs?: number | null; httpStatus?: number } = {},
  ): ThreadsTransportError {
    return new ThreadsTransportError({
      kind: THREADS_CODE_FAILURE_KIND[code],
      code,
      threadsCode: code,
      details: init.details ?? {},
      httpStatus: init.httpStatus ?? THREADS_ERRORS[code].status,
      retryAfterMs: init.retryAfterMs ?? null,
      maybeReachedServer: true,
    });
  }

  get retryable(): boolean {
    return RETRYABLE_FAILURES.has(this.kind);
  }

  /** True when the server answered with this protocol error code. */
  hasCode(code: ThreadsErrorCode): boolean {
    return this.threadsCode === code;
  }

  /** The validated details of `code` when the server answered with it (fields it did not send are absent). */
  detailsOf<C extends ThreadsErrorCode>(code: C): Partial<ThreadsErrorDetails[C]> | null {
    if (this.threadsCode !== code) return null;
    return { ...this.rawDetails } as Partial<ThreadsErrorDetails[C]>;
  }
}

export function isThreadsTransportError(e: unknown): e is ThreadsTransportError {
  return e instanceof ThreadsTransportError;
}
