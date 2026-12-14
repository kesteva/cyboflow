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
} from '../../../../../shared/types/persistentAgents';
import { parseRemote, type NewConnectionRow } from '../rows';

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
  core: StoreCore, id: string, agentId: string, conn: NewConnectionRow, now: string, opts: { isCurrent: 0 | 1 },
): void {
  core.stmt(
    `INSERT INTO persistent_agent_connections
       (id, agent_id, kind, connector_id, connector_version, transport, state, credential_id, capabilities_json,
        is_current, generation, connect_state, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, 1, 'creating_remote', ?, ?)`,
  ).run(
    id, agentId, conn.kind, conn.connectorId, conn.connectorVersion, conn.transport, conn.credentialId,
    JSON.stringify({ descriptor: conn.descriptor, descriptorVersion: conn.connectorVersion, observed: {} }),
    opts.isCurrent, now, now,
  );
}

export function mergeRemoteJson(current: string | null, patch: Record<string, unknown> | undefined): string | null {
  if (!patch || Object.keys(patch).length === 0) return current;
  const remote = parseRemote(current);
  for (const [k, v] of Object.entries(patch)) remote[k] = v === undefined ? null : v;
  return JSON.stringify(remote);
}
