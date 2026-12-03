import { useEffect, useState } from 'react';
import { MoreHorizontal, Minus, Plus } from 'lucide-react';
import { Button, IconButton } from '../ui/Button';
import { Dropdown, type DropdownItem } from '../ui/Dropdown';
import { Input } from '../ui/Input';
import { Modal, ModalBody, ModalFooter, ModalHeader } from '../ui/Modal';
import { ConfirmDialog } from '../ConfirmDialog';
import { MAX_AUTO_TURN_LIMIT } from '../../../../shared/types/persistentAgents';
import { THREAD_TITLE_MAX_CHARS } from '../../../../shared/types/relayProtocol';
import { usePersistentAgentsStore } from '../../stores/persistentAgentsStore';
import { failureCopyAndUnlock } from './agentsVocabulary';
import type { ThreadSummaryT } from './types';

/** Shown when cyboflow cloud turned a delete down: nothing was deleted. */
export const DELETE_REFUSED_COPY = 'cyboflow cloud refused the delete. Nothing was deleted.';

type Dialog = 'rename' | 'limit' | 'delete' | null;

/**
 * The thread menu: Rename, Turn limit and Add member… (group threads only), and "Delete thread everywhere" (a home
 * thread reads "Clear thread everywhere": it can be cleared, not deleted). `onAddMember` is absent until the
 * add-member dialog exists, and then the item is not offered.
 */
export function ThreadMenu({
  thread,
  onAddMember,
  onError,
}: {
  thread: ThreadSummaryT;
  onAddMember?: () => void;
  /** Where a refused action says why (the header shows it under the roster). */
  onError: (message: string | null) => void;
}): React.JSX.Element {
  const renameThread = usePersistentAgentsStore((s) => s.renameThread);
  const setTurnLimit = usePersistentAgentsStore((s) => s.setTurnLimit);
  const deleteThread = usePersistentAgentsStore((s) => s.deleteThread);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [title, setTitle] = useState(thread.title ?? '');
  const [limit, setLimit] = useState(thread.round.limit);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);

  const isHome = thread.kind === 'home';
  const deleteLabel = isHome ? 'Clear thread everywhere' : 'Delete thread everywhere';

  useEffect(() => {
    if (dialog === null) return;
    setTitle(thread.title ?? '');
    setLimit(thread.round.limit);
    setBusy(false);
    setDialogError(null);
    // Only when a dialog opens: a refresh of the thread while typing must not reset the field.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dialog]);

  const items: DropdownItem[] = [];
  if (!isHome) {
    items.push({ id: 'rename', label: 'Rename…', onClick: () => setDialog('rename') });
    items.push({ id: 'limit', label: 'Turn limit…', onClick: () => setDialog('limit') });
    if (onAddMember !== undefined) items.push({ id: 'add-member', label: 'Add member…', onClick: onAddMember });
  }
  items.push({ id: 'delete', label: `${deleteLabel}…`, variant: 'danger', onClick: () => setDialog('delete') });

  const submitRename = async (): Promise<void> => {
    const next = title.trim();
    if (next === '' || busy) return;
    setBusy(true);
    setDialogError(null);
    const res = await renameThread(thread.id, next);
    setBusy(false);
    if (res.ok) setDialog(null);
    else setDialogError(failureCopyAndUnlock(res).copy);
  };

  const submitLimit = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setDialogError(null);
    const res = await setTurnLimit(thread.id, limit);
    setBusy(false);
    if (res.ok) setDialog(null);
    else setDialogError(failureCopyAndUnlock(res).copy);
  };

  const doDelete = async (): Promise<void> => {
    onError(null);
    const res = await deleteThread(thread.id);
    if (!res.ok) onError(failureCopyAndUnlock(res).copy);
    else if (res.state === 'refused') onError(DELETE_REFUSED_COPY);
  };

  return (
    <>
      <Dropdown
        position="bottom-right"
        width="md"
        items={items}
        trigger={
          <IconButton
            aria-label="Thread menu"
            data-testid="thread-menu"
            size="sm"
            icon={<MoreHorizontal className="h-4 w-4" />}
          />
        }
      />

      <Modal isOpen={dialog === 'rename'} onClose={() => setDialog(null)} size="sm">
        <div data-testid="thread-rename-dialog" className="flex min-h-0 flex-1 flex-col">
          <ModalHeader title="Rename thread" />
          <ModalBody>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void submitRename();
              }}
            >
              <Input
                data-testid="thread-rename-input"
                label="Name"
                fullWidth
                value={title}
                maxLength={THREAD_TITLE_MAX_CHARS}
                onChange={(e) => setTitle(e.target.value)}
              />
              {dialogError !== null && (
                <p role="alert" className="mt-2 text-[12px] text-status-error">
                  {dialogError}
                </p>
              )}
            </form>
          </ModalBody>
          <ModalFooter>
            <Button variant="ghost" onClick={() => setDialog(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              data-testid="thread-rename-save"
              loading={busy}
              disabled={busy || title.trim() === ''}
              onClick={() => void submitRename()}
            >
              Save
            </Button>
          </ModalFooter>
        </div>
      </Modal>

      <Modal isOpen={dialog === 'limit'} onClose={() => setDialog(null)} size="sm">
        <div data-testid="thread-limit-dialog" className="flex min-h-0 flex-1 flex-col">
          <ModalHeader title="Turn limit" />
          <ModalBody>
            <p className="mb-3 text-[12px] text-text-secondary">
              How many times the agents in this thread can answer each other on their own before it pauses for you. 0
              pauses it after every message.
            </p>
            <div className="flex items-center gap-3">
              <IconButton
                aria-label="Fewer turns"
                data-testid="thread-limit-down"
                size="sm"
                icon={<Minus className="h-4 w-4" />}
                disabled={limit <= 0}
                onClick={() => setLimit((n) => Math.max(0, n - 1))}
              />
              <span data-testid="thread-limit-value" aria-live="polite" className="min-w-8 text-center text-base font-bold">
                {limit}
              </span>
              <IconButton
                aria-label="More turns"
                data-testid="thread-limit-up"
                size="sm"
                icon={<Plus className="h-4 w-4" />}
                disabled={limit >= MAX_AUTO_TURN_LIMIT}
                onClick={() => setLimit((n) => Math.min(MAX_AUTO_TURN_LIMIT, n + 1))}
              />
            </div>
            {dialogError !== null && (
              <p role="alert" className="mt-2 text-[12px] text-status-error">
                {dialogError}
              </p>
            )}
          </ModalBody>
          <ModalFooter>
            <Button variant="ghost" onClick={() => setDialog(null)}>
              Cancel
            </Button>
            <Button variant="primary" data-testid="thread-limit-save" loading={busy} disabled={busy} onClick={() => void submitLimit()}>
              Save
            </Button>
          </ModalFooter>
        </div>
      </Modal>

      <ConfirmDialog
        isOpen={dialog === 'delete'}
        onClose={() => setDialog(null)}
        onConfirm={() => void doDelete()}
        title={isHome ? 'Clear this thread everywhere?' : 'Delete this thread everywhere?'}
        message={
          isHome
            ? 'This clears the conversation on every computer signed in to your account. What the agent has already read cannot be taken back.'
            : 'This deletes the thread and its messages from every computer signed in to your account. What the agents have already read cannot be taken back.'
        }
        confirmText={isHome ? 'Clear everywhere' : 'Delete everywhere'}
      />
    </>
  );
}
