/**
 * The optional doorbell: the account-wide thread socket (/bridge/v2/doorbell), one per device, open while the thread
 * wiring wants it (DoorbellDeps.threads). Its frames ({v: 2, epoch, seq}, seq = the account's change counter) and
 * every (re)open go to the thread feed, which reads the feed every THREADS_DOORBELL_POLL_MS while this socket is
 * open and at its usual rate otherwise. The feed is the source of truth; a ring only reads it early, and every
 * (re)open is a ring, so frames missed while disconnected cost nothing. Absent or failing, the feed keeps polling.
 *
 * A failed upgrade hides its HTTP status, so it is classified with the thread API's GET /state (it answers while
 * threads are switched off): threads off on the server, or a relay without the thread API, close the socket for a
 * while; an upgrade that keeps failing while GET /state answers closes it for DOORBELL_DISABLE_MS.
 *
 * Lifecycle: pause()/resume() are reversible (Bridge stop/start); stop() is terminal (quit only).
 * Every teardown nulls the socket's handlers and clears every timer synchronously.
 */
import type { LoggerLike } from '../../../../orchestrator/types';
import { computeBackoffMs } from '../../../cloud/backoff';
import type { CloudAccountHandle } from '../../../cloud/cloudAccountHandle';
import {
  DOORBELL_BACKOFF,
  DOORBELL_BUDGET_MAX_WAIT_MS,
  DOORBELL_CLOSE_HEARTBEAT,
  DOORBELL_CLOSE_NORMAL,
  DOORBELL_DISABLE_MS,
  DOORBELL_LIVENESS_TIMEOUT_MS,
  DOORBELL_MAX_UNEXPLAINED_FAILURES,
  DOORBELL_PING_INTERVAL_MS,
  DOORBELL_STABLE_MS,
  DOORBELL_THREADS_OFF_RECHECK_MS,
} from './constants';
import { isThreadsTransportError, type ThreadsTransport } from '../../threadsContract';
import {
  DOORBELL_CLOSE_DEVICE_REVOKED,
  RELAY_PROTOCOL_HEADER,
  RELAY_THREADS_PROTOCOL_VERSION,
  isThreadsDoorbellFrame,
  threadsPath,
  type RelayThreadsDoorbellFrame,
} from '../../../../../../shared/types/relayProtocol';
import type { DoorbellSocket, DoorbellSocketFactory } from './doorbellSocket';
import { isSafeRelayOrigin } from './relayClient';
import type { RequestBudget } from './requestBudget';
import type { BridgeStatus, DoorbellState } from './types';

/** Relay-defined close code: the account was deleted. Not part of the vendored protocol file. */
export const DOORBELL_CLOSE_ACCOUNT_DELETED = 4410;

export interface DoorbellRuntime {
  status(): BridgeStatus;
  setDoorbellState(s: DoorbellState): void;
  readonly budget: RequestBudget;
  readonly signal: AbortSignal;
}

/**
 * Why a thread socket upgrade failed, as far as an HTTP probe can tell: 'reachable' (the thread API answers
 * and threads are on: the failure is unexplained), 'threads_disabled' (switched off on the server), or
 * 'unsupported' (the relay has no thread API, or not this protocol). A probe that cannot tell rejects.
 */
export type ThreadsSocketProbe = 'reachable' | 'threads_disabled' | 'unsupported';

/** The thread wiring's side of the account-wide socket. */
export interface ThreadsDoorbellHooks {
  /** Keep the account-wide thread socket open. Read on every reconcile. */
  wanted(): boolean;
  /** A thread frame, or null when the socket (re)opened (a sweep: read the feed). Must not throw. */
  onRing(frame: RelayThreadsDoorbellFrame | null): void;
  /** Classifies a failed upgrade (see probeThreadsSocket); absent = every failure is unexplained. */
  probe?(): Promise<ThreadsSocketProbe>;
}

/** The thread socket's probe over the thread API: GET /state answers while threads are switched off. */
export async function probeThreadsSocket(transport: Pick<ThreadsTransport, 'getState'>): Promise<ThreadsSocketProbe> {
  try {
    const state = await transport.getState();
    return state.threadsEnabled ? 'reachable' : 'threads_disabled';
  } catch (e) {
    if (isThreadsTransportError(e)) {
      if (e.kind === 'threads_disabled') return 'threads_disabled';
      if (e.kind === 'not_found' || e.kind === 'update_required') return 'unsupported';
    }
    throw e;
  }
}

export interface DoorbellDeps {
  createSocket: DoorbellSocketFactory | null;
  cloud: Pick<CloudAccountHandle, 'getDevice' | 'getToken' | 'markRevoked'>;
  /** Read through getters each time, so a restarted runtime's fresh budget/signal are used. */
  runtime: DoorbellRuntime;
  /** Extra precondition (the Bridge start delay). */
  canRun?: () => boolean;
  /** The account-wide thread socket; absent = no socket. */
  threads?: ThreadsDoorbellHooks;
  appVersion: string;
  logger: LoggerLike;
  now?: () => number;
  random?: () => number;
}

type Timer = ReturnType<typeof setTimeout>;

function unrefTimer<T extends Timer>(t: T): T {
  (t as { unref?: () => void }).unref?.();
  return t;
}

/** The account-wide thread socket: wss://<origin host>/bridge/v2/doorbell (ws:// only for a loopback http origin). */
export function threadsDoorbellUrl(origin: string): string | null {
  if (!isSafeRelayOrigin(origin)) return null;
  const u = new URL(threadsPath('doorbell'), origin);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  return u.toString();
}

const OPERATIONAL: ReadonlySet<BridgeStatus['state']> = new Set(['ready', 'degraded']);

export class Doorbell {
  private st: DoorbellState = 'off';
  private socket: DoorbellSocket | null = null;
  private gen = 0;
  private attempt = 0;
  /** Unexplained upgrade failures in a row, and the window in which no socket is tried. */
  private unexplained = 0;
  private disabledUntil = 0;
  private disableTimer: Timer | null = null;
  private openedAt = 0;
  private atConnect: { deviceId: string } | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private livenessTimer: Timer | null = null;
  private backoffTimer: Timer | null = null;
  private reconciling = false;
  private warnedUnavailable = false;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(private readonly deps: DoorbellDeps) {
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
  }

  state(): DoorbellState {
    return this.st;
  }

  healthy(): boolean {
    return this.st === 'open';
  }

  /** The account-wide thread socket is open (the thread feed then only needs its slow head check). */
  threadsOpen(): boolean {
    return this.st === 'open';
  }

  /** Re-evaluates whether the socket should exist; opens/closes accordingly. Idempotent, never throws. */
  reconcile(): void {
    if (this.st === 'stopped' || this.st === 'paused' || this.reconciling) return;
    this.reconciling = true;
    try {
      if (this.deps.createSocket === null) {
        this.setState('unavailable');
        return;
      }
      if (this.disabled()) {
        if (this.st !== 'unavailable') {
          this.teardown(DOORBELL_CLOSE_NORMAL, 'not needed');
          this.setState('unavailable');
        }
        return;
      }
      if (this.shouldRun()) {
        if (this.st === 'off' || this.st === 'unavailable') void this.connect();
      } else if (this.st !== 'off') {
        this.teardown(DOORBELL_CLOSE_NORMAL, 'not needed');
        this.setState('off');
      }
    } catch (e) {
      this.deps.logger.warn('[bridge] doorbell reconcile failed', { error: e instanceof Error ? e.name : 'unknown' });
    } finally {
      this.reconciling = false;
    }
  }

  /** Sync, reversible: closes the socket, clears every timer. */
  pause(): void {
    if (this.st === 'stopped' || this.st === 'paused') return;
    this.teardown(DOORBELL_CLOSE_NORMAL, 'paused');
    // The disable window's timer is gone, so drop the window too: resume() starts fresh.
    this.clearDisable();
    this.disabledUntil = 0;
    this.unexplained = 0;
    this.attempt = 0;
    this.setState('paused');
  }

  resume(): void {
    if (this.st !== 'paused') return;
    this.setState('off');
    this.reconcile();
  }

  /** Sync, idempotent, terminal (quit only). */
  stop(): void {
    if (this.st === 'stopped') return;
    this.teardown(DOORBELL_CLOSE_NORMAL, 'app quitting');
    this.clearDisable();
    this.setState('stopped');
  }

  // ---- internals -------------------------------------------------------------------------------

  private setState(s: DoorbellState): void {
    if (this.st === s) return;
    this.st = s;
    this.deps.runtime.setDoorbellState(s);
  }

  /** The thread wiring asks for the socket. */
  private wanted(): boolean {
    try {
      return this.deps.threads?.wanted() === true;
    } catch {
      return false;
    }
  }

  private disabled(): boolean {
    return this.disabledUntil > this.now();
  }

  private shouldRun(): boolean {
    if (this.deps.createSocket === null) return false;
    if (this.deps.canRun && !this.deps.canRun()) return false;
    if (this.disabled() || !this.wanted()) return false;
    if (!OPERATIONAL.has(this.deps.runtime.status().state)) return false;
    return this.deps.cloud.getDevice() !== null;
  }

  private async connect(): Promise<void> {
    const gen = ++this.gen;
    this.setState('connecting');
    try {
      await this.deps.runtime.budget.acquire('high', DOORBELL_BUDGET_MAX_WAIT_MS, this.deps.runtime.signal);
    } catch {
      if (gen !== this.gen) return;
      this.scheduleBackoff();
      return;
    }
    if (gen !== this.gen || this.st !== 'connecting') return;
    if (!this.shouldRun()) {
      this.setState('off');
      return;
    }
    const factory = this.deps.createSocket;
    const dev = this.deps.cloud.getDevice();
    const tok = dev ? this.deps.cloud.getToken() : null;
    if (factory === null || dev === null || tok === null) {
      this.setState('off');
      return;
    }
    const url = threadsDoorbellUrl(dev.origin);
    if (url === null) {
      this.setState('unavailable');
      return;
    }
    this.atConnect = { deviceId: dev.deviceId };
    let s: DoorbellSocket;
    try {
      s = factory(url, {
        Authorization: `Bearer ${tok}`,
        [RELAY_PROTOCOL_HEADER]: String(RELAY_THREADS_PROTOCOL_VERSION),
        'Cyboflow-App-Version': this.deps.appVersion,
      });
    } catch {
      void this.classify(gen);
      return;
    }
    this.socket = s;
    s.onopen = () => {
      if (this.socket !== s) return;
      this.onOpen();
    };
    s.onmessage = (ev) => {
      if (this.socket !== s) return;
      this.armLiveness();
      this.handleData(ev.data);
    };
    s.onerror = () => undefined;
    s.onclose = (ev) => {
      if (this.socket !== s) return;
      const wasOpen = this.st === 'open';
      this.socket = null;
      this.clearSocketTimers();
      this.handleClose(ev.code, wasOpen, gen);
    };
  }

  private onOpen(): void {
    this.setState('open');
    this.openedAt = this.now();
    this.unexplained = 0;
    this.deps.logger.info('[bridge] doorbell open');
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = unrefTimer(setInterval(() => {
      try {
        this.socket?.send('ping');
      } catch {
        // ignored: the liveness deadline handles a dead socket
      }
    }, DOORBELL_PING_INTERVAL_MS));
    this.armLiveness();
    // Every (re)open is a ring: frames missed while disconnected cost nothing.
    this.ring(null);
  }

  private armLiveness(): void {
    if (this.livenessTimer) clearTimeout(this.livenessTimer);
    this.livenessTimer = unrefTimer(setTimeout(() => {
      this.livenessTimer = null;
      if (this.st !== 'open') return;
      this.deps.logger.info('[bridge] doorbell heartbeat timeout');
      this.bumpAttemptAfterOpen();
      this.teardown(DOORBELL_CLOSE_HEARTBEAT, 'heartbeat timeout');
      this.scheduleBackoff();
    }, DOORBELL_LIVENESS_TIMEOUT_MS));
  }

  private handleData(data: unknown): void {
    if (typeof data !== 'string' || data === 'pong') return;
    let frame: unknown;
    try {
      frame = JSON.parse(data) as unknown;
    } catch {
      this.deps.logger.debug('[bridge] doorbell frame malformed');
      return;
    }
    if (frame === null || typeof frame !== 'object' || !isThreadsDoorbellFrame(frame)) return;
    if (frame.epoch < 1 || frame.seq < 0) return;
    this.deps.logger.debug('[bridge] doorbell thread frame');
    this.ring({ v: 2, epoch: frame.epoch, seq: frame.seq });
  }

  private ring(frame: RelayThreadsDoorbellFrame | null): void {
    try {
      this.deps.threads?.onRing(frame);
    } catch (e) {
      this.deps.logger.warn('[bridge] doorbell thread ring failed', { error: e instanceof Error ? e.name : 'unknown' });
    }
  }

  private bumpAttemptAfterOpen(): void {
    this.attempt = this.now() - this.openedAt >= DOORBELL_STABLE_MS ? 0 : this.attempt + 1;
  }

  private sameDeviceAsConnect(): boolean {
    const dev = this.deps.cloud.getDevice();
    return this.atConnect !== null && dev !== null && dev.deviceId === this.atConnect.deviceId;
  }

  private handleClose(code: number, wasOpen: boolean, gen: number): void {
    if (code === DOORBELL_CLOSE_DEVICE_REVOKED || code === DOORBELL_CLOSE_ACCOUNT_DELETED) {
      const same = this.sameDeviceAsConnect();
      this.setState('off');
      if (same) this.deps.cloud.markRevoked(code === DOORBELL_CLOSE_DEVICE_REVOKED ? 'device_revoked' : 'account_deleted');
      else this.reconcile();
      return;
    }
    if (wasOpen) {
      this.bumpAttemptAfterOpen();
      this.scheduleBackoff();
      return;
    }
    void this.classify(gen);
  }

  /**
   * A failed upgrade hides its HTTP status: probe the thread API to learn why. Threads off on the server, or a relay
   * without the thread API, close the socket for a while; an upgrade that keeps failing while the probe answers is
   * closed for DOORBELL_DISABLE_MS.
   */
  private async classify(gen: number): Promise<void> {
    const probe = this.deps.threads?.probe;
    let verdict: ThreadsSocketProbe;
    try {
      verdict = probe ? await probe() : 'reachable';
    } catch {
      if (gen !== this.gen) return;
      if (!OPERATIONAL.has(this.deps.runtime.status().state)) {
        this.setState('off');
        return;
      }
      this.attempt += 1;
      this.scheduleBackoff();
      return;
    }
    if (gen !== this.gen) return;
    if (verdict === 'threads_disabled' || verdict === 'unsupported') {
      // Not a socket fault: no socket for a while (the feed keeps polling).
      this.deps.logger.info('[bridge] thread doorbell not available for now', { reason: verdict });
      this.disable(verdict === 'threads_disabled' ? DOORBELL_THREADS_OFF_RECHECK_MS : DOORBELL_DISABLE_MS);
      return;
    }
    this.unexplained += 1;
    if (this.unexplained >= DOORBELL_MAX_UNEXPLAINED_FAILURES) {
      if (!this.warnedUnavailable) {
        this.warnedUnavailable = true;
        this.deps.logger.warn('[bridge] thread doorbell upgrade fails while HTTP works; polling for now');
      }
      this.disable(DOORBELL_DISABLE_MS);
      return;
    }
    this.attempt += 1;
    this.scheduleBackoff();
  }

  /** No socket for `ms`; when the window ends, reconcile. */
  private disable(ms: number): void {
    this.attempt = 0;
    this.disabledUntil = this.now() + ms;
    this.clearDisable();
    this.setState('unavailable');
    this.disableTimer = unrefTimer(setTimeout(() => {
      this.disableTimer = null;
      this.disabledUntil = 0;
      this.unexplained = 0;
      if (this.st === 'unavailable') {
        this.setState('off');
        this.reconcile();
      }
    }, ms));
  }

  private scheduleBackoff(): void {
    if (this.st === 'stopped' || this.st === 'paused') return;
    if (this.backoffTimer) clearTimeout(this.backoffTimer);
    const delay = Math.round(computeBackoffMs({
      attempt: this.attempt, baseMs: DOORBELL_BACKOFF.baseMs, capMs: DOORBELL_BACKOFF.capMs, random: this.random,
    }));
    this.setState('backoff');
    this.backoffTimer = unrefTimer(setTimeout(() => {
      this.backoffTimer = null;
      if (this.st !== 'backoff') return;
      if (this.shouldRun()) void this.connect();
      else this.setState('off');
    }, delay));
  }

  private clearSocketTimers(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    if (this.livenessTimer) clearTimeout(this.livenessTimer);
    this.livenessTimer = null;
  }

  private clearDisable(): void {
    if (this.disableTimer) clearTimeout(this.disableTimer);
    this.disableTimer = null;
  }

  /** Invalidates pending async work, clears socket/backoff timers, closes the socket with handlers nulled. */
  private teardown(code: number, reason: string): void {
    this.gen += 1;
    this.clearSocketTimers();
    if (this.backoffTimer) clearTimeout(this.backoffTimer);
    this.backoffTimer = null;
    const s = this.socket;
    this.socket = null;
    if (s) {
      s.onopen = null;
      s.onmessage = null;
      s.onerror = null;
      s.onclose = null;
      if (s.readyState === 0 || s.readyState === 1) {
        try {
          s.close(code, reason);
        } catch {
          // close() never throws into the app
        }
      }
    }
  }
}
