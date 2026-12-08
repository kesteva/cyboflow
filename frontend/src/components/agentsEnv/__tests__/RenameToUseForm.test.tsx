import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { makeAgent } from './fixtures';

let renameMutate: ReturnType<typeof vi.fn>;

vi.mock('../../../trpc/client', () => ({
  trpc: {
    cyboflow: {
      persistentAgents: {
        renameAgent: { get mutate() { return renameMutate; } },
        listAgents: { query: vi.fn().mockResolvedValue([]) },
        listThreads: { query: vi.fn().mockResolvedValue([]) },
      },
      cloud: { openDevicesPage: { mutate: vi.fn() } },
    },
  },
}));

import { RenameToUseForm } from '../RenameToUseForm';

const agent = makeAgent({ handle: 'my-dot-1a2b', registration: 'handle_conflict' });

function mount(scope: 'account' | 'this_computer' = 'account') {
  const onClose = vi.fn();
  render(<RenameToUseForm agent={agent} scope={scope} onClose={onClose} />);
  return { onClose, input: screen.getByTestId('rename-to-use-input'), submit: screen.getByTestId('rename-to-use-submit') };
}

beforeEach(() => {
  renameMutate = vi.fn().mockResolvedValue({ ok: true });
});

describe('RenameToUseForm', () => {
  it('says that renaming changes the cf/<handle>/ branch prefix', () => {
    mount();
    expect(screen.getByText(/changes this agent's cf\/<handle>\/ branch prefix/)).toBeInTheDocument();
  });

  it('says where the rename lands: all your computers, or this computer only', () => {
    mount('account');
    expect(screen.getByText(/branch prefix on all your computers/)).toBeInTheDocument();
  });

  it('a rename for this computer only says the other computers keep theirs', () => {
    mount('this_computer');
    expect(screen.getByText(/on this computer only\. Your other computers keep theirs\./)).toBeInTheDocument();
    expect(screen.queryByText(/all your computers/)).toBeNull();
  });

  it('cannot be submitted empty, and fires nothing on its own', () => {
    const { submit } = mount();
    expect(submit).toBeDisabled();
    expect(renameMutate).not.toHaveBeenCalled();
  });

  it('rejects an invalid handle on the client without calling main', () => {
    const { input, submit } = mount();
    for (const bad of ['My Dot', 'has_underscore', '-lead', 'trail-', 'a'.repeat(33), 'ünï']) {
      fireEvent.change(input, { target: { value: bad } });
      expect(submit).toBeDisabled();
      expect(screen.getByText('Use lowercase letters, digits and dashes (up to 32).')).toBeInTheDocument();
    }
    fireEvent.submit(screen.getByTestId('rename-to-use-form'));
    expect(renameMutate).not.toHaveBeenCalled();
  });

  it('refuses the handle it already has', () => {
    const { input, submit } = mount();
    fireEvent.change(input, { target: { value: 'my-dot-1a2b' } });
    expect(submit).toBeDisabled();
    expect(screen.getByText(/That is the handle it has now/)).toBeInTheDocument();
  });

  it('a valid handle is sent for that agent and the form closes on success', async () => {
    const { input, submit, onClose } = mount();
    fireEvent.change(input, { target: { value: 'my-dot' } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() => expect(renameMutate).toHaveBeenCalledWith({ agentId: 'a1', handle: 'my-dot' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('a handle another agent holds shows field copy and keeps the form open', async () => {
    renameMutate.mockResolvedValue({ ok: false, error: 'handle_taken', message: 'x', field: 'handle' });
    const { input, submit, onClose } = mount();
    fireEvent.change(input, { target: { value: 'taken' } });
    fireEvent.click(submit);
    expect(await screen.findByText('Another agent already uses this handle.')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    // Editing the field clears the server's answer.
    fireEvent.change(input, { target: { value: 'taken-2' } });
    expect(screen.queryByText('Another agent already uses this handle.')).toBeNull();
  });

  it('a refusal for another reason is shown as it came', async () => {
    renameMutate.mockResolvedValue({ ok: false, error: 'not_signed_in', message: 'Sign in to cyboflow cloud to do this.' });
    const { input, submit } = mount();
    fireEvent.change(input, { target: { value: 'fresh' } });
    fireEvent.click(submit);
    expect(await screen.findByText('Sign in to cyboflow cloud to do this.')).toBeInTheDocument();
  });

  it('a thrown call is shown, not swallowed', async () => {
    renameMutate.mockRejectedValue(new Error('boom'));
    const { input, submit } = mount();
    fireEvent.change(input, { target: { value: 'fresh' } });
    fireEvent.click(submit);
    expect(await screen.findByText('boom')).toBeInTheDocument();
  });
});
