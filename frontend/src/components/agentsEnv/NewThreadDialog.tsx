import { useState } from 'react';
import { Button } from '../ui/Button';
import { Checkbox, Input } from '../ui/Input';
import { Modal, ModalBody, ModalFooter, ModalHeader } from '../ui/Modal';
import {
  GROUP_THREAD_DISCLOSURE_VERSION,
  PERSISTENT_AGENT_MAX_THREAD_MEMBERS,
} from '../../../../shared/types/persistentAgents';
import { THREAD_TITLE_MAX_CHARS } from '../../../../shared/types/relayProtocol';
import { mintGroupThreadId } from '../../../../shared/utils/threadIds';
import { useNavigationStore } from '../../stores/navigationStore';
import { usePersistentAgentsStore } from '../../stores/persistentAgentsStore';
import { defaultThreadTitle, validateThreadTitle } from './agentsEnvFormat';
import { MEMBER_LIMIT_HINT, THREAD_JOIN_CONSENT, failureCopyAndUnlock } from './agentsVocabulary';
import { VendorAvatar } from './VendorAvatar';
import type { AgentViewT } from './types';

function NewThreadForm({
  agents,
  preselectAgentId,
  onClose,
}: {
  agents: readonly AgentViewT[];
  preselectAgentId: string | null;
  onClose: () => void;
}): React.JSX.Element {
  const createThread = usePersistentAgentsStore((s) => s.createThread);
  const selectThread = useNavigationStore((s) => s.selectPersistentThread);
  const [picked, setPicked] = useState<string[]>(() =>
    preselectAgentId !== null && agents.some((a) => a.id === preselectAgentId) ? [preselectAgentId] : [],
  );
  const [title, setTitle] = useState('');
  const [titleTouched, setTitleTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Minted once per dialog: a Create pressed again after a lost answer names the same thread, so it is made once.
  const [threadId] = useState(() => mintGroupThreadId());

  const nameOf = (id: string): string => agents.find((a) => a.id === id)?.displayName ?? '';
  const shownTitle = titleTouched ? title : defaultThreadTitle(picked.map(nameOf));
  const titleError = titleTouched || shownTitle !== '' ? validateThreadTitle(shownTitle) : null;
  const full = picked.length >= PERSISTENT_AGENT_MAX_THREAD_MEMBERS;
  const canCreate = picked.length >= 1 && picked.length <= PERSISTENT_AGENT_MAX_THREAD_MEMBERS && validateThreadTitle(shownTitle) === null && !busy;

  const toggle = (id: string): void => {
    setPicked((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  };

  const submit = async (): Promise<void> => {
    if (!canCreate) return;
    setBusy(true);
    setError(null);
    const res = await createThread({
      threadId,
      title: shownTitle.trim(),
      memberAgentIds: picked,
      acknowledgedGroupDisclosureVersion: GROUP_THREAD_DISCLOSURE_VERSION,
    });
    setBusy(false);
    if (res.ok) {
      onClose();
      selectThread(res.threadId);
    } else {
      setError(failureCopyAndUnlock(res).copy);
    }
  };

  return (
    <div data-testid="new-thread-dialog" className="flex min-h-0 flex-1 flex-col">
      <ModalHeader title="New thread" />
      <ModalBody>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Input
            data-testid="new-thread-title"
            label="Name"
            fullWidth
            value={shownTitle}
            maxLength={THREAD_TITLE_MAX_CHARS}
            onChange={(e) => {
              setTitle(e.target.value);
              setTitleTouched(true);
            }}
          />
          {titleError !== null && (
            <p role="alert" data-testid="new-thread-title-error" className="mt-1 text-[12px] text-status-error">
              {titleError}
            </p>
          )}
          <fieldset className="mt-3">
            <legend className="mb-1 text-[12px] font-bold text-text-primary">Agents in this thread</legend>
            <ul data-testid="new-thread-members" className="space-y-1">
              {agents.map((a) => {
                const checked = picked.includes(a.id);
                return (
                  <li key={a.id} className="flex items-center gap-2">
                    <Checkbox
                      data-testid={`new-thread-member-${a.id}`}
                      label={a.displayName}
                      checked={checked}
                      disabled={!checked && full}
                      onChange={() => toggle(a.id)}
                    />
                    <VendorAvatar vendor={a.vendor} name={a.displayName} />
                  </li>
                );
              })}
            </ul>
            {full && (
              <p data-testid="new-thread-limit-hint" className="mt-1 text-[11px] text-text-tertiary">
                {MEMBER_LIMIT_HINT}
              </p>
            )}
          </fieldset>
          <p data-testid="thread-join-consent" className="mt-3 text-[12px] text-text-secondary">
            {THREAD_JOIN_CONSENT}
          </p>
          {error !== null && (
            <p role="alert" data-testid="new-thread-error" className="mt-2 text-[12px] text-status-error">
              {error}
            </p>
          )}
        </form>
      </ModalBody>
      <ModalFooter>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="primary"
          data-testid="new-thread-create"
          loading={busy}
          disabled={!canCreate}
          onClick={() => void submit()}
        >
          Create thread
        </Button>
      </ModalFooter>
    </div>
  );
}

/**
 * "New thread": a name, 1 to 8 of the agents that are not archived, and what membership means (design 6.4). The
 * form mounts afresh each time the dialog opens, so it never shows the last use. On success the new thread opens.
 */
export function NewThreadDialog({
  isOpen,
  preselectAgentId = null,
  onClose,
}: {
  isOpen: boolean;
  /** The agent whose card opened the dialog; it starts checked. */
  preselectAgentId?: string | null;
  onClose: () => void;
}): React.JSX.Element {
  const agents = usePersistentAgentsStore((s) => s.agents);
  const live = agents.filter((a) => a.archivedAt === null);
  return (
    <Modal isOpen={isOpen} onClose={onClose} size="sm">
      {isOpen ? <NewThreadForm agents={live} preselectAgentId={preselectAgentId} onClose={onClose} /> : null}
    </Modal>
  );
}
