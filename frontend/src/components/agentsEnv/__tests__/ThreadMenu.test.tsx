import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { makeMember, makeThread } from './fixtures';

let deleteMutate: ReturnType<typeof vi.fn>;

vi.mock('../../../trpc/client', () => ({
  trpc: {
    cyboflow: {
      persistentAgents: {
        updateThread: { mutate: vi.fn() },
        deleteThread: { get mutate() { return deleteMutate; } },
        listAgents: { query: vi.fn().mockResolvedValue([]) },
        listThreads: { query: vi.fn().mockResolvedValue([]) },
      },
      cloud: { unlock: { mutate: vi.fn() } },
    },
  },
}));

import { ThreadMenu, DELETE_REFUSED_COPY } from '../ThreadMenu';
import {
  THREAD_CLEAR_CONFIRM_MESSAGE,
  THREAD_DELETE_CONFIRM_MESSAGE,
} from '../../settings/cloud/historyCopy';

const home = makeThread({ id: 'a1', kind: 'home', homeAgentId: 'a1', members: [makeMember({ agentId: 'a1' })] });
const group = makeThread({ id: 't1', kind: 'group', title: 'Launch plan' });

beforeEach(() => {
  deleteMutate = vi.fn().mockResolvedValue({ ok: true, opId: 'del:1', action: 'delete', state: 'pending' });
});

describe('ThreadMenu confirmations', () => {
  it('Delete thread everywhere says a vendor cannot be recalled, and Cancel deletes nothing', async () => {
    render(<ThreadMenu thread={group} onError={vi.fn()} />);
    fireEvent.click(screen.getByTestId('thread-menu'));
    fireEvent.click(screen.getByRole('button', { name: 'Delete thread everywhere…' }));
    expect(screen.getByText(THREAD_DELETE_CONFIRM_MESSAGE)).toHaveTextContent(/already read cannot be recalled/);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(deleteMutate).not.toHaveBeenCalled();
  });

  it('a home thread says Clear, and its confirmation says the same about the vendor', async () => {
    render(<ThreadMenu thread={home} onError={vi.fn()} />);
    fireEvent.click(screen.getByTestId('thread-menu'));
    fireEvent.click(screen.getByRole('button', { name: 'Clear thread everywhere…' }));
    expect(screen.getByText(THREAD_CLEAR_CONFIRM_MESSAGE)).toHaveTextContent(/already read cannot be recalled/);
    fireEvent.click(screen.getByRole('button', { name: 'Clear everywhere' }));
    await waitFor(() => expect(deleteMutate).toHaveBeenCalledWith({ threadId: 'a1' }));
  });

  it('a delete cyboflow cloud refused says nothing was deleted', async () => {
    deleteMutate.mockResolvedValue({ ok: true, opId: 'del:1', action: 'delete', state: 'refused' });
    const onError = vi.fn();
    render(<ThreadMenu thread={group} onError={onError} />);
    fireEvent.click(screen.getByTestId('thread-menu'));
    fireEvent.click(screen.getByRole('button', { name: 'Delete thread everywhere…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete everywhere' }));
    await waitFor(() => expect(onError).toHaveBeenLastCalledWith(DELETE_REFUSED_COPY));
  });
});
