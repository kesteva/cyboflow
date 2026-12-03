import { useEffect, useRef, useState } from 'react';
import { Loader2, Plus } from 'lucide-react';
import { Button } from '../ui/Button';
import { trpc } from '../../trpc/client';
import { useNavigationStore, type AgentsEnvTab } from '../../stores/navigationStore';
import { usePersistentAgentsStore } from '../../stores/persistentAgentsStore';
import { useHostsStore } from '../../stores/hostsStore';
import { AgentsTab } from './AgentsTab';
import { ConnectAgentDialog } from './ConnectAgentDialog';
import { EnvironmentsTab } from './EnvironmentsTab';
import { AddEnvironmentDialog } from './AddEnvironmentDialog';
import { NewThreadDialog } from './NewThreadDialog';
import { PersistentAgentThreadView } from './PersistentAgentThreadView';

const TABS: ReadonlyArray<{ id: AgentsEnvTab; label: string }> = [
  { id: 'agents', label: 'Agents' },
  { id: 'environments', label: 'Environments' },
];

/** Center pane: the Agents tab (cards or one agent's thread) and the Environments tab. */
export function AgentsEnvironmentsView(): React.JSX.Element {
  const tab = useNavigationStore((s) => s.agentsEnvTab);
  const threadId = useNavigationStore((s) => s.agentsEnvThreadId);
  const setTab = useNavigationStore((s) => s.setAgentsEnvTab);
  const selectThread = useNavigationStore((s) => s.selectPersistentThread);
  const threadList = usePersistentAgentsStore((s) => s.threadList);
  const threadListStatus = usePersistentAgentsStore((s) => s.threadListStatus);
  const refreshThreadList = usePersistentAgentsStore((s) => s.refreshThreadList);
  const agents = usePersistentAgentsStore((s) => s.agents);
  const hostsStatus = useHostsStore((s) => s.featureStatus);
  const [connectOpen, setConnectOpen] = useState(false);
  const [addEnvOpen, setAddEnvOpen] = useState(false);
  const [resumeAgentId, setResumeAgentId] = useState<string | null>(null);
  const [reconnectAgentId, setReconnectAgentId] = useState<string | null>(null);
  // Open = the New thread dialog; its value is the agent whose card opened it (null from the header button).
  const [newThread, setNewThread] = useState<{ agentId: string | null } | null>(null);

  // Opening the pane is an implicit user action: ask main to decrypt the saved cloud sign-in (a no-op after
  // a failed decrypt, and when there is nothing to unlock).
  const unlockSent = useRef(false);
  useEffect(() => {
    if (unlockSent.current) return;
    unlockSent.current = true;
    try {
      void Promise.resolve(trpc.cyboflow.cloud.unlock.mutate({ explicitRetry: false })).catch(() => {});
    } catch {
      /* cloud procedures unavailable: nothing to unlock */
    }
  }, []);

  const selected = threadId !== null ? (threadList.find((t) => t.id === threadId) ?? null) : null;
  const missing = threadId !== null && selected === null;
  // An open thread owns the whole pane: its own header carries the way back, so the pane chrome hides.
  const threadOpen = tab === 'agents' && threadId !== null && selected !== null;

  // An agent's home thread has the agent's id. Every agent has one, so an agent missing from the list means the list
  // has not caught up yet (an agent connected a moment ago): read the list again before giving up on it.
  const missingAgent = missing && agents.some((a) => a.id === threadId);
  // The selection whose fresh read of the list came back without it.
  const [recheckedId, setRecheckedId] = useState<string | null>(null);

  // A deleted thread or an archived agent: drop the selection once the thread list is authoritative.
  useEffect(() => {
    if (!missing || threadListStatus !== 'ready' || threadId === null) return;
    if (!missingAgent || recheckedId === threadId) {
      setRecheckedId(null);
      selectThread(null);
      return;
    }
    let cancelled = false;
    void refreshThreadList().then(() => {
      if (!cancelled) setRecheckedId(threadId);
    });
    return () => {
      cancelled = true;
    };
  }, [missing, missingAgent, threadId, threadListStatus, recheckedId, refreshThreadList, selectThread]);

  const closeDialog = (): void => {
    setConnectOpen(false);
    setResumeAgentId(null);
    setReconnectAgentId(null);
  };

  const onTabKey = (e: React.KeyboardEvent): void => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    setTab(tab === 'agents' ? 'environments' : 'agents');
  };

  return (
    <div data-testid="agents-env-view" className="flex h-full w-full flex-col overflow-hidden bg-bg-primary">
      {!threadOpen && (
        <>
          <div className="flex items-center gap-3 border-b border-border-primary bg-bg-secondary px-7 py-4">
            <div className="min-w-0">
              <div className="eyebrow text-text-tertiary">Machines · persistent agents</div>
              <h2 className="text-base font-bold text-text-primary">Agents &amp; Environments</h2>
            </div>
            <div className="ml-auto flex items-center gap-2">
              {tab === 'agents' && threadId === null && agents.some((a) => a.archivedAt === null) && (
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Plus className="h-3 w-3" />}
                  data-testid="agents-new-thread-button"
                  onClick={() => setNewThread({ agentId: null })}
                >
                  New thread
                </Button>
              )}
              {tab === 'agents' && threadId === null && (
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Plus className="h-3 w-3" />}
                  data-testid="agents-connect-button"
                  onClick={() => setConnectOpen(true)}
                >
                  Connect an agent
                </Button>
              )}
              {tab === 'environments' && hostsStatus?.running === true && !hostsStatus.killed && (
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Plus className="h-3 w-3" />}
                  data-testid="environments-add-button"
                  onClick={() => setAddEnvOpen(true)}
                >
                  Add environment
                </Button>
              )}
            </div>
          </div>

          <div
            role="tablist"
            aria-label="Agents & Environments"
            onKeyDown={onTabKey}
            className="flex gap-5 border-b border-border-primary px-7"
          >
            {TABS.map((t) => {
              const active = tab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  tabIndex={active ? 0 : -1}
                  data-testid={`agents-env-tab-${t.id}`}
                  onClick={() => setTab(t.id)}
                  className={`py-2 font-mono text-[11px] transition-colors ${
                    active
                      ? 'border-b-2 border-interactive text-text-primary'
                      : 'border-b-2 border-transparent text-text-tertiary hover:text-text-primary'
                  }`}
                >
                  {t.label}
                </button>
              );
            })}
          </div>
        </>
      )}

      <div role="tabpanel" className="min-h-0 flex-1 overflow-hidden">
        {tab === 'environments' ? (
          <EnvironmentsTab />
        ) : threadId !== null && selected !== null ? (
          // Keyed by thread: another thread from the rail gets its own composer draft, scroll position and dialogs.
          <PersistentAgentThreadView
            key={threadId}
            threadId={threadId}
            onBack={() => selectThread(null)}
            onOpenPairing={setResumeAgentId}
            onReconnect={setReconnectAgentId}
          />
        ) : missing && (threadListStatus !== 'ready' || missingAgent) ? (
          <div className="flex h-full items-center justify-center text-text-tertiary">
            <Loader2 className="h-5 w-5 animate-spin" aria-label="Loading agent" />
          </div>
        ) : (
          <AgentsTab
            onConnect={() => setConnectOpen(true)}
            onOpenPairing={setResumeAgentId}
            onReconnect={setReconnectAgentId}
            onNewThread={(agentId) => setNewThread({ agentId })}
          />
        )}
      </div>

      <NewThreadDialog
        isOpen={newThread !== null}
        preselectAgentId={newThread?.agentId ?? null}
        onClose={() => setNewThread(null)}
      />
      <AddEnvironmentDialog isOpen={addEnvOpen} onClose={() => setAddEnvOpen(false)} />

      <ConnectAgentDialog
        isOpen={connectOpen || resumeAgentId !== null || reconnectAgentId !== null}
        resumeAgentId={resumeAgentId}
        reconnectAgentId={reconnectAgentId}
        onClose={closeDialog}
        onOpenThread={(id) => {
          closeDialog();
          // The dialog names an agent; its home thread has the same id.
          selectThread(id);
        }}
      />
    </div>
  );
}
