/**
 * ThreadsRelayClient: the Bridge's ThreadsTransport, one typed method per HTTP route of the protocol-2 thread
 * API (`<cloud origin>/bridge/v2/*`), on RelayClient's shared request pipeline (gate, device token, safe
 * origin, the device-wide request budget, the runtime's abort signal, size cap, classification).
 *
 * Writes and connection operations go out at 'high' budget priority, reads (state, snapshot, feed, pages) at
 * 'normal'. Reading the state, switching the history option off and deletes are lifecycle calls: they pass a
 * closed entitlement gate, as the protocol admits them without the entitlement. With the agent-threads kill
 * switch set nothing is sent. Every failure is a ThreadsTransportError; nothing here writes local state.
 */
import type { ConnectorAvailability } from '../../../../../../shared/types/persistentAgents';
import {
  THREADS_ROUTES,
  THREADS_ROUTES_WITHOUT_ENTITLEMENT,
  isAgentId,
  isSettingsSwitchOff,
  isThreadId,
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
  type ThreadsRouteName,
  type ThreadsSnapshot,
} from '../../../../../../shared/types/relayProtocol';
import { isThreadsKilled } from '../../flags';
import {
  THREADS_CODE_FAILURE_KIND,
  THREADS_ERROR_CODES,
  THREADS_ROUTE_NAMES,
  ThreadsTransportError,
  type ThreadsAvailabilityOptions,
  type ThreadsCallOptions,
  type ThreadsFailureKind,
  type ThreadsHttpRouteName,
  type ThreadsResponse,
  type ThreadsTransport,
  type ThreadsTransportIdentity,
} from '../../threadsContract';
import type { BridgeAvailabilityDetail } from './bridgeRuntime';
import type { RelayClient, RelayGateKind } from './relayClient';
import { RelayHttpError, type RelayErrorKind } from './relayErrors';
import { THREADS_RESPONSE_GUARDS } from './threadsGuards';

/** Copy for the availability the kill switch reports. */
export const THREADS_KILLED_MESSAGE = 'Agent threads are turned off on this computer.';
/** Local code of a call refused by the agent-threads kill switch. */
export const THREADS_KILLED_CODE = 'threads_killed';
/**
 * Local code of a 404 `not_found` on a thread route that names no resource (GET /state, POST /agents, …): no thread
 * API answers there (a relay deployed before it), so it is treated as threads switched off, never as a refusal.
 */
export const THREADS_UNAVAILABLE_CODE = 'threads_unavailable';

/**
 * A route with no path parameter answers a protocol `not_found` (or a bare 404) only when the relay has no thread API
 * at that path: the request named nothing that could be missing.
 */
function threadsApiMissing(name: ThreadsHttpRouteName, err: ThreadsTransportError): boolean {
  return err.httpStatus === 404 && !THREADS_ROUTES[name].path.includes(':')
    && (err.threadsCode === null || err.threadsCode === THREADS_ERROR_CODES.not_found);
}

/** Every relay error kind's thread failure kind (used when the answer named no protocol error code). */
const FAILURE_KIND_FOR_RELAY_KIND: Record<RelayErrorKind, ThreadsFailureKind> = {
  signed_out: 'paused',
  paused: 'paused',
  network: 'network',
  server_error: 'server_error',
  bad_response: 'bad_response',
  update_required: 'update_required',
  unauthorized: 'device_auth',
  device_revoked: 'device_auth',
  not_entitled: 'not_entitled',
  not_found: 'not_found',
  connection_revoked: 'conflict',
  connection_limit: 'conflict',
  connection_init_failed: 'unavailable',
  connection_bound: 'conflict',
  stale_epoch: 'stale',
  ack_beyond_served: 'unexpected',
  rate_limited: 'rate_limited',
  unavailable: 'unavailable',
  revoke_pending: 'unavailable',
  invalid_request: 'invalid',
  too_large: 'invalid',
  unexpected: 'unexpected',
  threads_stale: 'stale',
  threads_conflict: 'conflict',
  threads_gone: 'gone',
  threads_disabled: 'threads_disabled',
  store_full: 'store_full',
};

/** RelayHttpError (or anything) → ThreadsTransportError. Never copies a foreign error's message. */
export function toThreadsTransportError(e: unknown): ThreadsTransportError {
  if (e instanceof ThreadsTransportError) return e;
  if (!(e instanceof RelayHttpError)) {
    return new ThreadsTransportError({ kind: 'unexpected', code: 'unexpected', maybeReachedServer: true });
  }
  const kind = e.threadsCode !== null ? THREADS_CODE_FAILURE_KIND[e.threadsCode] : FAILURE_KIND_FOR_RELAY_KIND[e.kind];
  return new ThreadsTransportError({
    kind,
    code: e.code,
    threadsCode: e.threadsCode,
    details: e.threadsDetails,
    httpStatus: e.status > 0 ? e.status : null,
    retryAfterMs: e.retryAfterMs,
    maybeReachedServer: e.sent,
  });
}

const LIFECYCLE_ROUTES: ReadonlySet<ThreadsRouteName> = new Set<ThreadsRouteName>(THREADS_ROUTES_WITHOUT_ENTITLEMENT);

export interface ThreadsRelayClientDeps {
  relay: Pick<RelayClient, 'requestThreads' | 'identity'>;
  runtime: { availabilityDetail(gate?: RelayGateKind): BridgeAvailabilityDetail };
  /** Read per call (the agent-threads kill switch). */
  env?: NodeJS.ProcessEnv;
  /**
   * False while the Bridge is stopped or still inside its start delay (no request is made during it, the same
   * boot rule the doorbell follows): calls are then refused without network. Absent = always true.
   */
  canRun?: () => boolean;
}

/** The local code of a call refused because the Bridge is stopped or still starting. */
export const THREADS_NOT_STARTED_CODE = 'not_started';
const THREADS_NOT_STARTED_MESSAGE = 'Connecting to cyboflow cloud…';

interface CallInput {
  params?: Record<string, string>;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
}

export class ThreadsRelayClient implements ThreadsTransport {
  constructor(private readonly deps: ThreadsRelayClientDeps) {}

  /**
   * The Bridge's account-level availability for thread calls: the protocol-1 update gate does not apply (the
   * thread API has its own protocol version), the entitlement gate does not apply to the lifecycle calls
   * (`lifecycle: true`), and the kill switch turns it off. It matches what call() would send.
   */
  availability(o?: ThreadsAvailabilityOptions): ConnectorAvailability {
    if (isThreadsKilled(this.deps.env ?? process.env)) {
      return { state: 'disabled', message: THREADS_KILLED_MESSAGE, retryAt: null };
    }
    const a = this.deps.runtime.availabilityDetail(o?.lifecycle ? 'lifecycle' : 'threads').availability;
    if (a.state === 'ok' && this.deps.canRun && !this.deps.canRun()) {
      return { state: 'unavailable', message: THREADS_NOT_STARTED_MESSAGE, retryAt: null };
    }
    return a;
  }

  identity(): ThreadsTransportIdentity | null {
    return this.deps.relay.identity();
  }

  getState(o?: ThreadsCallOptions): Promise<ThreadsAccountState> {
    return this.call(THREADS_ROUTE_NAMES.getState, {}, o);
  }

  putSettings(body: PutSettingsRequest, o?: ThreadsCallOptions): Promise<ThreadsAccountState> {
    return this.call(THREADS_ROUTE_NAMES.putSettings, { body }, o);
  }

  deleteHistory(query: DeleteHistoryQuery, o?: ThreadsCallOptions): Promise<ThreadsDeleteAccepted> {
    return this.call(THREADS_ROUTE_NAMES.deleteHistory, {
      query: { opId: query.opId, historyGeneration: query.historyGeneration },
    }, o);
  }

  getSnapshot(o?: ThreadsCallOptions): Promise<ThreadsSnapshot> {
    return this.call(THREADS_ROUTE_NAMES.getSnapshot, {}, o);
  }

  getEvents(query: GetEventsQuery, o?: ThreadsCallOptions): Promise<GetEventsResponse> {
    return this.call(THREADS_ROUTE_NAMES.getEvents, { query: { cursor: query.cursor, limit: query.limit } }, o);
  }

  createThread(body: CreateThreadRequest, o?: ThreadsCallOptions): Promise<ThreadSummaryView> {
    return this.call(THREADS_ROUTE_NAMES.createThread, { body }, o);
  }

  patchThread(threadId: string, body: PatchThreadRequest, o?: ThreadsCallOptions): Promise<ThreadSummaryView> {
    return this.call(THREADS_ROUTE_NAMES.patchThread, { params: { threadId }, body }, o);
  }

  deleteThread(threadId: string, query: DeleteThreadQuery, o?: ThreadsCallOptions): Promise<ThreadsDeleteAccepted> {
    return this.call(THREADS_ROUTE_NAMES.deleteThread, {
      params: { threadId },
      query: { opId: query.opId, throughEpoch: query.throughEpoch, throughSeq: query.throughSeq },
    }, o);
  }

  addMember(threadId: string, body: AddMemberRequest, o?: ThreadsCallOptions): Promise<MembershipResponse> {
    return this.call(THREADS_ROUTE_NAMES.addMember, { params: { threadId }, body }, o);
  }

  removeMember(threadId: string, query: RemoveMemberQuery, o?: ThreadsCallOptions): Promise<MembershipResponse> {
    return this.call(THREADS_ROUTE_NAMES.removeMember, {
      params: { threadId }, query: {
        agentId: query.agentId, clientOpId: query.clientOpId,
        expectEpoch: query.expectEpoch, expectHistoryGeneration: query.expectHistoryGeneration,
      },
    }, o);
  }

  postMessage(threadId: string, body: PostMessageRequest, o?: ThreadsCallOptions): Promise<PostMessageResponse> {
    return this.call(THREADS_ROUTE_NAMES.postMessage, { params: { threadId }, body }, o);
  }

  getMessages(threadId: string, query: GetMessagesQuery, o?: ThreadsCallOptions): Promise<ThreadHistoryPage> {
    return this.call(THREADS_ROUTE_NAMES.getMessages, {
      params: { threadId }, query: { beforeSeq: query.beforeSeq, limit: query.limit },
    }, o);
  }

  syncThread(threadId: string, query: SyncThreadQuery, o?: ThreadsCallOptions): Promise<ThreadSyncPage> {
    return this.call(THREADS_ROUTE_NAMES.syncThread, {
      params: { threadId },
      query: { afterSeq: query.afterSeq, deliveriesSince: query.deliveriesSince, limit: query.limit },
    }, o);
  }

  markRead(threadId: string, body: MarkReadRequest, o?: ThreadsCallOptions): Promise<MarkReadResponse> {
    return this.call(THREADS_ROUTE_NAMES.markRead, { params: { threadId }, body }, o);
  }

  continueRound(threadId: string, body: ContinueRequest, o?: ThreadsCallOptions): Promise<ContinueResponse> {
    return this.call(THREADS_ROUTE_NAMES.continueRound, { params: { threadId }, body }, o);
  }

  moveRecord(threadId: string, body: MoveRecordRequest, o?: ThreadsCallOptions): Promise<MoveRecordResponse> {
    return this.call(THREADS_ROUTE_NAMES.moveRecord, { params: { threadId }, body }, o);
  }

  registerAgent(body: RegisterAgentRequest, o?: ThreadsCallOptions): Promise<RegisterAgentResponse> {
    return this.call(THREADS_ROUTE_NAMES.registerAgent, { body }, o);
  }

  patchAgent(agentId: string, body: PatchAgentRequest, o?: ThreadsCallOptions): Promise<DirectoryAgentView> {
    return this.call(THREADS_ROUTE_NAMES.patchAgent, { params: { agentId }, body }, o);
  }

  replaceAgent(agentId: string, body: ReplaceAgentRequest, o?: ThreadsCallOptions): Promise<AgentOperationAccepted> {
    return this.call(THREADS_ROUTE_NAMES.replaceAgent, { params: { agentId }, body }, o);
  }

  repairAgent(agentId: string, body: RepairAgentRequest, o?: ThreadsCallOptions): Promise<RepairAgentResponse> {
    return this.call(THREADS_ROUTE_NAMES.repairAgent, { params: { agentId }, body }, o);
  }

  disconnectAgent(agentId: string, body: DisconnectAgentRequest, o?: ThreadsCallOptions): Promise<AgentOperationAccepted> {
    return this.call(THREADS_ROUTE_NAMES.disconnectAgent, { params: { agentId }, body }, o);
  }

  probeAgent(agentId: string, body: ProbeAgentRequest, o?: ThreadsCallOptions): Promise<ProbeAgentResponse> {
    return this.call(THREADS_ROUTE_NAMES.probeAgent, { params: { agentId }, body }, o);
  }

  bindAgent(agentId: string, body: BindAgentRequest, o?: ThreadsCallOptions): Promise<AgentOperationAccepted> {
    return this.call(THREADS_ROUTE_NAMES.bindAgent, { params: { agentId }, body }, o);
  }

  // ---- internals -------------------------------------------------------------------------------------

  private async call<N extends ThreadsHttpRouteName>(
    name: N, input: CallInput, o?: ThreadsCallOptions,
  ): Promise<ThreadsResponse<N>> {
    if (isThreadsKilled(this.deps.env ?? process.env)) {
      throw new ThreadsTransportError({ kind: 'paused', code: THREADS_KILLED_CODE, maybeReachedServer: false });
    }
    if (this.deps.canRun && !this.deps.canRun()) {
      throw new ThreadsTransportError({ kind: 'paused', code: THREADS_NOT_STARTED_CODE, maybeReachedServer: false });
    }
    const params = input.params ?? {};
    if ((params.threadId !== undefined && !isThreadId(params.threadId))
      || (params.agentId !== undefined && !isAgentId(params.agentId))) {
      throw new ThreadsTransportError({ kind: 'invalid', code: 'invalid_path_parameter', maybeReachedServer: false });
    }
    const lifecycle = LIFECYCLE_ROUTES.has(name)
      && (name !== THREADS_ROUTE_NAMES.putSettings || isSettingsSwitchOff(input.body));
    try {
      const r = await this.deps.relay.requestThreads({
        name,
        params,
        query: input.query,
        body: input.body,
        priority: THREADS_ROUTES[name].method === 'GET' ? 'normal' : 'high',
        gate: lifecycle ? 'lifecycle' : 'threads',
        validate: THREADS_RESPONSE_GUARDS[name],
        opts: o?.signal ? { signal: o.signal } : undefined,
        expectIdentity: o?.expectIdentity,
      });
      return r.data;
    } catch (e) {
      const err = toThreadsTransportError(e);
      if (threadsApiMissing(name, err)) {
        throw new ThreadsTransportError({
          kind: 'threads_disabled', code: THREADS_UNAVAILABLE_CODE, httpStatus: 404, maybeReachedServer: true,
        });
      }
      throw err;
    }
  }
}
