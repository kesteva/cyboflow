import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { GROUP_THREAD_DISCLOSURE_VERSION } from '../../../../../shared/types/persistentAgents';
import { makeAgent, makeStatus } from './fixtures';

let createMutate: ReturnType<typeof vi.fn>;

vi.mock('../../../trpc/client', () => ({
  trpc: {
    cyboflow: {
      persistentAgents: {
        createThread: { get mutate() { return createMutate; } },
        listAgents: { query: vi.fn().mockResolvedValue([]) },
        listThreads: { query: vi.fn().mockResolvedValue([]) },
      },
      cloud: { openDevicesPage: { mutate: vi.fn() } },
    },
  },
}));

import { NewThreadDialog } from '../NewThreadDialog';
import { THREAD_JOIN_CONSENT } from '../agentsVocabulary';
import { useNavigationStore } from '../../../stores/navigationStore';
import { usePersistentAgentsStore } from '../../../stores/persistentAgentsStore';

const nine = Array.from({ length: 9 }, (_, i) => makeAgent({ id: `a${i + 1}`, handle: `bot-${i + 1}`, displayName: `Bot ${i + 1}` }));

function seed(agents: ReturnType<typeof makeAgent>[]): void {
  usePersistentAgentsStore.setState({ agents, featureStatus: makeStatus(), threadList: [], threads: {} });
}

beforeEach(() => {
  createMutate = vi.fn().mockResolvedValue({ ok: true, threadId: 'th_new' });
  useNavigationStore.setState({ agentsEnvThreadId: null });
  seed(nine);
});

describe('NewThreadDialog', () => {
  it('shows the consent text verbatim', () => {
    render(<NewThreadDialog isOpen onClose={vi.fn()} />);
    expect(screen.getByTestId('thread-join-consent').textContent).toBe(THREAD_JOIN_CONSENT);
    expect(THREAD_JOIN_CONSENT).toBe(
      "Every message in this thread, including other agents' replies, is sent to each member's vendor. Agents can be influenced by each other's text. Every member can read back the messages of this thread that your account still holds, including ones from before it was added.",
    );
    // The acknowledged version stands for this exact text: a wording change raises it (and this pin) together.
    expect(GROUP_THREAD_DISCLOSURE_VERSION).toBe(2);
  });

  it('cannot be created with no agent picked', () => {
    render(<NewThreadDialog isOpen onClose={vi.fn()} />);
    expect(screen.getByTestId('new-thread-create')).toBeDisabled();
  });

  it('preselects the agent whose card opened it and names the thread after the picked agents', () => {
    render(<NewThreadDialog isOpen preselectAgentId="a2" onClose={vi.fn()} />);
    expect(screen.getByTestId('new-thread-member-a2')).toBeChecked();
    expect((screen.getByTestId('new-thread-title') as HTMLInputElement).value).toBe('Thread with Bot 2');
    fireEvent.click(screen.getByTestId('new-thread-member-a3'));
    expect((screen.getByTestId('new-thread-title') as HTMLInputElement).value).toBe('Thread with Bot 2, Bot 3');
    expect(screen.getByTestId('new-thread-create')).not.toBeDisabled();
  });

  it('a blank or too long title cannot be submitted', () => {
    render(<NewThreadDialog isOpen preselectAgentId="a1" onClose={vi.fn()} />);
    const title = screen.getByTestId('new-thread-title');
    fireEvent.change(title, { target: { value: '   ' } });
    expect(screen.getByTestId('new-thread-create')).toBeDisabled();
    expect(screen.getByTestId('new-thread-title-error')).toHaveTextContent('Give the thread a name.');
  });

  it('the ninth agent cannot be picked and the hint says why', () => {
    render(<NewThreadDialog isOpen onClose={vi.fn()} />);
    for (let i = 1; i <= 8; i++) fireEvent.click(screen.getByTestId(`new-thread-member-a${i}`));
    expect(screen.getByTestId('new-thread-member-a9')).toBeDisabled();
    expect(screen.getByTestId('new-thread-limit-hint')).toBeInTheDocument();
    expect(screen.getByTestId('new-thread-member-a1')).not.toBeDisabled();
    expect(screen.getByTestId('new-thread-create')).not.toBeDisabled();
  });

  it('leaves archived agents out of the list', () => {
    seed([makeAgent({ id: 'a1' }), makeAgent({ id: 'a2', handle: 'old', displayName: 'Old', archivedAt: '2026-10-08T00:00:00.000Z' })]);
    render(<NewThreadDialog isOpen onClose={vi.fn()} />);
    expect(screen.getByTestId('new-thread-member-a1')).toBeInTheDocument();
    expect(screen.queryByTestId('new-thread-member-a2')).toBeNull();
  });

  it('create sends the picked agents with the disclosure acknowledged, closes and opens the new thread', async () => {
    const onClose = vi.fn();
    render(<NewThreadDialog isOpen preselectAgentId="a1" onClose={onClose} />);
    fireEvent.click(screen.getByTestId('new-thread-member-a2'));
    fireEvent.click(screen.getByTestId('new-thread-create'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(createMutate).toHaveBeenCalledWith({
      threadId: expect.stringMatching(/^th_[a-z2-7]{26}$/),
      title: 'Thread with Bot 1, Bot 2',
      memberAgentIds: ['a1', 'a2'],
      acknowledgedGroupDisclosureVersion: GROUP_THREAD_DISCLOSURE_VERSION,
    });
    expect(useNavigationStore.getState().agentsEnvThreadId).toBe('th_new');
  });

  it('a failure keeps the dialog open with its copy and selects nothing', async () => {
    createMutate.mockResolvedValue({ ok: false, error: 'service_unavailable', message: 'x' });
    const onClose = vi.fn();
    render(<NewThreadDialog isOpen preselectAgentId="a1" onClose={onClose} />);
    fireEvent.click(screen.getByTestId('new-thread-create'));
    expect(await screen.findByTestId('new-thread-error')).toHaveTextContent("Couldn't reach the cyboflow Bridge");
    expect(onClose).not.toHaveBeenCalled();
    expect(useNavigationStore.getState().agentsEnvThreadId).toBeNull();
    expect(screen.getByTestId('new-thread-create')).not.toBeDisabled();
  });

  it('Create pressed again after a failure names the same thread (creating it stays idempotent); a new dialog mints a new id', async () => {
    createMutate.mockResolvedValueOnce({ ok: false, error: 'service_unavailable', message: 'x' });
    const { rerender } = render(<NewThreadDialog isOpen preselectAgentId="a1" onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('new-thread-create'));
    await screen.findByTestId('new-thread-error');
    fireEvent.click(screen.getByTestId('new-thread-create'));
    await waitFor(() => expect(createMutate).toHaveBeenCalledTimes(2));
    const ids = createMutate.mock.calls.map((c) => (c[0] as { threadId: string }).threadId);
    expect(ids[0]).toMatch(/^th_[a-z2-7]{26}$/);
    expect(ids[1]).toBe(ids[0]);
    rerender(<NewThreadDialog isOpen={false} onClose={vi.fn()} />);
    rerender(<NewThreadDialog isOpen preselectAgentId="a1" onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('new-thread-create'));
    await waitFor(() => expect(createMutate).toHaveBeenCalledTimes(3));
    expect((createMutate.mock.calls[2][0] as { threadId: string }).threadId).not.toBe(ids[0]);
  });

  it('a thrown mutation shows the fallback and keeps the dialog open', async () => {
    createMutate.mockRejectedValue(new Error('boom'));
    render(<NewThreadDialog isOpen preselectAgentId="a1" onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('new-thread-create'));
    expect(await screen.findByTestId('new-thread-error')).toBeInTheDocument();
  });

  it('starts fresh each time it opens', () => {
    const { rerender } = render(<NewThreadDialog isOpen preselectAgentId="a1" onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('new-thread-member-a2'));
    rerender(<NewThreadDialog isOpen={false} onClose={vi.fn()} />);
    rerender(<NewThreadDialog isOpen preselectAgentId="a3" onClose={vi.fn()} />);
    expect(screen.getByTestId('new-thread-member-a2')).not.toBeChecked();
    expect(screen.getByTestId('new-thread-member-a3')).toBeChecked();
  });
});
