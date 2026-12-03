import { useCallback, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { IconButton } from '../ui/Button';
import { useNow } from '../../hooks/useNow';
import { healthFor } from './AgentCard';
import { HealthDot } from './HealthDot';
import { MemberControls } from './MemberControls';
import { MemberPopover } from './MemberPopover';
import { ThreadMenu } from './ThreadMenu';
import { VendorAvatar } from './VendorAvatar';
import { MEMBER_SKIPPED_TITLE } from './agentsVocabulary';
import { memberIsSkipped, threadLabel } from './threadDerive';
import type { AgentViewT, ThreadMemberT, ThreadSummaryT } from './types';

/** One member of the thread, with this computer's row for the agent (null while it has none). */
export interface HeaderMember {
  member: ThreadMemberT;
  agent: AgentViewT | null;
}

/**
 * Header of a thread. A thread with exactly one agent this computer has a row for reads as a conversation with that
 * agent: its name, Stop, Pairing, Reconnect and capability chips inline. Any other thread shows its title and a
 * roster of its members, each with a health dot, opening a popover that holds those controls for that member.
 */
export function ThreadHeader({
  thread,
  members,
  onBack,
  onOpenPairing,
  onReconnect,
  onAddMember,
}: {
  thread: ThreadSummaryT;
  members: readonly HeaderMember[];
  onBack: () => void;
  onOpenPairing: (id: string) => void;
  onReconnect: (id: string) => void;
  /** Absent until the add-member dialog exists. */
  onAddMember?: () => void;
}): React.JSX.Element {
  const now = useNow(30_000);
  const [openId, setOpenId] = useState<string | null>(null);
  const [menuError, setMenuError] = useState<string | null>(null);
  const closePopover = useCallback(() => setOpenId(null), []);

  const only = members.length === 1 ? members[0] : null;
  const inlineAgent = only?.agent ?? null;

  const back = <IconButton aria-label="All agents" size="sm" icon={<ArrowLeft className="h-4 w-4" />} onClick={onBack} />;
  const menu = <ThreadMenu thread={thread} onError={setMenuError} {...(onAddMember !== undefined ? { onAddMember } : {})} />;
  const errorLine =
    menuError !== null ? (
      <p role="alert" data-testid="thread-menu-error" className="mt-1 text-[11px] text-status-error">
        {menuError}
      </p>
    ) : null;

  if (inlineAgent !== null) {
    return (
      <div className="border-b border-border-primary bg-bg-secondary px-7 py-3">
        <MemberControls
          agent={inlineAgent}
          onOpenPairing={onOpenPairing}
          onReconnect={onReconnect}
          lead={
            <>
              {back}
              <VendorAvatar vendor={inlineAgent.vendor} name={inlineAgent.displayName} size={28} />
              <h3 className="min-w-0 break-words text-base font-bold text-text-primary">
                {thread.kind === 'group' ? threadLabel(thread) : inlineAgent.displayName}
              </h3>
              <span className="font-mono text-[10px] text-text-tertiary">{`cf/${inlineAgent.handle}/`}</span>
            </>
          }
          trailing={menu}
        />
        {errorLine}
      </div>
    );
  }

  return (
    <div data-testid="thread-title-header" className="border-b border-border-primary bg-bg-secondary px-7 py-3">
      <div className="flex flex-wrap items-center gap-2">
        {back}
        <h3 className="min-w-0 break-words text-base font-bold text-text-primary">{threadLabel(thread)}</h3>
        <div className="ml-auto">{menu}</div>
      </div>
      <ul data-testid="thread-roster" aria-label="Members" className="mt-2 flex flex-wrap gap-2">
        {members.map(({ member, agent }) => {
          const name = member.displayName ?? member.handle ?? 'An agent';
          const health = agent?.connection != null ? healthFor(agent, agent.connection, now) : null;
          const skipped = memberIsSkipped(agent);
          const open = openId === member.agentId;
          return (
            <li key={member.agentId} className="relative">
              <button
                type="button"
                data-testid={`thread-member-${member.agentId}`}
                data-skipped={skipped ? 'true' : undefined}
                aria-expanded={open}
                aria-haspopup="dialog"
                title={skipped ? MEMBER_SKIPPED_TITLE : name}
                onClick={() => setOpenId(open ? null : member.agentId)}
                className={`flex items-center gap-1.5 border border-border-primary bg-surface-primary px-2 py-1 text-[12px] text-text-primary hover:bg-surface-hover ${
                  skipped ? 'opacity-60' : ''
                }`}
              >
                <VendorAvatar vendor={agent?.vendor ?? member.vendor ?? 'other'} name={name} />
                <span className="break-words font-bold">{name}</span>
                <HealthDot dot={health?.dot ?? 'neutral'} label={health?.copy ?? 'Not connected'} />
                {skipped && <span className="text-[10px] text-text-tertiary">skipped</span>}
              </button>
              {open && (
                <MemberPopover
                  threadId={thread.id}
                  member={member}
                  agent={agent}
                  canRemove={thread.kind === 'group' && members.length > 1}
                  onClose={closePopover}
                  onOpenPairing={onOpenPairing}
                  onReconnect={onReconnect}
                />
              )}
            </li>
          );
        })}
      </ul>
      {errorLine}
    </div>
  );
}
