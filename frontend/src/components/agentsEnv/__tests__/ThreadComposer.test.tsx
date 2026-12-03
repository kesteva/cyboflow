import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ThreadComposer, type ComposerMember } from '../ThreadComposer';
import { makeAgent, makeConnection } from './fixtures';

function asMember(agent: ReturnType<typeof makeAgent>): ComposerMember {
  return { agentId: agent.id, handle: agent.handle, displayName: agent.displayName, agent };
}

function setup(over: Parameters<typeof makeAgent>[0] = {}, onSend = vi.fn().mockResolvedValue({ ok: true, messageId: 'm1' })) {
  const onReconnect = vi.fn();
  const agent = makeAgent(over);
  render(<ThreadComposer members={[asMember(agent)]} placeholderName={agent.displayName} onSend={onSend} onReconnect={onReconnect} />);
  return { onSend, onReconnect, input: screen.getByTestId('thread-composer-input') as HTMLTextAreaElement };
}

const duet = makeAgent({ id: 'a1', handle: 'duet', displayName: 'Duet' });
const muse = makeAgent({ id: 'a2', handle: 'muse', displayName: 'Muse' });
const duet2 = makeAgent({ id: 'a3', handle: 'duet-2', displayName: 'Duet two' });

function setupGroup(members = [duet, muse, duet2], onSend = vi.fn().mockResolvedValue({ ok: true, messageId: 'm1' })) {
  render(<ThreadComposer members={members.map(asMember)} placeholderName="Launch plan" onSend={onSend} />);
  return { onSend, input: screen.getByTestId('thread-composer-input') as HTMLTextAreaElement };
}

/** Type `value` with the caret at its end. */
function type(input: HTMLTextAreaElement, value: string): void {
  fireEvent.change(input, { target: { value } });
  input.setSelectionRange(value.length, value.length);
  fireEvent.select(input);
}

describe('ThreadComposer', () => {
  it('Enter sends the trimmed text and clears on success', async () => {
    const { onSend, input } = setup();
    fireEvent.change(input, { target: { value: '  hello there  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('hello there', []));
    await waitFor(() => expect(input.value).toBe(''));
  });

  it('Shift+Enter does not send', () => {
    const { onSend, input } = setup();
    fireEvent.change(input, { target: { value: 'line one' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('Enter during IME composition does not send', () => {
    const { onSend, input } = setup();
    fireEvent.change(input, { target: { value: 'こんにち' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('empty and whitespace-only text cannot be sent', () => {
    const { onSend, input } = setup();
    expect(screen.getByTestId('thread-send')).toBeDisabled();
    fireEvent.change(input, { target: { value: '   ' } });
    expect(screen.getByTestId('thread-send')).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('60 KB is the most a message can be: 61,440 bytes send, 61,441 do not', () => {
    const { input } = setup();
    fireEvent.change(input, { target: { value: 'a'.repeat(61_440) } });
    expect(screen.getByTestId('thread-send')).not.toBeDisabled();
    expect(screen.getByTestId('thread-composer-counter')).toHaveTextContent('60 KB of 60 KB');
    fireEvent.change(input, { target: { value: 'a'.repeat(61_441) } });
    expect(screen.getByTestId('thread-send')).toBeDisabled();
    expect(screen.getByTestId('thread-composer-counter')).toHaveTextContent('Too long (61 KB of 60 KB)');
  });

  it('shows no counter far below the limit', () => {
    const { input } = setup();
    fireEvent.change(input, { target: { value: 'a'.repeat(1000) } });
    expect(screen.queryByTestId('thread-composer-counter')).toBeNull();
  });

  it('the limit counts UTF-8 bytes, not characters', () => {
    const { input } = setup();
    // 40,000 two-byte characters = 80,000 bytes
    fireEvent.change(input, { target: { value: 'é'.repeat(40_000) } });
    expect(screen.getByTestId('thread-send')).toBeDisabled();
  });

  it('a revoked failure shows its copy, keeps the text and offers Reconnect…', async () => {
    const onSend = vi.fn().mockResolvedValue({ ok: false, error: 'connection_revoked', message: 'x' });
    const { input, onReconnect } = setup({}, onSend);
    fireEvent.change(input, { target: { value: 'keep me' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "This agent's connection was revoked. Use Reconnect to keep messaging in this thread.",
    );
    expect(input.value).toBe('keep me');
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect…' }));
    expect(onReconnect).toHaveBeenCalledWith('a1');
  });

  it('no connection disables the textarea with the reason as placeholder', () => {
    const { input } = setup({ connection: null });
    expect(input).toBeDisabled();
    expect(input.placeholder).toBe('Not connected');
  });

  it('a revoked connection is disabled; a pending one is not', () => {
    const { input } = setup({ connection: makeConnection({ state: 'revoked' }) });
    expect(input).toBeDisabled();
    expect(input.placeholder).toBe('Connection revoked');
  });

  it('pending stays enabled (messages queue in the outbox)', () => {
    const { input } = setup({ connection: makeConnection({ state: 'pending' }) });
    expect(input).not.toBeDisabled();
    expect(input.placeholder).toBe('Message My dot…');
  });

  it('a single-member thread offers no mention list', () => {
    const { input } = setup();
    type(input, '@');
    expect(screen.queryByTestId('mention-list')).toBeNull();
  });
});

describe('ThreadComposer in a group thread', () => {
  it('typing @ lists only the current members, filtered as you type', () => {
    const { input } = setupGroup();
    type(input, 'hello @');
    const list = screen.getByTestId('mention-list');
    expect(list).toHaveTextContent('@duet');
    expect(list).toHaveTextContent('@muse');
    expect(list).toHaveTextContent('@duet-2');
    type(input, 'hello @mu');
    expect(screen.getByTestId('mention-list')).toHaveTextContent('@muse');
    expect(screen.getByTestId('mention-list')).not.toHaveTextContent('@duet');
    type(input, 'hello @zz');
    expect(screen.queryByTestId('mention-list')).toBeNull();
  });

  it('an @ inside a word is not a mention', () => {
    const { input } = setupGroup();
    type(input, 'mail me@mu');
    expect(screen.queryByTestId('mention-list')).toBeNull();
  });

  it('Enter picks the highlighted handle and inserts "@handle " instead of sending', () => {
    const { input, onSend } = setupGroup();
    type(input, 'ask @mu');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.value).toBe('ask @muse ');
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByTestId('mention-list')).toBeNull();
  });

  it('arrow keys move the highlight and Tab picks', () => {
    const { input } = setupGroup();
    type(input, '@');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByTestId('mention-option-a2')).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(screen.getByTestId('mention-option-a1')).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(input.value).toBe('@muse ');
  });

  it('Escape closes the list without picking, and Enter then sends', async () => {
    const { input, onSend } = setupGroup();
    type(input, 'hi @mu');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('mention-list')).toBeNull();
    expect(input.value).toBe('hi @mu');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('hi @mu', []));
  });

  it('clicking an option inserts it', () => {
    const { input } = setupGroup();
    type(input, '@d');
    fireEvent.mouseDown(screen.getByTestId('mention-option-a3'));
    expect(input.value).toBe('@duet-2 ');
  });

  it('send passes the members named as agent ids, whole tokens only', async () => {
    const { input, onSend } = setupGroup();
    type(input, '@duet-2 and @muse please look, @duet-9 too');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('@duet-2 and @muse please look, @duet-9 too', ['a3', 'a2']));
  });

  it('with no mention the list of mentions is empty (everyone is addressed)', async () => {
    const { input, onSend } = setupGroup();
    type(input, 'hello all');
    fireEvent.click(screen.getByTestId('thread-send'));
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('hello all', []));
  });

  it('the counter and limit are the same 60 KB as in a one-member thread', () => {
    const { input } = setupGroup();
    fireEvent.change(input, { target: { value: 'a'.repeat(61_441) } });
    expect(screen.getByTestId('thread-send')).toBeDisabled();
    expect(screen.getByTestId('thread-composer-counter')).toHaveTextContent('Too long (61 KB of 60 KB)');
  });

  it('says "No connected members" when every member is archived, revoked or not connected', () => {
    const dead = [
      makeAgent({ id: 'a1', handle: 'duet', connection: null }),
      makeAgent({ id: 'a2', handle: 'muse', connection: makeConnection({ state: 'revoked' }) }),
    ];
    setupGroup(dead);
    expect(screen.getByTestId('thread-composer-input')).toBeDisabled();
    expect((screen.getByTestId('thread-composer-input') as HTMLTextAreaElement).placeholder).toBe('No connected members');
  });

  it('stays enabled while one member can receive', () => {
    setupGroup([makeAgent({ id: 'a1', handle: 'duet', connection: null }), muse]);
    expect(screen.getByTestId('thread-composer-input')).not.toBeDisabled();
    expect((screen.getByTestId('thread-composer-input') as HTMLTextAreaElement).placeholder).toBe('Message Launch plan…');
  });

  it('a failed send keeps the text and shows the failure', async () => {
    const onSend = vi.fn().mockResolvedValue({ ok: false, error: 'service_unavailable', message: 'x' });
    const { input } = setupGroup([duet, muse], onSend);
    type(input, 'keep @muse now');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't reach the cyboflow Bridge");
    expect(input.value).toBe('keep @muse now');
  });
});
