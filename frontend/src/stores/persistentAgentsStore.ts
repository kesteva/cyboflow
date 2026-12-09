/**
 * persistentAgentsStore: renderer state for Agents & Environments.
 *
 * Events are SIGNALS: every handler re-queries and never patches state from the payload (same posture as the
 * tracker settings section). Subscriptions are opened BEFORE the seed query on every (re)open, so a change
 * that lands between "subscribe" and "seed resolves" is never lost (docs/CODE-PATTERNS.md race policy), and
 * every query carries a sequence number so a slow response cannot overwrite a newer one.
 *
 * Gate: everything is inert unless `featureStatus.running` (dev build + config flag, kill switch not set).
 * `init()` is called once from App; Settings only READS `featureStatus`.
 */
import { useEffect } from 'react';
import { create } from 'zustand';
import { trpc } from '../trpc/client';
import { errorText } from '../utils/errorText';
import { openResilientSubscription } from './agentThreadStore';
import { useConfigStore } from './configStore';
import { useNavigationStore } from './navigationStore';
import { RENDER_WINDOW } from '../components/agentsEnv/threadWindow';
import {
  DISABLED_PERSISTENT_AGENTS_STATUS,
  THREAD_BAND_PENDING,
  type ControlVerb,
} from '../../../shared/types/persistentAgents';
import type {
  AddThreadMemberInputT,
  AgentViewT,
  AgentsChangedEvent,
  AgentsFeatureStatus,
  ConnectInputT,
  ConnectResult,
  ConnectionInputT,
  ConnectorViewT,
  ContinueThreadResultT,
  ControlResult,
  CreateThreadInputT,
  CreateThreadResultT,
  DeleteThreadResultT,
  DisconnectResult,
  MoveToThreadInputT,
  MoveToThreadResultT,
  OkResultT,
  PairingPayloadT,
  RemoveThreadMemberInputT,
  RepairPairingResult,
  SendResult,
  SwitchResult,
  ThreadEvent,
  ThreadGapT,
  ThreadMessage,
  ThreadPageT,
  ThreadStatusT,
  ThreadSummaryT,
  VerifyResult,
} from '../components/agentsEnv/types';

/** First page of a thread, and every older page: 50 messages. */
export const THREAD_PAGE_SIZE = 50;
/** The largest page asked for while reading back over a large thread sync (the router's page limit). */
export const THREAD_FILL_PAGE_MAX = 200;
export const SIGNAL_DEBOUNCE_MS = 150;
const MARK_READ_DEBOUNCE_MS = 300;
export const EARLIER_PAUSED_COPY = 'Earlier messages load when threads resume.';
export const EARLIER_FAILED_COPY = 'Could not load earlier messages.';

/** Renderer-local failure for a THROWN mutation (IPC error, router bug); never produced by the server. */
export type LocalFailure = { ok: false; error: 'unknown'; message: string };

export interface ThreadState {
  /** Oldest to newest by the order key main supplies, unique by id. */
  messages: ThreadMessage[];
  hasMore: boolean;
  status: 'loading' | 'ready' | 'error';
  loadingEarlier: boolean;
  error: string | null;
  /**
   * Why the last try to load earlier messages did not (threads paused, or it failed), shown by the Load earlier
   * button; null otherwise. Cleared by the next try, and when the thread's status changes. While it is set,
   * scrolling to the top does not try again on its own: the button does.
   */
  earlierError: string | null;
  /** The account no longer holds older history (the last page said so). */
  earlierNotKept: boolean;
  /** Closed runs of positions the account no longer holds (deleted, expired, unreadable), ascending. */
  gaps: ThreadGapT[];
  /** Whether this machine can post to and sync the thread now; null until a page that says so arrived. */
  pageStatus: ThreadStatusT | null;
}

/** Which agents-changed kinds change the thread list (names, unread counts, rounds, the account's state). */
const THREAD_LIST_KINDS: ReadonlySet<string> = new Set(['threads', 'history', 'unread', 'agents', 'status']);

export interface PersistentAgentsState {
  featureStatus: AgentsFeatureStatus | null;
  connectors: ConnectorViewT[] | null;
  agents: AgentViewT[];
  agentsStatus: 'idle' | 'loading' | 'ready' | 'error';
  agentsError: string | null;
  /** Every thread this machine knows, as main orders them (the rail and the thread view read this). */
  threadList: ThreadSummaryT[];
  threadListStatus: 'idle' | 'loading' | 'ready' | 'error';
  threadListError: string | null;
  /** Keyed by thread id (a home thread's id is its agent's id). */
  threads: Record<string, ThreadState>;

  /** Idempotent; returns the teardown. Called once from App. */
  init: () => () => void;
  refreshFeatureStatus: () => Promise<void>;
  refreshAgents: () => Promise<void>;
  refreshThreadList: () => Promise<void>;
  /** NOT cached: the view carries live availability. Returns the previous list (or []) on error. */
  loadConnectors: () => Promise<ConnectorViewT[]>;
  /** Ref-counted: the first opener subscribes and seeds; returns an idempotent release fn. */
  openThread: (threadId: string) => () => void;
  /** Pages back from the oldest message held. */
  loadEarlier: (threadId: string) => Promise<void>;
  send: (threadId: string, text: string, mentions?: string[]) => Promise<SendResult | LocalFailure>;
  /** Post that failed, or whose outcome is unknown after a server restore: the same post again (Resend). */
  resendPost: (messageId: string) => Promise<OkResultT | LocalFailure>;
  /** Drop what only this machine held of a thread deleted everywhere (its unsent posts, pre-cut-over rows). */
  dismissDeletedThread: (threadId: string) => Promise<OkResultT | LocalFailure>;
  /** Optimistically zeroes the thread's unread count, then calls markRead (debounced 300 ms per thread). */
  markRead: (threadId: string) => void;
  createThread: (input: CreateThreadInputT) => Promise<CreateThreadResultT | LocalFailure>;
  renameThread: (threadId: string, title: string) => Promise<OkResultT | LocalFailure>;
  setTurnLimit: (threadId: string, turnLimit: number) => Promise<OkResultT | LocalFailure>;
  deleteThread: (threadId: string) => Promise<DeleteThreadResultT | LocalFailure>;
  addMember: (input: AddThreadMemberInputT) => Promise<OkResultT | LocalFailure>;
  removeMember: (input: RemoveThreadMemberInputT) => Promise<OkResultT | LocalFailure>;
  continueThread: (threadId: string) => Promise<ContinueThreadResultT | LocalFailure>;
  /** "Move to thread…": an agent's private message into a group it is in, addressing only the members named. */
  moveToThread: (input: MoveToThreadInputT) => Promise<MoveToThreadResultT | LocalFailure>;
  connect: (input: ConnectInputT) => Promise<ConnectResult | LocalFailure>;
  switchConnection: (agentId: string, input: ConnectionInputT) => Promise<SwitchResult | LocalFailure>;
  cancelSwitch: (agentId: string) => Promise<OkResultT | LocalFailure>;
  archiveAgent: (agentId: string) => Promise<OkResultT | LocalFailure>;
  /** Rename (name and/or handle; "Rename to use" sends the handle): never called without the user pressing the button. */
  renameAgent: (agentId: string, input: { displayName?: string; handle?: string }) => Promise<OkResultT | LocalFailure>;
  /** Resume mode: the cached pairing payload for a connection, or null. Never throws. */
  getPairing: (connectionId: string) => Promise<PairingPayloadT | null>;
  repairPairing: (connectionId: string) => Promise<RepairPairingResult | LocalFailure>;
  verify: (connectionId: string) => Promise<VerifyResult | LocalFailure>;
  disconnect: (agentId: string) => Promise<DisconnectResult | LocalFailure>;
  control: (agentId: string, verb: ControlVerb) => Promise<ControlResult | LocalFailure>;
}

/**
 * Display order of a thread's messages: the order key main supplies, compared as a string, then the id. The key
 * already starts with its band (0 pre-cut-over, 1 sequenced, 2 pending), then the position inside it (old order,
 * seq, insert order). A post that stopped (failed, or outcome unknown) is still a pending row (`band` 2), but main
 * keys it in the sequenced band right after the record it followed, so it keeps the place it had: `band` is never
 * read here. No clock and no seq is read either, so a late-arriving record with a lower seq slots before the ones
 * held.
 */
export function compareThreadMessages(a: ThreadMessage, b: ThreadMessage): number {
  if (a.orderKey !== b.orderKey) return a.orderKey < b.orderKey ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

const PENDING_KEY_PREFIX = `${THREAD_BAND_PENDING}:`;

/** Whether a message sorts with the posts still waiting to be sequenced (its key is in the pending band). */
function sortsAsPending(m: ThreadMessage): boolean {
  return m.orderKey.startsWith(PENDING_KEY_PREFIX);
}

/** Union by id (incoming wins), sorted by {@link compareThreadMessages}. Pure. */
export function mergeThreadMessages(
  existing: readonly ThreadMessage[],
  incoming: readonly ThreadMessage[],
): ThreadMessage[] {
  const byId = new Map<string, ThreadMessage>();
  for (const m of existing) byId.set(m.id, m);
  for (const m of incoming) byId.set(m.id, m);
  return [...byId.values()].sort(compareThreadMessages);
}

/**
 * What the newest page says about the messages held. A page that stops short of the oldest settled message held
 * leaves a hole, so the cache restarts from it. Otherwise the page is the truth for its own range: a held message
 * inside that range the page no longer has was deleted, and a page with no older messages is the whole thread.
 * A post still waiting to be sequenced is ignored for the hole check (its key sorts after every sequenced record);
 * a stopped post is not, since main keys it at the place it had among the sequenced records.
 */
/**
 * Whether the newest page stops short of the newest settled message held (more new messages arrived than one page
 * holds): merged as it is it would leave a hole between them. Posts still waiting are ignored, as in
 * {@link reconcileLatestPage}.
 */
export function latestPageLeavesHole(held: readonly ThreadMessage[], page: readonly ThreadMessage[], pageHasMore: boolean): boolean {
  if (!pageHasMore || page.length === 0) return false;
  let newestSettled: ThreadMessage | undefined;
  for (const m of held) {
    if (sortsAsPending(m)) continue;
    if (newestSettled === undefined || compareThreadMessages(m, newestSettled) > 0) newestSettled = m;
  }
  if (newestSettled === undefined) return false;
  let oldestIncoming = page[0];
  for (const m of page) if (compareThreadMessages(m, oldestIncoming) < 0) oldestIncoming = m;
  return compareThreadMessages(oldestIncoming, newestSettled) > 0;
}

export function reconcileLatestPage(
  held: readonly ThreadMessage[],
  page: readonly ThreadMessage[],
  pageHasMore: boolean,
  heldHasMore: boolean,
): { messages: ThreadMessage[]; hasMore: boolean } {
  const incoming = [...page].sort(compareThreadMessages);
  const oldestIncoming = incoming[0];
  if (held.length === 0 || oldestIncoming === undefined) {
    return { messages: incoming, hasMore: oldestIncoming === undefined ? false : pageHasMore };
  }
  let newestSettled: ThreadMessage | undefined;
  for (const m of held) {
    if (sortsAsPending(m)) continue;
    if (newestSettled === undefined || compareThreadMessages(m, newestSettled) > 0) newestSettled = m;
  }
  if (pageHasMore && newestSettled !== undefined && compareThreadMessages(oldestIncoming, newestSettled) > 0) {
    return { messages: incoming, hasMore: true };
  }
  if (!pageHasMore) return { messages: incoming, hasMore: false };
  const older = held.filter((m) => compareThreadMessages(m, oldestIncoming) < 0);
  return {
    messages: [...older, ...incoming].sort(compareThreadMessages),
    hasMore: older.length > 0 ? heldHasMore : true,
  };
}

function localFailure(e: unknown, fallback: string): LocalFailure {
  return { ok: false, error: 'unknown', message: errorText(e) ?? fallback };
}

interface ThreadRuntime {
  refs: number;
  sub: { close: () => void } | null;
  timer: ReturnType<typeof setTimeout> | null;
  seq: number;
}

const MUTATION_FALLBACK = 'Something went wrong. Try again.';

export const usePersistentAgentsStore = create<PersistentAgentsState>((set, get) => {
  let initialized = false;
  let tornDown = true;
  let cachedTeardown: (() => void) | null = null;
  let configUnsub: (() => void) | null = null;
  let agentsSub: { close: () => void } | null = null;
  let agentsTimer: ReturnType<typeof setTimeout> | null = null;
  let sawAvailabilitySignal = false;
  let threadListDirty = false;
  let statusSeq = 0;
  let agentsSeq = 0;
  let threadListSeq = 0;
  let connectorsSeq = 0;
  const threadRt = new Map<string, ThreadRuntime>();
  const markReadTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const rt = (threadId: string): ThreadRuntime => {
    let r = threadRt.get(threadId);
    if (!r) {
      r = { refs: 0, sub: null, timer: null, seq: 0 };
      threadRt.set(threadId, r);
    }
    return r;
  };

  const closeThread = (threadId: string): void => {
    const r = threadRt.get(threadId);
    if (!r) return;
    r.sub?.close();
    r.sub = null;
    if (r.timer !== null) clearTimeout(r.timer);
    r.timer = null;
  };

  const closeAllThreads = (): void => {
    for (const id of [...threadRt.keys()]) closeThread(id);
    threadRt.clear();
  };

  const closeAgentsSub = (): void => {
    agentsSub?.close();
    agentsSub = null;
    if (agentsTimer !== null) clearTimeout(agentsTimer);
    agentsTimer = null;
  };

  /** Tell main a thread is on screen (it is synced here and the feed polls actively) or left it. A hint only. */
  const noteThreadOpen = (threadId: string, open: boolean): void => {
    try {
      void Promise.resolve(trpc.cyboflow.persistentAgents.noteThreadOpen.mutate({ threadId, open })).catch(() => {});
    } catch {
      /* a screen hint only */
    }
  };

  const scheduleAgentsRefresh = (): void => {
    if (agentsTimer !== null) clearTimeout(agentsTimer);
    agentsTimer = setTimeout(() => {
      agentsTimer = null;
      void get().refreshAgents();
      if (threadListDirty) {
        threadListDirty = false;
        void get().refreshThreadList();
      }
      if (sawAvailabilitySignal) {
        sawAvailabilitySignal = false;
        void get().loadConnectors();
      }
    }, SIGNAL_DEBOUNCE_MS);
  };

  const patchThread = (threadId: string, patch: (prev: ThreadState | undefined) => ThreadState): void => {
    set((s) => ({ threads: { ...s.threads, [threadId]: patch(s.threads[threadId]) } }));
  };

  const refetchLatest = async (threadId: string): Promise<void> => {
    const r = threadRt.get(threadId);
    if (!r || r.refs === 0) return;
    const mySeq = ++r.seq;
    const stale = (): boolean => {
      const live = threadRt.get(threadId);
      return tornDown || !live || live.refs === 0 || live.seq !== mySeq;
    };
    try {
      const page = await trpc.cyboflow.persistentAgents.getThread.query({ threadId, limit: THREAD_PAGE_SIZE });
      if (stale()) return;
      // More new messages than one page (a large thread sync): read back to the newest message held, up to the
      // render window, so the messages loaded and the reader's place in them are kept instead of a hole.
      let incoming = page.messages;
      let incomingHasMore = page.hasMore;
      while (
        incoming.length < RENDER_WINDOW &&
        latestPageLeavesHole(get().threads[threadId]?.messages ?? [], incoming, incomingHasMore)
      ) {
        const oldest = [...incoming].sort(compareThreadMessages)[0];
        const older = await trpc.cyboflow.persistentAgents.getThread.query({
          threadId,
          before: oldest.id,
          limit: Math.min(THREAD_FILL_PAGE_MAX, RENDER_WINDOW - incoming.length),
        });
        if (stale()) return;
        const merged = mergeThreadMessages(incoming, older.messages);
        incomingHasMore = older.hasMore;
        if (merged.length === incoming.length) break;
        incoming = merged;
      }
      patchThread(threadId, (prev) => {
        const pageStatus = page.status ?? null;
        const { messages, hasMore } = reconcileLatestPage(
          prev?.messages ?? [],
          incoming,
          incomingHasMore,
          prev?.hasMore ?? incomingHasMore,
        );
        return {
          messages,
          hasMore,
          status: 'ready',
          loadingEarlier: false,
          error: null,
          // A change of status (threads resumed, signed in) is worth another try on scroll.
          earlierError: prev !== undefined && prev.pageStatus === pageStatus ? prev.earlierError : null,
          earlierNotKept: page.earlierNotKept === true,
          gaps: page.gaps ?? [],
          pageStatus,
        };
      });
    } catch (e) {
      if (stale()) return;
      patchThread(threadId, (prev) => ({
        messages: prev?.messages ?? [],
        hasMore: prev?.hasMore ?? false,
        loadingEarlier: false,
        status: prev !== undefined && prev.messages.length > 0 ? 'ready' : 'error',
        error: errorText(e) ?? 'Could not load this thread.',
        earlierError: prev?.earlierError ?? null,
        earlierNotKept: prev?.earlierNotKept ?? false,
        gaps: prev?.gaps ?? [],
        pageStatus: prev?.pageStatus ?? null,
      }));
    }
  };

  const scheduleThreadRefresh = (threadId: string): void => {
    const r = threadRt.get(threadId);
    if (!r) return;
    if (r.timer !== null) clearTimeout(r.timer);
    r.timer = setTimeout(() => {
      r.timer = null;
      void refetchLatest(threadId);
    }, SIGNAL_DEBOUNCE_MS);
  };

  const openAgentsSub = (): void => {
    if (agentsSub !== null) return;
    agentsSub = openResilientSubscription<AgentsChangedEvent>(
      'persistentAgents.onAgentsChanged',
      (h) => {
        const sub = trpc.cyboflow.persistentAgents.onAgentsChanged.subscribe(undefined, h);
        void get().refreshAgents();
        void get().refreshThreadList();
        return sub;
      },
      {
        onData: (ev) => {
          if (ev.kind === 'connection' && ev.agentId === null) sawAvailabilitySignal = true;
          if (THREAD_LIST_KINDS.has(ev.kind)) threadListDirty = true;
          scheduleAgentsRefresh();
        },
      },
    );
  };

  /** Run a mutation; on ok refresh the agent and thread lists; a throw becomes a LocalFailure. */
  const mutate = async <T extends { ok: boolean }>(
    call: () => Promise<T>,
    fallback: string,
  ): Promise<T | LocalFailure> => {
    try {
      const res = await call();
      if (res.ok || (res as { error?: string }).error === 'not_found') {
        void get().refreshAgents();
        void get().refreshThreadList();
      }
      return res;
    } catch (e) {
      return localFailure(e, fallback);
    }
  };

  return {
    featureStatus: null,
    connectors: null,
    agents: [],
    agentsStatus: 'idle',
    agentsError: null,
    threadList: [],
    threadListStatus: 'idle',
    threadListError: null,
    threads: {},

    init: () => {
      if (initialized && cachedTeardown) return cachedTeardown;
      initialized = true;
      tornDown = false;
      configUnsub = useConfigStore.subscribe((s, p) => {
        if (s.config !== p.config) void get().refreshFeatureStatus();
      });
      void get().refreshFeatureStatus();
      const teardown = (): void => {
        tornDown = true;
        closeAgentsSub();
        closeAllThreads();
        configUnsub?.();
        configUnsub = null;
        for (const t of markReadTimers.values()) clearTimeout(t);
        markReadTimers.clear();
        initialized = false;
        cachedTeardown = null;
      };
      cachedTeardown = teardown;
      return teardown;
    },

    refreshFeatureStatus: async () => {
      const mySeq = ++statusSeq;
      let status: AgentsFeatureStatus;
      try {
        status = await trpc.cyboflow.persistentAgents.status.query();
      } catch {
        status = DISABLED_PERSISTENT_AGENTS_STATUS;
      }
      if (tornDown || mySeq !== statusSeq) return;
      set({ featureStatus: status });
      if (status.running) {
        if (agentsSub === null) openAgentsSub();
      } else if (
        agentsSub !== null ||
        get().agents.length > 0 ||
        get().threadList.length > 0 ||
        Object.keys(get().threads).length > 0
      ) {
        closeAgentsSub();
        closeAllThreads();
        threadListDirty = false;
        set({
          agents: [],
          threadList: [],
          threads: {},
          agentsStatus: 'idle',
          agentsError: null,
          threadListStatus: 'idle',
          threadListError: null,
          connectors: null,
        });
      }
    },

    refreshAgents: async () => {
      const mySeq = ++agentsSeq;
      if (get().agentsStatus === 'idle') set({ agentsStatus: 'loading' });
      try {
        const agents = await trpc.cyboflow.persistentAgents.listAgents.query();
        if (tornDown || mySeq !== agentsSeq) return;
        set({ agents, agentsStatus: 'ready', agentsError: null });
      } catch (e) {
        if (tornDown || mySeq !== agentsSeq) return;
        set((s) => ({
          agentsStatus: s.agents.length > 0 ? 'ready' : 'error',
          agentsError: errorText(e) ?? 'Could not load agents.',
        }));
      }
    },

    refreshThreadList: async () => {
      const mySeq = ++threadListSeq;
      if (get().threadListStatus === 'idle') set({ threadListStatus: 'loading' });
      try {
        const threadList = await trpc.cyboflow.persistentAgents.listThreads.query();
        if (tornDown || mySeq !== threadListSeq) return;
        set({ threadList, threadListStatus: 'ready', threadListError: null });
      } catch (e) {
        if (tornDown || mySeq !== threadListSeq) return;
        set((s) => ({
          threadListStatus: s.threadList.length > 0 ? 'ready' : 'error',
          threadListError: errorText(e) ?? 'Could not load threads.',
        }));
      }
    },

    loadConnectors: async () => {
      const mySeq = ++connectorsSeq;
      try {
        const connectors = await trpc.cyboflow.persistentAgents.listConnectors.query();
        if (tornDown || mySeq !== connectorsSeq) return connectors;
        set({ connectors });
        return connectors;
      } catch {
        return get().connectors ?? [];
      }
    },

    openThread: (threadId) => {
      const r = rt(threadId);
      r.refs++;
      if (r.refs === 1) {
        if (get().threads[threadId] === undefined) {
          patchThread(threadId, () => ({
            messages: [],
            hasMore: false,
            status: 'loading',
            loadingEarlier: false,
            error: null,
            earlierError: null,
            earlierNotKept: false,
            gaps: [],
            pageStatus: null,
          }));
        }
        // Subscribe BEFORE the seed (and before main is told the thread is on screen), so a change that lands
        // in between is never lost.
        r.sub = openResilientSubscription<ThreadEvent>(
          `persistentAgents.onThreadEvent:${threadId}`,
          (h) => {
            const sub = trpc.cyboflow.persistentAgents.onThreadEvent.subscribe({ threadId }, h);
            void refetchLatest(threadId);
            return sub;
          },
          { onData: () => scheduleThreadRefresh(threadId) },
        );
        noteThreadOpen(threadId, true);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const cur = threadRt.get(threadId);
        if (!cur) return;
        cur.refs = Math.max(0, cur.refs - 1);
        if (cur.refs === 0) {
          closeThread(threadId);
          if (!tornDown) noteThreadOpen(threadId, false);
        }
      };
    },

    loadEarlier: async (threadId) => {
      const t = get().threads[threadId];
      if (!t || !t.hasMore || t.loadingEarlier || t.messages.length === 0) return;
      const before = t.messages[0].id;
      patchThread(threadId, (prev) => ({ ...(prev ?? t), loadingEarlier: true, earlierError: null }));
      const queryPage = (): Promise<ThreadPageT> =>
        trpc.cyboflow.persistentAgents.getThread.query({ threadId, before, limit: THREAD_PAGE_SIZE });
      try {
        let page = await queryPage();
        if (page.messages.length === 0 && page.hasMore) {
          // This machine holds nothing older: ask cyboflow cloud for the next older page, then read it back.
          const res = await trpc.cyboflow.persistentAgents.loadOlder.mutate({ threadId });
          if (res.outcome === 'paused' || res.outcome === 'failed') {
            if (tornDown) return;
            patchThread(threadId, (prev) => ({
              ...(prev ?? t),
              loadingEarlier: false,
              earlierError: res.outcome === 'paused' ? EARLIER_PAUSED_COPY : EARLIER_FAILED_COPY,
            }));
            return;
          }
          page = await queryPage();
        }
        if (tornDown) return;
        patchThread(threadId, (prev) => {
          const cur = prev ?? t;
          return {
            ...cur,
            messages: mergeThreadMessages(cur.messages, page.messages),
            hasMore: page.hasMore,
            loadingEarlier: false,
            earlierNotKept: page.earlierNotKept === true,
            gaps: page.gaps ?? cur.gaps,
          };
        });
      } catch (e) {
        if (tornDown) return;
        patchThread(threadId, (prev) => ({
          ...(prev ?? t),
          loadingEarlier: false,
          earlierError: errorText(e) ?? EARLIER_FAILED_COPY,
        }));
      }
    },

    send: async (threadId, text, mentions) => {
      try {
        const res = await trpc.cyboflow.persistentAgents.send.mutate(
          mentions !== undefined ? { threadId, text, mentions } : { threadId, text },
        );
        if (res.ok) void refetchLatest(threadId);
        else if (res.error === 'not_found') {
          void get().refreshAgents();
          void get().refreshThreadList();
        }
        return res;
      } catch (e) {
        return localFailure(e, "Couldn't send. Try again.");
      }
    },

    resendPost: async (messageId) => {
      try {
        return await trpc.cyboflow.persistentAgents.resendPost.mutate({ messageId });
      } catch (e) {
        return localFailure(e, "Couldn't send. Try again.");
      }
    },

    dismissDeletedThread: async (threadId) => {
      try {
        return await trpc.cyboflow.persistentAgents.dismissDeletedThread.mutate({ threadId });
      } catch (e) {
        return localFailure(e, "Couldn't dismiss this thread. Try again.");
      }
    },

    markRead: (threadId) => {
      // The thread list is the single source of unread (the agent card reads its home thread from it).
      set((s) => ({
        threadList: s.threadList.map((t) => (t.id === threadId ? { ...t, unreadCount: 0 } : t)),
      }));
      const prev = markReadTimers.get(threadId);
      if (prev !== undefined) clearTimeout(prev);
      markReadTimers.set(
        threadId,
        setTimeout(() => {
          markReadTimers.delete(threadId);
          void trpc.cyboflow.persistentAgents.markRead.mutate({ threadId }).catch(() => {
            void get().refreshAgents();
            void get().refreshThreadList();
          });
        }, MARK_READ_DEBOUNCE_MS),
      );
    },

    createThread: (input) =>
      mutate(() => trpc.cyboflow.persistentAgents.createThread.mutate(input), MUTATION_FALLBACK),

    renameThread: (threadId, title) =>
      mutate(() => trpc.cyboflow.persistentAgents.updateThread.mutate({ threadId, title }), MUTATION_FALLBACK),

    setTurnLimit: (threadId, turnLimit) =>
      mutate(() => trpc.cyboflow.persistentAgents.updateThread.mutate({ threadId, turnLimit }), MUTATION_FALLBACK),

    deleteThread: (threadId) =>
      mutate(() => trpc.cyboflow.persistentAgents.deleteThread.mutate({ threadId }), MUTATION_FALLBACK),

    addMember: (input) =>
      mutate(() => trpc.cyboflow.persistentAgents.addThreadMember.mutate(input), MUTATION_FALLBACK),

    removeMember: (input) =>
      mutate(() => trpc.cyboflow.persistentAgents.removeThreadMember.mutate(input), MUTATION_FALLBACK),

    continueThread: (threadId) =>
      mutate(() => trpc.cyboflow.persistentAgents.continueThread.mutate({ threadId }), MUTATION_FALLBACK),

    moveToThread: (input) =>
      mutate(() => trpc.cyboflow.persistentAgents.moveToThread.mutate(input), MUTATION_FALLBACK),

    connect: (input) =>
      mutate(() => trpc.cyboflow.persistentAgents.connect.mutate(input), MUTATION_FALLBACK),

    switchConnection: (agentId, input) =>
      mutate(
        () => trpc.cyboflow.persistentAgents.switchConnection.mutate({ agentId, connection: input }),
        MUTATION_FALLBACK,
      ),

    cancelSwitch: (agentId) =>
      mutate(() => trpc.cyboflow.persistentAgents.cancelSwitch.mutate({ agentId }), MUTATION_FALLBACK),

    archiveAgent: (agentId) =>
      mutate(() => trpc.cyboflow.persistentAgents.archiveAgent.mutate({ agentId }), MUTATION_FALLBACK),

    renameAgent: (agentId, input) =>
      mutate(() => trpc.cyboflow.persistentAgents.renameAgent.mutate({
        agentId,
        ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
        ...(input.handle !== undefined ? { handle: input.handle } : {}),
      }), MUTATION_FALLBACK),

    getPairing: async (connectionId) => {
      try {
        return await trpc.cyboflow.persistentAgents.getPairing.query({ connectionId });
      } catch {
        return null;
      }
    },

    repairPairing: (connectionId) =>
      mutate(() => trpc.cyboflow.persistentAgents.repairPairing.mutate({ connectionId }), MUTATION_FALLBACK),

    verify: (connectionId) =>
      mutate(() => trpc.cyboflow.persistentAgents.verify.mutate({ connectionId }), MUTATION_FALLBACK),

    disconnect: (agentId) =>
      mutate(() => trpc.cyboflow.persistentAgents.disconnect.mutate({ agentId }), MUTATION_FALLBACK),

    control: (agentId, verb) =>
      mutate(() => trpc.cyboflow.persistentAgents.control.mutate({ agentId, verb }), MUTATION_FALLBACK),
  };
});

/**
 * Whether Agents & Environments is running (dev build + config.agents.enabled, kill switch not set): the gate for
 * the nav item, the rail section and the pane. Also closes a pane that is still open when the gate drops, so a
 * stale pane never lingers after the kill switch or the config toggle turns the feature off.
 */
export function useAgentsEnvAvailable(): boolean {
  const available = usePersistentAgentsStore((s) => s.featureStatus?.running === true);
  useEffect(() => {
    if (!available && useNavigationStore.getState().agentsEnvOpen) {
      useNavigationStore.getState().closeAgentsEnv();
    }
  }, [available]);
  return available;
}
