import { useState, useEffect, memo } from 'react';
import { Settings } from './Settings';
import { DraggableProjectTreeView } from './DraggableProjectTreeView';
import { ArchiveProgress } from './ArchiveProgress';
import { Info, Check, Edit, CircleArrowDown, AlertTriangle, GitMerge, Kanban, Activity, Workflow, ScanEye, MonitorCog, Bug, ChevronLeft, Server } from 'lucide-react';
import { BugReportDialog } from './BugReportDialog';
import cyboflowLogo from '../assets/cyboflow-logo.svg';
import { IconButton } from './ui/Button';
import { Modal, ModalHeader, ModalBody } from './ui/Modal';
import { useConfigStore } from '../stores/configStore';
import { useUpdater } from '../hooks/useUpdater';
import { FeedDeprecatedDialog } from './FeedDeprecatedDialog';
import { claimFeedDeprecatedPrompt } from './feedDeprecatedPrompt';
import { trackEvent } from '../utils/telemetry';
import { skippedStepSet, useOnboardingStore } from '../stores/onboardingStore';
import { useNavigationStore } from '../stores/navigationStore';
import { isWindowsPlatform } from '../utils/platform';
import {
  guidedStepNumber,
  guidedStepTotal,
  isGuidedStep,
  visibleStepNumber,
  visibleStepTotal,
  ONBOARDING_LAUNCHING_STEP,
} from '../utils/onboarding';
import { GuidedMarker, useGuidedMarkActive, GUIDED_RING_STYLE } from './onboarding/guided/GuidedMarker';
import { GUIDED_TARGETS } from './onboarding/guided/GuidedLeader';
import { PersistentAgentsRailSection } from './agentsEnv/PersistentAgentsRailSection';

interface SidebarProps {
  onAboutClick: () => void;
  width: number;
  onResize: (e: React.MouseEvent) => void;
  /**
   * Whether the left rail is collapsed. The rail's own root box is hidden
   * (display:none) rather than unmounted, so the project tree's expansion state
   * and in-flight queries survive a collapse. Applied HERE, not by a wrapper in
   * App, because this component also renders the Settings / bug-report /
   * status-guide dialogs as siblings — a hidden wrapper would hide those too,
   * and Settings is openable from surfaces far outside the rail.
   */
  collapsed?: boolean;
  /**
   * Collapse the rail (App.tsx renders the thin strip that expands it again).
   * Optional so render sites that predate the collapsible rail — and unit tests
   * — keep compiling; when absent the header control is simply not shown.
   */
  onCollapse?: () => void;
  /** Count of pending human-review approvals (drives the rail badge). */
  pendingReviewCount: number;
  /** Whether the human-review pane is the active center view. */
  humanReviewActive: boolean;
  /** Toggle the human-review center pane. */
  onToggleHumanReview: () => void;
  /**
   * Count of non-done backlog tasks (drives the rail badge). Optional with a
   * safe default so existing render sites (e.g. unit tests predating the
   * backlog) keep compiling; App.tsx always supplies it.
   */
  backlogCount?: number;
  /** Whether the task-backlog pane is the active center view. */
  backlogActive?: boolean;
  /** Toggle the task-backlog center pane. */
  onToggleBacklog?: () => void;
  /**
   * Count of pending findings (drives the Insights rail badge). Optional with a
   * safe default so render sites predating the Insights pane keep compiling;
   * App.tsx always supplies it.
   */
  insightsCount?: number;
  /** Whether the Insights pane is the active center view. */
  insightsActive?: boolean;
  /** Toggle the Insights center pane. */
  onToggleInsights?: () => void;
  /** Whether the Workflows pane is the active center view. */
  workflowsActive?: boolean;
  /** Toggle the Workflows center pane. */
  onToggleWorkflows?: () => void;
  /** Whether the Verify-Queue pane is the active center view. */
  verifyQueueActive?: boolean;
  /** Toggle the Verify-Queue center pane. */
  onToggleVerifyQueue?: () => void;
  /** Whether the System pane (process & worktree monitor) is the active center view. */
  systemActive?: boolean;
  /** Toggle the System center pane. */
  onToggleSystem?: () => void;
  /**
   * Whether the Agents & Environments feature is running (= featureStatus.running: dev build +
   * config.agents.enabled, and the kill switch not set). When false the nav item and the rail
   * section are ABSENT (not disabled).
   */
  agentsEnvAvailable?: boolean;
  /** Whether the Agents & Environments pane is the active center view. */
  agentsEnvActive?: boolean;
  /** Toggle the Agents & Environments pane. */
  onToggleAgentsEnv?: () => void;
}

// Shared className for the circular icon "pill" that fronts each primary rail
// item (Task backlog / Insights / Workflows / Verify Queue / System). Hoisted so the one
// string is the single source of truth instead of being repeated per item.
const pillClass =
  'flex h-[22px] w-[22px] flex-shrink-0 items-center justify-center rounded-full bg-interactive text-text-on-interactive';

// Wrapped in React.memo — App.tsx now passes only stable/primitive props (see
// App.tsx's handleAboutClick + narrowed store
// selectors), so this skips re-rendering (and the DraggableProjectTreeView
// subtree beneath it) on App re-renders that don't actually change anything
// Sidebar reads, e.g. the mcpHealthStore's 5s poll tick.
export const Sidebar = memo(function Sidebar({
  onAboutClick,
  width,
  onResize,
  collapsed = false,
  onCollapse,
  pendingReviewCount,
  humanReviewActive,
  onToggleHumanReview,
  backlogCount = 0,
  backlogActive = false,
  onToggleBacklog,
  insightsCount = 0,
  insightsActive = false,
  onToggleInsights,
  workflowsActive = false,
  onToggleWorkflows,
  verifyQueueActive = false,
  onToggleVerifyQueue,
  systemActive = false,
  onToggleSystem,
  agentsEnvAvailable = false,
  agentsEnvActive = false,
  onToggleAgentsEnv,
}: SidebarProps) {
  // Settings dialog state lives in navigationStore, not here: any surface can
  // need to open it (e.g. the chat's provider-disabled failure row offering
  // "Open Settings → Integrations"), and Sidebar is simply where the dialog is
  // mounted. Keeping ONE source avoids a second, unreachable open path.
  const isSettingsOpen = useNavigationStore((s) => s.settingsOpen);
  const settingsInitialTab = useNavigationStore((s) => s.settingsTab);
  const openSettings = useNavigationStore((s) => s.openSettings);
  const closeSettings = useNavigationStore((s) => s.closeSettings);
  const onboardingHydrated = useOnboardingStore((state) => state.hydrated);
  const onboardingStatus = useOnboardingStore((state) => state.status);
  const onboardingStep = useOnboardingStore((state) => state.step);
  // The tour may skip its one conditional step, so "Step n of N" has to count
  // what this run actually shows (skippedStepSet returns stable identities).
  const onboardingSkipped = useOnboardingStore((state) => skippedStepSet(state));
  const showResumeSetup = onboardingHydrated && onboardingStatus === 'skipped';
  // Guided step 14 ("Launching your session now") pairs its callout with a
  // marker on this rail item, ringed while the tour is on that step.
  const launchingMark = useGuidedMarkActive(ONBOARDING_LAUNCHING_STEP);
  const demoModeEnabled = useConfigStore((state) => state.config?.demoMode ?? false);
  const [showStatusGuide, setShowStatusGuide] = useState(false);
  const [showBugReport, setShowBugReport] = useState(false);
  const [version, setVersion] = useState<string>('');
  const [gitCommit, setGitCommit] = useState<string>('');
  const [worktreeName, setWorktreeName] = useState<string>('');
  // Dev builds only, and only when the session was RENAMED away from its
  // worktree slug — the main process reports it in that case alone.
  const [sessionName, setSessionName] = useState<string>('');
  const [isDev, setIsDev] = useState<boolean>(false);
  const { state: updateState, download: downloadUpdate, install: installUpdate, check: checkForUpdate } = useUpdater();
  const [showFeedDeprecated, setShowFeedDeprecated] = useState(false);
  const feedDeprecated = updateState.status === 'feed-deprecated';
  useEffect(() => {
    // Once per launch; afterwards the pill below is the way back in.
    if (feedDeprecated && claimFeedDeprecatedPrompt()) setShowFeedDeprecated(true);
    // Leaving the state (notice withdrawn) closes the dialog so a later
    // re-deprecation in the same session does not silently reopen it.
    if (!feedDeprecated) setShowFeedDeprecated(false);
  }, [feedDeprecated]);
  // The footer's middle segment: a renamed session reads far better than the
  // `hidden-comet-20260901` worktree slug it was generated as, so it wins when
  // present. The worktree name remains the label for an unrenamed session (the
  // two are identical there) and in the About dialog, which shows both.
  const workspaceLabel = sessionName || worktreeName;
  useEffect(() => {
    // Fetch version info on component mount
    const fetchVersion = async () => {
      try {
        console.log('[Sidebar Debug] Fetching version info...');
        const result = await window.electronAPI.getVersionInfo();
        console.log('[Sidebar Debug] Version info result:', result);
        if (result.success && result.data) {
          console.log('[Sidebar Debug] Version data:', result.data);
          if (result.data.current) {
            setVersion(result.data.current);
            console.log('[Sidebar Debug] Set version:', result.data.current);
          }
          if (result.data.gitCommit) {
            setGitCommit(result.data.gitCommit);
            console.log('[Sidebar Debug] Set gitCommit:', result.data.gitCommit);
          }
          if (result.data.worktreeName) {
            setWorktreeName(result.data.worktreeName);
            console.log('[Sidebar Debug] Set worktreeName:', result.data.worktreeName);
          } else {
            console.log('[Sidebar Debug] No worktreeName in response');
          }
          if (result.data.sessionName) {
            setSessionName(result.data.sessionName);
          }
          setIsDev(result.data.variant === 'dev');
        }
      } catch (error) {
        console.error('Failed to fetch version:', error);
      }
    };

    fetchVersion();
  }, []);

  useEffect(() => {
    // Silently probe for an available update once on mount so the bottom-of-rail
    // version line can flip to an "Update available" pill. Fail-soft: dev /
    // unpackaged builds resolve to 'unsupported' and keep the muted version line.
    void checkForUpdate();
    // checkForUpdate is a fresh closure each render but we only want the mount
    // probe; intentionally omit it from deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    // Boot-time schema-version gate: if the user picked "Check for Updates" when
    // an older build opened a DB a newer build had advanced, the main process
    // flags it. Consume the one-shot flag on mount and open Settings → Updates.
    const consumeOpenUpdateSettings = async () => {
      try {
        const open = await window.electronAPI.invoke('app:consume-open-update-settings');
        if (open === true) {
          openSettings('updates');
        }
      } catch (error) {
        console.error('Failed to consume open-update-settings flag:', error);
      }
    };
    consumeOpenUpdateSettings();
    // Mount-once by design (the flag is one-shot); openSettings is a stable
    // zustand action, so omitting it cannot go stale.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <div
        data-testid="sidebar"
        className="bg-surface-primary text-text-primary h-full flex flex-col pt-4 relative flex-shrink-0 border-r border-border-primary"
        // The persisted drag width (up to 600px) is set on a large window; on a
        // narrow one an unclamped 500px sidebar + the default-width right rail
        // starve the center column to ~0 (composer collapses). Clamp to a
        // viewport fraction so the center always keeps usable width.
        // `collapsed` hides this box only — the dialogs below stay renderable.
        style={{
          width: `${width}px`,
          maxWidth: 'min(600px, 40vw)',
          ...(collapsed ? { display: 'none' } : {}),
        }}
      >
        {/* Resize handle */}
        <div
          className="absolute top-0 right-0 w-1 h-full cursor-col-resize group z-10"
          onMouseDown={onResize}
        >
          {/* Visual indicator */}
          <div className="absolute inset-0 bg-border-secondary group-hover:bg-interactive transition-colors" />
          {/* Larger grab area */}
          <div className="absolute -left-2 -right-2 top-0 bottom-0" />
          {/* Collapse handle — centered on the divider (the same pattern as the
              chat dock's grip chevrons). mousedown stops here so a click never
              starts a resize drag; ⌘[ does the same thing globally. */}
          {onCollapse && (
            <button
              type="button"
              data-testid="sidebar-collapse"
              aria-label="Collapse left rail"
              title="Collapse left rail"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={onCollapse}
              className="absolute top-1/2 -translate-y-1/2 right-0 translate-x-1/2 z-20 flex h-9 w-4 items-center justify-center rounded-full border border-border-primary bg-surface-primary text-text-tertiary hover:text-text-primary hover:border-interactive cursor-pointer"
            >
              <ChevronLeft size={12} />
            </button>
          )}
        </div>
        <div className="p-4 border-b border-border-primary flex items-center justify-between overflow-hidden">
          <div className="flex items-center space-x-2 min-w-0">
            <img src={cyboflowLogo} alt="Cyboflow" className="h-6 w-6 flex-shrink-0" />
            <h1 className="text-xl font-bold truncate">Cyboflow</h1>
            {isDev && (
              <span
                className="flex-shrink-0 rounded-[4px] border border-interactive px-1.5 py-px text-[10px] font-bold uppercase tracking-wide text-interactive"
                title="Dev build"
                data-testid="dev-chip"
              >
                Dev
              </span>
            )}
            {demoModeEnabled && (
              <span
                className="flex-shrink-0 rounded-[4px] border border-interactive px-1.5 py-px text-[10px] font-bold tracking-wide text-interactive"
                title="Demo mode — sandbox project with scripted agents. Turn off in Settings."
                data-testid="demo-mode-chip"
              >
                DEMO
              </span>
            )}
          </div>
          <div className="flex items-center space-x-2 flex-shrink-0">
            <IconButton
              onClick={() => { openSettings('general'); trackEvent('settings_opened'); }}
              aria-label="Settings"
              data-testid="settings-button"
              size="md"
              icon={
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                </svg>
              }
            />
          </div>
        </div>

        {/* Resume setup — only when the first-run tour was skipped/parked
            (hydrated gate avoids a boot-time flash before the store resolves).
            The card resumes the tour; the trailing × permanently dismisses it
            (persisted completed → never reappears; recoverable via Settings →
            Replay walkthrough). */}
        {showResumeSetup && (
          <div
            className="mx-2 mt-2 flex items-stretch border bg-surface-primary"
            style={{ borderWidth: '1.4px', borderColor: 'var(--color-interactive-primary)' }}
          >
            <button
              type="button"
              onClick={() => useOnboardingStore.getState().resume()}
              data-testid="onboarding-resume-setup"
              className="flex min-w-0 flex-1 items-center gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-surface-hover"
            >
              <span
                className="flex h-[22px] w-[22px] flex-shrink-0 items-center justify-center border text-interactive"
                style={{ borderWidth: '1.4px', borderColor: 'var(--color-interactive-primary)' }}
              >
                ▸
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[11.5px] font-bold leading-tight text-text-primary">Resume setup</span>
                <span className="block text-[10px] text-text-secondary">
                  {isGuidedStep(onboardingStep)
                    ? `Guided set-up · step ${guidedStepNumber(onboardingStep, onboardingSkipped)} of ${guidedStepTotal(onboardingSkipped)}`
                    : `Step ${visibleStepNumber(onboardingStep, onboardingSkipped)} of ${visibleStepTotal(onboardingSkipped)}`}
                </span>
              </span>
              <span className="flex-shrink-0 text-interactive" aria-hidden="true">
                →
              </span>
            </button>
            <button
              type="button"
              onClick={() => useOnboardingStore.getState().dismiss()}
              data-testid="onboarding-dismiss-setup"
              aria-label="Dismiss setup"
              title="Dismiss — don't show this again"
              className="flex w-7 flex-shrink-0 items-center justify-center border-l text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary"
              style={{ borderColor: 'var(--color-interactive-primary)' }}
            >
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                <path d="M3 3l6 6M9 3l-6 6" />
              </svg>
            </button>
          </div>
        )}

        {/* Human review — primary rail item; opens the full-width review pane */}
        <button
          type="button"
          onClick={onToggleHumanReview}
          aria-pressed={humanReviewActive}
          data-testid="human-review-rail-item"
          className={`mx-2 mt-2 flex items-center gap-2.5 border px-3 py-2.5 text-left transition-colors ${
            humanReviewActive
              ? 'border-border-emphasized bg-surface-primary'
              : 'border-border-primary bg-bg-primary hover:border-border-emphasized'
          }`}
          style={{
            ...(humanReviewActive ? { boxShadow: 'inset 3px 0 0 var(--color-interactive-primary)' } : {}),
            ...(launchingMark ? GUIDED_RING_STYLE : {}),
          }}
          data-guided-target={GUIDED_TARGETS.humanReview}
        >
          <span
            className="flex h-[22px] w-[22px] flex-shrink-0 items-center justify-center rounded-full text-white"
            style={{ background: 'repeating-linear-gradient(135deg, var(--human) 0 4px, var(--human-hatch) 4px 8px)' }}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="6" cy="4" r="2" />
              <path d="M2 11c.4-2.3 2-3.5 4-3.5s3.6 1.2 4 3.5" />
            </svg>
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[11.5px] font-bold leading-tight text-text-primary">Human review</span>
            <span className="block text-[10px] text-text-secondary">Pending approvals</span>
          </span>
          <span
            className={`min-w-[20px] flex-shrink-0 rounded-[9px] px-1.5 py-px text-center text-[10px] font-bold text-text-on-interactive ${
              pendingReviewCount > 0 ? 'bg-interactive' : 'bg-text-tertiary'
            }`}
          >
            {pendingReviewCount}
          </span>
          <GuidedMarker step={ONBOARDING_LAUNCHING_STEP} n={1} testId="onboarding-marker-human-review" />
        </button>

        {/* Task backlog — primary rail item directly below Human review; opens
            the full-width backlog pane (mirrors the Human-review markup). */}
        <button
          type="button"
          onClick={() => onToggleBacklog?.()}
          aria-pressed={backlogActive}
          data-testid="task-backlog-rail-item"
          className={`mx-2 mt-2 flex items-center gap-2.5 border px-3 py-2.5 text-left transition-colors ${
            backlogActive
              ? 'border-border-emphasized bg-surface-primary'
              : 'border-border-primary bg-bg-primary hover:border-border-emphasized'
          }`}
          style={backlogActive ? { boxShadow: 'inset 3px 0 0 var(--color-interactive-primary)' } : undefined}
        >
          <span className={pillClass}>
            <Kanban className="h-3 w-3" strokeWidth={2} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[11.5px] font-bold leading-tight text-text-primary">Task backlog</span>
            <span className="block text-[10px] text-text-secondary">Planning pipeline</span>
          </span>
          <span
            className={`min-w-[20px] flex-shrink-0 rounded-[9px] px-1.5 py-px text-center text-[10px] font-bold text-text-on-interactive ${
              backlogCount > 0 ? 'bg-interactive' : 'bg-text-tertiary'
            }`}
          >
            {backlogCount}
          </span>
        </button>

        {/* Insights — primary rail item directly below Task backlog; opens the
            full-width Insights pane (mirrors the Task-backlog markup). The badge
            counts pending findings. */}
        <button
          type="button"
          onClick={() => onToggleInsights?.()}
          aria-pressed={insightsActive}
          data-testid="insights-rail-item"
          className={`mx-2 mt-2 flex items-center gap-2.5 border px-3 py-2.5 text-left transition-colors ${
            insightsActive
              ? 'border-border-emphasized bg-surface-primary'
              : 'border-border-primary bg-bg-primary hover:border-border-emphasized'
          }`}
          style={insightsActive ? { boxShadow: 'inset 3px 0 0 var(--color-interactive-primary)' } : undefined}
        >
          <span className={pillClass}>
            <Activity className="h-3 w-3" strokeWidth={2} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[11.5px] font-bold leading-tight text-text-primary">Insights</span>
            <span className="block text-[10px] text-text-secondary">Findings · stats · quality</span>
          </span>
          <span
            className={`min-w-[20px] flex-shrink-0 rounded-[9px] px-1.5 py-px text-center text-[10px] font-bold text-text-on-interactive ${
              insightsCount > 0 ? 'bg-interactive' : 'bg-text-tertiary'
            }`}
          >
            {insightsCount}
          </span>
        </button>

        {/* Workflows — primary rail item directly below Insights; opens the
            full-width Workflows pane (flows & agents). No badge in v1. */}
        <button
          type="button"
          onClick={() => onToggleWorkflows?.()}
          aria-pressed={workflowsActive}
          data-testid="workflows-rail-item"
          className={`mx-2 mt-2 flex items-center gap-2.5 border px-3 py-2.5 text-left transition-colors ${
            workflowsActive
              ? 'border-border-emphasized bg-surface-primary'
              : 'border-border-primary bg-bg-primary hover:border-border-emphasized'
          }`}
          style={workflowsActive ? { boxShadow: 'inset 3px 0 0 var(--color-interactive-primary)' } : undefined}
        >
          <span className={pillClass}>
            <Workflow className="h-3 w-3" strokeWidth={2} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[11.5px] font-bold leading-tight text-text-primary">Workflows</span>
            <span className="block text-[10px] text-text-secondary">Flows &amp; agents</span>
          </span>
        </button>

        {/* Verify Queue — primary rail item directly below Workflows; opens the
            full-width Verify-Queue pane (visual-verification requests). No badge
            in v1. */}
        <button
          type="button"
          onClick={() => onToggleVerifyQueue?.()}
          aria-pressed={verifyQueueActive}
          data-testid="verify-queue-rail-item"
          className={`mx-2 mt-2 flex items-center gap-2.5 border px-3 py-2.5 text-left transition-colors ${
            verifyQueueActive
              ? 'border-border-emphasized bg-surface-primary'
              : 'border-border-primary bg-bg-primary hover:border-border-emphasized'
          }`}
          style={verifyQueueActive ? { boxShadow: 'inset 3px 0 0 var(--color-interactive-primary)' } : undefined}
        >
          <span className={pillClass}>
            <ScanEye className="h-3 w-3" strokeWidth={2} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[11.5px] font-bold leading-tight text-text-primary">Verify Queue</span>
            <span className="block text-[10px] text-text-secondary">Visual verification</span>
          </span>
        </button>

        {/* System — primary rail item directly below Verify Queue; opens the
            full-width System pane (live process & worktree monitor). Entirely
            absent on Windows: its disk sizing / process reaping is POSIX-shaped. */}
        {!isWindowsPlatform() && (
          <button
            type="button"
            onClick={() => onToggleSystem?.()}
            aria-pressed={systemActive}
            data-testid="system-rail-item"
            className={`mx-2 mt-2 flex items-center gap-2.5 border px-3 py-2.5 text-left transition-colors ${
              systemActive
                ? 'border-border-emphasized bg-surface-primary'
                : 'border-border-primary bg-bg-primary hover:border-border-emphasized'
            }`}
            style={systemActive ? { boxShadow: 'inset 3px 0 0 var(--color-interactive-primary)' } : undefined}
          >
            <span className={pillClass}>
              <MonitorCog className="h-3 w-3" strokeWidth={2} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[11.5px] font-bold leading-tight text-text-primary">System</span>
              <span className="block text-[10px] text-text-secondary">System · live process &amp; worktree monitor</span>
            </span>
          </button>
        )}

        {/* Agents & Environments — primary rail item below System; opens the full-width pane
            (persistent agents + environments placeholder). Absent unless the feature is running.
            No badge: unread shows on each thread's row in the rail section below. Shown on every
            platform (it is not POSIX-shaped like System). */}
        {agentsEnvAvailable && (
          <button
            type="button"
            onClick={() => onToggleAgentsEnv?.()}
            aria-pressed={agentsEnvActive}
            data-testid="agents-env-rail-item"
            className={`mx-2 mt-2 flex items-center gap-2.5 border px-3 py-2.5 text-left transition-colors ${
              agentsEnvActive
                ? 'border-border-emphasized bg-surface-primary'
                : 'border-border-primary bg-bg-primary hover:border-border-emphasized'
            }`}
            style={agentsEnvActive ? { boxShadow: 'inset 3px 0 0 var(--color-interactive-primary)' } : undefined}
          >
            <span className={pillClass}>
              <Server className="h-3 w-3" strokeWidth={2} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[11.5px] font-bold leading-tight text-text-primary">Agents &amp; Environments</span>
              <span className="block truncate text-[10px] text-text-secondary">Machines · persistent agents</span>
            </span>
          </button>
        )}

        <div className="flex-1 overflow-y-auto overflow-x-hidden min-h-0">
          {agentsEnvAvailable && <PersistentAgentsRailSection />}
          <div className="px-4 py-2 text-sm uppercase flex items-center justify-between overflow-hidden">
            <span className="truncate text-text-tertiary">Projects & Sessions</span>
            <div className="flex items-center space-x-1">
              <IconButton
                aria-label="View status legend"
                size="sm"
                onClick={() => setShowStatusGuide(true)}
                icon={<Info className="w-4 h-4" />}
              />
            </div>
          </div>
          <DraggableProjectTreeView />
        </div>
        
        {/* Bottom section - always visible */}
        <div className="flex-shrink-0">
          {/* Archive progress indicator above version */}
          <ArchiveProgress />

          {/* Bug report + version share one bordered footer block, so the
              divider reads as the top of the whole footer rather than as a
              separator between them.

              NOTE the block itself is NOT gated on `version` — only the version
              line inside it is. Bug reporting is deliberately prominent and
              always present: a report must be filable before the version fetch
              resolves, and whatever the update pill is doing. */}
          <div className="px-4 py-2 border-t border-border-primary">
            <div className="pt-0.5 pb-[5px]">
              <button
                onClick={() => setShowBugReport(true)}
                title="Report a problem with Cyboflow"
                className="flex items-center justify-center gap-1.5 w-full px-3 py-1 text-xs font-medium rounded-md border border-border-primary text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors"
              >
                <Bug className="w-3.5 h-3.5" />
                <span>Report a bug</span>
              </button>
            </div>

            {/* Version display — flips to an update pill when the auto-updater
                has news, otherwise shows the muted version line. */}
            {version &&
              (updateState.status === 'available' ? (
                <div
                  className="text-xs text-center rounded px-2 py-1 cursor-pointer w-full truncate bg-interactive text-text-on-interactive hover:bg-interactive-hover transition-colors"
                  onClick={() => void downloadUpdate()}
                  title={`Version ${updateState.version} is available — click to download`}
                >
                  Update available →
                </div>
              ) : updateState.status === 'downloading' ? (
                <div
                  className="w-full"
                  title={`Downloading update… ${updateState.percent}%`}
                >
                  <div className="h-1.5 w-full rounded-full bg-surface-secondary overflow-hidden">
                    <div
                      className="h-full bg-interactive transition-all duration-200"
                      style={{ width: `${updateState.percent}%` }}
                    />
                  </div>
                  <div className="text-xs text-text-tertiary text-center mt-1 truncate">
                    Downloading… {updateState.percent}%
                  </div>
                </div>
              ) : updateState.status === 'downloaded' ? (
                <div
                  className="text-xs text-center rounded px-2 py-1 cursor-pointer w-full truncate bg-interactive text-text-on-interactive hover:bg-interactive-hover transition-colors"
                  onClick={installUpdate}
                  title={`Version ${updateState.version} is ready — restart to finish updating`}
                >
                  Restart to update
                </div>
              ) : updateState.status === 'feed-deprecated' ? (
                <div
                  className="text-xs text-center rounded px-2 py-1 cursor-pointer w-full truncate border border-status-warning/40 bg-status-warning/10 text-status-warning hover:bg-status-warning/20 transition-colors"
                  onClick={() => setShowFeedDeprecated(true)}
                  title="Automatic updates no longer work for this version — click for details"
                >
                  Update manually →
                </div>
              ) : (
                <div
                  className="text-xs text-text-tertiary text-center cursor-pointer hover:text-text-secondary transition-colors truncate"
                  onClick={onAboutClick}
                  title="Click to view version details"
                >
                  v{version}{workspaceLabel && ` • ${workspaceLabel}`}{gitCommit && ` • ${gitCommit}`}
                </div>
              ))}
          </div>
        </div>
    </div>

      <Settings isOpen={isSettingsOpen} onClose={closeSettings} initialTab={settingsInitialTab} />

      {updateState.status === 'feed-deprecated' && (
        <FeedDeprecatedDialog
          isOpen={showFeedDeprecated}
          onClose={() => setShowFeedDeprecated(false)}
          notice={updateState.notice}
          currentVersion={version}
          onCheckAgain={() => void checkForUpdate()}
          checking={updateState.rechecking === true}
        />
      )}

      <BugReportDialog isOpen={showBugReport} onClose={() => setShowBugReport(false)} />
      
      {/* Status Guide Modal */}
      <Modal 
        isOpen={showStatusGuide} 
        onClose={() => setShowStatusGuide(false)}
        size="lg"
      >
        <ModalHeader>Status Indicators Guide</ModalHeader>
        <ModalBody>
            
            <div className="space-y-4">
              {/* Project Indicators */}
              <div className="pb-3 border-b border-border-primary">
                <h4 className="text-sm font-medium text-text-primary mb-2">Project Indicators</h4>
                <div className="flex items-center gap-3">
                  <div className="relative">
                    <svg className="w-4 h-4 text-interactive" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
                      <path d="M6 3v12M6 3a9 9 0 0 0 9 9m-9-9a9 9 0 0 1 9 9m0-9h12" />
                    </svg>
                    <div className="absolute -bottom-0.5 -right-0.5 w-2 h-2 bg-status-success rounded-full"></div>
                  </div>
                  <div>
                    <span className="text-text-secondary font-medium">Git Project</span>
                    <p className="text-text-tertiary text-sm">Project connected to a git repository</p>
                  </div>
                </div>
              </div>
              
              {/* Session Status Indicators */}
              <div className="pb-3 border-b border-border-primary">
                <h4 className="text-sm font-medium text-text-primary mb-2">Session Status</h4>
                <div className="space-y-3">
                  <div className="flex items-center gap-3">
                    <div className="w-3 h-3 bg-status-success rounded-full animate-pulse flex-shrink-0"></div>
                    <div>
                      <span className="text-text-secondary font-medium">Initializing</span>
                      <p className="text-text-tertiary text-sm">Setting up git worktree and environment</p>
                    </div>
                  </div>
                  
                  <div className="flex items-center gap-3">
                    <div className="w-3 h-3 bg-status-success rounded-full animate-pulse flex-shrink-0"></div>
                    <div>
                      <span className="text-text-secondary font-medium">Running</span>
                      <p className="text-text-tertiary text-sm">Claude is actively processing your request</p>
                    </div>
                  </div>
                  
                  <div className="flex items-center gap-3">
                    <div className="w-3 h-3 bg-status-warning rounded-full animate-pulse flex-shrink-0"></div>
                    <div>
                      <span className="text-text-secondary font-medium">Waiting</span>
                      <p className="text-text-tertiary text-sm">Claude needs your input to continue</p>
                    </div>
                  </div>
                  
                  <div className="flex items-center gap-3">
                    <div className="w-3 h-3 bg-status-neutral rounded-full flex-shrink-0"></div>
                    <div>
                      <span className="text-text-secondary font-medium">Completed</span>
                      <p className="text-text-tertiary text-sm">Task finished successfully</p>
                    </div>
                  </div>
                  
                  <div className="flex items-center gap-3">
                    <div className="w-3 h-3 bg-status-info rounded-full animate-pulse flex-shrink-0"></div>
                    <div>
                      <span className="text-text-secondary font-medium">New Activity</span>
                      <p className="text-text-tertiary text-sm">Session has new unviewed results</p>
                    </div>
                  </div>
                  
                  <div className="flex items-center gap-3">
                    <div className="w-3 h-3 bg-status-error rounded-full flex-shrink-0"></div>
                    <div>
                      <span className="text-text-secondary font-medium">Error</span>
                      <p className="text-text-tertiary text-sm">Something went wrong with the session</p>
                    </div>
                  </div>
                </div>
              </div>
              
              {/* Git Status Indicators */}
              <div>
                <h4 className="text-sm font-medium text-text-primary mb-2">Git Status Indicators</h4>
                <p className="text-text-tertiary text-sm mb-3">Click any indicator to view detailed changes in the Diff panel</p>
                
                {/* HIGH PRIORITY */}
                <div className="mb-3">
                  <p className="text-xs font-medium text-text-tertiary mb-2">HIGH PRIORITY</p>
                  <div className="space-y-2">
                    <div className="flex items-center gap-3 p-2 rounded">
                      <span className="inline-flex items-center justify-center gap-0.5 w-[5.5ch] px-1.5 py-0.5 text-xs rounded-md border bg-status-success/10 text-status-success border-border-primary">
                        <GitMerge className="w-3.5 h-3.5" strokeWidth={2} />
                        <span className="font-bold">3</span>
                      </span>
                      <span className="text-xs text-text-secondary"><strong>Ready to Merge</strong> - Changes ready to merge cleanly</span>
                    </div>
                    
                    <div className="flex items-center gap-3 p-2 rounded">
                      <span className="inline-flex items-center justify-center gap-0.5 w-[5.5ch] px-1.5 py-0.5 text-xs rounded-md border bg-status-warning/10 text-status-warning border-border-primary">
                        <AlertTriangle className="w-3.5 h-3.5" strokeWidth={2} />
                        <span className="font-bold">2</span>
                      </span>
                      <span className="text-xs text-text-secondary"><strong>Conflict Risk</strong> - Behind main, potential conflicts</span>
                    </div>
                  </div>
                </div>
                
                {/* SPECIAL CASES */}
                <div className="mb-3">
                  <p className="text-xs font-medium text-text-tertiary mb-2">SPECIAL CASES</p>
                  <div className="space-y-2">
                    <div className="flex items-center gap-3 p-2 rounded">
                      <span className="inline-flex items-center justify-center w-[5.5ch] px-1.5 py-0.5 text-xs rounded-md border bg-status-error/10 text-status-error border-border-primary">
                        <AlertTriangle className="w-3.5 h-3.5" strokeWidth={2} />
                      </span>
                      <span className="text-xs text-text-secondary"><strong>Conflicts</strong> - Active merge conflicts need resolution</span>
                    </div>
                    
                    <div className="flex items-center gap-3 p-2 rounded">
                      <span className="inline-flex items-center justify-center gap-0.5 w-[5.5ch] px-1.5 py-0.5 text-xs rounded-md border bg-status-info/10 text-status-info border-border-primary">
                        <Edit className="w-3.5 h-3.5" strokeWidth={2} />
                        <span className="font-bold">2</span>
                      </span>
                      <span className="text-xs text-text-secondary"><strong>Uncommitted</strong> - Work in progress</span>
                    </div>
                  </div>
                </div>
                
                {/* LOW PRIORITY */}
                <div>
                  <p className="text-xs font-medium text-text-tertiary mb-2">LOW PRIORITY</p>
                  <div className="space-y-2">
                    <div className="flex items-center gap-3 p-2 rounded">
                      <span className="inline-flex items-center justify-center gap-0.5 w-[5.5ch] px-1.5 py-0.5 text-xs rounded-md border bg-bg-tertiary text-text-tertiary border-border-primary">
                        <CircleArrowDown className="w-3.5 h-3.5" strokeWidth={2} />
                        <span className="font-bold">2</span>
                      </span>
                      <span className="text-xs text-text-secondary"><strong>Behind Only</strong> - No unique changes</span>
                    </div>
                    
                    <div className="flex items-center gap-3 p-2 rounded">
                      <span className="inline-flex items-center justify-center w-[5.5ch] px-1.5 py-0.5 text-xs rounded-md border bg-bg-tertiary text-text-tertiary border-border-primary">
                        <Check className="w-3.5 h-3.5" strokeWidth={2} />
                      </span>
                      <span className="text-xs text-text-secondary"><strong>Up to Date</strong> - Safe to remove</span>
                    </div>
                  </div>
                </div>
                
                <div className="mt-4 p-3 bg-status-info/10 border border-status-info/20 rounded-lg">
                  <p className="font-medium text-status-info text-xs mb-2">Tips</p>
                  <ul className="list-disc list-inside space-y-1 text-xs text-text-secondary">
                    <li>Focus on <strong>High Priority</strong> branches first</li>
                    <li>Numbers show commit count or file changes</li>
                    <li>Star (★) indicates counts above 9</li>
                    <li>Gray indicators are low priority - often safe to remove</li>
                    <li>Click any indicator to view detailed diff</li>
                  </ul>
                </div>
              </div>
            </div>
        </ModalBody>
      </Modal>
    </>
  );
});
