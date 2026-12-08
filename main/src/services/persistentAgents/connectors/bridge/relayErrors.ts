/**
 * Relay error model: RelayHttpError (one per failed relay request, with a classified `kind`),
 * classifyRelayResponse (HTTP status + relay error code → kind + retry delay), and toConnectorError
 * (kind → the core's ConnectorError).
 *
 * MESSAGE HYGIENE: every message here is fixed text plus the HTTP status and the relay's error code.
 * Response bodies, parse errors, URLs and headers never reach a message, a cause or `details`.
 */
import {
  CONNECTION_UNAVAILABLE_REASONS,
  THREADS_OPERATION_KINDS,
  THREADS_ERRORS,
  isAgentHandle,
  isAgentId,
  isRecordId,
  isThreadId,
  isThreadsErrorCode,
  type ThreadsErrorCode,
} from '../../../../../../shared/types/relayProtocol';
import { computeBackoffMs, parseRetryAfter } from '../../../cloud/backoff';
import { ConnectorError } from '../../connectorErrors';
import { THREADS_CODE_FAILURE_KIND, THREADS_ERROR_CODES, type ThreadsFailureKind } from '../../threadsContract';
import { BRIDGE_COPY, isBridgeCopyKey } from './copy';
import {
  BACKOFF_RATE_LIMITED,
  BACKOFF_RELAY_DISABLED,
  BACKOFF_TRANSIENT,
  BACKOFF_UNAVAILABLE,
  clampRetryAfterMs,
  REVOKE_DEFAULT_RETRY_MS,
  type BackoffPolicy,
} from './constants';
import type { BridgeOp } from './types';

export type RelayErrorKind =
  | 'signed_out' | 'paused'
  | 'network' | 'server_error' | 'bad_response'
  | 'update_required' | 'unauthorized' | 'device_revoked' | 'not_entitled'
  | 'not_found' | 'connection_revoked' | 'connection_limit' | 'connection_init_failed'
  | 'stale_epoch' | 'ack_beyond_served'
  // A protocol-1 data-plane or lifecycle call on a connection whose agent-thread bind has begun (426
  // connection_bound): the connection is bound (possibly by another computer) and is served through the thread
  // API now. Not an update request.
  | 'connection_bound'
  | 'rate_limited' | 'unavailable' | 'revoke_pending'
  | 'invalid_request' | 'too_large' | 'unexpected'
  // Thread API (protocol 2) conditions with no protocol-1 counterpart.
  | 'threads_stale' | 'threads_conflict' | 'threads_gone' | 'threads_disabled' | 'store_full';

/** Only the numeric/enum facts of a relay error body the desktop needs; never the raw body. */
export interface RelayErrorDetails {
  epoch?: number;
  maxServed?: number;
  max?: number;
  min?: number;
  field?: string;
}

/** Which default back-off class a failure counts against. */
export type BackoffClass = 'rate_limited' | 'unavailable' | 'relay_disabled' | 'transient';

const BACKOFF_POLICIES: Record<BackoffClass, BackoffPolicy> = {
  rate_limited: BACKOFF_RATE_LIMITED,
  unavailable: BACKOFF_UNAVAILABLE,
  relay_disabled: BACKOFF_RELAY_DISABLED,
  transient: BACKOFF_TRANSIENT,
};

const RETRYABLE_KINDS: ReadonlySet<RelayErrorKind> = new Set<RelayErrorKind>([
  'network', 'server_error', 'bad_response', 'rate_limited', 'unavailable', 'revoke_pending',
  'connection_init_failed',
]);

export interface RelayHttpErrorInit {
  /** 0 = no HTTP response. */
  status: number;
  /** Relay `error` code (sanitised) or a local code. */
  code: string;
  kind: RelayErrorKind;
  details?: RelayErrorDetails;
  retryAfterMs?: number | null;
  protocolRange?: { min: number; max: number } | null;
  /** false when no request was written to the network (gate, budget, validation). */
  sent?: boolean;
  /** Thread API answers: the protocol error code, when the body named one with its table status. */
  threadsCode?: ThreadsErrorCode | null;
  /** Thread API answers: the validated `details` fields of threadsCode. */
  threadsDetails?: Readonly<Record<string, unknown>>;
}

export class RelayHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly kind: RelayErrorKind;
  readonly details: RelayErrorDetails;
  readonly retryAfterMs: number | null;
  readonly protocolRange: { min: number; max: number } | null;
  readonly sent: boolean;
  readonly threadsCode: ThreadsErrorCode | null;
  readonly threadsDetails: Readonly<Record<string, unknown>>;

  constructor(init: RelayHttpErrorInit) {
    super(init.status > 0
      ? `Bridge relay request failed (${init.status} ${init.code})`
      : `Bridge relay request not completed (${init.code})`);
    this.name = 'RelayHttpError';
    this.status = init.status;
    this.code = init.code;
    this.kind = init.kind;
    this.details = init.details ?? {};
    this.retryAfterMs = init.retryAfterMs ?? null;
    this.protocolRange = init.protocolRange ?? null;
    this.sent = init.sent ?? init.status > 0;
    this.threadsCode = init.threadsCode ?? null;
    this.threadsDetails = init.threadsDetails ?? {};
  }

  get retryable(): boolean {
    return RETRYABLE_KINDS.has(this.kind);
  }
}

export function isRelayHttpError(e: unknown): e is RelayHttpError {
  return e instanceof RelayHttpError;
}

/** Relay error codes are short lowercase snake_case words. */
const CODE_RE = /^[a-z][a-z_]{0,47}$/;
/** Never let anything shaped like a cyboflow token through as a "code". */
const TOKEN_PREFIX_RE = /^cb[a-z]_/;

function isSafeCode(v: unknown): v is string {
  return typeof v === 'string' && CODE_RE.test(v) && !TOKEN_PREFIX_RE.test(v);
}

/** body.error when it is a safe short identifier, else http_<status>. */
export function relayErrorCode(status: number, body: unknown): string {
  if (body !== null && typeof body === 'object') {
    const err = (body as { error?: unknown }).error;
    if (isSafeCode(err)) return err;
  }
  return `http_${status}`;
}

function safeInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
}

export function parseRelayErrorDetails(body: unknown): RelayErrorDetails {
  if (body === null || typeof body !== 'object') return {};
  const raw = (body as { details?: unknown }).details;
  if (raw === null || typeof raw !== 'object') return {};
  const d = raw as Record<string, unknown>;
  const out: RelayErrorDetails = {};
  const epoch = safeInt(d.epoch);
  if (epoch !== undefined) out.epoch = epoch;
  const maxServed = safeInt(d.maxServed);
  if (maxServed !== undefined) out.maxServed = maxServed;
  const max = safeInt(d.max);
  if (max !== undefined) out.max = max;
  const min = safeInt(d.min);
  if (min !== undefined) out.min = min;
  if (isSafeCode(d.field)) out.field = d.field;
  return out;
}

export interface ClassifyInput {
  status: number;
  body: unknown;
  headers: Headers;
  nowMs: number;
  random: () => number;
  /** Consecutive failures already counted for a back-off class (0-based attempt for the next delay). */
  attemptFor: (c: BackoffClass) => number;
}

export interface ClassifiedFailure {
  error: RelayHttpError;
  /** The back-off class whose counter this failure advances (null = none). */
  backoffClass: BackoffClass | null;
}

function defaultDelay(input: ClassifyInput, c: BackoffClass): number {
  const p = BACKOFF_POLICIES[c];
  return Math.round(computeBackoffMs({ attempt: input.attemptFor(c), baseMs: p.baseMs, capMs: p.capMs, random: input.random }));
}

function headerRetryAfter(input: ClassifyInput): number | null {
  const ms = parseRetryAfter(input.headers.get('Retry-After'), input.nowMs);
  return ms === undefined ? null : clampRetryAfterMs(ms);
}

function protocolRangeOf(input: ClassifyInput, details: RelayErrorDetails): { min: number; max: number } {
  if (details.min !== undefined && details.max !== undefined) return { min: details.min, max: details.max };
  const hMin = Number(input.headers.get('Cyboflow-Relay-Protocol-Min'));
  const hMax = Number(input.headers.get('Cyboflow-Relay-Protocol-Max'));
  if (Number.isSafeInteger(hMin) && Number.isSafeInteger(hMax) && hMin > 0 && hMax > 0) return { min: hMin, max: hMax };
  return { min: 1, max: 1 };
}

/** A non-2xx relay response → RelayHttpError (+ which default back-off counter it advances). */
export function classifyRelayResponse(input: ClassifyInput): ClassifiedFailure {
  const { status, body } = input;
  const code = relayErrorCode(status, body);
  const details = parseRelayErrorDetails(body);
  const mk = (kind: RelayErrorKind, extra: Partial<RelayHttpErrorInit> = {}): RelayHttpError =>
    new RelayHttpError({ status, code, kind, details, ...extra });

  if (status === 400) {
    return { error: mk(code === 'invalid_request' ? 'invalid_request' : 'unexpected'), backoffClass: null };
  }
  if (status === 401) {
    return { error: mk(code === 'device_revoked' ? 'device_revoked' : 'unauthorized'), backoffClass: null };
  }
  if (status === 403) {
    return { error: mk(code === 'not_entitled' ? 'not_entitled' : 'unexpected'), backoffClass: null };
  }
  if (status === 404) return { error: mk('not_found'), backoffClass: null };
  if (status === 409) {
    switch (code) {
      case 'connection_revoked': return { error: mk('connection_revoked'), backoffClass: null };
      case 'connection_limit': return { error: mk('connection_limit'), backoffClass: null };
      case 'stale_epoch': return { error: mk('stale_epoch'), backoffClass: null };
      case 'ack_beyond_served': return { error: mk('ack_beyond_served'), backoffClass: null };
      default: return { error: mk('unexpected'), backoffClass: null };
    }
  }
  if (status === 413) return { error: mk('too_large'), backoffClass: null };
  if (status === 426) {
    // connection_bound shares the status but means "bound elsewhere, switch to threads", never "update required".
    if (code === THREADS_ERROR_CODES.connection_bound) return { error: mk('connection_bound'), backoffClass: null };
    return { error: mk('update_required', { protocolRange: protocolRangeOf(input, details) }), backoffClass: null };
  }
  if (status === 429) {
    const header = headerRetryAfter(input);
    if (header !== null) return { error: mk('rate_limited', { retryAfterMs: header }), backoffClass: 'rate_limited' };
    return { error: mk('rate_limited', { retryAfterMs: defaultDelay(input, 'rate_limited') }), backoffClass: 'rate_limited' };
  }
  if (status === 503) {
    const header = headerRetryAfter(input);
    switch (code) {
      case 'revoke_pending':
        return { error: mk('revoke_pending', { retryAfterMs: header ?? REVOKE_DEFAULT_RETRY_MS }), backoffClass: null };
      case 'connection_init_failed':
        return { error: mk('connection_init_failed', { retryAfterMs: 0 }), backoffClass: null };
      case 'relay_disabled':
        return {
          error: mk('unavailable', { retryAfterMs: header ?? defaultDelay(input, 'relay_disabled') }),
          backoffClass: 'relay_disabled',
        };
      case 'misconfigured':
        return {
          error: mk('unavailable', { retryAfterMs: defaultDelay(input, 'relay_disabled') }),
          backoffClass: 'relay_disabled',
        };
      default:
        return {
          error: mk('unavailable', { retryAfterMs: header ?? defaultDelay(input, 'unavailable') }),
          backoffClass: 'unavailable',
        };
    }
  }
  if (status >= 500) {
    return { error: mk('server_error', { retryAfterMs: defaultDelay(input, 'transient') }), backoffClass: 'transient' };
  }
  return { error: mk('unexpected'), backoffClass: null };
}

// ---- Thread API (protocol 2) ---------------------------------------------------------------------------

type ThreadsErrorField = (typeof THREADS_ERRORS)[ThreadsErrorCode]['fields'][number];

const FIELD_NAME_RE = /^[A-Za-z][A-Za-z0-9_.]{0,47}$/;
const OPAQUE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const isCount = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const OPERATION_NAMES: ReadonlySet<string> = new Set<string>(THREADS_OPERATION_KINDS);

/** One validator per `details` field the protocol's error table names; a field that fails is dropped. */
const THREADS_DETAIL_FIELDS: Record<ThreadsErrorField, (v: unknown) => boolean> = {
  historyGeneration: isCount,
  epoch: isCount,
  generation: isCount,
  round: isCount,
  max: isCount,
  min: isCount,
  connectionId: (v) => v === null || (typeof v === 'string' && OPAQUE_ID_RE.test(v)),
  operation: (v) => typeof v === 'string' && OPERATION_NAMES.has(v),
  threadId: isThreadId,
  inReplyToThreadId: isThreadId,
  agentId: isAgentId,
  clientOpId: (v) => typeof v === 'string' && OPAQUE_ID_RE.test(v),
  reason: (v) => typeof v === 'string' && (CONNECTION_UNAVAILABLE_REASONS as readonly string[]).includes(v),
  agentIds: (v) => Array.isArray(v) && v.length <= 64 && v.every(isAgentId),
  handle: isAgentHandle,
  recordId: isRecordId,
  retryAfter: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0,
  field: (v) => typeof v === 'string' && FIELD_NAME_RE.test(v),
  required: (v) => typeof v === 'string' && FIELD_NAME_RE.test(v),
};

/** The `details` of a thread API error: only the fields the table lists for `code`, each validated. */
export function parseThreadsErrorDetails(code: ThreadsErrorCode, body: unknown): Record<string, unknown> {
  if (body === null || typeof body !== 'object') return {};
  const raw = (body as { details?: unknown }).details;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const d = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const fields: readonly ThreadsErrorField[] = THREADS_ERRORS[code].fields;
  for (const f of fields) {
    if (!Object.prototype.hasOwnProperty.call(d, f)) continue;
    const v = d[f];
    if (THREADS_DETAIL_FIELDS[f](v)) out[f] = Array.isArray(v) ? [...(v as unknown[])] : v;
  }
  return out;
}

/** Relay error kind for a thread failure kind; null = the status-driven classification already says it. */
const RELAY_KIND_FOR_THREADS_FAILURE: Record<ThreadsFailureKind, RelayErrorKind | null> = {
  stale: 'threads_stale',
  conflict: 'threads_conflict',
  gone: 'threads_gone',
  threads_disabled: 'threads_disabled',
  store_full: 'store_full',
  not_found: 'not_found',
  invalid: null,
  paused: null,
  device_auth: null,
  not_entitled: null,
  update_required: null,
  rate_limited: null,
  unavailable: null,
  network: null,
  server_error: null,
  bad_response: null,
  unexpected: null,
};

/**
 * A non-2xx thread API response. A body naming a protocol error code with the status the protocol's table
 * gives it is classified by that code (THREADS_CODE_FAILURE_KIND); anything else falls back to the status
 * rules of classifyRelayResponse. A retry delay comes from Retry-After, else details.retryAfter (seconds,
 * like the header), else the default back-off.
 */
export function classifyThreadsResponse(input: ClassifyInput): ClassifiedFailure {
  const base = classifyRelayResponse(input);
  const raw = input.body !== null && typeof input.body === 'object' ? (input.body as { error?: unknown }).error : undefined;
  if (!isThreadsErrorCode(raw) || THREADS_ERRORS[raw].status !== input.status) return base;
  const code = raw;
  const details = parseThreadsErrorDetails(code, input.body);
  const failure = THREADS_CODE_FAILURE_KIND[code];
  let kind = RELAY_KIND_FOR_THREADS_FAILURE[failure] ?? base.error.kind;
  if (failure === 'invalid') kind = input.status === 413 ? 'too_large' : 'invalid_request';
  let backoffClass = base.backoffClass;
  let retryAfterMs = base.error.retryAfterMs;
  const header = headerRetryAfter(input);
  const detailRetry = typeof details.retryAfter === 'number' ? clampRetryAfterMs(details.retryAfter * 1000) : null;
  if (kind === 'threads_disabled') {
    backoffClass = 'relay_disabled';
    retryAfterMs = header ?? detailRetry ?? defaultDelay(input, 'relay_disabled');
  } else if (kind === 'rate_limited' || kind === 'unavailable') {
    retryAfterMs = header ?? detailRetry ?? retryAfterMs;
  } else if (RELAY_KIND_FOR_THREADS_FAILURE[failure] !== null) {
    backoffClass = null;
    retryAfterMs = null;
  }
  return {
    error: new RelayHttpError({
      status: input.status,
      code,
      kind,
      details: base.error.details,
      retryAfterMs,
      protocolRange: base.error.protocolRange,
      threadsCode: code,
      threadsDetails: details,
    }),
    backoffClass,
  };
}

function sanitizeCodePart(s: string): string {
  const cleaned = s.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 40);
  return cleaned === '' ? 'unknown' : cleaned;
}

function isSendLike(op: BridgeOp): boolean {
  return op === 'send' || op === 'reconcile' || op === 'threads';
}

/** RelayHttpError (or anything) → the core's ConnectorError. Never copies a foreign error's message. */
export function toConnectorError(e: unknown, op: BridgeOp): ConnectorError {
  if (e instanceof ConnectorError) return e;
  if (!(e instanceof RelayHttpError)) {
    return new ConnectorError('retryable', `Unexpected Bridge ${op} failure`, {
      code: 'unexpected', maybeDelivered: isSendLike(op),
    });
  }
  const httpStatus = e.status > 0 ? e.status : null;
  const base = `Bridge ${op} failed`;
  const msg = httpStatus !== null ? `${base} (${httpStatus} ${e.code})` : `${base} (${e.code})`;
  switch (e.kind) {
    case 'signed_out':
      return new ConnectorError('paused', BRIDGE_COPY.signed_out, { code: 'signed_out' });
    case 'paused': {
      // A gate refusal carries the same code and copy as the availability refusal it raced with; a
      // stopped runtime reads as turned off, exactly like availability() reports it.
      const code = e.code === 'stopped' ? 'disabled' : e.code;
      return new ConnectorError('paused', isBridgeCopyKey(code) ? BRIDGE_COPY[code] : msg, { code });
    }
    case 'device_revoked':
    case 'unauthorized':
      return new ConnectorError('device_auth', msg, { httpStatus, code: 'needs_sign_in' });
    case 'not_entitled':
      return new ConnectorError('not_entitled', msg, { httpStatus, code: 'not_entitled' });
    case 'update_required':
      return new ConnectorError('upgrade_required', msg, { httpStatus, code: 'needs_update' });
    case 'rate_limited':
      return new ConnectorError('rate_limited', msg, { httpStatus, code: 'rate_limited', retryAfterMs: e.retryAfterMs });
    case 'network':
      return new ConnectorError('retryable', msg, {
        httpStatus, code: e.code, retryAfterMs: e.retryAfterMs, maybeDelivered: isSendLike(op) && e.sent,
      });
    case 'server_error':
    case 'bad_response':
      return new ConnectorError('retryable', msg, {
        httpStatus, code: e.kind, retryAfterMs: e.retryAfterMs, maybeDelivered: isSendLike(op) && e.sent,
      });
    case 'unavailable':
    case 'revoke_pending':
    case 'connection_init_failed':
      return new ConnectorError('retryable', msg, { httpStatus, code: e.kind, retryAfterMs: e.retryAfterMs });
    case 'not_found':
      return new ConnectorError('not_found', msg, { httpStatus, code: 'relay_not_found' });
    case 'connection_revoked':
      return new ConnectorError('revoked', msg, { httpStatus, code: 'relay_revoked' });
    case 'connection_limit':
      return new ConnectorError('conflict', BRIDGE_COPY.connection_limit, { httpStatus, code: 'connection_limit' });
    case 'too_large':
      return new ConnectorError('invalid', msg, { httpStatus, code: 'message_too_large' });
    case 'invalid_request':
      return new ConnectorError('invalid', msg, { httpStatus, code: 'invalid_request' });
    case 'threads_stale':
    case 'threads_conflict':
    case 'store_full':
      return new ConnectorError('conflict', msg, { httpStatus, code: e.code });
    case 'threads_gone':
      return new ConnectorError('not_found', msg, { httpStatus, code: e.code });
    case 'connection_bound':
      return new ConnectorError('conflict', msg, { httpStatus, code: THREADS_ERROR_CODES.connection_bound });
    case 'threads_disabled':
      return new ConnectorError('retryable', msg, { httpStatus, code: e.code, retryAfterMs: e.retryAfterMs });
    case 'stale_epoch':
    case 'ack_beyond_served':
    case 'unexpected':
    default:
      return new ConnectorError('permanent', msg, {
        httpStatus, code: `relay_${e.status}_${sanitizeCodePart(e.code)}`,
      });
  }
}
