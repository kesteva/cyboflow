import { useEffect, useRef, useState } from 'react';
import { Button } from '../ui/Button';
import { ConfirmDialog } from '../ConfirmDialog';
import { useOcclusion } from '../../hooks/useOcclusion';
import { usePersistentAgentsStore } from '../../stores/persistentAgentsStore';
import { MemberControls } from './MemberControls';
import { MEMBER_NOT_HERE_COPY, failureCopyAndUnlock, removeMemberCopy } from './agentsVocabulary';
import type { AgentViewT, ThreadMemberT } from './types';

/**
 * The panel under a roster chip: that member's Stop, Pairing, Reconnect and capability chips, and in a group
 * thread "Remove from thread…". Closes on Escape and on a click outside it.
 */
export function MemberPopover({
  threadId,
  member,
  agent,
  canRemove,
  onClose,
  onOpenPairing,
  onReconnect,
}: {
  threadId: string;
  member: ThreadMemberT;
  /** This computer's row for the agent; null while it has none. */
  agent: AgentViewT | null;
  /** A group thread with more than one member: its members can be removed. */
  canRemove: boolean;
  onClose: () => void;
  onOpenPairing: (agentId: string) => void;
  onReconnect: (agentId: string) => void;
}): React.JSX.Element {
  const removeMember = usePersistentAgentsStore((s) => s.removeMember);
  const ref = useRef<HTMLDivElement>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = member.displayName ?? member.handle ?? 'This agent';
  // Mounted only while open: hold the occlusion lease so a web tab's native view cannot paint over it.
  useOcclusion(true, 'member-popover');

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !confirming) onClose();
    };
    const onDown = (e: MouseEvent): void => {
      if (e.target instanceof Node && ref.current !== null && !ref.current.contains(e.target)) onClose();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [onClose, confirming]);

  const doRemove = async (): Promise<void> => {
    setError(null);
    const res = await removeMember({ threadId, agentId: member.agentId });
    if (!res.ok) setError(failureCopyAndUnlock(res).copy);
    else onClose();
  };

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={`${name}`}
      data-testid={`member-popover-${member.agentId}`}
      className="absolute left-0 top-full z-popover mt-1 w-80 max-w-[calc(100vw-2rem)] border border-border-primary bg-surface-primary px-3 py-2 shadow-lg"
    >
      <p className="mb-1 break-words text-[12px] font-bold text-text-primary">
        {name}
        {member.handle !== null && (
          <span className="ml-2 font-mono text-[10px] font-normal text-text-tertiary">{`cf/${member.handle}/`}</span>
        )}
      </p>
      {agent !== null ? (
        <MemberControls agent={agent} onOpenPairing={onOpenPairing} onReconnect={onReconnect} />
      ) : (
        <p data-testid="member-not-here" className="text-[11px] text-text-secondary">
          {MEMBER_NOT_HERE_COPY}
        </p>
      )}
      {canRemove && (
        <div className="mt-2">
          <Button variant="ghost" size="sm" data-testid="member-remove" onClick={() => setConfirming(true)}>
            Remove from thread…
          </Button>
        </div>
      )}
      {error !== null && (
        <p role="alert" data-testid="member-remove-error" className="mt-1 text-[11px] text-status-error">
          {error}
        </p>
      )}
      <ConfirmDialog
        isOpen={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => void doRemove()}
        title={`Remove ${name} from this thread?`}
        message={removeMemberCopy(name)}
        confirmText="Remove"
      />
    </div>
  );
}
