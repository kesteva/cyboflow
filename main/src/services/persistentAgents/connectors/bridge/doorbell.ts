/**
 * The optional doorbell: one WebSocket per device that rings when a connection has new inbound. Pull is
 * the source of truth; a ring only kicks the pump early, and every (re)open sweeps all connections so
 * rings missed while disconnected cost nothing. Absent or failing, the Bridge keeps working by polling.
 *
 * Two sockets, one at a time. The connection socket (/bridge/v1/doorbell) runs while this device has a Bridge
 * connection of the signed-in account. The account-wide thread socket (/bridge/v2/doorbell) runs instead while
 * the thread wiring wants it (DoorbellDeps.threads), whether or not this machine has a connection: its frames
 * ({v: 2, epoch, seq}, seq = the account's change counter) and every (re)open go to the thread feed, which
 * reads the feed every THREADS_DOORBELL_POLL_MS while this socket is open and at its usual rate otherwise.
 * Either socket accepts both frame kinds of the protocol's union: a connection frame still kicks that
 * connection, a thread frame still reaches the feed.
 *
 * A failed upgrade is classified per socket kind, and each kind has its own pull-only window, so trouble with
 * the thread socket never takes the connection socket away. The thread socket is probed with the thread API's
 * GET /state (it answers while threads are switched off): threads off on the server, or a relay without the
 * thread API, close the thread socket for a while and the connection socket stands in when this device has a
 * connection; an upgrade that keeps failing while GET /state answers closes it for DOORBELL_DISABLE_MS.
 *
 * Lifecycle: pause()/resume() are reversible (Bridge stop/start); stop() is terminal (quit only).
 * Every teardown nulls the socket's handlers and clears every timer synchronously.
 */
import type { LoggerLike } from '../../../../orchestrator/types';
import { computeBackoffMs } from '../../../cloud/backoff';
import type { CloudAccountHandle } from '../../../cloud/cloudAccountHandle';
import type { ConnectionHandle } from '../../connectorContract';
import { bridgeRemoteMatchesAccount, parseBridgeRemote } from './bridgeRemote';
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
  DOORBELL_SWEEP_STAGGER_MS,
  DOORBELL_THREADS_OFF_RECHECK_MS,
  RELAY_BASE_PATH,
} from './constants';
import { isThreadsTransportError, type ThreadsTransport } from '../../threadsContract';
import {
  DOORBELL_CLOSE_DEVICE_REVOKED,
  RELAY_PROTOCOL_HEADER,
  RELAY_PROTOCOL_VERSION,
  RELAY_THREADS_PROTOCOL_VERSION,
  isThreadsDoorbellFrame,
  threadsPath,
  type RelayThreadsDoorbellFrame,
} from '../../../../../../shared/types/relayProtocol';
import type { DoorbellSocket, DoorbellSocketFactory } from './doorbellSocket';
import type { RelayClient } from './relayClient';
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
  /** Open the account-wide thread socket instead of the connection socket. Read on every reconcile. */
  wanted(): boolean;
  /** A thread frame, or null when the socket (re)opened (a sweep: read the feed). Must not throw. */
  onRing(frame: RelayThreadsDoorbellFrame | null): void;
  /** Classifies a failed thread socket upgrade (see probeThreadsSocket); absent = the connection probe. */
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
  relay: Pick<RelayClient, 'listConnections'>;
  listHandles(): ConnectionHandle[];
  findLocalId(relayConnectionId: string): string | null;
  kick(connectionId: string): void;
  reportConnectionGone(connectionId: string, reason: 'account_deleted'): void;
  /** Extra precondition (the Bridge start delay). */
  canRun?: () => boolean;
  /** The account-wide thread socket; absent = the connection socket only. */
  threads?: ThreadsDoorbellHooks;
  appVersion: string;
  logger: LoggerLike;
  now?: () => number;
  random?: () => number;
}

type Timer = ReturnType<typeof setTimeout>;
type SocketKind = 'connections' | 'threads';

function unrefTimer<T extends Timer>(t: T): T {
  (t as { unref?: () => void }).unref?.();
  return t;
}

/** wss://<origin host>/bridge/v1/doorbell (ws:// only for a loopback http origin). */
export function doorbellUrl(origin: string): string | null {
  return socketUrl(origin, `${RELAY_BASE_PATH}/doorbell`);
}

/** The account-wide thread socket: wss://<origin host>/bridge/v2/doorbell (ws:// only for a loopback http origin). */
export function threadsDoorbellUrl(origin: string): string | null {
  return socketUrl(origin, threadsPath('doorbell'));
}

function socketUrl(origin: string, path: string): string | null {
  if (!isSafeRelayOrigin(origin)) return null;
  const u = new URL(path, origin);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  return u.toString();
}

const OPERATIONAL: ReadonlySet<BridgeStatus['state']> = new Set(['ready', 'degraded']);
const SOCKET_KINDS: readonly SocketKind[] = ['connections', 'threads'];
const MAX_FRAME_ID = 128;

export class Doorbell {
  private st: DoorbellState = 'off';
  private socket: DoorbellSocket | null = null;
  private gen = 0;
  private attempt = 0;
  /** Per socket kind: unexplained upgrade failures, and the pull-only window. */
  private readonly unexplained: Record<SocketKind, number> = { connections: 0, threads: 0 };
  private readonly disabledUntil: Record<SocketKind, number> = { connections: 0, threads: 0 };
  private readonly disableTimers: Record<SocketKind, Timer | null> = { connections: null, threads: null };
  private openedAt = 0;
  private atConnect: { deviceId: string; accountId: string; origin: string; threads: boolean } | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private livenessTimer: Timer | null = null;
  private backoffTimer: Timer | null = null;
  private readonly sweepTimers = new Set<Timer>();
  private reconciling = false;
  private readonly warnedUnavailable = new Set<SocketKind>();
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
    return this.st === 'open' && this.atConnect?.threads === true;
  }

  /** Re-evaluates whether a socket should exist; opens/closes accordingly. Idempotent, never throws. */
  reconcile(): void {
    if (this.st === 'stopped' || this.st === 'paused' || this.reconciling) return;
    this.reconciling = true;
    try {
      if (this.deps.createSocket === null) {
        this.setState('unavailable');
        return;
      }
      if (this.disabled(this.kindNow())) {
        if (this.st !== 'unavailable') {
          this.teardown(DOORBELL_CLOSE_NORMAL, 'not needed');
          this.setState('unavailable');
        }
        return;
      }
      if (this.shouldRun()) {
        if (this.socketKindStale()) {
          // The thread wiring changed its mind, or the thread socket's window opened or closed: swap sockets.
          this.teardown(DOORBELL_CLOSE_NORMAL, 'socket changed');
          this.setState('off');
        }
        if (this.st === 'off' || this.st === 'unavailable') void this.connect();
      } else {
        // The thread socket is wanted but in its pull-only window, with no connection to stand in for it.
        const idle: DoorbellState = this.threadsRequested() && this.disabled('threads') ? 'unavailable' : 'off';
        if (this.st !== idle) {
          this.teardown(DOORBELL_CLOSE_NORMAL, 'not needed');
          this.setState(idle);
        }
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
    // The disable windows' timers are gone, so drop the windows too: resume() starts fresh.
    for (const kind of SOCKET_KINDS) {
      this.clearDisable(kind);
      this.disabledUntil[kind] = 0;
      this.unexplained[kind] = 0;
    }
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
    for (const kind of SOCKET_KINDS) this.clearDisable(kind);
    this.setState('stopped');
  }

  // ---- internals -------------------------------------------------------------------------------

  private setState(s: DoorbellState): void {
    if (this.st === s) return;
    this.st = s;
    this.deps.runtime.setDoorbellState(s);
  }

  private matchingHandles(): ConnectionHandle[] {
    const dev = this.deps.cloud.getDevice();
    return this.deps.listHandles().filter((h) => {
      const r = parseBridgeRemote(h.remote);
      return r !== null && bridgeRemoteMatchesAccount(r, dev);
    });
  }

  /** The thread wiring asks for the thread socket. */
  private threadsRequested(): boolean {
    try {
      return this.deps.threads?.wanted() === true;
    } catch {
      return false;
    }
  }

  /** The thread socket is the one to run now: asked for, and not in its pull-only window. */
  private threadsWanted(): boolean {
    return this.threadsRequested() && !this.disabled('threads');
  }

  private kindNow(): SocketKind {
    return this.threadsWanted() ? 'threads' : 'connections';
  }

  private disabled(kind: SocketKind): boolean {
    return this.disabledUntil[kind] > this.now();
  }

  /** A socket is open or opening for the kind the thread wiring no longer wants. */
  private socketKindStale(): boolean {
    if (this.st !== 'open' && this.st !== 'connecting') return false;
    return this.atConnect !== null && this.atConnect.threads !== this.threadsWanted();
  }

  private shouldRun(): boolean {
    if (this.deps.createSocket === null) return false;
    if (this.deps.canRun && !this.deps.canRun()) return false;
    const kind = this.kindNow();
    if (this.disabled(kind)) return false;
    if (!OPERATIONAL.has(this.deps.runtime.status().state)) return false;
    // The account-wide socket needs a signed-in device only; the connection socket needs a connection.
    if (kind === 'threads') return this.deps.cloud.getDevice() !== null;
    return this.matchingHandles().length > 0;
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
    const threads = this.threadsWanted();
    const url = threads ? threadsDoorbellUrl(dev.origin) : doorbellUrl(dev.origin);
    if (url === null) {
      this.setState('unavailable');
      return;
    }
    this.atConnect = { deviceId: dev.deviceId, accountId: dev.accountId, origin: dev.origin, threads };
    let s: DoorbellSocket;
    try {
      s = factory(url, {
        Authorization: `Bearer ${tok}`,
        [RELAY_PROTOCOL_HEADER]: String(threads ? RELAY_THREADS_PROTOCOL_VERSION : RELAY_PROTOCOL_VERSION),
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
    this.unexplained[this.atConnect?.threads ? 'threads' : 'connections'] = 0;
    this.deps.logger.info('[bridge] doorbell open', { socket: this.atConnect?.threads ? 'threads' : 'connections' });
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = unrefTimer(setInterval(() => {
      try {
        this.socket?.send('ping');
      } catch {
        // ignored: the liveness deadline handles a dead socket
      }
    }, DOORBELL_PING_INTERVAL_MS));
    this.armLiveness();
    this.sweep();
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
    if (frame === null || typeof frame !== 'object') return;
    if (isThreadsDoorbellFrame(frame)) {
      if (frame.epoch < 1 || frame.seq < 0) return;
      this.deps.logger.debug('[bridge] doorbell thread frame');
      this.ringThreads({ v: 2, epoch: frame.epoch, seq: frame.seq });
      return;
    }
    if ('v' in frame) return;
    const f = frame as { connectionId?: unknown; head?: unknown };
    if (typeof f.connectionId !== 'string' || f.connectionId.length === 0 || f.connectionId.length > MAX_FRAME_ID) return;
    if (typeof f.head !== 'number' || !Number.isSafeInteger(f.head) || f.head < 0) return;
    const localId = this.deps.findLocalId(f.connectionId);
    if (localId === null) return;
    this.deps.logger.debug('[bridge] doorbell frame', { connectionId: localId });
    this.deps.kick(localId);
  }

  private ringThreads(frame: RelayThreadsDoorbellFrame | null): void {
    try {
      this.deps.threads?.onRing(frame);
    } catch (e) {
      this.deps.logger.warn('[bridge] doorbell thread ring failed', { error: e instanceof Error ? e.name : 'unknown' });
    }
  }

  private sweep(): void {
    if (this.atConnect?.threads) this.ringThreads(null);
    this.matchingHandles().forEach((h, i) => {
      const t = unrefTimer(setTimeout(() => {
        this.sweepTimers.delete(t);
        this.deps.kick(h.connectionId);
      }, i * DOORBELL_SWEEP_STAGGER_MS));
      this.sweepTimers.add(t);
    });
  }

  private bumpAttemptAfterOpen(): void {
    this.attempt = this.now() - this.openedAt >= DOORBELL_STABLE_MS ? 0 : this.attempt + 1;
  }

  private sameDeviceAsConnect(): boolean {
    const dev = this.deps.cloud.getDevice();
    return this.atConnect !== null && dev !== null && dev.deviceId === this.atConnect.deviceId;
  }

  private handleClose(code: number, wasOpen: boolean, gen: number): void {
    if (code === DOORBELL_CLOSE_DEVICE_REVOKED) {
      const same = this.sameDeviceAsConnect();
      this.setState('off');
      if (same) this.deps.cloud.markRevoked('device_revoked');
      else this.reconcile();
      return;
    }
    if (code === DOORBELL_CLOSE_ACCOUNT_DELETED) {
      const same = this.sameDeviceAsConnect();
      const at = this.atConnect;
      this.setState('off');
      if (!same || at === null) {
        this.reconcile();
        return;
      }
      const gone = this.deps.listHandles().filter((h) => {
        const r = parseBridgeRemote(h.remote);
        return r !== null && r.accountId === at.accountId && r.origin === at.origin;
      });
      this.deps.cloud.markRevoked('account_deleted');
      for (const h of gone) this.deps.reportConnectionGone(h.connectionId, 'account_deleted');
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
   * A failed upgrade hides its HTTP status: probe over HTTP to learn why. The thread socket is probed with the
   * thread API (when the wiring gives a probe), the connection socket with the connection list. Each kind
   * counts its own unexplained failures and has its own pull-only window.
   */
  private async classify(gen: number): Promise<void> {
    const kind: SocketKind = this.atConnect?.threads ? 'threads' : 'connections';
    const probe = kind === 'threads' ? this.deps.threads?.probe : undefined;
    let verdict: ThreadsSocketProbe;
    try {
      if (probe) {
        verdict = await probe();
      } else {
        await this.deps.relay.listConnections({ probe: true });
        verdict = 'reachable';
      }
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
      // Not a socket fault: no thread socket for a while; the connection socket stands in when it can.
      this.deps.logger.info('[bridge] thread doorbell not available; connection doorbell stands in', { reason: verdict });
      this.disable('threads', verdict === 'threads_disabled' ? DOORBELL_THREADS_OFF_RECHECK_MS : DOORBELL_DISABLE_MS);
      this.attempt = 0;
      this.fallBack();
      return;
    }
    this.unexplained[kind] += 1;
    if (this.unexplained[kind] >= DOORBELL_MAX_UNEXPLAINED_FAILURES) {
      if (!this.warnedUnavailable.has(kind)) {
        this.warnedUnavailable.add(kind);
        this.deps.logger.warn(kind === 'threads'
          ? '[bridge] thread doorbell upgrade fails while HTTP works; connection doorbell or pull-only for now'
          : '[bridge] doorbell upgrade fails while HTTP works; pull-only for now');
      }
      this.disable(kind, DOORBELL_DISABLE_MS);
      if (kind === 'threads') {
        this.attempt = 0;
        this.fallBack();
      } else {
        this.setState('unavailable');
      }
      return;
    }
    this.attempt += 1;
    this.scheduleBackoff();
  }

  /** The thread socket was just closed for a while: open the connection socket instead, or rest. */
  private fallBack(): void {
    this.setState('off');
    this.reconcile();
  }

  /** A pull-only window for one socket kind; when it ends, reconcile (the thread socket takes over again). */
  private disable(kind: SocketKind, ms: number): void {
    this.disabledUntil[kind] = this.now() + ms;
    this.clearDisable(kind);
    this.disableTimers[kind] = unrefTimer(setTimeout(() => {
      this.disableTimers[kind] = null;
      this.disabledUntil[kind] = 0;
      this.unexplained[kind] = 0;
      if (this.st === 'unavailable') {
        this.setState('off');
        this.reconcile();
      } else if (kind === 'threads') {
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
    for (const t of this.sweepTimers) clearTimeout(t);
    this.sweepTimers.clear();
  }

  private clearDisable(kind: SocketKind): void {
    const t = this.disableTimers[kind];
    if (t) clearTimeout(t);
    this.disableTimers[kind] = null;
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
