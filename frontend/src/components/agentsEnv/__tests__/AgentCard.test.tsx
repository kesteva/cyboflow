import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { makeAgent, makeCloudStatus, makeConnection, makeStatus, makeThread } from './fixtures';

let disconnectMutate: ReturnType<typeof vi.fn>;
let archiveMutate: ReturnType<typeof vi.fn>;
let renameMutate: ReturnType<typeof vi.fn>;
let listAgentsQuery: ReturnType<typeof vi.fn>;
let openDevicesMutate: ReturnType<typeof vi.fn>;
let cloudStatusQuery: ReturnType<typeof vi.fn>;

vi.mock('../../../trpc/client', () => ({
  trpc: {
    cyboflow: {
      persistentAgents: {
        status: { query: vi.fn().mockResolvedValue({ devBuild: true, configEnabled: true, enabled: true, killed: false, running: true, bridgeDisabled: false }) },
        listAgents: { get query() { return listAgentsQuery; } },
        disconnect: { get mutate() { return disconnectMutate; } },
        archiveAgent: { get mutate() { return archiveMutate; } },
        renameAgent: { get mutate() { return renameMutate; } },
        onAgentsChanged: { subscribe: vi.fn().mockReturnValue({ unsubscribe: vi.fn() }) },
      },
      cloud: {
        openDevicesPage: { get mutate() { return openDevicesMutate; } },
        status: { get query() { return cloudStatusQuery; } },
        onCloudChanged: { subscribe: vi.fn().mockReturnValue({ unsubscribe: vi.fn() }) },
        unlock: { mutate: vi.fn().mockResolvedValue(makeCloudStatus('secrets_unavailable')) },
        refreshAccount: { mutate: vi.fn() },
      },
    },
  },
}));

import { AgentCard, ARCHIVE_ACCOUNT_MESSAGE, archiveMessage } from '../AgentCard';
import { SWITCH_WAITING_COPY } from '../ThreadBanner';
import { AgentsTab } from '../AgentsTab';
import { useNavigationStore } from '../../../stores/navigationStore';
import { useCloudAccountStore } from '../../../stores/cloudAccountStore';
import { usePersistentAgentsStore } from '../../../stores/persistentAgentsStore';

const handlers = () => ({ onOpen: vi.fn(), onOpenPairing: vi.fn(), onReconnect: vi.fn() });

beforeEach(() => {
  disconnectMutate = vi.fn().mockResolvedValue({ ok: true, connectionId: 'conn-1', remoteRevoke: 'done', offerForgetCredentialId: null });
  archiveMutate = vi.fn().mockResolvedValue({ ok: true });
  renameMutate = vi.fn().mockResolvedValue({ ok: true });
  listAgentsQuery = vi.fn().mockResolvedValue([]);
  openDevicesMutate = vi.fn().mockResolvedValue({ opened: true });
  cloudStatusQuery = vi.fn().mockResolvedValue(makeCloudStatus('signed_out'));
  useNavigationStore.setState({ agentsEnvOpen: true, agentsEnvThreadId: null });
  usePersistentAgentsStore.setState({ threadList: [] });
});

function dotOf(): string | null {
  return screen.getAllByRole('img')[0].getAttribute('data-dot');
}

describe('AgentCard', () => {
  it('the health dot and copy follow deriveHealth', () => {
    const now = Date.now();
    const cases: Array<[string, Parameters<typeof makeConnection>[0], string]> = [
      ['green', { state: 'verified', lastSeenAt: new Date(now - 60_000).toISOString() }, 'Connected via cyboflow Bridge · last seen 1m ago'],
      ['amber', { state: 'verified', lastSeenAt: new Date(now - 2 * 3_600_000).toISOString() }, 'Connected via cyboflow Bridge · last seen 2h ago'],
      ['neutral', { state: 'stale', lastSeenAt: null }, 'Quiet · messages wait on the bridge'],
      ['hollow', { state: 'pending' }, 'Not yet verified · waiting for its first reply'],
      ['red', { state: 'revoked' }, 'Token revoked'],
    ];
    for (const [dot, conn, copy] of cases) {
      const { unmount } = render(<AgentCard agent={makeAgent({ connection: makeConnection(conn) })} {...handlers()} />);
      expect(dotOf()).toBe(dot);
      expect(screen.getByText(copy)).toBeInTheDocument();
      unmount();
    }
  });

  it('New thread is offered only when the card is given a handler, and passes its agent', () => {
    const onNewThread = vi.fn();
    const { unmount } = render(<AgentCard agent={makeAgent()} {...handlers()} />);
    expect(screen.queryByTestId('agent-new-thread')).toBeNull();
    unmount();
    render(<AgentCard agent={makeAgent({ id: 'a9' })} {...handlers()} onNewThread={onNewThread} />);
    fireEvent.click(screen.getByTestId('agent-new-thread'));
    expect(onNewThread).toHaveBeenCalledWith('a9');
  });

  it('no connection reads Not connected with a neutral dot', () => {
    render(<AgentCard agent={makeAgent({ connection: null })} {...handlers()} />);
    expect(screen.getByText('Not connected')).toBeInTheDocument();
    expect(dotOf()).toBe('neutral');
  });

  it('the unread pill reads the home thread, shows only above zero and caps at 99+', () => {
    const setUnread = (n: number): void =>
      usePersistentAgentsStore.setState({ threadList: [makeThread({ unreadCount: n })] });
    setUnread(0);
    const { rerender } = render(<AgentCard agent={makeAgent()} {...handlers()} />);
    expect(screen.queryByLabelText(/unread/)).toBeNull();
    act(() => setUnread(3));
    expect(screen.getByLabelText('3 unread')).toHaveTextContent('3');
    act(() => setUnread(150));
    rerender(<AgentCard agent={makeAgent()} {...handlers()} />);
    expect(screen.getByLabelText('150 unread')).toHaveTextContent('99+');
  });

  it('does not read the agent\'s own unread count, and shows nothing without a home thread', () => {
    usePersistentAgentsStore.setState({ threadList: [] });
    const { rerender } = render(<AgentCard agent={makeAgent({ unreadCount: 9 })} {...handlers()} />);
    expect(screen.getByTestId('agent-card-a1')).toHaveTextContent('My dot');
    expect(screen.queryByTestId('agent-card-unread')).toBeNull();
    // Its home thread appears with unread records: the badge reads that count, not the agent's 9.
    act(() => usePersistentAgentsStore.setState({ threadList: [makeThread({ unreadCount: 4 })] }));
    rerender(<AgentCard agent={makeAgent({ unreadCount: 9 })} {...handlers()} />);
    expect(screen.getByTestId('agent-card-unread')).toHaveTextContent('4');
    expect(screen.getByLabelText('4 unread')).toBeInTheDocument();
  });

  it('the badge of another agent\'s thread or a group thread is not this card\'s', () => {
    const others = [makeThread({ id: 'a2', homeAgentId: 'a2', unreadCount: 5 }), makeThread({ id: 'th_g', kind: 'group', homeAgentId: null, unreadCount: 7 })];
    usePersistentAgentsStore.setState({ threadList: others });
    const { rerender } = render(<AgentCard agent={makeAgent()} {...handlers()} />);
    expect(screen.getByTestId('agent-card-a1')).toHaveTextContent('My dot');
    expect(screen.queryByTestId('agent-card-unread')).toBeNull();
    // Beside those, the card's own home thread: only its count shows.
    act(() => usePersistentAgentsStore.setState({ threadList: [...others, makeThread({ unreadCount: 2 })] }));
    rerender(<AgentCard agent={makeAgent()} {...handlers()} />);
    expect(screen.getByTestId('agent-card-unread')).toHaveTextContent('2');
    expect(screen.getByLabelText('2 unread')).toBeInTheDocument();
  });


  it('Pairing details for a Bridge connection that is not revoked (and has no switch), or a pending Bridge switch', () => {
    const h = handlers();
    const { rerender } = render(<AgentCard agent={makeAgent({ connection: makeConnection({ state: 'pending' }) })} {...h} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pairing details' }));
    expect(h.onOpenPairing).toHaveBeenCalledWith('a1');
    for (const state of ['verified', 'stale'] as const) {
      rerender(<AgentCard agent={makeAgent({ connection: makeConnection({ state }) })} {...h} />);
      expect(screen.getByRole('button', { name: 'Pairing details' })).toBeInTheDocument();
    }
    rerender(<AgentCard agent={makeAgent({ connection: makeConnection({ state: 'revoked' }) })} {...h} />);
    expect(screen.queryByRole('button', { name: 'Pairing details' })).toBeNull();
    rerender(
      <AgentCard
        agent={makeAgent({
          connection: makeConnection({ state: 'revoked' }),
          pendingSwitch: { connectionId: 'c2', swapState: 'awaiting_verify', startedAt: '2026-10-07T10:00:00.000Z', waiting: null, connection: makeConnection({ id: 'c2', state: 'pending' }) },
        })}
        {...h}
      />,
    );
    expect(screen.getByRole('button', { name: 'Pairing details' })).toBeInTheDocument();
  });

  it('while a switch is pending the card shows its status with a hollow dot, never the old connection\'s "Token revoked"', () => {
    const pendingSwitch = {
      connectionId: 'c2', swapState: 'awaiting_verify' as const, startedAt: '2026-10-07T10:00:00.000Z', waiting: null,
      connection: makeConnection({ id: 'c2', state: 'pending' }),
    };
    const h = handlers();
    const { rerender } = render(
      <AgentCard agent={makeAgent({ connection: makeConnection({ state: 'revoked' }), pendingSwitch })} {...h} />,
    );
    const card = screen.getByTestId('agent-card-a1');
    expect(card).toHaveTextContent(SWITCH_WAITING_COPY);
    expect(card).not.toHaveTextContent('Token revoked');
    expect(dotOf()).toBe('hollow');
    expect(screen.getByRole('img', { name: SWITCH_WAITING_COPY })).toBeInTheDocument();
    // The switch's own reason, when it gives one.
    rerender(
      <AgentCard
        agent={makeAgent({ connection: makeConnection({ state: 'revoked' }), pendingSwitch: { ...pendingSwitch, waiting: 'Reconnecting · finishing the switch to agent threads first.' } })}
        {...h}
      />,
    );
    expect(screen.getByTestId('agent-card-a1')).toHaveTextContent('Reconnecting · finishing the switch to agent threads first.');
    expect(dotOf()).toBe('hollow');
    // With the switch finished, the card shows the connection again.
    rerender(<AgentCard agent={makeAgent({ connection: makeConnection({ state: 'revoked' }) })} {...h} />);
    expect(screen.getByTestId('agent-card-a1')).toHaveTextContent('Token revoked');
    expect(dotOf()).toBe('red');
  });

  it('Disconnect… asks first, then disconnects; a pending remote revoke is explained', async () => {
    disconnectMutate.mockResolvedValue({ ok: true, connectionId: 'conn-1', remoteRevoke: 'pending', offerForgetCredentialId: null });
    render(<AgentCard agent={makeAgent()} {...handlers()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect…' }));
    expect(disconnectMutate).not.toHaveBeenCalled();
    expect(screen.getByText('Disconnect My dot?')).toBeInTheDocument();
    expect(
      screen.getByText("cyboflow revokes this agent's Bridge connection. Its thread stays here; use Reconnect to pair it again."),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(disconnectMutate).toHaveBeenCalledWith({ agentId: 'a1' }));
    expect(await screen.findByText('Revoking on the Bridge — cyboflow keeps retrying.')).toBeInTheDocument();
  });

  it('a failed disconnect shows an alert', async () => {
    disconnectMutate.mockResolvedValue({ ok: false, error: 'not_found', message: 'gone' });
    render(<AgentCard agent={makeAgent()} {...handlers()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This agent or connection no longer exists.');
  });

  it('a cloud_locked disconnect failure asks main to unlock the cloud sign-in', async () => {
    const unlock = vi.fn().mockResolvedValue(null);
    useCloudAccountStore.setState({ unlock });
    disconnectMutate.mockResolvedValue({ ok: false, error: 'cloud_locked', message: 'locked' });
    render(<AgentCard agent={makeAgent()} {...handlers()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(unlock).toHaveBeenCalledWith(false));
  });

  it('Open thread calls onOpen with the id', () => {
    const h = handlers();
    render(<AgentCard agent={makeAgent()} {...h} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open thread' }));
    expect(h.onOpen).toHaveBeenCalledWith('a1');
  });

  it('Reconnect… is shown for a revoked Bridge connection only', () => {
    const h = handlers();
    const { rerender } = render(<AgentCard agent={makeAgent({ connection: makeConnection({ state: 'revoked' }) })} {...h} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect…' }));
    expect(h.onReconnect).toHaveBeenCalledWith('a1');
    // Disconnect… is not offered for an already revoked connection.
    expect(screen.queryByRole('button', { name: 'Disconnect…' })).toBeNull();
    rerender(<AgentCard agent={makeAgent()} {...h} />);
    expect(screen.queryByRole('button', { name: 'Reconnect…' })).toBeNull();
    rerender(<AgentCard agent={makeAgent({ connection: null })} {...h} />);
    expect(screen.queryByRole('button', { name: 'Reconnect…' })).toBeNull();
  });

  it('Archive… asks, archives, and the card is gone after the refetch', async () => {
    const agent = makeAgent();
    listAgentsQuery.mockResolvedValue([agent]);
    usePersistentAgentsStore.setState({ agents: [agent], agentsStatus: 'ready', featureStatus: makeStatus() });
    const teardown = usePersistentAgentsStore.getState().init();
    try {
      render(<AgentsTab onConnect={vi.fn()} onOpenPairing={vi.fn()} onReconnect={vi.fn()} />);
      await waitFor(() => expect(screen.getByTestId('agent-card-a1')).toBeInTheDocument());
      listAgentsQuery.mockResolvedValue([]);
      fireEvent.click(screen.getByTestId('agent-archive'));
      expect(archiveMutate).not.toHaveBeenCalled();
      expect(screen.getByText('Archive My dot?')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
      await waitFor(() => expect(archiveMutate).toHaveBeenCalledWith({ agentId: 'a1' }));
      await waitFor(() => expect(screen.queryByTestId('agent-card-a1')).toBeNull());
    } finally {
      teardown();
    }
  });

  it('archiving an agent of the account says the disconnect reaches every computer and the vendor', () => {
    const adopted = makeAgent({ adopted: true, accountHandle: 'dot' });
    const { unmount } = render(<AgentCard agent={adopted} {...handlers()} />);
    fireEvent.click(screen.getByTestId('agent-archive'));
    expect(screen.getByText(ARCHIVE_ACCOUNT_MESSAGE)).toBeInTheDocument();
    unmount();
    // Already disconnected, or only on this computer: nothing is disconnected anywhere else.
    expect(archiveMessage(makeAgent({ accountHandle: 'dot', connection: makeConnection({ state: 'revoked' }) }))).not.toBe(ARCHIVE_ACCOUNT_MESSAGE);
    expect(archiveMessage(makeAgent())).not.toBe(ARCHIVE_ACCOUNT_MESSAGE);
    expect(archiveMessage(makeAgent({ accountHandle: 'dot' }))).toBe(ARCHIVE_ACCOUNT_MESSAGE);
  });

  it('archiving the open agent clears the selection', async () => {
    useNavigationStore.setState({ agentsEnvThreadId: 'a1' });
    render(<AgentCard agent={makeAgent()} {...handlers()} />);
    fireEvent.click(screen.getByTestId('agent-archive'));
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
    await waitFor(() => expect(useNavigationStore.getState().agentsEnvThreadId).toBeNull());
  });

  it('a retired connection with failed revokes shows the warning; gave_up points to the Devices page', () => {
    const { rerender } = render(
      <AgentCard
        agent={makeAgent({
          retiredConnections: [{ connectionId: 'r1', connectorDisplayName: 'cyboflow Bridge', remoteRevoke: { state: 'pending', attempts: 3, lastError: null } }],
        })}
        {...handlers()}
      />,
    );
    expect(screen.getByTestId('agent-retired-revoke-warning')).toHaveTextContent(
      "cyboflow couldn't revoke this agent's old Bridge access (3 tries) · retrying",
    );
    expect(screen.queryByRole('button', { name: 'Manage devices…' })).toBeNull();
    rerender(
      <AgentCard
        agent={makeAgent({
          retiredConnections: [{ connectionId: 'r1', connectorDisplayName: 'cyboflow Bridge', remoteRevoke: { state: 'gave_up', attempts: 9, lastError: null } }],
        })}
        {...handlers()}
      />,
    );
    expect(screen.getByTestId('agent-retired-revoke-warning')).toHaveTextContent(
      "cyboflow couldn't revoke this agent's old Bridge access and stopped retrying. Revoke it from the Devices page.",
    );
    fireEvent.click(screen.getByRole('button', { name: 'Manage devices…' }));
    expect(openDevicesMutate).toHaveBeenCalledTimes(1);
  });

  describe('a handle conflict and an adopted agent', () => {
    const conflicted = () => makeAgent({ handle: 'my-dot-1a2b', registration: 'handle_conflict' });

    it('a conflicted agent shows the warning with the handle it asked for, and Rename to use', () => {
      render(<AgentCard agent={conflicted()} {...handlers()} />);
      expect(screen.getByTestId('agent-handle-conflict')).toHaveTextContent('Another agent in your account already uses cf/my-dot/.');
      expect(screen.getByTestId('agent-handle-conflict')).toHaveTextContent('works as cf/my-dot-1a2b/ until you rename it');
      expect(screen.getByTestId('agent-rename-to-use')).toHaveTextContent('Rename to use');
      fireEvent.click(screen.getByTestId('agent-rename-to-use'));
      expect(screen.getByText(/branch prefix on all your computers/)).toBeInTheDocument();
    });

    it('an agent whose account handle another agent on this computer uses says so, and its rename is for this computer', () => {
      const placeholder = makeAgent({
        handle: 'scout-9f3c', accountHandle: 'scout', registration: 'local_placeholder', adopted: true,
      });
      render(<AgentCard agent={placeholder} {...handlers()} />);
      const warning = screen.getByTestId('agent-handle-conflict');
      expect(warning).toHaveTextContent('Another agent on this computer already uses cf/scout/.');
      expect(warning).toHaveTextContent('Here this agent works as cf/scout-9f3c/ until you rename it.');
      expect(warning).toHaveTextContent('The new name is for this computer only.');
      expect(warning).not.toHaveTextContent('in your account');
      fireEvent.click(screen.getByTestId('agent-rename-to-use'));
      expect(screen.getByText(/on this computer only\. Your other computers keep theirs\./)).toBeInTheDocument();
    });

    it('the account handle is named even when the local handle is not a stand-in of it', () => {
      // Renamed to "scout" on another computer while this one keeps "muse" (another agent here has "scout").
      render(<AgentCard agent={makeAgent({ handle: 'muse', accountHandle: 'scout', registration: 'local_placeholder' })} {...handlers()} />);
      expect(screen.getByTestId('agent-handle-conflict')).toHaveTextContent('already uses cf/scout/. Here this agent works as cf/muse/');
    });

    it('a normal agent has neither the warning nor the action', () => {
      render(<AgentCard agent={makeAgent()} {...handlers()} />);
      expect(screen.queryByTestId('agent-handle-conflict')).toBeNull();
      expect(screen.queryByTestId('agent-rename-to-use')).toBeNull();
    });

    it('nothing is renamed until the user presses the button and submits', () => {
      render(<AgentCard agent={conflicted()} {...handlers()} />);
      expect(screen.queryByTestId('rename-to-use-form')).toBeNull();
      expect(renameMutate).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('agent-rename-to-use'));
      expect(screen.getByTestId('rename-to-use-form')).toBeInTheDocument();
      expect(renameMutate).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('rename-to-use-cancel'));
      expect(screen.queryByTestId('rename-to-use-form')).toBeNull();
      expect(renameMutate).not.toHaveBeenCalled();
    });

    it('every agent, conflicted or not, offers Rename…, which opens the dialog and renames nothing on its own', async () => {
      for (const agent of [makeAgent(), conflicted(), makeAgent({ adopted: true, accountHandle: 'my-dot' })]) {
        const { unmount } = render(<AgentCard agent={agent} {...handlers()} />);
        expect(screen.getByTestId('agent-rename')).toHaveTextContent('Rename…');
        unmount();
      }
      render(<AgentCard agent={makeAgent()} {...handlers()} />);
      expect(screen.queryByTestId('rename-agent-dialog')).toBeNull();
      fireEvent.click(screen.getByTestId('agent-rename'));
      expect(screen.getByTestId('rename-agent-dialog')).toBeInTheDocument();
      expect((screen.getByTestId('rename-agent-name') as HTMLInputElement).value).toBe('My dot');
      expect(renameMutate).not.toHaveBeenCalled();
      fireEvent.change(screen.getByTestId('rename-agent-name'), { target: { value: 'Dot Prime' } });
      expect(renameMutate).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('rename-agent-submit'));
      await waitFor(() => expect(renameMutate).toHaveBeenCalledWith({ agentId: 'a1', displayName: 'Dot Prime' }));
      await waitFor(() => expect(screen.queryByTestId('rename-agent-dialog')).toBeNull());
    });

    it('an adopted agent that is connected: its card shows the mirrored connection, Pairing details (for a new code) and no Reconnect', () => {
      const lastSeenAt = new Date(Date.now() - 60_000).toISOString();
      render(<AgentCard agent={makeAgent({ adopted: true, connection: makeConnection({ lastSeenAt, mirrored: true }) })} {...handlers()} />);
      expect(screen.getByText('Connected via cyboflow Bridge · last seen 1m ago')).toBeInTheDocument();
      expect(screen.getByTestId('agent-pairing-details')).toBeInTheDocument();
      expect(screen.queryByTestId('agent-reconnect')).toBeNull();
      expect(screen.queryByTestId('agent-handle-conflict')).toBeNull();
    });

    it('an adopted agent disconnected elsewhere: Reconnect is offered here (and Disconnect is not)', () => {
      const h = handlers();
      render(<AgentCard agent={makeAgent({ adopted: true, connection: makeConnection({ state: 'revoked', mirrored: true }) })} {...h} />);
      expect(screen.queryByTestId('agent-disconnect')).toBeNull();
      expect(screen.queryByTestId('agent-pairing-details')).toBeNull();
      fireEvent.click(screen.getByTestId('agent-reconnect'));
      expect(h.onReconnect).toHaveBeenCalledWith('a1');
    });

    it('an adopted agent waiting to pair: Pairing details is offered here', () => {
      const h = handlers();
      render(<AgentCard agent={makeAgent({ adopted: true, connection: makeConnection({ state: 'pending', mirrored: true }) })} {...h} />);
      expect(screen.queryByTestId('agent-reconnect')).toBeNull();
      fireEvent.click(screen.getByTestId('agent-pairing-details'));
      expect(h.onOpenPairing).toHaveBeenCalledWith('a1');
    });

    it('an adopted agent not heard from in days reads as stale, with Disconnect and Pairing details and no Reconnect', () => {
      const lastSeenAt = new Date(Date.now() - 3 * 24 * 3_600_000).toISOString();
      render(
        <AgentCard
          agent={makeAgent({ adopted: true, connection: makeConnection({ lastSeenAt, verifiedAt: lastSeenAt, mirrored: true }) })}
          {...handlers()}
        />,
      );
      expect(screen.getByText(/^Quiet since /)).toBeInTheDocument();
      expect(screen.getByTestId('agent-disconnect')).toBeInTheDocument();
      expect(screen.queryByTestId('agent-reconnect')).toBeNull();
      expect(screen.getByTestId('agent-pairing-details')).toBeInTheDocument();
    });
  });

  it('an 80-character name renders in full with no clamp or truncate classes', () => {
    const name = 'N'.repeat(80);
    const { container } = render(
      <div style={{ width: '320px' }}>
        <AgentCard agent={makeAgent({ displayName: name })} {...handlers()} />
      </div>,
    );
    const el = screen.getByTitle(name);
    expect(el).toHaveTextContent(name);
    expect(el.className).not.toMatch(/line-clamp|truncate/);
    expect(el.className).toContain('break-words');
    expect(container.querySelector('[class*="line-clamp"]')).toBeNull();
  });
});

describe('AgentsTab: a locked cloud sign-in', () => {
  const locked = () => makeConnection({ availability: { state: 'locked', message: null, retryAt: null } });
  beforeEach(() => {
    useCloudAccountStore.setState({ status: null, actionError: null, pending: null });
  });

  it('shows ONE cloud remedy above the list when the user must act, not one per card', async () => {
    cloudStatusQuery.mockResolvedValue(makeCloudStatus('secrets_unavailable'));
    usePersistentAgentsStore.setState({
      agents: [makeAgent({ id: 'a1', connection: locked() }), makeAgent({ id: 'a2', connection: locked() })],
      agentsStatus: 'ready',
      featureStatus: makeStatus(),
    });
    render(<AgentsTab onConnect={vi.fn()} onOpenPairing={vi.fn()} onReconnect={vi.fn()} />);
    expect(await screen.findByTestId('agents-cloud-remedy')).toBeInTheDocument();
    expect(screen.getAllByTestId('cloud-signin-prompt')).toHaveLength(1);
  });

  it('a lock the user need not act on (the sign-in is usable, the connector has not caught up) shows no remedy', async () => {
    cloudStatusQuery.mockResolvedValue(makeCloudStatus('signed_in'));
    usePersistentAgentsStore.setState({ agents: [makeAgent({ connection: locked() })], agentsStatus: 'ready', featureStatus: makeStatus() });
    render(<AgentsTab onConnect={vi.fn()} onOpenPairing={vi.fn()} onReconnect={vi.fn()} />);
    await waitFor(() => expect(cloudStatusQuery).toHaveBeenCalled());
    expect(screen.queryByTestId('agents-cloud-remedy')).toBeNull();
  });
});
