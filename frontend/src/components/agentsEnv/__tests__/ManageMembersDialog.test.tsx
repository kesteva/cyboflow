import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { GROUP_THREAD_DISCLOSURE_VERSION } from '../../../../../shared/types/persistentAgents';
import { makeAgent, makeMember, makeStatus, makeThread } from './fixtures';

let addMutate: ReturnType<typeof vi.fn>;

vi.mock('../../../trpc/client', () => ({
  trpc: {
    cyboflow: {
      persistentAgents: {
        addThreadMember: { get mutate() { return addMutate; } },
        listAgents: { query: vi.fn().mockResolvedValue([]) },
        listThreads: { query: vi.fn().mockResolvedValue([]) },
      },
      cloud: { openDevicesPage: { mutate: vi.fn() } },
    },
  },
}));

import { ManageMembersDialog } from '../ManageMembersDialog';
import { SHARE_LAST20_HELPER, THREAD_JOIN_CONSENT, removeMemberCopy } from '../agentsVocabulary';
import { usePersistentAgentsStore } from '../../../stores/persistentAgentsStore';

const agents = Array.from({ length: 10 }, (_, i) => makeAgent({ id: `a${i + 1}`, handle: `bot-${i + 1}`, displayName: `Bot ${i + 1}` }));
const threadWith = (n: number) =>
  makeThread({
    id: 'th_g',
    kind: 'group',
    title: 'Launch plan',
    homeAgentId: null,
    members: agents.slice(0, n).map((a) => makeMember({ agentId: a.id, handle: a.handle, displayName: a.displayName })),
  });

beforeEach(() => {
  addMutate = vi.fn().mockResolvedValue({ ok: true });
  usePersistentAgentsStore.setState({ agents, featureStatus: makeStatus(), threadList: [], threads: {} });
});

describe('ManageMembersDialog', () => {
  it('lists only agents that are not in the thread yet and not archived', () => {
    usePersistentAgentsStore.setState({
      agents: [...agents.slice(0, 4), makeAgent({ id: 'old', handle: 'old', displayName: 'Old', archivedAt: '2026-10-08T00:00:00.000Z' })],
    });
    render(<ManageMembersDialog isOpen thread={threadWith(2)} onClose={vi.fn()} />);
    expect(screen.queryByTestId('add-member-agent-a1')).toBeNull();
    expect(screen.queryByTestId('add-member-agent-a2')).toBeNull();
    expect(screen.getByTestId('add-member-agent-a3')).toBeInTheDocument();
    expect(screen.getByTestId('add-member-agent-a4')).toBeInTheDocument();
    expect(screen.queryByTestId('add-member-agent-old')).toBeNull();
  });

  it('shows the same consent text the New thread dialog shows, verbatim', () => {
    render(<ManageMembersDialog isOpen thread={threadWith(2)} onClose={vi.fn()} />);
    expect(screen.getByTestId('thread-join-consent').textContent).toBe(THREAD_JOIN_CONSENT);
    expect(THREAD_JOIN_CONSENT).toContain(
      'Every member can read back the messages of this thread that your account still holds, including ones from before it was added.',
    );
  });

  it('explains that the share choice only controls what is sent now', () => {
    render(<ManageMembersDialog isOpen thread={threadWith(2)} onClose={vi.fn()} />);
    expect(screen.getByTestId('add-member-share-helper').textContent).toBe(SHARE_LAST20_HELPER);
    expect(SHARE_LAST20_HELPER).toBe(
      'Sends the last 20 messages to the agent now. It can read back the messages your account still holds either way.',
    );
  });

  it('shares nothing by default; Add stays off until an agent is picked', async () => {
    const onClose = vi.fn();
    render(<ManageMembersDialog isOpen thread={threadWith(2)} onClose={onClose} />);
    expect(screen.getByTestId('add-member-submit')).toBeDisabled();
    expect(screen.getByTestId('add-member-share-none')).toBeChecked();
    fireEvent.click(screen.getByTestId('add-member-agent-a3'));
    fireEvent.click(screen.getByTestId('add-member-submit'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(addMutate).toHaveBeenCalledWith({
      threadId: 'th_g',
      agentId: 'a3',
      share: 'none',
      acknowledgedGroupDisclosureVersion: GROUP_THREAD_DISCLOSURE_VERSION,
    });
  });

  it('"Share the last 20 messages" sends last20, and only when chosen', async () => {
    render(<ManageMembersDialog isOpen thread={threadWith(2)} onClose={vi.fn()} />);
    expect(screen.getByRole('radio', { name: 'Share the last 20 messages' })).not.toBeChecked();
    fireEvent.click(screen.getByTestId('add-member-agent-a4'));
    fireEvent.click(screen.getByRole('radio', { name: 'Share the last 20 messages' }));
    fireEvent.click(screen.getByTestId('add-member-submit'));
    await waitFor(() => expect(addMutate).toHaveBeenCalledTimes(1));
    expect(addMutate.mock.calls[0][0]).toMatchObject({ agentId: 'a4', share: 'last20' });
  });

  it('at 8 members nothing can be added and the dialog says why', () => {
    render(<ManageMembersDialog isOpen thread={threadWith(8)} onClose={vi.fn()} />);
    expect(screen.getByTestId('add-member-full')).toBeInTheDocument();
    expect(screen.queryByTestId('add-member-agent-a9')).toBeNull();
    expect(screen.getByTestId('add-member-submit')).toBeDisabled();
  });

  it('when every agent is in already it says so', () => {
    usePersistentAgentsStore.setState({ agents: agents.slice(0, 2) });
    render(<ManageMembersDialog isOpen thread={threadWith(2)} onClose={vi.fn()} />);
    expect(screen.getByTestId('add-member-none')).toBeInTheDocument();
    expect(screen.getByTestId('add-member-submit')).toBeDisabled();
  });

  it('a refusal keeps the dialog open with its copy', async () => {
    addMutate.mockResolvedValue({ ok: false, error: 'service_unavailable', message: 'x' });
    const onClose = vi.fn();
    render(<ManageMembersDialog isOpen thread={threadWith(2)} onClose={onClose} />);
    fireEvent.click(screen.getByTestId('add-member-agent-a3'));
    fireEvent.click(screen.getByTestId('add-member-submit'));
    expect(await screen.findByTestId('add-member-error')).toHaveTextContent("Couldn't reach the cyboflow Bridge");
    expect(onClose).not.toHaveBeenCalled();
  });

  it('the remove copy says undelivered messages are withdrawn and what was read cannot be taken back', () => {
    expect(removeMemberCopy('Muse')).toBe(
      "Messages not yet delivered to Muse are withdrawn, and it stops getting this thread's messages. What it has already read cannot be taken back.",
    );
  });
});
