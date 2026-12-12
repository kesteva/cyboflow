import { useState } from 'react';
import { Button } from '../ui/Button';
import { parseTimestamp } from '../../utils/timestampUtils';
import { useNow } from '../../hooks/useNow';
import { usePersistentAgentsStore } from '../../stores/persistentAgentsStore';
import { RetiredRevokeWarnings } from './AgentCard';
import { CloudSignInPrompt } from './CloudSignInPrompt';
import { formatClock } from './agentsEnvFormat';
import { vendorAppName } from './agentsVocabulary';
import type { AgentViewT } from './types';

export type ThreadBannerKind =
  | 'not_connected'
  | 'revoked'
  | 'auth_failed'
  | 'cloud_signed_out'
  | 'cloud_locked'
  | 'other_account'
  | 'bridge_disabled'
  | 'connector_blocked'
  | 'pending'
  | 'stale'
  | 'rate_limited';
export type ThreadBannerAction = 'sign_in' | 'pairing' | 'reconnect' | null;
export interface ThreadBanner {
  kind: ThreadBannerKind;
  tone: 'neutral' | 'warning' | 'error';
  copy: string;
  action: ThreadBannerAction;
}

const BRIDGE_OFF_COPY = 'The Bridge is turned off on this computer; messages are not being collected.';

/** A reconnect (a pending switch) waiting for its new connection, when the switch gives no reason of its own. */
export const SWITCH_WAITING_COPY = 'Reconnecting · waiting for the new connection to verify.';

/** Pure; first match in table order; null for a healthy connection. */
export function selectThreadBanner(args: {
  agent: AgentViewT;
  bridgeDisabled: boolean;
  now: number;
}): ThreadBanner | null {
  const { agent, bridgeDisabled, now } = args;
  const c = agent.connection;
  if (c === null) return { kind: 'not_connected', tone: 'neutral', copy: 'Not connected.', action: null };
  const a = c.availability;
  const isBridge = c.kind === 'bridge';

  if (c.state === 'revoked') {
    return {
      kind: 'revoked',
      tone: 'error',
      copy: "Token revoked. This agent can't receive messages.",
      // A reconnect already in flight is shown in the strip below; a second one would orphan its new connection.
      action: isBridge && agent.pendingSwitch === null ? 'reconnect' : null,
    };
  }
  if (c.state === 'auth_failed') {
    return { kind: 'auth_failed', tone: 'error', copy: 'API key rejected · reconnect.', action: null };
  }
  if (a.state === 'signed_out' || a.state === 'device_revoked') {
    return {
      kind: 'cloud_signed_out',
      tone: 'warning',
      copy: "This computer isn't signed in to cyboflow cloud, so Bridge messages aren't being collected.",
      action: 'sign_in',
    };
  }
  if (a.state === 'locked') {
    return {
      kind: 'cloud_locked',
      tone: 'neutral',
      copy: a.message ?? 'Waiting for the cyboflow cloud sign-in to unlock.',
      action: 'sign_in',
    };
  }
  if (a.state === 'other_account') {
    return {
      kind: 'other_account',
      tone: 'warning',
      copy: a.message ?? 'This connection was created under a different cyboflow cloud account.',
      action: null,
    };
  }
  if (a.state === 'disabled' || (isBridge && bridgeDisabled)) {
    return { kind: 'bridge_disabled', tone: 'warning', copy: a.message ?? BRIDGE_OFF_COPY, action: null };
  }
  if (a.state === 'needs_update' || a.state === 'not_entitled' || a.state === 'unavailable') {
    return {
      kind: 'connector_blocked',
      tone: 'warning',
      copy: a.message ?? 'This connection is unavailable right now.',
      action: null,
    };
  }
  if (c.state === 'pending') {
    return {
      kind: 'pending',
      tone: 'neutral',
      copy: 'Not yet verified · waiting for its first reply. Messages wait on the Bridge until it checks in.',
      action: isBridge ? 'pairing' : null,
    };
  }
  if (c.state === 'stale') {
    const since = c.lastSeenAt !== null ? formatClock(c.lastSeenAt, new Date(now)) : '';
    const quiet = since !== '' ? `Quiet since ${since}` : 'Quiet';
    // What to do if checking in is not enough depends on how it reaches cyboflow: a pairing code or a token.
    const repairHint = !isBridge
      ? ''
      : c.transport === 'relay-http'
        ? ' If its token stopped working, issue a new one in Pairing details.'
        : ' If it was signed out, get a new pairing code.';
    return {
      kind: 'stale',
      tone: 'warning',
      copy: `${quiet} · messages wait on the bridge. Open ${vendorAppName(agent.vendor)} and ask it to check its cyboflow messages.${repairHint}`,
      action: isBridge ? 'pairing' : null,
    };
  }
  if (c.rateLimitedUntil !== null && parseTimestamp(c.rateLimitedUntil).getTime() > now) {
    return { kind: 'rate_limited', tone: 'warning', copy: 'Rate limited by the vendor · retrying.', action: null };
  }
  return null;
}

const TONE_CLASS: Record<ThreadBanner['tone'], string> = {
  neutral: 'border-border-primary bg-surface-secondary text-text-secondary',
  warning: 'border-status-warning/40 bg-status-warning/10 text-status-warning',
  error: 'border-status-error/40 bg-status-error/10 text-status-error',
};

export interface MemberBanner {
  agent: AgentViewT;
  banner: ThreadBanner;
}

/** The members whose connection shows a banner, in the order given. Pure. */
export function selectMemberBanners(args: {
  members: readonly AgentViewT[];
  bridgeDisabled: boolean;
  now: number;
}): MemberBanner[] {
  const out: MemberBanner[] = [];
  for (const agent of args.members) {
    const banner = selectThreadBanner({ agent, bridgeDisabled: args.bridgeDisabled, now: args.now });
    if (banner !== null) out.push({ agent, banner });
  }
  return out;
}

/** A member needs attention while it shows a banner, a reconnect in flight, or an old connection that will not revoke. */
function needsAttention(agent: AgentViewT, banner: ThreadBanner | null): boolean {
  return banner !== null || agent.pendingSwitch?.connection.kind === 'bridge' || agent.retiredConnections.length > 0;
}

/** The worst tone among the banners (error, else warning, else neutral); a revoke that keeps failing is a warning. */
export function worstTone(entries: ReadonlyArray<{ banner: ThreadBanner | null; agent: AgentViewT }>): ThreadBanner['tone'] {
  let tone: ThreadBanner['tone'] = 'neutral';
  for (const { banner, agent } of entries) {
    if (banner?.tone === 'error') return 'error';
    if (banner?.tone === 'warning' || agent.retiredConnections.length > 0) tone = 'warning';
  }
  return tone;
}

/** One agent's banner, reconnect strip and revoke warnings; `prefix` names the member in a thread of several. */
function AgentBanner({
  agent,
  banner,
  prefix,
  onOpenPairing,
  onReconnect,
}: {
  agent: AgentViewT;
  banner: ThreadBanner | null;
  prefix?: string;
  onOpenPairing: (agentId: string) => void;
  onReconnect: (agentId: string) => void;
}): React.JSX.Element | null {
  const switching = agent.pendingSwitch?.connection.kind === 'bridge';
  const retired = agent.retiredConnections;
  if (banner === null && !switching && retired.length === 0) return null;
  const who = prefix !== undefined ? <span className="font-bold">{`${prefix}: `}</span> : null;

  return (
    <div className="flex flex-col gap-1" data-testid={prefix !== undefined ? `thread-banner-member-${agent.id}` : undefined}>
      {banner !== null && (
        <div
          role="status"
          data-testid="thread-banner"
          data-kind={banner.kind}
          className={`flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-7 py-2 text-[12px] ${TONE_CLASS[banner.tone]}`}
        >
          {/* A locked sign-in: the header's connection line already says why, so only the remedy shows here. */}
          {banner.kind !== 'cloud_locked' && (
            <span className="min-w-0 break-words">
              {who}
              {banner.copy}
            </span>
          )}
          {banner.kind === 'cloud_locked' && who}
          {banner.action === 'sign_in' && <CloudSignInPrompt compact />}
          {banner.action === 'pairing' && (
            <Button variant="ghost" size="sm" onClick={() => onOpenPairing(agent.id)}>
              Pairing details
            </Button>
          )}
          {banner.action === 'reconnect' && (
            <Button variant="ghost" size="sm" data-testid="thread-banner-reconnect" onClick={() => onReconnect(agent.id)}>
              Reconnect…
            </Button>
          )}
        </div>
      )}
      {switching && (
        <div
          role="status"
          data-testid="thread-banner-switching"
          className={`flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-7 py-2 text-[12px] ${TONE_CLASS.neutral}`}
        >
          <span>
            {who}
            {agent.pendingSwitch?.waiting ?? SWITCH_WAITING_COPY}
          </span>
          <Button variant="ghost" size="sm" onClick={() => onOpenPairing(agent.id)}>
            Pairing details
          </Button>
        </div>
      )}
      {retired.length > 0 && (
        <div className="px-7 py-1">
          <RetiredRevokeWarnings retired={retired} />
        </div>
      )}
    </div>
  );
}

/**
 * What needs attention in a thread's connections. One agent: its banner, as always. Several: a single summary line
 * ("2 members need attention", the worst tone) that expands into each member's own banner, named.
 */
export function ThreadBanner({
  members,
  onOpenPairing,
  onReconnect,
}: {
  members: readonly AgentViewT[];
  onOpenPairing: (agentId: string) => void;
  onReconnect: (agentId: string) => void;
}): React.JSX.Element | null {
  const now = useNow(30_000);
  const bridgeDisabled = usePersistentAgentsStore((s) => s.featureStatus?.bridgeDisabled === true);
  const [expanded, setExpanded] = useState(false);

  if (members.length === 1) {
    const agent = members[0];
    return (
      <AgentBanner
        agent={agent}
        banner={selectThreadBanner({ agent, bridgeDisabled, now })}
        onOpenPairing={onOpenPairing}
        onReconnect={onReconnect}
      />
    );
  }

  const entries = members.map((agent) => ({ agent, banner: selectThreadBanner({ agent, bridgeDisabled, now }) }));
  const attention = entries.filter((e) => needsAttention(e.agent, e.banner));
  if (attention.length === 0) return null;
  const tone = worstTone(attention);
  const text = attention.length === 1 ? '1 member needs attention' : `${attention.length} members need attention`;

  return (
    <div className="flex flex-col gap-1">
      <div
        role="status"
        data-testid="thread-banner-summary"
        data-tone={tone}
        className={`flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-7 py-2 text-[12px] ${TONE_CLASS[tone]}`}
      >
        <span>{text}</span>
        <Button
          variant="ghost"
          size="sm"
          data-testid="thread-banner-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? 'Hide' : 'Show'}
        </Button>
      </div>
      {expanded &&
        attention.map(({ agent, banner }) => (
          <AgentBanner
            key={agent.id}
            agent={agent}
            banner={banner}
            prefix={agent.displayName}
            onOpenPairing={onOpenPairing}
            onReconnect={onReconnect}
          />
        ))}
    </div>
  );
}
