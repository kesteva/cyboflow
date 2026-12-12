import { useState } from 'react';
import { Button } from '../ui/Button';
import { ConfirmDialog } from '../ConfirmDialog';
import { Chip } from '../landing/QueuePrimitives';
import { deriveHealth, type HealthView } from '../../../../shared/types/persistentAgents';
import { useNow } from '../../hooks/useNow';
import { useNavigationStore } from '../../stores/navigationStore';
import { usePersistentAgentsStore } from '../../stores/persistentAgentsStore';
import { useCloudAccountStore } from '../../stores/cloudAccountStore';
import { CapabilityChips } from './CapabilityChips';
import { RenameAgentDialog } from './RenameAgentDialog';
import { RenameToUseForm } from './RenameToUseForm';
import { requestedHandle } from './agentsEnvFormat';
import { HealthDot } from './HealthDot';
import { VendorAvatar } from './VendorAvatar';
import { failureCopyAndUnlock, kindChipLabel } from './agentsVocabulary';
import { unreadBadgeText } from './threadDerive';
import { SWITCH_WAITING_COPY } from './ThreadBanner';
import type { AgentViewT, ConnectionViewT, RetiredConnectionViewT } from './types';

/** Health for a connection row (card, rail, thread header). */
export function healthFor(
  agent: Pick<AgentViewT, 'vendor'>,
  c: ConnectionViewT,
  now: number,
): ReturnType<typeof deriveHealth> {
  return deriveHealth(
    {
      kind: c.kind,
      vendor: agent.vendor,
      state: c.state,
      lastSeenAt: c.lastSeenAt,
      verifiedAt: c.verifiedAt,
      remoteStatus: c.remoteStatus,
      availability: c.availability,
      credentialState: c.credential?.state ?? null,
      rateLimitedUntil: c.rateLimitedUntil,
    },
    new Date(now),
  );
}

/**
 * The agent's health (card, rail, thread header, member controls). While a switch is pending it is the switch's
 * status, never the old connection's (which may say "Token revoked" for a connection being replaced): the reason
 * the switch gives, else SWITCH_WAITING_COPY, with a hollow dot. Otherwise the current connection's health; null
 * with no connection.
 */
export function agentHealthFor(agent: AgentViewT, now: number): HealthView | null {
  if (agent.pendingSwitch !== null) {
    return { dot: 'hollow', copy: agent.pendingSwitch.waiting ?? SWITCH_WAITING_COPY, banner: null };
  }
  return agent.connection !== null ? healthFor(agent, agent.connection, now) : null;
}

/** One warning per retired connection whose remote revoke keeps failing. */
export function RetiredRevokeWarnings({
  retired,
}: {
  retired: readonly RetiredConnectionViewT[];
}): React.JSX.Element | null {
  const openDevicesPage = useCloudAccountStore((s) => s.openDevicesPage);
  if (retired.length === 0) return null;
  return (
    <>
      {retired.map((r) => (
        <div
          key={r.connectionId}
          role="status"
          data-testid="agent-retired-revoke-warning"
          className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-status-warning"
        >
          {r.remoteRevoke.state === 'pending' ? (
            <span>
              {`cyboflow couldn't revoke this agent's old Bridge access (${r.remoteRevoke.attempts} tries) · retrying`}
            </span>
          ) : (
            <>
              <span>
                cyboflow couldn&apos;t revoke this agent&apos;s old Bridge access and stopped retrying. Revoke it
                from the Devices page.
              </span>
              <Button variant="ghost" size="sm" onClick={() => void openDevicesPage()}>
                Manage devices…
              </Button>
            </>
          )}
        </div>
      ))}
    </>
  );
}

/** Whether Reconnect… applies: a revoked Bridge connection with no swap in flight. */
export function canReconnect(agent: AgentViewT): boolean {
  const c = agent.connection;
  return c !== null && c.kind === 'bridge' && c.state === 'revoked' && agent.pendingSwitch === null;
}

export function hasPairingDetails(agent: AgentViewT): boolean {
  const c = agent.connection;
  return (
    (c !== null && c.kind === 'bridge' && c.state !== 'revoked' && agent.pendingSwitch === null) ||
    agent.pendingSwitch?.connection.kind === 'bridge'
  );
}

export const DISCONNECT_MESSAGE =
  "cyboflow revokes this agent's Bridge connection. Its thread stays here; use Reconnect to pair it again.";
const ARCHIVE_MESSAGE =
  'It leaves your agents list and the rail, and is disconnected first if it is still connected. Its thread is kept.';
/** An agent in the cloud account: its disconnect is the account's, so it reaches every computer and the vendor. */
export const ARCHIVE_ACCOUNT_MESSAGE =
  'Archiving disconnects this agent on every computer signed in to your cyboflow account: its vendor stops ' +
  'receiving messages until someone reconnects it. It then leaves this computer\'s agents list and the rail. ' +
  'Its thread is kept.';

/** The archive confirmation: an agent in the account with a live connection is disconnected account-wide first. */
export function archiveMessage(agent: AgentViewT): string {
  const inAccount = agent.adopted || agent.accountHandle !== null;
  const connected = agent.connection !== null && agent.connection.state !== 'revoked';
  return inAccount && connected ? ARCHIVE_ACCOUNT_MESSAGE : ARCHIVE_MESSAGE;
}

export function AgentCard({
  agent,
  onOpen,
  onOpenPairing,
  onReconnect,
  onNewThread,
}: {
  agent: AgentViewT;
  onOpen: (id: string) => void;
  onOpenPairing: (id: string) => void;
  onReconnect: (id: string) => void;
  /** Opens the New thread dialog with this agent checked; without it the card has no New thread button. */
  onNewThread?: (agentId: string) => void;
}): React.JSX.Element {
  const now = useNow(30_000);
  const disconnect = usePersistentAgentsStore((s) => s.disconnect);
  const archiveAgent = usePersistentAgentsStore((s) => s.archiveAgent);
  // The thread list is the single source of unread: a home thread's id is its agent's id.
  const unread = usePersistentAgentsStore((s) => s.threadList.find((t) => t.id === agent.id)?.unreadCount ?? 0);
  const [confirm, setConfirm] = useState<'disconnect' | 'archive' | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const c = agent.connection;
  const health = agentHealthFor(agent, now);

  const doDisconnect = async (): Promise<void> => {
    setError(null);
    setNotice(null);
    const res = await disconnect(agent.id);
    if (!res.ok) {
      setError(failureCopyAndUnlock(res).copy);
    } else if (res.remoteRevoke === 'pending') {
      setNotice('Revoking on the Bridge — cyboflow keeps retrying.');
    }
  };

  const doArchive = async (): Promise<void> => {
    setError(null);
    const res = await archiveAgent(agent.id);
    if (!res.ok) {
      setError(failureCopyAndUnlock(res).copy);
      return;
    }
    if (useNavigationStore.getState().agentsEnvThreadId === agent.id) {
      useNavigationStore.getState().selectPersistentAgent(null);
    }
  };

  return (
    <div
      data-testid={`agent-card-${agent.id}`}
      className="flex flex-col gap-2 border border-border-primary bg-surface-primary px-4 py-3"
    >
      <div className="flex items-start gap-2">
        <VendorAvatar vendor={agent.vendor} name={agent.displayName} />
        <span
          title={agent.displayName}
          className="min-w-0 flex-1 break-words text-[12px] font-bold text-text-primary"
        >
          {agent.displayName}
        </span>
        {unreadBadgeText(unread) !== null && (
          <span
            data-testid="agent-card-unread"
            aria-label={`${unread} unread`}
            className="shrink-0 rounded-full bg-interactive px-1.5 text-[10px] font-bold leading-4 text-text-on-interactive"
          >
            {unreadBadgeText(unread)}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <Chip>{kindChipLabel(agent.vendor, c?.kind ?? 'bridge')}</Chip>
        <span className="font-mono text-[10px] text-text-tertiary">{`cf/${agent.handle}/`}</span>
      </div>

      <div className="flex items-start gap-2">
        <span className="mt-1">
          <HealthDot dot={health?.dot ?? 'neutral'} label={health?.copy ?? 'Not connected'} />
        </span>
        <span className="min-w-0 break-words text-[11px] text-text-secondary">
          {health?.copy ?? 'Not connected'}
        </span>
      </div>

      {agent.registration !== 'ok' && (
        <div role="status" data-testid="agent-handle-conflict" className="flex flex-col gap-1.5 text-[11px] text-status-warning">
          <span className="break-words">
            {agent.registration === 'local_placeholder'
              ? `Another agent on this computer already uses cf/${agent.accountHandle ?? requestedHandle(agent.handle)}/. Here this agent works as cf/${agent.handle}/ until you rename it. The new name is for this computer only.`
              : `Another agent in your account already uses cf/${requestedHandle(agent.handle)}/. This agent works as cf/${agent.handle}/ until you rename it.`}
          </span>
          {renaming ? (
            <RenameToUseForm
              agent={agent}
              scope={agent.registration === 'local_placeholder' ? 'this_computer' : 'account'}
              onClose={() => setRenaming(false)}
            />
          ) : (
            <span>
              <Button size="sm" variant="secondary" data-testid="agent-rename-to-use" onClick={() => setRenaming(true)}>
                Rename to use
              </Button>
            </span>
          )}
        </div>
      )}

      <RetiredRevokeWarnings retired={agent.retiredConnections} />

      {c !== null && c.availability.state !== 'locked' && (
        <CapabilityChips snapshot={c.capabilities} transport={c.transport} vendor={agent.vendor} />
      )}

      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" data-testid="agent-open-thread" onClick={() => onOpen(agent.id)}>
          Open thread
        </Button>
        {onNewThread !== undefined && (
          <Button size="sm" variant="ghost" data-testid="agent-new-thread" onClick={() => onNewThread(agent.id)}>
            New thread
          </Button>
        )}
        {hasPairingDetails(agent) && (
          <Button size="sm" variant="ghost" data-testid="agent-pairing-details" onClick={() => onOpenPairing(agent.id)}>
            Pairing details
          </Button>
        )}
        {canReconnect(agent) && (
          <Button size="sm" variant="ghost" data-testid="agent-reconnect" onClick={() => onReconnect(agent.id)}>
            Reconnect…
          </Button>
        )}
        {c !== null && c.state !== 'revoked' && (
          <Button size="sm" variant="ghost" data-testid="agent-disconnect" onClick={() => setConfirm('disconnect')}>
            Disconnect…
          </Button>
        )}
        <Button size="sm" variant="ghost" data-testid="agent-rename" onClick={() => setRenameOpen(true)}>
          Rename…
        </Button>
        <Button size="sm" variant="ghost" data-testid="agent-archive" onClick={() => setConfirm('archive')}>
          Archive…
        </Button>
      </div>

      {notice !== null && (
        <p role="status" className="text-[11px] text-text-secondary">
          {notice}
        </p>
      )}
      {error !== null && (
        <p role="alert" className="text-[11px] text-status-error">
          {error}
        </p>
      )}

      <RenameAgentDialog agent={agent} isOpen={renameOpen} onClose={() => setRenameOpen(false)} />
      <ConfirmDialog
        isOpen={confirm === 'disconnect'}
        onClose={() => setConfirm(null)}
        onConfirm={() => void doDisconnect()}
        title={`Disconnect ${agent.displayName}?`}
        message={DISCONNECT_MESSAGE}
        confirmText="Disconnect"
      />
      <ConfirmDialog
        isOpen={confirm === 'archive'}
        onClose={() => setConfirm(null)}
        onConfirm={() => void doArchive()}
        title={`Archive ${agent.displayName}?`}
        message={archiveMessage(agent)}
        confirmText="Archive"
      />
    </div>
  );
}
