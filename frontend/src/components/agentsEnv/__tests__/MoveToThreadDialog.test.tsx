import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { makeAgent, makeMember, makeMessage, makeStatus, makeThread } from './fixtures';

let moveMutate: ReturnType<typeof vi.fn>;

vi.mock('../../../trpc/client', () => ({
  trpc: {
    cyboflow: {
      persistentAgents: {
        moveToThread: { get mutate() { return moveMutate; } },
        listAgents: { query: vi.fn().mockResolvedValue([]) },
        listThreads: { query: vi.fn().mockResolvedValue([]) },
      },
      cloud: { openDevicesPage: { mutate: vi.fn() } },
    },
  },
}));

import { MoveToThreadDialog, MOVE_TO_THREAD_COPY } from '../MoveToThreadDialog';
import { usePersistentAgentsStore } from '../../../stores/persistentAgentsStore';

const members = [
  makeMember({ agentId: 'a1', handle: 'duet', displayName: 'Duet' }),
  makeMember({ agentId: 'a2', handle: 'muse', displayName: 'Muse' }),
  makeMember({ agentId: 'a3', handle: 'dot', displayName: 'Dot' }),
];
const groupA = makeThread({ id: 'th_a', kind: 'group', title: 'Launch plan', homeAgentId: null, members });
const groupB = makeThread({ id: 'th_b', kind: 'group', title: 'Retro', homeAgentId: null, members: members.slice(0, 2) });
const msg = (over: Parameters<typeof makeMessage>[0] = {}) =>
  makeMessage({
    id: 'm1',
    sender: { kind: 'agent', agentId: 'a1', handle: 'duet', displayName: 'Duet' },
    moveTargetThreadIds: ['th_a', 'th_b'],
    ...over,
  });

beforeEach(() => {
  moveMutate = vi.fn().mockResolvedValue({ ok: true, threadId: 'th_a', recordId: 'rec_1' });
  usePersistentAgentsStore.setState({
    agents: [makeAgent()],
    featureStatus: makeStatus(),
    threadList: [makeThread(), groupA, groupB],
    threads: {},
  });
});

describe('MoveToThreadDialog', () => {
  it('is closed without a message, and opens once it is given one', () => {
    const { rerender } = render(<MoveToThreadDialog message={null} onClose={vi.fn()} />);
    expect(screen.queryByTestId('move-to-thread-dialog')).toBeNull();
    rerender(<MoveToThreadDialog message={msg()} onClose={vi.fn()} />);
    expect(screen.getByTestId('move-to-thread-dialog')).toBeInTheDocument();
    rerender(<MoveToThreadDialog message={null} onClose={vi.fn()} />);
    expect(screen.queryByTestId('move-to-thread-dialog')).toBeNull();
  });

  it('lists the groups the message says its agent is in, by their titles', () => {
    render(<MoveToThreadDialog message={msg()} onClose={vi.fn()} />);
    expect(screen.getByTestId('move-target-th_a')).toBeInTheDocument();
    expect(screen.getByTestId('move-target-th_b')).toBeInTheDocument();
    expect(screen.getByText('Launch plan')).toBeInTheDocument();
    expect(screen.getByText('Retro')).toBeInTheDocument();
    expect(screen.getByTestId('move-to-thread-copy').textContent).toBe(MOVE_TO_THREAD_COPY);
  });

  it('leaves out a target that is archived, deleted or not in the list', () => {
    usePersistentAgentsStore.setState({
      threadList: [makeThread(), groupA, { ...groupB, archived: true }],
    });
    render(<MoveToThreadDialog message={msg({ moveTargetThreadIds: ['th_a', 'th_b', 'th_zz'] })} onClose={vi.fn()} />);
    expect(screen.getByTestId('move-target-th_a')).toBeInTheDocument();
    expect(screen.queryByTestId('move-target-th_b')).toBeNull();
    expect(screen.queryByTestId('move-target-th_zz')).toBeNull();
  });

  it('Move stays off until a thread is picked; the author is not offered as an addressee', () => {
    render(<MoveToThreadDialog message={msg()} onClose={vi.fn()} />);
    expect(screen.getByTestId('move-to-thread-submit')).toBeDisabled();
    fireEvent.click(screen.getByTestId('move-target-th_a'));
    expect(screen.getByTestId('move-to-thread-submit')).not.toBeDisabled();
    expect(screen.queryByTestId('move-address-a1')).toBeNull();
    expect(screen.getByTestId('move-address-a2')).toBeInTheDocument();
    expect(screen.getByTestId('move-address-a3')).toBeInTheDocument();
  });

  it('moves addressing nobody unless members are ticked', async () => {
    const onClose = vi.fn();
    render(<MoveToThreadDialog message={msg()} onClose={onClose} />);
    fireEvent.click(screen.getByTestId('move-target-th_b'));
    fireEvent.click(screen.getByTestId('move-to-thread-submit'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(moveMutate).toHaveBeenCalledWith({ messageId: 'm1', threadId: 'th_b', mentions: [] });
  });

  it('moves with the members ticked as the addressed ones, and picking another thread clears the ticks', async () => {
    render(<MoveToThreadDialog message={msg()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('move-target-th_a'));
    fireEvent.click(screen.getByTestId('move-address-a3'));
    fireEvent.click(screen.getByTestId('move-target-th_b'));
    fireEvent.click(screen.getByTestId('move-target-th_a'));
    expect(screen.getByTestId('move-address-a3')).not.toBeChecked();
    fireEvent.click(screen.getByTestId('move-address-a2'));
    fireEvent.click(screen.getByTestId('move-address-a3'));
    fireEvent.click(screen.getByTestId('move-to-thread-submit'));
    await waitFor(() => expect(moveMutate).toHaveBeenCalledTimes(1));
    expect(moveMutate).toHaveBeenCalledWith({ messageId: 'm1', threadId: 'th_a', mentions: ['a2', 'a3'] });
  });

  it('with a single target it is already picked', () => {
    render(<MoveToThreadDialog message={msg({ moveTargetThreadIds: ['th_a'] })} onClose={vi.fn()} />);
    expect(screen.getByTestId('move-target-th_a')).toBeChecked();
    expect(screen.getByTestId('move-to-thread-submit')).not.toBeDisabled();
  });

  it('a refusal keeps the dialog open with its copy', async () => {
    moveMutate.mockResolvedValue({ ok: false, error: 'service_unavailable', message: 'x' });
    const onClose = vi.fn();
    render(<MoveToThreadDialog message={msg({ moveTargetThreadIds: ['th_a'] })} onClose={onClose} />);
    fireEvent.click(screen.getByTestId('move-to-thread-submit'));
    expect(await screen.findByTestId('move-to-thread-error')).toHaveTextContent("Couldn't reach the cyboflow Bridge");
    expect(onClose).not.toHaveBeenCalled();
  });

  it('says so when none of the groups can be moved to any more', () => {
    usePersistentAgentsStore.setState({ threadList: [makeThread()] });
    render(<MoveToThreadDialog message={msg()} onClose={vi.fn()} />);
    expect(screen.getByTestId('move-to-thread-none')).toBeInTheDocument();
    expect(screen.queryByTestId('move-to-thread-submit')).toBeNull();
  });
});
