import { useEffect, useState } from 'react';
import { Button } from '../ui/Button';
import { Input } from '../ui/Input';
import { Modal, ModalBody, ModalFooter, ModalHeader } from '../ui/Modal';
import { usePersistentAgentsStore } from '../../stores/persistentAgentsStore';
import { isValidHandle, validateDisplayName } from './agentsEnvFormat';
import { failureCopyAndUnlock } from './agentsVocabulary';
import { HANDLE_RULE_COPY } from './RenameToUseForm';
import type { AgentViewT } from './types';

export const RENAME_HANDLE_HELPER_COPY =
  'Other agents and your threads address it by @<handle>; old messages keep the old one. It also changes its cf/<handle>/ branch prefix.';
export const RENAME_SCOPE_ACCOUNT_COPY = 'The change reaches every computer signed in to your cyboflow account.';
export const RENAME_SCOPE_PLACEHOLDER_COPY =
  'A new name reaches every computer signed in to your cyboflow account. A new handle applies to this computer only; your other computers keep theirs.';
export const RENAME_SCOPE_LOCAL_COPY = 'The change applies to this computer.';

/**
 * Where a rename lands, as the existing "Rename to use" form tells it: an agent in the cloud account is renamed on
 * every computer signed in to it, except the handle of an agent whose account handle another agent here uses (a
 * local placeholder), which stays on this computer; an agent only on this computer is renamed here.
 */
function renameScopeCopy(agent: AgentViewT): string {
  if (agent.registration === 'local_placeholder') return RENAME_SCOPE_PLACEHOLDER_COPY;
  return agent.adopted || agent.accountHandle !== null ? RENAME_SCOPE_ACCOUNT_COPY : RENAME_SCOPE_LOCAL_COPY;
}

/**
 * "Rename…": an agent's name and handle, prefilled. Only the fields that changed are sent, and nothing is sent
 * until the user saves; with nothing changed Save stays off. A refusal from main is shown under its field.
 */
export function RenameAgentDialog({
  agent,
  isOpen,
  onClose,
}: {
  agent: AgentViewT;
  isOpen: boolean;
  onClose: () => void;
}): React.JSX.Element {
  const renameAgent = usePersistentAgentsStore((s) => s.renameAgent);
  const [name, setName] = useState(agent.displayName);
  const [handle, setHandle] = useState(agent.handle);
  // What the dialog opened with. "Changed" is measured against this, not the live row: a rename from another
  // computer while the dialog is open must not turn Rename on, nor be undone by fields the user never touched.
  const [baseline, setBaseline] = useState({ displayName: agent.displayName, handle: agent.handle });
  const [busy, setBusy] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [handleError, setHandleError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setName(agent.displayName);
    setHandle(agent.handle);
    setBaseline({ displayName: agent.displayName, handle: agent.handle });
    setBusy(false);
    setNameError(null);
    setHandleError(null);
    setError(null);
    // Only when the dialog opens: a refresh of the agent while typing must not reset the fields.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  const nextName = name.trim();
  const nextHandle = handle.trim();
  const nameChanged = nextName !== baseline.displayName;
  const handleChanged = nextHandle !== baseline.handle;
  const nameClientError = nameChanged ? validateDisplayName(name) : null;
  const handleClientError = handleChanged && !isValidHandle(nextHandle) ? HANDLE_RULE_COPY : null;
  const canSubmit = (nameChanged || handleChanged) && nameClientError === null && handleClientError === null && !busy;

  const submit = async (): Promise<void> => {
    if (!canSubmit) return;
    setBusy(true);
    setNameError(null);
    setHandleError(null);
    setError(null);
    const res = await renameAgent(agent.id, {
      ...(nameChanged ? { displayName: nextName } : {}),
      ...(handleChanged ? { handle: nextHandle } : {}),
    });
    setBusy(false);
    if (res.ok) {
      onClose();
      return;
    }
    const fc = failureCopyAndUnlock(res);
    if (fc.field === 'displayName') setNameError(fc.copy);
    else if (fc.field === 'handle') setHandleError(fc.copy);
    else setError(fc.copy);
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} size="sm">
      <div data-testid="rename-agent-dialog" className="flex min-h-0 flex-1 flex-col">
        <ModalHeader title={`Rename ${agent.displayName}`} />
        <ModalBody>
          <form
            data-testid="rename-agent-form"
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <Input
              data-testid="rename-agent-name"
              label="Name"
              fullWidth
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setNameError(null);
              }}
              error={nameError ?? nameClientError ?? undefined}
            />
            <Input
              data-testid="rename-agent-handle"
              label="Handle"
              fullWidth
              value={handle}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => {
                setHandle(e.target.value);
                setHandleError(null);
              }}
              error={handleError ?? handleClientError ?? undefined}
              helperText={RENAME_HANDLE_HELPER_COPY}
            />
            <p data-testid="rename-agent-scope" className="text-[12px] text-text-secondary">
              {renameScopeCopy(agent)}
            </p>
            {error !== null && (
              <p role="alert" className="text-[12px] text-status-error">
                {error}
              </p>
            )}
          </form>
        </ModalBody>
        <ModalFooter>
          <Button variant="ghost" data-testid="rename-agent-cancel" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            data-testid="rename-agent-submit"
            loading={busy}
            disabled={!canSubmit}
            onClick={() => void submit()}
          >
            Rename
          </Button>
        </ModalFooter>
      </div>
    </Modal>
  );
}
