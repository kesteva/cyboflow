import { useState } from 'react';
import { Button } from '../ui/Button';
import { Modal, ModalBody, ModalFooter, ModalHeader } from '../ui/Modal';
import {
  GROUP_THREAD_DISCLOSURE_VERSION,
  PERSISTENT_AGENT_MAX_THREAD_MEMBERS,
  type ThreadJoinShare,
} from '../../../../shared/types/persistentAgents';
import { usePersistentAgentsStore } from '../../stores/persistentAgentsStore';
import { MEMBER_LIMIT_HINT, SHARE_LAST20_HELPER, THREAD_JOIN_CONSENT, failureCopyAndUnlock } from './agentsVocabulary';
import { VendorAvatar } from './VendorAvatar';
import type { AgentViewT, ThreadSummaryT } from './types';

/** The two things a new member can be given of the conversation so far. */
const SHARE_CHOICES: ReadonlyArray<{ value: ThreadJoinShare; label: string }> = [
  { value: 'last20', label: 'Share the last 20 messages' },
  { value: 'none', label: 'Share nothing' },
];

function AddMemberForm({
  thread,
  candidates,
  onClose,
}: {
  thread: ThreadSummaryT;
  candidates: readonly AgentViewT[];
  onClose: () => void;
}): React.JSX.Element {
  const addMember = usePersistentAgentsStore((s) => s.addMember);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [share, setShare] = useState<ThreadJoinShare>('none');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const full = thread.members.length >= PERSISTENT_AGENT_MAX_THREAD_MEMBERS;
  const canAdd = agentId !== null && !full && !busy;

  const submit = async (): Promise<void> => {
    if (agentId === null || !canAdd) return;
    setBusy(true);
    setError(null);
    const res = await addMember({
      threadId: thread.id,
      agentId,
      share,
      acknowledgedGroupDisclosureVersion: GROUP_THREAD_DISCLOSURE_VERSION,
    });
    setBusy(false);
    if (res.ok) onClose();
    else setError(failureCopyAndUnlock(res).copy);
  };

  return (
    <div data-testid="add-member-dialog" className="flex min-h-0 flex-1 flex-col">
      <ModalHeader title="Add an agent" />
      <ModalBody>
        {full ? (
          <p data-testid="add-member-full" className="text-[12px] text-text-secondary">
            {MEMBER_LIMIT_HINT}
          </p>
        ) : candidates.length === 0 ? (
          <p data-testid="add-member-none" className="text-[12px] text-text-secondary">
            Every agent you have is already in this thread.
          </p>
        ) : (
          <>
            <fieldset>
              <legend className="mb-1 text-[12px] font-bold text-text-primary">Agent</legend>
              <ul className="space-y-1">
                {candidates.map((a) => (
                  <li key={a.id}>
                    <label className="flex cursor-pointer items-center gap-2 text-[12px] text-text-primary">
                      <input
                        type="radio"
                        name="add-member-agent"
                        data-testid={`add-member-agent-${a.id}`}
                        checked={agentId === a.id}
                        onChange={() => setAgentId(a.id)}
                      />
                      <VendorAvatar vendor={a.vendor} name={a.displayName} />
                      <span className="break-words">{a.displayName}</span>
                    </label>
                  </li>
                ))}
              </ul>
            </fieldset>
            <fieldset className="mt-3">
              <legend className="mb-1 text-[12px] font-bold text-text-primary">What it gets of the conversation so far</legend>
              <ul className="space-y-1">
                {SHARE_CHOICES.map((c) => (
                  <li key={c.value}>
                    <label className="flex cursor-pointer items-center gap-2 text-[12px] text-text-primary">
                      <input
                        type="radio"
                        name="add-member-share"
                        data-testid={`add-member-share-${c.value}`}
                        checked={share === c.value}
                        onChange={() => setShare(c.value)}
                      />
                      {c.label}
                    </label>
                    {c.value === 'last20' && (
                      <p data-testid="add-member-share-helper" className="ml-6 text-[11px] text-text-secondary">
                        {SHARE_LAST20_HELPER}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            </fieldset>
          </>
        )}
        <p data-testid="thread-join-consent" className="mt-3 text-[12px] text-text-secondary">
          {THREAD_JOIN_CONSENT}
        </p>
        {error !== null && (
          <p role="alert" data-testid="add-member-error" className="mt-2 text-[12px] text-status-error">
            {error}
          </p>
        )}
      </ModalBody>
      <ModalFooter>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" data-testid="add-member-submit" loading={busy} disabled={!canAdd} onClick={() => void submit()}>
          Add to thread
        </Button>
      </ModalFooter>
    </div>
  );
}

/**
 * "Add member…": pick an agent that is not in the thread yet, say whether it gets the last 20 messages or nothing,
 * and read what membership means (the same text the New thread dialog shows). Off at 8 members. The form mounts
 * afresh each time the dialog opens.
 */
export function ManageMembersDialog({
  isOpen,
  thread,
  onClose,
}: {
  isOpen: boolean;
  thread: ThreadSummaryT;
  onClose: () => void;
}): React.JSX.Element {
  const agents = usePersistentAgentsStore((s) => s.agents);
  const inThread = new Set(thread.members.map((m) => m.agentId));
  const candidates = agents.filter((a) => a.archivedAt === null && !inThread.has(a.id));
  return (
    <Modal isOpen={isOpen} onClose={onClose} size="sm">
      {isOpen ? <AddMemberForm thread={thread} candidates={candidates} onClose={onClose} /> : null}
    </Modal>
  );
}
