import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import type { CloudStatus } from '../../../../../shared/types/cloudAccountWire';
import { makeAgent, makeCloudStatus, makeConnection } from './fixtures';

let statusQuery: ReturnType<typeof vi.fn>;
let unlockMutate: ReturnType<typeof vi.fn>;
let refreshMutate: ReturnType<typeof vi.fn>;

vi.mock('../../../trpc/client', () => ({
  trpc: {
    cyboflow: {
      cloud: {
        status: { get query() { return statusQuery; } },
        onCloudChanged: { subscribe: vi.fn().mockReturnValue({ unsubscribe: vi.fn() }) },
        unlock: { get mutate() { return unlockMutate; } },
        refreshAccount: { get mutate() { return refreshMutate; } },
        signIn: { mutate: vi.fn() },
        cancelSignIn: { mutate: vi.fn() },
        reopenSignInPage: { mutate: vi.fn() },
      },
      persistentAgents: {},
    },
  },
}));

import { SWITCH_WAITING_COPY, ThreadBanner } from '../ThreadBanner';
import { useCloudAccountStore } from '../../../stores/cloudAccountStore';

const initial = useCloudAccountStore.getState();

function seed(s: CloudStatus): void {
  statusQuery = vi.fn().mockResolvedValue(s);
}

beforeEach(() => {
  unlockMutate = vi.fn().mockResolvedValue(makeCloudStatus('signed_in'));
  refreshMutate = vi.fn().mockResolvedValue(makeCloudStatus('signed_in'));
  seed(makeCloudStatus('signed_out'));
  useCloudAccountStore.setState({ ...initial, status: null, actionError: null, pending: null });
});

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, 'electronAPI');
});

describe('ThreadBanner with the inline cloud prompt', () => {
  it('a signed_out availability shows the inline Sign in with GitHub prompt', async () => {
    const agent = makeAgent({
      connection: makeConnection({ availability: { state: 'signed_out', message: null, retryAt: null } }),
    });
    render(<ThreadBanner members={[agent]} onOpenPairing={vi.fn()} onReconnect={vi.fn()} />);
    expect(await screen.findByRole('button', { name: 'Sign in with GitHub' })).toBeInTheDocument();
  });

  it('a locked availability with a keychain-unavailable cloud: Try again unlocks with an explicit retry', async () => {
    seed(makeCloudStatus('secrets_unavailable'));
    unlockMutate = vi.fn().mockResolvedValue(makeCloudStatus('secrets_unavailable'));
    const agent = makeAgent({
      connection: makeConnection({ availability: { state: 'locked', message: 'Waiting for the sign-in.', retryAt: null } }),
    });
    render(<ThreadBanner members={[agent]} onOpenPairing={vi.fn()} onReconnect={vi.fn()} />);
    // The header's connection line already carries the reason: the banner shows only the remedy.
    expect(screen.queryByText('Waiting for the sign-in.')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(unlockMutate).toHaveBeenCalledWith({ explicitRetry: true }));
    // A retry that changed nothing still answers the click.
    expect(await screen.findByText('The keychain is still unavailable.')).toBeInTheDocument();
  });

  it('on macOS a keychain-unavailable cloud offers Restart cyboflow instead of Try again', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    const relaunch = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, 'electronAPI', { value: { relaunch }, configurable: true, writable: true });
    seed(makeCloudStatus('secrets_unavailable'));
    const agent = makeAgent({
      connection: makeConnection({ availability: { state: 'locked', message: null, retryAt: null } }),
    });
    render(<ThreadBanner members={[agent]} onOpenPairing={vi.fn()} onReconnect={vi.fn()} />);
    expect(
      await screen.findByText('macOS blocked access to the keychain. Restart cyboflow and choose Allow when macOS asks.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Restart cyboflow' }));
    await waitFor(() => expect(relaunch).toHaveBeenCalledWith({ graceful: true }));
    expect(unlockMutate).not.toHaveBeenCalledWith({ explicitRetry: true });
  });

  it('renders nothing for a healthy agent', () => {
    const { container } = render(<ThreadBanner members={[makeAgent()]} onOpenPairing={vi.fn()} onReconnect={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('a revoked Bridge connection offers Reconnect…', async () => {
    const onReconnect = vi.fn();
    const agent = makeAgent({ connection: makeConnection({ state: 'revoked' }) });
    render(<ThreadBanner members={[agent]} onOpenPairing={vi.fn()} onReconnect={onReconnect} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect…' }));
    expect(onReconnect).toHaveBeenCalledWith('a1');
  });

  it('a revoked connection with a reconnect already in flight offers no second Reconnect…, and shows the switch', () => {
    const onReconnect = vi.fn();
    const agent = makeAgent({
      connection: makeConnection({ state: 'revoked' }),
      pendingSwitch: {
        connectionId: 'conn-2', swapState: 'awaiting_verify', startedAt: '2026-10-07T10:00:00.000Z', waiting: null,
        connection: makeConnection({ id: 'conn-2', state: 'pending' }),
      },
    });
    const onOpenPairing = vi.fn();
    render(<ThreadBanner members={[agent]} onOpenPairing={onOpenPairing} onReconnect={onReconnect} />);
    expect(screen.getByTestId('thread-banner')).toHaveAttribute('data-kind', 'revoked');
    expect(screen.queryByRole('button', { name: 'Reconnect…' })).toBeNull();
    expect(screen.queryByTestId('thread-banner-reconnect')).toBeNull();
    expect(screen.getByTestId('thread-banner-switching')).toHaveTextContent(SWITCH_WAITING_COPY);
    fireEvent.click(screen.getByRole('button', { name: 'Pairing details' }));
    expect(onOpenPairing).toHaveBeenCalledWith('a1');
    expect(onReconnect).not.toHaveBeenCalled();
  });

  it('a pending switch adds the reconnecting line, and a failing remote revoke adds its warning', () => {
    const pending = makeConnection({ id: 'conn-2', state: 'pending' });
    const agent = makeAgent({
      pendingSwitch: { connectionId: 'conn-2', swapState: 'awaiting_verify', startedAt: '2026-10-07T10:00:00.000Z', waiting: null, connection: pending },
      retiredConnections: [
        { connectionId: 'old', connectorDisplayName: 'cyboflow Bridge', remoteRevoke: { state: 'pending', attempts: 3, lastError: null } },
      ],
    });
    render(<ThreadBanner members={[agent]} onOpenPairing={vi.fn()} onReconnect={vi.fn()} />);
    expect(screen.getByText('Reconnecting · waiting for the new connection to verify.')).toBeInTheDocument();
    expect(screen.getByTestId('agent-retired-revoke-warning')).toHaveTextContent('(3 tries) · retrying');
  });

  it('a switch that waits for the current connection to move onto agent threads says so', () => {
    const pending = makeConnection({ id: 'conn-2', state: 'verified' });
    const agent = makeAgent({
      pendingSwitch: {
        connectionId: 'conn-2', swapState: 'activating', startedAt: '2026-10-07T10:00:00.000Z',
        waiting: 'Reconnecting · finishing the switch to agent threads first.', connection: pending,
      },
    });
    render(<ThreadBanner members={[agent]} onOpenPairing={vi.fn()} onReconnect={vi.fn()} />);
    expect(screen.getByTestId('thread-banner-switching')).toHaveTextContent('Reconnecting · finishing the switch to agent threads first.');
  });

  describe('a thread with several members', () => {
    const ok = makeAgent({ id: 'ok', displayName: 'Healthy' });
    const quiet = makeAgent({ id: 'st', displayName: 'Quiet one', connection: makeConnection({ state: 'stale', lastSeenAt: null }) });
    const revoked = makeAgent({ id: 'rv', displayName: 'Revoked one', connection: makeConnection({ state: 'revoked' }) });
    const pending = makeAgent({ id: 'pd', displayName: 'New one', connection: makeConnection({ state: 'pending' }) });
    const handlers = () => ({ onOpenPairing: vi.fn(), onReconnect: vi.fn() });

    it('three members with two banners show one summary line saying 2, expanding to two named banners', () => {
      render(<ThreadBanner members={[ok, quiet, revoked]} {...handlers()} />);
      const summary = screen.getByTestId('thread-banner-summary');
      expect(summary).toHaveTextContent('2 members need attention');
      expect(screen.queryByTestId('thread-banner')).toBeNull();
      fireEvent.click(screen.getByTestId('thread-banner-toggle'));
      expect(screen.getByTestId('thread-banner-toggle')).toHaveAttribute('aria-expanded', 'true');
      const banners = screen.getAllByTestId('thread-banner');
      expect(banners).toHaveLength(2);
      expect(banners[0]).toHaveTextContent('Quiet one: Quiet');
      expect(banners[1]).toHaveTextContent("Revoked one: Token revoked. This agent can't receive messages.");
      expect(screen.queryByText(/Healthy/)).toBeNull();
      fireEvent.click(screen.getByTestId('thread-banner-toggle'));
      expect(screen.queryByTestId('thread-banner')).toBeNull();
    });

    it('says 1 member needs attention for one', () => {
      render(<ThreadBanner members={[ok, quiet]} {...handlers()} />);
      expect(screen.getByTestId('thread-banner-summary')).toHaveTextContent('1 member needs attention');
    });

    it('takes the worst tone: error with a revoked member, warning with a quiet one, neutral with a pending one', () => {
      const { rerender } = render(<ThreadBanner members={[ok, quiet, revoked]} {...handlers()} />);
      expect(screen.getByTestId('thread-banner-summary')).toHaveAttribute('data-tone', 'error');
      rerender(<ThreadBanner members={[ok, quiet, pending]} {...handlers()} />);
      expect(screen.getByTestId('thread-banner-summary')).toHaveAttribute('data-tone', 'warning');
      rerender(<ThreadBanner members={[ok, pending]} {...handlers()} />);
      expect(screen.getByTestId('thread-banner-summary')).toHaveAttribute('data-tone', 'neutral');
    });

    it('renders nothing when every member is healthy', () => {
      const { container } = render(<ThreadBanner members={[ok, makeAgent({ id: 'b' })]} {...handlers()} />);
      expect(container).toBeEmptyDOMElement();
    });

    it('renders nothing for members this computer has no rows for', () => {
      const { container } = render(<ThreadBanner members={[]} {...handlers()} />);
      expect(container).toBeEmptyDOMElement();
    });

    it('the actions of an expanded banner act on that member', () => {
      const h = handlers();
      render(<ThreadBanner members={[revoked, pending]} {...h} />);
      fireEvent.click(screen.getByTestId('thread-banner-toggle'));
      fireEvent.click(screen.getByRole('button', { name: 'Reconnect…' }));
      expect(h.onReconnect).toHaveBeenCalledWith('rv');
      fireEvent.click(screen.getByRole('button', { name: 'Pairing details' }));
      expect(h.onOpenPairing).toHaveBeenCalledWith('pd');
    });

    it('a reconnect in flight and a failing revoke count, and show per member inside the expanded list', () => {
      const switching = makeAgent({
        id: 'sw',
        displayName: 'Moving',
        pendingSwitch: { connectionId: 'c2', swapState: 'awaiting_verify', startedAt: '2026-10-07T10:00:00.000Z', waiting: null, connection: makeConnection({ id: 'c2', state: 'pending' }) },
        retiredConnections: [
          { connectionId: 'old', connectorDisplayName: 'cyboflow Bridge', remoteRevoke: { state: 'pending', attempts: 3, lastError: null } },
        ],
      });
      render(<ThreadBanner members={[ok, switching]} {...handlers()} />);
      expect(screen.getByTestId('thread-banner-summary')).toHaveTextContent('1 member needs attention');
      expect(screen.getByTestId('thread-banner-summary')).toHaveAttribute('data-tone', 'warning');
      expect(screen.queryByTestId('thread-banner-switching')).toBeNull();
      fireEvent.click(screen.getByTestId('thread-banner-toggle'));
      expect(screen.getByTestId('thread-banner-switching')).toHaveTextContent('Moving: Reconnecting');
      expect(screen.getByTestId('agent-retired-revoke-warning')).toBeInTheDocument();
    });
  });
});
