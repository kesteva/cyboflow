/**
 * In-memory double of the account's thread store on cyboflow cloud, for tests. It implements ThreadsTransport
 * (one method per HTTP route of the protocol-2 thread API) for any number of devices signed in to ONE account,
 * and follows the rules of the real service, as far as a desktop can observe them:
 *
 * - snapshot, and a feed ordered by change_seq that is an index over current state (a row changed twice appears
 *   once, later), with resync below the pruned deletion floor and reset on an epoch change;
 * - threads, members (changed only by records), user posts idempotent on clientOpId, per-thread seq with the
 *   account epoch and epoch boundaries, history pages with closed gaps, thread sync with deliveries;
 * - read markers (clamped to the head, maximum kept in write order);
 * - bounded deletes keyed by opId: the bound is fixed at first acceptance, a repeat returns it, a re-send with
 *   a bound never erases anything written after it, and the feed reports completion with operation rows;
 * - the history option with expiry fixed at append from a controllable clock, the kept quota, expiry as an
 *   admission check on every read;
 * - a simulated server restore: the state rolls back to a checkpoint, a new epoch starts, every thread gets an
 *   epoch boundary, the restore fences (kept outside the restorable state, as the service keeps them) are
 *   re-applied, and non-terminal deliveries go back to queued;
 * - delivery states a test drives (forward moves only), vendor posts with the thread-resolution rules and the
 *   turn budget, and fault injection (a lost response after commit among them);
 * - the mailbox's admission on hand-off and on every vendor read: an expired copy (7 days, or its record's
 *   expiry) or one a member removal fenced is never served, whether or not a sweep has run;
 * - a connection's protocol-1 mailbox (what it held before the cut-over) and the import at the bind:
 *   inbound becomes agent records in the home thread naming the envelope in importedFrom, every outbound envelope
 *   still held becomes a user record whose clientOpId is that envelope id, with its one delivery under that id (so
 *   a re-post of the same id is answered with that record), each expiring 7 days after its envelope was created.
 *
 * Everything returned is a copy. Nothing here ships in the app.
 */
import { createHash } from 'node:crypto';
import {
  AGENT_NAME_MAX_CHARS,
  AGENT_VENDOR_MAX_CHARS,
  DIGEST_ITEM_MAX_BYTES,
  DIGEST_PART_MAX_BYTES,
  HISTORY_OPTIONS,
  SHARE_LAST_OPTIONS,
  THREAD_DEDUPE_TTL_MS,
  THREAD_LINKS_MAX,
  THREAD_LINK_MAX_CHARS,
  THREAD_MEMBERS_MAX,
  THREAD_MESSAGE_MAX_BYTES,
  THREAD_RECORD_TTL_MS,
  THREAD_TITLE_MAX_CHARS,
  THREADS_FEED_DEFAULT_LIMIT,
  THREADS_FEED_MAX_LIMIT,
  THREADS_PAGE_DEFAULT_LIMIT,
  THREADS_PAGE_MAX_BYTES,
  THREADS_PAGE_MAX_LIMIT,
  THREADS_PER_ACCOUNT_MAX,
  THREADS_ROUTES_WHEN_DISABLED,
  THREADS_ROUTES_WITHOUT_ENTITLEMENT,
  TURN_LIMIT_DEFAULT,
  TURN_LIMIT_MAX,
  TURN_LIMIT_MIN,
  compareWriteOrder,
  decodeFeedCursor,
  deliveryStateAdvances,
  encodeFeedCursor,
  heldCap,
  isAgentHandle,
  isAgentId,
  isAtOrBelow,
  isCleared,
  isClientOpId,
  isGroupThreadId,
  isOpId,
  isSettingsSwitchOff,
  isThreadId,
  maxWriteOrder,
  provisionalHandle,
  threadMessageBytes,
  type AddMemberRequest,
  type AgentOperationAccepted,
  type BindAgentRequest,
  type ContinueRequest,
  type ContinueResponse,
  type CreateThreadRequest,
  type DeleteHistoryQuery,
  type DeleteThreadQuery,
  type DigestReason,
  type DirectoryAgentView,
  type DisconnectAgentRequest,
  type GetEventsQuery,
  type GetEventsResponse,
  type GetMessagesQuery,
  type HistoryOption,
  type MarkReadRequest,
  type MarkReadResponse,
  type MembershipResponse,
  type MoveRecordRequest,
  type MoveRecordResponse,
  type PairedClient,
  type PatchAgentRequest,
  type PatchThreadRequest,
  type PostMessageRequest,
  type PostMessageResponse,
  type ProbeAgentRequest,
  type ProbeAgentResponse,
  type PutSettingsRequest,
  type RegisterAgentRequest,
  type RegisterAgentResponse,
  type RelayDelivery,
  type RelayThreadWriteResult,
  type RelayTransport,
  type RemoveMemberQuery,
  type RepairAgentRequest,
  type RepairAgentResponse,
  type ReplaceAgentRequest,
  type SyncThreadQuery,
  type ThreadDeliveryState,
  type ThreadDeliveryView,
  type ThreadEpochStart,
  type ThreadGap,
  type ThreadGapReason,
  type ThreadHistoryPage,
  type ThreadPosition,
  type ThreadRecordKind,
  type ThreadRecordView,
  type ThreadSkipReason,
  type ThreadSummaryView,
  type ThreadSyncPage,
  type ThreadSystemView,
  type ThreadsAccountState,
  type ThreadsAgentOperation,
  type ThreadsBindState,
  type ThreadsConnectionState,
  type ThreadsDeleteAccepted,
  type ThreadsDeleteBound,
  type ThreadsErrorCode,
  type ThreadsErrorDetails,
  type ThreadsFeedRow,
  type ThreadsRouteName,
  type ThreadsSnapshot,
} from '../../../../../../../shared/types/relayProtocol';
import type { ConnectorAvailability } from '../../../../../../../shared/types/persistentAgents';
import {
  THREADS_ERROR_CODES as CODE,
  THREADS_IDENTITY_CHANGED_CODE,
  THREADS_ROUTE_NAMES as ROUTE,
  ThreadsTransportError,
  sameThreadsIdentity,
  type ThreadsAvailabilityOptions,
  type ThreadsCallOptions,
  type ThreadsHttpRouteName,
  type ThreadsTransport,
  type ThreadsTransportIdentity,
} from '../../../threadsContract';

// ---- Public types -----------------------------------------------------------------------------------

export interface FakeThreadsRelayOptions {
  origin?: string;
  accountId?: string;
  /** Start of the controllable clock (epoch ms). */
  nowMs?: number;
  quotaBytes?: number;
  /** Deletes answer 'done' and finish at once (default: they stay 'pending' until completeOperations()). */
  completeOperationsImmediately?: boolean;
  /**
   * Replace, disconnect and bind answer 'done' (default). With false they answer 'running' and the agent keeps
   * the operation until completeAgentOperations(): any other operation on that agent meanwhile is refused with
   * operation_in_progress (one operation per agent). The effect itself (the generation, the connection) is
   * applied when the operation is accepted, unless applyAgentOperationsOnComplete. Repair answers synchronously
   * either way.
   */
  completeAgentOperationsImmediately?: boolean;
  /**
   * With completeAgentOperationsImmediately false: a running operation's effect (the generation, the connection,
   * the system record) is applied only by completeAgentOperations(), as the service applies it once the
   * operation's steps are done. Meanwhile the agent shows the operation with its old connection and generation;
   * the 202 answer already names the generation the operation completes with. Default false.
   */
  applyAgentOperationsOnComplete?: boolean;
}

export type FakeThreadsFault =
  /** The request is applied, then the caller gets a network failure (a response lost after commit). */
  | { kind: 'lost_response' }
  /** The caller gets a network failure; nothing is applied. */
  | { kind: 'network' }
  /** The caller gets this protocol error; nothing is applied. */
  | { kind: 'error'; code: ThreadsErrorCode; details?: Record<string, unknown>; retryAfterMs?: number };

export interface FakeThreadsRequest {
  deviceId: string;
  route: ThreadsHttpRouteName;
  /** 'ok', a protocol error code, or the injected fault kind. */
  outcome: string;
}

/** What a vendor reads from its mailbox: one item per delivery handed to it. */
export interface FakeVendorItem {
  envelopeId: string;
  recordId: string;
  threadId: string;
  addressed: boolean;
  record: ThreadRecordView;
}

export interface FakeVendorPostInput {
  body: string;
  links?: string[];
  threadId?: string;
  inReplyTo?: string;
  idempotencyKey?: string;
  /** A report_delivery call instead of send_message. */
  delivery?: RelayDelivery;
  /** The connection generation the vendor's credential belongs to (default: the agent's current one). */
  generation?: number;
}

/** A protocol-1 envelope a connection's mailbox holds (see v1Inbound / v1Outbound). */
export interface FakeV1Envelope {
  id: string;
  body: string;
  links?: string[];
  /** When the envelope was created (epoch ms; default: now). */
  createdAt?: number;
  /** Outbound only: the vendor already picked it up. */
  pickedUp?: boolean;
}

export interface FakeThreadsDoorbellFrame {
  v: 2;
  epoch: number;
  seq: number;
}

/** An opaque copy of the restorable state, and of the restore fences at that point (see restore()). */
export class FakeThreadsCheckpoint {
  /** @internal */
  constructor(readonly state: StoreState, readonly fences: RestoreFences) {}
}

// ---- State ------------------------------------------------------------------------------------------

interface ConnState {
  connectionId: string;
  state: ThreadsConnectionState;
  transport: RelayTransport;
  pairedClient: PairedClient | null;
  pairCalledAt: number | null;
  pairedAt: number | null;
  lastVendorCallAt: number | null;
  lastPickupAt: number | null;
  verifiedAt: number | null;
  bindState: ThreadsBindState;
  deliveryStalled: boolean;
}

interface AgentState {
  agentId: string;
  handle: string;
  name: string;
  vendor: string;
  archived: boolean;
  handleConflict: { requested: string } | null;
  generation: number;
  connection: ConnState | null;
  operation: ThreadsAgentOperation | null;
  createdAt: number;
  changeSeq: number;
  probes: string[];
}

interface MemberState {
  agentId: string;
  /** The position of the member_joined record that made it a member. */
  joinedEpoch: number;
  joinedSeq: number;
  leftSeq: number | null;
}

interface RoundState {
  round: number;
  autoUsed: number;
  paused: boolean;
  /** Whom the round's opener addressed (`all`: every member, whenever it joined). */
  openerAddressed: ThreadRecordView['addressed'];
  /** Agents that stored a message in this round (forwarded or held). */
  posted: string[];
}

interface ThreadState {
  threadId: string;
  isHome: boolean;
  title: string | null;
  archived: boolean;
  deleting: boolean;
  /** The account epoch the thread was created under (the epoch of seqs before any boundary). */
  baseEpoch: number;
  headSeq: number;
  headEpoch: number;
  headAt: number | null;
  epochStarts: ThreadEpochStart[];
  clearedThrough: ThreadPosition | null;
  members: MemberState[];
  readThrough: ThreadPosition | null;
  readChangeSeq: number;
  turnLimit: number;
  round: RoundState;
  held: string[];
  deliveriesHead: number;
  createdAt: number;
  changeSeq: number;
  /** seq -> record (only records this account still holds). */
  records: Map<number, RecordState>;
}

interface RecordState {
  view: ThreadRecordView;
  unreadable: boolean;
}

interface DeliveryState {
  recordId: string;
  agentId: string;
  threadId: string;
  envelopeId: string;
  state: ThreadDeliveryState;
  reason: ThreadSkipReason | null;
  addressed: boolean;
  at: number;
  createdAt: number;
  handedOffAt: number | null;
  changeSeq: number;
}

interface OpRecord {
  route: ThreadsHttpRouteName;
  at: number;
  recordId: string | null;
  response: unknown;
}

interface DeleteOp {
  opId: string;
  bound: ThreadsDeleteBound;
  state: 'pending' | 'done';
  changeSeq: number;
  at: number;
}

interface ConnectionRow {
  connectionId: string;
  active: boolean;
  agentId: string | null;
  transport: RelayTransport;
}

interface StoreState {
  epoch: number;
  changeSeq: number;
  history: HistoryOption;
  historyGeneration: number;
  userDisplayName: string | null;
  quotaBytes: number;
  keptBytes: number;
  accountChangeSeq: number;
  agents: Map<string, AgentState>;
  threads: Map<string, ThreadState>;
  deliveries: Map<string, DeliveryState>;
  ops: Map<string, OpRecord>;
  vendorDedupe: Map<string, { at: number; result: RelayThreadWriteResult }>;
  deletes: Map<string, DeleteOp>;
  deletedRows: Map<string, { opId: string | null; changeSeq: number }>;
  tombstones: Set<string>;
  feedFloor: number;
  connections: Map<string, ConnectionRow>;
  /**
   * The mailbox's removal fences, keyed by memberKey(thread, agent): the position of the member_left record of
   * the agent's latest removal from that thread. No copy at or below it is handed off or served.
   */
  removalFences: Map<string, ThreadPosition>;
}

/** What survives a restore (the service keeps these outside the restorable store, written before answering). */
interface RestoreFences {
  recoveryGeneration: number;
  historyGeneration: number;
  history: HistoryOption;
  tombstones: Set<string>;
  clears: Map<string, ThreadPosition>;
  agentGenerations: Map<string, number>;
}

// ---- Helpers ----------------------------------------------------------------------------------------

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

function b32(n: number, len: number): string {
  let s = '';
  let v = n;
  do {
    s = B32[v % 32] + s;
    v = Math.floor(v / 32);
  } while (v > 0);
  return s.padStart(len, 'a');
}

function hashB32(input: string, len: number): string {
  const bytes = createHash('sha256').update(input).digest();
  let s = '';
  for (let i = 0; s.length < len; i++) s += B32[bytes[i % bytes.length] % 32];
  return s;
}

function jsonBytes(v: unknown): number {
  return Buffer.byteLength(JSON.stringify(v), 'utf8');
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const LIFECYCLE: ReadonlySet<ThreadsRouteName> = new Set<ThreadsRouteName>(THREADS_ROUTES_WITHOUT_ENTITLEMENT);
const WHEN_DISABLED: ReadonlySet<ThreadsRouteName> = new Set<ThreadsRouteName>(THREADS_ROUTES_WHEN_DISABLED);
const FAKE_RETRY_AFTER_S = 5;
const HANDLE_TOKEN_RE = /(?:^|[^A-Za-z0-9_])@([a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?)/g;

function fail<C extends ThreadsErrorCode>(code: C, details?: Partial<ThreadsErrorDetails[C]>): never {
  const retryAfter = details && 'retryAfter' in details ? (details as { retryAfter?: number }).retryAfter : undefined;
  throw ThreadsTransportError.fromCode(code, {
    details, retryAfterMs: typeof retryAfter === 'number' ? retryAfter * 1000 : null,
  });
}

// eslint-disable-next-line no-control-regex
const TITLE_CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** A title the relay takes: a string of at most THREAD_TITLE_MAX_CHARS characters, no control characters. */
function isTitle(v: unknown): v is string {
  return typeof v === 'string' && v.length <= THREAD_TITLE_MAX_CHARS && !TITLE_CONTROL_RE.test(v);
}

function invalid(field: string): never {
  return fail(CODE.invalid_request, { field });
}

function clone<T>(v: T): T {
  return structuredClone(v);
}

function emptyState(quotaBytes: number): StoreState {
  return {
    epoch: 1, changeSeq: 0, history: HISTORY_OPTIONS[0], historyGeneration: 1, userDisplayName: null, quotaBytes,
    keptBytes: 0, accountChangeSeq: 0, agents: new Map(), threads: new Map(), deliveries: new Map(), ops: new Map(),
    vendorDedupe: new Map(), deletes: new Map(), deletedRows: new Map(), tombstones: new Set(), feedFloor: 0,
    connections: new Map(), removalFences: new Map(),
  };
}

// ---- The double -------------------------------------------------------------------------------------

export class FakeThreadsRelay {
  readonly origin: string;
  readonly accountId: string;
  /** The controllable clock (epoch ms). */
  nowMs: number;
  /** Server switches a test drives. */
  threadsEnabled = true;
  entitled = true;
  storeFull = false;
  recovering = false;
  completeOperationsImmediately: boolean;
  completeAgentOperationsImmediately: boolean;
  applyAgentOperationsOnComplete: boolean;
  readonly requests: FakeThreadsRequest[] = [];
  /** The deferred effect of each agent's running operation (applyAgentOperationsOnComplete). */
  private readonly pendingAgentEffects = new Map<string, () => void>();

  private s: StoreState;
  private fences: RestoreFences;
  private readonly faults: Array<{ route?: ThreadsHttpRouteName; deviceId?: string; times: number; fault: FakeThreadsFault }> = [];
  private readonly doorbell = new Set<(f: FakeThreadsDoorbellFrame) => void>();
  private rungAt = 0;
  private deviceCount = 0;
  /** Minted ids are unique for the life of the double: like the service's random ids, a restore never reuses one. */
  private idCounter = 0;
  /** Protocol-1 mailboxes by relay connection id (they live in the connection's own store, not the account's). */
  private readonly v1 = new Map<string, { inbound: FakeV1Envelope[]; outbound: FakeV1Envelope[] }>();

  constructor(opts: FakeThreadsRelayOptions = {}) {
    this.origin = opts.origin ?? 'https://cloud.test';
    this.accountId = opts.accountId ?? 'acct_1';
    this.nowMs = opts.nowMs ?? Date.parse('2026-12-02T12:00:00.000Z');
    this.completeOperationsImmediately = opts.completeOperationsImmediately ?? false;
    this.completeAgentOperationsImmediately = opts.completeAgentOperationsImmediately ?? true;
    this.applyAgentOperationsOnComplete = opts.applyAgentOperationsOnComplete ?? false;
    this.s = emptyState(opts.quotaBytes ?? 1_000_000_000);
    this.fences = {
      recoveryGeneration: 1, historyGeneration: 1, history: this.s.history, tombstones: new Set(), clears: new Map(),
      agentGenerations: new Map(),
    };
  }

  // ---- devices --------------------------------------------------------------------------------------

  /** A device signed in to this account: a ThreadsTransport. */
  device(opts: { deviceId?: string } = {}): FakeThreadsDevice {
    this.deviceCount += 1;
    return new FakeThreadsDevice(this, opts.deviceId ?? `dev_${this.deviceCount}`);
  }

  // ---- clock, switches and test controls ------------------------------------------------------------

  advance(ms: number): void {
    this.nowMs += ms;
  }

  setQuota(bytes: number): void {
    this.s.quotaBytes = bytes;
    this.touchAccount();
    this.ring();
  }

  /** The next matching request(s) fail as given. */
  inject(match: { route?: ThreadsHttpRouteName; deviceId?: string; times?: number }, fault: FakeThreadsFault): void {
    this.faults.push({ route: match.route, deviceId: match.deviceId, times: match.times ?? 1, fault });
  }

  clearFaults(): void {
    this.faults.length = 0;
  }

  onDoorbell(listener: (f: FakeThreadsDoorbellFrame) => void): () => void {
    this.doorbell.add(listener);
    return () => this.doorbell.delete(listener);
  }

  /** A relay connection this account created (POST /bridge/v1/connections), usable to register or replace. */
  createConnection(transport: RelayTransport = 'relay-mcp'): string {
    const id = `c_${b32(++this.idCounter, 26)}`;
    this.s.connections.set(id, { connectionId: id, active: true, agentId: null, transport });
    return id;
  }

  /** A relay connection another double minted (the protocol-1 relay double's POST /connections), known here too. */
  knowConnection(connectionId: string, transport: RelayTransport = 'relay-mcp'): void {
    if (!this.s.connections.has(connectionId)) this.s.connections.set(connectionId, { connectionId, active: true, agentId: null, transport });
  }

  /**
   * The protocol-1 revoke of a connection (POST /bridge/v1/connections/:id/revoke), as the machine that created
   * it calls it: an unbound connection (one never registered, or registered but not yet bound) is revoked; a
   * connection whose bind has begun answers connection_bound, since its lifecycle goes through the agent
   * operations. An unknown connection is not_found.
   */
  v1Revoke(connectionId: string): void {
    const row = this.s.connections.get(connectionId);
    if (!row) fail(CODE.not_found);
    const owner = row.agentId !== null ? this.s.agents.get(row.agentId) ?? null : null;
    if (owner && owner.connection?.connectionId === connectionId && owner.connection.bindState !== 'unbound') {
      fail(CODE.connection_bound, { connectionId });
    }
    row.active = false;
    if (owner && owner.connection?.connectionId === connectionId) {
      owner.connection.state = 'revoked';
      owner.changeSeq = this.bump();
    }
    this.ring();
  }

  /** A vendor message waiting in a connection's protocol-1 mailbox (sent before the connection was bound). */
  v1Inbound(connectionId: string, env: FakeV1Envelope): void {
    this.v1Box(connectionId).inbound.push({ ...env, createdAt: env.createdAt ?? this.nowMs });
  }

  /** An outbound envelope a connection's protocol-1 mailbox still holds (sent by a desktop over protocol 1). */
  v1Outbound(connectionId: string, env: FakeV1Envelope): void {
    const box = this.v1Box(connectionId);
    box.outbound = box.outbound.filter((e) => e.id !== env.id);
    box.outbound.push({ ...env, createdAt: env.createdAt ?? this.nowMs });
  }

  /** What a connection's protocol-1 mailbox holds now (copies). */
  v1Mailbox(connectionId: string): { inbound: FakeV1Envelope[]; outbound: FakeV1Envelope[] } {
    const box = this.v1.get(connectionId);
    return { inbound: clone(box?.inbound ?? []), outbound: clone(box?.outbound ?? []) };
  }

  private v1Box(connectionId: string): { inbound: FakeV1Envelope[]; outbound: FakeV1Envelope[] } {
    let box = this.v1.get(connectionId);
    if (!box) {
      box = { inbound: [], outbound: [] };
      this.v1.set(connectionId, box);
    }
    return box;
  }

  /**
   * The bind's import: the connection's protocol-1 inbound becomes agent records in the home thread
   * (importedFrom = the envelope), every outbound envelope still held becomes a user record whose clientOpId is the
   * envelope id, with one delivery under that envelope id, unless a delivery already holds that envelope id (a
   * re-post of the same send came first). Each expires 7 days after its envelope was created. The imported inbound
   * leaves the mailbox. Idempotent by envelope id.
   */
  private importV1(a: AgentState, connectionId: string): void {
    const box = this.v1.get(connectionId);
    const t = this.s.threads.get(a.agentId);
    if (!box || !t) return;
    const imported = new Set<string>();
    for (const r of t.records.values()) if (r.view.importedFrom !== null) imported.add(r.view.importedFrom);
    for (const env of box.inbound) {
      if (imported.has(env.id)) continue;
      const rec = this.appendRecord(t, {
        kind: 'message', sender: { kind: 'agent', agentId: a.agentId }, addressed: { all: false, agentIds: [] },
        body: env.body, links: [...(env.links ?? [])], clientOpId: null, delivery: null,
        expiresAtCap: (env.createdAt ?? this.nowMs) + THREAD_RECORD_TTL_MS,
      });
      rec.importedFrom = env.id;
    }
    box.inbound = [];
    const held = new Set<string>();
    for (const d of this.s.deliveries.values()) held.add(d.envelopeId);
    for (const env of box.outbound) {
      if (imported.has(env.id)) continue;
      // A delivery already holds this envelope id (a re-post of the same protocol-1 send reached the relay first):
      // that delivery is the one its receipts land on, so the envelope is not imported again.
      if (held.has(env.id)) continue;
      const rec = this.appendRecord(t, {
        kind: 'message', sender: { kind: 'user', agentId: null }, addressed: { all: true, agentIds: [] },
        body: env.body, links: [...(env.links ?? [])], clientOpId: env.id, delivery: null,
        expiresAtCap: (env.createdAt ?? this.nowMs) + THREAD_RECORD_TTL_MS,
      });
      rec.importedFrom = env.id;
      this.createDelivery(rec, a.agentId, true, env.pickedUp ? 'picked_up' : 'on_bridge', env.id);
      this.rememberOp(env.id, ROUTE.postMessage, rec.recordId, { record: clone(rec), duplicate: false });
    }
  }

  /** What the account holds about a relay connection (null when unknown). */
  connectionInfo(connectionId: string): { active: boolean; agentId: string | null } | null {
    const row = this.s.connections.get(connectionId);
    return row ? { active: row.active, agentId: row.agentId } : null;
  }

  /** Finishes every running agent operation (see completeAgentOperationsImmediately), applying a deferred effect. */
  completeAgentOperations(): void {
    for (const a of this.s.agents.values()) {
      if (a.operation === null) continue;
      const effect = this.pendingAgentEffects.get(a.agentId);
      this.pendingAgentEffects.delete(a.agentId);
      effect?.();
      a.operation = null;
      a.changeSeq = this.bump();
      this.fences.agentGenerations.set(a.agentId, Math.max(this.fences.agentGenerations.get(a.agentId) ?? 0, a.generation));
      for (const op of this.s.ops.values()) {
        const r = op.response as AgentOperationAccepted | null;
        if (r && typeof r === 'object' && 'operation' in r && r.agentId === a.agentId) r.state = 'done';
      }
    }
    this.ring();
  }

  /** A stored record's row becomes unreadable (it is kept; pages show an `unreadable` gap). */
  markUnreadable(recordId: string): void {
    const r = this.findRecord(recordId);
    if (!r) throw new Error(`fake threads relay: unknown record ${recordId}`);
    r.rec.unreadable = true;
  }

  /** Finishes every pending delete (the feed then reports 'done'). */
  completeOperations(): void {
    for (const op of this.s.deletes.values()) if (op.state === 'pending') this.finishDelete(op);
    this.ring();
  }

  /** Drops deletion and finished-operation rows at or below the current change_seq: older cursors resync. */
  pruneDeletions(): void {
    this.s.feedFloor = this.s.changeSeq;
    for (const [id, row] of this.s.deletedRows) if (row.changeSeq <= this.s.feedFloor) this.s.deletedRows.delete(id);
    for (const [id, op] of this.s.deletes) {
      if (op.state === 'done' && op.changeSeq <= this.s.feedFloor) this.s.deletes.delete(id);
    }
  }

  /** Retention: erases expired records, expires stale deliveries, forgets old op ids. */
  sweep(): void {
    const now = this.nowMs;
    for (const t of this.s.threads.values()) {
      for (const [seq, r] of t.records) {
        if (r.view.expiresAt !== null && r.view.expiresAt <= now) this.eraseRecord(t, seq);
      }
    }
    for (const d of this.s.deliveries.values()) this.expireIfDue(d);
    for (const [id, op] of this.s.ops) {
      const alive = op.recordId !== null && this.findRecord(op.recordId) !== null;
      if (!alive && op.at + THREAD_DEDUPE_TTL_MS <= now) this.s.ops.delete(id);
    }
    for (const [id, v] of this.s.vendorDedupe) if (v.at + THREAD_DEDUPE_TTL_MS <= now) this.s.vendorDedupe.delete(id);
    this.ring();
  }

  // ---- restore --------------------------------------------------------------------------------------

  /** A copy of the restorable state now (the point a later restore() rolls back to). */
  checkpoint(): FakeThreadsCheckpoint {
    return new FakeThreadsCheckpoint(clone(this.s), clone(this.fences));
  }

  /**
   * A server restore to `cp`, then recovery: the restore fences are re-applied (a delete the checkpoint
   * predates is done again; a higher history generation erases every record; option mirrors that disagree
   * adopt off), each agent's generation becomes the higher of the two plus one, the epoch becomes the new
   * recovery generation, every thread gets the boundary (epoch, head + 1), and non-terminal deliveries go back
   * to queued. With `recovering`, every call answers `recovering` until finishRecovery().
   *
   * With `fencesLost`, the restore fences are rolled back to the checkpoint as well (the store that keeps them
   * was itself restored past a delete): recovery re-applies nothing that came after the checkpoint, and only a
   * desktop re-sending the deletes in its ledger, with their original bounds, erases those records again. The
   * recovery generation is never rolled back.
   */
  restore(cp: FakeThreadsCheckpoint, opts: { recovering?: boolean; fencesLost?: boolean } = {}): void {
    this.s = clone(cp.state);
    if (opts.fencesLost) this.fences = { ...clone(cp.fences), recoveryGeneration: this.fences.recoveryGeneration };
    const f = this.fences;
    f.recoveryGeneration += 1;
    if (f.historyGeneration > this.s.historyGeneration) {
      for (const t of this.s.threads.values()) {
        const head = this.headOf(t);
        if (head) this.raiseCleared(t, head);
      }
      this.s.historyGeneration = f.historyGeneration;
    }
    if (f.history !== this.s.history) {
      this.s.history = HISTORY_OPTIONS[0];
      f.history = this.s.history;
    }
    for (const id of f.tombstones) {
      const t = this.s.threads.get(id);
      if (t) this.removeThread(t, null);
      this.s.tombstones.add(id);
    }
    for (const [id, bound] of f.clears) {
      const t = this.s.threads.get(id);
      if (t) this.raiseCleared(t, bound);
    }
    for (const a of this.s.agents.values()) {
      const g = Math.max(a.generation, f.agentGenerations.get(a.agentId) ?? 0) + 1;
      a.generation = g;
      f.agentGenerations.set(a.agentId, g);
      a.changeSeq = this.bump();
    }
    this.s.epoch = f.recoveryGeneration;
    for (const t of this.s.threads.values()) {
      t.epochStarts.push({ epoch: this.s.epoch, firstSeq: t.headSeq + 1 });
      t.changeSeq = this.bump();
    }
    for (const d of this.s.deliveries.values()) {
      if (d.state === 'on_bridge') this.moveDelivery(d, 'queued', null, true);
    }
    this.touchAccount();
    this.recovering = opts.recovering ?? false;
    this.ring();
  }

  finishRecovery(): void {
    this.recovering = false;
  }

  // ---- deliveries and vendors -----------------------------------------------------------------------

  /**
   * Hand-off: every queued delivery goes to its member's current connection once that connection is bound
   * (on_bridge); a member with no connection is skipped (disconnected), an archived one is skipped (archived).
   * A delivery past its deadline expires instead, and the mailbox refuses one a removal fence covers (skipped,
   * removed). Nothing moves while threads are switched off.
   */
  handOff(agentId?: string): void {
    if (!this.threadsEnabled) return;
    for (const d of this.sortedDeliveries()) {
      if (d.state !== 'queued' || (agentId !== undefined && d.agentId !== agentId)) continue;
      if (this.expireIfDue(d)) continue;
      const a = this.s.agents.get(d.agentId);
      if (!a || a.archived) {
        this.moveDelivery(d, 'skipped', 'archived');
      } else if (a.connection === null || a.connection.state === 'revoked') {
        this.moveDelivery(d, 'skipped', 'disconnected');
      } else if (a.connection.bindState === 'bound') {
        if (this.fencedByRemoval(d)) {
          this.moveDelivery(d, 'skipped', 'removed');
        } else {
          d.handedOffAt = this.nowMs;
          this.moveDelivery(d, 'on_bridge', null);
        }
      }
    }
    this.ring();
  }

  /**
   * The vendor reads its mailbox: hand-off, then every copy on its connection is picked up (and probes verify).
   * Admission is checked on every read, whatever the sweep has done: a copy past its deadline expires, and one a
   * removal fence covers is skipped (removed); neither is served.
   */
  vendorRead(agentId: string): FakeVendorItem[] {
    this.handOff(agentId);
    const a = this.agent(agentId);
    const items: FakeVendorItem[] = [];
    for (const d of this.sortedDeliveries()) {
      if (d.agentId !== agentId || d.state !== 'on_bridge') continue;
      if (this.expireIfDue(d)) continue;
      if (this.fencedByRemoval(d)) {
        this.moveDelivery(d, 'skipped', 'removed');
        continue;
      }
      const found = this.findRecord(d.recordId);
      if (!found || !this.isReadable(found.thread, found.rec)) continue;
      this.moveDelivery(d, 'picked_up', null);
      items.push({ envelopeId: d.envelopeId, recordId: d.recordId, threadId: d.threadId, addressed: d.addressed, record: clone(found.rec.view) });
    }
    if (a.connection) {
      a.connection.lastVendorCallAt = this.nowMs;
      if (items.length > 0 || a.probes.length > 0) a.connection.lastPickupAt = this.nowMs;
      if (a.probes.length > 0) {
        a.probes = [];
        a.connection.verifiedAt = this.nowMs;
        a.connection.state = 'verified';
      }
      a.changeSeq = this.bump();
    }
    this.ring();
    return items;
  }

  /**
   * Moves one delivery to `state` if that is a forward move (a late or out-of-order report never moves a
   * delivery back). Returns whether it moved.
   */
  setDeliveryState(recordId: string, agentId: string, state: ThreadDeliveryState, reason: ThreadSkipReason | null = null): boolean {
    const d = this.s.deliveries.get(deliveryKey(recordId, agentId));
    if (!d) throw new Error(`fake threads relay: no delivery ${recordId} -> ${agentId}`);
    const moved = this.moveDelivery(d, state, reason);
    this.ring();
    return moved;
  }

  /** Patches an agent's connection summary (pairing facts and the like) as the mailbox would report them. */
  patchConnection(agentId: string, patch: Partial<Omit<ConnState, 'connectionId'>>): void {
    const a = this.agent(agentId);
    if (!a.connection) throw new Error('fake threads relay: agent has no connection');
    Object.assign(a.connection, patch);
    a.changeSeq = this.bump();
    this.ring();
  }

  /** send_message / report_delivery from the agent's vendor (thread resolution, idempotency, turn budget). */
  vendorPost(agentId: string, input: FakeVendorPostInput): RelayThreadWriteResult {
    if (this.recovering) fail(CODE.recovering, { retryAfter: FAKE_RETRY_AFTER_S });
    if (!this.threadsEnabled) fail(CODE.unavailable, { retryAfter: FAKE_RETRY_AFTER_S });
    const a = this.s.agents.get(agentId);
    if (!a || a.connection === null || a.connection.state === 'revoked'
      || (input.generation !== undefined && input.generation !== a.generation)) {
      fail(CODE.unauthorized);
    }
    const dedupeKey = input.idempotencyKey !== undefined ? `${agentId}|${input.idempotencyKey}` : null;
    if (dedupeKey) {
      const prior = this.s.vendorDedupe.get(dedupeKey);
      if (prior) return { ...clone(prior.result), duplicate: true };
    }
    const links = input.links ?? [];
    if (threadMessageBytes(input.body, links) > THREAD_MESSAGE_MAX_BYTES) fail(CODE.message_too_large, { max: THREAD_MESSAGE_MAX_BYTES });
    const { thread, viaFallback } = this.resolveVendorThread(a, input);
    if (this.storeFull) fail(CODE.store_full);
    const others = this.currentMembers(thread).filter((m) => m !== agentId);
    const addressed = this.mentionedMembers(thread, input.body, agentId);
    const decision = this.budgetFor(thread, agentId, others.length);
    const rec = this.appendRecord(thread, {
      kind: input.delivery ? 'delivery_report' : 'message', sender: { kind: 'agent', agentId },
      addressed: { all: false, agentIds: addressed }, body: input.body, links, clientOpId: null,
      delivery: input.delivery ?? null,
    });
    for (const m of others) {
      this.createDelivery(rec, m, addressed.includes(m), decision === 'hold' ? 'held' : 'queued');
    }
    if (decision === 'hold') thread.held.push(rec.recordId);
    a.connection!.lastVendorCallAt = this.nowMs;
    a.changeSeq = this.bump();
    const inOtherThreads = [...this.s.threads.values()].some((t) => !t.isHome && this.currentMembers(t).includes(agentId));
    const storedInHome = thread.isHome && viaFallback && inOtherThreads;
    const result: RelayThreadWriteResult = {
      message_id: rec.recordId, thread_id: thread.threadId, stored_in_home_thread: storedInHome,
      ...(storedInHome ? { note: 'Stored in your private thread; pass thread_id to answer in a group.' } : {}),
      duplicate: false,
    };
    if (dedupeKey) this.s.vendorDedupe.set(dedupeKey, { at: this.nowMs, result: clone(result) });
    this.ring();
    return result;
  }

  // ---- inspection -----------------------------------------------------------------------------------

  get epoch(): number {
    return this.s.epoch;
  }

  get changeSeq(): number {
    return this.s.changeSeq;
  }

  /** Every record this account still holds in the thread (expired ones included until swept), by seq. */
  records(threadId: string): ThreadRecordView[] {
    const t = this.s.threads.get(threadId);
    if (!t) return [];
    return [...t.records.values()].sort((x, y) => x.view.seq - y.view.seq).map((r) => clone(r.view));
  }

  deliveries(recordId: string): ThreadDeliveryView[] {
    return this.sortedDeliveries().filter((d) => d.recordId === recordId).map((d) => this.deliveryView(d));
  }

  summary(threadId: string): ThreadSummaryView | null {
    const t = this.s.threads.get(threadId);
    return t ? this.summaryOf(t) : null;
  }

  accountState(): ThreadsAccountState {
    return this.accountView();
  }

  // ================================================================================================
  // Route handlers (called by FakeThreadsDevice through handle()).
  // ================================================================================================

  /** @internal Admission, fault injection and the request log around one route call. */
  handle<T>(deviceId: string, route: ThreadsHttpRouteName, body: unknown, run: () => T): Promise<T> {
    const log = (outcome: string): void => {
      this.requests.push({ deviceId, route, outcome });
    };
    const idx = this.faults.findIndex((f) => (f.route === undefined || f.route === route)
      && (f.deviceId === undefined || f.deviceId === deviceId));
    let lost = false;
    if (idx !== -1) {
      const entry = this.faults[idx];
      entry.times -= 1;
      if (entry.times <= 0) this.faults.splice(idx, 1);
      const fault = entry.fault;
      if (fault.kind === 'network') {
        log(fault.kind);
        return Promise.reject(new ThreadsTransportError({ kind: 'network', code: 'network', maybeReachedServer: false }));
      }
      if (fault.kind === 'error') {
        log(fault.code);
        return Promise.reject(ThreadsTransportError.fromCode(fault.code, {
          details: fault.details as Partial<ThreadsErrorDetails[ThreadsErrorCode]> | undefined,
          retryAfterMs: fault.retryAfterMs ?? null,
        }));
      }
      lost = true;
    }
    try {
      if (this.recovering) fail(CODE.recovering, { retryAfter: FAKE_RETRY_AFTER_S });
      const lifecycle = LIFECYCLE.has(route) && (route !== ROUTE.putSettings || isSettingsSwitchOff(body));
      const whenDisabled = WHEN_DISABLED.has(route) && (route !== ROUTE.putSettings || isSettingsSwitchOff(body));
      if (!lifecycle && !this.entitled) fail(CODE.not_entitled, { required: 'bridge' });
      if (!whenDisabled && !this.threadsEnabled) fail(CODE.threads_disabled);
      const out = clone(run());
      this.ring();
      if (lost) {
        log('lost_response');
        return Promise.reject(new ThreadsTransportError({ kind: 'network', code: 'network', maybeReachedServer: true }));
      }
      log('ok');
      return Promise.resolve(out);
    } catch (e) {
      this.ring();
      if (e instanceof ThreadsTransportError) {
        log(e.code);
        return Promise.reject(e);
      }
      log('unexpected');
      return Promise.reject(e);
    }
  }

  /** @internal */ getState(): ThreadsAccountState {
    return this.accountView();
  }

  /** @internal */ putSettings(body: PutSettingsRequest): ThreadsAccountState {
    if (!isClientOpId(body.clientOpId)) invalid('clientOpId');
    if (body.history !== undefined) {
      if (!(HISTORY_OPTIONS as readonly string[]).includes(body.history)) invalid('history');
      this.s.history = body.history;
      this.fences.history = body.history;
    }
    if (body.userDisplayName !== undefined) {
      if (body.userDisplayName !== null && (typeof body.userDisplayName !== 'string' || body.userDisplayName.length > AGENT_NAME_MAX_CHARS)) {
        invalid('userDisplayName');
      }
      this.s.userDisplayName = body.userDisplayName;
    }
    this.touchAccount();
    return this.accountView();
  }

  /** @internal */ deleteHistory(q: DeleteHistoryQuery): ThreadsDeleteAccepted {
    if (!isOpId(q.opId)) invalid('opId');
    const prior = this.s.deletes.get(q.opId);
    if (prior) return { opId: prior.opId, bound: clone(prior.bound), state: prior.state, repeat: true };
    this.assertNoConflictingDelete('history');
    let generation: number;
    if (q.historyGeneration !== undefined) {
      if (!isCount(q.historyGeneration)) invalid('historyGeneration');
      generation = q.historyGeneration;
      if (generation > this.s.historyGeneration) {
        // Re-sent after a restore that predates the delete: everything written before this epoch predates it.
        for (const t of this.s.threads.values()) {
          const bound = this.lastPositionBefore(t, this.s.epoch);
          if (bound) this.raiseCleared(t, bound);
        }
        this.s.historyGeneration = generation;
      }
    } else {
      generation = this.s.historyGeneration + 1;
      for (const t of this.s.threads.values()) {
        const head = this.headOf(t);
        if (head) this.raiseCleared(t, { epoch: this.s.epoch, seq: head.seq });
      }
      this.s.historyGeneration = generation;
    }
    this.fences.historyGeneration = Math.max(this.fences.historyGeneration, generation);
    this.touchAccount();
    return this.acceptDelete(q.opId, { kind: 'delete_history', historyGeneration: generation });
  }

  /** @internal */ getSnapshot(): ThreadsSnapshot {
    return {
      epoch: this.s.epoch,
      cursor: encodeFeedCursor({ epoch: this.s.epoch, changeSeq: this.s.changeSeq }),
      account: this.accountView(),
      agents: [...this.s.agents.values()].map((a) => this.agentView(a)),
      threads: [...this.s.threads.values()].map((t) => this.summaryOf(t)),
      deletedThreadIds: [...this.s.tombstones],
    };
  }

  /** @internal */ getEvents(q: GetEventsQuery): GetEventsResponse {
    const c = decodeFeedCursor(q.cursor);
    if (!c) invalid('cursor');
    if (q.limit !== undefined && (!isCount(q.limit) || q.limit < 1)) invalid('limit');
    if (c.epoch !== this.s.epoch) return { reset: true, epoch: this.s.epoch };
    if (c.changeSeq < this.s.feedFloor) return { resync: true };
    const limit = Math.min(q.limit ?? THREADS_FEED_DEFAULT_LIMIT, THREADS_FEED_MAX_LIMIT);
    const all = this.feedRows().filter((r) => r.changeSeq > c.changeSeq).sort((x, y) => x.changeSeq - y.changeSeq);
    const rows: ThreadsFeedRow[] = [];
    let bytes = 0;
    for (const r of all) {
      const size = jsonBytes(r);
      if (rows.length >= limit || (rows.length > 0 && bytes + size > THREADS_PAGE_MAX_BYTES)) break;
      rows.push(r);
      bytes += size;
    }
    const last = rows.length > 0 ? rows[rows.length - 1].changeSeq : c.changeSeq;
    return { cursor: encodeFeedCursor({ epoch: this.s.epoch, changeSeq: last }), more: rows.length < all.length, rows };
  }

  /** @internal */ createThread(body: CreateThreadRequest): ThreadSummaryView {
    if (!isGroupThreadId(body.threadId)) invalid('threadId');
    if (!isClientOpId(body.clientOpId)) invalid('clientOpId');
    if (this.s.tombstones.has(body.threadId)) fail(CODE.thread_deleted, { threadId: body.threadId });
    const existing = this.s.threads.get(body.threadId);
    const prior = this.priorOp(body.clientOpId, ROUTE.createThread);
    if (prior || existing) {
      if (!existing) fail(CODE.thread_deleted, { threadId: body.threadId });
      return this.summaryOf(existing);
    }
    this.expect(body);
    if (!isTitle(body.title)) invalid('title');
    const members = body.memberAgentIds;
    if (!Array.isArray(members) || members.length === 0 || new Set(members).size !== members.length) {
      invalid('memberAgentIds');
    }
    for (const m of members) {
      const agent = this.s.agents.get(m);
      if (!agent || agent.archived) fail(CODE.agent_unavailable, { agentId: m });
    }
    if (members.length > THREAD_MEMBERS_MAX) fail(CODE.member_limit, { max: THREAD_MEMBERS_MAX });
    if (this.s.threads.size >= THREADS_PER_ACCOUNT_MAX) fail(CODE.thread_limit, { max: THREADS_PER_ACCOUNT_MAX });
    const turnLimit = this.turnLimitOf(body.turnLimit) ?? TURN_LIMIT_DEFAULT;
    if (this.storeFull) fail(CODE.store_full);
    // Membership changes only by records: each initial member joins by its own member_joined record (sharing
    // nothing, carrying the create's clientOpId), so a new group arrives with one system record per member before
    // its first message and every member's join position is that record's.
    const t = this.newThread(body.threadId, false, body.title, [], turnLimit);
    const joins = members.map((m) => this.joinMember(t, m, 0, body.clientOpId));
    this.rememberOp(body.clientOpId, ROUTE.createThread, joins[0]?.recordId ?? null, null);
    return this.summaryOf(t);
  }

  /** @internal */ patchThread(threadId: string, body: PatchThreadRequest): ThreadSummaryView {
    const t = this.threadForRead(threadId);
    if (!isClientOpId(body.clientOpId)) invalid('clientOpId');
    // As the relay: the thread must take changes before a repeat is answered (a thread being deleted refuses it).
    if (t.deleting) fail(CODE.thread_deleting, { threadId });
    if (this.priorOp(body.clientOpId, ROUTE.patchThread)) return this.summaryOf(t);
    this.admitWrite(t, { allowArchived: true });
    this.expect(body);
    if (body.title !== undefined) {
      if (t.isHome) fail(CODE.home_thread, { threadId });
      if (!isTitle(body.title)) invalid('title');
    }
    if (body.archived !== undefined && typeof body.archived !== 'boolean') invalid('archived');
    const turnLimit = this.turnLimitOf(body.turnLimit);
    if (body.title !== undefined) t.title = body.title;
    if (body.archived !== undefined) t.archived = body.archived;
    if (turnLimit !== null) t.turnLimit = turnLimit;
    t.changeSeq = this.bump();
    this.rememberOp(body.clientOpId, ROUTE.patchThread, null, null);
    return this.summaryOf(t);
  }

  /** @internal */ deleteThread(threadId: string, q: DeleteThreadQuery): ThreadsDeleteAccepted {
    if (!isThreadId(threadId)) invalid('threadId');
    if (!isOpId(q.opId)) invalid('opId');
    const prior = this.s.deletes.get(q.opId);
    if (prior) return { opId: prior.opId, bound: clone(prior.bound), state: prior.state, repeat: true };
    if ((q.throughEpoch === undefined) !== (q.throughSeq === undefined)) invalid(q.throughEpoch === undefined ? 'throughEpoch' : 'throughSeq');
    const given = q.throughEpoch !== undefined && q.throughSeq !== undefined ? { epoch: q.throughEpoch, seq: q.throughSeq } : null;
    if (given && (!isCount(given.epoch) || !isCount(given.seq))) invalid('throughSeq');
    const isHome = !isGroupThreadId(threadId);
    const kind = isHome ? 'clear_thread' : 'delete_thread';
    if (this.s.tombstones.has(threadId)) {
      if (!given) fail(CODE.thread_deleted, { threadId });
      // Already gone: nothing above or below the bound remains.
      return this.acceptDelete(q.opId, { kind, threadId, through: given }, true);
    }
    const t = this.s.threads.get(threadId);
    if (!t) fail(CODE.thread_not_found, { threadId });
    this.assertNoConflictingDelete({ threadId, homeAgentId: isHome ? threadId : null });
    if (given && (given.epoch > this.s.epoch || (given.epoch === this.s.epoch && given.seq > t.headSeq))) invalid('throughSeq');
    const through = given ?? { epoch: this.s.epoch, seq: t.headSeq };
    if (kind === 'clear_thread') {
      this.raiseCleared(t, through);
      this.fences.clears.set(threadId, maxWriteOrder(this.fences.clears.get(threadId) ?? null, through)!);
      return this.acceptDelete(q.opId, { kind, threadId, through });
    }
    // A group thread: marked deleting now (appends refused), erased and tombstoned when the operation finishes.
    t.deleting = true;
    t.changeSeq = this.bump();
    this.skipThreadDeliveries(t, through, 'deleted');
    if (this.coversHead(t, through)) this.fences.tombstones.add(threadId);
    else this.fences.clears.set(threadId, maxWriteOrder(this.fences.clears.get(threadId) ?? null, through)!);
    return this.acceptDelete(q.opId, { kind, threadId, through });
  }

  /** @internal */ addMember(threadId: string, body: AddMemberRequest): MembershipResponse {
    const t = this.threadForRead(threadId);
    if (!isClientOpId(body.clientOpId)) invalid('clientOpId');
    const prior = this.priorOp(body.clientOpId, ROUTE.addMember);
    if (prior) return this.membershipRepeat(t, prior);
    this.admitWrite(t);
    if (t.isHome) fail(CODE.home_thread, { threadId });
    this.expect(body);
    const member = this.s.agents.get(body.agentId);
    if (!member || member.archived) fail(CODE.agent_unavailable, { agentId: body.agentId });
    if (!(SHARE_LAST_OPTIONS as readonly number[]).includes(body.shareLast)) invalid('shareLast');
    const current = this.currentMembers(t);
    if (current.includes(body.agentId)) fail(CODE.already_member, { agentId: body.agentId });
    if (current.length >= THREAD_MEMBERS_MAX) fail(CODE.member_limit, { max: THREAD_MEMBERS_MAX });
    if (this.storeFull) fail(CODE.store_full);
    const rec = this.joinMember(t, body.agentId, body.shareLast, body.clientOpId);
    if (body.shareLast > 0) this.joinDigest(t, body.agentId, body.shareLast, body.clientOpId);
    t.changeSeq = this.bump();
    const response: MembershipResponse = { thread: this.summaryOf(t), record: clone(rec), duplicate: false };
    this.rememberOp(body.clientOpId, ROUTE.addMember, rec.recordId, response);
    return response;
  }

  /** @internal */ removeMember(threadId: string, q: RemoveMemberQuery): MembershipResponse {
    const t = this.threadForRead(threadId);
    if (!isClientOpId(q.clientOpId)) invalid('clientOpId');
    const prior = this.priorOp(q.clientOpId, ROUTE.removeMember);
    if (prior) return this.membershipRepeat(t, prior);
    this.admitWrite(t, { allowArchived: true });
    this.expect(q);
    if (t.isHome) fail(CODE.home_thread, { threadId });
    const current = this.currentMembers(t);
    if (!current.includes(q.agentId)) fail(CODE.not_member, { agentId: q.agentId });
    if (current.length <= 1) fail(CODE.last_member, { agentId: q.agentId });
    const rec = this.appendSystem(t, { code: 'member_left', agentId: q.agentId }, q.clientOpId);
    const m = t.members.find((x) => x.agentId === q.agentId && x.leftSeq === null);
    if (m) m.leftSeq = rec.seq;
    // Withdraw from the member's mailbox through the remove record: copies already handed off are never served.
    const key = memberKey(threadId, q.agentId);
    this.s.removalFences.set(key, maxWriteOrder(this.s.removalFences.get(key) ?? null, { epoch: rec.epoch, seq: rec.seq })!);
    for (const d of this.sortedDeliveries()) {
      if (d.threadId === threadId && d.agentId === q.agentId && (d.state === 'queued' || d.state === 'held')) {
        this.moveDelivery(d, 'skipped', 'removed');
      }
    }
    t.changeSeq = this.bump();
    const response: MembershipResponse = { thread: this.summaryOf(t), record: clone(rec), duplicate: false };
    this.rememberOp(q.clientOpId, ROUTE.removeMember, rec.recordId, response);
    return response;
  }

  /** @internal */ postMessage(threadId: string, body: PostMessageRequest): PostMessageResponse {
    const t = this.threadForRead(threadId);
    if (!isClientOpId(body.clientOpId)) invalid('clientOpId');
    const prior = this.priorOp(body.clientOpId, ROUTE.postMessage);
    if (prior) return this.servedRepeat(prior);
    this.admitWrite(t);
    this.expect(body);
    const links = this.checkContent(body.body, body.links);
    const current = this.currentMembers(t);
    this.checkMentions(body.mentions, current);
    if (this.storeFull) fail(CODE.store_full);
    const all = body.mentions.length === 0;
    this.openRound(t, 'held', { all, agentIds: all ? [] : [...body.mentions] });
    const rec = this.appendRecord(t, {
      kind: 'message', sender: { kind: 'user', agentId: null }, addressed: { all, agentIds: all ? [] : [...body.mentions] },
      body: body.body, links, clientOpId: body.clientOpId, delivery: null,
    });
    for (const m of current) {
      const envelopeId = t.isHome ? body.clientOpId : undefined;
      this.createDelivery(rec, m, all || body.mentions.includes(m), 'queued', envelopeId);
    }
    const response: PostMessageResponse = { record: clone(rec), duplicate: false };
    this.rememberOp(body.clientOpId, ROUTE.postMessage, rec.recordId, response);
    return response;
  }

  /** @internal */ getMessages(threadId: string, q: GetMessagesQuery): ThreadHistoryPage {
    const t = this.threadForRead(threadId);
    if (q.beforeSeq !== undefined && !isCount(q.beforeSeq)) invalid('beforeSeq');
    const limit = this.pageLimit(q.limit);
    const top = q.beforeSeq !== undefined ? Math.min(q.beforeSeq - 1, t.headSeq) : t.headSeq;
    const records: ThreadRecordView[] = [];
    const missing: Array<{ seq: number; reason: ThreadGapReason }> = [];
    let bytes = 0;
    let lowest = top + 1;
    for (let seq = top; seq >= 1; seq--) {
      const r = t.records.get(seq);
      if (r && this.isReadable(t, r)) {
        const size = jsonBytes(r.view);
        if (records.length > 0 && bytes + size > THREADS_PAGE_MAX_BYTES) break;
        records.push(clone(r.view));
        bytes += size;
        lowest = seq;
        if (records.length >= limit) break;
      } else {
        missing.push({ seq, reason: this.gapReason(t, seq) });
        lowest = seq;
      }
    }
    records.reverse();
    return { threadId, epoch: this.s.epoch, records, gaps: toGaps(missing), more: lowest > 1, nextBeforeSeq: lowest > 1 ? lowest : null };
  }

  /** @internal */ syncThread(threadId: string, q: SyncThreadQuery): ThreadSyncPage {
    const t = this.threadForRead(threadId);
    if (!isCount(q.afterSeq)) invalid('afterSeq');
    if (!isCount(q.deliveriesSince)) invalid('deliveriesSince');
    const limit = this.pageLimit(q.limit);
    const records: ThreadRecordView[] = [];
    const missing: Array<{ seq: number; reason: ThreadGapReason }> = [];
    let bytes = 0;
    let through = q.afterSeq;
    for (let seq = q.afterSeq + 1; seq <= t.headSeq; seq++) {
      const r = t.records.get(seq);
      if (r && this.isReadable(t, r)) {
        const size = jsonBytes(r.view);
        if (records.length >= limit || (records.length > 0 && bytes + size > THREADS_PAGE_MAX_BYTES)) break;
        records.push(clone(r.view));
        bytes += size;
      } else {
        missing.push({ seq, reason: this.gapReason(t, seq) });
      }
      through = seq;
    }
    const changed = this.sortedDeliveries((x, y) => x.changeSeq - y.changeSeq)
      .filter((d) => d.threadId === threadId && d.changeSeq > q.deliveriesSince);
    const deliveries = changed.slice(0, THREADS_PAGE_MAX_LIMIT);
    const cut = deliveries.length < changed.length;
    const lastRead = deliveries.length > 0 ? deliveries[deliveries.length - 1].changeSeq : q.deliveriesSince;
    // Every changed delivery was read: the page reaches deliveriesHead even when the rows that took the last
    // change_seqs were erased with their records (a clear, a delete, retention).
    const deliveriesThrough = cut ? lastRead : Math.max(lastRead, t.deliveriesHead);
    return {
      threadId, epoch: this.s.epoch, records, gaps: toGaps(missing),
      deliveries: deliveries.map((d) => this.deliveryView(d)),
      recordsThroughSeq: through, deliveriesThrough, head: this.headOf(t), deliveriesHead: t.deliveriesHead,
      more: through < t.headSeq || deliveries.length < changed.length,
    };
  }

  /** @internal */ markRead(threadId: string, body: MarkReadRequest): MarkReadResponse {
    const t = this.threadForRead(threadId);
    if (!isCount(body.epoch) || !isCount(body.seq)) invalid('seq');
    const head = this.headOf(t);
    let pos: ThreadPosition = { epoch: body.epoch, seq: body.seq };
    if (head === null) pos = { epoch: this.s.epoch, seq: 0 };
    else if (compareWriteOrder(pos, head) > 0) pos = head;
    const next = maxWriteOrder(t.readThrough, pos)!;
    if (t.readThrough === null || compareWriteOrder(next, t.readThrough) !== 0) {
      t.readThrough = next;
      t.readChangeSeq = this.bump();
    }
    return { readThrough: clone(t.readThrough!), unread: this.unreadOf(t) };
  }

  /** @internal */ continueRound(threadId: string, body: ContinueRequest): ContinueResponse {
    const t = this.threadForRead(threadId);
    if (!isClientOpId(body.clientOpId)) invalid('clientOpId');
    const prior = this.priorOp(body.clientOpId, ROUTE.continueRound);
    if (prior) return { ...(prior.response as ContinueResponse), round: this.roundView(t), duplicate: true };
    this.admitWrite(t);
    this.expect(body);
    if (body.expectRound !== t.round.round) fail(CODE.stale_round, { round: t.round.round });
    if (this.storeFull) fail(CODE.store_full);
    const digests = this.openRound(t, 'continue', { all: true, agentIds: [] }, body.clientOpId);
    t.changeSeq = this.bump();
    const response: ContinueResponse = { round: this.roundView(t), digests: clone(digests), duplicate: false };
    this.rememberOp(body.clientOpId, ROUTE.continueRound, digests[0]?.recordId ?? null, response);
    return response;
  }

  /** @internal */ moveRecord(threadId: string, body: MoveRecordRequest): MoveRecordResponse {
    const t = this.threadForRead(threadId);
    if (!isClientOpId(body.clientOpId)) invalid('clientOpId');
    const prior = this.priorOp(body.clientOpId, ROUTE.moveRecord);
    if (prior) return this.servedRepeat(prior);
    this.admitWrite(t);
    if (t.isHome) fail(CODE.home_thread, { threadId });
    this.expect(body);
    const src = this.findRecord(body.sourceRecordId);
    const agentId = src?.rec.view.sender.agentId ?? null;
    if (!src || !src.thread.isHome || src.rec.view.sender.kind !== 'agent' || src.rec.view.kind === 'system'
      || agentId !== src.thread.threadId || !this.isReadable(src.thread, src.rec)) {
      fail(CODE.move_source_invalid, { recordId: body.sourceRecordId });
    }
    const current = this.currentMembers(t);
    if (!current.includes(agentId!)) fail(CODE.not_member, { agentId: agentId! });
    this.checkMentions(body.mentions, current);
    if (this.storeFull) fail(CODE.store_full);
    this.openRound(t, 'held', { all: false, agentIds: [...body.mentions] });
    const source = src.rec.view;
    const rec = this.appendRecord(t, {
      kind: source.kind, sender: { kind: 'agent', agentId: agentId! }, addressed: { all: false, agentIds: [...body.mentions] },
      body: source.body, links: [...source.links], clientOpId: body.clientOpId, delivery: source.delivery,
      moved: { by: 'user', sourceRecordId: source.recordId, sourceThreadId: src.thread.threadId },
    });
    for (const m of current) if (m !== agentId) this.createDelivery(rec, m, body.mentions.includes(m), 'queued');
    // The source record stays where it is; nothing is written to the home thread.
    const response: MoveRecordResponse = { record: clone(rec), duplicate: false };
    this.rememberOp(body.clientOpId, ROUTE.moveRecord, rec.recordId, response);
    return response;
  }

  /** @internal */ registerAgent(body: RegisterAgentRequest): RegisterAgentResponse {
    if (!isAgentId(body.agentId)) invalid('agentId');
    if (!isClientOpId(body.clientOpId)) invalid('clientOpId');
    const prior = this.priorOp(body.clientOpId, ROUTE.registerAgent);
    const existing = this.s.agents.get(body.agentId);
    if (prior || existing) {
      if (!existing) invalid('agentId');
      return { agent: this.agentView(existing), homeThread: this.summaryOf(this.s.threads.get(existing.agentId)!), duplicate: true };
    }
    if (!isAgentHandle(body.handle)) invalid('handle');
    if (typeof body.name !== 'string' || body.name.length > AGENT_NAME_MAX_CHARS) invalid('name');
    if (typeof body.vendor !== 'string' || body.vendor.length > AGENT_VENDOR_MAX_CHARS) invalid('vendor');
    const conn = this.s.connections.get(body.connectionId);
    if (!conn || !conn.active || conn.agentId !== null) fail(CODE.connection_unavailable, { connectionId: body.connectionId });
    let handle = body.handle;
    let handleConflict: { requested: string } | null = null;
    while (this.handleTaken(handle, body.agentId)) {
      handle = provisionalHandle(body.handle, (++this.idCounter % 0x10000).toString(16).padStart(4, '0'));
      handleConflict = { requested: body.handle };
    }
    conn.agentId = body.agentId;
    const a: AgentState = {
      agentId: body.agentId, handle, name: body.name, vendor: body.vendor, archived: false, handleConflict, generation: 1,
      connection: this.newConnState(conn), operation: null, createdAt: this.nowMs, changeSeq: this.bump(), probes: [],
    };
    this.s.agents.set(a.agentId, a);
    this.fences.agentGenerations.set(a.agentId, a.generation);
    // As the service does, the home thread starts with its agent's member_joined record (seq 1, sharing nothing,
    // carrying the registration's clientOpId): the first message of a home thread is at seq 2.
    const home = this.newThread(a.agentId, true, null, [], TURN_LIMIT_DEFAULT);
    this.joinMember(home, a.agentId, 0, body.clientOpId);
    this.rememberOp(body.clientOpId, ROUTE.registerAgent, null, null);
    return { agent: this.agentView(a), homeThread: this.summaryOf(home), duplicate: false };
  }

  /** @internal */ patchAgent(agentId: string, body: PatchAgentRequest): DirectoryAgentView {
    const a = this.s.agents.get(agentId);
    if (!a) fail(CODE.not_found);
    if (!isClientOpId(body.clientOpId)) invalid('clientOpId');
    if (this.priorOp(body.clientOpId, ROUTE.patchAgent)) return this.agentView(a);
    if (body.handle !== undefined) {
      if (!isAgentHandle(body.handle)) invalid('handle');
      if (this.handleTaken(body.handle, agentId)) fail(CODE.handle_taken, { handle: body.handle });
    }
    if (body.name !== undefined && (typeof body.name !== 'string' || body.name.length > AGENT_NAME_MAX_CHARS)) invalid('name');
    if (body.archived !== undefined && typeof body.archived !== 'boolean') invalid('archived');
    if (body.handle !== undefined) {
      a.handle = body.handle;
      a.handleConflict = null;
    }
    if (body.name !== undefined) a.name = body.name;
    if (body.archived !== undefined) a.archived = body.archived;
    a.changeSeq = this.bump();
    this.rememberOp(body.clientOpId, ROUTE.patchAgent, null, null);
    return this.agentView(a);
  }

  /** @internal */ replaceAgent(agentId: string, body: ReplaceAgentRequest): AgentOperationAccepted {
    return this.agentOperation(agentId, body, ROUTE.replaceAgent, 'replace', true, (a) => {
      const next = this.s.connections.get(body.newConnectionId);
      if (!next || !next.active || next.agentId !== null || next.connectionId === a.connection?.connectionId) {
        fail(CODE.connection_unavailable, { connectionId: body.newConnectionId });
      }
      // A live current connection not bound yet still holds protocol-1 content the store never imported: refused,
      // naming the CURRENT connection, so the desktop binds it first (as the relay does).
      if (a.connection && a.connection.state !== 'revoked' && a.connection.bindState !== 'bound') {
        fail(CODE.connection_unavailable, { connectionId: a.connection.connectionId, reason: 'unknown' });
      }
      return () => this.applyReplace(agentId, a, next);
    });
  }

  private applyReplace(agentId: string, a: AgentState, next: ConnectionRow): void {
    const from = a.connection?.connectionId ?? null;
    if (from) {
      const old = this.s.connections.get(from);
      if (old) old.active = false;
    }
    next.agentId = agentId;
    a.generation += 1;
    a.connection = { ...this.newConnState(next), bindState: 'bound' };
    // Step 4 of a replace runs the full bind on the new connection: whatever it held is imported.
    this.importV1(a, next.connectionId);
    for (const d of this.s.deliveries.values()) {
      if (d.agentId === agentId && d.state === 'on_bridge') this.moveDelivery(d, 'queued', null, true);
    }
    this.appendSystem(this.s.threads.get(agentId)!, {
      code: 'connection_replaced', fromConnectionId: from ?? '', toConnectionId: next.connectionId, generation: a.generation,
    });
  }

  /** @internal */ repairAgent(agentId: string, body: RepairAgentRequest): RepairAgentResponse {
    let token: string | undefined;
    const accepted = this.agentOperation(agentId, body, ROUTE.repairAgent, 'repair', true, (a) => {
      if (!a.connection || a.connection.state === 'revoked') fail(CODE.connection_unavailable, { connectionId: a.connection?.connectionId ?? '' });
      return () => {
        token = this.applyRepair(agentId, a);
      };
    });
    return { ...accepted, pairingCode: `AMBER-RIVER-${1000 + (this.idCounter % 9000)}`, ...(token ? { token } : {}) };
  }

  /** Re-pairs the agent's connection under a new generation; returns the relay-http token (shown once). */
  private applyRepair(agentId: string, a: AgentState): string | undefined {
    if (!a.connection) return undefined;
    a.generation += 1;
    Object.assign(a.connection, { state: 'pending', pairedClient: null, pairedAt: null, pairCalledAt: null, verifiedAt: null });
    const token = a.connection.transport === 'relay-http' ? `cbh_${b32(++this.idCounter, 43)}` : undefined;
    this.appendSystem(this.s.threads.get(agentId)!, {
      code: 'connection_repaired', connectionId: a.connection.connectionId, generation: a.generation,
    });
    return token;
  }

  /** @internal */ disconnectAgent(agentId: string, body: DisconnectAgentRequest): AgentOperationAccepted {
    return this.agentOperation(agentId, body, ROUTE.disconnectAgent, 'disconnect', true, (a) => () => {
      a.generation += 1;
      const id = a.connection?.connectionId ?? null;
      if (id) {
        const row = this.s.connections.get(id);
        if (row) row.active = false;
      }
      a.connection = null;
      for (const d of this.sortedDeliveries()) {
        if (d.agentId === agentId && d.state === 'queued') this.moveDelivery(d, 'skipped', 'disconnected');
      }
      if (id) this.appendSystem(this.s.threads.get(agentId)!, { code: 'connection_disconnected', connectionId: id });
    });
  }

  /** @internal */ probeAgent(agentId: string, body: ProbeAgentRequest): ProbeAgentResponse {
    const a = this.s.agents.get(agentId);
    if (!a) fail(CODE.not_found);
    if (!isClientOpId(body.clientOpId)) invalid('clientOpId');
    const prior = this.priorOp(body.clientOpId, ROUTE.probeAgent);
    if (prior) return { ...(prior.response as ProbeAgentResponse), duplicate: true };
    if (a.operation !== null) fail(CODE.operation_in_progress, { operation: a.operation });
    // The probe is an envelope on the agent's BOUND connection: one not bound yet is refused (as the relay).
    if (a.connection === null || a.connection.state === 'revoked' || a.connection.bindState !== 'bound') {
      fail(CODE.connection_unavailable, { connectionId: a.connection?.connectionId ?? '', reason: 'unknown' });
    }
    const response: ProbeAgentResponse = { probeId: `pb_${b32(++this.idCounter, 26)}`, queuedAt: this.nowMs, duplicate: false };
    a.probes.push(response.probeId);
    this.rememberOp(body.clientOpId, ROUTE.probeAgent, null, response);
    return response;
  }

  /** @internal */ bindAgent(agentId: string, body: BindAgentRequest): AgentOperationAccepted {
    return this.agentOperation(agentId, body, ROUTE.bindAgent, 'bind', false, (a) => {
      if (!a.connection || a.connection.state === 'revoked') fail(CODE.connection_unavailable, { connectionId: a.connection?.connectionId ?? '' });
      return () => {
        if (!a.connection) return;
        if (a.connection.bindState !== 'bound') this.importV1(a, a.connection.connectionId);
        a.connection.bindState = 'bound';
      };
    });
  }

  // ================================================================================================
  // Internals
  // ================================================================================================

  private bump(): number {
    this.s.changeSeq += 1;
    return this.s.changeSeq;
  }

  private ring(): void {
    if (this.s.changeSeq === this.rungAt) return;
    this.rungAt = this.s.changeSeq;
    const frame: FakeThreadsDoorbellFrame = { v: 2, epoch: this.s.epoch, seq: this.s.changeSeq };
    for (const l of [...this.doorbell]) l({ ...frame });
  }

  private touchAccount(): void {
    this.s.accountChangeSeq = this.bump();
  }

  private agent(agentId: string): AgentState {
    const a = this.s.agents.get(agentId);
    if (!a) throw new Error(`fake threads relay: unknown agent ${agentId}`);
    return a;
  }

  private handleTaken(handle: string, exceptAgentId: string): boolean {
    for (const a of this.s.agents.values()) if (a.agentId !== exceptAgentId && a.handle === handle) return true;
    return false;
  }

  private newConnState(conn: ConnectionRow): ConnState {
    return {
      connectionId: conn.connectionId, state: 'pending', transport: conn.transport, pairedClient: null, pairCalledAt: null,
      pairedAt: null, lastVendorCallAt: null, lastPickupAt: null, verifiedAt: null, bindState: 'unbound', deliveryStalled: false,
    };
  }

  private newThread(threadId: string, isHome: boolean, title: string | null, members: string[], turnLimit: number): ThreadState {
    const t: ThreadState = {
      threadId, isHome, title, archived: false, deleting: false, baseEpoch: this.s.epoch, headSeq: 0, headEpoch: this.s.epoch,
      headAt: null, epochStarts: [], clearedThrough: null,
      members: members.map((agentId) => ({ agentId, joinedEpoch: this.s.epoch, joinedSeq: 0, leftSeq: null })),
      readThrough: null, readChangeSeq: 0, turnLimit,
      round: { round: 0, autoUsed: 0, paused: false, openerAddressed: { all: false, agentIds: [] }, posted: [] },
      held: [], deliveriesHead: 0, createdAt: this.nowMs, changeSeq: this.bump(), records: new Map(),
    };
    this.s.threads.set(threadId, t);
    return t;
  }

  private turnLimitOf(v: number | undefined): number | null {
    if (v === undefined) return null;
    if (!Number.isSafeInteger(v) || v < TURN_LIMIT_MIN || v > TURN_LIMIT_MAX) invalid('turnLimit');
    return v;
  }

  private pageLimit(v: number | undefined): number {
    if (v === undefined) return THREADS_PAGE_DEFAULT_LIMIT;
    if (!isCount(v) || v < 1) invalid('limit');
    return Math.min(v, THREADS_PAGE_MAX_LIMIT);
  }

  private expect(body: { expectHistoryGeneration: number; expectEpoch: number }): void {
    if (!isCount(body.expectHistoryGeneration)) invalid('expectHistoryGeneration');
    if (!isCount(body.expectEpoch)) invalid('expectEpoch');
    if (body.expectHistoryGeneration !== this.s.historyGeneration) {
      fail(CODE.stale_generation, { historyGeneration: this.s.historyGeneration });
    }
    if (body.expectEpoch !== this.s.epoch) fail(CODE.stale_epoch, { epoch: this.s.epoch });
  }

  private checkContent(body: unknown, links: unknown): string[] {
    if (typeof body !== 'string') invalid('body');
    const list = links === undefined ? [] : links;
    if (!Array.isArray(list) || list.length > THREAD_LINKS_MAX
      || !list.every((l) => typeof l === 'string' && l.length <= THREAD_LINK_MAX_CHARS)) {
      invalid('links');
    }
    if (threadMessageBytes(body, list as string[]) > THREAD_MESSAGE_MAX_BYTES) fail(CODE.message_too_large, { max: THREAD_MESSAGE_MAX_BYTES });
    return [...(list as string[])];
  }

  /** A user write names the agents it addresses by id; each must be a current member. */
  private checkMentions(mentions: unknown, current: string[]): void {
    if (!Array.isArray(mentions) || !mentions.every((m) => typeof m === 'string')) invalid('mentions');
    const unknown = (mentions as string[]).filter((m) => !current.includes(m));
    if (unknown.length > 0) fail(CODE.invalid_mention, { agentIds: unknown });
  }

  private priorOp(clientOpId: string, route: ThreadsHttpRouteName): OpRecord | null {
    const prior = this.s.ops.get(clientOpId);
    if (!prior) return null;
    if (prior.route !== route) fail(CODE.client_op_conflict, { clientOpId });
    return prior;
  }

  private rememberOp(clientOpId: string, route: ThreadsHttpRouteName, recordId: string | null, response: unknown): void {
    this.s.ops.set(clientOpId, { route, at: this.nowMs, recordId, response: clone(response) });
  }

  private duplicateRecordWrite(prior: OpRecord): PostMessageResponse {
    const stored = prior.response as PostMessageResponse;
    const live = prior.recordId ? this.findRecord(prior.recordId) : null;
    return { record: live ? clone(live.rec.view) : clone(stored.record), duplicate: true };
  }

  /**
   * The repeat of a membership change, as the relay answers it: the thread must take changes (one being deleted
   * refuses it), and a record no longer served cannot be answered as it was (400 invalid_request naming clientOpId).
   */
  private membershipRepeat(t: ThreadState, prior: OpRecord): MembershipResponse {
    if (t.deleting) fail(CODE.thread_deleting, { threadId: t.threadId });
    const live = prior.recordId ? this.findRecord(prior.recordId) : null;
    if (!live || !this.isReadable(live.thread, live.rec)) invalid('clientOpId');
    return { ...(prior.response as MembershipResponse), record: clone(live.rec.view), thread: this.summaryOf(t), duplicate: true };
  }

  /**
   * The repeat of a post or a move (a cut-over import's envelope id included): the record it appended while it is
   * still served; once it is erased, expired, cleared or unreadable the repeat cannot be answered as it was, and is
   * refused 400 invalid_request naming clientOpId (the thread itself being deleted was refused before the dedupe).
   */
  private servedRepeat(prior: OpRecord): PostMessageResponse {
    const live = prior.recordId ? this.findRecord(prior.recordId) : null;
    if (!live || !this.isReadable(live.thread, live.rec)) invalid('clientOpId');
    return { record: clone(live.rec.view), duplicate: true };
  }

  private threadForRead(threadId: string): ThreadState {
    if (!isThreadId(threadId)) invalid('threadId');
    if (this.s.tombstones.has(threadId)) fail(CODE.thread_deleted, { threadId });
    const t = this.s.threads.get(threadId);
    if (!t) fail(CODE.thread_not_found, { threadId });
    return t;
  }

  /**
   * The state checks of a write that are made AFTER its clientOpId dedupe: a retry of a write that already
   * committed gets the original answer even if the thread was archived or marked deleting since (the post
   * transaction dedupes on clientOpId first). A deleted or unknown thread is refused before the dedupe
   * (threadForRead), as nothing of it remains to answer with.
   */
  private admitWrite(t: ThreadState, opts: { allowArchived?: boolean } = {}): void {
    if (t.deleting) fail(CODE.thread_deleting, { threadId: t.threadId });
    if (t.archived && !opts.allowArchived) fail(CODE.thread_archived, { threadId: t.threadId });
  }

  private currentMembers(t: ThreadState): string[] {
    return t.members.filter((m) => m.leftSeq === null).map((m) => m.agentId);
  }

  private headOf(t: ThreadState): ThreadPosition | null {
    return t.headSeq > 0 ? { epoch: t.headEpoch, seq: t.headSeq } : null;
  }

  /** The epoch a seq of this thread was (or would have been) written under. */
  private epochOfSeq(t: ThreadState, seq: number): number {
    let e = t.baseEpoch;
    for (const b of t.epochStarts) if (b.firstSeq <= seq) e = b.epoch;
    return e;
  }

  /** The last position written before `epoch` began on this thread (null when there is none). */
  private lastPositionBefore(t: ThreadState, epoch: number): ThreadPosition | null {
    const boundary = t.epochStarts.find((b) => b.epoch === epoch);
    if (!boundary) return null;
    const seq = boundary.firstSeq - 1;
    return seq >= 1 ? { epoch: this.epochOfSeq(t, seq), seq } : null;
  }

  private isReadable(t: ThreadState, r: RecordState): boolean {
    const v = r.view;
    if (r.unreadable) return false;
    if (v.expiresAt !== null && v.expiresAt <= this.nowMs) return false;
    return !isCleared({ epoch: v.epoch, seq: v.seq }, t.clearedThrough);
  }

  private gapReason(t: ThreadState, seq: number): ThreadGapReason {
    if (isCleared({ epoch: this.epochOfSeq(t, seq), seq }, t.clearedThrough)) return 'deleted';
    const r = t.records.get(seq);
    if (r && r.unreadable) return 'unreadable';
    return 'expired';
  }

  private unreadOf(t: ThreadState): number {
    let n = 0;
    for (const r of t.records.values()) {
      if (r.view.sender.kind !== 'agent' || !this.isReadable(t, r)) continue;
      if (t.readThrough === null || compareWriteOrder({ epoch: r.view.epoch, seq: r.view.seq }, t.readThrough) > 0) n += 1;
    }
    return n;
  }

  private findRecord(recordId: string): { thread: ThreadState; rec: RecordState } | null {
    for (const t of this.s.threads.values()) {
      for (const rec of t.records.values()) if (rec.view.recordId === recordId) return { thread: t, rec };
    }
    return null;
  }

  private appendRecord(t: ThreadState, r: {
    kind: ThreadRecordKind;
    sender: ThreadRecordView['sender'];
    addressed: ThreadRecordView['addressed'];
    body: string;
    links: string[];
    clientOpId: string | null;
    delivery: RelayDelivery | null;
    system?: ThreadSystemView | null;
    moved?: ThreadRecordView['moved'];
    expiresAtCap?: number | null;
  }): ThreadRecordView {
    const seq = t.headSeq + 1;
    const at = this.nowMs;
    const bytes = threadMessageBytes(r.body, r.links);
    let expiresAt: number | null = this.s.history === HISTORY_OPTIONS[0] ? at + THREAD_RECORD_TTL_MS : null;
    let quotaFallback = false;
    if (expiresAt === null && this.s.keptBytes + bytes > this.s.quotaBytes) {
      expiresAt = at + THREAD_RECORD_TTL_MS;
      quotaFallback = true;
    }
    if (r.expiresAtCap !== undefined && r.expiresAtCap !== null) expiresAt = Math.min(expiresAt ?? r.expiresAtCap, r.expiresAtCap);
    const kept = expiresAt === null;
    if (kept) this.s.keptBytes += bytes;
    const view: ThreadRecordView = {
      recordId: `rec_${b32(++this.idCounter, 26)}`, threadId: t.threadId, clientOpId: r.clientOpId, epoch: this.s.epoch, seq, at,
      expiresAt, kind: r.kind, sender: { ...r.sender }, addressed: clone(r.addressed), body: r.body, links: [...r.links],
      system: r.system ?? null, delivery: r.delivery ? { ...r.delivery } : null, importedFrom: null, moved: r.moved ?? null,
      quotaFallback,
    };
    t.records.set(seq, { view, unreadable: false });
    t.headSeq = seq;
    t.headEpoch = this.s.epoch;
    t.headAt = at;
    t.changeSeq = this.bump();
    if (kept || quotaFallback) this.touchAccount();
    return view;
  }

  private appendSystem(t: ThreadState, system: ThreadSystemView, clientOpId: string | null = null): ThreadRecordView {
    return this.appendRecord(t, {
      kind: 'system', sender: { kind: 'system', agentId: null }, addressed: { all: false, agentIds: [] }, body: '', links: [],
      clientOpId, delivery: null, system,
    });
  }

  private eraseRecord(t: ThreadState, seq: number): void {
    const r = t.records.get(seq);
    if (!r) return;
    if (r.view.expiresAt === null) {
      this.s.keptBytes = Math.max(0, this.s.keptBytes - threadMessageBytes(r.view.body, r.view.links));
      this.touchAccount();
    }
    t.records.delete(seq);
    t.held = t.held.filter((id) => id !== r.view.recordId);
    // The record's deliveries go with it (the real relay deletes them in the same erase): deliveriesHead is not
    // lowered, so a thread sync has to reach it over rows that are gone.
    for (const [key, d] of this.s.deliveries) if (d.recordId === r.view.recordId) this.s.deliveries.delete(key);
  }

  /** Raise clearedThrough (write order, maximum kept), skip what was waiting, erase what is covered. */
  private raiseCleared(t: ThreadState, bound: ThreadPosition): void {
    t.clearedThrough = maxWriteOrder(t.clearedThrough, bound);
    this.skipThreadDeliveries(t, bound, 'deleted');
    for (const [seq, r] of [...t.records]) {
      if (isAtOrBelow({ epoch: r.view.epoch, seq: r.view.seq }, bound)) this.eraseRecord(t, seq);
    }
    t.changeSeq = this.bump();
  }

  private skipThreadDeliveries(t: ThreadState, bound: ThreadPosition, reason: ThreadSkipReason): void {
    for (const d of this.sortedDeliveries()) {
      if (d.threadId !== t.threadId || (d.state !== 'queued' && d.state !== 'held')) continue;
      const r = this.findRecord(d.recordId)?.rec.view;
      if (!r || isAtOrBelow({ epoch: r.epoch, seq: r.seq }, bound)) this.moveDelivery(d, 'skipped', reason);
    }
  }

  /**
   * When an undelivered copy expires: while queued, the earlier of its record's expiry and 7 days after it was
   * created; on the mailbox, the earlier of its record's expiry and 7 days after hand-off. Null for a delivery
   * with no running deadline.
   */
  private deliveryDeadline(d: DeliveryState): number | null {
    let start: number | null = null;
    if (d.state === 'queued') start = d.createdAt;
    else if (d.state === 'on_bridge') start = d.handedOffAt;
    if (start === null) return null;
    const contentExpiry = this.findRecord(d.recordId)?.rec.view.expiresAt ?? null;
    return Math.min(contentExpiry ?? Number.POSITIVE_INFINITY, start + THREAD_RECORD_TTL_MS);
  }

  /** Expires a delivery whose deadline has passed (the sweep, and the admission check of a hand-off or read). */
  private expireIfDue(d: DeliveryState): boolean {
    const deadline = this.deliveryDeadline(d);
    return deadline !== null && deadline <= this.nowMs && this.moveDelivery(d, 'expired', null);
  }

  /** True when a removal fence covers this delivery's record (the member left at or after it). */
  private fencedByRemoval(d: DeliveryState): boolean {
    const fence = this.s.removalFences.get(memberKey(d.threadId, d.agentId));
    if (!fence) return false;
    const r = this.findRecord(d.recordId)?.rec.view;
    return r !== undefined && isAtOrBelow({ epoch: r.epoch, seq: r.seq }, fence);
  }

  private coversHead(t: ThreadState, bound: ThreadPosition): boolean {
    const head = this.headOf(t);
    return head === null || isAtOrBelow(head, bound);
  }

  private acceptDelete(opId: string, bound: ThreadsDeleteBound, alreadyDone = false): ThreadsDeleteAccepted {
    const op: DeleteOp = { opId, bound: clone(bound), state: 'pending', changeSeq: this.bump(), at: this.nowMs };
    this.s.deletes.set(opId, op);
    if (alreadyDone || this.completeOperationsImmediately) this.finishDelete(op);
    return { opId, bound: clone(bound), state: op.state, repeat: false };
  }

  private finishDelete(op: DeleteOp): void {
    if (op.bound.kind === 'delete_thread') {
      const t = this.s.threads.get(op.bound.threadId);
      if (t) {
        this.raiseCleared(t, op.bound.through);
        if (t.records.size === 0 && this.coversHead(t, op.bound.through)) {
          this.removeThread(t, op.opId);
        } else {
          t.deleting = false;
          t.changeSeq = this.bump();
        }
      }
    }
    op.state = 'done';
    op.changeSeq = this.bump();
  }

  private removeThread(t: ThreadState, opId: string | null): void {
    for (const d of this.s.deliveries.values()) {
      if (d.threadId === t.threadId && (d.state === 'queued' || d.state === 'held')) this.moveDelivery(d, 'skipped', 'deleted');
    }
    for (const seq of [...t.records.keys()]) this.eraseRecord(t, seq);
    this.s.threads.delete(t.threadId);
    this.s.tombstones.add(t.threadId);
    this.s.deletedRows.set(t.threadId, { opId, changeSeq: this.bump() });
  }

  private sortedDeliveries(cmp?: (a: DeliveryState, b: DeliveryState) => number): DeliveryState[] {
    return [...this.s.deliveries.values()].sort(cmp ?? ((a, b) => a.createdAt - b.createdAt || a.changeSeq - b.changeSeq));
  }

  private createDelivery(rec: ThreadRecordView, agentId: string, addressed: boolean, state: ThreadDeliveryState, envelopeId?: string): void {
    const t = this.s.threads.get(rec.threadId)!;
    const c = this.bump();
    this.s.deliveries.set(deliveryKey(rec.recordId, agentId), {
      recordId: rec.recordId, agentId, threadId: rec.threadId,
      envelopeId: envelopeId ?? `e_${hashB32(`${rec.recordId}|${agentId}`, 26)}`,
      state, reason: null, addressed, at: this.nowMs, createdAt: this.nowMs, handedOffAt: null, changeSeq: c,
    });
    t.deliveriesHead = c;
    t.changeSeq = c;
  }

  /** A forward move (or the backward on_bridge -> queued a replace or a recovery makes, when `rewind`). */
  private moveDelivery(d: DeliveryState, state: ThreadDeliveryState, reason: ThreadSkipReason | null, rewind = false): boolean {
    const back = rewind && d.state === 'on_bridge' && state === 'queued';
    if (!back && !deliveryStateAdvances(d.state, state)) return false;
    d.state = state;
    d.reason = state === 'skipped' ? reason : null;
    d.at = this.nowMs;
    if (back) d.handedOffAt = null;
    const c = this.bump();
    d.changeSeq = c;
    const t = this.s.threads.get(d.threadId);
    if (t) {
      t.deliveriesHead = c;
      t.changeSeq = c;
    }
    return true;
  }

  // ---- rounds and the turn budget ------------------------------------------------------------------

  /**
   * Opens the next round (auto_used 0, no pause, nobody posted) with whom its opener addressed. Held messages are
   * released first as a digest: on Continue the digest opens the round and addresses the current members the held
   * messages addressed (every member when they addressed none); a Continue with nothing held has no opening record
   * and addresses every member. On a round opened by a user message or a Move the digest is context only.
   */
  /**
   * Open the next round, releasing what the last one held as a digest. Only a Continue's digest carries the act's
   * clientOpId (on every part); the context digest ahead of a post or a move carries none (the post's id names the
   * post alone).
   */
  private openRound(
    t: ThreadState, reason: Extract<DigestReason, 'held' | 'continue'>, openerAddressed: ThreadRecordView['addressed'],
    clientOpId: string | null = null,
  ): ThreadRecordView[] {
    const heldIds = t.held.filter((id) => this.findRecord(id) !== null);
    t.round = { round: t.round.round + 1, autoUsed: 0, paused: false, openerAddressed: clone(openerAddressed), posted: [] };
    t.held = [];
    if (heldIds.length === 0) return [];
    const current = this.currentMembers(t);
    let addressed: ThreadRecordView['addressed'] = { all: false, agentIds: [] };
    if (reason === 'continue') {
      const named = new Set<string>();
      for (const id of heldIds) for (const a of this.findRecord(id)!.rec.view.addressed.agentIds) if (current.includes(a)) named.add(a);
      addressed = named.size > 0 ? { all: false, agentIds: current.filter((m) => named.has(m)) } : { all: true, agentIds: [] };
      t.round.openerAddressed = clone(addressed);
    }
    for (const d of this.s.deliveries.values()) {
      if (d.threadId === t.threadId && d.state === 'held') this.moveDelivery(d, 'digested', null);
    }
    return this.appendDigest(t, heldIds, reason, addressed, null, clientOpId);
  }

  private appendDigest(
    t: ThreadState, recordIds: string[], reason: DigestReason, addressed: ThreadRecordView['addressed'], forAgentId: string | null,
    clientOpId: string | null,
  ): ThreadRecordView[] {
    const folded = recordIds.map((id) => this.findRecord(id)!.rec.view);
    const parts: ThreadRecordView[][] = [];
    let part: ThreadRecordView[] = [];
    let bytes = 0;
    for (const r of folded) {
      const size = Math.min(threadMessageBytes(r.body, r.links), DIGEST_ITEM_MAX_BYTES);
      if (part.length > 0 && bytes + size > DIGEST_PART_MAX_BYTES) {
        parts.push(part);
        part = [];
        bytes = 0;
      }
      part.push(r);
      bytes += size;
    }
    if (part.length > 0) parts.push(part);
    const out: ThreadRecordView[] = [];
    const recipients = forAgentId !== null ? [forAgentId] : this.currentMembers(t);
    parts.forEach((p, i) => {
      const expiries = p.map((r) => r.expiresAt).filter((x): x is number => x !== null);
      const cap = expiries.length > 0 ? Math.min(...expiries) : null;
      const rec = this.appendRecord(t, {
        kind: 'system', sender: { kind: 'system', agentId: null }, addressed: clone(addressed), body: '', links: [], clientOpId,
        delivery: null, expiresAtCap: cap,
        system: { code: 'digest', reason, round: t.round.round, recordIds: p.map((r) => r.recordId), forAgentId, part: i + 1, parts: parts.length },
      });
      for (const m of recipients) {
        // A recipient reads the folded messages except its own and (held, continue) those written before it joined.
        const joined = forAgentId !== null ? null : this.joinedAt(t, m);
        const readable = p.filter((r) => r.sender.agentId !== m
          && (joined === null || compareWriteOrder({ epoch: r.epoch, seq: r.seq }, joined) > 0));
        if (readable.length === 0) continue;
        this.createDelivery(rec, m, addressed.all || addressed.agentIds.includes(m), 'queued');
      }
      out.push(rec);
    });
    return out;
  }

  /** A member joins: its member_joined record, then its member row at that position. */
  private joinMember(
    t: ThreadState, agentId: string, shareLast: (typeof SHARE_LAST_OPTIONS)[number], clientOpId: string | null = null,
  ): ThreadRecordView {
    const rec = this.appendSystem(t, { code: 'member_joined', agentId, shareLast }, clientOpId);
    t.members.push({ agentId, joinedEpoch: rec.epoch, joinedSeq: rec.seq, leftSeq: null });
    return rec;
  }

  /** A current member's join position (null when it is not a current member). */
  private joinedAt(t: ThreadState, agentId: string): ThreadPosition | null {
    const m = t.members.find((x) => x.agentId === agentId && x.leftSeq === null);
    return m ? { epoch: m.joinedEpoch, seq: m.joinedSeq } : null;
  }

  /** "Share the last N messages": a join digest to the new member only, carrying the add's clientOpId. */
  private joinDigest(t: ThreadState, agentId: string, shareLast: number, clientOpId: string): void {
    const recent = [...t.records.values()]
      .filter((r) => r.view.kind !== 'system' && this.isReadable(t, r))
      .sort((a, b) => a.view.seq - b.view.seq)
      .slice(-shareLast)
      .map((r) => r.view.recordId);
    if (recent.length > 0) this.appendDigest(t, recent, 'join', { all: false, agentIds: [] }, agentId, clientOpId);
  }

  /**
   * The turn budget for an agent's record (applied in the append, so there is one count). Only a record with
   * another member to reach is charged. Free: the author was addressed by the round's opener and has not posted
   * in this round. Otherwise it costs one while auto_used < limit; past that the thread pauses and the record is
   * held, until the held cap, where it is refused (thread_paused) and nothing is stored.
   */
  private budgetFor(t: ThreadState, authorId: string, others: number): 'forward' | 'hold' {
    const r = t.round;
    const posted = (): void => {
      if (!r.posted.includes(authorId)) r.posted.push(authorId);
      t.changeSeq = this.bump();
    };
    if (others === 0) {
      posted();
      return 'forward';
    }
    const addressed = r.openerAddressed.all || r.openerAddressed.agentIds.includes(authorId);
    const free = addressed && !r.posted.includes(authorId);
    if (!free && r.autoUsed >= t.turnLimit && t.held.length >= heldCap(this.currentMembers(t).length)) {
      fail(CODE.thread_paused, { threadId: t.threadId });
    }
    posted();
    if (free) return 'forward';
    if (r.autoUsed < t.turnLimit) {
      r.autoUsed += 1;
      return 'forward';
    }
    r.paused = true;
    return 'hold';
  }

  private mentionedMembers(t: ThreadState, body: string, authorId: string): string[] {
    const byHandle = new Map<string, string>();
    for (const m of this.currentMembers(t)) {
      const a = this.s.agents.get(m);
      if (a && m !== authorId) byHandle.set(a.handle, m);
    }
    const out = new Set<string>();
    for (const match of body.matchAll(HANDLE_TOKEN_RE)) {
      const id = byHandle.get(match[1]);
      if (id) out.add(id);
    }
    return [...out];
  }

  /** The five reply-routing outcomes; a mistake lands in the private direction. */
  private resolveVendorThread(a: AgentState, input: FakeVendorPostInput): { thread: ThreadState; viaFallback: boolean } {
    const home = this.s.threads.get(a.agentId)!;
    const replyThread = input.inReplyTo !== undefined ? this.visibleThreadOf(a.agentId, input.inReplyTo) : null;
    const named = input.threadId;
    if (named !== undefined && replyThread !== null && replyThread !== named) {
      fail(CODE.conflicting_thread, { threadId: named, inReplyToThreadId: replyThread });
    }
    const target = named ?? replyThread;
    if (target === null || target === undefined) return { thread: home, viaFallback: true };
    const t = this.s.threads.get(target);
    if (!t || t.deleting || !this.currentMembers(t).includes(a.agentId)) fail(CODE.not_a_member, { threadId: target });
    return { thread: t, viaFallback: false };
  }

  /** The thread of a record or envelope this agent can see (its deliveries, its records, threads it was in). */
  private visibleThreadOf(agentId: string, ref: string): string | null {
    for (const d of this.s.deliveries.values()) {
      if (d.agentId === agentId && (d.envelopeId === ref || d.recordId === ref)) return d.threadId;
    }
    const found = this.findRecord(ref);
    if (!found || !this.isReadable(found.thread, found.rec)) return null;
    const v = found.rec.view;
    if (v.sender.agentId === agentId) return found.thread.threadId;
    return found.thread.members.some((m) => m.agentId === agentId) ? found.thread.threadId : null;
  }

  // ---- operation arbitration (as the relay) ---------------------------------------------------------

  /** The kind of the first running delete (pending in this double) matching `pick`, else null. */
  private runningDelete(pick: (b: ThreadsDeleteBound) => boolean): ThreadsDeleteBound['kind'] | null {
    for (const op of this.s.deletes.values()) if (op.state === 'pending' && pick(op.bound)) return op.bound.kind;
    return null;
  }

  /**
   * 409 operation_in_progress when a running operation holds what a new delete needs: a history delete waits for any
   * running delete or agent operation; a clear or thread delete for a running history delete, a running delete of the
   * same thread, or (a home thread) a running operation on its agent, whose bind may be importing into it.
   */
  private assertNoConflictingDelete(scope: { threadId: string; homeAgentId: string | null } | 'history'): void {
    let blocking: string | null;
    if (scope === 'history') {
      blocking = this.runningDelete(() => true)
        ?? ([...this.s.agents.values()].find((a) => a.operation !== null)?.operation ?? null);
    } else {
      blocking = this.runningDelete((b) => b.kind === 'delete_history')
        ?? this.runningDelete((b) => b.kind !== 'delete_history' && b.threadId === scope.threadId)
        ?? (scope.homeAgentId === null ? null : this.s.agents.get(scope.homeAgentId)?.operation ?? null);
    }
    if (blocking !== null) fail(CODE.operation_in_progress, { operation: blocking as ThreadsAgentOperation });
  }

  // ---- agent operations ----------------------------------------------------------------------------

  private agentOperation(
    agentId: string,
    body: { clientOpId: string; expectGeneration: number },
    route: ThreadsHttpRouteName,
    operation: ThreadsAgentOperation,
    /** Whether the operation moves the agent to a new generation. */
    bumpsGeneration: boolean,
    /** Checks the operation against the agent now (throwing a protocol error) and returns its effect. */
    validate: (a: AgentState) => () => void,
  ): AgentOperationAccepted {
    const a = this.s.agents.get(agentId);
    if (!a) fail(CODE.not_found);
    if (!isClientOpId(body.clientOpId)) invalid('clientOpId');
    const prior = this.priorOp(body.clientOpId, route);
    if (prior) return { ...(prior.response as AgentOperationAccepted), duplicate: true };
    if (!isCount(body.expectGeneration)) invalid('expectGeneration');
    if (body.expectGeneration !== a.generation) {
      fail(CODE.generation_conflict, { generation: a.generation, connectionId: a.connection?.connectionId ?? null });
    }
    // Another operation on the agent, or a history delete, is running.
    if (a.operation !== null) fail(CODE.operation_in_progress, { operation: a.operation });
    if (this.runningDelete((b) => b.kind === 'delete_history') !== null) fail(CODE.operation_in_progress, { operation: 'delete_history' });
    const effect = validate(a);
    const running = !this.completeAgentOperationsImmediately && operation !== 'repair';
    const completesAt = a.generation + (bumpsGeneration ? 1 : 0);
    if (running && this.applyAgentOperationsOnComplete) {
      this.pendingAgentEffects.set(agentId, effect);
    } else {
      effect();
      this.fences.agentGenerations.set(agentId, Math.max(this.fences.agentGenerations.get(agentId) ?? 0, a.generation));
    }
    if (running) a.operation = operation;
    a.changeSeq = this.bump();
    const response: AgentOperationAccepted = {
      agentId, operation, state: running ? 'running' : 'done', generation: completesAt, duplicate: false,
    };
    this.rememberOp(body.clientOpId, route, null, response);
    return response;
  }

  // ---- views ---------------------------------------------------------------------------------------

  private accountView(): ThreadsAccountState {
    return {
      threadsEnabled: this.threadsEnabled, epoch: this.s.epoch, history: this.s.history, historyGeneration: this.s.historyGeneration,
      keptBytes: this.s.keptBytes, quotaBytes: this.s.quotaBytes, historyFull: this.s.keptBytes >= this.s.quotaBytes,
      storeFull: this.storeFull, userDisplayName: this.s.userDisplayName,
    };
  }

  private agentView(a: AgentState): DirectoryAgentView {
    return {
      agentId: a.agentId, handle: a.handle, name: a.name, vendor: a.vendor, archived: a.archived,
      handleConflict: a.handleConflict ? { ...a.handleConflict } : null, generation: a.generation,
      connection: a.connection ? {
        connectionId: a.connection.connectionId, state: a.connection.state, transport: a.connection.transport,
        endpoints: this.endpointsOf(a.connection.connectionId, a.connection.state),
        pairedClient: a.connection.pairedClient ? { ...a.connection.pairedClient } : null, pairCalledAt: a.connection.pairCalledAt,
        pairedAt: a.connection.pairedAt, lastVendorCallAt: a.connection.lastVendorCallAt, lastPickupAt: a.connection.lastPickupAt,
        verifiedAt: a.connection.verifiedAt, generation: a.generation, bindState: a.connection.bindState,
        deliveryStalled: a.connection.deliveryStalled,
      } : null,
      operation: a.operation, createdAt: a.createdAt,
    };
  }

  /** Both URLs are null once the connection is revoked (the relay's rule). */
  private endpointsOf(connectionId: string, state: string): { mcpUrl: string | null; httpBase: string | null } {
    if (state === 'revoked') return { mcpUrl: null, httpBase: null };
    return { mcpUrl: `https://relay.example.test/mcp/${connectionId}`, httpBase: `https://relay.example.test/http/${connectionId}` };
  }

  private roundView(t: ThreadState): ThreadSummaryView['round'] {
    return { round: t.round.round, autoUsed: t.round.autoUsed, limit: t.turnLimit, paused: t.round.paused, heldCount: t.held.length };
  }

  private summaryOf(t: ThreadState): ThreadSummaryView {
    return {
      threadId: t.threadId, isHome: t.isHome, title: t.title, titleUnreadable: false, archived: t.archived, deleting: t.deleting,
      head: this.headOf(t), headAt: t.headAt, deliveriesHead: t.deliveriesHead, clearedThrough: clone(t.clearedThrough),
      epochStarts: clone(t.epochStarts),
      members: t.members.filter((m) => m.leftSeq === null).map((m) => ({ agentId: m.agentId, joinedSeq: m.joinedSeq })),
      readThrough: clone(t.readThrough), unread: this.unreadOf(t), round: this.roundView(t), createdAt: t.createdAt,
    };
  }

  private deliveryView(d: DeliveryState): ThreadDeliveryView {
    return { recordId: d.recordId, agentId: d.agentId, state: d.state, reason: d.reason, addressed: d.addressed, at: d.at };
  }

  private feedRows(): ThreadsFeedRow[] {
    const rows: ThreadsFeedRow[] = [];
    for (const a of this.s.agents.values()) rows.push({ type: 'agent', changeSeq: a.changeSeq, agent: this.agentView(a) });
    for (const t of this.s.threads.values()) {
      rows.push({ type: 'thread', changeSeq: t.changeSeq, thread: this.summaryOf(t) });
      if (t.readThrough !== null) {
        rows.push({ type: 'readMarker', changeSeq: t.readChangeSeq, threadId: t.threadId, readThrough: clone(t.readThrough), unread: this.unreadOf(t) });
      }
    }
    for (const [threadId, d] of this.s.deletedRows) rows.push({ type: 'deleted', changeSeq: d.changeSeq, threadId, opId: d.opId });
    for (const op of this.s.deletes.values()) {
      rows.push({ type: 'operation', changeSeq: op.changeSeq, opId: op.opId, bound: clone(op.bound), state: op.state });
    }
    if (this.s.accountChangeSeq > 0) rows.push({ type: 'account', changeSeq: this.s.accountChangeSeq, account: this.accountView() });
    return rows;
  }
}

function deliveryKey(recordId: string, agentId: string): string {
  return `${recordId}|${agentId}`;
}

function memberKey(threadId: string, agentId: string): string {
  return `${threadId}|${agentId}`;
}

/** Missing seqs (any order) as closed ranges of one reason, ascending. */
function toGaps(missing: Array<{ seq: number; reason: ThreadGapReason }>): ThreadGap[] {
  const sorted = [...missing].sort((a, b) => a.seq - b.seq);
  const gaps: ThreadGap[] = [];
  for (const m of sorted) {
    const last = gaps[gaps.length - 1];
    if (last && last.reason === m.reason && last.toSeq === m.seq - 1) last.toSeq = m.seq;
    else gaps.push({ fromSeq: m.seq, toSeq: m.seq, reason: m.reason });
  }
  return gaps;
}

// ---- A device ---------------------------------------------------------------------------------------

/** One device signed in to the fake's account: a ThreadsTransport whose calls resolve asynchronously. */
export class FakeThreadsDevice implements ThreadsTransport {
  /**
   * Overrides availability() (e.g. a paused or signed-out device). A 'not_entitled' override, like a closed
   * entitlement gate, does not apply to availability({ lifecycle: true }).
   */
  availabilityOverride: ConnectorAvailability | null = null;
  signedIn = true;

  constructor(private readonly relay: FakeThreadsRelay, readonly deviceId: string) {}

  availability(o?: ThreadsAvailabilityOptions): ConnectorAvailability {
    if (!this.signedIn) return { state: 'signed_out', message: null, retryAt: null };
    const override = this.availabilityOverride;
    if (override && !(o?.lifecycle && override.state === 'not_entitled')) return { ...override };
    return { state: 'ok', message: null, retryAt: null };
  }

  identity(): ThreadsTransportIdentity | null {
    return this.signedIn ? { origin: this.relay.origin, accountId: this.relay.accountId, deviceId: this.deviceId } : null;
  }

  private call<T>(route: ThreadsHttpRouteName, body: unknown, run: () => T, o?: ThreadsCallOptions): Promise<T> {
    const id = this.identity();
    if (!id) {
      return Promise.reject(new ThreadsTransportError({ kind: 'paused', code: 'signed_out', maybeReachedServer: false }));
    }
    if (o?.expectIdentity && !sameThreadsIdentity(o.expectIdentity, id)) {
      return Promise.reject(new ThreadsTransportError({ kind: 'paused', code: THREADS_IDENTITY_CHANGED_CODE, maybeReachedServer: false }));
    }
    if (o?.signal?.aborted) {
      return Promise.reject(new ThreadsTransportError({ kind: 'network', code: 'aborted', maybeReachedServer: false }));
    }
    return this.relay.handle(this.deviceId, route, body, run);
  }

  getState(o?: ThreadsCallOptions): Promise<ThreadsAccountState> {
    return this.call(ROUTE.getState, undefined, () => this.relay.getState(), o);
  }
  putSettings(body: PutSettingsRequest, o?: ThreadsCallOptions): Promise<ThreadsAccountState> {
    return this.call(ROUTE.putSettings, body, () => this.relay.putSettings(body), o);
  }
  deleteHistory(query: DeleteHistoryQuery, o?: ThreadsCallOptions): Promise<ThreadsDeleteAccepted> {
    return this.call(ROUTE.deleteHistory, undefined, () => this.relay.deleteHistory(query), o);
  }
  getSnapshot(o?: ThreadsCallOptions): Promise<ThreadsSnapshot> {
    return this.call(ROUTE.getSnapshot, undefined, () => this.relay.getSnapshot(), o);
  }
  getEvents(query: GetEventsQuery, o?: ThreadsCallOptions): Promise<GetEventsResponse> {
    return this.call(ROUTE.getEvents, undefined, () => this.relay.getEvents(query), o);
  }
  createThread(body: CreateThreadRequest, o?: ThreadsCallOptions): Promise<ThreadSummaryView> {
    return this.call(ROUTE.createThread, body, () => this.relay.createThread(body), o);
  }
  patchThread(threadId: string, body: PatchThreadRequest, o?: ThreadsCallOptions): Promise<ThreadSummaryView> {
    return this.call(ROUTE.patchThread, body, () => this.relay.patchThread(threadId, body), o);
  }
  deleteThread(threadId: string, query: DeleteThreadQuery, o?: ThreadsCallOptions): Promise<ThreadsDeleteAccepted> {
    return this.call(ROUTE.deleteThread, undefined, () => this.relay.deleteThread(threadId, query), o);
  }
  addMember(threadId: string, body: AddMemberRequest, o?: ThreadsCallOptions): Promise<MembershipResponse> {
    return this.call(ROUTE.addMember, body, () => this.relay.addMember(threadId, body), o);
  }
  removeMember(threadId: string, query: RemoveMemberQuery, o?: ThreadsCallOptions): Promise<MembershipResponse> {
    return this.call(ROUTE.removeMember, undefined, () => this.relay.removeMember(threadId, query), o);
  }
  postMessage(threadId: string, body: PostMessageRequest, o?: ThreadsCallOptions): Promise<PostMessageResponse> {
    return this.call(ROUTE.postMessage, body, () => this.relay.postMessage(threadId, body), o);
  }
  getMessages(threadId: string, query: GetMessagesQuery, o?: ThreadsCallOptions): Promise<ThreadHistoryPage> {
    return this.call(ROUTE.getMessages, undefined, () => this.relay.getMessages(threadId, query), o);
  }
  syncThread(threadId: string, query: SyncThreadQuery, o?: ThreadsCallOptions): Promise<ThreadSyncPage> {
    return this.call(ROUTE.syncThread, undefined, () => this.relay.syncThread(threadId, query), o);
  }
  markRead(threadId: string, body: MarkReadRequest, o?: ThreadsCallOptions): Promise<MarkReadResponse> {
    return this.call(ROUTE.markRead, body, () => this.relay.markRead(threadId, body), o);
  }
  continueRound(threadId: string, body: ContinueRequest, o?: ThreadsCallOptions): Promise<ContinueResponse> {
    return this.call(ROUTE.continueRound, body, () => this.relay.continueRound(threadId, body), o);
  }
  moveRecord(threadId: string, body: MoveRecordRequest, o?: ThreadsCallOptions): Promise<MoveRecordResponse> {
    return this.call(ROUTE.moveRecord, body, () => this.relay.moveRecord(threadId, body), o);
  }
  registerAgent(body: RegisterAgentRequest, o?: ThreadsCallOptions): Promise<RegisterAgentResponse> {
    return this.call(ROUTE.registerAgent, body, () => this.relay.registerAgent(body), o);
  }
  patchAgent(agentId: string, body: PatchAgentRequest, o?: ThreadsCallOptions): Promise<DirectoryAgentView> {
    return this.call(ROUTE.patchAgent, body, () => this.relay.patchAgent(agentId, body), o);
  }
  replaceAgent(agentId: string, body: ReplaceAgentRequest, o?: ThreadsCallOptions): Promise<AgentOperationAccepted> {
    return this.call(ROUTE.replaceAgent, body, () => this.relay.replaceAgent(agentId, body), o);
  }
  repairAgent(agentId: string, body: RepairAgentRequest, o?: ThreadsCallOptions): Promise<RepairAgentResponse> {
    return this.call(ROUTE.repairAgent, body, () => this.relay.repairAgent(agentId, body), o);
  }
  disconnectAgent(agentId: string, body: DisconnectAgentRequest, o?: ThreadsCallOptions): Promise<AgentOperationAccepted> {
    return this.call(ROUTE.disconnectAgent, body, () => this.relay.disconnectAgent(agentId, body), o);
  }
  probeAgent(agentId: string, body: ProbeAgentRequest, o?: ThreadsCallOptions): Promise<ProbeAgentResponse> {
    return this.call(ROUTE.probeAgent, body, () => this.relay.probeAgent(agentId, body), o);
  }
  bindAgent(agentId: string, body: BindAgentRequest, o?: ThreadsCallOptions): Promise<AgentOperationAccepted> {
    return this.call(ROUTE.bindAgent, body, () => this.relay.bindAgent(agentId, body), o);
  }
}
