import { create } from 'zustand';
import { trackEvent } from '../utils/telemetry';

/** Fire a `view_opened` usage event for a center-pane panel (open-edge only). */
function fireViewOpened(view: 'human_review' | 'backlog' | 'insights' | 'workflows' | 'verify_queue'): void {
  trackEvent('view_opened', { view });
}

/** Tabs the Settings dialog can open on (mirrors Settings.tsx's own union). */
export type SettingsTab =
  | 'general'
  | 'shortcuts'
  | 'ai'
  | 'assistant'
  | 'integrations'
  | 'notifications'
  | 'updates';

/**
 * Options carried into the new-flow wizard when it becomes the center surface.
 * `lockProjectId` pins the wizard to a project (rail "+ NEW FLOW" on a project);
 * `fromAgentId` records the agent the launch originated from; `allowQuick`
 * permits the quick-session escape hatch. All optional — a bare goToWizard()
 * stores {}.
 */
export interface WizardOpts {
  lockProjectId?: number;
  fromAgentId?: string;
  allowQuick?: boolean;
  /**
   * Preselect the workflow with this `meta.name` (e.g. `'compound'`) when the
   * wizard's workflow list loads, and auto-advance to the ③ Configure step ONCE
   * so the caller lands directly on the launch surface. Unlike the implicit
   * default-workflow preselect (which only sets selection state), this explicit
   * preselect performs the one-shot ② → ③ advance. Used by the Insights "Run
   * compounding session" CTA to drop the user straight into a `/compound`
   * launch.
   */
  preselectWorkflowName?: string;
  /**
   * Preselect the workflow with this ROW id (the `workflows` table id, e.g.
   * `'wf-3-planner'`) when the wizard loads. Used by the Workflows gallery's
   * per-card Run action, which knows the concrete workflow row it wants to launch
   * (distinct from {@link preselectWorkflowName}, which preselects by built-in
   * name and is used by name-keyed CTAs like the Insights "Run compounding
   * session" button).
   */
  preselectWorkflowId?: string;
  /**
   * Selected finding ids (`review_items.id`) carried by the Insights triage
   * tray's "Run compounding session" CTA. The wizard threads these into
   * `runs.start` as `findingIds` — but ONLY when the launched workflow is
   * `compound` (the seed is compound-only). Ignored for every other flow.
   */
  selectedFindingIds?: string[];
}

export interface NavigationState {
  /**
   * Which center surface is showing. The home view hosts the rail-driven
   * overlays (`humanReviewOpen` / `backlogOpen`); the wizard hosts the new-flow
   * launcher; the session view hosts an open run/session. Distinct from the
   * `home` overlays so the App can route the center on a single discriminant.
   */
  view: 'home' | 'wizard' | 'session';
  /** Options for the wizard view; null when not in (or never were in) the wizard. */
  wizardOpts: WizardOpts | null;
  activeView: 'sessions' | 'project';
  activeProjectId: number | null;
  /**
   * Whether the full-width human-review pane is the active center surface
   * (App swaps it in over CyboflowRoot — see docs/SHELL-LAYOUT.md). Lives here
   * rather than in App-local state so the rail navigation handlers in
   * DraggableProjectTreeView can dismiss it when the user picks a project /
   * session / run — including re-clicking the already-active one, which a
   * store-selection watcher would miss.
   */
  humanReviewOpen: boolean;
  /**
   * Whether the full-width task-backlog pane is the active center surface
   * (App swaps it in over CyboflowRoot — mirrors `humanReviewOpen`). Lives here
   * so the rail navigation handlers can dismiss it when the user picks a
   * project / session / run. Mutually exclusive with `humanReviewOpen` — opening
   * one closes the other so the center never tries to render both.
   */
  backlogOpen: boolean;
  /**
   * Whether the full-width Insights pane is the active center surface (App swaps
   * it in over the home surface — third sibling alongside `humanReviewOpen` /
   * `backlogOpen`). Lives here so the rail navigation handlers can dismiss it on
   * any nav away. Mutually exclusive with BOTH overlays — opening insights closes
   * human review + the backlog, and opening either of those (or any project /
   * session nav) closes insights, so the center only ever hosts one full-width
   * pane at a time.
   */
  insightsOpen: boolean;
  /**
   * Whether the full-width Workflows gallery is the active center surface (App
   * swaps it in over the home surface — fourth sibling alongside
   * `humanReviewOpen` / `backlogOpen` / `insightsOpen`). Mutually exclusive with
   * all three: opening it closes the others, and any other overlay/nav clears it,
   * so the center only ever hosts one full-width pane at a time.
   */
  workflowsOpen: boolean;
  /**
   * The experiment whose pairwise comparison is the active center surface (A/B
   * testing slice C), or null when none is open. App.tsx renders
   * ExperimentComparisonView for this id with PRIORITY BEFORE `insightsOpen` (and
   * every other overlay), so a "View comparison" CTA always wins over whatever
   * else is showing. Mutually exclusive with all sibling overlays, mirroring
   * `workflowsOpen`'s conventions exactly: opening it closes the others, and
   * every nav action / sibling-open action below clears it in turn.
   */
  experimentComparisonId: string | null;
  /**
   * Whether the full-width Verify-Queue pane is the active center surface (App
   * swaps it in over the home surface — sibling alongside
   * `humanReviewOpen` / `backlogOpen` / `insightsOpen` / `workflowsOpen`).
   * Mutually exclusive with all the others: opening it closes them, and any
   * other overlay/nav clears it, so the center only ever hosts one full-width
   * pane at a time.
   */
  verifyQueueOpen: boolean;
  /**
   * Whether the full-width System pane (live process & worktree monitor) is the
   * active center surface (App swaps it in over the home surface — sibling
   * alongside `verifyQueueOpen`). Mutually exclusive with all the others:
   * opening it closes them, and any other overlay/nav clears it, so the center
   * only ever hosts one full-width pane at a time.
   */
  systemOpen: boolean;
  /**
   * Whether the full-width Project Overview page is the active center surface
   * (App swaps it in over the home surface — sibling alongside
   * `humanReviewOpen` / `backlogOpen` / `insightsOpen` / `workflowsOpen` /
   * `experimentComparisonId` / `verifyQueueOpen`). Set by `navigateToProject`
   * (clicking a project row in the sidebar opens the overview, not just
   * highlights the row). Mutually exclusive with all the others: opening it
   * closes them, and any other overlay/nav clears it, so the center only ever
   * hosts one full-width pane at a time.
   */
  projectOverviewOpen: boolean;
  /**
   * Whether the full-width Agents & Environments pane is the active center
   * surface. Mutually exclusive with every other overlay flag, exactly like
   * `systemOpen`.
   */
  agentsEnvOpen: boolean;
  /** Which sub-tab the pane shows. Persisted (localStorage 'cyboflow.agentsEnv.tab'); defaults 'agents'. */
  agentsEnvTab: AgentsEnvTab;
  /** Deep link: the thread the Agents tab shows, or null for the card list. A home thread's id is its agent's id, so
   *  an agent id selects that agent's home thread. Meaningful only while agentsEnvOpen; NOT persisted (so there is
   *  no localStorage key to migrate when it changed from an agent id to a thread id). */
  agentsEnvThreadId: string | null;
  /** Whether the Settings dialog is open (a modal, not a center surface). */
  settingsOpen: boolean;
  /** Tab the Settings dialog opens on. */
  settingsTab: SettingsTab;

  // Actions
  goHome: () => void;
  goToWizard: (opts?: WizardOpts) => void;
  goToSession: () => void;
  setActiveView: (view: 'sessions' | 'project') => void;
  setActiveProjectId: (projectId: number | null) => void;
  navigateToProject: (projectId: number) => void;
  navigateToSessions: () => void;
  openHumanReview: () => void;
  closeHumanReview: () => void;
  toggleHumanReview: () => void;
  openBacklog: () => void;
  closeBacklog: () => void;
  toggleBacklog: () => void;
  openInsights: () => void;
  closeInsights: () => void;
  toggleInsights: () => void;
  openWorkflows: () => void;
  closeWorkflows: () => void;
  toggleWorkflows: () => void;
  /** Open the comparison overlay for `experimentId`, closing every sibling overlay. */
  openExperimentComparison: (experimentId: string) => void;
  closeExperimentComparison: () => void;
  openVerifyQueue: () => void;
  closeVerifyQueue: () => void;
  toggleVerifyQueue: () => void;
  openSystem: () => void;
  closeSystem: () => void;
  toggleSystem: () => void;
  openProjectOverview: () => void;
  closeProjectOverview: () => void;
  toggleProjectOverview: () => void;
  /** Open the pane (forces view 'home', clears every sibling flag). `tab` defaults to the current
   *  agentsEnvTab; a non-undefined `threadId` or `agentId` (the agent's home thread, the same id) forces tab
   *  'agents'. agentsEnvThreadId := opts.threadId ?? opts.agentId ?? null. */
  openAgentsEnv: (opts?: { tab?: AgentsEnvTab; threadId?: string | null; agentId?: string | null }) => void;
  /** agentsEnvOpen := false, agentsEnvThreadId := null. Siblings untouched (mirrors closeSystem). */
  closeAgentsEnv: () => void;
  /** Nav-item toggle: closed opens the card list on the remembered tab; open closes. */
  toggleAgentsEnv: () => void;
  /** Switch sub-tab; persists; clears agentsEnvThreadId when switching to 'environments'. Does not open the pane. */
  setAgentsEnvTab: (tab: AgentsEnvTab) => void;
  /** Select (or with null, deselect) the thread that shows. Does not open the pane. */
  selectPersistentThread: (threadId: string | null) => void;
  /** Thin alias of selectPersistentThread: an agent's id names its home thread. Does not open the pane. */
  selectPersistentAgent: (agentId: string | null) => void;
  /**
   * Open the Settings dialog on a given tab. Deliberately NOT part of the
   * mutually-exclusive center-surface group above — Settings is a MODAL that
   * floats over whatever is beneath, so opening it neither closes a pane nor is
   * closed by a nav action. Lives here (rather than in Sidebar-local state, its
   * only renderer) so any surface can offer a "fix this in Settings" affordance —
   * e.g. the chat's provider-disabled failure row, several components deep.
   */
  openSettings: (tab?: SettingsTab) => void;
  closeSettings: () => void;
}

export type AgentsEnvTab = 'agents' | 'environments';

const AGENTS_ENV_TAB_KEY = 'cyboflow.agentsEnv.tab';
function readAgentsEnvTab(): AgentsEnvTab {
  try {
    if (typeof localStorage === 'undefined') return 'agents';
    return localStorage.getItem(AGENTS_ENV_TAB_KEY) === 'environments' ? 'environments' : 'agents';
  } catch {
    return 'agents';
  }
}
function writeAgentsEnvTab(tab: AgentsEnvTab): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(AGENTS_ENV_TAB_KEY, tab);
  } catch {
    /* ignore: the tab is a convenience */
  }
}

export const useNavigationStore = create<NavigationState>((set) => ({
  view: 'home',
  wizardOpts: null,
  activeView: 'sessions',
  activeProjectId: null,
  humanReviewOpen: false,
  backlogOpen: false,
  insightsOpen: false,
  workflowsOpen: false,
  experimentComparisonId: null,
  verifyQueueOpen: false,
  systemOpen: false,
  projectOverviewOpen: false,
  agentsEnvOpen: false,
  agentsEnvTab: readAgentsEnvTab(),
  agentsEnvThreadId: null,
  settingsOpen: false,
  settingsTab: 'general',

  // Center-surface state machine. goHome returns to the rail-overlay surface
  // (clearing any wizard opts + every overlay); goToWizard swaps in the
  // new-flow launcher; goToSession is called by the run/session OPEN handlers.
  // Each transition also clears `insightsOpen` / `workflowsOpen` /
  // `experimentComparisonId` / `verifyQueueOpen` so navigating away always tears
  // those panes down (mirrors the human-review / backlog clears).
  goHome: () => set({ view: 'home', wizardOpts: null, humanReviewOpen: false, backlogOpen: false, insightsOpen: false, workflowsOpen: false, experimentComparisonId: null, verifyQueueOpen: false, systemOpen: false, projectOverviewOpen: false, agentsEnvOpen: false }),
  goToWizard: (opts) => set({ view: 'wizard', wizardOpts: opts ?? {}, humanReviewOpen: false, backlogOpen: false, insightsOpen: false, workflowsOpen: false, experimentComparisonId: null, verifyQueueOpen: false, systemOpen: false, projectOverviewOpen: false, agentsEnvOpen: false }),
  goToSession: () => set({ view: 'session', humanReviewOpen: false, backlogOpen: false, insightsOpen: false, workflowsOpen: false, experimentComparisonId: null, verifyQueueOpen: false, systemOpen: false, projectOverviewOpen: false, agentsEnvOpen: false }),

  setActiveView: (view) => set({ activeView: view }),

  setActiveProjectId: (projectId) => set({ activeProjectId: projectId }),

  // Navigating to a project dismisses the full-width center panes (task backlog
  // / human review) — any rail nav away from the task view must clear it, and
  // centralizing here means individual rail handlers can't forget one pane.
  // Navigating to a project also opens the Project Overview page (the center
  // surface for that project) — clicking a project row in the sidebar is now
  // how you get there, not just a highlight.
  navigateToProject: (projectId) => set({
    view: 'home',
    activeView: 'project',
    activeProjectId: projectId,
    humanReviewOpen: false,
    backlogOpen: false,
    insightsOpen: false,
    workflowsOpen: false,
    experimentComparisonId: null,
    verifyQueueOpen: false,
    systemOpen: false,
    projectOverviewOpen: true,
    agentsEnvOpen: false
  }),

  // Navigating to sessions likewise dismisses all full-width center panes.
  navigateToSessions: () => set({
    view: 'home',
    activeView: 'sessions',
    activeProjectId: null,
    humanReviewOpen: false,
    backlogOpen: false,
    insightsOpen: false,
    workflowsOpen: false,
    experimentComparisonId: null,
    verifyQueueOpen: false,
    systemOpen: false,
    projectOverviewOpen: false, agentsEnvOpen: false
  }),

  // Opening human review closes the backlog, insights, workflows, the experiment
  // comparison, AND the verify queue (the center hosts one full-width pane at a
  // time) and forces the home view — the overlays only ever render over the home
  // surface. Closing/toggling leave the sibling flags untouched (toggle still
  // clears them on the open transition).
  openHumanReview: () => set({ view: 'home', humanReviewOpen: true, backlogOpen: false, insightsOpen: false, workflowsOpen: false, experimentComparisonId: null, verifyQueueOpen: false, systemOpen: false, projectOverviewOpen: false, agentsEnvOpen: false }),
  closeHumanReview: () => set({ humanReviewOpen: false }),
  toggleHumanReview: () => set((s) => {
    if (!s.humanReviewOpen) fireViewOpened('human_review');
    return { view: 'home', humanReviewOpen: !s.humanReviewOpen, backlogOpen: false, insightsOpen: false, workflowsOpen: false, experimentComparisonId: null, verifyQueueOpen: false, systemOpen: false, projectOverviewOpen: false, agentsEnvOpen: false };
  }),

  // Symmetric with the human-review actions — opening/toggling the backlog
  // closes the other overlays and forces home so the center never tries
  // to render two panes.
  openBacklog: () => set({ view: 'home', backlogOpen: true, humanReviewOpen: false, insightsOpen: false, workflowsOpen: false, experimentComparisonId: null, verifyQueueOpen: false, systemOpen: false, projectOverviewOpen: false, agentsEnvOpen: false }),
  closeBacklog: () => set({ backlogOpen: false }),
  toggleBacklog: () => set((s) => {
    if (!s.backlogOpen) fireViewOpened('backlog');
    return { view: 'home', backlogOpen: !s.backlogOpen, humanReviewOpen: false, insightsOpen: false, workflowsOpen: false, experimentComparisonId: null, verifyQueueOpen: false, systemOpen: false, projectOverviewOpen: false, agentsEnvOpen: false };
  }),

  // Third sibling — opening/toggling insights closes the other overlays and
  // forces home, so the mutual-exclusion invariant holds in every direction.
  openInsights: () => set({ view: 'home', insightsOpen: true, humanReviewOpen: false, backlogOpen: false, workflowsOpen: false, experimentComparisonId: null, verifyQueueOpen: false, systemOpen: false, projectOverviewOpen: false, agentsEnvOpen: false }),
  closeInsights: () => set({ insightsOpen: false }),
  toggleInsights: () => set((s) => {
    if (!s.insightsOpen) fireViewOpened('insights');
    return { view: 'home', insightsOpen: !s.insightsOpen, humanReviewOpen: false, backlogOpen: false, workflowsOpen: false, experimentComparisonId: null, verifyQueueOpen: false, systemOpen: false, projectOverviewOpen: false, agentsEnvOpen: false };
  }),

  // Fourth sibling — opening/toggling the Workflows gallery closes the other
  // overlays + the experiment comparison + verify queue and forces home,
  // mirroring the insights actions exactly.
  openWorkflows: () => set({ view: 'home', workflowsOpen: true, humanReviewOpen: false, backlogOpen: false, insightsOpen: false, experimentComparisonId: null, verifyQueueOpen: false, systemOpen: false, projectOverviewOpen: false, agentsEnvOpen: false }),
  closeWorkflows: () => set({ workflowsOpen: false }),
  toggleWorkflows: () => set((s) => {
    if (!s.workflowsOpen) fireViewOpened('workflows');
    return { view: 'home', workflowsOpen: !s.workflowsOpen, humanReviewOpen: false, backlogOpen: false, insightsOpen: false, experimentComparisonId: null, verifyQueueOpen: false, systemOpen: false, projectOverviewOpen: false, agentsEnvOpen: false };
  }),

  // Fifth sibling — opening/toggling the Verify Queue closes the other overlays
  // + the experiment comparison and forces home, mirroring the workflows actions exactly.
  openVerifyQueue: () => set({ view: 'home', verifyQueueOpen: true, humanReviewOpen: false, backlogOpen: false, insightsOpen: false, workflowsOpen: false, experimentComparisonId: null, systemOpen: false, projectOverviewOpen: false, agentsEnvOpen: false }),
  closeVerifyQueue: () => set({ verifyQueueOpen: false }),
  toggleVerifyQueue: () => set((s) => {
    if (!s.verifyQueueOpen) fireViewOpened('verify_queue');
    return { view: 'home', verifyQueueOpen: !s.verifyQueueOpen, humanReviewOpen: false, backlogOpen: false, insightsOpen: false, workflowsOpen: false, experimentComparisonId: null, systemOpen: false, projectOverviewOpen: false, agentsEnvOpen: false };
  }),

  // Eighth sibling — opening/toggling the System view closes the other overlays
  // + the experiment comparison and forces home, mirroring the verify-queue
  // actions exactly. No fireViewOpened call: the shared telemetry union
  // (shared/types/telemetry.ts) carries no 'system' arm.
  openSystem: () => set({ view: 'home', systemOpen: true, humanReviewOpen: false, backlogOpen: false, insightsOpen: false, workflowsOpen: false, experimentComparisonId: null, verifyQueueOpen: false, projectOverviewOpen: false, agentsEnvOpen: false }),
  closeSystem: () => set({ systemOpen: false }),
  toggleSystem: () => set((s) => ({ view: 'home', systemOpen: !s.systemOpen, humanReviewOpen: false, backlogOpen: false, insightsOpen: false, workflowsOpen: false, experimentComparisonId: null, verifyQueueOpen: false, projectOverviewOpen: false, agentsEnvOpen: false })),

  // Seventh sibling — opening/toggling the Project Overview page closes the
  // other overlays + the experiment comparison and forces home, mirroring the
  // verify-queue actions exactly. Also reachable via navigateToProject, which
  // sets it directly alongside activeProjectId. No fireViewOpened call here —
  // the shared telemetry union (shared/types/telemetry.ts) doesn't carry a
  // 'project_overview' arm.
  openProjectOverview: () => set({ view: 'home', projectOverviewOpen: true, humanReviewOpen: false, backlogOpen: false, insightsOpen: false, workflowsOpen: false, experimentComparisonId: null, verifyQueueOpen: false, systemOpen: false, agentsEnvOpen: false }),
  closeProjectOverview: () => set({ projectOverviewOpen: false }),
  toggleProjectOverview: () => set((s) => ({ view: 'home', projectOverviewOpen: !s.projectOverviewOpen, humanReviewOpen: false, backlogOpen: false, insightsOpen: false, workflowsOpen: false, experimentComparisonId: null, verifyQueueOpen: false, systemOpen: false, agentsEnvOpen: false })),

  // Agents & Environments — a peer of System in the center-surface group. No
  // fireViewOpened call: the shared telemetry union carries no arm for it.
  openAgentsEnv: (opts) => set((s) => {
    const threadId = opts?.threadId ?? opts?.agentId ?? null;
    const tab: AgentsEnvTab = threadId !== null ? 'agents' : (opts?.tab ?? s.agentsEnvTab);
    writeAgentsEnvTab(tab);
    return {
      view: 'home', agentsEnvOpen: true, agentsEnvTab: tab, agentsEnvThreadId: threadId,
      humanReviewOpen: false, backlogOpen: false, insightsOpen: false, workflowsOpen: false,
      experimentComparisonId: null, verifyQueueOpen: false, systemOpen: false, projectOverviewOpen: false,
    };
  }),
  closeAgentsEnv: () => set({ agentsEnvOpen: false, agentsEnvThreadId: null }),
  toggleAgentsEnv: () => {
    if (useNavigationStore.getState().agentsEnvOpen) useNavigationStore.getState().closeAgentsEnv();
    else useNavigationStore.getState().openAgentsEnv();
  },
  setAgentsEnvTab: (tab) => {
    writeAgentsEnvTab(tab);
    set((s) => ({ agentsEnvTab: tab, agentsEnvThreadId: tab === 'environments' ? null : s.agentsEnvThreadId }));
  },
  selectPersistentThread: (threadId) => set({ agentsEnvThreadId: threadId }),
  // A home thread's id is its agent's id, so an agent id selects its home thread.
  selectPersistentAgent: (agentId) => set({ agentsEnvThreadId: agentId }),

  // Settings modal. Independent of the center-surface group: no nav action
  // clears it and it clears nothing, so it can be opened from anywhere (the
  // chat's provider-disabled row, the rail button) and layer over the surface
  // the user was already on.
  openSettings: (tab = 'general') => set({ settingsOpen: true, settingsTab: tab }),
  closeSettings: () => set({ settingsOpen: false }),

  // Sixth sibling (A/B testing slice C) — opening the experiment comparison
  // closes all the other overlays and forces home, mirroring the workflows
  // actions exactly. No toggle: the comparison is always opened with a specific
  // experimentId (from a run banner / dashboard row / review-queue card), never
  // from a rail affordance that would need a bare toggle.
  openExperimentComparison: (experimentId) => set({
    view: 'home',
    experimentComparisonId: experimentId,
    humanReviewOpen: false,
    backlogOpen: false,
    insightsOpen: false,
    workflowsOpen: false,
    verifyQueueOpen: false,
    systemOpen: false,
    projectOverviewOpen: false, agentsEnvOpen: false,
  }),
  closeExperimentComparison: () => set({ experimentComparisonId: null }),
}));