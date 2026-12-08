import { useState } from 'react';
import { Square } from 'lucide-react';
import { Button } from '../ui/Button';
import { useNow } from '../../hooks/useNow';
import { usePersistentAgentsStore } from '../../stores/persistentAgentsStore';
import { canReconnect, hasPairingDetails, healthFor } from './AgentCard';
import { CapabilityChips } from './CapabilityChips';
import { HealthDot } from './HealthDot';
import { failureCopyAndUnlock } from './agentsVocabulary';
import type { AgentViewT } from './types';

/**
 * Stop, Pairing details, Reconnect, the connection line and the capability chips of one agent. Pairing details and
 * Reconnect work from any computer, an adopted agent included (they are account operations: a new code for the
 * same connection, or a new connection made here). Stop is offered only for a connection this computer made: one
 * it only mirrors from the account holds no secret, and no vendor control goes through the account. The thread
 * header shows them inline for a one-agent thread (`lead` fills the start of the first row, `trailing` the end of
 * its buttons) and inside the member popover for a thread with several.
 */
export function MemberControls({
  agent,
  onOpenPairing,
  onReconnect,
  lead,
  trailing,
}: {
  agent: AgentViewT;
  onOpenPairing: (id: string) => void;
  onReconnect: (id: string) => void;
  lead?: React.ReactNode;
  trailing?: React.ReactNode;
}): React.JSX.Element {
  const now = useNow(30_000);
  const control = usePersistentAgentsStore((s) => s.control);
  const [error, setError] = useState<string | null>(null);

  const c = agent.connection;
  const health = c !== null ? healthFor(agent, c, now) : null;
  const canStop = c !== null && !c.mirrored && c.capabilities.descriptor.control.includes('interrupt');
  const stopLabel = c !== null && c.capabilities.observed.control !== undefined ? 'Stop' : 'Stop (not confirmed)';

  const stop = async (): Promise<void> => {
    setError(null);
    const res = await control(agent.id, 'interrupt');
    if (!res.ok) setError(`Couldn't stop it: ${failureCopyAndUnlock(res).copy}`);
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {lead}
        <div className="ml-auto flex flex-wrap gap-2">
          {canStop && (
            <Button
              variant="secondary"
              size="sm"
              icon={<Square className="h-3 w-3" />}
              data-testid="thread-stop"
              onClick={() => void stop()}
            >
              {stopLabel}
            </Button>
          )}
          {hasPairingDetails(agent) && (
            <Button variant="ghost" size="sm" data-testid="thread-pairing-details" onClick={() => onOpenPairing(agent.id)}>
              Pairing details
            </Button>
          )}
          {canReconnect(agent) && (
            <Button variant="ghost" size="sm" data-testid="thread-reconnect" onClick={() => onReconnect(agent.id)}>
              Reconnect…
            </Button>
          )}
          {trailing}
        </div>
      </div>
      <div data-testid="thread-connection-line" className="mt-1.5 flex items-start gap-2 text-[11px] text-text-secondary">
        <span className="mt-1">
          <HealthDot dot={health?.dot ?? 'neutral'} label={health?.copy ?? 'Not connected'} />
        </span>
        <span className="min-w-0 break-words">{health?.copy ?? 'Not connected'}</span>
      </div>
      {/* While the sign-in is locked nothing below is live; the banner carries the fix. */}
      {c !== null && c.availability.state !== 'locked' && (
        <div className="mt-2">
          <CapabilityChips snapshot={c.capabilities} transport={c.transport} vendor={agent.vendor} testId="thread-chips" />
        </div>
      )}
      {error !== null && (
        <p role="alert" className="mt-1 text-[11px] text-status-error">
          {error}
        </p>
      )}
    </>
  );
}
