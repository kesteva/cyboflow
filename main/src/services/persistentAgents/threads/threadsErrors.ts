/**
 * How a failed thread-API call reaches a user action (rename, replace, repair, disconnect, probe): as the
 * ConnectorError the router already maps by kind. Messages are fixed text; the protocol error code rides along
 * as `code`, never a server body.
 */
import type { ConnectorErrorKind } from '../../../../../shared/types/persistentAgents';
import { ConnectorError } from '../connectorErrors';
import {
  THREADS_ERROR_CODES as CODE,
  isThreadsTransportError,
  type ThreadsFailureKind,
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
} as const;

export function threadsActionError(err: unknown): ConnectorError {
  if (err instanceof ConnectorError) return err;
  if (!isThreadsTransportError(err)) {
    return new ConnectorError('retryable', THREADS_ACTION_COPY.failed, { maybeDelivered: true, cause: err });
  }
  const message = err.hasCode(CODE.generation_conflict) ? THREADS_ACTION_COPY.generationConflict
    : err.hasCode(CODE.operation_in_progress) ? THREADS_ACTION_COPY.operationInProgress
      : err.hasCode(CODE.connection_unavailable) ? THREADS_ACTION_COPY.connectionUnavailable
        : THREADS_ACTION_COPY.failed;
  return new ConnectorError(KIND[err.kind], message, {
    code: err.code, httpStatus: err.httpStatus, retryAfterMs: err.retryAfterMs, maybeDelivered: err.maybeReachedServer,
  });
}
