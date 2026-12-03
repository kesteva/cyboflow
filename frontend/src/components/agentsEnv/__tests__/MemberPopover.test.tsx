import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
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
    mount({ canRemove: false });
    expect(screen.queryByTestId('member-remove')).toBeNull();
  });

  it('a member without a local agent row shows why there are no controls, and can still be removed', () => {
    mount({ agent: null });
    expect(screen.getByTestId('member-not-here')).toBeInTheDocument();
    expect(screen.queryByTestId('thread-stop')).toBeNull();
    expect(screen.getByTestId('member-remove')).toBeInTheDocument();
  });
});
