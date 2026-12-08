/**
 * threadHistoryStore: the account's history option as Settings shows it (the switch, kept size, quota, and
 * "Delete history in my account").
 *
 * Same posture as persistentAgentsStore: events are SIGNALS (a 'history' or 'status' agents-changed event
 * re-queries, never patches from the payload), the subscription is opened BEFORE the seed query, and every query
 * carries a sequence number so a slow answer cannot overwrite a newer one. `init()` is ref-counted; the Settings
 * section calls it only while it is visible (the feature runs and a cyboflow cloud account is signed in), so a
 * release build or a signed-out computer never reaches the tRPC procedures.
 */
import { create } from 'zustand';
import { trpc } from '../trpc/client';
import { errorText } from '../utils/errorText';
import { openResilientSubscription } from './agentThreadStore';
import { failureCopyAndUnlock } from '../components/agentsEnv/agentsVocabulary';
import type { AgentsChangedEvent, HistoryStateT } from '../components/agentsEnv/types';

export const HISTORY_SIGNAL_DEBOUNCE_MS = 150;
const HISTORY_KINDS: ReadonlySet<string> = new Set(['history', 'status']);

export type HistoryPending = null | 'enable' | 'disable' | 'delete';

export interface ThreadHistoryState {
  /** The account's state as this machine knows it; null until the first answer. */
  state: HistoryStateT | null;
  loadError: string | null;
  pending: HistoryPending;
  /** Why the last switch or delete did not happen; null otherwise. */
  actionError: string | null;
  /** The last delete issued here finished (cleared by the next action). */
  deleteDone: boolean;

  /** Ref-counted; returns this caller's idempotent teardown. */
  init: () => () => void;
  load: () => Promise<void>;
  /** Turn the option on (with the disclosure version the dialog showed) or off. Resolves true when it took effect. */
  setEnabled: (enabled: boolean, acknowledgedDisclosureVersion?: number) => Promise<boolean>;
  /** "Delete history in my account". Resolves true when the delete was accepted (it may still be running). */
  deleteAll: () => Promise<boolean>;
  clearActionError: () => void;
}

let refCount = 0;
let sub: { close: () => void } | null = null;
let signalTimer: ReturnType<typeof setTimeout> | null = null;
let loadSeq = 0;
/** A delete issued here was accepted but had not finished: the next state that shows it finished says so. */
let awaitingDelete = false;

export const useThreadHistoryStore = create<ThreadHistoryState>((set, get) => {
  const closeSub = (): void => {
    sub?.close();
    sub = null;
    if (signalTimer !== null) clearTimeout(signalTimer);
    signalTimer = null;
  };

  const openSub = (): { close: () => void } =>
    openResilientSubscription<AgentsChangedEvent>(
      'persistentAgents.onAgentsChanged(history)',
      (h) => {
        const s = trpc.cyboflow.persistentAgents.onAgentsChanged.subscribe(undefined, h);
        void get().load();
        return s;
      },
      {
        onData: (ev) => {
          if (!HISTORY_KINDS.has(ev.kind)) return;
          if (signalTimer !== null) clearTimeout(signalTimer);
          signalTimer = setTimeout(() => {
            signalTimer = null;
            void get().load();
          }, HISTORY_SIGNAL_DEBOUNCE_MS);
        },
      },
    );

  return {
    state: null,
    loadError: null,
    pending: null,
    actionError: null,
    deleteDone: false,

    init: () => {
      refCount++;
      if (refCount === 1) sub = openSub();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        refCount = Math.max(0, refCount - 1);
        if (refCount === 0) {
          closeSub();
          awaitingDelete = false;
          set({ state: null, loadError: null, pending: null, actionError: null, deleteDone: false });
          loadSeq++;
        }
      };
    },

    load: async () => {
      if (refCount === 0) return;
      const mySeq = ++loadSeq;
      try {
        let state = await trpc.cyboflow.persistentAgents.historyState.query();
        if (state.known === false) {
          // Never synced here (or just signed in): ask the account once; the local copy answers every later read.
          try {
            const res = await trpc.cyboflow.persistentAgents.refreshHistoryState.mutate();
            if (res.ok) state = res.history;
          } catch {
            /* the unknown state stays: the switch says it is waiting */
          }
        }
        if (refCount === 0 || mySeq !== loadSeq) return;
        if (awaitingDelete && !state.deletePending) {
          // The delete this computer issued finished (or was refused) since it was accepted.
          awaitingDelete = false;
          set({ state, loadError: null, deleteDone: !state.deleteRefused });
          return;
        }
        set({ state, loadError: null });
      } catch (e) {
        if (refCount === 0 || mySeq !== loadSeq) return;
        set({ loadError: errorText(e) ?? "Couldn't load the history setting." });
      }
    },

    setEnabled: async (enabled, acknowledgedDisclosureVersion) => {
      if (get().pending !== null) return false;
      awaitingDelete = false;
      set({ pending: enabled ? 'enable' : 'disable', actionError: null, deleteDone: false });
      try {
        const res = await trpc.cyboflow.persistentAgents.setHistoryEnabled.mutate(
          enabled && acknowledgedDisclosureVersion !== undefined
            ? { enabled, acknowledgedDisclosureVersion }
            : { enabled },
        );
        if (res.ok) {
          loadSeq++;
          set({ state: res.history });
          return true;
        }
        set({ actionError: failureCopyAndUnlock(res).copy });
        return false;
      } catch (e) {
        set({ actionError: errorText(e) ?? 'Something went wrong. Try again.' });
        return false;
      } finally {
        set({ pending: null });
      }
    },

    deleteAll: async () => {
      if (get().pending !== null) return false;
      set({ pending: 'delete', actionError: null, deleteDone: false });
      try {
        const res = await trpc.cyboflow.persistentAgents.deleteHistory.mutate();
        if (!res.ok) {
          set({ actionError: failureCopyAndUnlock(res).copy });
          return false;
        }
        // The state's deletePending / deleteRefused say what happened next; read them now. One still running is
        // reported done when a later state shows it finished.
        awaitingDelete = res.state === 'pending' || res.state === 'unsent';
        set({ deleteDone: res.state === 'done' });
        await get().load();
        return true;
      } catch (e) {
        set({ actionError: errorText(e) ?? 'Something went wrong. Try again.' });
        return false;
      } finally {
        set({ pending: null });
      }
    },

    clearActionError: () => set({ actionError: null }),
  };
});
