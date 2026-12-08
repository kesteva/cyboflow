import { useNow } from '../../hooks/useNow';
import { useNavigationStore } from '../../stores/navigationStore';
import { usePersistentAgentsStore } from '../../stores/persistentAgentsStore';
import { Chip } from '../landing/QueuePrimitives';
import { healthFor } from './AgentCard';
import { AvatarStack } from './AvatarStack';
import { HealthDot } from './HealthDot';
import { VendorAvatar } from './VendorAvatar';
import { kindChipLabel } from './agentsVocabulary';
import { sortThreadsByRecency, unreadBadgeText } from './threadDerive';
import type { AgentViewT, ThreadSummaryT } from './types';

/** What a thread is called in the rail: its title, else the members' names (a home thread: its agent). */
function railLabel(thread: ThreadSummaryT, agent: AgentViewT | null): string {
  if (thread.title !== null && thread.title.trim() !== '') return thread.title;
  if (agent !== null) return agent.displayName;
  return thread.members.map((m) => m.displayName ?? m.handle ?? 'An agent').join(', ') || 'Thread';
}

/**
 * "Persistent agents" section at the top of the sidebar's scroll area: the threads, newest first, with an unread
 * count each. A home thread reads as its agent; a group thread shows stacked avatars and its title. Reads only the
 * store (never calls tRPC), and is absent unless the feature is running and at least one thread exists.
 */
export function PersistentAgentsRailSection(): React.JSX.Element | null {
  const running = usePersistentAgentsStore((s) => s.featureStatus?.running === true);
  const agents = usePersistentAgentsStore((s) => s.agents);
  const threadList = usePersistentAgentsStore((s) => s.threadList);
  const agentsEnvOpen = useNavigationStore((s) => s.agentsEnvOpen);
  const selectedId = useNavigationStore((s) => s.agentsEnvThreadId);
  const openAgentsEnv = useNavigationStore((s) => s.openAgentsEnv);
  const now = useNow(60_000);

  const rows = sortThreadsByRecency(threadList);
  if (!running || rows.length === 0) return null;

  return (
    <section data-testid="rail-persistent-agents" aria-label="Persistent agents" className="pb-1">
      <div className="flex items-center justify-between overflow-hidden px-4 py-2 text-sm uppercase">
        <span className="truncate text-text-tertiary">Persistent agents</span>
      </div>
      <ul>
        {rows.map((t) => {
          const selected = agentsEnvOpen && selectedId === t.id;
          const home = t.homeAgentId !== null && t.members.length === 1;
          const agent = home ? (agents.find((a) => a.id === t.homeAgentId) ?? null) : null;
          const health = agent?.connection != null ? healthFor(agent, agent.connection, now) : null;
          const label = railLabel(t, agent);
          const unread = unreadBadgeText(t.unreadCount);
          const member = t.members[0];
          return (
            <li key={t.id}>
              <button
                type="button"
                data-testid={`rail-thread-row-${t.id}`}
                aria-current={selected ? 'true' : undefined}
                onClick={() => openAgentsEnv({ threadId: t.id })}
                className={`mx-2 flex w-[calc(100%-1rem)] items-start gap-2 px-2 py-1.5 text-left transition-colors ${
                  selected ? 'bg-surface-secondary' : 'hover:bg-surface-hover'
                }`}
              >
                {home ? (
                  <VendorAvatar
                    vendor={agent?.vendor ?? member?.vendor ?? 'other'}
                    name={label}
                  />
                ) : (
                  <AvatarStack members={t.members} />
                )}
                <span className="min-w-0 flex-1">
                  <span title={label} className="block break-words text-[12px] font-bold leading-tight text-text-primary">
                    {label}
                  </span>
                  <span className="mt-0.5 flex flex-wrap items-center gap-1">
                    {home && agent !== null ? (
                      <>
                        <Chip>{kindChipLabel(agent.vendor, agent.connection?.kind ?? 'bridge')}</Chip>
                        <HealthDot dot={health?.dot ?? 'neutral'} label={health?.copy ?? 'Not connected'} />
                      </>
                    ) : home ? null : (
                      <Chip>{`${t.members.length} agents`}</Chip>
                    )}
                    {t.otherAccount && <Chip>Other account</Chip>}
                    {t.notInAccount && <Chip>Not in your account</Chip>}
                    {t.deletedAt !== null && <Chip>Deleted everywhere</Chip>}
                    {unread !== null && (
                      <span
                        data-testid={`rail-thread-unread-${t.id}`}
                        aria-label={`${t.unreadCount} unread`}
                        className="shrink-0 rounded-full bg-interactive px-1.5 text-[10px] font-bold leading-4 text-text-on-interactive"
                      >
                        {unread}
                      </span>
                    )}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
