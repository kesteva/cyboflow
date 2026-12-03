import { useState } from 'react';
import { Info } from 'lucide-react';
import type { ConnectionState } from '../../../../shared/types/persistentAgents';
import { GhostButton } from '../landing/QueuePrimitives';
import { formatClock, linkParts } from './agentsEnvFormat';
import { deriveMessageMarkers, deriveMessageReceipt, systemNoteText } from './threadDerive';
import { VendorAvatar } from './VendorAvatar';
import type { ThreadMemberT, ThreadMessage, ThreadStatusT } from './types';

/**
 * One message in an agent thread.
 *
 * Everything an agent or the relay wrote (body, links, system notes) is UNTRUSTED: it is rendered as an
 * escaped React text child only. Never markdown, never HTML, never auto-linked; link domains are shown and
 * only http(s) links are clickable (and open in the OS browser, never in-app).
 */

const BODY_COLLAPSE_AT = 2000;
const NO_MEMBERS: readonly ThreadMemberT[] = [];

const TONE_CLASS = {
  neutral: 'text-text-tertiary',
  success: 'text-status-success',
  warning: 'text-status-warning',
  error: 'text-status-error',
} as const;

/**
 * Receipt line of the user's own post: the truthful state of the post and of its delivery, never "read" or "seen".
 * A failed post gives its reason and an outcome-unknown one explains itself; both can be sent again.
 */
export function ReceiptLabel({
  message,
  connectionState,
  threadStatus = null,
  now,
  onResend,
  nameOf = () => null,
  connectionStateOf,
}: {
  message: ThreadMessage;
  connectionState: ConnectionState | null;
  threadStatus?: ThreadStatusT | null;
  now: number;
  onResend?: (messageId: string) => void;
  /** Names a member by agent id for the expanded per-member rows. */
  nameOf?: (agentId: string) => string | null;
  /** Each member's connection state (a queued row to a revoked connection says it waits). */
  connectionStateOf?: (agentId: string) => ConnectionState | null;
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false);
  const r = deriveMessageReceipt(message, {
    connectionState,
    threadStatus,
    now: new Date(now),
    ...(connectionStateOf !== undefined ? { connectionStateOf } : {}),
  });
  if (r.label === '') return null;
  const at = r.at !== null ? formatClock(r.at, new Date(now)) : '';
  return (
    <>
      <span
        data-testid={`receipt-${message.id}`}
        title={r.detail ?? message.lastError ?? undefined}
        className={TONE_CLASS[r.tone]}
      >
        {at !== '' ? `${r.label} ${at}` : r.label}
      </span>
      {r.summary !== undefined && (
        <GhostButton
          data-testid={`receipt-expand-${message.id}`}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? 'Hide members' : 'Show members'}
        </GhostButton>
      )}
      {r.summary !== undefined && open && (
        <ul data-testid={`receipt-rows-${message.id}`} className="basis-full space-y-0.5 pt-0.5">
          {r.summary.rows.map((row) => (
            <li
              key={row.agentId}
              data-testid={`receipt-row-${message.id}-${row.agentId}`}
              className="flex flex-wrap gap-x-1.5"
            >
              <span className="break-words text-text-secondary">{nameOf(row.agentId) ?? 'An agent'}</span>
              <span className={TONE_CLASS[row.tone]}>{row.label}</span>
            </li>
          ))}
        </ul>
      )}
      {r.canResend && onResend !== undefined && (
        <GhostButton data-testid={`resend-${message.id}`} onClick={() => onResend(message.id)}>
          Resend
        </GhostButton>
      )}
    </>
  );
}

/** Links an agent attached. Shows the domain (punycode for IDN) next to a truncated URL. */
export function LinkList({ links }: { links: ReadonlyArray<{ url: string }> }): React.JSX.Element | null {
  if (links.length === 0) return null;
  return (
    <ul className="mt-2 space-y-1">
      {links.map((link, i) => {
        const p = linkParts(link.url);
        return (
          <li key={`${i}:${link.url}`}>
            {p.href !== null ? (
              <button
                type="button"
                title={p.href}
                onClick={() => {
                  const href = p.href;
                  if (href !== null) void window.electronAPI?.openExternal(href);
                }}
                className="flex max-w-full items-baseline gap-2 text-left text-[12px] hover:underline"
              >
                <span className="shrink-0 font-bold text-text-primary">{p.domain}</span>
                <span className="min-w-0 truncate font-mono text-[11px] text-text-tertiary">{p.display}</span>
              </button>
            ) : (
              <span className="flex max-w-full items-baseline gap-2 text-[12px]">
                <span className="shrink-0 font-bold text-text-tertiary">{p.domain}</span>
                <span className="min-w-0 truncate font-mono text-[11px] text-text-tertiary">{p.display}</span>
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** A note cyboflow or the Bridge wrote into the thread (pairing, membership, a digest, an expired-message note). Plain text. */
export function SystemNote({
  message,
  text,
  action = null,
}: {
  message: ThreadMessage;
  text: string;
  /** A control beside the text (a digest's link to the messages it releases). */
  action?: React.ReactNode;
}): React.JSX.Element {
  return (
    <div
      data-testid={`message-${message.id}`}
      data-direction={message.direction}
      className="flex items-start justify-center gap-1.5 text-center text-[11px] text-text-tertiary"
    >
      <Info className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
      <span className="min-w-0 whitespace-pre-wrap break-words">{text}</span>
      {action}
    </div>
  );
}

export function AgentMessageBubble({
  message,
  agentName,
  connectionState,
  now,
  threadStatus = null,
  onResend,
  nameOf = () => null,
  members = NO_MEMBERS,
  group = false,
  connectionStateOf,
  onMoveToThread,
  onShowMessage,
}: {
  message: ThreadMessage;
  /** Fallback sender name for a record whose agent this machine has no row for. */
  agentName: string;
  connectionState: ConnectionState | null;
  now: number;
  /** What the thread said about this machine's ability to post; a pending post says why it waits. */
  threadStatus?: ThreadStatusT | null;
  /** Resend a failed post or one whose outcome is unknown. Without it no Resend button shows. */
  onResend?: (messageId: string) => void;
  /** Names an agent by id for system notes ("Muse joined the thread"). */
  nameOf?: (agentId: string) => string | null;
  /** The thread's members: their handles and vendors for the addressed line and the sender's avatar. */
  members?: readonly ThreadMemberT[];
  /** A thread with several agents: an agent's message shows its avatar and handle. */
  group?: boolean;
  /** Each member's connection state, for the per-member receipt rows. */
  connectionStateOf?: (agentId: string) => ConnectionState | null;
  /** "Move to thread…" on an agent's private message: without it no such action shows. */
  onMoveToThread?: (message: ThreadMessage) => void;
  /** Bring a message of this thread into view (a digest links to the messages it released). */
  onShowMessage?: (messageId: string) => void;
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(false);

  if (message.kind === 'system' || message.direction === 'local') {
    // A digest links to the released messages this machine holds; the first is where it takes the reader.
    const firstFolded = message.digest?.messageIds.find((id): id is string => id !== null) ?? null;
    return (
      <SystemNote
        message={message}
        text={systemNoteText(message, nameOf)}
        action={
          firstFolded !== null && onShowMessage !== undefined ? (
            <GhostButton data-testid={`digest-show-${message.id}`} onClick={() => onShowMessage(firstFolded)}>
              Show
            </GhostButton>
          ) : null
        }
      />
    );
  }

  // Only the user is "outbound": sender.kind is authoritative (an agent, the relay and a moved message are not).
  const outbound = message.sender.kind === 'user';
  const senderName = message.sender.displayName ?? message.sender.handle ?? agentName;
  const markers = deriveMessageMarkers(message, new Date(now));
  const receipt = outbound ? deriveMessageReceipt(message, { connectionState, threadStatus, now: new Date(now) }) : null;
  const senderMember = message.sender.agentId !== null ? members.find((m) => m.agentId === message.sender.agentId) : undefined;
  // "to @muse, @duet": only the members this machine knows a handle for (an unknown id is not shown).
  const addressedHandles = message.addressed.agentIds.flatMap((id) => {
    const h = members.find((m) => m.agentId === id)?.handle ?? null;
    return h !== null ? [h] : [];
  });
  const shown =
    message.body.length > BODY_COLLAPSE_AT && !expanded ? `${message.body.slice(0, BODY_COLLAPSE_AT)}…` : message.body;
  const links =
    message.delivery !== null && !message.links.some((l) => l.url === message.delivery?.prUrl)
      ? [...message.links, { url: message.delivery.prUrl, domain: message.delivery.prDomain }]
      : message.links;
  const eyebrow = outbound
    ? message.kind === 'brief'
      ? 'Brief'
      : null
    : message.kind === 'delivery_report'
      ? `${senderName} reported a pull request`
      : senderName;

  return (
    <div
      data-testid={`message-${message.id}`}
      data-direction={message.direction}
      className={`max-w-[75%] border border-border-primary px-3 py-2 ${
        outbound ? 'ml-auto bg-surface-secondary' : 'mr-auto bg-surface-primary'
      }`}
    >
      {eyebrow !== null && (
        <div className="mb-0.5 flex items-center gap-1.5 break-words text-[10px] font-bold uppercase tracking-wide text-text-tertiary">
          {group && !outbound && (
            <VendorAvatar vendor={senderMember?.vendor ?? 'other'} name={senderName} />
          )}
          <span data-testid={`sender-${message.id}`} className="min-w-0 break-words">
            {eyebrow}
          </span>
          {group && !outbound && (message.sender.handle ?? senderMember?.handle) != null && (
            <span className="font-mono text-[10px] font-normal normal-case text-text-tertiary">
              {`@${message.sender.handle ?? senderMember?.handle ?? ''}`}
            </span>
          )}
        </div>
      )}
      {addressedHandles.length > 0 && (
        <div data-testid={`addressed-${message.id}`} className="mb-0.5 break-words text-[11px] text-text-tertiary">
          {`to ${addressedHandles.map((h) => `@${h}`).join(', ')}`}
        </div>
      )}
      <p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-text-primary">{shown}</p>
      {message.body.length > BODY_COLLAPSE_AT && (
        <GhostButton onClick={() => setExpanded((v) => !v)}>
          {expanded ? 'Show less' : `Show all (${message.body.length} characters)`}
        </GhostButton>
      )}
      {!outbound && <LinkList links={links} />}
      {!outbound && onMoveToThread !== undefined && message.moveTargetThreadIds.length > 0 && (
        <div className="mt-1">
          <GhostButton data-testid={`move-to-thread-${message.id}`} onClick={() => onMoveToThread(message)}>
            Move to thread…
          </GhostButton>
        </div>
      )}
      <div className="mt-1 flex flex-wrap items-center gap-x-1.5 text-[10px] text-text-tertiary">
        <span>{formatClock(message.createdAt, new Date(now))}</span>
        {outbound && (
          <>
            <span aria-hidden>·</span>
            <ReceiptLabel
              message={message}
              connectionState={connectionState}
              threadStatus={threadStatus}
              now={now}
              onResend={onResend}
              nameOf={nameOf}
              {...(connectionStateOf !== undefined ? { connectionStateOf } : {})}
            />
          </>
        )}
        {markers.map((m) => (
          <span key={m.id} className="contents">
            <span aria-hidden>·</span>
            <span
              data-testid={`marker-${m.id}-${message.id}`}
              title={m.title ?? undefined}
              className={TONE_CLASS[m.tone]}
            >
              {m.label}
            </span>
          </span>
        ))}
      </div>
      {receipt?.detail != null && (
        <p data-testid={`receipt-detail-${message.id}`} className={`mt-0.5 break-words text-[11px] ${TONE_CLASS[receipt.tone]}`}>
          {receipt.detail}
        </p>
      )}
    </div>
  );
}
