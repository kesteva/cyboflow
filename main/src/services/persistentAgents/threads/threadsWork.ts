/**
 * What the agent-thread workers (feed consumer, post outbox, history pager) share: the gate every piece of work
 * passes before it may make a thread request, the identity it then runs under, the liveness check every
 * asynchronous result is held against before it is applied, and the retry backoff.
 *
 * The rule they all follow: a piece of work reads the signed-in identity once, when it starts, pins every call
 * to it (ThreadsCallOptions.expectIdentity), writes only that account's rows, and drops any result that comes
 * back after the work was stopped or another identity signed in. The store additionally compares every result
 * with the feed cursor or account epoch it was requested under, so a result from an older epoch writes nothing.
 */
import { isConnectorCallable } from '../../../../../shared/types/persistentAgents';
import type { ThreadsIdentity } from '../../../orchestrator/persistentAgents/rows';
import {
  sameThreadsIdentity,
  type ThreadsCallOptions,
  type ThreadsTransport,
  type ThreadsTransportIdentity,
} from '../threadsContract';

/** Why a worker makes no thread request now. */
export const THREADS_WORK_PAUSE_REASONS = [
  /** The worker was stopped. */
  'stopped',
  /** Persistent agents are off (the dev-build gate, agents.enabled, or their kill switch). */
  'not_running',
  /** The agent-threads kill switch is set. */
  'killed',
  /** No account is signed in. */
  'signed_out',
  /** The transport refuses calls now (locked, offline window, closed entitlement gate, …). */
  'unavailable',
  /** Threads are switched off on the server. */
  'threads_disabled',
  /** Another account (or device) signed in while the work ran: its results were dropped. */
  'identity_changed',
] as const;
export type ThreadsWorkPauseReason = (typeof THREADS_WORK_PAUSE_REASONS)[number];

export interface ThreadsWorkGateInput {
  started: boolean;
  running: boolean;
  killed: boolean;
  /** Check availability for the lifecycle calls (state, switch-off, deletes) instead. */
  lifecycle?: boolean;
}

/** The identity work may run under now, or why it may not. Synchronous, no network. */
export function threadsWorkGate(
  transport: ThreadsTransport, input: ThreadsWorkGateInput,
): { ok: true; identity: ThreadsTransportIdentity } | { ok: false; reason: ThreadsWorkPauseReason } {
  if (!input.started) return { ok: false, reason: 'stopped' };
  if (!input.running) return { ok: false, reason: 'not_running' };
  if (input.killed) return { ok: false, reason: 'killed' };
  const identity = transport.identity();
  if (identity === null) return { ok: false, reason: 'signed_out' };
  if (!isConnectorCallable(transport.availability(input.lifecycle ? { lifecycle: true } : undefined))) {
    return { ok: false, reason: 'unavailable' };
  }
  return { ok: true, identity };
}

/**
 * What a started worker's own timer should be: its periodic tick, one wake-up at a time, or none at all.
 * - periodic: the gate is open, work may come due on its own.
 * - at: the transport refuses for a window that ends at a known time (a rate-limit block): wake once then.
 * - none: nobody is signed in, the transport is closed for a reason that announces its own end (sign-in, unlock,
 *   entitlement, update, start-up delay: each reaches the worker as a kick), or the worker is off. No timer runs;
 *   the next kick re-arms it.
 */
export type ThreadsWorkWake = { kind: 'periodic' } | { kind: 'at'; atMs: number } | { kind: 'none' };

export function threadsWorkWake(transport: ThreadsTransport, input: ThreadsWorkGateInput): ThreadsWorkWake {
  const gate = threadsWorkGate(transport, input);
  if (gate.ok) return { kind: 'periodic' };
  if (gate.reason !== 'unavailable') return { kind: 'none' };
  const retryAt = transport.availability(input.lifecycle ? { lifecycle: true } : undefined).retryAt;
  const atMs = retryAt === null ? Number.NaN : Date.parse(retryAt);
  return Number.isFinite(atMs) ? { kind: 'at', atMs } : { kind: 'none' };
}

/**
 * A worker's own timer, armed to what threadsWorkWake (and the worker's extra rules) decide: a periodic tick, a
 * single wake-up (on the periodic seam, cleared when it fires) or nothing.
 */
export class ThreadsWorkTimer {
  private handle: ReturnType<typeof setInterval> | null = null;
  private armed: ThreadsWorkWake = { kind: 'none' };

  constructor(private readonly deps: {
    setInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
    clearInterval: (t: ReturnType<typeof setInterval>) => void;
    now: () => number;
    periodMs: number;
    /** The shortest wait of a single wake-up (never a hot loop). */
    minDelayMs: number;
    onTick: () => void;
    onWake: () => void;
  }) {}

  set(want: ThreadsWorkWake): void {
    if (want.kind === 'periodic' && this.armed.kind === 'periodic') return;
    if (want.kind === 'at' && this.armed.kind === 'at' && this.armed.atMs === want.atMs) return;
    this.clear();
    if (want.kind === 'none') return;
    const fn = want.kind === 'periodic'
      ? () => this.deps.onTick()
      : () => {
        this.clear();
        this.deps.onWake();
      };
    const ms = want.kind === 'periodic'
      ? this.deps.periodMs
      : Math.max(this.deps.minDelayMs, want.atMs - this.deps.now());
    const t = this.deps.setInterval(fn, ms);
    (t as { unref?: () => void }).unref?.();
    this.handle = t;
    this.armed = want;
  }

  clear(): void {
    if (this.handle !== null) this.deps.clearInterval(this.handle);
    this.handle = null;
    this.armed = { kind: 'none' };
  }

  /** Test seam. */
  state(): ThreadsWorkWake {
    return this.armed;
  }
}

/** The account a transport identity's rows are stamped with (the device is not part of it). */
export function storeIdentity(t: ThreadsTransportIdentity): ThreadsIdentity {
  return { origin: t.origin, accountId: t.accountId };
}

/** The call options that pin a call to the identity its result will be applied under. */
export function pinnedTo(identity: ThreadsTransportIdentity, signal?: AbortSignal): ThreadsCallOptions {
  return signal ? { expectIdentity: identity, signal } : { expectIdentity: identity };
}

/** True while `identity` is still the one the transport would send as. */
export function stillSignedInAs(transport: ThreadsTransport, identity: ThreadsTransportIdentity): boolean {
  const now = transport.identity();
  return now !== null && sameThreadsIdentity(now, identity);
}

/** min(5 s × 2^(attempt−1), 300 s): 5, 10, 20, 40, 80, 160, 300, 300 … */
export function threadsBackoffMs(attempt: number): number {
  return Math.min(5_000 * 2 ** (Math.max(1, attempt) - 1), 300_000);
}

/** A short, fixed description of an error for logs (never a body, URL or header). */
export function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown';
}
