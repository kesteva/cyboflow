/**
 * ThreadDeletes — sends the deletes in this machine's delete ledger: every clear of a home thread, delete of a
 * thread and delete of the account's history the user issued here (store/deleteLedgerWrites.ts).
 *
 * A ledger row is sent when:
 * - it was never accepted (`send`): the first send, or a retry after a failure, with the opId alone; the relay
 *   fixes the bound when it first accepts the opId and answers a repeat with that same bound;
 * - it was accepted under an older account epoch than the one this machine holds now (`replay`): a server restore
 *   happened since, and the restored account may have lost it. It is re-sent once with the ORIGINAL bound, so it
 *   can never erase anything written after it was first accepted. Nothing else is re-sent or re-uploaded;
 * - it is still running on the relay and nothing was heard of it for DELETE_RECHECK_MS (`recheck`): a repeat
 *   answers its current state (the feed may have pruned the row that said it finished).
 * Each answer records the bound (the first sticks), the state, and the epoch the request was sent under. A delete
 * whose target is already gone on the relay is settled done. One the relay refuses as malformed is settled
 * `refused`, never done (nothing was deleted, and the UI says so; it is not re-sent on its own, the user issues it
 * again). Other failures are kept with their reason and retried with backoff.
 *
 * Deletes are admitted without the entitlement and while threads are switched off on the server, so the runner
 * checks the transport's lifecycle availability. Every call is pinned to the identity read when the run started;
 * a run stops when it changes. Rows of another account are never touched (the ledger is per account).
 *
 * Kicked when a delete is issued, after every feed run that applied something (an epoch change included), and
 * by the composition's maintenance tick.
 */
import type { LoggerLike } from '../../../orchestrator/types';
import {
  DELETE_LEDGER_REPLAY_WINDOW_MS,
  deleteReplayRequest,
  ledgerBound,
  type PersistentAgentStore,
} from '../../../orchestrator/persistentAgents/persistentAgentStore';
import { toDeleteLedgerState, type DeleteLedgerRow, type ThreadsIdentity } from '../../../orchestrator/persistentAgents/rows';
import { THREADS_DELETE_KINDS, type ThreadsDeleteAccepted } from '../../../../../shared/types/relayProtocol';
import { isOneOf } from '../../../../../shared/types/persistentAgents';
import {
  THREADS_ERROR_CODES as CODE,
  isThreadsTransportError,
  type ThreadsTransport,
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

/** A delete still running on the relay that nothing was heard of for this long is asked again. */
export const DELETE_RECHECK_MS = 5 * 60_000;
/** Ledger rows one run may send before it yields (the rest go in the next run). */
export const DELETES_MAX_PER_RUN = 20;

/** Fixed reasons a settled or failed ledger row keeps (never a server body). */
export const DELETE_LEDGER_COPY = {
  alreadyGone: 'Already deleted in your account.',
  refused: 'Refused by cyboflow cloud. Nothing was deleted.',
  waiting: 'Waiting to reach cyboflow cloud.',
} as const;

export type DeleteSendReason = 'send' | 'replay' | 'recheck';

/**
 * Why a ledger row is to be sent now (null: not now). `epoch` is the account epoch this machine holds (null
 * before its first snapshot: nothing is replayed then).
 */
export function deleteSendReason(row: DeleteLedgerRow, epoch: number | null, now: Date): DeleteSendReason | null {
  if (!isOneOf(THREADS_DELETE_KINDS, row.kind)) return null;
  const nowMs = now.getTime();
  const updated = Date.parse(row.updated_at);
  // A failed send waits out its backoff (whatever it was for).
  if (row.last_error !== null && row.attempts > 0 && Number.isFinite(updated) && updated + threadsBackoffMs(row.attempts) > nowMs) {
    return null;
  }
  const state = toDeleteLedgerState(row.state);
  // Refused as malformed: it would be refused again. The user issues the delete again (a new opId).
  if (state === 'refused') return null;
  if (state === 'unsent') return 'send';
  if (ledgerBound(row) === null) return null;
  const accepted = row.accepted_at === null ? Number.NaN : Date.parse(row.accepted_at);
  const recent = !Number.isFinite(accepted) || accepted >= nowMs - DELETE_LEDGER_REPLAY_WINDOW_MS;
  if (epoch !== null && (row.sent_epoch === null || row.sent_epoch < epoch) && (state !== 'done' || recent)) return 'replay';
  if (state === 'pending' && Number.isFinite(updated) && updated + DELETE_RECHECK_MS <= nowMs) return 'recheck';
  return null;
}

export type ThreadDeletesStore = Pick<
  PersistentAgentStore,
  | 'getThreadsFeedState' | 'listThreadDeleteLedgerRows' | 'recordThreadDeleteAccepted' | 'recordThreadDeleteFailed'
  | 'recordThreadDeleteMoot' | 'recordThreadDeleteRefused' | 'pruneThreadDeleteLedger'
>;

export interface ThreadDeletesDeps {
  store: ThreadDeletesStore;
  transport: ThreadsTransport;
  isRunning(): boolean;
  isThreadsKilled(): boolean;
  now(): Date;
  logger: LoggerLike;
  captureSeamError: (seam: string, err: unknown, tags?: Record<string, string>) => void;
  /** A delete was accepted (the feed's cue to read soon: it reports the effect and completion). */
  onAccepted?: (accepted: ThreadsDeleteAccepted) => void;
}

export type ThreadDeletesRunResult =
  | { outcome: 'done'; sent: number; replayed: number; failed: number }
  | { outcome: 'paused'; reason: ThreadsWorkPauseReason; sent: number; replayed: number; failed: number };

class Dropped extends Error {
  constructor(readonly reason: ThreadsWorkPauseReason) {
    super('delete runner result dropped');
  }
}

export class ThreadDeletes {
  private started = false;
  private gen = 0;
  private inFlight: Promise<ThreadDeletesRunResult> | null = null;
  private rerun = false;

  constructor(private readonly deps: ThreadDeletesDeps) {}

  /** Idempotent. The runner has no timer of its own: it is kicked. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.gen += 1;
  }

  /** Sync, idempotent: a run in flight records nothing more. */
  stop(): void {
    this.started = false;
    this.gen += 1;
    this.inFlight = null;
    this.rerun = false;
  }

  kick(): void {
    void this.runNow();
  }

  /** Run now; coalesces with a run in flight (exactly one rerun). */
  runNow(): Promise<ThreadDeletesRunResult> {
    if (!this.started) return Promise.resolve({ outcome: 'paused', reason: 'stopped', sent: 0, replayed: 0, failed: 0 });
    if (this.inFlight !== null) {
      this.rerun = true;
      return this.inFlight;
    }
    const gen = this.gen;
    const chain = (async (): Promise<ThreadDeletesRunResult> => {
      let result: ThreadDeletesRunResult = { outcome: 'done', sent: 0, replayed: 0, failed: 0 };
      try {
        do {
          this.rerun = false;
          result = await this.runGuarded(gen);
        } while (this.rerun && this.started && gen === this.gen);
      } finally {
        if (gen === this.gen) this.inFlight = null;
      }
      return result;
    })();
    this.inFlight = chain;
    return chain;
  }

  private async runGuarded(gen: number): Promise<ThreadDeletesRunResult> {
    const counts = { sent: 0, replayed: 0, failed: 0 };
    try {
      return await this.runOnce(gen, counts);
    } catch (err) {
      if (err instanceof Dropped) return { outcome: 'paused', reason: err.reason, ...counts };
      this.deps.captureSeamError('threads-delete', err, { errorKind: 'unexpected' });
      return { outcome: 'done', ...counts };
    }
  }

  private async runOnce(gen: number, counts: { sent: number; replayed: number; failed: number }): Promise<ThreadDeletesRunResult> {
    const { transport, store } = this.deps;
    const gate = threadsWorkGate(transport, {
      started: this.started && gen === this.gen, running: this.deps.isRunning(), killed: this.deps.isThreadsKilled(), lifecycle: true,
    });
    if (!gate.ok) return { outcome: 'paused', reason: gate.reason, ...counts };
    const tid = gate.identity;
    const identity = storeIdentity(tid);
    const call = pinnedTo(tid);
    const live = (): void => {
      if (gen !== this.gen || !this.started) throw new Dropped('stopped');
      if (!this.deps.isRunning()) throw new Dropped('not_running');
      if (this.deps.isThreadsKilled()) throw new Dropped('killed');
      if (!stillSignedInAs(transport, tid)) throw new Dropped('identity_changed');
    };

    let handled = 0;
    for (const row of store.listThreadDeleteLedgerRows(identity)) {
      if (handled >= DELETES_MAX_PER_RUN) {
        this.rerun = true;
        break;
      }
      const epoch = store.getThreadsFeedState(identity)?.epoch ?? null;
      const reason = deleteSendReason(row, epoch, this.deps.now());
      if (reason === null || !isOneOf(THREADS_DELETE_KINDS, row.kind)) continue;
      const request = deleteReplayRequest({
        opId: row.op_id, kind: row.kind, threadId: row.thread_id, bound: ledgerBound(row), state: toDeleteLedgerState(row.state),
      });
      if (request === null) continue;
      handled += 1;
      try {
        const accepted = request.kind === 'delete_history'
          ? await transport.deleteHistory(request.query, call)
          : await transport.deleteThread(request.threadId, request.query, call);
        live();
        await store.recordThreadDeleteAccepted(identity, accepted, epoch);
        if (reason === 'replay') counts.replayed += 1;
        else counts.sent += 1;
        try {
          this.deps.onAccepted?.(accepted);
        } catch (err) {
          this.deps.logger.warn('[persistent-agents] delete listener threw', { error: errorName(err) });
        }
      } catch (err) {
        if (err instanceof Dropped) throw err;
        const stop = await this.settleFailure(identity, row, err, epoch, live);
        counts.failed += 1;
        if (stop) break;
      }
    }
    try {
      await store.pruneThreadDeleteLedger(identity, this.deps.now());
    } catch (err) {
      this.deps.logger.warn('[persistent-agents] delete ledger prune failed', { error: errorName(err) });
    }
    return { outcome: 'done', ...counts };
  }

  /** Records a failed send. Returns true when the run should stop (the service or the device needs time). */
  private async settleFailure(
    identity: ThreadsIdentity, row: DeleteLedgerRow, err: unknown, epoch: number | null, live: () => void,
  ): Promise<boolean> {
    const { store } = this.deps;
    if (!isThreadsTransportError(err)) {
      this.deps.captureSeamError('threads-delete', err, { errorKind: 'unexpected' });
      await store.recordThreadDeleteFailed(identity, row.op_id, DELETE_LEDGER_COPY.waiting);
      return true;
    }
    if (err.kind === 'paused') {
      live();
      return true;
    }
    if (err.hasCode(CODE.thread_deleted) || err.hasCode(CODE.account_deleted)
      || (err.hasCode(CODE.thread_not_found) && row.kind !== 'clear_thread')) {
      // The target is gone on the relay: nothing is left for this delete to do.
      await store.recordThreadDeleteMoot(identity, row.op_id, DELETE_LEDGER_COPY.alreadyGone, epoch);
      return false;
    }
    if (err.kind === 'invalid') {
      // Never settled done: a refusal (a bound the relay does not accept included) means nothing was deleted.
      this.deps.logger.warn('[persistent-agents] a delete was refused as malformed', { code: err.code });
      await store.recordThreadDeleteRefused(identity, row.op_id, DELETE_LEDGER_COPY.refused, epoch);
      return false;
    }
    await store.recordThreadDeleteFailed(identity, row.op_id, err.code);
    if (err.kind === 'unexpected') this.deps.captureSeamError('threads-delete', err, { errorKind: err.code });
    // A home thread the relay does not know yet (its agent is not registered) or a conflict on one row: go on with
    // the others. Anything about the service or the device: stop and come back later.
    return !(err.kind === 'conflict' || err.kind === 'not_found');
  }
}
