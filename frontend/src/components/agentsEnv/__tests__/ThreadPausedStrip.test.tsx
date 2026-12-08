import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { makeMember, makeThread } from './fixtures';

let continueMutate: ReturnType<typeof vi.fn>;

vi.mock('../../../trpc/client', () => ({
  trpc: {
    cyboflow: {
      persistentAgents: {
        continueThread: { get mutate() { return continueMutate; } },
        listAgents: { query: vi.fn().mockResolvedValue([]) },
        listThreads: { query: vi.fn().mockResolvedValue([]) },
      },
      cloud: { openDevicesPage: { mutate: vi.fn() } },
    },
  },
}));

import { ThreadPausedStrip } from '../ThreadPausedStrip';

const group = (round: Partial<ReturnType<typeof makeThread>['round']> = {}) =>
  makeThread({
    id: 'th_g',
    kind: 'group',
    title: 'Launch plan',
    homeAgentId: null,
    members: [makeMember(), makeMember({ agentId: 'a2', handle: 'muse', displayName: 'Muse' })],
    round: { round: 3, autoUsed: 6, limit: 6, paused: true, heldCount: 2, ...round },
  });

beforeEach(() => {
  continueMutate = vi.fn().mockResolvedValue({ ok: true, continued: true, round: { round: 4, autoUsed: 0, limit: 6, paused: false, heldCount: 0 }, released: 2 });
});

describe('ThreadPausedStrip', () => {
  it('a paused thread says it paused after its limit, shows the round count and what is held', () => {
    render(<ThreadPausedStrip thread={group()} />);
    expect(screen.getByTestId('thread-paused-text')).toHaveTextContent('Paused after 6 agent turns');
    expect(screen.getByTestId('thread-paused-round')).toHaveTextContent('Agent turns this round: 6 of 6');
    expect(screen.getByTestId('thread-paused-held')).toHaveTextContent('2 held messages wait for Continue.');
  });

  it('says "1 agent turn" and "1 held message" in the singular, and no held line for none', () => {
    const { unmount } = render(<ThreadPausedStrip thread={group({ autoUsed: 1, limit: 1, heldCount: 1 })} />);
    expect(screen.getByTestId('thread-paused-text')).toHaveTextContent('Paused after 1 agent turn');
    expect(screen.getByTestId('thread-paused-held')).toHaveTextContent('1 held message waits for Continue.');
    unmount();
    render(<ThreadPausedStrip thread={group({ heldCount: 0 })} />);
    expect(screen.queryByTestId('thread-paused-held')).toBeNull();
  });

  it('a limit raised on a paused thread: still paused, the count shows the new usage, and nothing claims the limit was hit', () => {
    render(<ThreadPausedStrip thread={group({ autoUsed: 8, limit: 10 })} />);
    expect(screen.getByTestId('thread-paused-text')).toHaveTextContent(/^Paused$/);
    expect(screen.getByTestId('thread-paused-text')).not.toHaveTextContent('after');
    expect(screen.getByTestId('thread-paused-round')).toHaveTextContent('Agent turns this round: 8 of 10');
    expect(screen.getByTestId('thread-paused-held')).toHaveTextContent('2 held messages wait for Continue.');
    expect(screen.getByTestId('thread-continue')).not.toBeDisabled();
  });

  it('a limit lowered mid-round: the pause names the turns the round actually used, not the new limit', () => {
    render(<ThreadPausedStrip thread={group({ autoUsed: 4, limit: 2 })} />);
    expect(screen.getByTestId('thread-paused-text')).toHaveTextContent('Paused after 4 agent turns');
    expect(screen.getByTestId('thread-paused-round')).toHaveTextContent('Agent turns this round: 4 of 2');
  });

  it('a limit of 0 (only free replies go through) pauses without naming a count of 0', () => {
    render(<ThreadPausedStrip thread={group({ autoUsed: 0, limit: 0, heldCount: 1 })} />);
    expect(screen.getByTestId('thread-paused-text')).toHaveTextContent(/^Paused$/);
    expect(screen.getByTestId('thread-paused-round')).toHaveTextContent('Agent turns this round: 0 of 0');
  });

  it('Continue calls continueThread once for the thread, and cannot be pressed again while it runs', async () => {
    let finish: (v: unknown) => void = () => {};
    continueMutate.mockReturnValue(new Promise((r) => { finish = r; }));
    render(<ThreadPausedStrip thread={group()} />);
    const btn = screen.getByTestId('thread-continue');
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(continueMutate).toHaveBeenCalledTimes(1);
    expect(continueMutate).toHaveBeenCalledWith({ threadId: 'th_g' });
    expect(btn).toBeDisabled();
    finish({ ok: true, continued: true, round: { round: 4, autoUsed: 0, limit: 6, paused: false, heldCount: 0 }, released: 2 });
    await waitFor(() => expect(btn).not.toBeDisabled());
  });

  it('a failure shows its copy and Continue can be tried again', async () => {
    continueMutate.mockResolvedValue({ ok: false, error: 'service_unavailable', message: 'x' });
    render(<ThreadPausedStrip thread={group()} />);
    fireEvent.click(screen.getByTestId('thread-continue'));
    expect(await screen.findByTestId('thread-continue-error')).toHaveTextContent("Couldn't reach the cyboflow Bridge");
    expect(screen.getByTestId('thread-continue')).not.toBeDisabled();
  });

  it('a thrown mutation shows a message too', async () => {
    continueMutate.mockRejectedValue(new Error('boom'));
    render(<ThreadPausedStrip thread={group()} />);
    fireEvent.click(screen.getByTestId('thread-continue'));
    expect(await screen.findByTestId('thread-continue-error')).toBeInTheDocument();
  });

  it('Continue is off while this computer cannot act on the thread', () => {
    render(<ThreadPausedStrip thread={group()} unavailable />);
    expect(screen.getByTestId('thread-continue')).toBeDisabled();
  });

  it('a group thread that has not paused shows only the muted count, and nothing before any turn', () => {
    const { unmount } = render(<ThreadPausedStrip thread={group({ paused: false, autoUsed: 2, heldCount: 0 })} />);
    expect(screen.getByTestId('thread-turns-count')).toHaveTextContent('Agent turns this round: 2 of 6');
    expect(screen.queryByTestId('thread-continue')).toBeNull();
    unmount();
    const { container } = render(<ThreadPausedStrip thread={group({ paused: false, autoUsed: 0, heldCount: 0 })} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('is never shown for an agent\'s own thread', () => {
    const { container } = render(
      <ThreadPausedStrip thread={makeThread({ round: { round: 1, autoUsed: 3, limit: 6, paused: true, heldCount: 1 } })} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
