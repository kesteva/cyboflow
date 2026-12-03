import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowDown, Info, Loader2 } from 'lucide-react';
import { Button, IconButton } from '../ui/Button';
import { EmptyStrip, GhostButton } from '../landing/QueuePrimitives';
import { useNow } from '../../hooks/useNow';
import { THREAD_PAGE_SIZE, usePersistentAgentsStore } from '../../stores/persistentAgentsStore';
import { AgentMessageBubble } from './AgentMessageBubble';
import { ThreadBanner } from './ThreadBanner';
import { ThreadComposer } from './ThreadComposer';
import { ThreadHeader } from './ThreadHeader';
import { EARLIER_NOT_KEPT_NOTE, failureCopyAndUnlock, gapRowText } from './agentsVocabulary';
import { buildTimeline, computeRenderWindow, gapSize } from './threadWindow';
import { composerLockReason, deriveThreadNotices } from './threadNotices';
import type { AgentViewT, ThreadMessage, ThreadSummaryT } from './types';

const NEAR_BOTTOM_PX = 80;
const NEAR_TOP_PX = 40;
const NO_MESSAGES: ThreadMessage[] = [];

/** Who a thread is with, in the thread's own words: its title, or the members' names (a home thread: the agent). */
function threadLabel(thread: ThreadSummaryT): string {
  if (thread.title !== null && thread.title.trim() !== '') return thread.title;
  return thread.members.map((m) => m.displayName ?? m.handle ?? 'An agent').join(', ');
}

/** Header of a thread that is not with exactly one agent this machine has a row for. */
function ThreadTitleHeader({ thread, onBack }: { thread: ThreadSummaryT; onBack: () => void }): React.JSX.Element {
  return (
    <div data-testid="thread-title-header" className="border-b border-border-primary bg-bg-secondary px-7 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <IconButton aria-label="All agents" size="sm" icon={<ArrowLeft className="h-4 w-4" />} onClick={onBack} />
        <h3 className="min-w-0 break-words text-base font-bold text-text-primary">{threadLabel(thread)}</h3>
      </div>
      <p className="mt-1 text-[11px] text-text-secondary">
        {`With ${thread.members.map((m) => m.displayName ?? m.handle ?? 'an agent').join(', ')}`}
      </p>
    </div>
  );
}

export function PersistentAgentThreadView({
  threadId,
  onBack,
  onOpenPairing,
  onReconnect,
}: {
  threadId: string;
  onBack: () => void;
  onOpenPairing: (agentId: string) => void;
  onReconnect: (agentId: string) => void;
}): React.JSX.Element | null {
  const summary = usePersistentAgentsStore((s) => s.threadList.find((t) => t.id === threadId) ?? null);
  const agents = usePersistentAgentsStore((s) => s.agents);
  const thread = usePersistentAgentsStore((s) => s.threads[threadId]);
  const openThread = usePersistentAgentsStore((s) => s.openThread);
  const loadEarlier = usePersistentAgentsStore((s) => s.loadEarlier);
  const send = usePersistentAgentsStore((s) => s.send);
  const markRead = usePersistentAgentsStore((s) => s.markRead);
  const resendPost = usePersistentAgentsStore((s) => s.resendPost);
  const now = useNow(30_000);
  const [reloadKey, setReloadKey] = useState(0);
  const [resendError, setResendError] = useState<string | null>(null);
  // null = following the newest messages; else the window starts at this message and stays put as new ones arrive.
  const [historyAnchorId, setHistoryAnchorId] = useState<string | null>(null);

  // A one-member thread reads exactly as a conversation with that agent: its header, banner and composer.
  const onlyMember = summary !== null && summary.members.length === 1 ? summary.members[0] : null;
  const agent: AgentViewT | null =
    onlyMember !== null ? (agents.find((a) => a.id === onlyMember.agentId) ?? null) : null;

  useEffect(() => openThread(threadId), [openThread, threadId, reloadKey]);
  useEffect(() => {
    setResendError(null);
    setHistoryAnchorId(null);
  }, [threadId]);

  const onResend = useCallback(
    async (messageId: string): Promise<void> => {
      setResendError(null);
      const res = await resendPost(messageId);
      if (!res.ok) setResendError(failureCopyAndUnlock(res).copy);
    },
    [resendPost],
  );

  const messages = thread?.messages ?? NO_MESSAGES;
  const anchorIndex = historyAnchorId === null ? -1 : messages.findIndex((m) => m.id === historyAnchorId);
  const inHistory = anchorIndex >= 0;
  const win = computeRenderWindow(messages, inHistory ? { mode: 'history', startIndex: anchorIndex } : { mode: 'latest' });
  const shown = win.shown;
  const timeline = buildTimeline(shown, thread?.gaps ?? [], { firstShownIsOldest: win.hiddenAbove === 0 });
  let latestOtherId: string | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    // Anything not written by the user counts: an agent's reply, a note from the relay.
    if (messages[i].sender.kind !== 'user') {
      latestOtherId = messages[i].id;
      break;
    }
  }

  // Mark read while the window is visible: on mount (clears a stale count), whenever a newer record from
  // someone other than the user lands, and when the window becomes visible again.
  useEffect(() => {
    const mark = (): void => {
      if (document.visibilityState === 'visible') markRead(threadId);
    };
    mark();
    document.addEventListener('visibilitychange', mark);
    return () => document.removeEventListener('visibilitychange', mark);
  }, [threadId, latestOtherId, markRead]);

  // Scroll: stick to the bottom for new messages while the reader is near it; keep what the reader is looking at
  // still when earlier messages are revealed above it.
  const listRef = useRef<HTMLDivElement>(null);
  const prev = useRef<{
    height: number;
    nearBottom: boolean;
    firstId: string | null;
    lastId: string | null;
    anchorId: string | null;
    anchorTop: number;
  } | null>(null);
  const firstId = shown[0]?.id ?? null;
  const lastId = shown[shown.length - 1]?.id ?? null;

  /** The first message row at or below the top edge, and where it sits relative to that edge. */
  const readAnchor = (el: HTMLDivElement): { anchorId: string | null; anchorTop: number } => {
    const rows = el.querySelectorAll<HTMLElement>('[data-message-id]');
    for (const row of rows) {
      if (row.offsetTop + row.offsetHeight > el.scrollTop) {
        return { anchorId: row.dataset.messageId ?? null, anchorTop: row.offsetTop - el.scrollTop };
      }
    }
    return { anchorId: null, anchorTop: 0 };
  };

  /** Show earlier messages: the ones already held but off screen first, else the next page from the store. */
  const showEarlier = useCallback(async (): Promise<void> => {
    if (win.hiddenAbove > 0) {
      const next = Math.max(0, win.start - THREAD_PAGE_SIZE);
      setHistoryAnchorId(messages[next]?.id ?? null);
      return;
    }
    if (thread?.hasMore !== true || thread.loadingEarlier || firstId === null) return;
    const oldestShown = firstId;
    await loadEarlier(threadId);
    const held = usePersistentAgentsStore.getState().threads[threadId]?.messages ?? [];
    const at = held.findIndex((m) => m.id === oldestShown);
    if (at > 0) setHistoryAnchorId(held[Math.max(0, at - THREAD_PAGE_SIZE)]?.id ?? null);
  }, [win.hiddenAbove, win.start, messages, thread?.hasMore, thread?.loadingEarlier, firstId, loadEarlier, threadId]);

  const onScroll = useCallback((): void => {
    const el = listRef.current;
    if (!el || prev.current === null) return;
    prev.current.nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_PX;
    if (el.scrollTop <= NEAR_TOP_PX) void showEarlier();
  }, [showEarlier]);

  const jumpToLatest = useCallback((): void => {
    setHistoryAnchorId(null);
    if (prev.current !== null) prev.current.nearBottom = true;
  }, []);

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const p = prev.current;
    if (p === null) {
      el.scrollTop = el.scrollHeight;
    } else if (p.firstId !== firstId && p.anchorId !== null && !p.nearBottom) {
      const same = [...el.querySelectorAll<HTMLElement>('[data-message-id]')].find((r) => r.dataset.messageId === p.anchorId);
      if (same) el.scrollTop = same.offsetTop - p.anchorTop;
    } else if (p.nearBottom) {
      el.scrollTop = el.scrollHeight;
    }
    prev.current = {
      height: el.scrollHeight,
      nearBottom: p === null ? true : el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_PX,
      firstId,
      lastId,
      ...readAnchor(el),
    };
  }, [firstId, lastId, shown.length, thread?.status, historyAnchorId]);

  if (summary === null) return null;

  const status = thread?.status ?? 'loading';
  const notices = deriveThreadNotices(summary, thread?.pageStatus ?? null);
  const lockedReason = composerLockReason(notices);
  const label = threadLabel(summary);
  const memberName = (id: string): string | null => {
    const m = summary.members.find((x) => x.agentId === id);
    return m !== undefined ? (m.displayName ?? m.handle) : null;
  };
  const isBridge = agent?.connection?.kind === 'bridge';

  return (
    <div className="flex h-full flex-col">
      {agent !== null ? (
        <>
          <ThreadHeader agent={agent} onBack={onBack} onOpenPairing={onOpenPairing} onReconnect={onReconnect} />
          <ThreadBanner agent={agent} onOpenPairing={onOpenPairing} onReconnect={onReconnect} />
        </>
      ) : (
        <ThreadTitleHeader thread={summary} onBack={onBack} />
      )}
      {notices.map((n) => (
        <div
          key={n.id}
          data-testid={`thread-notice-${n.id}`}
          role="status"
          className={`flex items-start gap-1.5 border-b border-border-primary px-7 py-2 text-[11px] ${
            n.tone === 'warning' ? 'bg-bg-secondary text-status-warning' : 'bg-bg-secondary text-text-secondary'
          }`}
        >
          <Info className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
          <span className="min-w-0 break-words">{n.text}</span>
        </div>
      ))}
      <div
        ref={listRef}
        onScroll={onScroll}
        data-testid="persistent-agent-thread"
        role="log"
        aria-live="polite"
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-7 py-4"
      >
        {(win.hiddenAbove > 0 || thread?.hasMore === true) && (
          <div className="flex justify-center">
            <GhostButton
              data-testid="thread-load-earlier"
              disabled={thread?.loadingEarlier === true}
              onClick={() => void showEarlier()}
            >
              {thread?.loadingEarlier === true ? 'Loading…' : 'Load earlier messages'}
            </GhostButton>
          </div>
        )}
        {win.hiddenAbove === 0 && thread?.hasMore !== true && thread?.earlierNotKept === true && (
          <p data-testid="thread-earlier-not-kept" className="text-center text-[11px] text-text-tertiary">
            {EARLIER_NOT_KEPT_NOTE}
          </p>
        )}
        {status === 'loading' && messages.length === 0 && (
          <div className="flex justify-center py-6 text-text-tertiary">
            <Loader2 className="h-4 w-4 animate-spin" aria-label="Loading messages" />
          </div>
        )}
        {status === 'error' && messages.length === 0 && (
          <div role="alert" className="flex flex-col items-start gap-2 text-[12px] text-status-error">
            <span>{thread?.error ?? 'Could not load this thread.'}</span>
            <Button variant="secondary" size="sm" onClick={() => setReloadKey((k) => k + 1)}>
              Retry
            </Button>
          </div>
        )}
        {status === 'ready' && messages.length === 0 && (
          <EmptyStrip testId="thread-empty">
            {isBridge && agent !== null
              ? `No messages yet. Say hello — it reaches ${agent.displayName} the next time it checks in.`
              : 'No messages yet.'}
          </EmptyStrip>
        )}
        {timeline.map((row) =>
          row.kind === 'gap' ? (
            <p
              key={row.key}
              data-testid="thread-gap-row"
              data-gap-reason={row.gap.reason}
              className="border-y border-dashed border-border-primary py-1 text-center text-[11px] text-text-tertiary"
            >
              {gapRowText(row.gap.reason, gapSize(row.gap))}
            </p>
          ) : (
            <div key={row.message.id} data-message-id={row.message.id}>
              <AgentMessageBubble
                message={row.message}
                agentName={agent?.displayName ?? label}
                connectionState={agent?.connection?.state ?? null}
                now={now}
                threadStatus={thread?.pageStatus ?? null}
                onResend={(id) => void onResend(id)}
                nameOf={memberName}
              />
            </div>
          ),
        )}
        {inHistory && win.hiddenBelow > 0 && (
          <div className="sticky bottom-0 flex justify-center">
            <Button
              variant="secondary"
              size="sm"
              icon={<ArrowDown className="h-3 w-3" />}
              data-testid="thread-jump-latest"
              onClick={jumpToLatest}
            >
              {`Jump to latest (${win.hiddenBelow} newer)`}
            </Button>
          </div>
        )}
      </div>
      {resendError !== null && (
        <div role="alert" data-testid="thread-resend-error" className="border-t border-border-primary px-7 py-2 text-[11px] text-status-error">
          {resendError}
        </div>
      )}
      {agent !== null ? (
        <ThreadComposer
          agent={agent}
          lockedReason={lockedReason}
          onSend={(text) => send(threadId, text)}
          onReconnect={onReconnect}
        />
      ) : (
        <p
          data-testid="thread-group-readonly"
          className="border-t border-border-primary bg-bg-secondary px-7 py-3 text-[11px] text-text-tertiary"
        >
          This thread is with several agents. You can read it here; writing in it arrives with the next update.
        </p>
      )}
    </div>
  );
}
