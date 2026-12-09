import { describe, it, expect, vi, beforeEach } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { cmaDescriptor, makeAgent, makeConnection, makeMember } from './fixtures';

let removeMutate: ReturnType<typeof vi.fn>;
let controlMutate: ReturnType<typeof vi.fn>;

vi.mock('../../../trpc/client', () => ({
  trpc: {
    cyboflow: {
      persistentAgents: {
        removeThreadMember: { get mutate() { return removeMutate; } },
        control: { get mutate() { return controlMutate; } },
        listAgents: { query: vi.fn().mockResolvedValue([]) },
        listThreads: { query: vi.fn().mockResolvedValue([]) },
      },
      cloud: { openDevicesPage: { mutate: vi.fn() } },
    },
  },
}));

import { MemberPopover } from '../MemberPopover';

const agent = makeAgent({
  id: 'a2',
  handle: 'muse',
  displayName: 'Muse',
  vendor: 'meta-muse',
  connection: makeConnection({
    capabilities: { descriptor: cmaDescriptor, descriptorVersion: 1, observed: { control: '2026-10-07T10:00:00.000Z' } },
  }),
});
const member = makeMember({ agentId: 'a2', handle: 'muse', displayName: 'Muse', vendor: 'meta-muse' });

function mount(over: Partial<React.ComponentProps<typeof MemberPopover>> = {}) {
  const onClose = vi.fn();
  render(
    <MemberPopover
      threadId="th_g"
      member={member}
      agent={agent}
      canRemove
      onClose={onClose}
      onOpenPairing={vi.fn()}
      onReconnect={vi.fn()}
      {...over}
    />,
  );
  return { onClose };
}

beforeEach(() => {
  removeMutate = vi.fn().mockResolvedValue({ ok: true });
  controlMutate = vi.fn().mockResolvedValue({ ok: true });
});

describe('MemberPopover', () => {
  it('names the member with its branch prefix and holds its controls', () => {
    mount();
    const pop = screen.getByRole('dialog', { name: 'Muse' });
    expect(pop).toHaveTextContent('cf/muse/');
    expect(screen.getByTestId('thread-stop')).toBeInTheDocument();
    expect(screen.getByTestId('thread-chips')).toBeInTheDocument();
  });

  it('closes on Escape and on a mouse down outside, not on one inside', () => {
    const { onClose } = mount();
    fireEvent.mouseDown(screen.getByTestId('thread-connection-line'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.mouseDown(document.body);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('Remove from thread asks first, then removes that member from that thread and closes', async () => {
    const { onClose } = mount();
    fireEvent.click(screen.getByTestId('member-remove'));
    expect(removeMutate).not.toHaveBeenCalled();
    expect(screen.getByText('Remove Muse from this thread?')).toBeInTheDocument();
    expect(screen.getByText(/Messages not yet delivered to Muse are withdrawn/)).toBeInTheDocument();
    expect(screen.getByText(/What it has already read cannot be taken back/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(removeMutate).toHaveBeenCalledWith({ threadId: 'th_g', agentId: 'a2' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('Escape while the confirmation is open does not close the popover', () => {
    const { onClose } = mount();
    fireEvent.click(screen.getByTestId('member-remove'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByText('Remove Muse from this thread?')).toBeNull();
  });

  it('a refused removal stays open and says why', async () => {
    removeMutate.mockResolvedValue({ ok: false, error: 'conflict', message: 'A thread keeps at least one member.' });
    const { onClose } = mount();
    fireEvent.click(screen.getByTestId('member-remove'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(await screen.findByTestId('member-remove-error')).toHaveTextContent('A thread keeps at least one member.');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('offers no removal when the thread cannot lose a member (a home thread, or its last member)', () => {
    mount({ canRemove: true });
    expect(screen.getByRole('dialog', { name: 'Muse' })).toBeInTheDocument();
    expect(screen.getByTestId('member-remove')).toBeInTheDocument();
    cleanup();
    mount({ canRemove: false });
    const pop = screen.getByRole('dialog', { name: 'Muse' });
    expect(pop).toHaveTextContent('cf/muse/');
    expect(screen.getByTestId('thread-stop')).toBeInTheDocument();
    expect(screen.queryByTestId('member-remove')).toBeNull();
  });

  describe('an agent adopted from another computer (its connection mirrored here)', () => {
    const adopted = (over: Partial<ReturnType<typeof makeConnection>>) =>
      makeAgent({
        ...agent,
        adopted: true,
        connection: makeConnection({
          mirrored: true,
          capabilities: { descriptor: cmaDescriptor, descriptorVersion: 1, observed: { control: '2026-10-07T10:00:00.000Z' } },
          ...over,
        }),
      });

    it('revoked: Reconnect is offered (a new connection made here); Stop is not', () => {
      const onReconnect = vi.fn();
      mount({ agent: adopted({ state: 'revoked' }), onReconnect });
      expect(screen.queryByTestId('thread-stop')).toBeNull();
      expect(screen.queryByTestId('thread-pairing-details')).toBeNull();
      fireEvent.click(screen.getByTestId('thread-reconnect'));
      expect(onReconnect).toHaveBeenCalledWith('a2');
    });

    it('waiting to pair: Pairing details is offered (a new code through the account); Stop is not', () => {
      const onOpenPairing = vi.fn();
      mount({ agent: adopted({ state: 'pending' }), onOpenPairing });
      expect(screen.queryByTestId('thread-stop')).toBeNull();
      expect(screen.queryByTestId('thread-reconnect')).toBeNull();
      fireEvent.click(screen.getByTestId('thread-pairing-details'));
      expect(onOpenPairing).toHaveBeenCalledWith('a2');
    });

    it('stale (not heard from in a long time): says so, offers neither Stop nor actions that need a revoked or pending connection', () => {
      const lastSeenAt = new Date(Date.now() - 3 * 24 * 3_600_000).toISOString();
      mount({ agent: adopted({ state: 'verified', lastSeenAt, verifiedAt: lastSeenAt }) });
      expect(screen.queryByTestId('thread-stop')).toBeNull();
      expect(screen.queryByTestId('thread-reconnect')).toBeNull();
      expect(screen.getByTestId('thread-pairing-details')).toBeInTheDocument();
      expect(screen.getByTestId('thread-connection-line')).toHaveTextContent(/^Quiet since /);
      expect(screen.getByTestId('thread-chips')).toBeInTheDocument();
    });

    it('once this computer made its own connection for it (Reconnect done here), Stop is offered again', () => {
      mount({ agent: adopted({ mirrored: false }) });
      expect(screen.getByTestId('thread-stop')).toBeInTheDocument();
    });
  });

  it('a member without a local agent row shows why there are no controls, and can still be removed', () => {
    mount({ agent: null });
    expect(screen.getByTestId('member-not-here')).toBeInTheDocument();
    expect(screen.queryByTestId('thread-stop')).toBeNull();
    expect(screen.getByTestId('member-remove')).toBeInTheDocument();
  });
});
