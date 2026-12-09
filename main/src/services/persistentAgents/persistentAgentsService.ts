/**
 * PersistentAgentsService — implements the PersistentAgentsFacade the tRPC router calls. Thin: status,
 * guards, input checks and delegation to the store, the connection service, the credential service and the
 * agent-thread workers.
 *
 * Messages live in threads: an agent's messages are its home thread (thread id = agent id). A send is
 * a pending post in that thread, sent by the post outbox under the account the agent belongs to; a thread read
 * is this machine's copy of the thread (pre-cut-over rows, sequenced records, pending posts, in the order the
 * store decides). Reading a thread marks it opened here, so its records are synced from then on.
 *
 * An agent the account directory knows runs its connection lifecycle through the directory (AgentLifecycle):
 * disconnect, repair and the verification probe; its replace is driven by the feed once the new connection is
 * verified. Other agents keep the local lifecycle (ConnectionService).
 *
 * Reads always answer (data is kept while the feature is off); every mutation refuses with
 * PersistentAgentsDisabledError unless status().running. Without the thread workers (a release build, no cloud
 * account handle) reads answer from the local copy and posts wait.
 */
import type { LoggerLike } from '../../orchestrator/types';
import type {
  DisconnectOutcome,
  ForgetCredentialOutcome,
  PersistentAgentsFacade,
} from '../../orchestrator/persistentAgentsBridge';
import type { PersistentAgentStore } from '../../orchestrator/persistentAgents/persistentAgentStore';
import { checkAgentRename, isValidLink } from '../../orchestrator/persistentAgents/persistentAgentStore';
import {
  isDirectoryAgent, parseSystemView, toConnectionHandle, type AgentRow, type DeleteLedgerRow, type ThreadsIdentity,
} from '../../orchestrator/persistentAgents/rows';
import {
  DISABLED_AVAILABILITY,
  digestRecordIds,
  buildActivityView,
  buildAgentView,
  buildThreadMessageViewFromRecord,
  buildThreadSummaryView,
  buildUsageView,
  sortAgentViews,
  type ConnectorLookup,
} from '../../orchestrator/persistentAgents/views';
import {
  THREAD_LINKS_MAX,
  THREAD_MESSAGE_MAX_BYTES,
  threadMessageBytes,
  type ThreadPosition,
} from '../../../../shared/types/relayProtocol';
import {
  THREAD_BAND_LEGACY,
  THREAD_BAND_PENDING,
  THREAD_BAND_SEQUENCED,
  isConnectorCallable,
  type ActivityView,
  type AddCredentialInput,
  type AgentThreadAddMemberInput,
  type AgentThreadContinueOutcome,
  type AgentThreadCreateInput,
  type AgentThreadMoveInput,
  type AgentThreadRemoveMemberInput,
  type AgentThreadDeleteOutcome,
  type AgentThreadStatus,
  type AgentThreadUpdateInput,
  type AgentThreadsHistoryView,
  type DeleteLedgerState,
  type SetHistoryInput,
  type AgentThreadSummaryView,
  type AgentThreadsStatusView,
  type AgentView,
  type ConnectInput,
  type ConnectResultData,
  type ConnectorView,
  type ControlVerb,
  type CredentialView,
  type GetThreadInput,
  type RenameAgentInput,
  type RenameAgentOutcome,
  type MarkReadInput,
  type PairingPayload,
  type PersistentAgentsStatus,
  type RotateCredentialInput,
  type SendInput,
  type SwitchConnectionInput,
  type ThreadLoadOlderResult,
  type ThreadPage,
  type ThreadRef,
  type UsageView,
  type VerifyView,
} from '../../../../shared/types/persistentAgents';
import type { ConnectionService } from './connectionService';
import type { ConnectorRegistry } from './connectorRegistry';
import { ConnectorError } from './connectorErrors';
import type { CredentialService } from './credentialService';
import {
  AgentNotFoundError,
  AgentNotSendableError,
  ConnectionNotFoundError,
  InvalidAgentInputError,
  PairingNotSupportedError,
  PersistentAgentsDisabledError,
} from './errors';
import type { ThreadsTransport } from './threadsContract';
import type { AgentLifecycle } from './threads/agentLifecycle';
import type { DirectorySync } from './threads/directorySync';
import type { HistoryPager } from './threads/historyPager';
import type { PostOutbox } from './threads/postOutbox';
import type { ThreadFeed } from './threads/threadFeed';
import type { ThreadManagement } from './threads/threadManagement';
import { UNKNOWN_HISTORY_VIEW, type HistorySettings } from './threads/historySettings';
import { THREADS_ACTION_COPY } from './threads/threadsErrors';
import { errorName, pinnedTo, storeIdentity } from './threads/threadsWork';

/** The agent-thread workers the service hands work to (absent without a thread transport). */
export interface PersistentAgentsThreadsDeps {
  transport: ThreadsTransport;
  feed: Pick<ThreadFeed, 'kick' | 'noteActivity' | 'noteThreadOpen' | 'noteThreadClosed'>;
  outbox: Pick<PostOutbox, 'kick' | 'resend'>;
  pager: Pick<HistoryPager, 'view' | 'loadOlder'>;
  directory: Pick<DirectorySync, 'registerPending' | 'renameAgent'>;
  lifecycle: Pick<AgentLifecycle, 'disconnect' | 'repair' | 'probe'>;
  management: Pick<ThreadManagement, 'create' | 'update' | 'remove' | 'addMember' | 'removeMember' | 'continueRound' | 'moveToThread'>;
  history: Pick<HistorySettings, 'view' | 'refresh' | 'setEnabled' | 'deleteHistory'>;
}

export interface PersistentAgentsServiceDeps {
  store: PersistentAgentStore;
  registry: ConnectorRegistry;
  connections: ConnectionService;
  credentials: CredentialService;
  /** The thread workers; null without a thread transport (release build, no cloud account handle). */
  threads: PersistentAgentsThreadsDeps | null;
  /** ConfigManager.isAgentsAvailable() (= dev build). */
  isAvailable: () => boolean;
  /** Raw config.agents?.enabled === true. */
  isConfigEnabled: () => boolean;
  /** ConfigManager.isAgentsEnabled(). */
  isEnabled: () => boolean;
  isKilled: () => boolean;
  isBridgeKilled: () => boolean;
  /** isThreadsKilled() (CYBOFLOW_DISABLE_AGENT_THREADS), read on every status() call. */
  isThreadsKilled: () => boolean;
  now: () => Date;
  logger: LoggerLike;
}

const ORDER_KEY_RE = /^[0-2]:\d{16}:\d{16}(?::\d{16})?$/;

export class PersistentAgentsService implements PersistentAgentsFacade {
  constructor(private readonly deps: PersistentAgentsServiceDeps) {}

  status(): PersistentAgentsStatus {
    const enabled = this.deps.isEnabled();
    const killed = this.deps.isKilled();
    return {
      devBuild: this.deps.isAvailable(),
      configEnabled: this.deps.isConfigEnabled(),
      enabled,
      killed,
      running: enabled && !killed,
      bridgeDisabled: this.deps.isBridgeKilled(),
      threadsDisabled: this.deps.isThreadsKilled(),
    };
  }

  private guard(): void {
    if (!this.status().running) throw new PersistentAgentsDisabledError();
  }

  private readonly lookup: ConnectorLookup = (connectorId) => {
    if (!this.deps.registry.getDefinition(connectorId)) return undefined;
    try {
      return this.deps.registry.get(connectorId);
    } catch {
      return undefined;
    }
  };

  /** The signed-in account the thread transport would use now (null when signed out or without threads). */
  protected signedIn(): ThreadsIdentity | null {
    const id = this.deps.threads?.transport.identity() ?? null;
    return id === null ? null : storeIdentity(id);
  }

  /** The agent, when the account directory runs its connection lifecycle; else null. */
  private directoryAgent(agentId: string): AgentRow | null {
    const agent = this.deps.store.getAgentRow(agentId);
    return agent && this.deps.threads && isDirectoryAgent(agent) ? agent : null;
  }

  listConnectors(): ConnectorView[] {
    return this.deps.registry.list().map((definition) => {
      const c = this.lookup(definition.id);
      let availability = DISABLED_AVAILABILITY;
      if (c) {
        try {
          availability = c.availability();
        } catch {
          availability = DISABLED_AVAILABILITY;
        }
      }
      return { definition, availability };
    });
  }

  listAgents(input: { includeArchived: boolean }): AgentView[] {
    const data = this.deps.store.listAgentsWithConnections(input.includeArchived);
    const views = data.agents.map((agent) => buildAgentView({
      agent,
      connections: data.connections.get(agent.id) ?? { current: null, swap: null, retired: [], lastSwitchError: null },
      unreadCount: data.unread.get(agent.id) ?? 0,
      lastMessageAt: data.lastMessageAt.get(agent.id) ?? null,
      credentials: data.credentials,
    }, this.lookup));
    return sortAgentViews(views);
  }

  // -------------------------------------------------------------------------
  // Threads
  // -------------------------------------------------------------------------

  /** The thread an input names: threadId, else the agent's home thread (thread id = agent id). */
  private threadIdOf(input: ThreadRef): string {
    const id = input.threadId ?? input.agentId;
    if (id === undefined || id === '') throw new InvalidAgentInputError('Name a thread or an agent.');
    return id;
  }

  /** The thread's agent for a home thread; the thread itself otherwise. */
  private pageAgentId(threadId: string): string {
    return this.deps.store.getThreadRow(threadId)?.home_agent_id ?? threadId;
  }

  private requireThread(threadId: string): void {
    if (!this.deps.store.getThreadRow(threadId) && !this.deps.store.getAgentRow(threadId)) throw new AgentNotFoundError(threadId);
  }

  getThread(input: GetThreadInput): ThreadPage {
    const threadId = this.threadIdOf(input);
    this.requireThread(threadId);
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit)));
    return this.threadPage(threadId, this.pageAgentId(threadId), input.before ?? null, limit);
  }

  /**
   * The threads the rail shows, newest first: the signed-in account's, local ones not stamped yet, and another
   * account's, left in place with `otherAccount` set (paused and read-only; nothing is posted or synced for them).
   */
  listThreads(): AgentThreadSummaryView[] {
    const { store } = this.deps;
    const identity = this.signedIn();
    const rows = store.listVisibleThreadRows();
    const members = store.listThreadMemberRows(rows.map((r) => r.id));
    const agents = new Map<string, AgentRow>();
    // Members, and each home thread's own agent (its archived state archives the thread here).
    const agentIds = [...members.map((m) => m.agent_id), ...rows.map((r) => r.home_agent_id ?? r.id)];
    for (const id of agentIds) {
      if (!agents.has(id)) {
        const a = store.getAgentRow(id);
        if (a) agents.set(id, a);
      }
    }
    // The newest clear or delete issued here for each thread (the ledger lists oldest first).
    const latestDelete = new Map<string, DeleteLedgerRow>();
    if (identity !== null) {
      for (const d of store.listThreadDeleteLedgerRows(identity)) if (d.thread_id !== null) latestDelete.set(d.thread_id, d);
    }
    return rows.map((row) => {
      const view = buildThreadSummaryView(row, {
        members, agents, identity, earlierNotKept: this.deps.threads?.pager.view(row.id).earlierNotKept ?? false,
        latestDelete: latestDelete.get(row.id) ?? null,
      });
      // A home thread's unread includes its pre-cut-over rows (their unread stays on this machine).
      return view.kind === 'home' ? { ...view, unreadCount: store.homeThreadUnread(row.id) } : view;
    });
  }

  /** Whether a thread can be posted to and synced now (see AgentThreadStatus). */
  threadStatus(threadId: string): AgentThreadStatus {
    const threads = this.deps.threads;
    const identity = this.signedIn();
    if (!threads || identity === null) return 'not_signed_in';
    const thread = this.deps.store.getThreadRow(threadId);
    if (thread && thread.account_id !== null && (thread.account_id !== identity.accountId || thread.origin !== identity.origin)) {
      return 'other_account';
    }
    if (!this.status().running || this.deps.isThreadsKilled() || !isConnectorCallable(threads.transport.availability())) return 'paused';
    if (this.deps.store.getThreadsFeedState(identity)?.threads_enabled === 0) return 'paused';
    // The agent's connection has not moved onto agent threads yet: posts wait for the bind.
    if (this.deps.store.isHomeThreadHeldUntilBound(threadId)) return 'awaiting_cutover';
    return 'ready';
  }

  /** The account-wide state of agent threads on this machine. */
  threadsStatus(): AgentThreadsStatusView {
    const identity = this.signedIn();
    const account = identity === null ? null : { origin: identity.origin, accountId: identity.accountId };
    if (!this.status().running) return { state: 'off', account };
    if (this.deps.isThreadsKilled()) return { state: 'killed', account };
    const threads = this.deps.threads;
    if (!threads || identity === null) return { state: 'not_signed_in', account };
    if (!isConnectorCallable(threads.transport.availability())) return { state: 'paused', account };
    if (this.deps.store.getThreadsFeedState(identity)?.threads_enabled === 0) return { state: 'paused', account };
    return { state: 'ready', account };
  }

  /** The next older page of a thread from cyboflow cloud (the history pager). */
  async loadOlder(input: { threadId: string }): Promise<ThreadLoadOlderResult> {
    this.requireThread(input.threadId);
    const pager = this.deps.threads?.pager;
    if (!pager || !this.status().running) return { outcome: 'paused', added: 0, hasMore: false, earlierNotKept: false };
    const r = await pager.loadOlder(input.threadId);
    const view = pager.view(input.threadId);
    switch (r.outcome) {
      case 'loaded':
        return { outcome: 'loaded', added: r.added, hasMore: r.view.hasMore, earlierNotKept: r.view.earlierNotKept };
      case 'complete':
        return { outcome: 'complete', added: 0, hasMore: r.view.hasMore, earlierNotKept: r.view.earlierNotKept };
      case 'paused':
        return { outcome: 'paused', added: 0, hasMore: view.hasMore, earlierNotKept: view.earlierNotKept };
      case 'failed':
        return { outcome: 'failed', added: 0, hasMore: view.hasMore, earlierNotKept: view.earlierNotKept };
    }
  }

  /** The thread is on screen (open) or left the screen: it is synced here and the feed polls actively meanwhile. */
  noteThreadOpen(input: { threadId: string; open: boolean }): void {
    const feed = this.deps.threads?.feed;
    if (!feed || !this.status().running) return;
    if (input.open) void feed.noteThreadOpen(input.threadId);
    else feed.noteThreadClosed(input.threadId);
  }

  /** Resend a post that failed or whose outcome is unknown (same clientOpId, back at the bottom). */
  async resendPost(input: { messageId: string }): Promise<void> {
    this.guard();
    const outbox = this.deps.threads?.outbox;
    if (!outbox || this.signedIn() === null) throw new ConnectorError('paused', THREADS_ACTION_COPY.signedOut, { code: 'signed_out' });
    await outbox.resend(input.messageId);
  }

  /**
   * Dismiss a thread deleted everywhere that still shows here for what only this machine held (an unsent post with
   * its reason, pre-cut-over rows): those rows are removed and the thread leaves the list. Local only.
   */
  async dismissDeletedThread(input: { threadId: string }): Promise<void> {
    this.guard();
    if (!(await this.deps.store.dismissDeletedThread(input.threadId))) {
      throw new InvalidAgentInputError('Only a thread that was deleted can be dismissed.');
    }
  }

  /** The thread workers for a user action on cyboflow cloud, or the signed-out refusal. */
  private threadWorkers(): PersistentAgentsThreadsDeps {
    const threads = this.deps.threads;
    if (!threads || this.signedIn() === null) throw new ConnectorError('paused', THREADS_ACTION_COPY.signedOut, { code: 'signed_out' });
    return threads;
  }

  async createThread(input: AgentThreadCreateInput): Promise<{ threadId: string }> {
    this.guard();
    return this.threadWorkers().management.create(input);
  }

  async updateThread(input: AgentThreadUpdateInput): Promise<void> {
    this.guard();
    await this.threadWorkers().management.update(input);
  }

  async deleteThread(input: { threadId: string }): Promise<AgentThreadDeleteOutcome> {
    this.guard();
    const out = await this.threadWorkers().management.remove(input);
    return { opId: out.opId, action: out.kind === 'clear_thread' ? 'clear' : 'delete', state: out.state };
  }

  /** Add a member to a group thread (the membership disclosure acknowledged). */
  async addThreadMember(input: AgentThreadAddMemberInput): Promise<void> {
    this.guard();
    await this.threadWorkers().management.addMember(input);
  }

  /** Remove a member from a group thread. */
  async removeThreadMember(input: AgentThreadRemoveMemberInput): Promise<void> {
    this.guard();
    await this.threadWorkers().management.removeMember(input);
  }

  /** Continue a paused thread (the next round opens; what was held is released as a digest). */
  async continueThread(input: { threadId: string }): Promise<AgentThreadContinueOutcome> {
    this.guard();
    return this.threadWorkers().management.continueRound(input);
  }

  /** "Move to thread…": an agent's message in its home thread into a group thread it is a member of. */
  async moveToThread(input: AgentThreadMoveInput): Promise<{ threadId: string; recordId: string | null }> {
    this.guard();
    return this.threadWorkers().management.moveToThread(input);
  }

  historyState(): AgentThreadsHistoryView {
    const history = this.deps.threads?.history;
    return history ? history.view(this.signedIn()) : { ...UNKNOWN_HISTORY_VIEW };
  }

  async refreshHistoryState(): Promise<AgentThreadsHistoryView> {
    this.guard();
    return this.threadWorkers().history.refresh();
  }

  async setHistoryEnabled(input: SetHistoryInput): Promise<AgentThreadsHistoryView> {
    this.guard();
    return this.threadWorkers().history.setEnabled(input);
  }

  async deleteHistory(): Promise<{ opId: string; state: DeleteLedgerState }> {
    this.guard();
    return this.threadWorkers().history.deleteHistory();
  }

  /** One page of a thread as this machine holds it; reading a thread marks it opened here. */
  protected threadPage(threadId: string, agentId: string, before: string | null, limit: number): ThreadPage {
    const { store } = this.deps;
    const thread = store.getThreadRow(threadId);
    const empty: ThreadPage = { agentId, threadId, messages: [], hasMore: false, earlierNotKept: false, status: this.threadStatus(threadId) };
    if (!thread) return empty;
    let beforeKey: string | null = null;
    if (before !== null) {
      beforeKey = store.getThreadMessageOrderKey(before) ?? (ORDER_KEY_RE.test(before) ? before : null);
      if (beforeKey === null) return empty;
    }
    const history = this.deps.threads?.pager.view(threadId) ?? null;
    // While older records are still to be fetched, a page that starts in the records (or at the newest) stops before
    // the pre-cut-over rows: those records sort above every one of them, so paging into the rows first would step
    // over records not fetched yet. The empty page that follows is the renderer's cue to load the older records.
    // An order key starts with its band digit (threadOrderKey).
    const cursorBand = beforeKey === null ? THREAD_BAND_PENDING : Number(beforeKey.charAt(0));
    const minBand = history?.hasMore === true && cursorBand >= THREAD_BAND_SEQUENCED ? THREAD_BAND_SEQUENCED : THREAD_BAND_LEGACY;
    const page = store.getThreadMessagePage(threadId, beforeKey, limit, minBand);
    const recordIds = page.rows.map((r) => r.row.record_id).filter((id): id is string => id !== null);
    const deliveries = store.listThreadDeliveryRows(recordIds);
    const agents = new Map<string, AgentRow>();
    for (const r of page.rows) {
      const sender = r.row.sender_agent_id;
      if (sender !== null && !agents.has(sender)) {
        const row = store.getAgentRow(sender);
        if (row) agents.set(sender, row);
      }
    }
    // A digest links to the records it folds: the local ids of those this machine holds.
    const folded = page.rows.flatMap((r) => digestRecordIds(parseSystemView(r.row.system_json)));
    const messageIdsByRecordId = folded.length > 0 ? store.mapRecordIdsToMessageIds(folded) : new Map<string, string>();
    // An agent's message in its home thread can be moved to the group threads the agent is in.
    const identity = this.signedIn();
    const move = thread.is_home === 1 && thread.home_agent_id !== null && identity !== null
      ? { targetThreadIds: store.listMoveTargetThreadIds(identity, thread.home_agent_id), now: this.deps.now().toISOString() }
      : undefined;
    if (this.deps.threads && thread.opened_at === null && this.status().running) {
      void store.markThreadOpened(threadId).then((marked) => {
        if (marked) this.deps.threads?.feed.kick();
      }, (err: unknown) => {
        this.deps.logger.warn('[persistent-agents] could not mark a thread opened', { error: errorName(err) });
      });
    }
    return {
      agentId,
      threadId,
      messages: page.rows.map((o) => buildThreadMessageViewFromRecord(o.row, {
        deliveries, agents, orderKey: o.orderKey, messageIdsByRecordId, ...(move ? { move } : {}),
      })),
      hasMore: page.hasMore || (history?.hasMore ?? false),
      earlierNotKept: history?.earlierNotKept ?? false,
      status: this.threadStatus(threadId),
      gaps: (history?.ranges ?? [])
        .filter((r) => r.kind === 'gap')
        .map((r) => ({ fromSeq: r.fromSeq, toSeq: r.toSeq, reason: r.reason ?? 'expired' })),
    };
  }

  async send(input: SendInput): Promise<{ messageId: string }> {
    this.guard();
    const threadId = this.threadIdOf(input);
    const thread = this.deps.store.getThreadRow(threadId);
    const homeAgentId = thread ? thread.home_agent_id : threadId;
    const agent = homeAgentId !== null ? this.deps.store.getAgentRow(homeAgentId) : null;
    if (!thread && !agent) throw new AgentNotFoundError(threadId);
    if (agent) {
      // A home thread: its agent must be able to receive.
      if (agent.archived_at !== null) throw new AgentNotSendableError('archived');
      const current = this.deps.store.getCurrentConnection(agent.id);
      if (!current) throw new AgentNotSendableError('no_connection');
      if (current.state === 'revoked') throw new AgentNotSendableError('revoked');
    }
    const mentions = [...new Set(input.mentions ?? [])];
    // A message addresses members of its thread by agent id (none = everyone); cyboflow cloud checks it again.
    const members = new Set(this.deps.store.listThreadMemberRows([threadId]).map((m) => m.agent_id));
    if (agent) members.add(agent.id);
    if (!mentions.every((m) => members.has(m))) {
      throw new InvalidAgentInputError('Mention only agents in this thread.', { field: 'text' });
    }
    return this.post(threadId, agent, input.text, input.links ?? [], mentions);
  }

  /** A pending post in a thread, under the account the thread (or its agent) belongs to; the outbox sends it. */
  protected async post(
    threadId: string, agent: AgentRow | null, text: string, links: readonly string[], mentions: readonly string[] = [],
  ): Promise<{ messageId: string }> {
    if (text.trim() === '') {
      throw new InvalidAgentInputError('Write a message first.', { reason: 'invalid', field: 'text' });
    }
    if (threadMessageBytes(text, links) > THREAD_MESSAGE_MAX_BYTES) {
      throw new InvalidAgentInputError('This message is too long.', { reason: 'too_large', field: 'text' });
    }
    if (links.length > THREAD_LINKS_MAX || !links.every(isValidLink)) {
      throw new InvalidAgentInputError(`Links must be http(s) addresses (at most ${THREAD_LINKS_MAX}).`, { reason: 'invalid', field: 'text' });
    }
    const thread = this.deps.store.getThreadRow(threadId);
    const stamped = (r: { account_id?: string | null; origin?: string | null } | null): ThreadsIdentity | null =>
      r && typeof r.account_id === 'string' && typeof r.origin === 'string' ? { accountId: r.account_id, origin: r.origin } : null;
    // A post carries the account it belongs to: its thread's, else its agent's, else the signed-in one.
    const identity = stamped(thread) ?? stamped(agent) ?? this.signedIn();
    if (identity === null) throw new ConnectorError('paused', THREADS_ACTION_COPY.signedOut, { code: 'signed_out' });
    const res = await this.deps.store.enqueueThreadPost(identity, threadId, { body: text, links: [...links], mentions: [...mentions] });
    this.deps.threads?.outbox.kick();
    this.deps.threads?.feed.noteActivity();
    return { messageId: res.messageId };
  }

  async markRead(input: MarkReadInput): Promise<{ unread: number }> {
    this.guard();
    const threadId = this.threadIdOf(input);
    this.requireThread(threadId);
    return this.markThreadRead(threadId, input.upTo ?? null);
  }

  /** Mark a thread read here, then raise the account-level read marker (not awaited; failures are logged). */
  protected async markThreadRead(threadId: string, upTo: string | null): Promise<{ unread: number }> {
    const r = await this.deps.store.markThreadReadLocally(threadId, upTo);
    if (r.readThrough !== null) void this.sendReadMarker(threadId, r.readThrough);
    return { unread: r.unread };
  }

  private async sendReadMarker(threadId: string, readThrough: ThreadPosition): Promise<void> {
    const threads = this.deps.threads;
    if (!threads || this.deps.isThreadsKilled()) return;
    const tid = threads.transport.identity();
    if (tid === null || !isConnectorCallable(threads.transport.availability())) return;
    const identity = storeIdentity(tid);
    const thread = this.deps.store.getThreadRow(threadId);
    const epoch = this.deps.store.getThreadsFeedState(identity)?.epoch ?? null;
    if (!thread || thread.account_id !== identity.accountId || thread.origin !== identity.origin || epoch === null) return;
    try {
      const res = await threads.transport.markRead(threadId, { epoch: readThrough.epoch, seq: readThrough.seq }, pinnedTo(tid));
      await this.deps.store.applyThreadReadResponse(identity, threadId, epoch, res);
    } catch (err) {
      this.deps.logger.info('[persistent-agents] the read marker was not sent; the next read sends it', { error: errorName(err) });
    }
  }

  // -------------------------------------------------------------------------
  // Connections
  // -------------------------------------------------------------------------

  async connect(input: ConnectInput): Promise<ConnectResultData> {
    this.guard();
    const res = await this.deps.connections.connect(input);
    // A new agent goes into the account directory (its home thread on cyboflow cloud) when it can.
    void this.deps.threads?.directory.registerPending().catch((err: unknown) => {
      this.deps.logger.warn('[persistent-agents] directory registration failed', { error: errorName(err) });
    });
    return res;
  }

  async verify(input: { connectionId: string }): Promise<VerifyView> {
    this.guard();
    const row = this.deps.store.getConnectionRow(input.connectionId);
    if (!row) throw new ConnectionNotFoundError(input.connectionId);
    const agent = row.is_current === 1 ? this.directoryAgent(row.agent_id) : null;
    // The directory probes only a BOUND connection (its probe is an envelope on the bound mailbox; one not bound yet,
    // an adopted mirror of a connection its owner never bound included, is refused), and refuses while an operation
    // on the agent runs (a bind importing, a replace). Anything else, or a probe that fails, is verified as before the
    // cut-over (ConnectionService.verify), so Verify still refreshes the connection's state.
    let probeQueued = false;
    if (agent && row.state !== 'revoked' && row.bind_state === 'bound' && this.deps.threads) {
      try {
        // Round-trip evidence through the directory: the probe's pickup verifies the connection (the feed reports it).
        await this.deps.threads.lifecycle.probe(agent.id);
        probeQueued = true;
      } catch (err) {
        this.deps.logger.info('[persistent-agents] the directory probe failed; verifying the connection directly', {
          error: err instanceof ConnectorError ? err.code ?? err.kind : errorName(err),
        });
      }
    }
    const view = await this.deps.connections.verify(input.connectionId);
    return probeQueued ? { ...view, probeQueued: true } : view;
  }

  async switchConnection(input: SwitchConnectionInput): Promise<ConnectResultData> {
    this.guard();
    return this.deps.connections.switchConnection(input);
  }

  async cancelSwitch(input: { agentId: string }): Promise<void> {
    this.guard();
    await this.deps.connections.cancelSwitch(input.agentId);
  }

  async disconnect(input: { agentId: string }): Promise<DisconnectOutcome> {
    this.guard();
    if (this.directoryAgent(input.agentId) && this.deps.threads) {
      const out = await this.deps.threads.lifecycle.disconnect(input.agentId);
      return { connectionId: out.connectionId, remoteRevoke: out.remoteRevoke, offerForgetCredentialId: out.offerForgetCredentialId };
    }
    return this.deps.connections.disconnect(input.agentId);
  }

  async archiveAgent(input: { agentId: string }): Promise<void> {
    this.guard();
    if (this.directoryAgent(input.agentId) && this.deps.threads) {
      const cur = this.deps.store.getCurrentConnection(input.agentId);
      if (cur && cur.state !== 'revoked') await this.deps.threads.lifecycle.disconnect(input.agentId);
      await this.deps.store.archiveAgent(input.agentId);
      return;
    }
    await this.deps.connections.archive(input.agentId);
  }

  /**
   * Rename an agent: its name, its handle, or both ("Rename to use" sends the handle alone). An agent only on this
   * computer (never registered in the account directory) is renamed here, with no cyboflow cloud needed; its
   * registration later sends the new values. An agent in the account directory is renamed there first and then
   * on this computer, so it needs the account signed in (the two never diverge); the handle of a clash with
   * another agent on this computer only (a local placeholder) stays here.
   */
  async renameAgent(input: RenameAgentInput): Promise<RenameAgentOutcome> {
    this.guard();
    const row = this.deps.store.getAgentRow(input.agentId);
    if (!row) throw new AgentNotFoundError(input.agentId);
    const fields = {
      ...(input.handle !== undefined ? { handle: input.handle } : {}),
      ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
    };
    if ((row.directory_state ?? 'local') === 'local') {
      const checked = checkAgentRename(fields);
      // The store refuses a handle another agent on this computer uses (HandleTakenError), in the same transaction.
      await this.deps.store.renameAgent(null, input.agentId, checked);
      return { handle: checked.handle ?? row.handle, displayName: checked.displayName ?? row.display_name, relayHandle: null };
    }
    return this.threadWorkers().directory.renameAgent(input.agentId, fields);
  }

  async control(input: { agentId: string; verb: ControlVerb }): Promise<void> {
    this.guard();
    await this.deps.connections.control(input.agentId, input.verb);
  }

  async repairPairing(input: { connectionId: string }): Promise<PairingPayload> {
    this.guard();
    const row = this.deps.store.getConnectionRow(input.connectionId);
    if (!row) throw new ConnectionNotFoundError(input.connectionId);
    const agent = row.is_current === 1 ? this.directoryAgent(row.agent_id) : null;
    if (!agent || !this.deps.threads) return this.deps.connections.repairPairing(input.connectionId);
    const connector = this.deps.registry.getDefinition(row.connector_id) ? this.deps.registry.get(row.connector_id) : undefined;
    if (!connector?.pairingFor) throw new PairingNotSupportedError(row.connector_id);
    const res = await this.deps.threads.lifecycle.repair(agent.id);
    const credentialVersion = row.credential_id !== null ? this.deps.store.getCredentialRow(row.credential_id)?.version ?? null : null;
    const fresh = this.deps.store.getConnectionRow(res.connectionId) ?? row;
    const payload = connector.pairingFor(toConnectionHandle(fresh, agent, credentialVersion), {
      pairingCode: res.pairingCode, token: res.token, issuedAtMs: this.deps.now().getTime(),
    });
    if (payload === null) throw new PairingNotSupportedError(row.connector_id);
    return this.deps.connections.notePairing(res.connectionId, payload);
  }

  getPairing(input: { connectionId: string }): PairingPayload | null {
    return this.deps.connections.getPairing(input.connectionId);
  }

  // -------------------------------------------------------------------------
  // Credentials, activity, usage
  // -------------------------------------------------------------------------

  listCredentials(): CredentialView[] {
    return this.deps.credentials.list();
  }

  async addCredential(input: AddCredentialInput): Promise<CredentialView> {
    this.guard();
    return this.deps.credentials.add(input);
  }

  async rotateCredential(input: RotateCredentialInput): Promise<CredentialView> {
    this.guard();
    return this.deps.credentials.rotate(input);
  }

  async forgetCredential(input: { id: string; detach: boolean }): Promise<ForgetCredentialOutcome> {
    this.guard();
    return this.deps.credentials.forget(input.id, input.detach);
  }

  getActivity(input: { agentId: string; scope?: string; limit: number }): ActivityView[] {
    if (!this.deps.store.getAgentRow(input.agentId)) throw new AgentNotFoundError(input.agentId);
    const limit = Math.max(1, Math.min(500, Math.floor(input.limit)));
    return this.deps.store.listActivity(input.agentId, input.scope ?? null, limit).map(buildActivityView);
  }

  getUsage(input: { agentId: string }): UsageView {
    if (!this.deps.store.getAgentRow(input.agentId)) throw new AgentNotFoundError(input.agentId);
    return buildUsageView(input.agentId, this.deps.store.listUsage(input.agentId));
  }
}
