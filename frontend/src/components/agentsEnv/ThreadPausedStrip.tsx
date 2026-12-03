import { useState } from 'react';
import { Pause } from 'lucide-react';
import { Button } from '../ui/Button';
import { usePersistentAgentsStore } from '../../stores/persistentAgentsStore';
import { failureCopyAndUnlock } from './agentsVocabulary';
import type { ThreadSummaryT } from './types';

/** "Paused after 6 agent turns". */
function pausedCopy(limit: number): string {
  return `Paused after ${limit} agent ${limit === 1 ? 'turn' : 'turns'}`;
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
          {pausedCopy(limit)}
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
