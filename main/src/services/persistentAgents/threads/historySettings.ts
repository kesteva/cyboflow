/**
 * HistorySettings — the account's history option (Settings → Integrations): the switch, the kept size and quota,
 * and "Delete history in my account".
 *
 * - The view is read from this machine's copy of the account state, which every snapshot and every feed `account`
 *   row keeps current (so a change made on another computer shows here), and which refresh() (GET /state) and the
 *   switch's own answer update at once, but only when the feed did not move while the call was out: a feed apply in
 *   between may hold a newer state (another computer switched the option back, or deleted history) that an older
 *   answer must not overwrite. A state not applied (that, or another epoch than the one held) kicks the feed.
 * - Switching on needs the entitlement and an acknowledgement of the current disclosure
 *   (HISTORY_DISCLOSURE_VERSION; the dialog text lives in the renderer). Switching off sends exactly the switch-off
 *   body, which is admitted without the entitlement and while threads are switched off, and so is GET /state.
 *   Switching never changes a record already written: the relay fixes each record's expiry when it is written.
 * - "Delete history in my account" is a bounded delete: recorded in the delete ledger with a fresh opId, then sent
 *   by the delete runner (admitted without the entitlement), which records the new history generation it was
 *   accepted with and re-sends it with that bound after a server restore. The feed reports completion, and each
 *   thread's summary brings its raised clearedThrough, which removes this machine's copies of what it erased, and
 *   the home thread's pre-cut-over rows stamped with this account (they predate every record). Threads, members,
 *   pending posts and unassigned pre-cut-over rows stay.
 */
import { randomUUID } from 'node:crypto';
import type { LoggerLike } from '../../../orchestrator/types';
import type { PersistentAgentStore } from '../../../orchestrator/persistentAgents/persistentAgentStore';
import { toDeleteLedgerState, type ThreadsIdentity } from '../../../orchestrator/persistentAgents/rows';
import { deleteLedgerReason } from '../../../orchestrator/persistentAgents/views';
import {
  HISTORY_DISCLOSURE_VERSION,
  type AgentThreadsHistoryView,
  type DeleteLedgerState,
  type SetHistoryInput,
} from '../../../../../shared/types/persistentAgents';
import { HISTORY_OPTIONS, type PutSettingsRequest, type ThreadsAccountState } from '../../../../../shared/types/relayProtocol';
import { InvalidAgentInputError } from '../errors';
import { ConnectorError } from '../connectorErrors';
import { isThreadsTransportError, type ThreadsCallOptions, type ThreadsTransport } from '../threadsContract';
import type { ThreadDeletes } from './threadDeletes';
import { THREAD_ACTION_ATTEMPTS } from './threadManagement';
import { THREADS_ACTION_COPY, threadsActionError } from './threadsErrors';
import { pinnedTo, storeIdentity, threadsWorkGate } from './threadsWork';

const [HISTORY_OFF, HISTORY_ON] = HISTORY_OPTIONS;

export type HistorySettingsStore = Pick<
  PersistentAgentStore,
  'getThreadsFeedState' | 'applyThreadsAccountState' | 'recordThreadDeleteIssued' | 'listThreadDeleteLedgerRows'
>;

export interface HistorySettingsDeps {
  store: HistorySettingsStore;
  transport: ThreadsTransport;
  deletes: Pick<ThreadDeletes, 'runNow'>;
  isRunning(): boolean;
  isThreadsKilled(): boolean;
  logger: LoggerLike;
  /** The feed's cue to read now (a state from a newer epoch, a delete issued). */
  onChanged?: () => void;
  /** Test seam. */
  newClientOpId?: (prefix: string) => string;
}

/** The view before this machine knows the account's state. */
export const UNKNOWN_HISTORY_VIEW: AgentThreadsHistoryView = {
  known: false, enabled: false, keptBytes: 0, quotaBytes: 0, historyFull: false, storeFull: false, historyGeneration: null,
  deletePending: false, deleteReason: null, deleteRefused: false, disclosureVersion: HISTORY_DISCLOSURE_VERSION,
};

export class HistorySettings {
  constructor(private readonly deps: HistorySettingsDeps) {}

  private opId(prefix: string): string {
    return this.deps.newClientOpId?.(prefix) ?? `${prefix}:${randomUUID()}`;
  }

  private pin(lifecycle: boolean): { identity: ThreadsIdentity; call: ThreadsCallOptions } {
    const gate = threadsWorkGate(this.deps.transport, {
      started: true, running: this.deps.isRunning(), killed: this.deps.isThreadsKilled(), lifecycle,
    });
    if (!gate.ok) {
      throw new ConnectorError(gate.reason === 'signed_out' ? 'paused' : 'retryable', THREADS_ACTION_COPY.signedOut, { code: gate.reason });
    }
    return { identity: storeIdentity(gate.identity), call: pinnedTo(gate.identity) };
  }

  /** The history option of `identity` as this machine holds it (null = signed out: unknown). */
  view(identity: ThreadsIdentity | null): AgentThreadsHistoryView {
    if (identity === null) return { ...UNKNOWN_HISTORY_VIEW };
    const fs = this.deps.store.getThreadsFeedState(identity);
    const deletes = this.deps.store.listThreadDeleteLedgerRows(identity).filter((r) => r.kind === 'delete_history');
    const states = deletes.map((r) => toDeleteLedgerState(r.state));
    const deletePending = states.some((s) => s === 'unsent' || s === 'pending');
    // Why the newest unfinished one has not finished yet (its last try failed), if it says.
    const unfinished = deletes.filter((r) => { const s = toDeleteLedgerState(r.state); return s === 'unsent' || s === 'pending'; });
    const deleteReason = unfinished.length > 0 ? deleteLedgerReason(unfinished[unfinished.length - 1]) : null;
    // The newest one decides: a refused delete followed by one that went through is not shown as refused.
    const deleteRefused = states.length > 0 && states[states.length - 1] === 'refused';
    if (!fs || fs.history === null || fs.history_generation === null) {
      return { ...UNKNOWN_HISTORY_VIEW, deletePending, deleteReason, deleteRefused };
    }
    return {
      known: true,
      enabled: fs.history === HISTORY_ON,
      keptBytes: fs.kept_bytes ?? 0,
      quotaBytes: fs.quota_bytes ?? 0,
      historyFull: fs.history_full === 1,
      storeFull: fs.store_full === 1,
      historyGeneration: fs.history_generation,
      deletePending,
      deleteReason,
      deleteRefused,
      disclosureVersion: HISTORY_DISCLOSURE_VERSION,
    };
  }

  /** The signed-in account's view (unknown when signed out). */
  current(): AgentThreadsHistoryView {
    const id = this.deps.transport.identity();
    return this.view(id === null ? null : storeIdentity(id));
  }

  /** GET /state now (admitted without the entitlement); returns the view after it. */
  async refresh(): Promise<AgentThreadsHistoryView> {
    const { identity, call } = this.pin(true);
    const sentAt = this.feedCursor(identity);
    const state = await this.retrying(() => this.deps.transport.getState(call));
    await this.apply(identity, state, sentAt);
    return this.view(identity);
  }

  /** Switch the history option. On needs the current disclosure acknowledged; off is always admitted. */
  async setEnabled(input: SetHistoryInput): Promise<AgentThreadsHistoryView> {
    if (input.enabled && input.acknowledgedDisclosureVersion !== HISTORY_DISCLOSURE_VERSION) {
      throw new InvalidAgentInputError('Confirm what keeping history means first.');
    }
    const { identity, call } = this.pin(!input.enabled);
    // Exactly { clientOpId, history: 'off' } for the switch-off: any other field would need the entitlement.
    const body: PutSettingsRequest = { clientOpId: this.opId('hist'), history: input.enabled ? HISTORY_ON : HISTORY_OFF };
    const sentAt = this.feedCursor(identity);
    const state = await this.retrying(() => this.deps.transport.putSettings(body, call));
    await this.apply(identity, state, sentAt);
    return this.view(identity);
  }

  /**
   * "Delete history in my account": recorded in the delete ledger, then sent (see the module comment). The state
   * is `refused` when cyboflow cloud refused it: nothing was deleted.
   */
  async deleteHistory(): Promise<{ opId: string; state: DeleteLedgerState }> {
    const { identity } = this.pin(true);
    const opId = this.opId('hdel');
    await this.deps.store.recordThreadDeleteIssued(identity, { opId, kind: 'delete_history', threadId: null });
    await this.deps.deletes.runNow();
    this.deps.onChanged?.();
    const row = this.deps.store.listThreadDeleteLedgerRows(identity).find((r) => r.op_id === opId);
    return { opId, state: toDeleteLedgerState(row?.state ?? 'unsent') };
  }

  /** The feed cursor held now: an answer is applied only if no feed apply moved it while the call was out. */
  private feedCursor(identity: ThreadsIdentity): { cursor: string | null } {
    return { cursor: this.deps.store.getThreadsFeedState(identity)?.cursor ?? null };
  }

  private async apply(identity: ThreadsIdentity, state: ThreadsAccountState, sentAt: { cursor: string | null }): Promise<void> {
    const applied = await this.deps.store.applyThreadsAccountState(identity, state, sentAt);
    // Not applied: the feed moved while the call was out (it may hold a newer state than this answer), another
    // epoch than the one held (a restore the feed has not taken in yet), or no snapshot yet. The feed reads now.
    if (!applied) this.deps.onChanged?.();
  }

  /** One call, sent again on a lost answer or a brief outage; other failures map to the error the router shows. */
  private async retrying<T>(send: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await send();
      } catch (err) {
        if (isThreadsTransportError(err) && err.retryable && err.kind !== 'rate_limited' && attempt < THREAD_ACTION_ATTEMPTS) continue;
        throw threadsActionError(err);
      }
    }
  }
}
