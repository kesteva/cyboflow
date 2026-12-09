/**
 * LegacyInboundMirror — the read-only protocol-1 pull of every connection that is not bound to agent threads yet
 * It reads each such connection's relay mailbox and mirrors what it returns into the agent's home
 * thread as pre-cut-over rows keyed by envelope id (store.applyLegacyPull), so the user still sees replies; it
 * NEVER acknowledges, so nothing is destroyed: the bind's import is the only step that removes protocol-1
 * inbound, and the import is matched to the rows mirrored here. The user's posts to such an agent stay pending
 * meanwhile (the post outbox holds them until the connection is bound).
 *
 * A 426 connection_bound answer means the connection was bound (by this or another computer): it is recorded as
 * importing, it leaves the targets, and onBound() asks for the bind to be run or resumed (the feed then brings
 * the imported records). It is never treated as "update required".
 *
 * Scheduling as before the cut-over: one unref'd 1 s tick; active connections (a fresh pairing, a repair, a
 * pending connection less than 30 min old, remote 'working') every 5 s, idle ones backing off 60 → 300 s;
 * kick() reads now; at most 4 reads in flight. drainNow() reads what a connection still holds before its remote
 * revoke (bounded, read-only). Never reads the database while not running; stop() is synchronous.
 */
import type { LoggerLike } from '../../orchestrator/types';
import type { PersistentAgentStore } from '../../orchestrator/persistentAgents/persistentAgentStore';
import {
  persistentAgentEvents,
  PERSISTENT_AGENTS_CHANNEL,
} from '../../orchestrator/persistentAgentsBridge';
import { parseRemoteStatus, toConnectionState, type PumpTargetRow } from '../../orchestrator/persistentAgents/rows';
import { isConnectorCallable, type ConnectionState, type RemoteStatus } from '../../../../shared/types/persistentAgents';
import type { ConnectionHandle, InboundBatch } from './connectorContract';
import { ConnectorError, asConnectorError } from './connectorErrors';
import type { AgentConnector } from './connectorContract';
import type { ConnectorRegistry } from './connectorRegistry';
import { THREADS_ERROR_CODES } from './threadsContract';
import { budgetKeyFor, type TokenBuckets } from './tokenBucket';

export const MIRROR_TICK_MS = 1_000;
export const MIRROR_ACTIVE_POLL_MS = 5_000;
export const MIRROR_IDLE_POLL_MIN_MS = 60_000;
export const MIRROR_IDLE_POLL_MAX_MS = 300_000;
export const MIRROR_PENDING_ACTIVE_WINDOW_MS = 30 * 60_000;
export const MIRROR_TARGET_REFRESH_MS = 30_000;
export const MIRROR_MAX_CONCURRENT = 4;
export const MIRROR_PULL_TIMEOUT_MS = 30_000;
export const MIRROR_DEFAULT_RATE_LIMIT_MS = 60_000;

export type LegacyMirrorStore = Pick<
  PersistentAgentStore,
  'listLegacyPullTargets' | 'applyLegacyPull' | 'recordConnectionBindState' | 'setConnectionState'
>;

export interface LegacyMirrorConnections {
  onConnectionVerified(connectionId: string): void;
  onAuthFailure(connectionId: string, err: ConnectorError): Promise<void>;
  onConnectionGone(connectionId: string, err: ConnectorError): Promise<void>;
}

export interface LegacyInboundMirrorDeps {
  store: LegacyMirrorStore;
  registry: ConnectorRegistry;
  buildHandle(connectionId: string): ConnectionHandle | null;
  budget: TokenBuckets;
  connections: LegacyMirrorConnections;
  /** The connection answered 426 connection_bound: its bind began (here or on another computer). */
  onBound?: (connectionId: string) => void;
  /**
   * A read stored the vendor's pairing for the first time (the read's remote patch carries the pairing
   * confirmation or the paired client): the caller may send the verification probe now.
   */
  onPairingConfirmed?: (connectionId: string) => void;
  isRunning(): boolean;
  now: () => Date;
  setInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (t: ReturnType<typeof setInterval>) => void;
  logger: LoggerLike;
  captureSeamError: (seam: string, err: unknown, tags?: Record<string, string>) => void;
}

interface Entry {
  connectionId: string;
  connectorId: string;
  state: ConnectionState;
  createdAtMs: number;
  remoteStatus: RemoteStatus | null;
  nextDueAt: number;
  idleIntervalMs: number;
  inFlight: Promise<void> | null;
  rerun: boolean;
  rateLimitedUntilMs: number;
  activeUntilMs: number;
}

const NEVER_ABORTS = new AbortController().signal;

function parseMs(iso: string | null): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

/**
 * True when a stored read first recorded the vendor's pairing: the connector puts the pairing confirmation
 * (pairCalledAt) or a newly paired client (pairedClient) in the remote patch only when it was not known yet.
 */
function carriesPairing(batch: InboundBatch): boolean {
  const p = batch.remotePatch;
  if (!p) return false;
  return (typeof p.pairCalledAt === 'string' && p.pairCalledAt !== '') || (p.pairedClient !== undefined && p.pairedClient !== null);
}

/** True when a connector error is the relay's 426 connection_bound. */
export function isConnectionBound(err: unknown): boolean {
  return err instanceof ConnectorError && err.code === THREADS_ERROR_CODES.connection_bound;
}

export class LegacyInboundMirror {
  private started = false;
  private interval: ReturnType<typeof setInterval> | null = null;
  private entries = new Map<string, Entry>();
  private dirty = true;
  private lastRefresh = 0;
  private readonly pendingActive = new Map<string, number>();
  private readonly draining = new Map<string, Promise<void>>();
  private unsubscribe: (() => void) | null = null;
  private gen = 0;

  constructor(private readonly deps: LegacyInboundMirrorDeps) {}

  private nowMs(): number {
    return this.deps.now().getTime();
  }

  /** Idempotent. Arms one unref'd tick. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.gen += 1;
    const onChange = (): void => { this.dirty = true; };
    persistentAgentEvents.on(PERSISTENT_AGENTS_CHANNEL, onChange);
    this.unsubscribe = () => persistentAgentEvents.off(PERSISTENT_AGENTS_CHANNEL, onChange);
    const t = this.deps.setInterval(() => this.tick(), MIRROR_TICK_MS);
    (t as { unref?: () => void }).unref?.();
    this.interval = t;
  }

  /** Sync, idempotent. Reads in flight finish but are not awaited. */
  stop(): void {
    this.gen += 1;
    this.started = false;
    if (this.interval !== null) {
      this.deps.clearInterval(this.interval);
      this.interval = null;
    }
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.entries = new Map();
    this.dirty = true;
  }

  /** Read this connection now (coalesces with a read in flight). */
  kick(connectionId: string): void {
    if (!this.started || !this.deps.isRunning()) return;
    let e = this.entries.get(connectionId);
    if (!e) {
      this.refreshTargets();
      e = this.entries.get(connectionId);
      if (!e) return;
    }
    if (e.inFlight) {
      e.rerun = true;
      return;
    }
    e.nextDueAt = this.nowMs();
    if (!this.draining.has(connectionId)) queueMicrotask(() => this.runDue());
  }

  kickAll(): void {
    if (!this.started || !this.deps.isRunning()) return;
    if (this.dirty) this.refreshTargets();
    for (const e of [...this.entries.values()]) this.kick(e.connectionId);
  }

  /** A fresh pairing or a repair: read this connection actively for a while. */
  noteActive(connectionId: string): void {
    const now = this.nowMs();
    const until = now + MIRROR_PENDING_ACTIVE_WINDOW_MS;
    this.pendingActive.set(connectionId, until);
    const e = this.entries.get(connectionId);
    if (e) {
      e.activeUntilMs = Math.max(e.activeUntilMs, until);
      if (!e.inFlight && e.nextDueAt > now + MIRROR_ACTIVE_POLL_MS) e.nextDueAt = now + MIRROR_ACTIVE_POLL_MS;
    } else {
      this.dirty = true;
    }
  }

  /**
   * Read what a connection still holds before its remote revoke (never throws, never acknowledges): waits for a
   * read in flight, then reads pages while the relay reports more, up to maxPages.
   */
  async drainNow(connectionId: string, opts: { maxPages?: number; signal?: AbortSignal } = {}): Promise<{ pages: number; complete: boolean }> {
    const maxPages = opts.maxPages ?? 50;
    for (;;) {
      const other = this.draining.get(connectionId) ?? this.entries.get(connectionId)?.inFlight ?? null;
      if (!other) break;
      await other.catch(() => undefined);
    }
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    this.draining.set(connectionId, hold);
    let pages = 0;
    let complete = false;
    try {
      for (;;) {
        if (opts.signal?.aborted) break;
        const h = this.deps.buildHandle(connectionId);
        if (!h) break;
        const connector = this.deps.registry.get(h.connectorId);
        if (!connector || !isConnectorCallable(connector.availability(h))) break;
        const key = budgetKeyFor(this.deps.budget, connector, h);
        if (!(await this.deps.budget.take(key, 5_000))) break;
        const signal = AbortSignal.any([AbortSignal.timeout(MIRROR_PULL_TIMEOUT_MS), opts.signal ?? NEVER_ABORTS]);
        const batch = await connector.pull(h, h.inboundCursor, { signal });
        const res = await this.deps.store.applyLegacyPull(connectionId, batch, { expectedRelayEpoch: h.relayEpoch });
        pages += 1;
        if (res.becameVerified) this.verified(connectionId);
        if (!res.fenced && carriesPairing(batch)) this.pairingConfirmed(connectionId);
        if (!res.fenced && !batch.hasMore) {
          complete = true;
          break;
        }
        if (pages >= maxPages) break;
      }
    } catch (err) {
      if (isConnectionBound(err)) await this.bound(connectionId);
      else {
        this.deps.logger.warn('[persistent-agents] drain before revoke stopped', {
          connectionId, error: err instanceof ConnectorError ? err.kind : 'unexpected',
        });
      }
    } finally {
      this.draining.delete(connectionId);
      release();
    }
    return { pages, complete };
  }

  /** Test seam. */
  _entries(): ReadonlyMap<string, Entry> {
    return this.entries;
  }

  // -------------------------------------------------------------------------

  private verified(connectionId: string): void {
    try {
      this.deps.connections.onConnectionVerified(connectionId);
    } catch (err) {
      this.deps.captureSeamError('connector-inbound', err, { errorKind: 'verified_listener' });
    }
  }

  private pairingConfirmed(connectionId: string): void {
    try {
      this.deps.onPairingConfirmed?.(connectionId);
    } catch (err) {
      this.deps.captureSeamError('connector-inbound', err, { errorKind: 'pairing_listener' });
    }
  }

  private async bound(connectionId: string): Promise<void> {
    this.deps.logger.info('[persistent-agents] connection bound to agent threads; its mailbox is no longer read', { connectionId });
    await this.deps.store.recordConnectionBindState(connectionId, 'importing').catch(() => false);
    this.entries.delete(connectionId);
    this.dirty = true;
    try {
      this.deps.onBound?.(connectionId);
    } catch (err) {
      this.deps.captureSeamError('connector-inbound', err, { errorKind: 'bound_listener' });
    }
  }

  private tick(): void {
    if (!this.started || !this.deps.isRunning()) return;
    if (this.dirty || this.nowMs() - this.lastRefresh >= MIRROR_TARGET_REFRESH_MS) this.refreshTargets();
    this.runDue();
  }

  private refreshTargets(): void {
    const now = this.nowMs();
    this.dirty = false;
    this.lastRefresh = now;
    let rows: PumpTargetRow[];
    try {
      rows = this.deps.store.listLegacyPullTargets();
    } catch (err) {
      this.deps.logger.warn('[persistent-agents] mirror target refresh failed', { error: err instanceof Error ? err.name : 'unknown' });
      return;
    }
    const next = new Map<string, Entry>();
    for (const r of rows) {
      const prev = this.entries.get(r.id);
      const activeUntil = Math.max(prev?.activeUntilMs ?? 0, this.pendingActive.get(r.id) ?? 0);
      this.pendingActive.delete(r.id);
      const rateLimitedUntilMs = Math.max(prev?.rateLimitedUntilMs ?? 0, parseMs(r.rate_limited_until) ?? 0);
      if (prev) {
        prev.state = toConnectionState(r.state);
        prev.remoteStatus = parseRemoteStatus(r.remote_status_json) ?? prev.remoteStatus;
        prev.activeUntilMs = activeUntil;
        prev.rateLimitedUntilMs = rateLimitedUntilMs;
        next.set(r.id, prev);
      } else {
        next.set(r.id, {
          connectionId: r.id, connectorId: r.connector_id, state: toConnectionState(r.state),
          createdAtMs: parseMs(r.created_at) ?? now, remoteStatus: parseRemoteStatus(r.remote_status_json), nextDueAt: now,
          idleIntervalMs: MIRROR_IDLE_POLL_MIN_MS / 2, inFlight: null, rerun: false, rateLimitedUntilMs,
          activeUntilMs: activeUntil,
        });
      }
    }
    this.entries = next;
  }

  private runDue(): void {
    if (!this.started || !this.deps.isRunning()) return;
    const now = this.nowMs();
    let inFlight = 0;
    for (const e of this.entries.values()) if (e.inFlight) inFlight += 1;
    const due = [...this.entries.values()]
      .filter((e) => !e.inFlight && !this.draining.has(e.connectionId) && e.nextDueAt <= now && e.rateLimitedUntilMs <= now)
      .sort((x, y) => x.nextDueAt - y.nextDueAt);
    for (const e of due) {
      if (inFlight >= MIRROR_MAX_CONCURRENT) break;
      const connector = this.deps.registry.get(e.connectorId);
      if (!connector) {
        e.nextDueAt = now + MIRROR_IDLE_POLL_MIN_MS;
        continue;
      }
      const h = this.deps.buildHandle(e.connectionId);
      if (!h) {
        this.dirty = true;
        continue;
      }
      const a = connector.availability(h);
      if (!isConnectorCallable(a)) {
        const t = parseMs(a.retryAt);
        e.nextDueAt = t !== null ? Math.max(now + 1_000, t) : now + MIRROR_IDLE_POLL_MIN_MS;
        continue;
      }
      const key = budgetKeyFor(this.deps.budget, connector, h);
      if (!this.deps.budget.tryTake(key)) {
        e.nextDueAt = this.deps.budget.nextAvailableAt(key);
        continue;
      }
      inFlight += 1;
      e.inFlight = this.readOnce(e, connector, h, this.gen);
    }
  }

  private isActive(e: Entry, batch: InboundBatch | null, now: number): boolean {
    if ((batch?.remoteStatus ?? e.remoteStatus) === 'working') return true;
    if (e.state === 'pending' && e.createdAtMs >= now - MIRROR_PENDING_ACTIVE_WINDOW_MS) return true;
    return now < e.activeUntilMs;
  }

  private async readOnce(e: Entry, connector: AgentConnector, h: ConnectionHandle, gen: number): Promise<void> {
    const id = e.connectionId;
    try {
      let batch: InboundBatch;
      try {
        batch = await connector.pull(h, h.inboundCursor, { signal: AbortSignal.timeout(MIRROR_PULL_TIMEOUT_MS) });
      } catch (err) {
        await this.onReadError(e, connector, h, err);
        return;
      }
      if (gen !== this.gen) return;
      let res: Awaited<ReturnType<LegacyMirrorStore['applyLegacyPull']>>;
      try {
        res = await this.deps.store.applyLegacyPull(id, batch, { expectedRelayEpoch: h.relayEpoch });
      } catch (err) {
        this.deps.captureSeamError('connector-inbound', err, {
          connectorId: h.connectorId, connectorVersion: String(h.connectorVersion), errorKind: 'apply',
        });
        e.nextDueAt = this.nowMs() + MIRROR_IDLE_POLL_MIN_MS;
        return;
      }
      if (res.fenced) {
        e.nextDueAt = this.nowMs();
        return;
      }
      if (res.becameVerified) this.verified(id);
      if (carriesPairing(batch)) this.pairingConfirmed(id);
      if (batch.remoteStatus) e.remoteStatus = batch.remoteStatus;
      const now = this.nowMs();
      e.rateLimitedUntilMs = 0;
      if (batch.hasMore) {
        // Read the next page right after this one settles.
        e.nextDueAt = now;
        queueMicrotask(() => this.runDue());
        return;
      }
      const hadContent = batch.messages.length > 0 || batch.receipts.length > 0;
      e.idleIntervalMs = hadContent ? MIRROR_IDLE_POLL_MIN_MS : Math.min(e.idleIntervalMs * 2, MIRROR_IDLE_POLL_MAX_MS);
      e.nextDueAt = now + (this.isActive(e, batch, now) ? MIRROR_ACTIVE_POLL_MS : e.idleIntervalMs);
    } finally {
      e.inFlight = null;
      if (e.rerun) {
        e.rerun = false;
        e.nextDueAt = this.nowMs();
        queueMicrotask(() => this.runDue());
      }
    }
  }

  private async onReadError(e: Entry, connector: AgentConnector, h: ConnectionHandle, err: unknown): Promise<void> {
    const now = this.nowMs();
    if (isConnectionBound(err)) {
      await this.bound(e.connectionId);
      return;
    }
    const ce = asConnectorError(err);
    const tags = { connectorId: h.connectorId, connectorVersion: String(h.connectorVersion), errorKind: ce.kind };
    if (!(err instanceof ConnectorError)) {
      this.deps.captureSeamError('connector-inbound', err, tags);
      e.nextDueAt = now + MIRROR_IDLE_POLL_MAX_MS;
      return;
    }
    switch (ce.kind) {
      case 'auth':
        e.nextDueAt = now + MIRROR_IDLE_POLL_MIN_MS;
        await this.deps.connections.onAuthFailure(e.connectionId, ce).catch(() => undefined);
        return;
      case 'rate_limited':
        e.rateLimitedUntilMs = now + (ce.retryAfterMs ?? MIRROR_DEFAULT_RATE_LIMIT_MS);
        e.nextDueAt = e.rateLimitedUntilMs;
        await this.deps.store
          .setConnectionState(e.connectionId, { rateLimitedUntil: new Date(e.rateLimitedUntilMs).toISOString() })
          .catch(() => undefined);
        return;
      case 'retryable':
      case 'conflict':
        e.nextDueAt = now + Math.min(e.idleIntervalMs * 2, MIRROR_IDLE_POLL_MAX_MS);
        return;
      case 'not_found':
      case 'revoked':
        e.nextDueAt = now + MIRROR_IDLE_POLL_MAX_MS;
        this.dirty = true;
        await this.deps.connections.onConnectionGone(e.connectionId, ce).catch(() => undefined);
        return;
      case 'paused': {
        const t = parseMs(connector.availability(h).retryAt);
        e.nextDueAt = t !== null ? Math.max(now + 1_000, t) : now + MIRROR_IDLE_POLL_MIN_MS;
        return;
      }
      case 'device_auth':
      case 'not_entitled':
      case 'upgrade_required':
        e.nextDueAt = now + MIRROR_IDLE_POLL_MIN_MS;
        return;
      case 'invalid':
      case 'permanent':
        this.deps.captureSeamError('connector-inbound', ce, tags);
        e.nextDueAt = now + MIRROR_IDLE_POLL_MAX_MS;
        return;
    }
  }
}
