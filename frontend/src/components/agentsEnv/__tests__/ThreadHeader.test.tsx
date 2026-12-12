import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { cmaDescriptor, makeAgent, makeConnection, makeMember, makeThread } from './fixtures';
import type { AgentViewT, ThreadSummaryT } from '../types';

let controlMutate: ReturnType<typeof vi.fn>;
let renameMutate: ReturnType<typeof vi.fn>;
let deleteMutate: ReturnType<typeof vi.fn>;
let removeMutate: ReturnType<typeof vi.fn>;
let listAgentsQuery: ReturnType<typeof vi.fn>;
let listThreadsQuery: ReturnType<typeof vi.fn>;

vi.mock('../../../trpc/client', () => ({
  trpc: {
    cyboflow: {
      persistentAgents: {
        control: { get mutate() { return controlMutate; } },
        updateThread: { get mutate() { return renameMutate; } },
        deleteThread: { get mutate() { return deleteMutate; } },
        removeThreadMember: { get mutate() { return removeMutate; } },
        listAgents: { get query() { return listAgentsQuery; } },
        listThreads: { get query() { return listThreadsQuery; } },
      },
      cloud: { openDevicesPage: { mutate: vi.fn() } },
    },
  },
}));

import { ThreadHeader } from '../ThreadHeader';
import { SWITCH_WAITING_COPY } from '../ThreadBanner';

const props = () => ({ onBack: vi.fn(), onOpenPairing: vi.fn(), onReconnect: vi.fn() });

/** The home thread of one agent: the header the one-agent tests have always been about. */
function Header({
  agent,
  ...rest
}: { agent: AgentViewT; onBack: () => void; onOpenPairing: (id: string) => void; onReconnect: (id: string) => void }): React.JSX.Element {
  const member = makeMember({ agentId: agent.id, handle: agent.handle, displayName: agent.displayName, vendor: agent.vendor });
  return (
    <ThreadHeader
      thread={makeThread({ id: agent.id, homeAgentId: agent.id, members: [member] })}
      members={[{ member, agent }]}
      {...rest}
    />
  );
}

beforeEach(() => {
  controlMutate = vi.fn().mockResolvedValue({ ok: true });
  renameMutate = vi.fn().mockResolvedValue({ ok: true });
  deleteMutate = vi.fn().mockResolvedValue({ ok: true, opId: 'del:1', action: 'delete', state: 'pending' });
  removeMutate = vi.fn().mockResolvedValue({ ok: true });
  listAgentsQuery = vi.fn().mockResolvedValue([]);
  listThreadsQuery = vi.fn().mockResolvedValue([]);
});

describe('ThreadHeader', () => {
  it('the connection line shows the derived health copy', () => {
    const lastSeenAt = new Date(Date.now() - 5 * 60_000).toISOString();
    render(<Header agent={makeAgent({ connection: makeConnection({ lastSeenAt }) })} {...props()} />);
    expect(screen.getByTestId('thread-connection-line')).toHaveTextContent('Connected via cyboflow Bridge · last seen 5m ago');
  });

  it('no connection reads Not connected', () => {
    render(<Header agent={makeAgent({ connection: null })} {...props()} />);
    expect(screen.getByTestId('thread-connection-line')).toHaveTextContent('Not connected');
  });

  it('every chip is present for a bridge connection and none truncates', () => {
    render(<Header agent={makeAgent()} {...props()} />);
    const chips = screen.getByTestId('thread-chips');
    expect(chips.children.length).toBe(8);
    for (const el of Array.from(chips.children)) expect(el.className).not.toContain('truncate');
  });

  it('Stop is hidden when the descriptor declares no control', () => {
    render(<Header agent={makeAgent()} {...props()} />);
    expect(screen.queryByTestId('thread-stop')).toBeNull();
  });

  it('Stop reads (not confirmed) until observed, then plain Stop; click interrupts', async () => {
    const agent = makeAgent({
      connection: makeConnection({ capabilities: { descriptor: cmaDescriptor, descriptorVersion: 1, observed: {} } }),
    });
    const { rerender } = render(<Header agent={agent} {...props()} />);
    expect(screen.getByTestId('thread-stop')).toHaveTextContent('Stop (not confirmed)');
    fireEvent.click(screen.getByTestId('thread-stop'));
    await waitFor(() => expect(controlMutate).toHaveBeenCalledWith({ agentId: 'a1', verb: 'interrupt' }));
    rerender(
      <Header
        agent={makeAgent({
          connection: makeConnection({
            capabilities: { descriptor: cmaDescriptor, descriptorVersion: 1, observed: { control: '2026-10-07T10:00:00.000Z' } },
          }),
        })}
        {...props()}
      />,
    );
    expect(screen.getByTestId('thread-stop')).toHaveTextContent(/^Stop$/);
  });

  it('a failed stop shows why', async () => {
    controlMutate.mockResolvedValue({ ok: false, error: 'control_not_supported', message: 'x' });
    const agent = makeAgent({
      connection: makeConnection({ capabilities: { descriptor: cmaDescriptor, descriptorVersion: 1, observed: {} } }),
    });
    render(<Header agent={agent} {...props()} />);
    fireEvent.click(screen.getByTestId('thread-stop'));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't stop it: This agent can't be stopped from cyboflow.");
  });

  it('Pairing details for a bridge connection that is not revoked', () => {
    const p = props();
    const { rerender } = render(<Header agent={makeAgent({ connection: makeConnection({ state: 'pending' }) })} {...p} />);
    fireEvent.click(screen.getByTestId('thread-pairing-details'));
    expect(p.onOpenPairing).toHaveBeenCalledWith('a1');
    rerender(<Header agent={makeAgent()} {...p} />);
    expect(screen.getByTestId('thread-pairing-details')).toBeInTheDocument();
    rerender(<Header agent={makeAgent({ connection: makeConnection({ state: 'revoked' }) })} {...p} />);
    expect(screen.queryByTestId('thread-pairing-details')).toBeNull();
  });

  it('Reconnect… for a revoked Bridge connection; archiving lives on the card, not the thread', () => {
    const p = props();
    render(<Header agent={makeAgent({ connection: makeConnection({ state: 'revoked' }) })} {...p} />);
    fireEvent.click(screen.getByTestId('thread-reconnect'));
    expect(p.onReconnect).toHaveBeenCalledWith('a1');
    expect(screen.queryByText(/Archive/)).toBeNull();
  });

  it('while a switch is pending the connection line shows its status, not the old connection\'s Token revoked', () => {
    const agent = makeAgent({
      connection: makeConnection({ state: 'revoked' }),
      pendingSwitch: {
        connectionId: 'c2', swapState: 'awaiting_verify', startedAt: '2026-10-07T10:00:00.000Z', waiting: null,
        connection: makeConnection({ id: 'c2', state: 'pending' }),
      },
    });
    render(<Header agent={agent} {...props()} />);
    const line = screen.getByTestId('thread-connection-line');
    expect(line).toHaveTextContent(SWITCH_WAITING_COPY);
    expect(line).not.toHaveTextContent('Token revoked');
    expect(within(line).getByRole('img').getAttribute('data-dot')).toBe('hollow');
    // No second Reconnect while one is in flight; its pairing details are offered instead.
    expect(screen.queryByTestId('thread-reconnect')).toBeNull();
    expect(screen.getByTestId('thread-pairing-details')).toBeInTheDocument();
  });

  it('a locked sign-in hides the capability chips', () => {
    const { rerender } = render(<Header agent={makeAgent()} {...props()} />);
    expect(screen.getByTestId('thread-chips')).toBeInTheDocument();
    rerender(
      <Header
        agent={makeAgent({ connection: makeConnection({ availability: { state: 'locked', message: null, retryAt: null } }) })}
        {...props()}
      />,
    );
    expect(screen.queryByTestId('thread-chips')).toBeNull();
  });

  it('the back button reads All agents', () => {
    const p = props();
    render(<Header agent={makeAgent()} {...p} />);
    fireEvent.click(screen.getByRole('button', { name: 'All agents' }));
    expect(p.onBack).toHaveBeenCalledTimes(1);
  });
});

// ---- A thread with several agents ----------------------------------------------------------

const cmaConnection = (over: Parameters<typeof makeConnection>[0] = {}) =>
  makeConnection({
    kind: 'bridge',
    capabilities: { descriptor: cmaDescriptor, descriptorVersion: 1, observed: { control: '2026-10-07T10:00:00.000Z' } },
    ...over,
  });

const dots = makeAgent({ id: 'a1', handle: 'my-dot', displayName: 'My dot', connection: cmaConnection() });
const muse = makeAgent({
  id: 'a2',
  handle: 'muse',
  displayName: 'Muse',
  vendor: 'meta-muse',
  connection: cmaConnection({ id: 'conn-2' }),
});
const memberOf = (a: AgentViewT) => makeMember({ agentId: a.id, handle: a.handle, displayName: a.displayName, vendor: a.vendor });

function GroupHeader({
  agents = [dots, muse],
  thread,
  p = props(),
  onAddMember,
}: {
  agents?: Array<AgentViewT | null>;
  thread?: Partial<ThreadSummaryT>;
  p?: ReturnType<typeof props>;
  onAddMember?: () => void;
}): React.JSX.Element {
  const memberList = agents.map((a, i) => (a !== null ? memberOf(a) : makeMember({ agentId: `gone${i}`, handle: null, displayName: 'Far agent', vendor: null })));
  return (
    <ThreadHeader
      thread={makeThread({ id: 'th_g', kind: 'group', title: 'Launch plan', homeAgentId: null, members: memberList, ...thread })}
      members={memberList.map((member, i) => ({ member, agent: agents[i] }))}
      {...p}
      {...(onAddMember !== undefined ? { onAddMember } : {})}
    />
  );
}

describe('ThreadHeader with several members', () => {
  it('shows the title and every member with a health dot, and no single-agent controls inline', () => {
    render(<GroupHeader />);
    expect(screen.getByRole('heading', { name: 'Launch plan' })).toBeInTheDocument();
    const roster = screen.getByTestId('thread-roster');
    expect(within(roster).getAllByRole('listitem')).toHaveLength(2);
    expect(within(screen.getByTestId('thread-member-a1')).getByRole('img').getAttribute('data-dot')).toBe('green');
    expect(within(screen.getByTestId('thread-member-a2')).getByRole('img')).toBeInTheDocument();
    expect(screen.queryByTestId('thread-stop')).toBeNull();
    expect(screen.queryByTestId('thread-chips')).toBeNull();
    expect(screen.queryByText('cf/my-dot/')).toBeNull();
  });

  it('a member with a pending switch shows the switch status on its chip, with a hollow dot', () => {
    const moving = makeAgent({
      ...muse,
      connection: makeConnection({ id: 'conn-2', state: 'revoked' }),
      pendingSwitch: {
        connectionId: 'c3', swapState: 'awaiting_verify', startedAt: '2026-10-07T10:00:00.000Z', waiting: null,
        connection: makeConnection({ id: 'c3', state: 'pending' }),
      },
    });
    render(<GroupHeader agents={[dots, moving]} />);
    const dot = within(screen.getByTestId('thread-member-a2')).getByRole('img');
    expect(dot.getAttribute('data-dot')).toBe('hollow');
    expect(dot).toHaveAttribute('aria-label', SWITCH_WAITING_COPY);
  });

  it('an untitled group is headed by its members\' names', () => {
    render(<GroupHeader thread={{ title: null }} />);
    expect(screen.getByRole('heading', { name: 'My dot, Muse' })).toBeInTheDocument();
  });

  it('a member chip opens its popover with its controls, and Escape closes it', () => {
    render(<GroupHeader />);
    expect(screen.queryByTestId('member-popover-a1')).toBeNull();
    fireEvent.click(screen.getByTestId('thread-member-a1'));
    const pop = screen.getByTestId('member-popover-a1');
    expect(within(pop).getByTestId('thread-stop')).toHaveTextContent(/^Stop$/);
    expect(within(pop).getByTestId('thread-chips')).toBeInTheDocument();
    expect(within(pop).getByTestId('thread-connection-line')).toBeInTheDocument();
    expect(screen.getByTestId('thread-member-a1')).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('member-popover-a1')).toBeNull();
    expect(screen.getByTestId('thread-member-a1')).toHaveAttribute('aria-expanded', 'false');
  });

  it('a click outside closes the popover; the chip toggles it; opening another replaces it', () => {
    render(
      <div>
        <GroupHeader />
        <button data-testid="outside">outside</button>
      </div>,
    );
    fireEvent.click(screen.getByTestId('thread-member-a1'));
    fireEvent.mouseDown(screen.getByTestId('outside'));
    expect(screen.queryByTestId('member-popover-a1')).toBeNull();
    fireEvent.click(screen.getByTestId('thread-member-a1'));
    fireEvent.click(screen.getByTestId('thread-member-a1'));
    expect(screen.queryByTestId('member-popover-a1')).toBeNull();
    fireEvent.click(screen.getByTestId('thread-member-a1'));
    fireEvent.click(screen.getByTestId('thread-member-a2'));
    expect(screen.queryByTestId('member-popover-a1')).toBeNull();
    expect(screen.getByTestId('member-popover-a2')).toBeInTheDocument();
  });

  it('Stop in a popover interrupts that member, whichever computer it was connected from', async () => {
    render(<GroupHeader />);
    fireEvent.click(screen.getByTestId('thread-member-a2'));
    fireEvent.click(within(screen.getByTestId('member-popover-a2')).getByTestId('thread-stop'));
    await waitFor(() => expect(controlMutate).toHaveBeenCalledWith({ agentId: 'a2', verb: 'interrupt' }));
  });

  it('Pairing details and Reconnect in a popover call back with that member\'s id', () => {
    const p = props();
    const revoked = makeAgent({ ...muse, connection: cmaConnection({ state: 'revoked' }) });
    const pending = makeAgent({ ...dots, connection: makeConnection({ state: 'pending' }) });
    render(<GroupHeader agents={[pending, revoked]} p={p} />);
    fireEvent.click(screen.getByTestId('thread-member-a1'));
    fireEvent.click(screen.getByTestId('thread-pairing-details'));
    expect(p.onOpenPairing).toHaveBeenCalledWith('a1');
    fireEvent.click(screen.getByTestId('thread-member-a2'));
    fireEvent.click(screen.getByTestId('thread-reconnect'));
    expect(p.onReconnect).toHaveBeenCalledWith('a2');
  });

  it('an archived or disconnected member is dimmed and titled skipped', () => {
    const archived = makeAgent({ ...muse, archivedAt: '2026-11-01T00:00:00.000Z' });
    const disconnected = makeAgent({ ...dots, connection: cmaConnection({ state: 'revoked' }) });
    render(<GroupHeader agents={[disconnected, archived]} />);
    for (const id of ['a1', 'a2']) {
      const chip = screen.getByTestId(`thread-member-${id}`);
      expect(chip).toHaveAttribute('data-skipped', 'true');
      expect(chip.className).toContain('opacity-60');
      expect(chip.getAttribute('title')).toContain('Skipped');
    }
  });

  it('a live member is not dimmed', () => {
    render(<GroupHeader />);
    expect(screen.getByTestId('thread-member-a1')).not.toHaveAttribute('data-skipped');
  });

  it('a member this computer has no row for says so and offers no controls', () => {
    render(<GroupHeader agents={[dots, null]} />);
    fireEvent.click(screen.getByTestId('thread-member-gone1'));
    const pop = screen.getByTestId('member-popover-gone1');
    expect(within(pop).getByTestId('member-not-here')).toHaveTextContent("isn't set up on this computer");
    expect(within(pop).queryByTestId('thread-stop')).toBeNull();
  });

  it('a one-member group reads as a conversation with that agent, with the thread\'s title', () => {
    render(<GroupHeader agents={[dots]} />);
    expect(screen.queryByTestId('thread-roster')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Launch plan' })).toBeInTheDocument();
    expect(screen.getByTestId('thread-connection-line')).toBeInTheDocument();
  });

  it('a one-member thread whose agent has no local row falls back to the roster', () => {
    render(<GroupHeader agents={[null]} />);
    expect(screen.getByTestId('thread-roster')).toBeInTheDocument();
  });
});

describe('ThreadHeader thread menu', () => {
  const open = (): void => {
    fireEvent.click(screen.getByTestId('thread-menu'));
  };
  const itemNames = (): string[] => screen.getAllByRole('button').map((b) => b.textContent ?? '').filter((t) => /…$/.test(t));

  it('a group thread offers Rename, Turn limit and Delete thread everywhere (Add member only when it can be done)', () => {
    const { unmount } = render(<GroupHeader />);
    open();
    expect(itemNames()).toEqual(['Rename…', 'Turn limit…', 'Delete thread everywhere…']);
    unmount();
    const add = vi.fn();
    render(<GroupHeader onAddMember={add} />);
    open();
    expect(itemNames()).toEqual(['Rename…', 'Turn limit…', 'Add member…', 'Delete thread everywhere…']);
    fireEvent.click(screen.getByRole('button', { name: 'Add member…' }));
    expect(add).toHaveBeenCalledTimes(1);
  });

  it('a home thread offers Clear thread everywhere and no rename, turn limit or add member', () => {
    render(<Header agent={dots} {...props()} />);
    open();
    expect(itemNames()).toEqual(['Clear thread everywhere…']);
  });

  it('Delete asks first, then deletes by thread id', async () => {
    render(<GroupHeader />);
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Delete thread everywhere…' }));
    expect(deleteMutate).not.toHaveBeenCalled();
    expect(screen.getByText('Delete this thread everywhere?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete everywhere' }));
    await waitFor(() => expect(deleteMutate).toHaveBeenCalledWith({ threadId: 'th_g' }));
  });

  it('cancelling the confirmation deletes nothing', () => {
    render(<GroupHeader />);
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Delete thread everywhere…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(deleteMutate).not.toHaveBeenCalled();
    expect(screen.queryByText('Delete this thread everywhere?')).toBeNull();
  });

  it('a home thread is cleared, not deleted, by its thread id', async () => {
    render(<Header agent={dots} {...props()} />);
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Clear thread everywhere…' }));
    expect(screen.getByText('Clear this thread everywhere?')).toBeInTheDocument();
    expect(screen.queryByText(/Delete this thread/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clear everywhere' }));
    await waitFor(() => expect(deleteMutate).toHaveBeenCalledWith({ threadId: 'a1' }));
  });

  it('a delete cyboflow cloud refuses says nothing was deleted; a failed one says why', async () => {
    deleteMutate.mockResolvedValue({ ok: true, opId: 'del:1', action: 'delete', state: 'refused' });
    const { unmount } = render(<GroupHeader />);
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Delete thread everywhere…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete everywhere' }));
    expect(await screen.findByTestId('thread-menu-error')).toHaveTextContent('Nothing was deleted');
    unmount();
    deleteMutate.mockResolvedValue({ ok: false, error: 'not_signed_in', message: 'Sign in to cyboflow cloud to do this.' });
    render(<GroupHeader />);
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Delete thread everywhere…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete everywhere' }));
    expect(await screen.findByTestId('thread-menu-error')).toHaveTextContent('Sign in to cyboflow cloud');
  });

  it('Rename saves the new title for the thread; an empty name cannot be saved', async () => {
    render(<GroupHeader />);
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Rename…' }));
    const input = screen.getByTestId('thread-rename-input');
    expect(input).toHaveValue('Launch plan');
    fireEvent.change(input, { target: { value: '   ' } });
    expect(screen.getByTestId('thread-rename-save')).toBeDisabled();
    fireEvent.change(input, { target: { value: 'Ship it' } });
    fireEvent.click(screen.getByTestId('thread-rename-save'));
    await waitFor(() => expect(renameMutate).toHaveBeenCalledWith({ threadId: 'th_g', title: 'Ship it' }));
    await waitFor(() => expect(screen.queryByTestId('thread-rename-dialog')).toBeNull());
  });

  it('a refused rename stays open and says why', async () => {
    renameMutate.mockResolvedValue({ ok: false, error: 'thread_deleted', message: '' });
    render(<GroupHeader />);
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Rename…' }));
    fireEvent.change(screen.getByTestId('thread-rename-input'), { target: { value: 'New' } });
    fireEvent.click(screen.getByTestId('thread-rename-save'));
    expect(await within(screen.getByTestId('thread-rename-dialog')).findByRole('alert')).toHaveTextContent('This thread was deleted.');
  });

  it('the turn limit steps from 0 to 20 and saves the value', async () => {
    render(<GroupHeader thread={{ round: { round: 0, autoUsed: 0, limit: 19, paused: false, heldCount: 0 } }} />);
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Turn limit…' }));
    expect(screen.getByTestId('thread-limit-value')).toHaveTextContent('19');
    fireEvent.click(screen.getByTestId('thread-limit-up'));
    expect(screen.getByTestId('thread-limit-value')).toHaveTextContent('20');
    expect(screen.getByTestId('thread-limit-up')).toBeDisabled();
    fireEvent.click(screen.getByTestId('thread-limit-save'));
    await waitFor(() => expect(renameMutate).toHaveBeenCalledWith({ threadId: 'th_g', turnLimit: 20 }));
  });

  it('the turn limit stops at 0', () => {
    render(<GroupHeader thread={{ round: { round: 0, autoUsed: 0, limit: 1, paused: false, heldCount: 0 } }} />);
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Turn limit…' }));
    fireEvent.click(screen.getByTestId('thread-limit-down'));
    expect(screen.getByTestId('thread-limit-value')).toHaveTextContent('0');
    expect(screen.getByTestId('thread-limit-down')).toBeDisabled();
  });
});

