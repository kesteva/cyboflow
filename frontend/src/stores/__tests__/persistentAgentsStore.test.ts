/**
 * persistentAgentsStore: init idempotency, feature gating, subscribe-then-seed ordering, debounced signals,
 * stale-response dropping, the thread list, thread subscriptions keyed by thread id (ref-counted, ordered by the
 * order key main supplies, hole detection, deleted rows dropped), markRead debouncing and the mutation wrappers.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  DISABLED_PERSISTENT_AGENTS_STATUS,
  THREAD_BAND_LEGACY,
  THREAD_BAND_PENDING,
  THREAD_BAND_SEQUENCED,
  threadOrderKey,
} from '../../../../shared/types/persistentAgents';
import type { AppConfig } from '../../types/config';
import { makeAgent, makeBridgeConnector, makeMessage, makeStatus, makeThread } from '../../components/agentsEnv/__tests__/fixtures';
import type { AgentsChangedEvent, ThreadEvent } from '../../components/agentsEnv/types';

type Handlers<T> = { onData: (v: T) => void; onError: (e: unknown) => void };

let order: string[];
let statusQuery: ReturnType<typeof vi.fn>;
let listAgentsQuery: ReturnType<typeof vi.fn>;
let listConnectorsQuery: ReturnType<typeof vi.fn>;
let getThreadQuery: ReturnType<typeof vi.fn>;
let listThreadsQuery: ReturnType<typeof vi.fn>;
let noteOpenMutate: ReturnType<typeof vi.fn>;
let resendMutate: ReturnType<typeof vi.fn>;
let createThreadMutate: ReturnType<typeof vi.fn>;
let updateThreadMutate: ReturnType<typeof vi.fn>;
let deleteThreadMutate: ReturnType<typeof vi.fn>;
let addMemberMutate: ReturnType<typeof vi.fn>;
let removeMemberMutate: ReturnType<typeof vi.fn>;
let continueMutate: ReturnType<typeof vi.fn>;
let moveMutate: ReturnType<typeof vi.fn>;
let sendMutate: ReturnType<typeof vi.fn>;
let markReadMutate: ReturnType<typeof vi.fn>;
let switchMutate: ReturnType<typeof vi.fn>;
let cancelSwitchMutate: ReturnType<typeof vi.fn>;
let archiveMutate: ReturnType<typeof vi.fn>;
let renameAgentMutate: ReturnType<typeof vi.fn>;
let agentsSubscribe: ReturnType<typeof vi.fn>;
let threadSubscribe: ReturnType<typeof vi.fn>;
let agentsUnsub: ReturnType<typeof vi.fn>;
let threadUnsub: ReturnType<typeof vi.fn>;
let agentsHandlers: Handlers<AgentsChangedEvent> | null;
let threadHandlers: Handlers<ThreadEvent> | null;

vi.mock('../../trpc/client', () => ({
  trpc: {
    cyboflow: {
      persistentAgents: {
        status: { get query() { return statusQuery; } },
        listAgents: { get query() { return listAgentsQuery; } },
        listConnectors: { get query() { return listConnectorsQuery; } },
        listThreads: { get query() { return listThreadsQuery; } },
        getThread: { get query() { return getThreadQuery; } },
        noteThreadOpen: { get mutate() { return noteOpenMutate; } },
        resendPost: { get mutate() { return resendMutate; } },
        createThread: { get mutate() { return createThreadMutate; } },
        updateThread: { get mutate() { return updateThreadMutate; } },
        deleteThread: { get mutate() { return deleteThreadMutate; } },
        addThreadMember: { get mutate() { return addMemberMutate; } },
        removeThreadMember: { get mutate() { return removeMemberMutate; } },
        continueThread: { get mutate() { return continueMutate; } },
        moveToThread: { get mutate() { return moveMutate; } },
        send: { get mutate() { return sendMutate; } },
        markRead: { get mutate() { return markReadMutate; } },
        switchConnection: { get mutate() { return switchMutate; } },
        cancelSwitch: { get mutate() { return cancelSwitchMutate; } },
        archiveAgent: { get mutate() { return archiveMutate; } },
        renameAgent: { get mutate() { return renameAgentMutate; } },
        onAgentsChanged: { get subscribe() { return agentsSubscribe; } },
        onThreadEvent: { get subscribe() { return threadSubscribe; } },
      },
    },
  },
}));

import {
  usePersistentAgentsStore,
  compareThreadMessages,
  mergeThreadMessages,
  reconcileLatestPage,
  THREAD_PAGE_SIZE,
} from '../persistentAgentsStore';
import { useConfigStore } from '../configStore';

const store = usePersistentAgentsStore;
const advance = async (ms: number): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};
/** A sequenced record at seq i: band 1, with the order key main would give it. */
const mk = (i: number, over: Parameters<typeof makeMessage>[0] = {}) =>
  makeMessage({
    id: `m${i}`,
    createdAt: new Date(Date.UTC(2026, 9, 7, 10, 0, i)).toISOString(),
    band: THREAD_BAND_SEQUENCED,
    seq: i,
    epoch: 1,
    orderKey: threadOrderKey(THREAD_BAND_SEQUENCED, i, 1),
    ...over,
  });
/** This machine's pending post: band 2, ordered by insert order. */
const pend = (i: number, over: Parameters<typeof makeMessage>[0] = {}) =>
  makeMessage({
    id: `p${i}`,
    band: THREAD_BAND_PENDING,
    orderKey: threadOrderKey(THREAD_BAND_PENDING, i),
    postState: 'pending',
    ...over,
  });
/**
 * This machine's post that stopped (failed, or outcome unknown) right after the record at seq `after`, as main
 * hands it over: still a pending row (band 2, no seq), keyed in the sequenced band right after that record, with
 * its insert order as the last part.
 */
const stopped = (
  id: string,
  after: number,
  postState: 'failed' | 'outcome_unknown',
  insertOrder = 1,
  over: Parameters<typeof makeMessage>[0] = {},
) =>
  makeMessage({
    id,
    band: THREAD_BAND_PENDING,
    seq: null,
    epoch: null,
    recordId: null,
    orderKey: threadOrderKey(THREAD_BAND_SEQUENCED, after, 1, insertOrder + 1),
    postState,
    lastError: postState === 'failed' ? 'The agent left the thread.' : null,
    ...over,
  });
const page = (messages: ReturnType<typeof makeMessage>[], hasMore = false) => ({
  agentId: 'a1',
  threadId: 'a1',
  messages,
  hasMore,
  earlierNotKept: false,
});

let teardown: (() => void) | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  order = [];
  agentsHandlers = null;
  threadHandlers = null;
  agentsUnsub = vi.fn();
  threadUnsub = vi.fn();
  statusQuery = vi.fn().mockResolvedValue(makeStatus());
  listAgentsQuery = vi.fn().mockImplementation(async () => {
    order.push('listAgents');
    return [makeAgent()];
  });
  listConnectorsQuery = vi.fn().mockResolvedValue([makeBridgeConnector()]);
  getThreadQuery = vi.fn().mockResolvedValue(page([]));
  listThreadsQuery = vi.fn().mockImplementation(async () => {
    order.push('listThreads');
    return [makeThread()];
  });
  noteOpenMutate = vi.fn().mockImplementation(async () => {
    order.push('noteThreadOpen');
    return { ok: true };
  });
  resendMutate = vi.fn().mockResolvedValue({ ok: true });
  createThreadMutate = vi.fn().mockResolvedValue({ ok: true, threadId: 'th_new' });
  updateThreadMutate = vi.fn().mockResolvedValue({ ok: true });
  deleteThreadMutate = vi.fn().mockResolvedValue({ ok: true, opId: 'op1', action: 'delete', state: 'pending' });
  addMemberMutate = vi.fn().mockResolvedValue({ ok: true });
  removeMemberMutate = vi.fn().mockResolvedValue({ ok: true });
  continueMutate = vi.fn().mockResolvedValue({ ok: true });
  moveMutate = vi.fn().mockResolvedValue({ ok: true, threadId: 'th_g', recordId: 'rec_9' });
  sendMutate = vi.fn().mockResolvedValue({ ok: true, messageId: 'm9' });
  markReadMutate = vi.fn().mockResolvedValue({ unread: 0 });
  switchMutate = vi.fn().mockResolvedValue({ ok: true, agentId: 'a1', connectionId: 'c2', pairing: null });
  cancelSwitchMutate = vi.fn().mockResolvedValue({ ok: true });
  archiveMutate = vi.fn().mockResolvedValue({ ok: true });
  renameAgentMutate = vi.fn().mockResolvedValue({ ok: true });
  agentsSubscribe = vi.fn().mockImplementation((_i: undefined, h: Handlers<AgentsChangedEvent>) => {
    order.push('subscribe');
    agentsHandlers = h;
    return { unsubscribe: agentsUnsub };
  });
  threadSubscribe = vi.fn().mockImplementation((_i: { threadId: string }, h: Handlers<ThreadEvent>) => {
    order.push('threadSubscribe');
    threadHandlers = h;
    return { unsubscribe: threadUnsub };
  });
  store.setState({
    featureStatus: null, connectors: null, agents: [], agentsStatus: 'idle', agentsError: null,
    threadList: [], threadListStatus: 'idle', threadListError: null, threads: {},
  });
  useConfigStore.setState({ config: null });
});

afterEach(() => {
  teardown?.();
  teardown = null;
  vi.useRealTimers();
});

async function start(): Promise<void> {
  teardown = store.getState().init();
  await advance(0);
}

describe('persistentAgentsStore: lifecycle', () => {
  it('init is idempotent', async () => {
    const t1 = store.getState().init();
    const t2 = store.getState().init();
    teardown = t1;
    await advance(0);
    expect(statusQuery).toHaveBeenCalledTimes(1);
    expect(t2).toBe(t1);
  });

  it('a disabled status opens no subscription', async () => {
    statusQuery.mockResolvedValue(makeStatus({ enabled: false, running: false, configEnabled: false }));
    await start();
    expect(agentsSubscribe).not.toHaveBeenCalled();
    expect(store.getState().agents).toEqual([]);
  });

  it('enabled but killed (running false) opens no subscription and lists nothing', async () => {
    statusQuery.mockResolvedValue(makeStatus({ enabled: true, killed: true, running: false }));
    await start();
    expect(agentsSubscribe).not.toHaveBeenCalled();
    expect(listAgentsQuery).not.toHaveBeenCalled();
    expect(store.getState().agents).toEqual([]);
  });

  it('a throwing status query reads as disabled', async () => {
    statusQuery.mockRejectedValue(new Error('no router'));
    await start();
    expect(store.getState().featureStatus).toEqual(DISABLED_PERSISTENT_AGENTS_STATUS);
  });

  it('subscribes BEFORE seeding listAgents and the thread list', async () => {
    await start();
    expect(order.slice(0, 3)).toEqual(['subscribe', 'listAgents', 'listThreads']);
    expect(store.getState().threadList.map((t) => t.id)).toEqual(['a1']);
    expect(store.getState().threadListStatus).toBe('ready');
  });

  it('a signal re-queries, debounced', async () => {
    await start();
    expect(listAgentsQuery).toHaveBeenCalledTimes(1);
    agentsHandlers?.onData({ kind: 'agents', agentId: null });
    agentsHandlers?.onData({ kind: 'unread', agentId: 'a1' });
    agentsHandlers?.onData({ kind: 'agents', agentId: null });
    await advance(100);
    expect(listAgentsQuery).toHaveBeenCalledTimes(1);
    await advance(100);
    expect(listAgentsQuery).toHaveBeenCalledTimes(2);
  });

  it('drops stale listAgents responses', async () => {
    await start();
    let releaseFirst: (v: unknown) => void = () => {};
    listAgentsQuery
      .mockImplementationOnce(() => new Promise((r) => { releaseFirst = r; }))
      .mockResolvedValueOnce([makeAgent({ id: 'second' })]);
    const first = store.getState().refreshAgents();
    const second = store.getState().refreshAgents();
    await second;
    releaseFirst([makeAgent({ id: 'first' })]);
    await first;
    expect(store.getState().agents.map((a) => a.id)).toEqual(['second']);
  });

  it('reopens after a subscription error and re-seeds', async () => {
    await start();
    agentsHandlers?.onError(new Error('x'));
    await advance(1000);
    expect(agentsSubscribe).toHaveBeenCalledTimes(2);
    expect(listAgentsQuery).toHaveBeenCalledTimes(2);
  });

  it('a config change re-reads the status and a disable tears the subscription down', async () => {
    await start();
    expect(store.getState().agents).toHaveLength(1);
    statusQuery.mockResolvedValue(makeStatus({ enabled: false, running: false }));
    useConfigStore.setState({ config: { agents: { enabled: false } } as unknown as AppConfig });
    await advance(0);
    expect(agentsUnsub).toHaveBeenCalled();
    expect(store.getState().agents).toEqual([]);
  });

  it('teardown closes every subscription and ignores late results', async () => {
    await start();
    let release: (v: unknown) => void = () => {};
    listAgentsQuery.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    const pending = store.getState().refreshAgents();
    const releaseThread = store.getState().openThread('a1');
    expect(releaseThread).toBeTypeOf('function');
    teardown?.();
    teardown = null;
    expect(agentsUnsub).toHaveBeenCalled();
    expect(threadUnsub).toHaveBeenCalled();
    store.setState({ agents: [] });
    release([makeAgent({ id: 'late' })]);
    await pending;
    expect(store.getState().agents).toEqual([]);
  });
});

describe('persistentAgentsStore: connectors', () => {
  beforeEach(start);

  it('loadConnectors is not cached: two calls, two queries', async () => {
    await store.getState().loadConnectors();
    await store.getState().loadConnectors();
    expect(listConnectorsQuery).toHaveBeenCalledTimes(2);
  });

  it('keeps the previous connectors when a reload fails', async () => {
    await store.getState().loadConnectors();
    listConnectorsQuery.mockRejectedValueOnce(new Error('x'));
    const res = await store.getState().loadConnectors();
    expect(res).toHaveLength(1);
    expect(store.getState().connectors).toHaveLength(1);
  });

  it('a connection signal with no agent re-queries listConnectors', async () => {
    await start();
    expect(listConnectorsQuery).not.toHaveBeenCalled();
    agentsHandlers?.onData({ kind: 'connection', agentId: null });
    await advance(200);
    expect(listConnectorsQuery).toHaveBeenCalledTimes(1);
    agentsHandlers?.onData({ kind: 'connection', agentId: 'a1' });
    await advance(200);
    expect(listConnectorsQuery).toHaveBeenCalledTimes(1);
  });
});

describe('persistentAgentsStore: thread list', () => {
  beforeEach(start);

  it('a threads, history, unread, agents or status signal refreshes the list, debounced; a connection signal does not', async () => {
    expect(listThreadsQuery).toHaveBeenCalledTimes(1);
    for (const kind of ['threads', 'history', 'unread', 'agents', 'status'] as const) {
      listThreadsQuery.mockClear();
      agentsHandlers?.onData({ kind, agentId: null });
      agentsHandlers?.onData({ kind, agentId: null });
      await advance(100);
      expect(listThreadsQuery, kind).not.toHaveBeenCalled();
      await advance(100);
      expect(listThreadsQuery, kind).toHaveBeenCalledTimes(1);
    }
    listThreadsQuery.mockClear();
    agentsHandlers?.onData({ kind: 'connection', agentId: 'a1' });
    await advance(200);
    expect(listThreadsQuery).not.toHaveBeenCalled();
  });

  it('drops a stale thread list response', async () => {
    let releaseFirst: (v: unknown) => void = () => {};
    listThreadsQuery
      .mockImplementationOnce(() => new Promise((r) => { releaseFirst = r; }))
      .mockResolvedValueOnce([makeThread({ id: 'second' })]);
    const first = store.getState().refreshThreadList();
    const second = store.getState().refreshThreadList();
    await second;
    releaseFirst([makeThread({ id: 'first' })]);
    await first;
    expect(store.getState().threadList.map((t) => t.id)).toEqual(['second']);
  });

  it('keeps the list on a failed refresh, and reports an error only while it is empty', async () => {
    listThreadsQuery.mockRejectedValueOnce(new Error('x'));
    await store.getState().refreshThreadList();
    expect(store.getState().threadListStatus).toBe('ready');
    expect(store.getState().threadList).toHaveLength(1);
    store.setState({ threadList: [], threadListStatus: 'idle' });
    listThreadsQuery.mockRejectedValueOnce(new Error('boom'));
    await store.getState().refreshThreadList();
    expect(store.getState().threadListStatus).toBe('error');
    expect(store.getState().threadListError).toBe('boom');
  });

  it('switching the feature off clears the list and the thread states', async () => {
    store.getState().openThread('a1');
    await advance(0);
    expect(store.getState().threadList).toHaveLength(1);
    statusQuery.mockResolvedValue(makeStatus({ enabled: false, running: false }));
    useConfigStore.setState({ config: { agents: { enabled: false } } as unknown as AppConfig });
    await advance(0);
    expect(store.getState().threadList).toEqual([]);
    expect(store.getState().threadListStatus).toBe('idle');
    expect(store.getState().threads).toEqual({});
    expect(threadUnsub).toHaveBeenCalled();
  });
});

describe('persistentAgentsStore: threads', () => {
  beforeEach(start);

  it('openThread is ref-counted and tells main the thread is on screen only while someone has it open', async () => {
    const r1 = store.getState().openThread('a1');
    const r2 = store.getState().openThread('a1');
    await advance(0);
    expect(threadSubscribe).toHaveBeenCalledTimes(1);
    expect(noteOpenMutate).toHaveBeenCalledTimes(1);
    expect(noteOpenMutate).toHaveBeenLastCalledWith({ threadId: 'a1', open: true });
    r1();
    r1();
    expect(threadUnsub).not.toHaveBeenCalled();
    r2();
    expect(threadUnsub).toHaveBeenCalledTimes(1);
    expect(noteOpenMutate).toHaveBeenCalledTimes(2);
    expect(noteOpenMutate).toHaveBeenLastCalledWith({ threadId: 'a1', open: false });
  });

  it('subscribes by thread id BEFORE seeding, and before main is told the thread is open', async () => {
    order.length = 0;
    store.getState().openThread('th_group');
    await advance(0);
    expect(order).toEqual(['threadSubscribe', 'noteThreadOpen']);
    expect(threadSubscribe.mock.calls[0][0]).toEqual({ threadId: 'th_group' });
    expect(getThreadQuery).toHaveBeenCalledWith({ threadId: 'th_group', limit: THREAD_PAGE_SIZE });
    expect(THREAD_PAGE_SIZE).toBe(50);
  });

  it('keeps working when the screen hint cannot be sent', async () => {
    noteOpenMutate.mockRejectedValue(new Error('no router'));
    getThreadQuery.mockResolvedValue(page([mk(1)]));
    store.getState().openThread('a1');
    await advance(0);
    expect(store.getState().threads.a1.messages).toHaveLength(1);
  });

  it('seeds the thread and keeps the cache across a reopen', async () => {
    getThreadQuery.mockResolvedValue(page([mk(1), mk(2)]));
    const release = store.getState().openThread('a1');
    await advance(0);
    expect(store.getState().threads.a1.messages.map((m) => m.id)).toEqual(['m1', 'm2']);
    release();
    getThreadQuery.mockImplementation(() => new Promise(() => {}));
    store.getState().openThread('a1');
    expect(store.getState().threads.a1.messages).toHaveLength(2);
  });

  it('keeps the page status and the not-kept note the page reported', async () => {
    getThreadQuery.mockResolvedValue({ ...page([mk(1)]), status: 'paused', earlierNotKept: true });
    store.getState().openThread('a1');
    await advance(0);
    expect(store.getState().threads.a1.pageStatus).toBe('paused');
    expect(store.getState().threads.a1.earlierNotKept).toBe(true);
  });

  it('a thread signal refetches and replaces by id', async () => {
    getThreadQuery.mockResolvedValue(page([mk(1, { direction: 'out', sendState: 'on_bridge' })]));
    store.getState().openThread('a1');
    await advance(0);
    expect(store.getState().threads.a1.messages[0].pickedUpAt).toBeNull();
    getThreadQuery.mockResolvedValue(
      page([mk(1, { direction: 'out', sendState: 'on_bridge', pickedUpAt: '2026-10-07T10:05:00.000Z' })]),
    );
    threadHandlers?.onData({ agentId: 'a1', threadId: 'a1', kind: 'receipts', messageIds: ['m1'] });
    await advance(200);
    const msgs = store.getState().threads.a1.messages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0].pickedUpAt).toBe('2026-10-07T10:05:00.000Z');
  });

  it('drops a stale refetch response', async () => {
    store.getState().openThread('a1');
    await advance(0);
    let releaseFirst: (v: unknown) => void = () => {};
    getThreadQuery
      .mockImplementationOnce(() => new Promise((r) => { releaseFirst = r; }))
      .mockResolvedValueOnce(page([mk(2, { body: 'fresh' })]));
    threadHandlers?.onData({ agentId: 'a1', threadId: 'a1', kind: 'messages', messageIds: [] });
    await advance(200);
    threadHandlers?.onData({ agentId: 'a1', threadId: 'a1', kind: 'messages', messageIds: [] });
    await advance(200);
    releaseFirst(page([mk(1, { body: 'stale' })]));
    await advance(0);
    expect(store.getState().threads.a1.messages.map((m) => m.body)).toEqual(['fresh']);
  });

  it('a pending post is promoted in place when the record arrives, and sorts after every sequenced record before', async () => {
    getThreadQuery.mockResolvedValue(page([mk(1), mk(2), pend(1, { id: 'out1', body: 'hi' })]));
    store.getState().openThread('a1');
    await advance(0);
    expect(store.getState().threads.a1.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'out1']);
    // The relay sequenced it, and another machine's record landed first.
    getThreadQuery.mockResolvedValue(
      page([mk(1), mk(2), mk(3), mk(4, { id: 'out1', body: 'hi', postState: 'posted' })]),
    );
    threadHandlers?.onData({ agentId: 'a1', threadId: 'a1', kind: 'messages', messageIds: ['out1'] });
    await advance(200);
    const t = store.getState().threads.a1;
    expect(t.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'out1']);
    expect(t.messages[3].band).toBe(THREAD_BAND_SEQUENCED);
  });

  it('drops a held message the newest page no longer has (a clear or delete), within the page range', async () => {
    getThreadQuery.mockResolvedValue(page([mk(1), mk(2), mk(3)]));
    store.getState().openThread('a1');
    await advance(0);
    getThreadQuery.mockResolvedValue(page([mk(3)]));
    threadHandlers?.onData({ agentId: 'a1', threadId: 'a1', kind: 'thread', messageIds: [] });
    await advance(200);
    expect(store.getState().threads.a1.messages.map((m) => m.id)).toEqual(['m3']);
    getThreadQuery.mockResolvedValue(page([]));
    threadHandlers?.onData({ agentId: 'a1', threadId: 'a1', kind: 'thread', messageIds: [] });
    await advance(200);
    expect(store.getState().threads.a1.messages).toEqual([]);
    expect(store.getState().threads.a1.hasMore).toBe(false);
  });

  it('loadEarlier prepends with before = the oldest id, keyed by thread', async () => {
    getThreadQuery.mockResolvedValue(page([mk(5), mk(6)], true));
    store.getState().openThread('a1');
    await advance(0);
    getThreadQuery.mockResolvedValue(page([mk(3), mk(4)]));
    await store.getState().loadEarlier('a1');
    expect(getThreadQuery).toHaveBeenLastCalledWith({ threadId: 'a1', before: 'm5', limit: THREAD_PAGE_SIZE });
    const t = store.getState().threads.a1;
    expect(t.messages.map((m) => m.id)).toEqual(['m3', 'm4', 'm5', 'm6']);
    expect(t.hasMore).toBe(false);
  });

  it('a refetch whose hole cannot be read back (nothing older comes) restarts from the newest page (by order key, not clock)', async () => {
    getThreadQuery.mockResolvedValue(page([mk(1), mk(2), mk(3)]));
    store.getState().openThread('a1');
    await advance(0);
    const newer = Array.from({ length: 50 }, (_, i) => mk(10 + i));
    getThreadQuery.mockResolvedValue(page(newer, true));
    threadHandlers?.onData({ agentId: 'a1', threadId: 'a1', kind: 'messages', messageIds: [] });
    await advance(200);
    const t = store.getState().threads.a1;
    expect(t.messages).toHaveLength(50);
    expect(t.messages[0].id).toBe('m10');
    expect(t.hasMore).toBe(true);
  });

  it('more than a page of new messages in one sync: reads back to the newest held, keeping the loaded history', async () => {
    // 60 messages loaded (the newest page and one older page), nothing older left.
    getThreadQuery.mockResolvedValue(page(Array.from({ length: 60 }, (_, i) => mk(1 + i))));
    store.getState().openThread('a1');
    await advance(0);
    expect(store.getState().threads.a1.messages).toHaveLength(60);
    // A thread sync lands 120 new records (seqs 61 to 180): the newest page holds 50 of them.
    getThreadQuery.mockReset();
    getThreadQuery
      .mockResolvedValueOnce(page(Array.from({ length: 50 }, (_, i) => mk(131 + i)), true))
      // The page back reaches into what is held (m51 to m130), so the two join with no hole between them.
      .mockResolvedValueOnce(page(Array.from({ length: 80 }, (_, i) => mk(51 + i)), true));
    threadHandlers?.onData({ agentId: 'a1', threadId: 'a1', kind: 'messages', messageIds: [] });
    await advance(200);
    expect(getThreadQuery.mock.calls.map((c) => c[0])).toEqual([
      { threadId: 'a1', limit: THREAD_PAGE_SIZE },
      { threadId: 'a1', before: 'm131', limit: 200 },
    ]);
    const t = store.getState().threads.a1;
    expect(t.messages.map((m) => m.id)).toEqual(Array.from({ length: 180 }, (_, i) => `m${1 + i}`));
    // What was held already said nothing older is left: that still holds.
    expect(t.hasMore).toBe(false);
  });

  it('reads back at most the render window: past it the cache restarts from the newest 400', async () => {
    getThreadQuery.mockResolvedValue(page([mk(1), mk(2)]));
    store.getState().openThread('a1');
    await advance(0);
    // 500 new records after the two held; every read back returns the next older 200 (or fewer).
    const all = Array.from({ length: 500 }, (_, i) => mk(3 + i));
    getThreadQuery.mockReset();
    getThreadQuery.mockImplementation(async (q: { before?: string; limit: number }) => {
      const end = q.before === undefined ? all.length : all.findIndex((m) => m.id === q.before);
      const start = Math.max(0, end - q.limit);
      return page(all.slice(start, end), start > 0);
    });
    threadHandlers?.onData({ agentId: 'a1', threadId: 'a1', kind: 'messages', messageIds: [] });
    await advance(200);
    expect(getThreadQuery.mock.calls.map((c) => (c[0] as { limit: number }).limit)).toEqual([50, 200, 150]);
    const t = store.getState().threads.a1;
    expect(t.messages).toHaveLength(400);
    expect(t.messages[0].id).toBe('m103');
    expect(t.hasMore).toBe(true);
  });

  it('a held pending post does not read as a newer message when checking for a hole', async () => {
    getThreadQuery.mockResolvedValue(page([mk(1), mk(2), pend(1)]));
    store.getState().openThread('a1');
    await advance(0);
    // Overlapping newest page: no hole, the older held records stay.
    getThreadQuery.mockResolvedValue(page([mk(2), mk(3), pend(1)], true));
    threadHandlers?.onData({ agentId: 'a1', threadId: 'a1', kind: 'messages', messageIds: [] });
    await advance(200);
    expect(store.getState().threads.a1.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'p1']);
  });

  it('a stopped post keeps its place when a refetch brings a newer page that no longer reaches it', async () => {
    const failed = stopped('f1', 2, 'failed');
    getThreadQuery.mockResolvedValue(page([mk(1), mk(2), failed, mk(3)]));
    store.getState().openThread('a1');
    await advance(0);
    expect(store.getState().threads.a1.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'f1', 'm3']);
    // The newest page starts at m3: the stopped post lies before it and is still held, where it was.
    getThreadQuery.mockResolvedValue(page([mk(3), mk(4), mk(5)], true));
    threadHandlers?.onData({ agentId: 'a1', threadId: 'a1', kind: 'messages', messageIds: [] });
    await advance(200);
    const t = store.getState().threads.a1;
    expect(t.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'f1', 'm3', 'm4', 'm5']);
    expect(t.messages[2]).toMatchObject({ band: THREAD_BAND_PENDING, postState: 'failed' });
  });

  it('a post whose outcome is unknown stays between the records around it, before posts still waiting', async () => {
    const unknown = stopped('u1', 1, 'outcome_unknown');
    getThreadQuery.mockResolvedValue(page([pend(1), mk(2), unknown, mk(1)]));
    store.getState().openThread('a1');
    await advance(0);
    expect(store.getState().threads.a1.messages.map((m) => m.id)).toEqual(['m1', 'u1', 'm2', 'p1']);
    // An earlier page arrives: the post keeps its place among the merged records.
    store.setState((s) => ({ threads: { ...s.threads, a1: { ...s.threads.a1, hasMore: true } } }));
    getThreadQuery.mockResolvedValue(page([makeMessage({ id: 'old', band: THREAD_BAND_LEGACY, orderKey: threadOrderKey(THREAD_BAND_LEGACY, 9) })]));
    await store.getState().loadEarlier('a1');
    expect(store.getState().threads.a1.messages.map((m) => m.id)).toEqual(['old', 'm1', 'u1', 'm2', 'p1']);
  });

  it('send posts to the thread, refetches on ok and returns a LocalFailure on a throw', async () => {
    store.getState().openThread('a1');
    await advance(0);
    const calls = getThreadQuery.mock.calls.length;
    const ok = await store.getState().send('a1', 'hi');
    expect(ok).toEqual({ ok: true, messageId: 'm9' });
    expect(sendMutate).toHaveBeenCalledWith({ threadId: 'a1', text: 'hi' });
    await advance(0);
    expect(getThreadQuery.mock.calls.length).toBe(calls + 1);
    sendMutate.mockRejectedValue(new Error('ipc down'));
    const bad = await store.getState().send('a1', 'hi');
    expect(bad).toEqual({ ok: false, error: 'unknown', message: 'ipc down' });
  });

  it('send passes mentions only when given', async () => {
    await store.getState().send('th_g', 'hi @muse', ['a2']);
    expect(sendMutate).toHaveBeenLastCalledWith({ threadId: 'th_g', text: 'hi @muse', mentions: ['a2'] });
  });

  it('resendPost resends by message id and reports a throw as a LocalFailure', async () => {
    expect(await store.getState().resendPost('out1')).toEqual({ ok: true });
    expect(resendMutate).toHaveBeenCalledWith({ messageId: 'out1' });
    resendMutate.mockRejectedValue(new Error('down'));
    expect(await store.getState().resendPost('out1')).toEqual({ ok: false, error: 'unknown', message: 'down' });
  });

  it('markRead zeroes the thread unread count at once and calls the mutation once per thread (debounced)', async () => {
    store.setState({
      agents: [makeAgent({ unreadCount: 3 })],
      threadList: [makeThread({ unreadCount: 3 }), makeThread({ id: 'th_g', kind: 'group', homeAgentId: null, unreadCount: 2 })],
    });
    store.getState().markRead('a1');
    store.getState().markRead('a1');
    expect(store.getState().threadList.map((t) => t.unreadCount)).toEqual([0, 2]);
    // The agent's own count is not part of unread any more: the thread list is the single source.
    expect(store.getState().agents[0].unreadCount).toBe(3);
    store.getState().markRead('th_g');
    await advance(100);
    expect(markReadMutate).not.toHaveBeenCalled();
    await advance(300);
    expect(markReadMutate).toHaveBeenCalledTimes(2);
    expect(markReadMutate).toHaveBeenCalledWith({ threadId: 'a1' });
    expect(markReadMutate).toHaveBeenCalledWith({ threadId: 'th_g' });
  });

  it('a failed markRead re-reads the list', async () => {
    markReadMutate.mockRejectedValue(new Error('x'));
    const before = listThreadsQuery.mock.calls.length;
    store.getState().markRead('a1');
    await advance(400);
    expect(listThreadsQuery.mock.calls.length).toBe(before + 1);
  });
});

describe('compareThreadMessages', () => {
  it('orders by the order key (legacy < sequenced < pending by its band prefix), then id', () => {
    const legacy = makeMessage({ id: 'z', band: THREAD_BAND_LEGACY, orderKey: threadOrderKey(THREAD_BAND_LEGACY, 5) });
    const seq = mk(1);
    const pending = pend(1);
    const sorted = [pending, seq, legacy].sort(compareThreadMessages);
    expect(sorted.map((m) => m.id)).toEqual(['z', 'm1', 'p1']);
  });

  it('a pending post sorts after every sequenced record, and a later-arriving record with a lower seq slots before the ones held', () => {
    const held = [mk(5), mk(9), pend(1)];
    const out = mergeThreadMessages(held, [mk(7)]);
    expect(out.map((m) => m.id)).toEqual(['m5', 'm7', 'm9', 'p1']);
  });

  it('never reads a clock or a seq: a smaller createdAt or seq does not change the order key order', () => {
    const a = mk(1, { createdAt: '2030-01-01T00:00:00.000Z', seq: 99 });
    const b = mk(2, { createdAt: '2020-01-01T00:00:00.000Z', seq: 1 });
    expect(compareThreadMessages(a, b)).toBeLessThan(0);
  });

  it('a stopped post keeps the place it had: after the record it followed, before the next', () => {
    const failed = makeMessage({
      id: 'f1',
      band: THREAD_BAND_PENDING,
      postState: 'failed',
      orderKey: threadOrderKey(THREAD_BAND_SEQUENCED, 5, 1, 3),
    });
    const out = [mk(6), pend(1), failed, mk(5)].sort(compareThreadMessages);
    expect(out.map((m) => m.id)).toEqual(['m5', 'f1', 'm6', 'p1']);
  });

  it('reads the order key, never the band: a failed and an outcome-unknown post as main sends them', () => {
    const failed = stopped('f1', 2, 'failed', 4);
    const unknown = stopped('u1', 2, 'outcome_unknown', 7);
    expect(failed.band).toBe(THREAD_BAND_PENDING);
    const out = [pend(3), mk(3), unknown, mk(2), failed, mk(1)].sort(compareThreadMessages);
    expect(out.map((m) => m.id)).toEqual(['m1', 'm2', 'f1', 'u1', 'm3', 'p3']);
  });

  it('a later-arriving record merges around a stopped post without moving it', () => {
    const out = mergeThreadMessages([mk(1), stopped('f1', 1, 'failed'), mk(4)], [mk(2), mk(3)]);
    expect(out.map((m) => m.id)).toEqual(['m1', 'f1', 'm2', 'm3', 'm4']);
  });

  it('breaks a tie by id', () => {
    const a = makeMessage({ id: 'a', orderKey: 'k' });
    const b = makeMessage({ id: 'b', orderKey: 'k' });
    expect(compareThreadMessages(a, b)).toBeLessThan(0);
    expect(compareThreadMessages(b, a)).toBeGreaterThan(0);
  });
});

describe('mergeThreadMessages', () => {
  it('unions by id with the incoming copy winning', () => {
    const out = mergeThreadMessages([mk(1, { body: 'old' }), mk(3)], [mk(1, { body: 'new' }), mk(2)]);
    expect(out.map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
    expect(out[0].body).toBe('new');
  });
});

describe('reconcileLatestPage', () => {
  it('takes the page as is when nothing is held', () => {
    expect(reconcileLatestPage([], [mk(2), mk(1)], true, false).messages.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(reconcileLatestPage([], [mk(1)], true, false).hasMore).toBe(true);
  });

  it('keeps the older pages held and the held hasMore when the new page overlaps', () => {
    const out = reconcileLatestPage([mk(1), mk(2), mk(3)], [mk(3), mk(4)], true, false);
    expect(out.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4']);
    expect(out.hasMore).toBe(false);
  });

  it('a frozen post older than the newest page survives the refetch, at its place', () => {
    for (const state of ['failed', 'outcome_unknown'] as const) {
      const held = [mk(1), mk(2), stopped('f1', 2, state), mk(3), mk(4)];
      const out = reconcileLatestPage(held, [mk(4), mk(5)], true, false);
      expect(out.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'f1', 'm3', 'm4', 'm5']);
      expect(out.hasMore).toBe(false);
    }
  });

  it('a frozen post inside the page range is taken from the page, and dropped when the page no longer has it', () => {
    const held = [mk(1), mk(2), stopped('f1', 2, 'failed', 1, { body: 'old' }), mk(3)];
    const kept = reconcileLatestPage(held, [mk(2), stopped('f1', 2, 'failed', 1, { body: 'new' }), mk(3)], true, false);
    expect(kept.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'f1', 'm3']);
    expect(kept.messages[2].body).toBe('new');
    // Cleared (a Clear on another machine removed it): within the page range and gone from the page.
    const cleared = reconcileLatestPage(held, [mk(2), mk(3)], true, false);
    expect(cleared.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
  });

  it('a frozen post counts as held history for the hole check, a post still waiting does not', () => {
    // Nothing older than the page is held but a waiting post: no hole to restart from, the page is taken as is.
    const onlyWaiting = reconcileLatestPage([pend(1)], [mk(4), mk(5), pend(1)], true, false);
    expect(onlyWaiting.messages.map((m) => m.id)).toEqual(['m4', 'm5', 'p1']);
    expect(onlyWaiting.hasMore).toBe(true);
    // A frozen post that follows m5 is newer than the page's oldest record: the page overlaps, so it is kept.
    const frozen = stopped('f1', 5, 'failed');
    const overlap = reconcileLatestPage([mk(5), frozen], [mk(5), frozen, mk(6)], true, true);
    expect(overlap.messages.map((m) => m.id)).toEqual(['m5', 'f1', 'm6']);
    expect(overlap.hasMore).toBe(true);
  });

  it('a hole restarts the cache from the page, with a frozen post in it at its place', () => {
    const held = [mk(1), mk(2), stopped('f0', 1, 'failed')];
    const newer = [...Array.from({ length: 5 }, (_, i) => mk(10 + i)), stopped('f1', 11, 'outcome_unknown'), pend(1)];
    const out = reconcileLatestPage(held, newer, true, false);
    expect(out.messages.map((m) => m.id)).toEqual(['m10', 'm11', 'f1', 'm12', 'm13', 'm14', 'p1']);
    expect(out.hasMore).toBe(true);
  });

  it('a page with nothing older is the whole thread, frozen posts in place', () => {
    const out = reconcileLatestPage([mk(1), mk(2)], [mk(1), stopped('f1', 1, 'failed'), mk(2)], false, true);
    expect(out.messages.map((m) => m.id)).toEqual(['m1', 'f1', 'm2']);
    expect(out.hasMore).toBe(false);
  });
});

describe('persistentAgentsStore: mutations', () => {
  beforeEach(start);

  it('switchConnection, cancelSwitch and archiveAgent call their mutations and refresh agents on ok', async () => {
    const before = listAgentsQuery.mock.calls.length;
    await store.getState().switchConnection('a1', { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' });
    expect(switchMutate).toHaveBeenCalledWith({
      agentId: 'a1',
      connection: { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' },
    });
    await store.getState().cancelSwitch('a1');
    expect(cancelSwitchMutate).toHaveBeenCalledWith({ agentId: 'a1' });
    await store.getState().archiveAgent('a1');
    expect(archiveMutate).toHaveBeenCalledWith({ agentId: 'a1' });
    await advance(0);
    expect(listAgentsQuery.mock.calls.length).toBe(before + 3);
  });

  it('renameAgent sends the handle for the agent and refreshes agents and threads on ok, not on a refusal', async () => {
    const before = listAgentsQuery.mock.calls.length;
    expect(await store.getState().renameAgent('a1', { handle: 'fresh' })).toEqual({ ok: true });
    expect(renameAgentMutate).toHaveBeenCalledWith({ agentId: 'a1', handle: 'fresh' });
    await advance(0);
    expect(listAgentsQuery.mock.calls.length).toBe(before + 1);
    renameAgentMutate.mockResolvedValue({ ok: false, error: 'handle_taken', message: 'x', field: 'handle' });
    const res = await store.getState().renameAgent('a1', { handle: 'taken' });
    expect(res).toMatchObject({ ok: false, error: 'handle_taken' });
    await advance(0);
    expect(listAgentsQuery.mock.calls.length).toBe(before + 1);
    renameAgentMutate.mockRejectedValue(new Error('down'));
    expect(await store.getState().renameAgent('a1', { handle: 'x' })).toMatchObject({ ok: false, error: 'unknown', message: 'down' });
  });

  it('renameAgent sends a name alone, or a name and a handle, and refreshes on ok', async () => {
    const before = listAgentsQuery.mock.calls.length;
    expect(await store.getState().renameAgent('a1', { displayName: 'Muse Prime' })).toEqual({ ok: true });
    expect(renameAgentMutate).toHaveBeenLastCalledWith({ agentId: 'a1', displayName: 'Muse Prime' });
    await advance(0);
    expect(listAgentsQuery.mock.calls.length).toBe(before + 1);
    expect(await store.getState().renameAgent('a1', { displayName: 'Scout', handle: 'scout' })).toEqual({ ok: true });
    expect(renameAgentMutate).toHaveBeenLastCalledWith({ agentId: 'a1', displayName: 'Scout', handle: 'scout' });
  });

  it('does not refresh agents when the mutation reports a non-not_found failure', async () => {
    archiveMutate.mockResolvedValue({ ok: false, error: 'invalid', message: 'bad' });
    const before = listAgentsQuery.mock.calls.length;
    const res = await store.getState().archiveAgent('a1');
    expect(res.ok).toBe(false);
    await advance(0);
    expect(listAgentsQuery.mock.calls.length).toBe(before);
  });

  it('refreshes agents when the mutation reports not_found', async () => {
    archiveMutate.mockResolvedValue({ ok: false, error: 'not_found', message: 'gone' });
    const before = listAgentsQuery.mock.calls.length;
    const res = await store.getState().archiveAgent('a1');
    expect(res.ok).toBe(false);
    await advance(0);
    expect(listAgentsQuery.mock.calls.length).toBe(before + 1);
  });
});

describe('persistentAgentsStore: thread mutations', () => {
  beforeEach(start);

  it('each thread mutation calls its procedure with thread ids and refreshes the lists on ok', async () => {
    const lists = (): number => listThreadsQuery.mock.calls.length;
    const before = lists();
    expect(await store.getState().createThread({ memberAgentIds: ['a1'], title: 'Plan' })).toEqual({ ok: true, threadId: 'th_new' });
    expect(createThreadMutate).toHaveBeenCalledWith({ memberAgentIds: ['a1'], title: 'Plan' });
    await store.getState().renameThread('th_new', 'Launch');
    expect(updateThreadMutate).toHaveBeenLastCalledWith({ threadId: 'th_new', title: 'Launch' });
    await store.getState().setTurnLimit('th_new', 4);
    expect(updateThreadMutate).toHaveBeenLastCalledWith({ threadId: 'th_new', turnLimit: 4 });
    await store.getState().deleteThread('th_new');
    expect(deleteThreadMutate).toHaveBeenCalledWith({ threadId: 'th_new' });
    await store.getState().addMember({ threadId: 'th_new', agentId: 'a2', share: 'last20', acknowledgedGroupDisclosureVersion: 1 });
    expect(addMemberMutate).toHaveBeenCalledWith({ threadId: 'th_new', agentId: 'a2', share: 'last20', acknowledgedGroupDisclosureVersion: 1 });
    await store.getState().removeMember({ threadId: 'th_new', agentId: 'a2' });
    expect(removeMemberMutate).toHaveBeenCalledWith({ threadId: 'th_new', agentId: 'a2' });
    await store.getState().continueThread('th_new');
    expect(continueMutate).toHaveBeenCalledWith({ threadId: 'th_new' });
    await store.getState().moveToThread({ messageId: 'm1', threadId: 'th_g', mentions: ['a2'] });
    expect(moveMutate).toHaveBeenCalledWith({ messageId: 'm1', threadId: 'th_g', mentions: ['a2'] });
    await advance(0);
    expect(lists()).toBe(before + 8);
  });

  it('a refused move leaves the lists alone and a throw becomes a LocalFailure', async () => {
    moveMutate.mockResolvedValue({ ok: false, error: 'not_found', message: 'gone' });
    expect(await store.getState().moveToThread({ messageId: 'm1', threadId: 'th_g', mentions: [] })).toEqual({
      ok: false,
      error: 'not_found',
      message: 'gone',
    });
    moveMutate.mockRejectedValue(new Error('ipc down'));
    expect(await store.getState().moveToThread({ messageId: 'm1', threadId: 'th_g', mentions: [] })).toEqual({
      ok: false,
      error: 'unknown',
      message: 'ipc down',
    });
  });

  it('a refused thread mutation leaves the lists alone, and a throw becomes a LocalFailure', async () => {
    deleteThreadMutate.mockResolvedValue({ ok: false, error: 'thread_deleted', message: 'gone' });
    const before = listThreadsQuery.mock.calls.length;
    const res = await store.getState().deleteThread('th_new');
    expect(res).toEqual({ ok: false, error: 'thread_deleted', message: 'gone' });
    await advance(0);
    expect(listThreadsQuery.mock.calls.length).toBe(before);
    continueMutate.mockRejectedValue(new Error('ipc down'));
    expect(await store.getState().continueThread('th_new')).toEqual({ ok: false, error: 'unknown', message: 'ipc down' });
  });
});
