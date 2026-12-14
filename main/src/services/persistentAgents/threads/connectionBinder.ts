/**
 * ConnectionBinder — the per-connection cut-over to agent threads, from this machine's side.
 *
 * For every agent of the signed-in account that the directory knows and whose current connection is live and not
 * bound yet, whichever computer created it (a connect whose bind did not finish, on this computer or another):
 *  1. Every ambiguous pre-thread send of the agent (one whose outcome was unknown when the build switched to
 *     threads) is settled first. One older than the mailbox's 7-day retention is shown failed with Resend without
 *     asking the relay (the reconcile re-posts what it checks, which past the dedupe window could deliver twice).
 *     A younger one goes through the existing protocol-1 reconcile on the connection that carried it: found on
 *     the mailbox → awaiting import (the bind imports it and the import matches the row); still unknown (or its
 *     connection cannot be asked) → re-posted under its old id. A reconcile that fails transiently leaves the
 *     agent for the next run, so a send is never re-posted while it could still be found.
 *  2. Then POST /agents/:id/bind, named by a clientOpId derived from the agent and the connection (a repeat after
 *     a lost answer resumes the same bind). 'done' records the connection bound, 'running' importing (the feed
 *     reports bound later). A generation conflict takes the reported generation and tries once more.
 *
 * A 426 connection_bound from the reconcile means the connection was bound elsewhere: it is recorded importing,
 * its unknown sends are settled as unresolved, and the bind call (which resumes or answers 'done') still runs.
 *
 * Runs at start, on sign-in, and after each applied feed run (an agent that came in unbound, threads enabled);
 * one run at a time, a call during a run causes one more run. A failing agent backs off (threadsBackoffMs) so the
 * feed's cadence does not turn into a request loop. Every call is pinned to the identity the run started under.
 */
import type { LoggerLike } from '../../../orchestrator/types';
import { LIVE_RETENTION_MS } from '../../../../../shared/types/relayProtocol';
import type { BindCandidate, PersistentAgentStore } from '../../../orchestrator/persistentAgents/persistentAgentStore';
import { parseLinks, type ThreadMessageRow } from '../../../orchestrator/persistentAgents/rows';
import type { ReconcileItem, ReconcileResult } from '../connectorContract';
import { ConnectorError } from '../connectorErrors';
import { isConnectionBound } from '../legacyInboundMirror';
import {
  THREADS_ERROR_CODES as CODE,
  THREADS_IDENTITY_CHANGED_CODE,
  isThreadsTransportError,
  type ThreadsTransport,
  type ThreadsTransportIdentity,
} from '../threadsContract';
import {
  errorName,
  pinnedTo,
  stillSignedInAs,
  storeIdentity,
  threadsBackoffMs,
  threadsWorkGate,
  type ThreadsWorkPauseReason,
} from './threadsWork';

export type ConnectionBinderStore = Pick<
  PersistentAgentStore,
  | 'listBindCandidates' | 'listLegacyAmbiguous' | 'settleLegacyAmbiguous' | 'recordConnectionBindState'
  | 'recordAgentGeneration' | 'getConnectionRow'
>;

/**
 * The protocol-1 reconcile of a connection (ConnectionService / the connector's reconcile): resolves with one
 * result per item, or rejects (a ConnectorError: 426 connection_bound, retryable, paused, …). Null when the
 * connection cannot be asked at all (no connector, revoked, not this machine's).
 */
export type LegacyReconcile = (connectionId: string, items: ReconcileItem[]) => Promise<ReconcileResult[]> | null;

export interface ConnectionBinderDeps {
  store: ConnectionBinderStore;
  transport: ThreadsTransport;
  reconcile: LegacyReconcile;
  isRunning(): boolean;
  isThreadsKilled(): boolean;
  now(): Date;
  logger: LoggerLike;
  captureSeamError: (seam: string, err: unknown, tags?: Record<string, string>) => void;
  /** A connection's bind was accepted (done or running): the feed and the post outbox's cue. */
  onBound?: (agentId: string) => void;
}

export type BindRunResult =
  | { outcome: 'done'; bound: string[]; importing: string[]; waiting: string[] }
  | { outcome: 'paused'; reason: ThreadsWorkPauseReason };

/** The clientOpId of an agent's bind over one connection (stable, so a repeat resumes the same bind). */
export function bindOpId(agentId: string, relayConnectionId: string): string {
  return `bind:${agentId}:${relayConnectionId}`.slice(0, 128);
}

type BindOne = 'bound' | 'importing' | 'waiting' | { stop: ThreadsWorkPauseReason };

export class ConnectionBinder {
  private running: Promise<BindRunResult> | null = null;
  private rerun = false;
  /** Agent id → when it may be tried again after a failure, and how many failures in a row. */
  private readonly backoff = new Map<string, { at: number; failures: number }>();

  constructor(private readonly deps: ConnectionBinderDeps) {}

  /** Bind every connection of the signed-in account that is not bound yet. */
  run(): Promise<BindRunResult> {
    if (this.running) {
      this.rerun = true;
      return this.running;
    }
    const run = (async (): Promise<BindRunResult> => {
      let result: BindRunResult;
      do {
        this.rerun = false;
        result = await this.runOnce();
      } while (this.rerun && result.outcome === 'done');
      return result;
    })().finally(() => {
      this.running = null;
    });
    this.running = run;
    return run;
  }

  private async runOnce(): Promise<BindRunResult> {
    const gate = threadsWorkGate(this.deps.transport, {
      started: true, running: this.deps.isRunning(), killed: this.deps.isThreadsKilled(),
    });
    if (!gate.ok) return { outcome: 'paused', reason: gate.reason };
    const identity = gate.identity;
    const out = { bound: [] as string[], importing: [] as string[], waiting: [] as string[] };
    const now = this.deps.now().getTime();
    for (const c of this.deps.store.listBindCandidates(storeIdentity(identity))) {
      const b = this.backoff.get(c.agentId);
      if (b && now < b.at) {
        out.waiting.push(c.agentId);
        continue;
      }
      const r = await this.bindOne(identity, c);
      if (typeof r === 'object') return { outcome: 'paused', reason: r.stop };
      if (r === 'waiting') {
        const failures = (b?.failures ?? 0) + 1;
        this.backoff.set(c.agentId, { at: this.deps.now().getTime() + threadsBackoffMs(failures), failures });
        out.waiting.push(c.agentId);
        continue;
      }
      this.backoff.delete(c.agentId);
      out[r].push(c.agentId);
      try {
        this.deps.onBound?.(c.agentId);
      } catch (err) {
        this.deps.logger.warn('[persistent-agents] bind listener threw', { error: errorName(err) });
      }
    }
    return { outcome: 'done', ...out };
  }

  private async bindOne(identity: ThreadsTransportIdentity, c: BindCandidate): Promise<BindOne> {
    if (!(await this.settleAmbiguous(c))) return 'waiting';
    if (!stillSignedInAs(this.deps.transport, identity)) return { stop: 'identity_changed' };
    let generation = c.generation;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await this.deps.transport.bindAgent(c.agentId, {
          clientOpId: bindOpId(c.agentId, c.relayConnectionId), expectGeneration: generation,
        }, pinnedTo(identity));
        if (!stillSignedInAs(this.deps.transport, identity)) return { stop: 'identity_changed' };
        await this.deps.store.recordAgentGeneration(c.agentId, res.generation);
        const state = res.state === 'done' ? 'bound' : 'importing';
        await this.deps.store.recordConnectionBindState(c.connectionId, state);
        this.deps.logger.info('[persistent-agents] connection bound to agent threads', { agentId: c.agentId, state });
        return state;
      } catch (err) {
        if (!isThreadsTransportError(err)) {
          this.deps.captureSeamError('threads-bind', err, { errorKind: 'unexpected' });
          return 'waiting';
        }
        const conflict = err.detailsOf(CODE.generation_conflict);
        if (conflict && typeof conflict.generation === 'number' && attempt === 0) {
          await this.deps.store.recordAgentGeneration(c.agentId, conflict.generation);
          if (conflict.connectionId !== undefined && conflict.connectionId !== c.relayConnectionId) {
            // The directory moved the agent to another connection: nothing of this machine's to bind.
            return 'waiting';
          }
          generation = conflict.generation;
          continue;
        }
        switch (err.kind) {
          case 'paused':
            return { stop: err.code === THREADS_IDENTITY_CHANGED_CODE ? 'identity_changed' : 'unavailable' };
          case 'threads_disabled':
            return { stop: 'threads_disabled' };
          case 'device_auth':
          case 'not_entitled':
          case 'update_required':
            return { stop: 'unavailable' };
          default:
            if (err.kind !== 'network' && err.kind !== 'unavailable' && err.kind !== 'rate_limited' && err.kind !== 'server_error') {
              this.deps.logger.warn('[persistent-agents] bind refused', { agentId: c.agentId, code: err.code });
            }
            return 'waiting';
        }
      }
    }
    return 'waiting';
  }

  /**
   * Settle the agent's ambiguous pre-thread sends (step 1). Returns false when a reconcile failed transiently:
   * the agent is left for the next run.
   */
  private async settleAmbiguous(c: BindCandidate): Promise<boolean> {
    const rows = this.deps.store.listLegacyAmbiguous(c.agentId);
    if (rows.length === 0) return true;
    const byConnection = new Map<string, ThreadMessageRow[]>();
    const orphans: ThreadMessageRow[] = [];
    const now = this.deps.now().getTime();
    for (const r of rows) {
      // Older than the mailbox's dedupe window: it is shown failed with Resend and the relay is not asked. The
      // protocol-1 reconcile re-posts what it checks, and past that window a re-post could deliver it twice.
      const created = Date.parse(r.created_at);
      if (!Number.isFinite(created) || now - created >= LIVE_RETENTION_MS) {
        orphans.push(r);
        continue;
      }
      const conn = r.legacy_connection_id !== null ? this.deps.store.getConnectionRow(r.legacy_connection_id) : null;
      if (!conn || conn.state === 'revoked' || conn.remote_id === null) orphans.push(r);
      else byConnection.set(conn.id, [...(byConnection.get(conn.id) ?? []), r]);
    }
    for (const [connectionId, group] of byConnection) {
      const items: ReconcileItem[] = group.map((r) => ({
        messageId: r.id, contentHash: '', createdAt: r.created_at, body: r.body, links: parseLinks(r.links_json),
        kind: r.legacy_kind === 'brief' ? 'brief' : 'text',
      }));
      const call = this.deps.reconcile(connectionId, items);
      if (call === null) {
        orphans.push(...group);
        continue;
      }
      let results: ReconcileResult[];
      try {
        results = await call;
      } catch (err) {
        if (isConnectionBound(err)) {
          await this.deps.store.recordConnectionBindState(connectionId, 'importing');
          orphans.push(...group);
          continue;
        }
        const kind = err instanceof ConnectorError ? err.kind : 'unexpected';
        this.deps.logger.info('[persistent-agents] reconcile before the bind will be retried', { agentId: c.agentId, kind });
        return false;
      }
      const found = new Map(results.map((r) => [r.messageId, r]));
      for (const r of group) {
        const res = found.get(r.id);
        if (res && res.outcome === 'found') {
          await this.deps.store.settleLegacyAmbiguous(r.id, { kind: 'found', at: res.receipt.acceptedAt });
        } else {
          await this.deps.store.settleLegacyAmbiguous(r.id, { kind: 'unresolved' });
        }
      }
    }
    for (const r of orphans) await this.deps.store.settleLegacyAmbiguous(r.id, { kind: 'unresolved' });
    return true;
  }
}
