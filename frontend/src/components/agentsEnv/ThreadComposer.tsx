import { useLayoutEffect, useRef, useState } from 'react';
import { Send } from 'lucide-react';
import { Button } from '../ui/Button';
import { THREAD_MESSAGE_MAX_BYTES } from '../../../../shared/types/relayProtocol';
import { useOcclusion } from '../../hooks/useOcclusion';
import type { LocalFailure } from '../../stores/persistentAgentsStore';
import { utf8ByteLength } from './agentsEnvFormat';
import { failureCopyAndUnlock } from './agentsVocabulary';
import { completeMention, findMentionQuery, matchingMembers, mentionedAgentIds } from './mentions';
import { memberIsSkipped } from './threadDerive';
import type { AgentViewT, SendResult } from './types';

const MAX_ROWS_PX = 8 * 20;

/** Shown in place of the placeholder when no agent in a group thread can receive anything. */
export const NO_CONNECTED_MEMBERS = 'No connected members';

/** A member of the thread the composer writes to, with this computer's row for the agent (null while it has none). */
export interface ComposerMember {
  agentId: string;
  handle: string | null;
  displayName: string | null;
  agent: AgentViewT | null;
}

/**
 * Composer of a thread. A thread with one member reads as a message to that agent (its connection decides whether
 * writing is possible); a thread with several lets `@` pick a member's handle and passes the members named, as agent
 * ids, to `onSend` (none = everyone). The counter counts UTF-8 bytes against the 60 KB a message can be.
 */
export function ThreadComposer({
  members,
  placeholderName,
  onSend,
  onReconnect,
  lockedReason = null,
}: {
  members: readonly ComposerMember[];
  /** What the placeholder says the message goes to ("Message {name}…"): the agent, or the thread's title. */
  placeholderName: string;
  onSend: (text: string, mentions: string[]) => Promise<SendResult | LocalFailure>;
  onReconnect?: (agentId: string) => void;
  /** The thread cannot take messages (deleted, another account's, archived): a short reason; the composer is off. */
  lockedReason?: string | null;
}): React.JSX.Element {
  const [text, setText] = useState('');
  const [caret, setCaret] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<{ copy: string; reconnect: boolean } | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const pendingCaret = useRef<number | null>(null);

  const group = members.length > 1;
  const only = members.length === 1 ? members[0] : null;
  const c = only?.agent?.connection ?? null;
  const disabledReason =
    lockedReason ??
    (only !== null
      ? only.agent === null
        ? null
        : c === null
          ? 'Not connected'
          : c.state === 'revoked'
            ? 'Connection revoked'
            : null
      : members.length > 0 && members.every((m) => m.agent !== null && memberIsSkipped(m.agent))
        ? NO_CONNECTED_MEMBERS
        : null);
  const trimmed = text.trim();
  const bytes = utf8ByteLength(trimmed);
  const tooLong = bytes > THREAD_MESSAGE_MAX_BYTES;
  const canSend = disabledReason === null && trimmed !== '' && !tooLong && !sending;
  const kb = Math.ceil(bytes / 1024);
  const maxKb = Math.round(THREAD_MESSAGE_MAX_BYTES / 1024);
  const showCounter = tooLong || bytes > THREAD_MESSAGE_MAX_BYTES * 0.9;

  const query = group && disabledReason === null ? findMentionQuery(text, caret) : null;
  const options = query !== null && dismissedAt !== query.start ? matchingMembers(members, query.query) : [];
  const listOpen = options.length > 0;
  const activeIndex = Math.min(active, Math.max(0, options.length - 1));
  useOcclusion(listOpen, 'mention-list');

  const grow = (): void => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_ROWS_PX)}px`;
  };

  useLayoutEffect(() => {
    const at = pendingCaret.current;
    const el = ref.current;
    if (at === null || el === null) return;
    pendingCaret.current = null;
    el.setSelectionRange(at, at);
    el.focus();
  });

  const pick = (handle: string): void => {
    const next = completeMention(text, caret, handle);
    setText(next.text);
    setCaret(next.caret);
    setDismissedAt(null);
    pendingCaret.current = next.caret;
  };

  const submit = async (): Promise<void> => {
    if (!canSend) return;
    setSending(true);
    setFailure(null);
    try {
      const res = await onSend(trimmed, group ? mentionedAgentIds(trimmed, members) : []);
      if (res.ok) {
        setText('');
        setCaret(0);
        requestAnimationFrame(grow);
      } else {
        setFailure({
          copy: failureCopyAndUnlock(res).copy,
          reconnect: res.error === 'connection_revoked' && c?.kind === 'bridge',
        });
      }
    } finally {
      setSending(false);
    }
  };

  const syncCaret = (el: HTMLTextAreaElement): void => setCaret(el.selectionStart ?? el.value.length);

  return (
    <div className="relative border-t border-border-primary bg-bg-secondary px-7 py-3">
      {listOpen && (
        <ul
          role="listbox"
          aria-label="Mention an agent"
          data-testid="mention-list"
          className="absolute bottom-full left-7 z-popover mb-1 max-h-48 min-w-48 overflow-y-auto border border-border-primary bg-surface-primary shadow-lg"
        >
          {options.map((m, i) => (
            <li
              key={m.agentId}
              role="option"
              aria-selected={i === activeIndex}
              data-testid={`mention-option-${m.agentId}`}
              // mousedown, not click: the textarea must keep focus and its caret.
              onMouseDown={(e) => {
                e.preventDefault();
                if (m.handle !== null) pick(m.handle);
              }}
              className={`cursor-pointer px-3 py-1.5 text-[12px] ${i === activeIndex ? 'bg-surface-hover' : ''}`}
            >
              <span className="font-mono text-text-primary">{`@${m.handle ?? ''}`}</span>
              {m.displayName !== null && <span className="ml-2 text-text-tertiary">{m.displayName}</span>}
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-end gap-2">
        <textarea
          ref={ref}
          data-testid="thread-composer-input"
          aria-label="Message"
          aria-autocomplete={group ? 'list' : undefined}
          rows={1}
          value={text}
          disabled={disabledReason !== null}
          placeholder={disabledReason ?? `Message ${placeholderName}…`}
          onChange={(e) => {
            setText(e.target.value);
            syncCaret(e.target);
            setDismissedAt(null);
            setActive(0);
            grow();
          }}
          onSelect={(e) => syncCaret(e.currentTarget)}
          onKeyDown={(e) => {
            if (listOpen && !e.nativeEvent.isComposing) {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActive((activeIndex + 1) % options.length);
                return;
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActive((activeIndex - 1 + options.length) % options.length);
                return;
              }
              if (e.key === 'Enter' || e.key === 'Tab') {
                const m = options[activeIndex];
                if (m?.handle != null) {
                  e.preventDefault();
                  pick(m.handle);
                  return;
                }
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                setDismissedAt(query?.start ?? null);
                return;
              }
            }
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
          onPaste={(e) => {
            // Attachments are out of scope: an image on the clipboard is ignored, never inlined.
            if (Array.from(e.clipboardData?.files ?? []).length > 0) e.preventDefault();
          }}
          className="min-h-[34px] flex-1 resize-none border border-border-primary bg-surface-primary px-3 py-2 text-[13px] text-text-primary focus:outline-none focus:ring-2 focus:ring-interactive disabled:opacity-60"
        />
        <Button
          variant="primary"
          size="sm"
          icon={<Send className="h-3 w-3" />}
          data-testid="thread-send"
          loading={sending}
          disabled={!canSend}
          onClick={() => void submit()}
        >
          Send
        </Button>
      </div>
      {showCounter && (
        <p
          data-testid="thread-composer-counter"
          className={`mt-1 text-[11px] ${tooLong ? 'text-status-error' : 'text-text-tertiary'}`}
        >
          {tooLong ? `Too long (${kb} KB of ${maxKb} KB)` : `${kb} KB of ${maxKb} KB`}
        </p>
      )}
      {failure !== null && (
        <div role="alert" className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-status-error">
          <span>{failure.copy}</span>
          {failure.reconnect && onReconnect && only !== null && (
            <Button variant="ghost" size="sm" onClick={() => onReconnect(only.agentId)}>
              Reconnect…
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
