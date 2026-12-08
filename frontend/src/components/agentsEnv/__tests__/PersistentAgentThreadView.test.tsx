import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import {
  THREAD_BAND_LEGACY,
  THREAD_BAND_PENDING,
  THREAD_BAND_SEQUENCED,
  threadOrderKey,
} from '../../../../../shared/types/persistentAgents';
import { makeAgent, makeConnection, makeMember, makeMessage, makeThread } from './fixtures';
import type { ThreadEvent, ThreadSummaryT } from '../types';

let getThreadQuery: ReturnType<typeof vi.fn>;
let listThreadsQuery: ReturnType<typeof vi.fn>;
let markReadMutate: ReturnType<typeof vi.fn>;
let sendMutate: ReturnType<typeof vi.fn>;
let resendMutate: ReturnType<typeof vi.fn>;
let dismissMutate: ReturnType<typeof vi.fn>;
let threadSubscribe: ReturnType<typeof vi.fn>;
let threadUnsub: ReturnType<typeof vi.fn>;
let listAgentsQuery: ReturnType<typeof vi.fn>;
let loadOlderMutate: ReturnType<typeof vi.fn>;
let threadHandlers: { onData: (e: ThreadEvent) => void } | null;

vi.mock('../../../trpc/client', () => ({
  trpc: {
    cyboflow: {
      persistentAgents: {
        status: { query: vi.fn().mockResolvedValue({ devBuild: true, configEnabled: true, enabled: true, killed: false, running: true, bridgeDisabled: false, threadsDisabled: false }) },
        listAgents: { get query() { return listAgentsQuery; } },
        listThreads: { get query() { return listThreadsQuery; } },
        getThread: { get query() { return getThreadQuery; } },
        loadOlder: { get mutate() { return loadOlderMutate; } },
        noteThreadOpen: { mutate: vi.fn().mockResolvedValue({ ok: true }) },
        markRead: { get mutate() { return markReadMutate; } },
        send: { get mutate() { return sendMutate; } },
        resendPost: { get mutate() { return resendMutate; } },
        dismissDeletedThread: { get mutate() { return dismissMutate; } },
        onAgentsChanged: { subscribe: vi.fn().mockReturnValue({ unsubscribe: vi.fn() }) },
        onThreadEvent: { get subscribe() { return threadSubscribe; } },
      },
      cloud: { openDevicesPage: { mutate: vi.fn() } },
    },
  },
}));

import { PersistentAgentThreadView } from '../PersistentAgentThreadView';
import { usePersistentAgentsStore } from '../../../stores/persistentAgentsStore';

/** A sequenced record from the agent at seq i (distinct order keys: the view shows them in this order). */
const mk = (i: number, over: Parameters<typeof makeMessage>[0] = {}) =>
  makeMessage({
    id: `m${i}`,
    createdAt: new Date(Date.UTC(2026, 9, 7, 10, 0, i)).toISOString(),
    body: `body ${i}`,
    band: THREAD_BAND_SEQUENCED,
    seq: i,
    epoch: 1,
    orderKey: threadOrderKey(THREAD_BAND_SEQUENCED, i, 1),
    ...over,
  });
const mine = (i: number, over: Parameters<typeof makeMessage>[0] = {}) =>
  mk(i, {
    direction: 'out',
    author: 'user',
    sendState: 'on_bridge',
    sender: { kind: 'user', agentId: null, handle: null, displayName: null },
    ...over,
  });
const page = (messages: ReturnType<typeof makeMessage>[], over: Record<string, unknown> = {}) => ({
  agentId: 'a1',
  threadId: 'a1',
  messages,
  hasMore: false,
  earlierNotKept: false,
  ...over,
});

let teardown: (() => void) | null = null;

beforeEach(() => {
  threadHandlers = null;
  threadUnsub = vi.fn();
  getThreadQuery = vi.fn().mockResolvedValue(page([mk(1)]));
  markReadMutate = vi.fn().mockResolvedValue({ unread: 0 });
  sendMutate = vi.fn().mockResolvedValue({ ok: true, messageId: 'x' });
  resendMutate = vi.fn().mockResolvedValue({ ok: true });
  dismissMutate = vi.fn().mockResolvedValue({ ok: true });
  loadOlderMutate = vi.fn().mockResolvedValue({ outcome: 'loaded', added: 0, hasMore: false, earlierNotKept: false });
  listAgentsQuery = vi.fn().mockResolvedValue([makeAgent({ unreadCount: 2 })]);
  listThreadsQuery = vi.fn().mockResolvedValue([makeThread({ unreadCount: 2 })]);
  threadSubscribe = vi.fn().mockImplementation((_i: { threadId: string }, h: { onData: (e: ThreadEvent) => void }) => {
    threadHandlers = h;
    return { unsubscribe: threadUnsub };
  });
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  usePersistentAgentsStore.setState({
    featureStatus: null, agents: [], agentsStatus: 'idle', threadList: [], threadListStatus: 'idle', threads: {}, connectors: null,
  });
});

afterEach(() => {
  teardown?.();
  teardown = null;
});

async function mount(threadId = 'a1'): Promise<ReturnType<typeof render>> {
  teardown = usePersistentAgentsStore.getState().init();
  await waitFor(() => {
    expect(usePersistentAgentsStore.getState().agents.length).toBeGreaterThan(0);
    expect(usePersistentAgentsStore.getState().threadListStatus).toBe('ready');
  });
  return render(<PersistentAgentThreadView threadId={threadId} onBack={vi.fn()} onOpenPairing={vi.fn()} onReconnect={vi.fn()} />);
}

/** Seed a thread with another set of members (agents a1 and a2 exist). */
function listThreads(...threads: ThreadSummaryT[]): void {
  listThreadsQuery.mockResolvedValue(threads);
  listAgentsQuery.mockResolvedValue([makeAgent(), makeAgent({ id: 'a2', handle: 'muse', displayName: 'Muse' })]);
}

describe('PersistentAgentThreadView', () => {
  it('mounting opens the thread subscription by thread id and seeds the thread; unmounting closes it', async () => {
    const { unmount } = await mount();
    expect(threadSubscribe).toHaveBeenCalledTimes(1);
    expect(threadSubscribe.mock.calls[0][0]).toEqual({ threadId: 'a1' });
    await waitFor(() => expect(getThreadQuery).toHaveBeenCalledWith({ threadId: 'a1', limit: 50 }));
    unmount();
    expect(threadUnsub).toHaveBeenCalledTimes(1);
  });

  it('marks read on mount and again for a new record from someone other than the user, but not for the user\'s own post', async () => {
    await mount();
    await waitFor(() => expect(markReadMutate).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(markReadMutate).toHaveBeenCalledWith({ threadId: 'a1' });

    // the user's own post
    getThreadQuery.mockResolvedValue(page([mk(1), mine(2)]));
    act(() => threadHandlers?.onData({ agentId: 'a1', threadId: 'a1', kind: 'messages', messageIds: ['m2'] }));
    await screen.findByText('body 2');
    await new Promise((r) => setTimeout(r, 450));
    expect(markReadMutate).toHaveBeenCalledTimes(1);

    // a new record from the agent
    getThreadQuery.mockResolvedValue(page([mk(1), mine(2), mk(3)]));
    act(() => threadHandlers?.onData({ agentId: 'a1', threadId: 'a1', kind: 'messages', messageIds: ['m3'] }));
    await screen.findByText('body 3');
    await waitFor(() => expect(markReadMutate).toHaveBeenCalledTimes(2), { timeout: 2000 });
  });

  it('Load earlier is offered when hasMore and pages with before = the oldest id', async () => {
    getThreadQuery.mockResolvedValue(page([mk(5), mk(6)], { hasMore: true }));
    await mount();
    const btn = await screen.findByTestId('thread-load-earlier');
    getThreadQuery.mockResolvedValue(page([mk(3), mk(4)]));
    fireEvent.click(btn);
    await waitFor(() => expect(getThreadQuery).toHaveBeenLastCalledWith({ threadId: 'a1', before: 'm5', limit: 50 }));
    await screen.findByText('body 3');
    expect(screen.queryByTestId('thread-load-earlier')).toBeNull();
  });

  it('a log region renders the messages in the order of their order keys', async () => {
    getThreadQuery.mockResolvedValue(page([mk(3), mk(1), mk(2)]));
    await mount();
    const log = await screen.findByRole('log');
    await screen.findByText('body 3');
    const order = Array.from(log.querySelectorAll('p')).map((p) => p.textContent);
    expect(order).toEqual(['body 1', 'body 2', 'body 3']);
  });

  it('a pending post shows after every sequenced record', async () => {
    getThreadQuery.mockResolvedValue(
      page([
        mine(0, { id: 'pend', body: 'pending body', band: THREAD_BAND_PENDING, seq: null, epoch: null, orderKey: threadOrderKey(THREAD_BAND_PENDING, 1), postState: 'pending' }),
        mk(1),
        mk(2),
      ]),
    );
    await mount();
    const log = await screen.findByRole('log');
    await screen.findByText('pending body');
    expect(Array.from(log.querySelectorAll('p')).map((p) => p.textContent)).toEqual(['body 1', 'body 2', 'pending body']);
  });

  it('shows the empty state for a Bridge agent with no messages', async () => {
    getThreadQuery.mockResolvedValue(page([]));
    await mount();
    expect(await screen.findByTestId('thread-empty')).toHaveTextContent(
      'No messages yet. Say hello — it reaches My dot the next time it checks in.',
    );
  });

  describe("an agent's own join record", () => {
    const joined = (i: number, agentId: string, threadId = 'a1') =>
      mk(i, {
        id: `join-${agentId}`,
        threadId,
        direction: 'in',
        author: 'relay',
        kind: 'system',
        body: '',
        sender: { kind: 'system', agentId: null, handle: null, displayName: null },
        systemCode: 'member_joined',
        system: { code: 'member_joined', agentId, shareLast: 0 },
      });

    it('is left out of the agent\'s own thread: with nothing else the thread reads as empty, with messages only they show', async () => {
      getThreadQuery.mockResolvedValue(page([joined(1, 'a1')]));
      const { unmount } = await mount();
      expect(await screen.findByTestId('thread-empty')).toHaveTextContent('No messages yet.');
      expect(screen.queryByText(/joined the thread/)).toBeNull();
      expect(screen.queryByTestId('message-join-a1')).toBeNull();
      unmount();
      teardown?.();
      teardown = null;

      usePersistentAgentsStore.setState({ threads: {}, threadList: [], threadListStatus: 'idle', agents: [], agentsStatus: 'idle' });
      getThreadQuery.mockResolvedValue(page([joined(1, 'a1'), mk(2)]));
      await mount();
      expect(await screen.findByText('body 2')).toBeInTheDocument();
      expect(screen.queryByTestId('thread-empty')).toBeNull();
      expect(screen.queryByText(/joined the thread/)).toBeNull();
      expect(screen.getByTestId('persistent-agent-thread').querySelectorAll('[data-message-id]')).toHaveLength(1);
    });

    it('in a group thread every member\'s join line is shown', async () => {
      listThreads(
        makeThread({
          id: 'th_g',
          kind: 'group',
          title: 'Launch plan',
          homeAgentId: null,
          members: [makeMember(), makeMember({ agentId: 'a2', handle: 'muse', displayName: 'Muse', vendor: 'meta-muse' })],
        }),
      );
      getThreadQuery.mockResolvedValue(
        page([joined(1, 'a1', 'th_g'), joined(2, 'a2', 'th_g'), mk(3, { threadId: 'th_g' })], { threadId: 'th_g', agentId: 'th_g' }),
      );
      await mount('th_g');
      expect(await screen.findByTestId('message-join-a1')).toHaveTextContent('My dot joined the thread');
      expect(screen.getByTestId('message-join-a2')).toHaveTextContent('Muse joined the thread');
      expect(screen.getByText('body 3')).toBeInTheDocument();
    });
  });

  it('a message from before the upgrade that could not be read shows the note the bind left in its place', async () => {
    const note = 'A message from before the upgrade could not be read and was left out.';
    getThreadQuery.mockResolvedValue(
      page([
        mk(1, {
          id: 'legacy-note',
          direction: 'in',
          author: 'relay',
          kind: 'system',
          body: note,
          sender: { kind: 'system', agentId: null, handle: null, displayName: null },
          systemCode: 'legacy_note',
          system: { code: 'legacy_note' },
        }),
        mk(2),
      ]),
    );
    await mount();
    expect(await screen.findByTestId('message-legacy-note')).toHaveTextContent(note);
    expect(screen.getByText('body 2')).toBeInTheDocument();
  });

  it('shows an alert with Retry when the first load fails', async () => {
    getThreadQuery.mockRejectedValue(new Error('boom'));
    await mount();
    expect(await screen.findByRole('alert')).toHaveTextContent('boom');
    getThreadQuery.mockResolvedValue(page([mk(1)]));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('body 1');
  });

  it('a one-member thread renders as a conversation with that agent: its header, connection line and composer', async () => {
    await mount();
    await screen.findByText('body 1');
    expect(screen.getByRole('button', { name: 'All agents' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'My dot' })).toBeInTheDocument();
    expect(screen.getByTestId('thread-connection-line')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Message My dot…')).toBeEnabled();
    expect(screen.queryByTestId('thread-title-header')).toBeNull();
    expect(screen.queryByTestId('thread-group-readonly')).toBeNull();
    expect(screen.queryByTestId(/^thread-notice-/)).toBeNull();
  });

  it('sending posts to the thread id', async () => {
    await mount();
    fireEvent.change(await screen.findByTestId('thread-composer-input'), { target: { value: 'hello there' } });
    fireEvent.click(screen.getByTestId('thread-send'));
    await waitFor(() => expect(sendMutate).toHaveBeenCalledWith({ threadId: 'a1', text: 'hello there' }));
  });

  it('a paused group thread shows the strip between the banner and the log, and not in an agent\'s own thread', async () => {
    listThreads(
      makeThread({
        id: 'th_g',
        kind: 'group',
        title: 'Launch plan',
        homeAgentId: null,
        members: [makeMember(), makeMember({ agentId: 'a2', handle: 'muse', displayName: 'Muse', vendor: 'meta-muse' })],
        round: { round: 2, autoUsed: 6, limit: 6, paused: true, heldCount: 1 },
      }),
    );
    getThreadQuery.mockResolvedValue(page([mk(1, { threadId: 'th_g' })], { threadId: 'th_g', agentId: 'th_g' }));
    await mount('th_g');
    expect(await screen.findByTestId('thread-paused-strip')).toHaveTextContent('Paused after 6 agent turns');
    expect(screen.getByTestId('thread-continue')).toBeInTheDocument();
  });

  it('the thread menu\'s Add member… opens the add dialog for that thread', async () => {
    listThreads(
      makeThread({
        id: 'th_g',
        kind: 'group',
        title: 'Launch plan',
        homeAgentId: null,
        members: [makeMember(), makeMember({ agentId: 'a2', handle: 'muse', displayName: 'Muse', vendor: 'meta-muse' })],
      }),
    );
    getThreadQuery.mockResolvedValue(page([mk(1, { threadId: 'th_g' })], { threadId: 'th_g', agentId: 'th_g' }));
    await mount('th_g');
    fireEvent.click(await screen.findByTestId('thread-menu'));
    fireEvent.click(await screen.findByText('Add member…'));
    expect(await screen.findByTestId('add-member-dialog')).toBeInTheDocument();
  });

  it('Move to thread… on an agent\'s private message opens the picker with the groups it named', async () => {
    const groupT = makeThread({
      id: 'th_g',
      kind: 'group',
      title: 'Launch plan',
      homeAgentId: null,
      members: [makeMember(), makeMember({ agentId: 'a2', handle: 'muse', displayName: 'Muse', vendor: 'meta-muse' })],
    });
    listThreadsQuery.mockResolvedValue([makeThread(), groupT]);
    listAgentsQuery.mockResolvedValue([makeAgent(), makeAgent({ id: 'a2', handle: 'muse', displayName: 'Muse' })]);
    getThreadQuery.mockResolvedValue(page([mk(1, { moveTargetThreadIds: ['th_g'] })]));
    await mount();
    fireEvent.click(await screen.findByTestId('move-to-thread-m1'));
    expect(await screen.findByTestId('move-to-thread-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('move-target-th_g')).toBeChecked();
  });

  it('a digest row links to the held message it released', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    getThreadQuery.mockResolvedValue(
      page([
        mk(1),
        mk(2, {
          id: 'dg',
          direction: 'in',
          author: 'relay',
          kind: 'system',
          body: '',
          sender: { kind: 'system', agentId: null, handle: null, displayName: null },
          systemCode: 'digest',
          system: { code: 'digest', reason: 'continue', round: 2, recordIds: ['rec_1'], forAgentId: null, part: 1, parts: 1 },
          digest: { reason: 'continue', round: 2, recordIds: ['rec_1'], messageIds: ['m1'], forAgentId: null, part: 1, parts: 1, label: '1 held message released' },
        }),
      ]),
    );
    await mount();
    expect(await screen.findByTestId('message-dg')).toHaveTextContent('1 held message released');
    fireEvent.click(screen.getByTestId('digest-show-dg'));
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
  });

  it('a post in a group thread carries the agents it names, and none when it names nobody', async () => {
    listThreads(
      makeThread({
        id: 'th_g',
        kind: 'group',
        title: 'Launch plan',
        homeAgentId: null,
        members: [makeMember(), makeMember({ agentId: 'a2', handle: 'muse', displayName: 'Muse', vendor: 'meta-muse' })],
      }),
    );
    getThreadQuery.mockResolvedValue(page([mk(1, { threadId: 'th_g' })], { threadId: 'th_g', agentId: 'th_g' }));
    await mount('th_g');
    const input = (await screen.findByTestId('thread-composer-input')) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'over to you @muse now' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(sendMutate).toHaveBeenCalledWith({ threadId: 'th_g', text: 'over to you @muse now', mentions: ['a2'] }),
    );
    fireEvent.change(input, { target: { value: 'hello everyone' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(sendMutate).toHaveBeenLastCalledWith({ threadId: 'th_g', text: 'hello everyone' }));
  });

  it('Resend on a failed post resends it by message id; a refusal is shown', async () => {
    getThreadQuery.mockResolvedValue(
      page([mk(1), mine(2, { id: 'bad', body: 'lost', postState: 'failed', lastError: 'This thread was deleted.', deliveries: [] })]),
    );
    await mount();
    expect(await screen.findByTestId('receipt-bad')).toHaveTextContent('Not sent');
    expect(screen.getByTestId('receipt-detail-bad')).toHaveTextContent('This thread was deleted.');
    resendMutate.mockResolvedValue({ ok: false, error: 'not_signed_in', message: 'Sign in to cyboflow cloud to do this.' });
    fireEvent.click(screen.getByTestId('resend-bad'));
    await waitFor(() => expect(resendMutate).toHaveBeenCalledWith({ messageId: 'bad' }));
    expect(await screen.findByTestId('thread-resend-error')).toHaveTextContent('Sign in to cyboflow cloud');
  });

  it('an outcome-unknown post shows Resend and the explanation', async () => {
    getThreadQuery.mockResolvedValue(page([mine(1, { id: 'ou', postState: 'outcome_unknown', deliveries: [] })]));
    await mount();
    expect(await screen.findByTestId('receipt-ou')).toHaveTextContent('Outcome unknown');
    fireEvent.click(screen.getByTestId('resend-ou'));
    await waitFor(() => expect(resendMutate).toHaveBeenCalledWith({ messageId: 'ou' }));
    expect(screen.queryByTestId('thread-resend-error')).toBeNull();
  });

  it('a pending post says why it waits while threads are paused', async () => {
    getThreadQuery.mockResolvedValue(
      page(
        [mine(1, { id: 'wait', band: THREAD_BAND_PENDING, orderKey: threadOrderKey(THREAD_BAND_PENDING, 1), postState: 'pending', seq: null, epoch: null, deliveries: [] })],
        { status: 'paused' },
      ),
    );
    await mount();
    expect(await screen.findByTestId('receipt-wait')).toHaveTextContent('Waiting · threads paused');
  });

  it('renders nothing for a thread the list does not have', async () => {
    const { container } = await mount('nope');
    expect(container).toBeEmptyDOMElement();
  });

  it('a thread with several agents shows its title and members, reads, and has no composer yet', async () => {
    listThreads(
      makeThread({
        id: 'th_g',
        kind: 'group',
        title: 'Launch plan',
        homeAgentId: null,
        members: [makeMember(), makeMember({ agentId: 'a2', handle: 'muse', displayName: 'Muse', vendor: 'meta-muse' })],
      }),
    );
    getThreadQuery.mockResolvedValue(page([mk(1, { threadId: 'th_g' })], { threadId: 'th_g', agentId: 'th_g' }));
    await mount('th_g');
    expect(await screen.findByRole('heading', { name: 'Launch plan' })).toBeInTheDocument();
    const roster = screen.getByTestId('thread-roster');
    expect(roster).toHaveTextContent('My dot');
    expect(roster).toHaveTextContent('Muse');
    expect(roster.querySelectorAll('[data-dot]')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'All agents' })).toBeInTheDocument();
    await screen.findByText('body 1');
    expect(screen.queryByTestId('thread-group-readonly')).toBeNull();
    expect(screen.getByTestId('thread-composer-input')).toHaveAttribute('placeholder', 'Message Launch plan…');
    expect(threadSubscribe.mock.calls[0][0]).toEqual({ threadId: 'th_g' });
  });

  it('a thread with several agents shows one banner line for the members that need attention', async () => {
    listThreads(
      makeThread({
        id: 'th_g',
        kind: 'group',
        title: 'Launch plan',
        homeAgentId: null,
        members: [makeMember(), makeMember({ agentId: 'a2', handle: 'muse', displayName: 'Muse', vendor: 'meta-muse' })],
      }),
    );
    listAgentsQuery.mockResolvedValue([
      makeAgent({ connection: makeConnection({ state: 'revoked' }) }),
      makeAgent({ id: 'a2', handle: 'muse', displayName: 'Muse' }),
    ]);
    getThreadQuery.mockResolvedValue(page([mk(1, { threadId: 'th_g' })], { threadId: 'th_g', agentId: 'th_g' }));
    await mount('th_g');
    expect(await screen.findByTestId('thread-banner-summary')).toHaveTextContent('1 member needs attention');
  });

  describe('history', () => {
    const run = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => mk(from + i));
    const countBubbles = (log: HTMLElement): number => log.querySelectorAll('[data-message-id]').length;

    it('asks for a first page of 50, then pages back from the oldest held id by button', async () => {
      getThreadQuery.mockResolvedValue(page(run(51, 100), { hasMore: true }));
      await mount();
      await screen.findByText('body 100');
      expect(getThreadQuery).toHaveBeenCalledWith({ threadId: 'a1', limit: 50 });
      getThreadQuery.mockResolvedValue(page(run(1, 50)));
      fireEvent.click(screen.getByTestId('thread-load-earlier'));
      await waitFor(() => expect(getThreadQuery).toHaveBeenLastCalledWith({ threadId: 'a1', before: 'm51', limit: 50 }));
      await screen.findByText('body 1');
      expect(screen.queryByTestId('thread-load-earlier')).toBeNull();
    });

    it('scrolling to the top pages back without pressing the button', async () => {
      getThreadQuery.mockResolvedValue(page([mk(5), mk(6)], { hasMore: true }));
      await mount();
      const log = await screen.findByRole('log');
      await screen.findByText('body 6');
      getThreadQuery.mockResolvedValue(page([mk(3), mk(4)]));
      log.scrollTop = 0;
      fireEvent.scroll(log);
      await screen.findByText('body 3');
      expect(getThreadQuery).toHaveBeenLastCalledWith({ threadId: 'a1', before: 'm5', limit: 50 });
    });

    it('asks cyboflow cloud for older messages when this computer holds none', async () => {
      getThreadQuery.mockResolvedValue(page([mk(5), mk(6)], { hasMore: true }));
      await mount();
      const btn = await screen.findByTestId('thread-load-earlier');
      // First read-back finds nothing older locally, the second (after the pull) finds the page.
      getThreadQuery
        .mockResolvedValueOnce(page([], { hasMore: true }))
        .mockResolvedValueOnce(page([mk(3), mk(4)]));
      fireEvent.click(btn);
      await screen.findByText('body 3');
      expect(loadOlderMutate).toHaveBeenCalledWith({ threadId: 'a1' });
    });

    it('paging back over pre-cut-over rows loads the records not fetched yet first, never stepping over them', async () => {
      const legacy = (i: number) =>
        makeMessage({
          id: `old${i}`, body: `old ${i}`, band: THREAD_BAND_LEGACY, seq: null, epoch: null, recordId: null,
          orderKey: threadOrderKey(THREAD_BAND_LEGACY, i),
        });
      // This computer holds records 71 and 72 and two pre-cut-over rows; records 1 to 70 are still on cyboflow cloud.
      getThreadQuery.mockResolvedValue(page([mk(71), mk(72)], { hasMore: true }));
      await mount();
      await screen.findByText('body 72');
      // Main stops the page before the pre-cut-over rows (an empty page) while older records remain to fetch; the
      // view then asks for them, and reads back the records, not the rows below them.
      getThreadQuery.mockReset();
      getThreadQuery
        .mockResolvedValueOnce(page([], { hasMore: true }))
        .mockResolvedValueOnce(page(run(21, 70), { hasMore: true }));
      fireEvent.click(screen.getByTestId('thread-load-earlier'));
      await screen.findByText('body 21');
      expect(loadOlderMutate).toHaveBeenCalledWith({ threadId: 'a1' });
      expect(getThreadQuery.mock.calls.map((c) => (c[0] as { before?: string }).before)).toEqual(['m71', 'm71']);
      const ids = (): Array<string | undefined> =>
        [...screen.getByRole('log').querySelectorAll<HTMLElement>('[data-message-id]')].map((el) => el.dataset.messageId);
      expect(ids()).toEqual(run(21, 72).map((m) => m.id));

      // Nothing older is left on cyboflow cloud: the next page reaches the pre-cut-over rows, below every record.
      getThreadQuery.mockResolvedValueOnce(page([legacy(1), legacy(2), ...run(1, 20)], { hasMore: false }));
      fireEvent.click(screen.getByTestId('thread-load-earlier'));
      await screen.findByText('old 1');
      expect(ids()).toEqual(['old1', 'old2', ...run(1, 72).map((m) => m.id)]);
    });

    it('threads paused: says older messages load when threads resume; scrolling up stops asking until the button', async () => {
      getThreadQuery.mockResolvedValue(page([mk(5), mk(6)], { hasMore: true }));
      await mount();
      const log = await screen.findByRole('log');
      await screen.findByText('body 6');
      getThreadQuery.mockResolvedValue(page([], { hasMore: true }));
      loadOlderMutate.mockResolvedValue({ outcome: 'paused', added: 0, hasMore: true, earlierNotKept: false });
      fireEvent.click(screen.getByTestId('thread-load-earlier'));
      expect(await screen.findByTestId('thread-load-earlier-error')).toHaveTextContent('Earlier messages load when threads resume.');
      expect(loadOlderMutate).toHaveBeenCalledTimes(1);
      // The thread itself still reads: no thread-wide error.
      expect(screen.getByText('body 5')).toBeInTheDocument();

      // Scrolling to the top again does not ask again on its own.
      const reads = getThreadQuery.mock.calls.length;
      log.scrollTop = 0;
      fireEvent.scroll(log);
      fireEvent.scroll(log);
      await new Promise((r) => setTimeout(r, 50));
      expect(getThreadQuery.mock.calls.length).toBe(reads);
      expect(loadOlderMutate).toHaveBeenCalledTimes(1);

      // The button tries again, and the notice clears while it does.
      let finish: (v: unknown) => void = () => {};
      loadOlderMutate.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
      fireEvent.click(screen.getByTestId('thread-load-earlier'));
      await waitFor(() => expect(loadOlderMutate).toHaveBeenCalledTimes(2));
      expect(screen.queryByTestId('thread-load-earlier-error')).toBeNull();
      getThreadQuery.mockResolvedValue(page([mk(3), mk(4)]));
      await act(async () => finish({ outcome: 'loaded', added: 2, hasMore: false, earlierNotKept: false }));
      await screen.findByText('body 3');
      expect(screen.queryByTestId('thread-load-earlier-error')).toBeNull();
    });

    it('a failed load says so near the button and does not retry on scroll', async () => {
      getThreadQuery.mockResolvedValue(page([mk(5), mk(6)], { hasMore: true }));
      await mount();
      const log = await screen.findByRole('log');
      await screen.findByText('body 6');
      getThreadQuery.mockResolvedValue(page([], { hasMore: true }));
      loadOlderMutate.mockResolvedValue({ outcome: 'failed', added: 0, hasMore: true, earlierNotKept: false });
      log.scrollTop = 0;
      fireEvent.scroll(log);
      expect(await screen.findByTestId('thread-load-earlier-error')).toHaveTextContent('Could not load earlier messages.');
      fireEvent.scroll(log);
      await new Promise((r) => setTimeout(r, 50));
      expect(loadOlderMutate).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('a change of the thread status lets scrolling up try again', async () => {
      getThreadQuery.mockResolvedValue(page([mk(5), mk(6)], { hasMore: true, status: 'paused' }));
      await mount();
      const log = await screen.findByRole('log');
      await screen.findByText('body 6');
      getThreadQuery.mockResolvedValue(page([], { hasMore: true, status: 'paused' }));
      loadOlderMutate.mockResolvedValue({ outcome: 'paused', added: 0, hasMore: true, earlierNotKept: false });
      fireEvent.click(screen.getByTestId('thread-load-earlier'));
      await screen.findByTestId('thread-load-earlier-error');

      // Threads resume: the newest page says ready.
      getThreadQuery.mockResolvedValue(page([mk(5), mk(6)], { hasMore: true, status: 'ready' }));
      act(() => threadHandlers?.onData({ agentId: 'a1', threadId: 'a1', kind: 'messages', messageIds: [] }));
      await waitFor(() => expect(screen.queryByTestId('thread-load-earlier-error')).toBeNull());
      getThreadQuery.mockResolvedValue(page([mk(3), mk(4)]));
      log.scrollTop = 0;
      fireEvent.scroll(log);
      await screen.findByText('body 3');
    });

    it('renders at most 400 messages of 1000 loaded', async () => {
      getThreadQuery.mockResolvedValue(page(run(951, 1000), { hasMore: true }));
      await mount();
      await screen.findByText('body 1000');
      // Fill the store with 1000 held messages (as if paged in), then let the view follow.
      act(() => {
        usePersistentAgentsStore.setState((st) => ({
          threads: { ...st.threads, a1: { ...st.threads.a1, messages: run(1, 1000), hasMore: false } },
        }));
      });
      const log = screen.getByRole('log');
      await waitFor(() => expect(countBubbles(log)).toBe(400));
      expect(screen.queryByText('body 600')).toBeNull();
      expect(screen.getByText('body 601')).toBeInTheDocument();
      expect(screen.getByText('body 1000')).toBeInTheDocument();
      expect(screen.queryByTestId('thread-jump-latest')).toBeNull();
    });

    it('revealing held messages above the window enters history mode; Jump to latest counts newer ones and returns', async () => {
      getThreadQuery.mockResolvedValue(page(run(951, 1000), { hasMore: true }));
      await mount();
      await screen.findByText('body 1000');
      act(() => {
        usePersistentAgentsStore.setState((st) => ({
          threads: { ...st.threads, a1: { ...st.threads.a1, messages: run(1, 1000), hasMore: false } },
        }));
      });
      const log = screen.getByRole('log');
      await waitFor(() => expect(countBubbles(log)).toBe(400));
      fireEvent.click(screen.getByTestId('thread-load-earlier'));
      // The window moved up by one page of 50: it holds 551..950, so 50 newer messages are off screen.
      await screen.findByText('body 551');
      expect(countBubbles(log)).toBe(400);
      expect(screen.queryByText('body 951')).toBeNull();
      const jump = screen.getByTestId('thread-jump-latest');
      expect(jump).toHaveTextContent('50 newer');

      // New arrivals do not move the window; the count grows.
      act(() => {
        usePersistentAgentsStore.setState((st) => ({
          threads: { ...st.threads, a1: { ...st.threads.a1, messages: run(1, 1010) } },
        }));
      });
      await waitFor(() => expect(screen.getByTestId('thread-jump-latest')).toHaveTextContent('60 newer'));
      expect(screen.getByText('body 551')).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('thread-jump-latest'));
      await screen.findByText('body 1010');
      expect(screen.queryByTestId('thread-jump-latest')).toBeNull();
      expect(countBubbles(log)).toBe(400);
      expect(screen.queryByText('body 551')).toBeNull();
    });

    it('a sync of more than a page of new messages keeps the loaded messages and the reader\'s place in them', async () => {
      getThreadQuery.mockResolvedValue(page(run(951, 1000), { hasMore: true }));
      await mount();
      await screen.findByText('body 1000');
      act(() => {
        usePersistentAgentsStore.setState((st) => ({
          threads: { ...st.threads, a1: { ...st.threads.a1, messages: run(1, 1000), hasMore: false } },
        }));
      });
      const log = screen.getByRole('log');
      await waitFor(() => expect(countBubbles(log)).toBe(400));
      fireEvent.click(screen.getByTestId('thread-load-earlier'));
      await screen.findByText('body 551');
      const firstShown = (): string | undefined => log.querySelector<HTMLElement>('[data-message-id]')?.dataset.messageId;
      expect(firstShown()).toBe('m551');

      // 120 records land in one thread sync: the newest page holds 50 of them, the store reads back over the rest.
      const all = run(1, 1120);
      getThreadQuery.mockImplementation(async (q: { before?: string; limit: number }) => {
        const end = q.before === undefined ? all.length : all.findIndex((m) => m.id === q.before);
        const start = Math.max(0, end - q.limit);
        return page(all.slice(start, end), { hasMore: start > 0 });
      });
      act(() => threadHandlers?.onData({ agentId: 'a1', threadId: 'a1', kind: 'messages', messageIds: [] }));
      await waitFor(() => expect(screen.getByTestId('thread-jump-latest')).toHaveTextContent('170 newer'));
      expect(usePersistentAgentsStore.getState().threads.a1.messages).toHaveLength(1120);
      expect(usePersistentAgentsStore.getState().threads.a1.hasMore).toBe(false);
      // The reader is still where they were: the same first message, the same window.
      expect(firstShown()).toBe('m551');
      expect(countBubbles(log)).toBe(400);
      expect(screen.queryByTestId('thread-load-earlier')).not.toBeNull();
    });

    it('draws explicit rows for deleted, expired and unreadable ranges', async () => {
      getThreadQuery.mockResolvedValue(
        page([mk(1), mk(6), mk(10), mk(14)], {
          gaps: [
            { fromSeq: 2, toSeq: 5, reason: 'deleted' },
            { fromSeq: 7, toSeq: 9, reason: 'expired' },
            { fromSeq: 11, toSeq: 13, reason: 'unreadable' },
          ],
        }),
      );
      await mount();
      await screen.findByText('body 14');
      const rows = screen.getAllByTestId('thread-gap-row');
      expect(rows.map((r) => r.textContent)).toEqual([
        '4 messages deleted',
        '3 messages expired and were not kept',
        '3 messages could not be read',
      ]);
      expect(rows.map((r) => r.getAttribute('data-gap-reason'))).toEqual(['deleted', 'expired', 'unreadable']);
    });

    it('a gap below the loaded messages is not drawn above them while older messages are still to load', async () => {
      getThreadQuery.mockResolvedValue(page([mk(161), mk(162)], { hasMore: true, gaps: [{ fromSeq: 1, toSeq: 10, reason: 'expired' }] }));
      await mount();
      await screen.findByText('body 162');
      // Messages 11..160 lie between the gap and the first loaded message: the gap row waits until they are loaded.
      expect(screen.queryByTestId('thread-gap-row')).toBeNull();
    });

    it('shows the not-kept note only when the account says so and nothing older can be loaded', async () => {
      getThreadQuery.mockResolvedValue(page([mk(5)], { earlierNotKept: true }));
      const first = await mount();
      expect(await screen.findByTestId('thread-earlier-not-kept')).toHaveTextContent(
        'Earlier messages were not kept in your account. They may be on the machine that wrote them.',
      );
      first.unmount();
      teardown?.();
      usePersistentAgentsStore.setState({ threads: {} });
      getThreadQuery.mockResolvedValue(page([mk(5)], { earlierNotKept: false }));
      await mount();
      await screen.findByText('body 5');
      expect(screen.queryByTestId('thread-earlier-not-kept')).toBeNull();
    });

    it('does not show the note while older messages can still be loaded', async () => {
      getThreadQuery.mockResolvedValue(page([mk(5)], { earlierNotKept: true, hasMore: true }));
      await mount();
      await screen.findByText('body 5');
      expect(screen.queryByTestId('thread-earlier-not-kept')).toBeNull();
    });
  });

  describe('thread notices', () => {
    it('paused: says so, and what is written waits (the composer stays on)', async () => {
      getThreadQuery.mockResolvedValue(page([mk(1)], { status: 'paused' }));
      await mount();
      expect(await screen.findByTestId('thread-notice-paused')).toHaveTextContent('Threads are paused');
      expect(screen.getByTestId('thread-composer-input')).toBeEnabled();
    });

    it('no account signed in: says so, and the composer stays on', async () => {
      getThreadQuery.mockResolvedValue(page([mk(1)], { status: 'not_signed_in' }));
      await mount();
      expect(await screen.findByTestId('thread-notice-not_signed_in')).toHaveTextContent('Sign in to cyboflow cloud');
      expect(screen.getByTestId('thread-composer-input')).toBeEnabled();
    });

    it('another account: read-only, composer off with a short reason', async () => {
      listThreadsQuery.mockResolvedValue([makeThread({ otherAccount: true })]);
      await mount();
      expect(await screen.findByTestId('thread-notice-other_account')).toHaveTextContent('another cyboflow cloud account');
      expect(screen.getByTestId('thread-composer-input')).toBeDisabled();
      expect(screen.getByPlaceholderText('Another account')).toBeInTheDocument();
    });

    it('deleted everywhere and deleting: composer off', async () => {
      listThreadsQuery.mockResolvedValue([makeThread({ deletedAt: '2026-12-01T10:00:00.000Z' })]);
      const first = await mount();
      expect(await screen.findByTestId('thread-notice-deleted')).toHaveTextContent('deleted everywhere');
      expect(screen.getByPlaceholderText('Thread deleted')).toBeDisabled();
      first.unmount();
      usePersistentAgentsStore.setState({ threadList: [makeThread({ deleting: true })] });
      render(<PersistentAgentThreadView threadId="a1" onBack={vi.fn()} onOpenPairing={vi.fn()} onReconnect={vi.fn()} />);
      expect(await screen.findByTestId('thread-notice-deleting')).toBeInTheDocument();
      expect(screen.getByPlaceholderText('Deleting thread')).toBeDisabled();
    });

    it('a clear issued here shows while it runs, leaves the composer on, and goes once the list says it finished', async () => {
      listThreadsQuery.mockResolvedValue([makeThread({ deleteStatus: { action: 'clear', state: 'pending', reason: null } })]);
      await mount();
      expect(await screen.findByTestId('thread-notice-delete_pending')).toHaveTextContent('Clearing this thread on every computer…');
      expect(screen.getByTestId('thread-composer-input')).toBeEnabled();
      act(() => usePersistentAgentsStore.setState({ threadList: [makeThread({ deleteStatus: null })] }));
      await waitFor(() => expect(screen.queryByTestId('thread-notice-delete_pending')).toBeNull());
    });

    it('a clear cyboflow cloud refused says nothing was cleared', async () => {
      listThreadsQuery.mockResolvedValue([
        makeThread({ deleteStatus: { action: 'clear', state: 'refused', reason: 'cyboflow cloud refused it. Nothing was deleted.' } }),
      ]);
      await mount();
      expect(await screen.findByTestId('thread-notice-delete_refused')).toHaveTextContent(
        'cyboflow cloud refused the clear. Nothing was cleared.',
      );
    });

    it('a thread deleted everywhere that still holds an unsent post shows it with its reason, and Dismiss drops it', async () => {
      listThreadsQuery.mockResolvedValue([makeThread({ deletedAt: '2026-12-01T10:00:00.000Z' })]);
      getThreadQuery.mockResolvedValue(page([
        mine(1, { band: THREAD_BAND_PENDING, seq: null, epoch: null, postState: 'failed', lastError: 'This thread was deleted on another computer.', body: 'my unsent words' }),
      ]));
      teardown = usePersistentAgentsStore.getState().init();
      await waitFor(() => expect(usePersistentAgentsStore.getState().threadListStatus).toBe('ready'));
      const onBack = vi.fn();
      render(<PersistentAgentThreadView threadId="a1" onBack={onBack} onOpenPairing={vi.fn()} onReconnect={vi.fn()} />);
      expect(await screen.findByText('my unsent words')).toBeInTheDocument();
      expect(screen.getByText('This thread was deleted on another computer.')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('thread-dismiss-deleted'));
      await waitFor(() => expect(dismissMutate).toHaveBeenCalledWith({ threadId: 'a1' }));
      await waitFor(() => expect(onBack).toHaveBeenCalled());
    });

    it('not in your account (kept after a server restore): informs, the composer stays on', async () => {
      listThreadsQuery.mockResolvedValue([makeThread({ notInAccount: true })]);
      await mount();
      expect(await screen.findByTestId('thread-notice-not_in_account')).toHaveTextContent('no longer in your account');
      expect(screen.getByTestId('thread-composer-input')).toBeEnabled();
    });

    it('archived: composer off', async () => {
      listThreadsQuery.mockResolvedValue([makeThread({ archived: true })]);
      await mount();
      expect(await screen.findByTestId('thread-notice-archived')).toBeInTheDocument();
      expect(screen.getByPlaceholderText('Agent archived')).toBeDisabled();
    });

    it("an archived agent's own thread says the agent is archived, not that the thread has several agents", async () => {
      // The agents list leaves an archived agent out, so this computer has no agent to write to.
      listAgentsQuery.mockResolvedValue([makeAgent({ id: 'a2', handle: 'muse', displayName: 'Muse' })]);
      listThreadsQuery.mockResolvedValue([makeThread({ archived: true })]);
      await mount();
      expect(await screen.findByTestId('thread-notice-archived')).toHaveTextContent('This agent is archived');
      expect(screen.getByTestId('thread-home-readonly')).toHaveTextContent('This agent is archived, so nothing can be sent to it.');
      expect(screen.queryByTestId('thread-group-readonly')).toBeNull();
      expect(screen.queryByTestId('thread-composer-input')).toBeNull();
    });

    it('an agent this computer has not picked up yet: its thread reads, and says why it cannot be written to', async () => {
      listAgentsQuery.mockResolvedValue([makeAgent({ id: 'a2', handle: 'muse', displayName: 'Muse' })]);
      listThreadsQuery.mockResolvedValue([makeThread()]);
      await mount();
      await screen.findByText('body 1');
      expect(screen.getByTestId('thread-home-readonly')).toHaveTextContent('This agent is not on this computer yet.');
      expect(screen.queryByTestId('thread-group-readonly')).toBeNull();
    });
  });
});
