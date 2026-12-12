import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { makeAgent, makeConnection, makeMember, makeStatus, makeThread } from './fixtures';
import type { AgentViewT, ThreadSummaryT } from '../types';

const queries = vi.hoisted(() => ({ calls: [] as string[] }));

vi.mock('../../../trpc/client', () => {
  const spy = (name: string) => vi.fn().mockImplementation(async () => {
    queries.calls.push(name);
    return [];
  });
  return {
    trpc: {
      cyboflow: {
        persistentAgents: {
          status: { query: spy('status') },
          listAgents: { query: spy('listAgents') },
          listThreads: { query: spy('listThreads') },
          markRead: { mutate: spy('markRead') },
        },
      },
    },
  };
});

import { PersistentAgentsRailSection } from '../PersistentAgentsRailSection';
import { SWITCH_WAITING_COPY } from '../ThreadBanner';
import { useNavigationStore } from '../../../stores/navigationStore';
import { usePersistentAgentsStore } from '../../../stores/persistentAgentsStore';

function seed(agents: AgentViewT[], threads: ThreadSummaryT[], status = makeStatus()): void {
  usePersistentAgentsStore.setState({
    agents,
    threadList: threads,
    featureStatus: status,
    agentsStatus: 'ready',
    threadListStatus: 'ready',
  });
}

/** A home thread of an agent with this id (a home thread's id is its agent's id). */
const home = (id: string, over: Partial<ThreadSummaryT> = {}, name = 'My dot'): ThreadSummaryT =>
  makeThread({
    id,
    homeAgentId: id,
    members: [makeMember({ agentId: id, displayName: name })],
    ...over,
  });

const group = (id: string, memberCount: number, over: Partial<ThreadSummaryT> = {}): ThreadSummaryT =>
  makeThread({
    id,
    kind: 'group',
    title: 'Launch plan',
    homeAgentId: null,
    members: Array.from({ length: memberCount }, (_, i) =>
      makeMember({ agentId: `g${i}`, handle: `g${i}`, displayName: `Agent ${i}`, vendor: i % 2 === 0 ? 'openai-dots' : 'meta-muse' }),
    ),
    ...over,
  });

beforeEach(() => {
  queries.calls.length = 0;
  useNavigationStore.setState({ agentsEnvOpen: false, agentsEnvThreadId: null, agentsEnvTab: 'agents' });
  seed([], []);
});

describe('PersistentAgentsRailSection', () => {
  it('renders nothing when the feature is off', () => {
    seed([makeAgent()], [makeThread()], makeStatus({ enabled: false, running: false }));
    const { container } = render(<PersistentAgentsRailSection />);
    expect(container).toBeEmptyDOMElement();
  });

  it('a killed status (enabled, not running) renders nothing', () => {
    seed([makeAgent()], [makeThread()], makeStatus({ enabled: true, killed: true, running: false }));
    const { container } = render(<PersistentAgentsRailSection />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing with zero threads, even with signed-out state and an agent row', () => {
    seed([makeAgent()], []);
    const { container } = render(<PersistentAgentsRailSection />);
    expect(container).toBeEmptyDOMElement();
  });

  it('keeps its aria label', () => {
    seed([makeAgent()], [makeThread()]);
    render(<PersistentAgentsRailSection />);
    expect(screen.getByRole('region', { name: 'Persistent agents' })).toBeInTheDocument();
  });

  it('a home thread row shows the agent: name, kind chip and a health dot', () => {
    seed([makeAgent()], [makeThread()]);
    render(<PersistentAgentsRailSection />);
    const row = screen.getByTestId('rail-thread-row-a1');
    expect(row).toHaveTextContent('My dot');
    expect(row).toHaveTextContent('dots · Bridge');
    expect(row.querySelector('[data-dot]')).not.toBeNull();
    expect(screen.queryByTestId('avatar-stack')).toBeNull();
  });

  it('a home thread row of an agent with a pending switch shows the switch status, not the old connection\'s', () => {
    seed(
      [makeAgent({
        connection: makeConnection({ state: 'revoked' }),
        pendingSwitch: {
          connectionId: 'c2', swapState: 'awaiting_verify', startedAt: '2026-10-07T10:00:00.000Z', waiting: null,
          connection: makeConnection({ id: 'c2', state: 'pending' }),
        },
      })],
      [makeThread()],
    );
    render(<PersistentAgentsRailSection />);
    const dot = screen.getByTestId('rail-thread-row-a1').querySelector('[data-dot]');
    expect(dot?.getAttribute('data-dot')).toBe('hollow');
    expect(dot?.getAttribute('aria-label')).toBe(SWITCH_WAITING_COPY);
  });

  it('a home thread still lists when this computer has no row for its agent yet', () => {
    seed([], [home('a9', {}, 'Far away')]);
    render(<PersistentAgentsRailSection />);
    expect(screen.getByTestId('rail-thread-row-a9')).toHaveTextContent('Far away');
  });

  it('rows are ordered by the newest record, newest first, with the id as the tie-break', () => {
    seed(
      [makeAgent({ id: 'a1' }), makeAgent({ id: 'a2', displayName: 'Two' }), makeAgent({ id: 'a3', displayName: 'Three' })],
      [
        home('a1', { lastRecordAt: '2026-12-01T10:00:00.000Z' }),
        group('th_g', 2, { lastRecordAt: '2026-12-02T10:00:00.000Z' }),
        home('a3', { lastRecordAt: '2026-12-01T10:00:00.000Z' }, 'Three'),
        home('a2', { lastRecordAt: null }, 'Two'),
      ],
    );
    render(<PersistentAgentsRailSection />);
    const ids = screen.getAllByTestId(/^rail-thread-row-/).map((el) => el.getAttribute('data-testid'));
    expect(ids).toEqual(['rail-thread-row-th_g', 'rail-thread-row-a1', 'rail-thread-row-a3', 'rail-thread-row-a2']);
  });

  it('archived threads are not listed', () => {
    seed(
      [makeAgent({ id: 'a1' }), makeAgent({ id: 'a2', displayName: 'Two' })],
      [home('a1'), home('a2', { archived: true }, 'Two')],
    );
    render(<PersistentAgentsRailSection />);
    expect(screen.getByTestId('rail-thread-row-a1')).toBeInTheDocument();
    expect(screen.getAllByTestId(/^rail-thread-row-/)).toHaveLength(1);
  });

  it('a thread deleted elsewhere that still holds a failed post stays reachable: listed, marked, and it opens', () => {
    // Main lists a thread deleted everywhere only while it holds what only this computer has (an unsent post).
    seed([makeAgent({ id: 'a1' })], [home('a1'), group('th_g', 2, { deletedAt: '2026-12-01T10:00:00.000Z' })]);
    render(<PersistentAgentsRailSection />);
    const row = screen.getByTestId('rail-thread-row-th_g');
    expect(row).toHaveTextContent('Launch plan');
    expect(row).toHaveTextContent('Deleted everywhere');
    expect(screen.getByTestId('rail-thread-row-a1')).not.toHaveTextContent('Deleted everywhere');
    fireEvent.click(row);
    expect(useNavigationStore.getState().agentsEnvThreadId).toBe('th_g');
  });

  it('a group thread shows stacked avatars (three, then +N) and its title', () => {
    seed([makeAgent()], [group('th_g', 5)]);
    render(<PersistentAgentsRailSection />);
    const row = screen.getByTestId('rail-thread-row-th_g');
    expect(row).toHaveTextContent('Launch plan');
    expect(row).toHaveTextContent('5 agents');
    const stack = screen.getByTestId('avatar-stack');
    expect(stack.children).toHaveLength(4);
    expect(screen.getByTestId('avatar-stack-more')).toHaveTextContent('+2');
  });

  it('a group of three shows three avatars and no +N', () => {
    seed([], [group('th_g', 3)]);
    render(<PersistentAgentsRailSection />);
    expect(screen.getByTestId('avatar-stack').children).toHaveLength(3);
    expect(screen.queryByTestId('avatar-stack-more')).toBeNull();
  });

  it('an untitled group is named by its members', () => {
    seed([], [group('th_g', 2, { title: null })]);
    render(<PersistentAgentsRailSection />);
    expect(screen.getByTestId('rail-thread-row-th_g')).toHaveTextContent('Agent 0, Agent 1');
  });

  it('the unread badge reads the thread, shows only above zero and caps at 99+', () => {
    seed(
      [makeAgent({ id: 'a1', unreadCount: 7 }), makeAgent({ id: 'a2', displayName: 'Other' })],
      [home('a1', { unreadCount: 0 }), home('a2', { unreadCount: 4 }, 'Other'), group('th_g', 2, { unreadCount: 250 })],
    );
    render(<PersistentAgentsRailSection />);
    // The agent's own count is not read: the thread's is the single source.
    expect(screen.queryByTestId('rail-thread-unread-a1')).toBeNull();
    expect(screen.getByTestId('rail-thread-unread-a2')).toHaveTextContent('4');
    expect(screen.getByTestId('rail-thread-unread-th_g')).toHaveTextContent('99+');
    expect(screen.getByTestId('rail-thread-unread-th_g')).toHaveAttribute('aria-label', '250 unread');
  });

  it("another account's thread is listed and marked", () => {
    seed([makeAgent()], [makeThread({ otherAccount: true })]);
    render(<PersistentAgentsRailSection />);
    expect(screen.getByTestId('rail-thread-row-a1')).toHaveTextContent('Other account');
  });

  it('a thread a server restore left behind is marked as not in your account', () => {
    seed([makeAgent()], [group('th_g', 2, { notInAccount: true }), makeThread()]);
    render(<PersistentAgentsRailSection />);
    expect(screen.getByTestId('rail-thread-row-th_g')).toHaveTextContent('Not in your account');
    expect(screen.getByTestId('rail-thread-row-a1')).not.toHaveTextContent('Not in your account');
  });

  it('clicking a row opens the pane on that thread', () => {
    seed([makeAgent()], [group('th_g', 2)]);
    useNavigationStore.setState({ agentsEnvTab: 'environments' });
    render(<PersistentAgentsRailSection />);
    fireEvent.click(screen.getByTestId('rail-thread-row-th_g'));
    const s = useNavigationStore.getState();
    expect(s.agentsEnvOpen).toBe(true);
    expect(s.agentsEnvThreadId).toBe('th_g');
    expect(s.agentsEnvTab).toBe('agents');
  });

  it('clicking a home thread selects it by the thread id, which is the agent id', () => {
    seed([makeAgent()], [makeThread()]);
    render(<PersistentAgentsRailSection />);
    fireEvent.click(screen.getByTestId('rail-thread-row-a1'));
    expect(useNavigationStore.getState().agentsEnvThreadId).toBe('a1');
  });

  it('aria-current marks the selected row only while the pane is open', () => {
    seed([makeAgent({ id: 'a1' }), makeAgent({ id: 'a2', displayName: 'Other' })], [home('a1'), home('a2', {}, 'Other')]);
    const { rerender } = render(<PersistentAgentsRailSection />);
    expect(screen.getByTestId('rail-thread-row-a1')).not.toHaveAttribute('aria-current');
    useNavigationStore.setState({ agentsEnvOpen: true, agentsEnvThreadId: 'a1' });
    rerender(<PersistentAgentsRailSection />);
    expect(screen.getByTestId('rail-thread-row-a1')).toHaveAttribute('aria-current', 'true');
    expect(screen.getByTestId('rail-thread-row-a2')).not.toHaveAttribute('aria-current');
    useNavigationStore.setState({ agentsEnvOpen: false });
    rerender(<PersistentAgentsRailSection />);
    expect(screen.getByTestId('rail-thread-row-a1')).not.toHaveAttribute('aria-current');
  });

  it('an 80-character name renders in full at 320px with no clamp or truncate class', () => {
    const name = 'W'.repeat(80);
    seed([makeAgent({ displayName: name })], [makeThread({ members: [makeMember({ displayName: name })] })]);
    render(
      <div style={{ width: '320px' }}>
        <PersistentAgentsRailSection />
      </div>,
    );
    const el = screen.getByTitle(name);
    expect(el).toHaveTextContent(name);
    expect(el.className).not.toMatch(/line-clamp|truncate/);
  });

  it('rendering calls no tRPC function', () => {
    seed([makeAgent({ connection: makeConnection() })], [makeThread(), group('th_g', 2)]);
    render(<PersistentAgentsRailSection />);
    expect(queries.calls).toEqual([]);
  });

  it('the section hides once the last thread is gone', () => {
    seed([makeAgent()], [makeThread()]);
    const { container } = render(<PersistentAgentsRailSection />);
    expect(screen.getByTestId('rail-persistent-agents')).toBeInTheDocument();
    act(() => {
      usePersistentAgentsStore.setState({ threadList: [] });
    });
    expect(container.querySelector('[data-testid="rail-persistent-agents"]')).toBeNull();
  });

  it('the section hides once the last agent is archived: its own thread comes back archived and leaves the rail', () => {
    seed([makeAgent()], [makeThread()]);
    const { container } = render(<PersistentAgentsRailSection />);
    expect(screen.getByTestId('rail-thread-row-a1')).toBeInTheDocument();
    // What main answers after the archive: the agent is out of the list and its home thread is marked archived.
    act(() => {
      usePersistentAgentsStore.setState({ agents: [], threadList: [makeThread({ archived: true })] });
    });
    expect(container.querySelector('[data-testid="rail-persistent-agents"]')).toBeNull();
  });

  it("archiving one agent leaves the rail with the other agents' threads", () => {
    seed([makeAgent({ id: 'a1' }), makeAgent({ id: 'a2', displayName: 'Two' })], [home('a1'), home('a2', {}, 'Two')]);
    render(<PersistentAgentsRailSection />);
    act(() => {
      usePersistentAgentsStore.setState({
        agents: [makeAgent({ id: 'a2', displayName: 'Two' })],
        threadList: [home('a1', { archived: true }), home('a2', {}, 'Two')],
      });
    });
    expect(screen.queryByTestId('rail-thread-row-a1')).toBeNull();
    expect(screen.getByTestId('rail-thread-row-a2')).toHaveTextContent('Two');
  });
});
