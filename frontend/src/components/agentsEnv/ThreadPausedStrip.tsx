import { useState } from 'react';
import { Pause } from 'lucide-react';
import { Button } from '../ui/Button';
import { usePersistentAgentsStore } from '../../stores/persistentAgentsStore';
import { failureCopyAndUnlock } from './agentsVocabulary';
import type { ThreadSummaryT } from './types';

/**
 * "Paused after 6 agent turns", counted from the round's actual usage, not the thread's current limit: a costing
 * message is held only once `autoUsed` reached the limit in force at the time, so while paused `autoUsed` is the
 * count it stopped at (a limit lowered mid-round pauses above the new limit, e.g. 4 used against a limit of 2). A
 * limit raised on a paused thread takes effect at once and the thread stays paused, so `autoUsed` can sit below the
 * limit; then the count it paused at is no longer known and nothing claims the limit was hit. Zero used (a limit of
 * 0 forwards only free replies) has no count worth naming either.
 */
function pausedCopy(autoUsed: number, limit: number): string {
  if (autoUsed < limit || autoUsed <= 0) return 'Paused';
  return `Paused after ${autoUsed} agent ${autoUsed === 1 ? 'turn' : 'turns'}`;
}

/** "3 held messages wait for Continue." */
function heldCopy(count: number): string {
  return `${count} held ${count === 1 ? 'message waits' : 'messages wait'} for Continue.`;
}

/**
 * Under a group thread's banner. A thread that paused on its turn limit says so, how many messages it holds, and
 * offers Continue (one click opens the next round and passes the held messages on). Otherwise, while the agents are
 * answering each other, a muted line gives the round's count. Never shown for an agent's own thread: with one member
 * nothing is forwarded, so nothing pauses.
 */
export function ThreadPausedStrip({
  thread,
  unavailable = false,
}: {
  thread: ThreadSummaryT;
  /** This computer cannot act on the thread now (signed out, paused, another account's, deleted, archived). */
  unavailable?: boolean;
}): React.JSX.Element | null {
  const continueThread = usePersistentAgentsStore((s) => s.continueThread);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (thread.kind !== 'group') return null;
  const { paused, autoUsed, limit, heldCount } = thread.round;

  if (!paused) {
    if (autoUsed <= 0) return null;
    return (
      <p data-testid="thread-turns-count" className="border-b border-border-primary bg-bg-secondary px-7 py-1.5 text-[11px] text-text-tertiary">
        {`Agent turns this round: ${autoUsed} of ${limit}`}
      </p>
    );
  }

  const doContinue = async (): Promise<void> => {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      const res = await continueThread(thread.id);
      if (!res.ok) setError(failureCopyAndUnlock(res).copy);
    } finally {
      setPending(false);
    }
  };

  return (
    <div data-testid="thread-paused-strip" role="status" className="border-b border-border-primary bg-bg-secondary px-7 py-2">
      <div className="flex flex-wrap items-center gap-2 text-[12px] text-status-warning">
        <Pause className="h-3 w-3 shrink-0" aria-hidden />
        <span data-testid="thread-paused-text" className="min-w-0 break-words font-bold">
          {pausedCopy(autoUsed, limit)}
        </span>
        <span data-testid="thread-paused-round" className="text-[11px] font-normal text-text-tertiary">
          {`Agent turns this round: ${autoUsed} of ${limit}`}
        </span>
        <Button
          variant="secondary"
          size="sm"
          data-testid="thread-continue"
          className="ml-auto"
          loading={pending}
          disabled={pending || unavailable}
          onClick={() => void doContinue()}
        >
          Continue
        </Button>
      </div>
      {heldCount > 0 && (
        <p data-testid="thread-paused-held" className="mt-0.5 text-[11px] text-text-secondary">
          {heldCopy(heldCount)}
        </p>
      )}
      {error !== null && (
        <p role="alert" data-testid="thread-continue-error" className="mt-1 text-[11px] text-status-error">
          {error}
        </p>
      )}
    </div>
  );
}
