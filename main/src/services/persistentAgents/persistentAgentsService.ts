/**
 * PersistentAgentsService — implements the PersistentAgentsFacade the tRPC router calls. Thin: status,
 * guards, input checks and delegation to the store, the connection service, the credential service and the
 * agent-thread workers.
 *
 * Messages live in threads (design 7): an agent's messages are its home thread (thread id = agent id). A send is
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
import { isValidLink } from '../../orchestrator/persistentAgents/persistentAgentStore';
import { isDirectoryAgent, toConnectionHandle, type AgentRow, type ThreadsIdentity } from '../../orchestrator/persistentAgents/rows';
import {
  DISABLED_AVAILABILITY,
  buildActivityView,
  buildAgentView,
  buildThreadMessageViewFromRecord,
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
  isConnectorCallable,
  type ActivityView,
  type AddCredentialInput,
  type AgentView,
  type ConnectInput,
  type ConnectResultData,
  type ConnectorView,
  type ControlVerb,
  type CredentialView,
  type GetThreadInput,
  type PairingPayload,
  type PersistentAgentsStatus,
  type RotateCredentialInput,
  type SendInput,
  type SwitchConnectionInput,
  type ThreadPage,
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
import { THREADS_ACTION_COPY } from './threads/threadsErrors';
import { errorName, pinnedTo, storeIdentity } from './threads/threadsWork';

/** The agent-thread workers the service hands work to (absent without a thread transport). */
export interface PersistentAgentsThreadsDeps {
  transport: ThreadsTransport;
  feed: Pick<ThreadFeed, 'kick' | 'noteActivity'>;
  outbox: Pick<PostOutbox, 'kick'>;
  pager: Pick<HistoryPager, 'view'>;
  directory: Pick<DirectorySync, 'registerPending'>;
  lifecycle: Pick<AgentLifecycle, 'disconnect' | 'repair' | 'probe'>;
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

  getThread(input: GetThreadInput): ThreadPage {
    const threadId = input.agentId;
    if (!this.deps.store.getAgentRow(input.agentId) && !this.deps.store.getThreadRow(threadId)) {
      throw new AgentNotFoundError(input.agentId);
    }
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit)));
    return this.threadPage(threadId, input.agentId, input.before ?? null, limit);
  }

  /** One page of a thread as this machine holds it; reading a thread marks it opened here. */
  protected threadPage(threadId: string, agentId: string, before: string | null, limit: number): ThreadPage {
    const { store } = this.deps;
    const thread = store.getThreadRow(threadId);
    const empty: ThreadPage = { agentId, threadId, messages: [], hasMore: false, earlierNotKept: false };
    if (!thread) return empty;
    let beforeKey: string | null = null;
    if (before !== null) {
      beforeKey = store.getThreadMessageOrderKey(before) ?? (ORDER_KEY_RE.test(before) ? before : null);
      if (beforeKey === null) return empty;
    }
    const page = store.getThreadMessagePage(threadId, beforeKey, limit);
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
    const history = this.deps.threads?.pager.view(threadId) ?? null;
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
      messages: page.rows.map((o) => buildThreadMessageViewFromRecord(o.row, { deliveries, agents, orderKey: o.orderKey })),
      hasMore: page.hasMore || (history?.hasMore ?? false),
      earlierNotKept: history?.earlierNotKept ?? false,
    };
  }

  async send(input: SendInput): Promise<{ messageId: string }> {
    this.guard();
    const agent = this.deps.store.getAgentRow(input.agentId);
    if (!agent) throw new AgentNotFoundError(input.agentId);
    if (agent.archived_at !== null) throw new AgentNotSendableError('archived');
    const current = this.deps.store.getCurrentConnection(input.agentId);
    if (!current) throw new AgentNotSendableError('no_connection');
    if (current.state === 'revoked') throw new AgentNotSendableError('revoked');
    return this.post(agent.id, agent, input.text, input.links ?? []);
  }

  /** A pending post in a thread, under the account the thread (or its agent) belongs to; the outbox sends it. */
  protected async post(threadId: string, agent: AgentRow | null, text: string, links: readonly string[]): Promise<{ messageId: string }> {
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
    const res = await this.deps.store.enqueueThreadPost(identity, threadId, { body: text, links: [...links] });
    this.deps.threads?.outbox.kick();
    this.deps.threads?.feed.noteActivity();
    return { messageId: res.messageId };
  }

  async markRead(input: { agentId: string; upTo?: string }): Promise<{ unread: number }> {
    this.guard();
    if (!this.deps.store.getAgentRow(input.agentId) && !this.deps.store.getThreadRow(input.agentId)) {
      throw new AgentNotFoundError(input.agentId);
    }
    return this.markThreadRead(input.agentId, input.upTo ?? null);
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
    let probeQueued = false;
    if (agent && row.state !== 'revoked') {
      // Round-trip evidence through the directory: the probe's pickup verifies the connection (the feed reports it).
      await this.deps.threads?.lifecycle.probe(agent.id);
      probeQueued = true;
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
