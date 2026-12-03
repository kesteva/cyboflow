/**
 * StoreCore — the write discipline every persistent-agents store module shares.
 *
 * A per-key PQueue({concurrency: 1}) orders writes; each write is ONE synchronous better-sqlite3
 * transaction; events go out on persistentAgentEvents only AFTER the transaction returned (a throwing
 * transaction emits nothing). Credential writes use the CREDENTIALS_QUEUE key, boot/retention sweeps
 * GLOBAL_QUEUE, everything else the agent id. Prepared statements are cached per SQL text.
 *
 * This directory (orchestrator/persistentAgents/store/) is the only place allowed to write the
 * persistent_agent* and vendor_credentials tables (persistentAgentsSoleWriter.test.ts). The row helpers at
 * the bottom run INSIDE a caller's transaction and are shared by several domain modules.
 */
import { randomUUID } from 'node:crypto';
import PQueue from 'p-queue';
import type { DatabaseLike, LoggerLike, PreparedStatement } from '../../types';
import {
  emitPersistentAgentsChanged,
  emitPersistentAgentThreadEvent,
} from '../../persistentAgentsBridge';
import type {
  PersistentAgentsChangedEvent,
  PersistentAgentThreadEvent,
  SwapState,
} from '../../../../../shared/types/persistentAgents';
import { parseRemote, type ConnectionRow, type NewConnectionRow } from '../rows';
import { contentHashOf, cut } from './sanitize';

export const GLOBAL_QUEUE = '__global__';
export const CREDENTIALS_QUEUE = '__credentials__';
/** Every agent-thread write (snapshot, feed, thread sync, history, posts, the delete ledger) runs in this order. */
export const THREADS_QUEUE = '__threads__';
export const MAX_ERROR_CHARS = 500;
export const UNDELIVERABLE_COPY = 'Delivery could not be confirmed';

export type Emit =
  | { t: 'a'; ev: PersistentAgentsChangedEvent }
  | { t: 'thread'; ev: PersistentAgentThreadEvent };

export interface Done<T> { result: T; emits: Emit[] }

export interface StoreCoreOptions {
  now?: () => Date;
  newId?: () => string;
  logger?: LoggerLike;
}

/** An agents-level change event. */
export function a(kind: PersistentAgentsChangedEvent['kind'], agentId: string | null): Emit {
  return { t: 'a', ev: { kind, agentId } };
}

/** A thread event. */
export function th(agentId: string, kind: PersistentAgentThreadEvent['kind'], messageIds: string[]): Emit {
  return { t: 'thread', ev: { agentId, kind, messageIds } };
}

/**
 * An agent-thread event. agentId carries the home agent for a home thread (the renderer is still keyed by
 * agent); a group thread has none, so it carries the thread id there.
 */
export function threadEmit(
  thread: { id: string; home_agent_id: string | null },
  kind: PersistentAgentThreadEvent['kind'],
  messageIds: string[],
): Emit {
  return { t: 'thread', ev: { agentId: thread.home_agent_id ?? thread.id, threadId: thread.id, kind, messageIds } };
}

export class StoreCore {
  readonly now: () => Date;
  readonly newId: () => string;
  readonly logger: LoggerLike | undefined;
  /** Per-key write queues (agent id, GLOBAL_QUEUE, CREDENTIALS_QUEUE). */
  readonly queues = new Map<string, PQueue>();
  private readonly statements = new Map<string, PreparedStatement>();

  constructor(private readonly db: DatabaseLike, opts: StoreCoreOptions = {}) {
    this.now = opts.now ?? (() => new Date());
    this.newId = opts.newId ?? (() => randomUUID());
    this.logger = opts.logger;
  }

  queueFor(key: string): PQueue {
    let q = this.queues.get(key);
    if (!q) {
      q = new PQueue({ concurrency: 1 });
      this.queues.set(key, q);
    }
    return q;
  }

  stmt(sql: string): PreparedStatement {
    let s = this.statements.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.statements.set(sql, s);
    }
    return s;
  }

  iso(): string {
    return this.now().toISOString();
  }

  /** Queue `fn` on `key`; run it as ONE transaction; fire its emits after the commit. */
  write<T>(key: string, fn: () => Done<T>): Promise<T> {
    return this.queueFor(key).add(() => {
      const txn = this.db.transaction(fn);
      const done = (txn as () => Done<T>)();
      for (const e of done.emits) this.fire(e);
      return done.result;
    }) as Promise<T>;
  }

  /**
   * Run `fn` INSIDE the current write's transaction as a savepoint: when it throws, only its own changes are
   * rolled back and the error is rethrown to the caller, which may carry on with the rest of its transaction.
   */
  nested<T>(fn: () => T): T {
    return (this.db.transaction(fn) as () => T)();
  }

  fire(e: Emit): void {
    try {
      if (e.t === 'a') emitPersistentAgentsChanged(e.ev);
      else emitPersistentAgentThreadEvent(e.ev);
    } catch (err) {
      this.logger?.warn('[persistent-agents] change listener threw', { error: err instanceof Error ? err.name : 'unknown' });
    }
  }
}

// ---------------------------------------------------------------------------
// Row helpers (run INSIDE a caller's transaction)
// ---------------------------------------------------------------------------

export function insertConnectionRow(
  core: StoreCore, id: string, agentId: string, conn: NewConnectionRow, now: string,
  opts: { isCurrent: 0 | 1; swapState: SwapState | null; swapFrom: string | null },
): void {
  core.stmt(
    `INSERT INTO persistent_agent_connections
       (id, agent_id, kind, connector_id, connector_version, transport, state, credential_id, capabilities_json,
        is_current, generation, connect_state, swap_state, swap_from_connection_id, swap_started_at,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, 1, 'creating_remote', ?, ?, ?, ?, ?)`,
  ).run(
    id, agentId, conn.kind, conn.connectorId, conn.connectorVersion, conn.transport, conn.credentialId,
    JSON.stringify({ descriptor: conn.descriptor, descriptorVersion: conn.connectorVersion, observed: {} }),
    opts.isCurrent, opts.swapState, opts.swapFrom, opts.swapState ? now : null, now, now,
  );
}

export function insertOutboundRow(
  core: StoreCore,
  agentId: string, connectionId: string, m: { kind: 'text' | 'brief'; body: string; links: string[]; isProbe: boolean; author: 'user' | 'local' },
  now: string,
): string {
  const id = core.newId();
  core.stmt(
    `INSERT INTO persistent_agent_messages (id, agent_id, connection_id, direction, author, kind, body, links_json,
       is_probe, send_state, send_attempts, content_hash, created_at, updated_at)
     VALUES (?, ?, ?, 'out', ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?)`,
  ).run(
    id, agentId, connectionId, m.author, m.kind, m.body, JSON.stringify(m.links), m.isProbe ? 1 : 0,
    contentHashOf(m.kind, m.body, m.links), now, now,
  );
  return id;
}

export function mergeRemoteJson(current: string | null, patch: Record<string, unknown> | undefined): string | null {
  if (!patch || Object.keys(patch).length === 0) return current;
  const remote = parseRemote(current);
  for (const [k, v] of Object.entries(patch)) remote[k] = v === undefined ? null : v;
  return JSON.stringify(remote);
}

/**
 * failSwap's writes for a row already known to be in a swap. Runs INSIDE a caller's transaction.
 * Returns true when the CAS matched.
 */
export function failSwapInTxn(core: StoreCore, n: ConnectionRow, reason: string, revokeNew: boolean, now: string): boolean {
  if (n.swap_state === null) return false;
  const r = core.stmt(
    `UPDATE persistent_agent_connections
        SET swap_state = NULL, swap_error = ?, is_current = 0,
            state = CASE WHEN ? = 1 THEN 'revoked' ELSE state END,
            remote_revoke_state = CASE WHEN ? = 1 AND remote_id IS NOT NULL AND remote_revoke_state IS NULL
                                       THEN 'pending' ELSE remote_revoke_state END,
            remote_revoke_next_at = CASE WHEN ? = 1 AND remote_id IS NOT NULL AND remote_revoke_state IS NULL
                                         THEN ? ELSE remote_revoke_next_at END,
            updated_at = ?
      WHERE id = ? AND swap_state = ?`,
  ).run(cut(reason, MAX_ERROR_CHARS), revokeNew ? 1 : 0, revokeNew ? 1 : 0, revokeNew ? 1 : 0, now, now, n.id, n.swap_state);
  if (r.changes !== 1) return false;
  core.stmt(
    `UPDATE persistent_agent_messages
        SET send_state = 'failed', last_error = 'Switch cancelled', next_attempt_at = NULL, updated_at = ?
      WHERE connection_id = ? AND direction = 'out' AND is_probe = 1 AND send_state = 'queued'`,
  ).run(now, n.id);
  return true;
}
