import type { LoggerLike } from '../../orchestrator/types';
import type { CloudAccountHandle } from '../cloud/cloudAccountHandle';
import type { ThreadsTransport } from './threadsContract';
import type { RelayThreadsDoorbellFrame } from '../../../../shared/types/relayProtocol';
import type {
  ConnectionInput, ConnectionState, ConnectorAvailability, ConnectorDefinition, ConnectorKind, ControlVerb,
  NativeRemoteSelection, PairingPayload, PersistentAgentTransport, PersistentAgentVendor, VerifyFact,
} from '../../../../shared/types/persistentAgents';

/** Shared deps handed to every connector factory. */
export interface ConnectorDeps {
  fetch: typeof fetch;
  now: () => Date;
  log: LoggerLike;
  /** Decrypts on demand; never cached in plaintext by the core. Throws CredentialUndecryptableError / SecretsUnavailableError. */
  secret(credentialId: string): Promise<string>;
}

export interface ConnectorCallOptions {
  /**
   * Always passed: AbortSignal.timeout(15_000) control/connect/disconnect; 10_000 a revoke at boot. It bounds the
   * WHOLE call. A connector MUST pass it to every network request AND every internal wait (rate budget, retry
   * sleep); when it aborts, the call rejects within ~0 ms with ConnectorError('retryable', …, { code: 'timeout' }).
   */
  signal: AbortSignal;
}

/** Everything a connector may know about one connection. Built from the row; never holds a secret. */
export interface ConnectionHandle {
  connectionId: string;
  agentId: string;
  agentHandle: string;
  agentDisplayName: string;
  vendor: PersistentAgentVendor;
  connectorId: string;
  connectorVersion: number;
  kind: ConnectorKind;
  transport: PersistentAgentTransport | null;
  state: ConnectionState;
  generation: number;
  remoteId: string | null;
  /** Parsed remote_json ({} when null). Connector validates its own shape. */
  remote: Record<string, unknown>;
  /** Client caches key on (id, version). */
  credential: { id: string; version: number } | null;
  inboundCursor: string | null;
  relayEpoch: number | null;
}

export type ConnectRequestInput =
  | Extract<ConnectionInput, { kind: 'bridge' }>
  | { kind: 'native'; connectorId: string; remote: NativeRemoteSelection };  // credential stripped

export interface ConnectRequest {
  /**
   * The local row's id: already inserted (connect_state='creating_remote') for a new agent; for a reconnect, the id
   * its row gets once the account directory took the connection.
   */
  connectionId: string;
  agent: { id: string; handle: string; displayName: string; vendor: PersistentAgentVendor };
  /** Never carries a secret. For the Bridge, `label` is filled by the core (default displayName.slice(0,100)). */
  input: ConnectRequestInput;
  credential: { id: string; version: number } | null;
}

export interface ConnectOutcome {
  remoteId: string;
  /** MUST be non-secret; persisted in remote_json (merged with {remoteId, transport}). */
  remote: Record<string, unknown>;
  transport: PersistentAgentTransport | null;
  inboundCursor: string | null;
  relayEpoch: number | null;
  /** With oneTimeToken/instructionBrief; the core returns it once and caches a copy with both nulled. */
  pairing: PairingPayload | null;
  facts: VerifyFact[];
}

export interface AgentConnector {
  readonly definition: ConnectorDefinition;
  /** Synchronous, cheap, no network; consulted before EVERY call. With a handle: may add connection-level gates (other_account). */
  availability(h?: ConnectionHandle): ConnectorAvailability;
  /** Token-bucket key + rate (+ burst capacity; default capacity = ratePerMinute). Default: cred:<credentialId>
   *  or conn:<connectionId>, 120/min. The core configures its bucket with exactly these numbers. */
  budget?(h: ConnectionHandle): { key: string; ratePerMinute: number; capacity?: number };
  /** Sync, pure, no network: the ordered verify checklist for this connection from its row (remote_json,
   *  state). When present, ConnectionView.verifyFacts and VerifyView.facts both come from it. */
  describeFacts?(h: ConnectionHandle): VerifyFact[];
  connect(req: ConnectRequest, o: ConnectorCallOptions): Promise<ConnectOutcome>;
  /** Best-effort remote cleanup when the core could not persist a successful connect. Never throws. */
  rollbackConnect?(req: ConnectRequest, outcome: ConnectOutcome, o: ConnectorCallOptions): Promise<void>;
  /** Remote revoke. Idempotent. Throw ConnectorError('retryable') to be retried; resolve when already gone. */
  disconnect(h: ConnectionHandle, o: ConnectorCallOptions): Promise<void>;
  control?(h: ConnectionHandle, verb: ControlVerb, o: ConnectorCallOptions): Promise<void>;
  /**
   * Sync, no network: the pairing payload for a re-pairing the account directory performed on this connection
   * (its new pairing code, and token when the transport uses one). Null when the connection is not this
   * connector's shape.
   */
  pairingFor?(h: ConnectionHandle, p: { pairingCode: string; token: string | null; issuedAtMs: number }): PairingPayload | null;
  /** Terminal synchronous teardown (sockets, timers). Quit drain only (registry.disposeAll). */
  dispose?(): void;
}

export interface ConnectorRegistration {
  definition: ConnectorDefinition;
  factory: (deps: ConnectorDeps) => AgentConnector;
}

/** What a connector wiring (e.g. the Bridge) gets from the persistent-agents composition. */
export interface ConnectorWiringContext {
  register(reg: ConnectorRegistration, opts?: { override?: boolean }): void;
  /** null in release builds: wire nothing. */
  cloud: CloudAccountHandle | null;
  /** Account-level availability changed → emits {kind:'connection', agentId:null} (renderer refetch signal). */
  notifyAvailabilityChanged(connectorId: string): void;
  isRunning(): boolean;
  logger: LoggerLike;
  captureSeamError(seam: string, err: unknown, tags?: Record<string, string>): void;
  /**
   * The account-wide thread doorbell. While wanted() returns true the doorbell keeps the account's thread socket open
   * and hands each thread frame, and null on every (re)open, to onRing (the thread feed's cue). Absent or not
   * wanted: no socket. Read on every reconcile.
   */
  threadsDoorbell?: {
    wanted(): boolean;
    onRing(frame: RelayThreadsDoorbellFrame | null): void;
  };
}

/** start()/stop() idempotent AND restartable; stop() synchronous (quit drain). */
export interface ConnectorWiring {
  start(): void;
  stop(): void;
  /** The thread API transport, when this wiring provides one (the Bridge, when a cloud account handle exists). */
  threads?: ThreadsTransport;
  /** The account-wide thread doorbell's controls, when this wiring has a doorbell. */
  threadsDoorbell?: {
    /** threadsDoorbell.wanted() may have changed: open or close the thread socket now. */
    changed(): void;
    /** The thread socket is open (the feed then only needs its slow head check). */
    isOpen(): boolean;
  };
}
