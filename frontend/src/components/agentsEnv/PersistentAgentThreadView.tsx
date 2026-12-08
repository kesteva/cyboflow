import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, Info, Loader2 } from 'lucide-react';
import { Button } from '../ui/Button';
import { EmptyStrip, GhostButton } from '../landing/QueuePrimitives';
import { useNow } from '../../hooks/useNow';
import { THREAD_PAGE_SIZE, usePersistentAgentsStore } from '../../stores/persistentAgentsStore';
import { AgentMessageBubble } from './AgentMessageBubble';
import { ManageMembersDialog } from './ManageMembersDialog';
import { MoveToThreadDialog } from './MoveToThreadDialog';
import { ThreadBanner } from './ThreadBanner';
import { ThreadComposer } from './ThreadComposer';
import { ThreadHeader } from './ThreadHeader';
import { ThreadPausedStrip } from './ThreadPausedStrip';
import { EARLIER_NOT_KEPT_NOTE, failureCopyAndUnlock, gapRowText } from './agentsVocabulary';
import type { ConnectionState } from '../../../../shared/types/persistentAgents';
import { buildTimeline, computeRenderWindow, gapSize } from './threadWindow';
import { isHomeThreadOwnJoin, threadLabel } from './threadDerive';
import { INFORMATIONAL_NOTICE_IDS, composerLockReason, deriveThreadNotices } from './threadNotices';
import type { AgentViewT, ThreadMessage } from './types';

const NEAR_BOTTOM_PX = 80;
const NEAR_TOP_PX = 40;
const NO_MESSAGES: ThreadMessage[] = [];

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
  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const [moveMessageId, setMoveMessageId] = useState<string | null>(null);
  // A message a digest linked to, to bring into view once it is on screen.
  const [scrollToId, setScrollToId] = useState<string | null>(null);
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
    setMoveMessageId(null);
    setScrollToId(null);
  }, [threadId]);

  const dismissDeletedThread = usePersistentAgentsStore((s) => s.dismissDeletedThread);
  const onDismissDeleted = async (): Promise<void> => {
    setResendError(null);
    const res = await dismissDeletedThread(threadId);
    if (res.ok) onBack();
    else setResendError(failureCopyAndUnlock(res).copy);
  };

  const onResend = useCallback(
    async (messageId: string): Promise<void> => {
      setResendError(null);
      const res = await resendPost(messageId);
      if (!res.ok) setResendError(failureCopyAndUnlock(res).copy);
    },
    [resendPost],
  );

  const allMessages = thread?.messages ?? NO_MESSAGES;
  const homeKind = summary?.kind === 'home';
  // An agent's own thread leaves out the record of its agent joining it (see isHomeThreadOwnJoin).
  const visible = useCallback(
    (list: ThreadMessage[]): ThreadMessage[] =>
      homeKind ? list.filter((m) => !isHomeThreadOwnJoin(m, { id: threadId, kind: 'home' })) : list,
    [homeKind, threadId],
  );
  const messages = useMemo(() => visible(allMessages), [visible, allMessages]);
  const anchorIndex = historyAnchorId === null ? -1 : messages.findIndex((m) => m.id === historyAnchorId);
  const inHistory = anchorIndex >= 0;
  const win = computeRenderWindow(messages, inHistory ? { mode: 'history', startIndex: anchorIndex } : { mode: 'latest' });
  const shown = win.shown;
  // Gaps above the first shown message belong to it only when nothing older is left to show or load.
  const timeline = buildTimeline(shown, thread?.gaps ?? [], { firstShownIsOldest: win.hiddenAbove === 0 && thread?.hasMore !== true });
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

  /**
   * Show earlier messages: the ones already held but off screen first, else the next page from the store. `auto`
   * is a scroll to the top: after a try that did not load (threads paused, or it failed) it waits for the button
   * or a change of the thread's status instead of asking again on every scroll.
   */
  const showEarlier = useCallback(async (auto: boolean): Promise<void> => {
    if (win.hiddenAbove > 0) {
      const next = Math.max(0, win.start - THREAD_PAGE_SIZE);
      setHistoryAnchorId(messages[next]?.id ?? null);
      return;
    }
    if (thread?.hasMore !== true || thread.loadingEarlier || firstId === null) return;
    if (auto && thread.earlierError !== null) return;
    const oldestShown = firstId;
    await loadEarlier(threadId);
    const held = visible(usePersistentAgentsStore.getState().threads[threadId]?.messages ?? []);
    const at = held.findIndex((m) => m.id === oldestShown);
    if (at > 0) setHistoryAnchorId(held[Math.max(0, at - THREAD_PAGE_SIZE)]?.id ?? null);
  }, [win.hiddenAbove, win.start, messages, thread?.hasMore, thread?.loadingEarlier, thread?.earlierError, firstId, loadEarlier, threadId, visible]);

  const onScroll = useCallback((): void => {
    const el = listRef.current;
    if (!el || prev.current === null) return;
    prev.current.nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_PX;
    if (el.scrollTop <= NEAR_TOP_PX) void showEarlier(true);
  }, [showEarlier]);

  const jumpToLatest = useCallback((): void => {
    setHistoryAnchorId(null);
    if (prev.current !== null) prev.current.nearBottom = true;
  }, []);

  /** Bring a message into view; one off screen above or below the window is revealed first. */
  const showMessage = useCallback(
    (id: string): void => {
      if (!messages.some((m) => m.id === id)) return;
      if (!shown.some((m) => m.id === id)) setHistoryAnchorId(id);
      setScrollToId(id);
    },
    [messages, shown],
  );

  useEffect(() => {
    if (scrollToId === null) return;
    const row = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-message-id]') ?? [])].find(
      (r) => r.dataset.messageId === scrollToId,
    );
    if (row === undefined) return;
    row.scrollIntoView?.({ block: 'center' });
    setScrollToId(null);
  }, [scrollToId, shown.length, historyAnchorId]);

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
  const connectionStateOf = (id: string): ConnectionState | null =>
    agents.find((a) => a.id === id)?.connection?.state ?? null;
  const isBridge = agent?.connection?.kind === 'bridge';
  const memberAgents = summary.members.flatMap((m) => agents.find((a) => a.id === m.agentId) ?? []);
  const composerMembers = summary.members.map((m) => ({
    agentId: m.agentId,
    handle: m.handle,
    displayName: m.displayName,
    agent: agents.find((a) => a.id === m.agentId) ?? null,
  }));

  return (
    <div className="flex h-full flex-col">
      <ThreadHeader
        thread={summary}
        members={summary.members.map((m) => ({ member: m, agent: agents.find((a) => a.id === m.agentId) ?? null }))}
        onBack={onBack}
        onOpenPairing={onOpenPairing}
        onReconnect={onReconnect}
        onAddMember={() => setAddMemberOpen(true)}
      />
      <ManageMembersDialog isOpen={addMemberOpen} thread={summary} onClose={() => setAddMemberOpen(false)} />
      <MoveToThreadDialog message={messages.find((m) => m.id === moveMessageId) ?? null} onClose={() => setMoveMessageId(null)} />
      <ThreadBanner members={memberAgents} onOpenPairing={onOpenPairing} onReconnect={onReconnect} />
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
          {n.id === 'deleted' && (
            // What only this computer held of it (an unsent post with its reason) stays readable until dismissed.
            <GhostButton data-testid="thread-dismiss-deleted" className="ml-auto shrink-0" onClick={() => void onDismissDeleted()}>
              Dismiss
            </GhostButton>
          )}
        </div>
      ))}
      <ThreadPausedStrip thread={summary} unavailable={notices.some((n) => !INFORMATIONAL_NOTICE_IDS.has(n.id))} />
      <div
        ref={listRef}
        onScroll={onScroll}
        data-testid="persistent-agent-thread"
        role="log"
        aria-live="polite"
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-7 py-4"
      >
        {(win.hiddenAbove > 0 || thread?.hasMore === true) && (
          <div className="flex flex-col items-center gap-1">
            <GhostButton
              data-testid="thread-load-earlier"
              disabled={thread?.loadingEarlier === true}
              onClick={() => void showEarlier(false)}
            >
              {thread?.loadingEarlier === true ? 'Loading…' : 'Load earlier messages'}
            </GhostButton>
            {win.hiddenAbove === 0 && thread?.earlierError != null && thread.loadingEarlier !== true && (
              <p role="status" data-testid="thread-load-earlier-error" className="text-[11px] text-status-warning">
                {thread.earlierError}
              </p>
            )}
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
                members={summary.members}
                group={summary.members.length > 1}
                connectionStateOf={connectionStateOf}
                onMoveToThread={(m) => setMoveMessageId(m.id)}
                onShowMessage={showMessage}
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
      {agent !== null || summary.kind === 'group' ? (
        <ThreadComposer
          members={composerMembers}
          placeholderName={agent?.displayName ?? label}
          lockedReason={lockedReason}
          onSend={(text, mentions) => send(threadId, text, mentions.length > 0 ? mentions : undefined)}
          onReconnect={onReconnect}
        />
      ) : (
        // An agent's own thread with no agent to write to here: archived (the agents list leaves it out), or an
        // agent this computer has not picked up yet.
        <p
          data-testid="thread-home-readonly"
          className="border-t border-border-primary bg-bg-secondary px-7 py-3 text-[11px] text-text-tertiary"
        >
          {summary.archived
            ? 'This agent is archived, so nothing can be sent to it.'
            : 'This agent is not on this computer yet. You can read its messages here.'}
        </p>
      )}
    </div>
  );
}
