/**
 * PersistentAgentStore — the facade of the persistent-agents store: the SOLE writer of the persistent-agents
 * tables (migration 151: vendor_credentials, persistent_agents, persistent_agent_connections,
 * persistent_agent_events, persistent_agent_usage; migrations 154-157: the agent-thread tables, into which 157
 * copied the pre-thread message table before dropping it). It holds no SQL: every method
 * delegates to a domain module in ./store/, and only that directory may write those tables (enforced by
 * persistentAgentsSoleWriter.test.ts).
 *
 * Write discipline (store/storeCore.ts; template: IdeaComponentRouter): a per-agent PQueue({concurrency: 1})
 * orders writes; each write is ONE synchronous better-sqlite3 transaction; events go out on
 * persistentAgentEvents only AFTER the transaction returned (a throwing transaction emits nothing). Credential
 * writes use the '__credentials__' queue, boot/retention sweeps '__global__'. Reads are synchronous and
 * unqueued.
 *
 * Timestamps: every column is written as Date#toISOString() — never datetime('now') — because the outbox
 * compares next_attempt_at / rate_limited_until as TEXT and the two shapes do not sort together.
 * Connector-supplied times are normalised to that shape and replaced by now when invalid.
 *
 * Inbound content is untrusted: it is sanitised (control and bidi-override characters stripped, size cut,
 * links validated) and stored as inert text. Nothing here interprets it.
 *
 * Ciphertext enters only through insertCredential / rotateCredential and leaves only through
 * getCredentialCiphertext (read by CredentialService.secret). Plaintext never reaches the store.
 */
import type PQueue from 'p-queue';
import type { DatabaseLike } from '../types';
import type {
  ConnectorCapabilities,
  CredentialReference,
  NewAgentInput,
  SwapState,
  VendorCredentialState,
  VendorCredentialVendor,
} from '../../../../shared/types/persistentAgents';
import type {
  DirectoryAgentView,
  MarkReadResponse,
  ThreadsBindState,
  ThreadHistoryPage,
  ThreadsDeleteAccepted,
  ThreadsDeleteKind,
  ThreadsFeedPage,
  ThreadsAccountState,
  ThreadsSnapshot,
  ThreadRoundView,
  ThreadSummaryView,
  ThreadSyncPage,
} from '../../../../shared/types/relayProtocol';
import type {
  ConnectOutcome,
  InboundBatch,
  RepairOutcome,
  VerifyOutcome,
} from '../../services/persistentAgents/connectorContract';
import type {
  AgentRow,
  ApplyInboundResult,
  ConnectionPatch,
  ConnectionRow,
  CredentialRow,
  EventRow,
  NewConnectionRow,
  PumpTargetRow,
  DeleteLedgerRow,
  DeliveryRow,
  FeedStateRow,
  ThreadMemberRow,
  ThreadRangeRow,
  ThreadMessageRow,
  ThreadRow,
  ThreadsIdentity,
  UsageRow,
} from './rows';
import { StoreCore, type StoreCoreOptions } from './store/storeCore';
import * as agentWrites from './store/agentWrites';
import * as connectionWrites from './store/connectionWrites';
import * as credentialWrites from './store/credentialWrites';
import * as eventWrites from './store/eventWrites';
import * as reads from './store/reads';
import * as swapWrites from './store/swapWrites';
import * as feedWrites from './store/feedWrites';
import * as threadReads from './store/threadReads';
import * as threadSyncWrites from './store/threadSyncWrites';
import * as threadWrites from './store/threadWrites';
import * as postWrites from './store/postWrites';
import * as deleteLedgerWrites from './store/deleteLedgerWrites';
import * as directoryWrites from './store/directoryWrites';
import * as lifecycleWrites from './store/lifecycleWrites';
import * as cutoverWrites from './store/cutoverWrites';
import type { AgentListData, CredentialReferenceRow } from './store/reads';
import type { DisconnectAgentResult, ProtocolOneProbe, RemoteRevokeRecord } from './store/connectionWrites';

export {
  contentHashOf,
  isValidLink,
  normalizeIso,
  sanitizeInboundBody,
  sanitizeLinks,
  slugifyHandle,
} from './store/sanitize';
export { UNDELIVERABLE_COPY } from './store/storeCore';
export type { AgentConnectionsData, AgentListData, CredentialReferenceRow } from './store/reads';
export type { DisconnectAgentResult, ProtocolOneProbe, RemoteRevokeRecord } from './store/connectionWrites';
export { PROBE_WINDOW_MS } from './store/connectionWrites';
export type { FeedPageApplyResult, SnapshotApplyResult } from './store/feedWrites';
export type { DeleteAcceptResult, DeleteReplayEntry, DeleteReplayRequest } from './store/deleteLedgerWrites';
export { DELETE_LEDGER_REPLAY_WINDOW_MS, deleteReplayRequest, ledgerBound } from './store/deleteLedgerWrites';
export type { ThreadPageApplyResult } from './store/threadSyncWrites';
export type { OrderedThreadMessage, ThreadHistoryState, ThreadMessagePage } from './store/threadReads';
export type { ClaimedPost, NewPostInput, SettlePostOutcome, SettlePostResult } from './store/postWrites';
export type { AgentToRegister } from './store/directoryWrites';
export { HANDLE_CONFLICT_COPY, checkAgentRename } from './store/directoryWrites';
export { REPLACE_LOST_COPY, THREADS_REPLACE_FROM } from './store/lifecycleWrites';
export type { BindCandidate, LegacyAmbiguousOutcome, LegacyAmbiguousSettle, LegacyProbeSent } from './store/cutoverWrites';
export { CUTOVER_UNCONFIRMED_COPY } from './store/cutoverWrites';

export type PersistentAgentStoreOptions = StoreCoreOptions;

export class PersistentAgentStore {
  private readonly core: StoreCore;

  constructor(db: DatabaseLike, opts: PersistentAgentStoreOptions = {}) {
    this.core = new StoreCore(db, opts);
  }

  /** Test seam: the per-key queue for `.onIdle()` waits. */
  _queueFor(key: string): PQueue {
    return this.core.queueFor(key);
  }

  /** The agent, its first connection and its home thread (id = agent id), in one transaction. */
  createAgent(
    input: { agent: NewAgentInput; connection: NewConnectionRow; identity?: ThreadsIdentity | null },
  ): Promise<{ agentId: string; connectionId: string; handle: string }> {
    return agentWrites.createAgent(this.core, input);
  }

  /** A swap target: inserted non-current with swap_state 'connecting'. */
  createPendingConnection(agentId: string, conn: NewConnectionRow): Promise<{ connectionId: string }> {
    return connectionWrites.createPendingConnection(this.core, agentId, conn);
  }

  completeConnectionCreate(connectionId: string, o: ConnectOutcome): Promise<void> {
    return connectionWrites.completeConnectionCreate(this.core, connectionId, o);
  }

  abortConnectionCreate(connectionId: string, reason: string): Promise<{ agentDeleted: boolean }> {
    return connectionWrites.abortConnectionCreate(this.core, connectionId, reason);
  }

  /**
   * Dynamic SET from the present patch keys only (fixed column whitelist; values bound). A swap target
   * that turns revoked/auth_failed before it verified fails its swap in the same transaction.
   */
  setConnectionState(connectionId: string, patch: ConnectionPatch): Promise<void> {
    return connectionWrites.setConnectionState(this.core, connectionId, patch);
  }

  /** Bridge connections verified with no inbound evidence for > 24 h become 'stale' (persisted). */
  markStale(nowDate: Date): Promise<string[]> {
    return connectionWrites.markStale(this.core, nowDate);
  }

  /**
   * Store a verify outcome; returns the protocol-1 verification probe to send when the connection is this
   * machine's own Bridge connection, not bound to agent threads yet, and was not probed in the last 10 minutes.
   */
  applyVerifyOutcome(connectionId: string, v: VerifyOutcome): Promise<{ probe: ProtocolOneProbe | null }> {
    return connectionWrites.applyVerifyOutcome(this.core, connectionId, v);
  }

  /** The protocol-1 probe could not be sent: the next verify may send one at once. */
  clearProbeWindow(connectionId: string): Promise<void> {
    return connectionWrites.clearProbeWindow(this.core, connectionId);
  }

  /** New pairing: back to 'pending'; verified_at and observed flags are kept. */
  applyRepair(connectionId: string, r: RepairOutcome): Promise<void> {
    return connectionWrites.applyRepair(this.core, connectionId, r);
  }

  /** A registered connector advanced its version: new descriptor; confirmations of undeclared rows dropped. */
  refreshDescriptor(connectionId: string, descriptor: ConnectorCapabilities, version: number): Promise<void> {
    return connectionWrites.refreshDescriptor(this.core, connectionId, descriptor, version);
  }

  /** Out-of-band non-secret remote_json merge (a null value stores null). */
  patchRemote(connectionId: string, patch: Record<string, unknown>): Promise<void> {
    return connectionWrites.patchRemote(this.core, connectionId, patch);
  }

  markSwapState(n: string, from: SwapState, to: SwapState): Promise<boolean> {
    return swapWrites.markSwapState(this.core, n, from, to);
  }

  beginRemoteRevoke(connectionId: string, nextAt: string): Promise<void> {
    return connectionWrites.beginRemoteRevoke(this.core, connectionId, nextAt);
  }

  /** ok → done. Failure: attempts+1 (unless countAttempt === false); nextAt null → gave_up. Never regresses 'done'. */
  recordRemoteRevoke(connectionId: string, r: RemoteRevokeRecord): Promise<void> {
    return connectionWrites.recordRemoteRevoke(this.core, connectionId, r);
  }

  /**
   * activating → done, in ONE transaction (statement order is load-bearing for idx_pac_current: o is
   * demoted before n is promoted). Afterwards no row on o is 'queued' or 'ambiguous': queued rows move to
   * n; for a Bridge o, ambiguous rows and on-bridge rows nobody picked up move to n as queued (o's relay
   * mailbox is being deleted, so re-sending is the only delivery path — a duplicate beats a loss); for a
   * native o, ambiguous rows are failed.
   */
  activateSwap(n: string, names?: { from: string; to: string }): Promise<boolean> {
    return swapWrites.activateSwap(this.core, n, names);
  }

  failSwap(
    n: string,
    reason: string,
    opts: { revokeNew: boolean; fromStates: readonly SwapState[] },
  ): Promise<boolean> {
    return swapWrites.failSwap(this.core, n, reason, opts);
  }

  /**
   * Current connection → revoked (+ remote revoke pending); an in-progress swap fails. Queued outbound stays queued.
   * A connection whose remote create is still outstanding keeps remote_revoke_state NULL: the remote object
   * appears a moment later and completeConnectionCreate queues its revoke (otherwise it would be orphaned).
   */
  disconnectAgent(agentId: string): Promise<DisconnectAgentResult> {
    return connectionWrites.disconnectAgent(this.core, agentId);
  }

  /** Requires the current connection to be revoked (or absent); fails a pending reconnect. */
  archiveAgent(agentId: string): Promise<void> {
    return agentWrites.archiveAgent(this.core, agentId);
  }

  insertCredential(
    c: { vendor: VendorCredentialVendor; label: string; cipher: Buffer; fingerprint: string },
  ): Promise<{ id: string }> {
    return credentialWrites.insertCredential(this.core, c);
  }

  rotateCredential(
    id: string,
    cipher: Buffer,
    fingerprint: string,
  ): Promise<{ version: number; reopenedConnectionIds: string[] }> {
    return credentialWrites.rotateCredential(this.core, id, cipher, fingerprint);
  }

  setCredentialState(id: string, state: VendorCredentialState, lastError: string | null): Promise<void> {
    return credentialWrites.setCredentialState(this.core, id, state, lastError);
  }

  forgetCredential(
    id: string,
    detach: boolean,
  ): Promise<{ forgotten: true } | { forgotten: false; referencedBy: CredentialReference[] }> {
    return credentialWrites.forgetCredential(this.core, id, detach);
  }

  pruneEvents(olderThanIso: string): Promise<number> {
    return eventWrites.pruneEvents(this.core, olderThanIso);
  }

  getAgentRow(id: string): AgentRow | null {
    return reads.getAgentRow(this.core, id);
  }

  getConnectionRow(id: string): ConnectionRow | null {
    return reads.getConnectionRow(this.core, id);
  }

  getCurrentConnection(agentId: string): ConnectionRow | null {
    return reads.getCurrentConnection(this.core, agentId);
  }

  getSwapTarget(agentId: string): ConnectionRow | null {
    return reads.getSwapTarget(this.core, agentId);
  }

  listConnectionsForConnector(connectorId: string): ConnectionRow[] {
    return reads.listConnectionsForConnector(this.core, connectorId);
  }

  /** Everything listAgents needs, one query per table, joined in JS. */
  listAgentsWithConnections(includeArchived: boolean): AgentListData {
    return reads.listAgentsWithConnections(this.core, includeArchived);
  }

  listActivity(agentId: string, scope: string | null, limit: number): EventRow[] {
    return reads.listActivity(this.core, agentId, scope, limit);
  }

  listUsage(agentId: string): UsageRow[] {
    return reads.listUsage(this.core, agentId);
  }

  listRevokeDue(nowIso: string): ConnectionRow[] {
    return reads.listRevokeDue(this.core, nowIso);
  }

  listResumableSwaps(): ConnectionRow[] {
    return reads.listResumableSwaps(this.core);
  }

  listCreatingRemote(): ConnectionRow[] {
    return reads.listCreatingRemote(this.core);
  }

  findConnectionIdByRemoteId(connectorId: string, remoteId: string): string | null {
    return reads.findConnectionIdByRemoteId(this.core, connectorId, remoteId);
  }

  /** The connector wiring's directory: live, non-revoked current or swap rows of one connector. */
  listHandleRows(connectorId: string): ConnectionRow[] {
    return reads.listHandleRows(this.core, connectorId);
  }

  /** The ONLY method that returns ciphertext (read solely by CredentialService.secret). */
  getCredentialCiphertext(id: string): { cipher: Buffer; version: number; state: string } | null {
    return reads.getCredentialCiphertext(this.core, id);
  }

  getCredentialRow(id: string): CredentialRow | null {
    return reads.getCredentialRow(this.core, id);
  }

  listCredentialRows(): CredentialRow[] {
    return reads.listCredentialRows(this.core);
  }

  /** Live references (agent not archived; connection not revoked unless it is a swap target). */
  listCredentialReferenceRows(credentialId?: string): CredentialReferenceRow[] {
    return reads.listCredentialReferenceRows(this.core, credentialId);
  }

  /** Non-revoked connections using a credential (undecryptable fan-out). */
  listConnectionIdsForCredential(credentialId: string): string[] {
    return reads.listConnectionIdsForCredential(this.core, credentialId);
  }

  // ---- Agent threads ------------------------------------------------------------------------------
  // Every thread write is ONE transaction on the threads queue, compare-and-set on what the request was
  // made from (store/feedWrites.ts, store/threadSyncWrites.ts).

  /** Apply GET /snapshot (expected.cursor = the stored feed cursor when it was requested; null = none). */
  applyThreadsSnapshot(
    identity: ThreadsIdentity, snapshot: ThreadsSnapshot, expected: { cursor: string | null },
  ): Promise<feedWrites.SnapshotApplyResult> {
    return feedWrites.applySnapshot(this.core, identity, snapshot, expected);
  }

  /** Apply one GET /events page requested with expected.cursor. */
  applyThreadsFeedPage(
    identity: ThreadsIdentity, page: ThreadsFeedPage, expected: { cursor: string },
  ): Promise<feedWrites.FeedPageApplyResult> {
    return feedWrites.applyFeedPage(this.core, identity, page, expected);
  }

  /**
   * GET /state or PUT /settings answered: the account state, when it is from the epoch held here and the feed
   * cursor is still the one read before the call was sent (expected.cursor).
   */
  applyThreadsAccountState(identity: ThreadsIdentity, state: ThreadsAccountState, expected: { cursor: string | null }): Promise<boolean> {
    return feedWrites.applyAccountState(this.core, identity, state, expected);
  }

  /** The server said threads are on or off for this account (before or after any snapshot): see recordThreadsSwitch. */
  recordThreadsSwitch(identity: ThreadsIdentity, enabled: boolean): Promise<boolean> {
    return feedWrites.recordThreadsSwitch(this.core, identity, enabled);
  }

  /** A home thread whose agent's current connection is not bound yet: its posts wait for the bind. */
  isHomeThreadHeldUntilBound(threadId: string): boolean {
    return threadReads.isHomeThreadHeldUntilBound(this.core, threadId);
  }

  /** A resync / reset answer: forget the feed cursor so the next round takes a snapshot. */
  dropThreadsFeedCursor(identity: ThreadsIdentity, error: string | null): Promise<void> {
    return feedWrites.dropFeedCursor(this.core, identity, error);
  }

  applyThreadSyncPage(
    identity: ThreadsIdentity, threadId: string, page: ThreadSyncPage,
    expected: { epoch: number; afterSeq: number; deliveriesSince: number },
  ): Promise<threadSyncWrites.ThreadPageApplyResult> {
    return threadSyncWrites.applyThreadSyncPage(this.core, identity, threadId, page, expected);
  }

  /** expected.seedSync: a first page from the head of a never-synced thread; thread sync then starts above it. */
  applyThreadHistoryPage(
    identity: ThreadsIdentity, threadId: string, page: ThreadHistoryPage, expected: { epoch: number; seedSync?: boolean },
  ): Promise<threadSyncWrites.ThreadPageApplyResult> {
    return threadSyncWrites.applyHistoryPage(this.core, identity, threadId, page, expected);
  }

  /** A pending post at the bottom of its thread; refused for a thread this machine may not write to. */
  enqueueThreadPost(
    identity: ThreadsIdentity, threadId: string, input: postWrites.NewPostInput,
  ): Promise<{ messageId: string; clientOpId: string }> {
    return postWrites.enqueuePost(this.core, identity, threadId, input);
  }

  /**
   * The next post to send under this account at this epoch, leased for leaseMs (stops stale ones first).
   * Nothing is claimed or written when the epoch is not the account's stored one.
   */
  claimThreadPost(
    identity: ThreadsIdentity, opts: { epoch: number; now: Date; leaseMs: number },
  ): Promise<postWrites.ClaimedPost | null> {
    return postWrites.claimPost(this.core, identity, opts);
  }

  settleThreadPost(
    identity: ThreadsIdentity, messageId: string, claim: { attempt: number }, outcome: postWrites.SettlePostOutcome,
  ): Promise<postWrites.SettlePostResult> {
    return postWrites.settlePost(this.core, identity, messageId, claim, outcome);
  }

  /**
   * This account has posts waiting to be sent (the post outbox's cheap check before it claims, and the feed's
   * active cadence); posts held until their home thread's connection is bound are left out.
   */
  hasPendingThreadPosts(identity: ThreadsIdentity): boolean {
    return threadReads.hasPendingThreadPosts(this.core, identity);
  }

  /** Resend a failed or outcome-unknown post (same clientOpId, back at the bottom). */
  resendThreadPost(identity: ThreadsIdentity, messageId: string): Promise<void> {
    return postWrites.resendPost(this.core, identity, messageId);
  }

  /** The user opened the thread here: its records are synced from now on. */
  markThreadOpened(threadId: string): Promise<boolean> {
    return threadWrites.markThreadOpened(this.core, threadId);
  }

  /** The order key a thread message sorts by (null for an unknown id): a page boundary named by a message id. */
  getThreadMessageOrderKey(messageId: string): string | null {
    return threadReads.getThreadMessageOrderKey(this.core, messageId);
  }

  /**
   * Mark a thread read up to a message (null = all) on this machine; returns the unread count after it and the
   * newest sequenced position covered (for the account-level read marker).
   */
  markThreadReadLocally(threadId: string, upToMessageId: string | null): Promise<threadWrites.LocalReadResult> {
    return threadWrites.markThreadReadLocally(this.core, threadId, upToMessageId);
  }

  /** POST /threads answered under account epoch `epoch`: the row from the answer unless the feed brought it first. */
  applyThreadCreated(identity: ThreadsIdentity, epoch: number, summary: ThreadSummaryView): Promise<boolean> {
    return threadWrites.applyThreadCreated(this.core, identity, epoch, summary);
  }

  /**
   * PATCH /threads/:id answered under account epoch `epoch`: title, archived and turn limit from the answer, when
   * the feed cursor is still the one read before the call was sent (expected.cursor).
   */
  applyThreadPatched(
    identity: ThreadsIdentity, epoch: number, summary: ThreadSummaryView, expected: { cursor: string | null },
  ): Promise<boolean> {
    return threadWrites.applyThreadPatched(this.core, identity, epoch, summary, expected);
  }

  /**
   * A membership change (POST or DELETE /threads/:id/members) answered under account epoch `epoch`: the thread's
   * members and round from the answer, when the feed cursor is still the one read before the call was sent.
   */
  applyThreadMembershipAnswer(
    identity: ThreadsIdentity, epoch: number, summary: ThreadSummaryView, expected: { cursor: string | null },
  ): Promise<boolean> {
    return threadWrites.applyThreadMembershipAnswer(this.core, identity, epoch, summary, expected);
  }

  /** POST /threads/:id/continue answered under account epoch `epoch`: the new round, under the same condition. */
  applyThreadRoundAnswer(
    identity: ThreadsIdentity, epoch: number, threadId: string, round: ThreadRoundView, expected: { cursor: string | null },
  ): Promise<boolean> {
    return threadWrites.applyThreadRoundAnswer(this.core, identity, epoch, threadId, round, expected);
  }

  /** POST /threads/:id/read answered under account epoch `epoch` (nothing written when it moved). */
  applyThreadReadResponse(identity: ThreadsIdentity, threadId: string, epoch: number, res: MarkReadResponse): Promise<boolean> {
    return threadWrites.applyThreadReadResponse(this.core, identity, threadId, epoch, res);
  }

  /** An agent's unread count from its home thread (account unread plus local pre-cut-over unread). */
  homeThreadUnread(agentId: string): number {
    return reads.homeThreadUnread(this.core, agentId);
  }

  /** The history pager's next page and the "earlier messages were not kept" marker. */
  getThreadHistoryState(threadId: string, epoch: number): threadReads.ThreadHistoryState {
    return threadReads.getThreadHistoryState(this.core, threadId, epoch);
  }

  // ---- Account directory (store/directoryWrites.ts) --------------------------------------------------

  /** Local agents of this account the directory does not know yet (with what POST /agents needs). */
  listAgentsToRegister(identity: ThreadsIdentity): directoryWrites.AgentToRegister[] {
    return directoryWrites.listAgentsToRegister(this.core, identity);
  }

  /** True when another agent on this machine uses `handle`. */
  isHandleTakenLocally(handle: string, exceptAgentId: string | null): boolean {
    return directoryWrites.isHandleTakenLocally(this.core, handle, exceptAgentId);
  }

  /** POST /agents answered (new or repeat): generation, the directory's handle, a handle conflict. */
  markAgentRegistered(identity: ThreadsIdentity, agentId: string, view: DirectoryAgentView): Promise<boolean> {
    return directoryWrites.markAgentRegistered(this.core, identity, agentId, view);
  }

  /** The directory refused this agent's registration (kept while it stays unregistered). */
  recordAgentDirectoryError(agentId: string, message: string): Promise<void> {
    return directoryWrites.recordAgentDirectoryError(this.core, agentId, message);
  }

  /**
   * Rename on this machine (the handle, the name, or both, in one transaction); with `relay`, the directory entry
   * the rename was accepted with is recorded too.
   */
  renameAgent(
    identity: ThreadsIdentity | null, agentId: string,
    input: { handle?: string; displayName?: string; relay?: DirectoryAgentView | null },
  ): Promise<void> {
    return directoryWrites.renameAgent(this.core, identity, agentId, input);
  }

  /** Agents of this account in the directory that still owe it a name given here. */
  listAgentsOwingDirectoryName(identity: ThreadsIdentity): string[] {
    return directoryWrites.listAgentsOwingDirectoryName(this.core, identity);
  }

  /** The directory accepted `name` for this agent: no longer owed (only while the agent still has that name). */
  clearDirectoryNameOwed(agentId: string, name: string): Promise<void> {
    return directoryWrites.clearDirectoryNameOwed(this.core, agentId, name);
  }

  // ---- Connection lifecycle through the directory (store/lifecycleWrites.ts) --------------------------

  /** The swap target moves to 'activating' (a replace through the directory starts or resumes). */
  beginThreadsReplace(n: string): Promise<boolean> {
    return lifecycleWrites.beginThreadsReplace(this.core, n);
  }

  /** Why an activating swap target waits (null clears it): shown on the switch strip until the swap ends. */
  noteThreadsReplaceWaiting(n: string, note: string | null): Promise<boolean> {
    return lifecycleWrites.noteThreadsReplaceWaiting(this.core, n, note);
  }

  /** The directory accepted the replace: n becomes current, the old row is retired, the generation recorded. */
  activateThreadsReplace(n: string, generation: number): Promise<boolean> {
    return lifecycleWrites.activateThreadsReplace(this.core, n, generation);
  }

  /** A generation the directory reported for the agent (never lowered). */
  recordAgentGeneration(agentId: string, generation: number): Promise<void> {
    return lifecycleWrites.recordAgentGeneration(this.core, agentId, generation);
  }

  /** The directory re-paired the connection: pending again, pairing facts cleared, new generation. */
  recordThreadsRepair(connectionId: string, generation: number, issuedAt: string, fromGeneration: number | null = null): Promise<void> {
    return lifecycleWrites.recordThreadsRepair(this.core, connectionId, generation, issuedAt, fromGeneration);
  }

  /** Due disconnects whose revoke goes through the directory. */
  listRelayRevokesDue(nowIso: string): ConnectionRow[] {
    return lifecycleWrites.listRelayRevokesDue(this.core, nowIso);
  }

  // ---- Cut-over of connections to agent threads (store/cutoverWrites.ts) -----------------------------

  /** Connections whose mailbox is read, read-only, until they are bound. */
  listLegacyPullTargets(): PumpTargetRow[] {
    return cutoverWrites.listLegacyPullTargets(this.core);
  }

  /** One read-only pull mirrored into the agent's home thread, with the connection's facts (one transaction). */
  applyLegacyPull(connectionId: string, batch: InboundBatch, opts: { expectedRelayEpoch?: number | null } = {}): Promise<ApplyInboundResult> {
    return cutoverWrites.applyLegacyPull(this.core, connectionId, batch, opts);
  }

  /** A verification probe the relay took, as a pre-cut-over outbound row of the home thread (once per envelope id). */
  recordLegacyProbe(connectionId: string, probe: cutoverWrites.LegacyProbeSent): Promise<string | null> {
    return cutoverWrites.recordLegacyProbe(this.core, connectionId, probe);
  }

  /** A connection's bind state as this machine learned it (never lowered). */
  recordConnectionBindState(connectionId: string, state: ThreadsBindState): Promise<boolean> {
    return cutoverWrites.recordConnectionBindState(this.core, connectionId, state);
  }

  /** Agents of this account whose own current connection is not bound yet. */
  listBindCandidates(identity: ThreadsIdentity): cutoverWrites.BindCandidate[] {
    return cutoverWrites.listBindCandidates(this.core, identity);
  }

  /** The agent's pre-thread sends whose outcome is unknown. */
  listLegacyAmbiguous(agentId: string): ThreadMessageRow[] {
    return cutoverWrites.listLegacyAmbiguous(this.core, agentId);
  }

  /** Settle an ambiguous pre-thread send before the bind: awaiting import, re-posted, or failed with Resend. */
  settleLegacyAmbiguous(messageId: string, outcome: cutoverWrites.LegacyAmbiguousOutcome): Promise<cutoverWrites.LegacyAmbiguousSettle> {
    return cutoverWrites.settleLegacyAmbiguous(this.core, messageId, outcome);
  }

  // ---- Delete ledger (store/deleteLedgerWrites.ts) ---------------------------------------------------

  /** The user issued a clear, thread delete or history delete: recorded before it is sent. */
  recordThreadDeleteIssued(
    identity: ThreadsIdentity, input: { opId: string; kind: ThreadsDeleteKind; threadId: string | null },
  ): Promise<DeleteLedgerRow> {
    return deleteLedgerWrites.recordDeleteIssued(this.core, identity, input);
  }

  /** The 202: its bound is recorded (the first one sticks) with its state and the epoch it was sent under. */
  recordThreadDeleteAccepted(
    identity: ThreadsIdentity, accepted: ThreadsDeleteAccepted, sentEpoch: number | null = null,
  ): Promise<deleteLedgerWrites.DeleteAcceptResult> {
    return deleteLedgerWrites.recordDeleteAccepted(this.core, identity, accepted, sentEpoch);
  }

  /** Nothing left to do on the relay (the thread is gone there): done. */
  recordThreadDeleteMoot(identity: ThreadsIdentity, opId: string, reason: string, epoch: number | null = null): Promise<boolean> {
    return deleteLedgerWrites.recordDeleteMoot(this.core, identity, opId, reason, epoch);
  }

  /** The relay refused the delete as malformed: refused (nothing was deleted; never re-sent on its own). */
  recordThreadDeleteRefused(identity: ThreadsIdentity, opId: string, reason: string, epoch: number | null = null): Promise<boolean> {
    return deleteLedgerWrites.recordDeleteRefused(this.core, identity, opId, reason, epoch);
  }

  recordThreadDeleteFailed(identity: ThreadsIdentity, opId: string, error: string): Promise<boolean> {
    return deleteLedgerWrites.recordDeleteFailed(this.core, identity, opId, error);
  }

  /** After an epoch change: unfinished and recently accepted deletes, with their original bounds. */
  listThreadDeletesForReplay(identity: ThreadsIdentity, now: Date): deleteLedgerWrites.DeleteReplayEntry[] {
    return deleteLedgerWrites.listDeletesForReplay(this.core, identity, now);
  }

  pruneThreadDeleteLedger(identity: ThreadsIdentity, now: Date): Promise<number> {
    return deleteLedgerWrites.pruneDeleteLedger(this.core, identity, now);
  }

  listThreadDeleteLedgerRows(identity: ThreadsIdentity): DeleteLedgerRow[] {
    return deleteLedgerWrites.listDeleteLedgerRows(this.core, identity);
  }

  getThreadsFeedState(identity: ThreadsIdentity): FeedStateRow | null {
    return threadReads.getFeedStateRow(this.core, identity);
  }

  getThreadRow(threadId: string): ThreadRow | null {
    return threadReads.getThreadRow(this.core, threadId);
  }

  listThreadRows(identity: ThreadsIdentity, includeDeleted = false): ThreadRow[] {
    return threadReads.listThreadRows(this.core, identity, includeDeleted);
  }

  /** The threads the rail shows: every thread not deleted, another account's included (paused, read-only). */
  /** Dismiss a thread deleted everywhere: what only this machine still held of it goes (see dismissDeletedThread). */
  dismissDeletedThread(threadId: string): Promise<boolean> {
    return threadWrites.dismissDeletedThread(this.core, threadId);
  }

  listVisibleThreadRows(): ThreadRow[] {
    return threadReads.listVisibleThreadRows(this.core);
  }

  listThreadMemberRows(threadIds: readonly string[]): ThreadMemberRow[] {
    return threadReads.listThreadMemberRows(this.core, threadIds);
  }

  /**
   * The newest `limit` messages of a thread before `before` (an order key), oldest → newest, each with the
   * order key the screen sorts by (pre-cut-over rows, then sequenced records, then pending posts; a stopped
   * post frozen where it was).
   */
  getThreadMessageRow(messageId: string): ThreadMessageRow | null {
    return threadReads.getThreadMessageRow(this.core, messageId);
  }

  getThreadMessagePage(threadId: string, before: string | null, limit: number, minBand = 0): threadReads.ThreadMessagePage {
    return threadReads.getThreadMessagePage(this.core, threadId, before, limit, minBand);
  }

  listThreadDeliveryRows(recordIds: readonly string[]): DeliveryRow[] {
    return threadReads.listDeliveryRows(this.core, recordIds);
  }

  /** This account's group threads an agent's home-thread message can be moved to (it is a current member). */
  listMoveTargetThreadIds(identity: ThreadsIdentity, agentId: string): string[] {
    return threadReads.listMoveTargetThreadIds(this.core, identity, agentId);
  }

  /** The local message id of each record id this machine holds (a digest's links to the records it folds). */
  mapRecordIdsToMessageIds(recordIds: readonly string[]): Map<string, string> {
    return threadReads.mapRecordIdsToMessageIds(this.core, recordIds);
  }

  listThreadRangeRows(threadId: string, epoch: number): ThreadRangeRow[] {
    return threadReads.listThreadRangeRows(this.core, threadId, epoch);
  }

  /** Swap states every disconnect may cancel. */
  static readonly ALL_SWAP_STATES = swapWrites.ALL_SWAP_STATES;
}
