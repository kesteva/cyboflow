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
      cloud: { unlock: { mutate: vi.fn() } },
    },
  },
}));

import {
  RenameAgentDialog,
  RENAME_HANDLE_HELPER_COPY,
  RENAME_SCOPE_ACCOUNT_COPY,
  RENAME_SCOPE_LOCAL_COPY,
  RENAME_SCOPE_PLACEHOLDER_COPY,
} from '../RenameAgentDialog';
import type { AgentViewT } from '../types';

function mount(agent: AgentViewT = makeAgent()) {
  const onClose = vi.fn();
  render(<RenameAgentDialog agent={agent} isOpen onClose={onClose} />);
  return {
    onClose,
    name: screen.getByTestId('rename-agent-name') as HTMLInputElement,
    handle: screen.getByTestId('rename-agent-handle') as HTMLInputElement,
    submit: screen.getByTestId('rename-agent-submit'),
  };
}

beforeEach(() => {
  renameMutate = vi.fn().mockResolvedValue({ ok: true });
});

describe('RenameAgentDialog', () => {
  it('is prefilled with the name and handle, and cannot be submitted unchanged', () => {
    const { name, handle, submit } = mount();
    expect(name.value).toBe('My dot');
    expect(handle.value).toBe('my-dot');
    expect(submit).toBeDisabled();
    // Only spaces around the same name: still nothing to change.
    fireEvent.change(name, { target: { value: '  My dot ' } });
    expect(submit).toBeDisabled();
    fireEvent.submit(screen.getByTestId('rename-agent-form'));
    expect(renameMutate).not.toHaveBeenCalled();
  });

  it('says what the handle does', () => {
    mount();
    expect(screen.getByText(RENAME_HANDLE_HELPER_COPY)).toBeInTheDocument();
  });

  it('says where the rename lands: the account, this computer, or the name for the account and the handle here', () => {
    const { unmount } = render(<RenameAgentDialog agent={makeAgent()} isOpen onClose={vi.fn()} />);
    expect(screen.getByTestId('rename-agent-scope')).toHaveTextContent(RENAME_SCOPE_LOCAL_COPY);
    unmount();
    const inAccount = render(<RenameAgentDialog agent={makeAgent({ accountHandle: 'my-dot' })} isOpen onClose={vi.fn()} />);
    expect(screen.getByTestId('rename-agent-scope')).toHaveTextContent(RENAME_SCOPE_ACCOUNT_COPY);
    inAccount.unmount();
    const adopted = render(<RenameAgentDialog agent={makeAgent({ adopted: true, accountHandle: 'my-dot' })} isOpen onClose={vi.fn()} />);
    expect(screen.getByTestId('rename-agent-scope')).toHaveTextContent(RENAME_SCOPE_ACCOUNT_COPY);
    adopted.unmount();
    render(
      <RenameAgentDialog
        agent={makeAgent({ handle: 'scout-9f3c', accountHandle: 'scout', registration: 'local_placeholder', adopted: true })}
        isOpen
        onClose={vi.fn()}
      />,
    );
    const scope = screen.getByTestId('rename-agent-scope');
    expect(scope).toHaveTextContent(RENAME_SCOPE_PLACEHOLDER_COPY);
    expect(scope).toHaveTextContent('A new handle applies to this computer only');
  });

  it('blocks an invalid name or handle on the client without calling main', () => {
    const { name, handle, submit } = mount();
    for (const bad of ['   ', 'x'.repeat(81)]) {
      fireEvent.change(name, { target: { value: bad } });
      expect(submit).toBeDisabled();
    }
    expect(screen.getByText('Keep the name under 80 characters.')).toBeInTheDocument();
    fireEvent.change(name, { target: { value: 'My dot' } });
    for (const bad of ['My Dot', 'has_underscore', '-lead', 'a'.repeat(33)]) {
      fireEvent.change(handle, { target: { value: bad } });
      expect(submit).toBeDisabled();
      expect(screen.getByText('Use lowercase letters, digits and dashes (up to 32).')).toBeInTheDocument();
    }
    fireEvent.submit(screen.getByTestId('rename-agent-form'));
    expect(renameMutate).not.toHaveBeenCalled();
  });

  it('a name-only change sends only the name, trimmed, and closes on ok', async () => {
    const { name, submit, onClose } = mount();
    fireEvent.change(name, { target: { value: '  Dot Prime ' } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() => expect(renameMutate).toHaveBeenCalledWith({ agentId: 'a1', displayName: 'Dot Prime' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('a handle-only change sends only the handle; both changed send both', async () => {
    const { name, handle, submit } = mount();
    fireEvent.change(handle, { target: { value: 'dots' } });
    fireEvent.click(submit);
    await waitFor(() => expect(renameMutate).toHaveBeenLastCalledWith({ agentId: 'a1', handle: 'dots' }));
    fireEvent.change(name, { target: { value: 'Dots' } });
    fireEvent.click(submit);
    await waitFor(() => expect(renameMutate).toHaveBeenLastCalledWith({ agentId: 'a1', displayName: 'Dots', handle: 'dots' }));
  });

  it('a rename from another computer while open does not turn Rename on, and is not sent back', async () => {
    const onClose = vi.fn();
    const { rerender } = render(<RenameAgentDialog agent={makeAgent()} isOpen onClose={onClose} />);
    rerender(<RenameAgentDialog agent={makeAgent({ displayName: 'Dot Prime', handle: 'dot-prime' })} isOpen onClose={onClose} />);
    const submit = screen.getByTestId('rename-agent-submit');
    expect((screen.getByTestId('rename-agent-name') as HTMLInputElement).value).toBe('My dot');
    expect(submit).toBeDisabled();
    fireEvent.submit(screen.getByTestId('rename-agent-form'));
    expect(renameMutate).not.toHaveBeenCalled();
    // Editing only the handle sends only the handle, not the stale name the dialog opened with.
    fireEvent.change(screen.getByTestId('rename-agent-handle'), { target: { value: 'dots' } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() => expect(renameMutate).toHaveBeenCalledWith({ agentId: 'a1', handle: 'dots' }));
  });

  it('a taken handle shows under the handle field and keeps the dialog open', async () => {
    renameMutate.mockResolvedValue({ ok: false, error: 'handle_taken', message: 'x', field: 'handle' });
    const { handle, submit, onClose } = mount();
    fireEvent.change(handle, { target: { value: 'taken' } });
    fireEvent.click(submit);
    const copy = await screen.findByText('Another agent already uses this handle.');
    expect(copy.id).toContain('error');
    expect(handle).toHaveAttribute('aria-describedby', copy.id);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.change(handle, { target: { value: 'taken-2' } });
    expect(screen.queryByText('Another agent already uses this handle.')).toBeNull();
  });

  it('a refused name shows under the name field', async () => {
    renameMutate.mockResolvedValue({ ok: false, error: 'invalid_input', message: "The name can't contain control characters.", field: 'displayName' });
    const { name, submit } = mount();
    fireEvent.change(name, { target: { value: 'Dot Prime' } });
    fireEvent.click(submit);
    const copy = await screen.findByText("The name can't contain control characters.");
    expect(name).toHaveAttribute('aria-describedby', copy.id);
  });

  it('a refusal for another reason is shown as it came', async () => {
    renameMutate.mockResolvedValue({ ok: false, error: 'not_signed_in', message: 'Sign in to cyboflow cloud to do this.' });
    const { name, submit, onClose } = mount(makeAgent({ accountHandle: 'my-dot' }));
    fireEvent.change(name, { target: { value: 'Dot Prime' } });
    fireEvent.click(submit);
    expect(await screen.findByRole('alert')).toHaveTextContent('Sign in to cyboflow cloud to do this.');
    expect(onClose).not.toHaveBeenCalled();
  });
});
