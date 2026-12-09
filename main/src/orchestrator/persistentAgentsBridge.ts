/**
 * Persistent agents (Agents & Environments) — the orchestrator-side seam between the tRPC router and the
 * PersistentAgentsService that lives under main/src/services/persistentAgents/.
 *
 * Same shape as trackerSyncBridge.ts: a facade interface the service satisfies structurally, a module-level
 * injectable singleton set once at boot (persistentAgentsComposition), and a module-level EventEmitter the
 * store emits on after commit and the router subscriptions listen on. Living HERE (not in the router, not in
 * the service) keeps the router free of services/* imports (standalone-typecheck invariant) and avoids a
 * circular import between the service and the subscription.
 *
 * Imports only node:events and shared/types/*.
 */
import { EventEmitter } from 'node:events';
import type {
  ActivityView, AddCredentialInput, AgentThreadAddMemberInput, AgentThreadContinueOutcome, AgentThreadCreateInput,
  AgentThreadDeleteOutcome, AgentThreadMoveInput, AgentThreadRemoveMemberInput, AgentThreadSummaryView,
  AgentThreadUpdateInput, AgentThreadsHistoryView, AgentThreadsStatusView, AgentView, ConnectInput, DeleteLedgerState,
  SetHistoryInput,
  ConnectResultData, ConnectorView, ControlVerb, CredentialReference, CredentialView, GetThreadInput, MarkReadInput,
  PairingPayload, PersistentAgentsChangedEvent, PersistentAgentsStatus, PersistentAgentThreadEvent,
  RenameAgentInput, RenameAgentOutcome, RotateCredentialInput, SendInput, SwitchConnectionInput, ThreadLoadOlderResult, ThreadPage, UsageView, VerifyView,
} from '../../../shared/types/persistentAgents';

export interface DisconnectOutcome {
  connectionId: string;
  remoteRevoke: 'done' | 'pending';
  offerForgetCredentialId: string | null;
}
export type ForgetCredentialOutcome = { forgotten: true } | { forgotten: false; referencedBy: CredentialReference[] };

/** Implemented by PersistentAgentsService. Methods THROW named errors; the router converts them. */
export interface PersistentAgentsFacade {
  status(): PersistentAgentsStatus;
  listConnectors(): ConnectorView[];
  /** Non-archived unless includeArchived; ordered by COALESCE(lastMessageAt, createdAt) DESC. */
  listAgents(input: { includeArchived: boolean }): AgentView[];
  /** The threads the rail shows (the signed-in account's, and local ones not stamped yet), newest first. */
  listThreads(): AgentThreadSummaryView[];
  /** The account-wide state of agent threads on this machine. */
  threadsStatus(): AgentThreadsStatusView;
  /** A thread page (threadId; agentId = that agent's home thread). Reading a thread marks it opened here. */
  getThread(input: GetThreadInput): ThreadPage;
  /** The next older page from cyboflow cloud. */
  loadOlder(input: { threadId: string }): Promise<ThreadLoadOlderResult>;
  /** The thread is on screen (open: true) or left it. */
  noteThreadOpen(input: { threadId: string; open: boolean }): void;
  /** A pending post in the thread (threadId; agentId = that agent's home thread). */
  send(input: SendInput): Promise<{ messageId: string }>;
  /** Resend a post that failed or whose outcome is unknown. */
  resendPost(input: { messageId: string }): Promise<void>;
  /** Dismiss a thread deleted everywhere that still shows for its unsent posts or pre-cut-over rows (local only). */
  dismissDeletedThread(input: { threadId: string }): Promise<void>;
  /** Create a thread on cyboflow cloud (idempotent on its client-minted id). */
  createThread(input: AgentThreadCreateInput): Promise<{ threadId: string }>;
  /** Rename, archive or restore, or set the turn limit of a thread. */
  updateThread(input: AgentThreadUpdateInput): Promise<void>;
  /** "Delete thread everywhere", or "Clear" for an agent's home thread (recorded in the delete ledger). */
  deleteThread(input: { threadId: string }): Promise<AgentThreadDeleteOutcome>;
  /** Add a member to a group thread (the membership disclosure acknowledged). */
  addThreadMember(input: AgentThreadAddMemberInput): Promise<void>;
  /** Remove a member from a group thread. */
  removeThreadMember(input: AgentThreadRemoveMemberInput): Promise<void>;
  /** Continue a paused thread; a thread shown neither paused nor holding anything is left alone. */
  continueThread(input: { threadId: string }): Promise<AgentThreadContinueOutcome>;
  /** "Move to thread…": an agent's message in its home thread into a group thread it is a member of. */
  moveToThread(input: AgentThreadMoveInput): Promise<{ threadId: string; recordId: string | null }>;
  /** The account's history option as this machine holds it (never throws a network error). */
  historyState(): AgentThreadsHistoryView;
  /** Read the account state from cyboflow cloud now (works without the entitlement). */
  refreshHistoryState(): Promise<AgentThreadsHistoryView>;
  /** Switch the history option (on needs the disclosure acknowledged; off always works). */
  setHistoryEnabled(input: SetHistoryInput): Promise<AgentThreadsHistoryView>;
  /** "Delete history in my account" (recorded in the delete ledger). */
  deleteHistory(): Promise<{ opId: string; state: DeleteLedgerState }>;
  connect(input: ConnectInput): Promise<ConnectResultData>;
  verify(input: { connectionId: string }): Promise<VerifyView>;
  switchConnection(input: SwitchConnectionInput): Promise<ConnectResultData>;
  cancelSwitch(input: { agentId: string }): Promise<void>;
  disconnect(input: { agentId: string }): Promise<DisconnectOutcome>;
  archiveAgent(input: { agentId: string }): Promise<void>;
  /**
   * Rename an agent (its name and/or handle; "Rename to use" sends the handle alone): an agent in the account
   * directory is renamed there first, then on this computer; one only on this computer, here alone.
   */
  renameAgent(input: RenameAgentInput): Promise<RenameAgentOutcome>;
  control(input: { agentId: string; verb: ControlVerb }): Promise<void>;
  markRead(input: MarkReadInput): Promise<{ unread: number }>;
  listCredentials(): CredentialView[];
  addCredential(input: AddCredentialInput): Promise<CredentialView>;
  rotateCredential(input: RotateCredentialInput): Promise<CredentialView>;
  forgetCredential(input: { id: string; detach: boolean }): Promise<ForgetCredentialOutcome>;
  getActivity(input: { agentId: string; scope?: string; limit: number }): ActivityView[];
  getUsage(input: { agentId: string }): UsageView;
  repairPairing(input: { connectionId: string }): Promise<PairingPayload>;
  /** In-memory, token/brief always null; null when expired or unknown. */
  getPairing(input: { connectionId: string }): PairingPayload | null;
}

// ---------------------------------------------------------------------------
// Module-level injectable singleton (set once at boot via setPersistentAgentsFacade)
// ---------------------------------------------------------------------------

/** A persistent-agents procedure ran before the composition injected the live service. */
export class PersistentAgentsNotInitializedError extends Error {
  constructor() {
    super('Persistent agents are not initialized');
    this.name = 'PersistentAgentsNotInitializedError';
  }
}

let facade: PersistentAgentsFacade | null = null;

/** Inject the live service (composition root). Calling again replaces it; tests reset per case. */
export function setPersistentAgentsFacade(next: PersistentAgentsFacade): void {
  facade = next;
}

/** @throws {PersistentAgentsNotInitializedError} when boot has not injected one yet. */
export function getPersistentAgentsFacade(): PersistentAgentsFacade {
  if (facade === null) throw new PersistentAgentsNotInitializedError();
  return facade;
}

/** The wired facade, or null (the router answers "off" for an unset facade). */
export function peekPersistentAgentsFacade(): PersistentAgentsFacade | null {
  return facade;
}

/** Test-only: clear the wired facade so a case starts from the unset state. */
export function _resetPersistentAgentsFacadeForTesting(): void {
  facade = null;
}

// ---------------------------------------------------------------------------
// Change broadcast — the store emits after commit; router subscriptions listen.
// Payloads are NOTIFICATIONS: the renderer re-queries rather than patching from an event.
// ---------------------------------------------------------------------------

export const persistentAgentEvents = new EventEmitter();
persistentAgentEvents.setMaxListeners(50);

export const PERSISTENT_AGENTS_CHANNEL = 'persistent-agents';

/**
 * The channel of one thread's events, keyed by the id events carry as agentId: a home thread's agent (= the
 * thread id), else the thread id. So subscribing with a thread id receives that thread's events either way.
 */
export function persistentAgentThreadChannel(agentOrThreadId: string): string {
  return `persistent-agent-thread-${agentOrThreadId}`;
}

export function emitPersistentAgentsChanged(ev: PersistentAgentsChangedEvent): void {
  persistentAgentEvents.emit(PERSISTENT_AGENTS_CHANNEL, ev);
}

export function emitPersistentAgentThreadEvent(ev: PersistentAgentThreadEvent): void {
  persistentAgentEvents.emit(persistentAgentThreadChannel(ev.agentId), ev);
}
