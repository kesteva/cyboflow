/**
 * How a failed thread-API call reaches a user action (rename, replace, repair, disconnect, probe): as the
 * ConnectorError the router already maps by kind. Messages are fixed text; the protocol error code rides along
 * as `code`, never a server body.
 */
import type { ConnectorErrorKind } from '../../../../../shared/types/persistentAgents';
import { THREAD_MEMBERS_MAX, isClientOpId, type ThreadsErrorCode } from '../../../../../shared/types/relayProtocol';
import { ConnectorError } from '../connectorErrors';
import {
  THREADS_ERROR_CODES as CODE,
  isThreadsTransportError,
  type ThreadsFailureKind,
  type ThreadsTransportError,
} from '../threadsContract';

const KIND: Record<ThreadsFailureKind, ConnectorErrorKind> = {
  paused: 'paused',
  device_auth: 'device_auth',
  not_entitled: 'not_entitled',
  update_required: 'upgrade_required',
  rate_limited: 'rate_limited',
  unavailable: 'retryable',
  threads_disabled: 'retryable',
  network: 'retryable',
  server_error: 'retryable',
  bad_response: 'retryable',
  stale: 'conflict',
  conflict: 'conflict',
  gone: 'not_found',
  not_found: 'not_found',
  invalid: 'invalid',
  store_full: 'retryable',
  unexpected: 'permanent',
};

/** Fixed copy for the failures a user action reports. */
export const THREADS_ACTION_COPY = {
  generationConflict: 'Another computer changed this agent first. Try again.',
  operationInProgress: 'Another change to this agent is still running. Try again shortly.',
  connectionUnavailable: 'This connection cannot be used for the agent.',
  notRegistered: 'This agent is not in your account yet. Try again once it has synced.',
  signedOut: 'Sign in to cyboflow cloud to do this.',
  notSynced: 'Still syncing with cyboflow cloud. Try again shortly.',
  failed: 'cyboflow cloud could not do this right now. Try again.',
  alreadyMember: 'This agent is already in the thread.',
  memberLimit: `A thread has at most ${THREAD_MEMBERS_MAX} agents.`,
  lastMember: 'A thread keeps at least one agent.',
  notMember: 'This agent is not in the thread.',
  agentUnavailable: 'This agent is archived or not in your account yet.',
  homeThread: "An agent's private thread always has just that agent.",
  roundMoved: 'This thread was continued on another computer. Check it and try again.',
  archived: 'This thread is archived.',
  moveSourceInvalid: 'This message can no longer be moved: it expired or was deleted.',
  moveNotMember: 'This agent is not in that thread. Add it first, then move the message.',
  moveAlreadyDone: 'This message was already moved to that thread, and that copy is no longer kept there.',
} as const;

/**
 * The relay answered a write named by `clientOpId` with 400 invalid_request on that field. The desktop only sends
 * well-formed ids, so this is the repeat of a write it took earlier whose record it no longer serves (cleared,
 * expired or erased since): the write happened, its answer cannot be given again.
 */
export function acceptedEarlier(err: ThreadsTransportError, clientOpId: string): boolean {
  return isClientOpId(clientOpId) && err.detailsOf(CODE.invalid_request)?.field === 'clientOpId';
}

/** The fixed copy of the protocol error codes a user action names specifically. */
const MESSAGE_BY_CODE: ReadonlyArray<readonly [ThreadsErrorCode, string]> = [
  [CODE.generation_conflict, THREADS_ACTION_COPY.generationConflict],
  [CODE.operation_in_progress, THREADS_ACTION_COPY.operationInProgress],
  [CODE.connection_unavailable, THREADS_ACTION_COPY.connectionUnavailable],
  [CODE.already_member, THREADS_ACTION_COPY.alreadyMember],
  [CODE.member_limit, THREADS_ACTION_COPY.memberLimit],
  [CODE.last_member, THREADS_ACTION_COPY.lastMember],
  [CODE.not_member, THREADS_ACTION_COPY.notMember],
  [CODE.agent_unavailable, THREADS_ACTION_COPY.agentUnavailable],
  [CODE.home_thread, THREADS_ACTION_COPY.homeThread],
  [CODE.stale_round, THREADS_ACTION_COPY.roundMoved],
  [CODE.thread_archived, THREADS_ACTION_COPY.archived],
  [CODE.move_source_invalid, THREADS_ACTION_COPY.moveSourceInvalid],
];

export function threadsActionError(err: unknown): ConnectorError {
  if (err instanceof ConnectorError) return err;
  if (!isThreadsTransportError(err)) {
    return new ConnectorError('retryable', THREADS_ACTION_COPY.failed, { maybeDelivered: true, cause: err });
  }
  const message = MESSAGE_BY_CODE.find(([code]) => err.hasCode(code))?.[1] ?? THREADS_ACTION_COPY.failed;
  return new ConnectorError(KIND[err.kind], message, {
    code: err.code, httpStatus: err.httpStatus, retryAfterMs: err.retryAfterMs, maybeDelivered: err.maybeReachedServer,
  });
}
