import { useState } from 'react';
import { Button } from '../ui/Button';
import { Checkbox } from '../ui/Input';
import { Modal, ModalBody, ModalFooter, ModalHeader } from '../ui/Modal';
import { usePersistentAgentsStore } from '../../stores/persistentAgentsStore';
import { failureCopyAndUnlock } from './agentsVocabulary';
import { threadLabel } from './threadDerive';
import type { ThreadMessage, ThreadSummaryT } from './types';

/** Said in the picker: what moving does, in the user's words. */
export const MOVE_TO_THREAD_COPY =
  "It goes into that thread as a message from this agent, marked as moved by you. Every agent in the thread gets it. The original stays where it is.";

function MoveForm({
  message,
  targets,
  onClose,
}: {
  message: ThreadMessage;
  targets: readonly ThreadSummaryT[];
  onClose: () => void;
}): React.JSX.Element {
  const moveToThread = usePersistentAgentsStore((s) => s.moveToThread);
  const [threadId, setThreadId] = useState<string | null>(targets.length === 1 ? targets[0].id : null);
  const [addressed, setAddressed] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const target = targets.find((t) => t.id === threadId) ?? null;
  // The author is never addressed by its own message.
  const addressable = target?.members.filter((m) => m.agentId !== message.sender.agentId) ?? [];
  const canMove = target !== null && !busy;

  const pickThread = (id: string): void => {
    setThreadId(id);
    setAddressed([]);
  };
  const toggle = (id: string): void =>
    setAddressed((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));

  const submit = async (): Promise<void> => {
    if (target === null || !canMove) return;
    setBusy(true);
    setError(null);
    const res = await moveToThread({ messageId: message.id, threadId: target.id, mentions: addressed });
    setBusy(false);
    if (res.ok) onClose();
    else setError(failureCopyAndUnlock(res).copy);
  };

  return (
    <div data-testid="move-to-thread-dialog" className="flex min-h-0 flex-1 flex-col">
      <ModalHeader title="Move to thread" />
      <ModalBody>
        <fieldset>
          <legend className="mb-1 text-[12px] font-bold text-text-primary">Thread</legend>
          <ul className="space-y-1">
            {targets.map((t) => (
              <li key={t.id}>
                <label className="flex cursor-pointer items-center gap-2 text-[12px] text-text-primary">
                  <input
                    type="radio"
                    name="move-target"
                    data-testid={`move-target-${t.id}`}
                    checked={threadId === t.id}
                    onChange={() => pickThread(t.id)}
                  />
                  <span className="break-words">{threadLabel(t)}</span>
                </label>
              </li>
            ))}
          </ul>
        </fieldset>
        {target !== null && addressable.length > 0 && (
          <fieldset className="mt-3">
            <legend className="mb-1 text-[12px] font-bold text-text-primary">Address it to</legend>
            <ul className="space-y-1">
              {addressable.map((m) => (
                <li key={m.agentId}>
                  <Checkbox
                    data-testid={`move-address-${m.agentId}`}
                    label={m.displayName ?? m.handle ?? 'An agent'}
                    checked={addressed.includes(m.agentId)}
                    onChange={() => toggle(m.agentId)}
                  />
                </li>
              ))}
            </ul>
            <p className="mt-1 text-[11px] text-text-tertiary">Nobody is addressed if you pick none.</p>
          </fieldset>
        )}
        <p data-testid="move-to-thread-copy" className="mt-3 text-[12px] text-text-secondary">
          {MOVE_TO_THREAD_COPY}
        </p>
        {error !== null && (
          <p role="alert" data-testid="move-to-thread-error" className="mt-2 text-[12px] text-status-error">
            {error}
          </p>
        )}
      </ModalBody>
      <ModalFooter>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" data-testid="move-to-thread-submit" loading={busy} disabled={!canMove} onClick={() => void submit()}>
          Move
        </Button>
      </ModalFooter>
    </div>
  );
}

/**
 * "Move to thread…": for an agent's message that was stored in its own thread because it named no thread. Lists the
 * groups the agent is in (the message says which) and whom the moved message is addressed to. The form mounts afresh
 * each time the dialog opens.
 */
export function MoveToThreadDialog({
  message,
  onClose,
}: {
  /** The message to move; null = closed. */
  message: ThreadMessage | null;
  onClose: () => void;
}): React.JSX.Element {
  const threadList = usePersistentAgentsStore((s) => s.threadList);
  const targets =
    message === null
      ? []
      : message.moveTargetThreadIds.flatMap((id) => {
          const t = threadList.find((x) => x.id === id && x.kind === 'group' && !x.archived && x.deletedAt === null);
          return t !== undefined ? [t] : [];
        });
  return (
    <Modal isOpen={message !== null} onClose={onClose} size="sm">
      {message !== null ? (
        targets.length > 0 ? (
          <MoveForm key={message.id} message={message} targets={targets} onClose={onClose} />
        ) : (
          <div data-testid="move-to-thread-dialog" className="flex min-h-0 flex-1 flex-col">
            <ModalHeader title="Move to thread" />
            <ModalBody>
              <p data-testid="move-to-thread-none" className="text-[12px] text-text-secondary">
                This agent is not in any group thread you can move this to.
              </p>
            </ModalBody>
            <ModalFooter>
              <Button variant="ghost" onClick={onClose}>
                Close
              </Button>
            </ModalFooter>
          </div>
        )
      ) : null}
    </Modal>
  );
}
