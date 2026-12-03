import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { makeAgent, makeStatus, makeHostsStatus, makeLocalHost, makeThread } from './fixtures';

let unlockMutate: ReturnType<typeof vi.fn>;
let listAgentsQuery: ReturnType<typeof vi.fn>;
let listThreadsQuery: ReturnType<typeof vi.fn>;

vi.mock('../../../trpc/client', () => ({
  trpc: {
    cyboflow: {
      cloud: {
        status: { query: vi.fn().mockResolvedValue({ available: false }) },
        onCloudChanged: { subscribe: vi.fn().mockReturnValue({ unsubscribe: vi.fn() }) },
        unlock: { get mutate() { return unlockMutate; } },
      },
      hosts: {
        status: { query: vi.fn().mockResolvedValue({ available: true, enabled: true, killed: false, scheduleKilled: false, running: true }) },
        list: { query: vi.fn().mockResolvedValue([]) },
        onHostsChanged: { subscribe: vi.fn().mockReturnValue({ unsubscribe: vi.fn() }) },
        onPreflightProgress: { subscribe: vi.fn().mockReturnValue({ unsubscribe: vi.fn() }) },
      },
      persistentAgents: {
        status: { query: vi.fn().mockResolvedValue({ devBuild: true, configEnabled: true, enabled: true, killed: false, running: true, bridgeDisabled: false }) },
        listConnectors: { query: vi.fn().mockResolvedValue([]) },
        listAgents: { get query() { return listAgentsQuery; } },
        listThreads: { get query() { return listThreadsQuery; } },
        noteThreadOpen: { mutate: vi.fn().mockResolvedValue({ ok: true }) },
        getThread: { query: vi.fn().mockResolvedValue({ agentId: 'a1', messages: [], hasMore: false }) },
        markRead: { mutate: vi.fn().mockResolvedValue({ unread: 0 }) },
        onThreadEvent: { subscribe: vi.fn().mockReturnValue({ unsubscribe: vi.fn() }) },
        onAgentsChanged: { subscribe: vi.fn().mockReturnValue({ unsubscribe: vi.fn() }) },
      },
    },
  },
}));

import { AgentsEnvironmentsView } from '../AgentsEnvironmentsView';
import { useNavigationStore } from '../../../stores/navigationStore';
import { usePersistentAgentsStore } from '../../../stores/persistentAgentsStore';
import { useHostsStore } from '../../../stores/hostsStore';

function seed(
  agents: ReturnType<typeof makeAgent>[],
  status: 'ready' | 'loading' = 'ready',
  threads: ReturnType<typeof makeThread>[] = [],
): void {
  usePersistentAgentsStore.setState({
    agents,
    agentsStatus: status,
    threadList: threads,
    threadListStatus: status,
    featureStatus: makeStatus(),
    threads: {},
    connectors: [],
  });
}

let teardown: (() => void) | null = null;

afterEach(() => {
  teardown?.();
  teardown = null;
});

beforeEach(() => {
  listAgentsQuery = vi.fn().mockResolvedValue([]);
  listThreadsQuery = vi.fn().mockResolvedValue([]);
  unlockMutate = vi.fn().mockResolvedValue({ available: false });
  localStorage.clear();
  useNavigationStore.setState({ agentsEnvOpen: true, agentsEnvTab: 'agents', agentsEnvThreadId: null });
  seed([]);
});

describe('AgentsEnvironmentsView', () => {
  it('the Agents tab is selected by default and Environments swaps in the Environments tab', () => {
    useHostsStore.setState({ featureStatus: makeHostsStatus(), hosts: [makeLocalHost()], hostsStatus: 'ready' });
    render(<AgentsEnvironmentsView />);
    expect(screen.getByTestId('agents-env-tab-agents')).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByTestId('agents-env-tab-environments'));
    expect(screen.getByTestId('environments-tab')).toBeInTheDocument();
    expect(screen.getByTestId('environment-card-local')).toBeInTheDocument();
    expect(screen.getByTestId('agents-env-tab-environments')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('agents-empty')).toBeNull();
  });

  it('New thread shows in the header once an agent exists, and from a card opens the dialog with that agent checked', async () => {
    render(<AgentsEnvironmentsView />);
    expect(screen.queryByTestId('agents-new-thread-button')).toBeNull();
    act(() => {
      seed([makeAgent({ id: 'a1' }), makeAgent({ id: 'a2', handle: 'muse', displayName: 'Muse' })], 'ready', [makeThread()]);
    });
    expect(await screen.findByTestId('agents-new-thread-button')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('agents-new-thread-button'));
    expect(screen.getByTestId('new-thread-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('new-thread-member-a1')).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('new-thread-dialog')).toBeNull());
    fireEvent.click(screen.getAllByTestId('agent-new-thread')[1]);
    expect(screen.getByTestId('new-thread-member-a2')).toBeChecked();
  });

  it('the empty state shows a Connect CTA that opens the dialog', async () => {
    render(<AgentsEnvironmentsView />);
    expect(screen.getByTestId('agents-empty')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('agents-empty-connect'));
    expect(await screen.findByTestId('connect-agent-dialog')).toBeInTheDocument();
  });

  it('the header Connect button opens the dialog too, and only on the card list', () => {
    render(<AgentsEnvironmentsView />);
    expect(screen.getByTestId('agents-connect-button')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('agents-env-tab-environments'));
    expect(screen.queryByTestId('agents-connect-button')).toBeNull();
  });

  it('the Environments tab shows Add environment (not Connect) and opens the dialog', async () => {
    useHostsStore.setState({ featureStatus: makeHostsStatus(), hosts: [makeLocalHost()], hostsStatus: 'ready' });
    useNavigationStore.setState({ agentsEnvTab: 'environments' });
    render(<AgentsEnvironmentsView />);
    expect(screen.queryByTestId('agents-connect-button')).toBeNull();
    fireEvent.click(screen.getByTestId('environments-add-button'));
    expect(await screen.findByTestId('add-environment-dialog')).toBeInTheDocument();
  });

  it('hides Add environment while Environments is off', () => {
    useHostsStore.setState({ featureStatus: makeHostsStatus({ running: false, enabled: false }) });
    useNavigationStore.setState({ agentsEnvTab: 'environments' });
    render(<AgentsEnvironmentsView />);
    expect(screen.queryByTestId('environments-add-button')).toBeNull();
    expect(screen.getByTestId('environments-off')).toBeInTheDocument();
  });

  it('a selected thread renders, and All agents goes back', async () => {
    listAgentsQuery.mockResolvedValue([makeAgent()]);
    listThreadsQuery.mockResolvedValue([makeThread()]);
    seed([makeAgent()], 'ready', [makeThread()]);
    useNavigationStore.setState({ agentsEnvThreadId: 'a1' });
    teardown = usePersistentAgentsStore.getState().init();
    render(<AgentsEnvironmentsView />);
    expect(await screen.findByTestId('persistent-agent-thread')).toBeInTheDocument();
    // The thread owns the pane: no pane title, no tab strip.
    expect(screen.queryByText('Agents & Environments')).toBeNull();
    expect(screen.queryByRole('tablist')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'All agents' }));
    expect(useNavigationStore.getState().agentsEnvThreadId).toBeNull();
    expect(screen.getByRole('tablist')).toBeInTheDocument();
  });

  it('Open thread on an agent card selects that agent\'s home thread', async () => {
    listAgentsQuery.mockResolvedValue([makeAgent()]);
    listThreadsQuery.mockResolvedValue([makeThread()]);
    seed([makeAgent()], 'ready', [makeThread()]);
    teardown = usePersistentAgentsStore.getState().init();
    render(<AgentsEnvironmentsView />);
    fireEvent.click(await screen.findByTestId('agent-open-thread'));
    expect(useNavigationStore.getState().agentsEnvThreadId).toBe('a1');
    expect(await screen.findByTestId('persistent-agent-thread')).toBeInTheDocument();
  });

  it('a thread with several agents opens too, selected by its own id', async () => {
    const group = makeThread({ id: 'th_g', kind: 'group', title: 'Launch plan', homeAgentId: null });
    listAgentsQuery.mockResolvedValue([makeAgent()]);
    listThreadsQuery.mockResolvedValue([group]);
    seed([makeAgent()], 'ready', [group]);
    useNavigationStore.setState({ agentsEnvThreadId: 'th_g' });
    teardown = usePersistentAgentsStore.getState().init();
    render(<AgentsEnvironmentsView />);
    expect(await screen.findByTestId('persistent-agent-thread')).toBeInTheDocument();
    expect(useNavigationStore.getState().agentsEnvThreadId).toBe('th_g');
  });

  it('switching threads from the rail starts the next thread with an empty composer and its own view', async () => {
    const home = makeThread();
    const group = makeThread({ id: 'th_g', kind: 'group', title: 'Launch plan', homeAgentId: null });
    listAgentsQuery.mockResolvedValue([makeAgent()]);
    listThreadsQuery.mockResolvedValue([home, group]);
    seed([makeAgent()], 'ready', [home, group]);
    useNavigationStore.setState({ agentsEnvThreadId: 'a1' });
    teardown = usePersistentAgentsStore.getState().init();
    render(<AgentsEnvironmentsView />);
    const first = await screen.findByTestId('persistent-agent-thread');
    fireEvent.change(screen.getByTestId('thread-composer-input'), { target: { value: 'a private note for a1' } });
    expect(screen.getByTestId('thread-composer-input')).toHaveValue('a private note for a1');
    act(() => {
      useNavigationStore.setState({ agentsEnvThreadId: 'th_g' });
    });
    await waitFor(() => expect(screen.getByTestId('persistent-agent-thread')).not.toBe(first));
    expect(screen.getByTestId('thread-composer-input')).toHaveValue('');
  });

  it('another account\'s agent still opens its home thread, read-only, saying it belongs to another account', async () => {
    const other = makeThread({ otherAccount: true });
    listAgentsQuery.mockResolvedValue([makeAgent()]);
    listThreadsQuery.mockResolvedValue([other]);
    seed([makeAgent()], 'ready', [other]);
    teardown = usePersistentAgentsStore.getState().init();
    render(<AgentsEnvironmentsView />);
    fireEvent.click(await screen.findByTestId('agent-open-thread'));
    expect(await screen.findByTestId('persistent-agent-thread')).toBeInTheDocument();
    expect(useNavigationStore.getState().agentsEnvThreadId).toBe('a1');
    expect(screen.getByTestId('thread-notice-other_account')).toHaveTextContent('another cyboflow cloud account');
    expect(screen.getByTestId('thread-composer-input')).toBeDisabled();
    expect(screen.getByPlaceholderText('Another account')).toBeInTheDocument();
  });

  it('an agent whose thread the list has not caught up with yet: reads the list again, then opens it', async () => {
    listAgentsQuery.mockResolvedValue([makeAgent()]);
    listThreadsQuery.mockResolvedValue([makeThread()]);
    teardown = usePersistentAgentsStore.getState().init();
    // The list held when the agent is selected does not have its thread yet (connected a moment ago).
    seed([makeAgent()], 'ready', []);
    useNavigationStore.setState({ agentsEnvThreadId: 'a1' });
    render(<AgentsEnvironmentsView />);
    expect(screen.getByLabelText('Loading agent')).toBeInTheDocument();
    expect(await screen.findByTestId('persistent-agent-thread')).toBeInTheDocument();
    expect(useNavigationStore.getState().agentsEnvThreadId).toBe('a1');
  });

  it('an agent whose thread a fresh read of the list still does not have is not opened', async () => {
    listAgentsQuery.mockResolvedValue([makeAgent()]);
    listThreadsQuery.mockResolvedValue([]);
    teardown = usePersistentAgentsStore.getState().init();
    seed([makeAgent()], 'ready', []);
    const before = listThreadsQuery.mock.calls.length;
    useNavigationStore.setState({ agentsEnvThreadId: 'a1' });
    render(<AgentsEnvironmentsView />);
    await waitFor(() => expect(useNavigationStore.getState().agentsEnvThreadId).toBeNull());
    expect(listThreadsQuery.mock.calls.length).toBeGreaterThan(before);
    expect(screen.queryByTestId('persistent-agent-thread')).toBeNull();
    expect(screen.getByTestId('agent-open-thread')).toBeInTheDocument();
  });

  it('an unknown selected thread is cleared once the thread list is ready', async () => {
    useNavigationStore.setState({ agentsEnvThreadId: 'gone' });
    render(<AgentsEnvironmentsView />);
    await waitFor(() => expect(useNavigationStore.getState().agentsEnvThreadId).toBeNull());
  });

  it('an unknown selected thread is kept while the thread list is still loading', () => {
    seed([], 'loading');
    useNavigationStore.setState({ agentsEnvThreadId: 'later' });
    render(<AgentsEnvironmentsView />);
    expect(useNavigationStore.getState().agentsEnvThreadId).toBe('later');
    expect(screen.getByLabelText('Loading agent')).toBeInTheDocument();
  });

  it('ArrowRight on the tablist switches the tab', () => {
    render(<AgentsEnvironmentsView />);
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowRight' });
    expect(useNavigationStore.getState().agentsEnvTab).toBe('environments');
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowLeft' });
    expect(useNavigationStore.getState().agentsEnvTab).toBe('agents');
  });

  it('opening the pane calls cloud.unlock once, as an implicit (non-retry) unlock', async () => {
    const { rerender } = render(<AgentsEnvironmentsView />);
    await waitFor(() => expect(unlockMutate).toHaveBeenCalledTimes(1));
    expect(unlockMutate).toHaveBeenCalledWith({ explicitRetry: false });
    rerender(<AgentsEnvironmentsView />);
    fireEvent.click(screen.getByTestId('agents-env-tab-environments'));
    expect(unlockMutate).toHaveBeenCalledTimes(1);
  });

  it('calls cloud.unlock once even under StrictMode double effects', async () => {
    render(
      <React.StrictMode>
        <AgentsEnvironmentsView />
      </React.StrictMode>,
    );
    await waitFor(() => expect(unlockMutate).toHaveBeenCalledTimes(1));
  });

  it('a rejecting unlock never surfaces', async () => {
    unlockMutate = vi.fn().mockRejectedValue(new Error('no cloud'));
    render(<AgentsEnvironmentsView />);
    await waitFor(() => expect(unlockMutate).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('agents-env-view')).toBeInTheDocument();
  });
});
