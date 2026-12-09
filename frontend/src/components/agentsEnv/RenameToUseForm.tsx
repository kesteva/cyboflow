import { useState } from 'react';
import { Button } from '../ui/Button';
import { Input } from '../ui/Input';
import { usePersistentAgentsStore } from '../../stores/persistentAgentsStore';
import { isValidHandle } from './agentsEnvFormat';
import { failureCopyAndUnlock } from './agentsVocabulary';
import type { AgentViewT } from './types';

export const HANDLE_RULE_COPY = 'Use lowercase letters, digits and dashes (up to 32).';

/**
 * "Rename to use": a new handle for an agent that works under a stand-in. `scope` says where the rename lands:
 * 'account' (the account keeps the agent under a stand-in, so every computer follows the new handle) or
 * 'this_computer' (only another agent here holds the account's handle; the other computers keep theirs). Main
 * decides the route from the agent itself; this only says it. Nothing is renamed until the user presses the
 * button; the handle is also the agent's `cf/<handle>/` branch prefix.
 */
export function RenameToUseForm({
  agent,
  scope,
  onClose,
}: {
  agent: AgentViewT;
  scope: 'account' | 'this_computer';
  onClose: () => void;
}): React.JSX.Element {
  const renameAgent = usePersistentAgentsStore((s) => s.renameAgent);
  const [handle, setHandle] = useState('');
  const [serverError, setServerError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const trimmed = handle.trim();
  const sameAsNow = trimmed === agent.handle;
  const clientError =
    trimmed !== '' && !isValidHandle(trimmed)
      ? HANDLE_RULE_COPY
      : sameAsNow
        ? 'That is the handle it has now. Pick another.'
        : null;
  const canSubmit = trimmed !== '' && clientError === null && !busy;

  const submit = async (): Promise<void> => {
    if (!canSubmit) return;
    setBusy(true);
    setServerError(null);
    const res = await renameAgent(agent.id, { handle: trimmed });
    setBusy(false);
    if (res.ok) onClose();
    else setServerError(failureCopyAndUnlock(res).copy);
  };

  return (
    <form
      data-testid="rename-to-use-form"
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Input
        data-testid="rename-to-use-input"
        label="New handle"
        fullWidth
        value={handle}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        placeholder="my-agent"
        onChange={(e) => {
          setHandle(e.target.value);
          setServerError(null);
        }}
        error={serverError ?? clientError ?? undefined}
        helperText={
          scope === 'this_computer'
            ? "Renaming changes this agent's cf/<handle>/ branch prefix on this computer only. Your other computers keep theirs. Branches already pushed keep the old one."
            : "Renaming changes this agent's cf/<handle>/ branch prefix on all your computers. Branches already pushed keep the old one."
        }
      />
      <div className="flex gap-2">
        <Button type="submit" size="sm" variant="primary" data-testid="rename-to-use-submit" loading={busy} disabled={!canSubmit}>
          Rename
        </Button>
        <Button type="button" size="sm" variant="ghost" data-testid="rename-to-use-cancel" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
