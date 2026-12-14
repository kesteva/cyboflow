/**
 * ConnectionService — the connector side of persistent-agent connections: creating a connection's remote object
 * (for the Bridge, POST /bridge/v1/connections) for a new agent or for a reconnect, revoking one the account
 * directory never took (the v1 revoke of an unclaimed connection), vendor control, the in-memory pairing cache,
 * the failure hooks, and the boot cleanup.
 *
 * Everything else about a connection's lifecycle (register, bind, replace, repair, disconnect, probe) is the
 * account directory's, run inline by AgentLifecycle: this service keeps no intermediate state of its own.
 *
 * Pairing payloads are cached in memory only, keyed by the RELAY connection id (the same connection whichever
 * local row mirrors it) and remembered with the agent generation they were issued under, always without the
 * one-time token / brief. Once the agent's generation moves past it (a new code issued from any computer voids this
 * one), the payload is forgotten.
 */
import type { LoggerLike } from '../../orchestrator/types';
import type { PersistentAgentStore } from '../../orchestrator/persistentAgents/persistentAgentStore';
import {
  parseCapabilities, type AgentRow, type NewConnectionRow, type ThreadsIdentity,
} from '../../orchestrator/persistentAgents/rows';
import {
  PERSISTENT_AGENT_MAX_DISPLAY_NAME,
  PERSISTENT_AGENT_PAIRING_TTL_MS,
  isConnectorCallable,
  type ConnectInput,
  type ConnectionInput,
  type ControlVerb,
  type NewAgentInput,
  type PairingPayload,
} from '../../../../shared/types/persistentAgents';
import type {
  AgentConnector, ConnectOutcome, ConnectRequest, ConnectRequestInput, ConnectionHandle,
} from './connectorContract';
import { ConnectorError, asConnectorError, isNamedCoreError } from './connectorErrors';
import type { ConnectorRegistry } from './connectorRegistry';
import type { CredentialService } from './credentialService';
import {
  AgentNotFoundError,
  AgentNotSendableError,
  ConnectionNotFoundError,
  ConnectorNotRegisteredError,
  ConnectorUnavailableError,
  ControlNotSupportedError,
  CredentialNotFoundError,
  InvalidAgentInputError,
} from './errors';
import { budgetKeyFor, type TokenBuckets } from './tokenBucket';

export const CONNECT_TIMEOUT_MS = 15_000;
export const CALL_TIMEOUT_MS = 15_000;
export const REVOKE_TIMEOUT_MS = 15_000;
/** A leftover swap target's best-effort revoke at boot. */
export const BOOT_REVOKE_TIMEOUT_MS = 10_000;

export interface ConnectionServiceDeps {
  store: PersistentAgentStore;
  registry: ConnectorRegistry;
  credentials: Pick<CredentialService, 'add' | 'version'>;
  buildHandle(connectionId: string): ConnectionHandle | null;
  budget: TokenBuckets;
  now: () => Date;
  logger: LoggerLike;
  captureSeamError: (seam: string, err: unknown, tags?: Record<string, string>) => void;
}

/** A new agent with its first connection, created here and remotely (not registered in the directory yet). */
export interface CreatedAgentConnection {
  agentId: string;
  /** The local connection row. */
  connectionId: string;
  handle: string;
  displayName: string;
  vendor: NewAgentInput['vendor'];
  /** The relay connection id. */
  relayConnectionId: string;
  /** With the one-time token / brief for relay-http. */
  pairing: PairingPayload | null;
  /** What discardCreatedAgent needs to undo it. */
  undo: { connector: AgentConnector; req: ConnectRequest; outcome: ConnectOutcome };
}

/** A connection created remotely for an existing agent (a reconnect) that has no local row yet. */
export interface DetachedConnection {
  /** The id its local row gets once the directory took it. */
  connectionId: string;
  row: NewConnectionRow;
  outcome: ConnectOutcome;
  /** The relay connection id. */
  relayConnectionId: string;
  undo: { connector: AgentConnector; req: ConnectRequest; outcome: ConnectOutcome };
}

/** Unfinished work a previous process left behind (see captureBootState). */
export interface BootSnapshot { creating: string[]; swaps: string[]; revokes: string[] }

/**
 * The swap states an older build set before it could have sent the directory's replace (it sent it only from
 * 'activating'; a target past these may already be, or be about to become, the agent's connection there).
 */
const SWAP_STATES_BEFORE_REPLACE: ReadonlySet<string> = new Set(['connecting', 'awaiting_verify']);

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export class ConnectionService {
  /**
   * Relay connection id → the payload shown for it (token and brief dropped) and the agent generation it was issued
   * under, until it expires or the generation moves on.
   */
  private readonly pairings = new Map<string, { payload: PairingPayload; generation: number | null; expiresAtMs: number }>();

  constructor(private readonly deps: ConnectionServiceDeps) {}

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private nowMs(): number {
    return this.deps.now().getTime();
  }

  private connectorFor(connectorId: string): AgentConnector {
    if (!this.deps.registry.getDefinition(connectorId)) throw new ConnectorNotRegisteredError(connectorId);
    const c = this.deps.registry.get(connectorId);
    if (!c) throw new ConnectorNotRegisteredError(connectorId);
    return c;
  }

  private requireHandle(connectionId: string): ConnectionHandle {
    const h = this.deps.buildHandle(connectionId);
    if (!h) throw new ConnectionNotFoundError(connectionId);
    return h;
  }

  private async takeToken(connector: AgentConnector, h: ConnectionHandle): Promise<void> {
    const key = budgetKeyFor(this.deps.budget, connector, h);
    if (!(await this.deps.budget.take(key, 5_000))) {
      throw new ConnectorError('rate_limited', 'Too many requests right now. Try again shortly.', { retryAfterMs: 5_000 });
    }
  }

  /**
   * Classify a failed connector call. A named core error passes through unchanged (the router maps it by
   * name); anything else becomes a ConnectorError. Non-ConnectorError causes and `permanent` failures are
   * reported (environment kinds are not). `auth` marks the connection when `authConnectionId` is given.
   */
  private async connectorFailure(
    seam: string,
    err: unknown,
    connector: { id: string; version: number },
    authConnectionId: string | null,
  ): Promise<Error> {
    if (isNamedCoreError(err)) return err;
    const e = asConnectorError(err);
    if (e.kind === 'auth' && authConnectionId !== null) await this.onAuthFailure(authConnectionId, e);
    const unexpected = !(err instanceof ConnectorError);
    if (unexpected || e.kind === 'permanent') {
      this.deps.captureSeamError(seam, unexpected ? err : e, {
        connectorId: connector.id, connectorVersion: String(connector.version), errorKind: e.kind,
      });
    }
    return e;
  }

  /** Validation shared by connect and reconnect; resolves (or creates) the credential. */
  private async prepareConnection(
    agent: { displayName: string; vendor: NewAgentInput['vendor'] },
    input: ConnectionInput,
  ): Promise<{ connector: AgentConnector; row: NewConnectionRow; requestInput: ConnectRequestInput; credential: { id: string; version: number } | null }> {
    const def = this.deps.registry.getDefinition(input.connectorId);
    if (!def) throw new ConnectorNotRegisteredError(input.connectorId);
    const connector = this.connectorFor(input.connectorId);
    const a = connector.availability();
    if (!isConnectorCallable(a)) throw new ConnectorUnavailableError(a);
    if (!def.vendors.includes(agent.vendor)) throw new InvalidAgentInputError("This connector doesn't support that kind of agent.");
    if (input.kind !== def.kind) throw new InvalidAgentInputError("This connector doesn't support that kind of connection.");
    if (input.kind === 'bridge') {
      if (!def.transports.includes(input.transport)) throw new InvalidAgentInputError("This connector doesn't support that transport.");
      const label = (input.label ?? agent.displayName).trim().slice(0, 100);
      if (label === '' || CONTROL_RE.test(label)) throw new InvalidAgentInputError('Give the connection a name.', { field: 'label' });
      return {
        connector,
        row: { kind: 'bridge', connectorId: def.id, connectorVersion: def.version, transport: input.transport, credentialId: null, descriptor: def.capabilities },
        requestInput: { kind: 'bridge', connectorId: 'bridge', transport: input.transport, label },
        credential: null,
      };
    }
    let credentialId: string;
    if (input.credential.mode === 'existing') {
      const row = this.deps.store.getCredentialRow(input.credential.credentialId);
      if (!row) throw new CredentialNotFoundError(input.credential.credentialId);
      if (row.vendor !== def.credentialVendor) throw new InvalidAgentInputError("That key doesn't work with this connector.");
      if (row.state === 'undecryptable') throw new InvalidAgentInputError("That key can't be read on this computer. Re-enter it first.");
      credentialId = row.id;
    } else {
      if (def.credentialVendor === null) throw new InvalidAgentInputError("This connector doesn't take a key.");
      const view = await this.deps.credentials.add({ vendor: def.credentialVendor, label: input.credential.label, secret: input.credential.secret });
      credentialId = view.id;
    }
    const version = this.deps.credentials.version(credentialId) ?? 1;
    return {
      connector,
      row: { kind: 'native', connectorId: def.id, connectorVersion: def.version, transport: def.transports[0] ?? null, credentialId, descriptor: def.capabilities },
      requestInput: { kind: 'native', connectorId: def.id, remote: input.remote },
      credential: { id: credentialId, version },
    };
  }

  /** The remote create; a failure is classified (connectorFailure) and rethrown. */
  private async createRemote(connector: AgentConnector, req: ConnectRequest): Promise<ConnectOutcome> {
    try {
      return await connector.connect(req, { signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS) });
    } catch (err) {
      throw await this.connectorFailure('connector-connect', err, connector.definition, null);
    }
  }

  /** Best-effort revoke of a connection created here that nothing is going to use. Never throws. */
  private async rollbackRemote(undo: { connector: AgentConnector; req: ConnectRequest; outcome: ConnectOutcome }): Promise<void> {
    try {
      await undo.connector.rollbackConnect?.(undo.req, undo.outcome, { signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS) });
    } catch {
      // best-effort; the remote object stays unclaimed
    }
  }

  // -------------------------------------------------------------------------
  // Create
  // -------------------------------------------------------------------------

  /**
   * A new agent: its local rows (agent, first connection, home thread, stamped with `identity`) and the remote
   * connection. A failed remote create (or a failed save of it) removes the local rows again. The agent is not in
   * the account directory yet: the caller registers and binds it, or discards it (discardCreatedAgent).
   */
  async createAgentConnection(input: ConnectInput, identity: ThreadsIdentity | null): Promise<CreatedAgentConnection> {
    const displayName = input.agent.displayName.trim();
    if (displayName.length < 1 || displayName.length > PERSISTENT_AGENT_MAX_DISPLAY_NAME || CONTROL_RE.test(displayName)) {
      throw new InvalidAgentInputError('Keep the name under 80 characters.', { field: 'displayName' });
    }
    const prep = await this.prepareConnection({ displayName, vendor: input.agent.vendor }, input.connection);
    const created = await this.deps.store.createAgent({ agent: { ...input.agent, displayName }, connection: prep.row, identity });
    const req: ConnectRequest = {
      connectionId: created.connectionId,
      agent: { id: created.agentId, handle: created.handle, displayName, vendor: input.agent.vendor },
      input: prep.requestInput,
      credential: prep.credential,
    };
    let outcome: ConnectOutcome;
    try {
      outcome = await this.createRemote(prep.connector, req);
    } catch (err) {
      await this.deps.store.abortConnectionCreate(req.connectionId, 'Could not create the connection').catch(() => undefined);
      throw err;
    }
    const undo = { connector: prep.connector, req, outcome };
    try {
      await this.deps.store.completeConnectionCreate(req.connectionId, outcome);
    } catch (err) {
      await this.rollbackRemote(undo);
      await this.deps.store.abortConnectionCreate(req.connectionId, 'Could not save the connection').catch(() => undefined);
      throw err;
    }
    this.deps.logger.info('[persistent-agents] connection created', { agentId: created.agentId, connectionId: created.connectionId });
    return {
      agentId: created.agentId, connectionId: created.connectionId, handle: created.handle, displayName,
      vendor: input.agent.vendor, relayConnectionId: outcome.remoteId, pairing: outcome.pairing, undo,
    };
  }

  /**
   * A new agent the directory did not take: its local rows go, and with `revoke` (the directory refused it) its
   * remote connection is revoked, best effort.
   */
  async discardCreatedAgent(created: CreatedAgentConnection, opts: { revoke: boolean }): Promise<void> {
    if (opts.revoke) await this.rollbackRemote(created.undo);
    await this.deps.store.abortConnectionCreate(created.connectionId, 'Not added to the account').catch(() => undefined);
  }

  /**
   * A remote connection for an existing agent (a reconnect). No local row is written: the caller installs one once
   * the directory took the connection, or discards it (discardDetached).
   */
  async createDetachedConnection(agent: AgentRow, input: ConnectionInput): Promise<DetachedConnection> {
    const vendor = agent.vendor as NewAgentInput['vendor'];
    const prep = await this.prepareConnection({ displayName: agent.display_name, vendor }, input);
    const req: ConnectRequest = {
      connectionId: this.deps.store.newId(),
      agent: { id: agent.id, handle: agent.handle, displayName: agent.display_name, vendor },
      input: prep.requestInput,
      credential: prep.credential,
    };
    const outcome = await this.createRemote(prep.connector, req);
    return {
      connectionId: req.connectionId, row: prep.row, outcome, relayConnectionId: outcome.remoteId,
      undo: { connector: prep.connector, req, outcome },
    };
  }

  /** A reconnect's connection the directory never took: revoked, best effort. */
  async discardDetached(d: DetachedConnection): Promise<void> {
    await this.rollbackRemote(d.undo);
  }

  /**
   * The v1 revoke of a connection the account directory never took (an agent that is not in the directory). Awaited;
   * a connection already gone counts as revoked. Throws the classified failure.
   */
  async revokeUnclaimed(connectionId: string): Promise<void> {
    const h = this.requireHandle(connectionId);
    const connector = this.connectorFor(h.connectorId);
    const a = connector.availability(h);
    if (!isConnectorCallable(a)) throw new ConnectorUnavailableError(a);
    await this.takeToken(connector, h);
    try {
      await connector.disconnect(h, { signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS) });
    } catch (err) {
      const e = asConnectorError(err);
      if (e.kind === 'not_found') return;
      throw await this.connectorFailure('connector-disconnect', err, { id: h.connectorId, version: h.connectorVersion }, null);
    }
  }

  // -------------------------------------------------------------------------
  // Control
  // -------------------------------------------------------------------------

  /** Allowed iff the current connection's DESCRIPTOR declares the verb (not gated on observation). */
  async control(agentId: string, verb: ControlVerb): Promise<void> {
    if (!this.deps.store.getAgentRow(agentId)) throw new AgentNotFoundError(agentId);
    const cur = this.deps.store.getCurrentConnection(agentId);
    if (!cur) throw new AgentNotSendableError('no_connection');
    if (cur.state === 'revoked') throw new AgentNotSendableError('revoked');
    const connector = this.connectorFor(cur.connector_id);
    const declared = parseCapabilities(cur.capabilities_json, connector.definition.capabilities).descriptor.control;
    if (!declared.includes(verb) || !connector.control) throw new ControlNotSupportedError(verb);
    const h = this.requireHandle(cur.id);
    const a = connector.availability(h);
    if (!isConnectorCallable(a)) throw new ConnectorUnavailableError(a);
    await this.takeToken(connector, h);
    try {
      await connector.control(h, verb, { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    } catch (err) {
      throw await this.connectorFailure('connector-control', err, { id: h.connectorId, version: h.connectorVersion }, cur.id);
    }
  }

  // -------------------------------------------------------------------------
  // Pairing cache
  // -------------------------------------------------------------------------

  /**
   * Remember a payload just issued for relay connection `relayConnectionId` under agent generation `generation`
   * (token and brief dropped).
   */
  rememberPairing(relayConnectionId: string, generation: number | null, payload: PairingPayload | null): void {
    if (!payload) return;
    const parsed = payload.pairingExpiresAt ? Date.parse(payload.pairingExpiresAt) : NaN;
    const expiresAtMs = Number.isNaN(parsed) ? this.nowMs() + PERSISTENT_AGENT_PAIRING_TTL_MS : parsed;
    this.pairings.set(relayConnectionId, {
      payload: { ...payload, oneTimeToken: null, instructionBrief: null }, generation, expiresAtMs,
    });
  }

  private forgetPairing(relayConnectionId: string | null | undefined): void {
    if (relayConnectionId) this.pairings.delete(relayConnectionId);
  }

  /**
   * The remembered payload of a local connection's relay connection (token and brief always null) while unexpired and
   * while the agent is still at the generation it was issued under.
   */
  getPairing(connectionId: string): PairingPayload | null {
    const row = this.deps.store.getConnectionRow(connectionId);
    const relayId = row?.remote_id ?? null;
    if (!row || relayId === null) return null;
    const e = this.pairings.get(relayId);
    if (!e) return null;
    const held = this.deps.store.getAgentRow(row.agent_id)?.relay_generation ?? null;
    if (this.nowMs() >= e.expiresAtMs || (e.generation !== null && held !== null && held > e.generation)) {
      this.pairings.delete(relayId);
      return null;
    }
    return { ...e.payload, connectionId, oneTimeToken: null, instructionBrief: null };
  }

  // -------------------------------------------------------------------------
  // Failure hooks
  // -------------------------------------------------------------------------

  /** A native connection's own credential was rejected. (Bridge connections never get 'auth'.) */
  async onAuthFailure(connectionId: string, err: ConnectorError): Promise<void> {
    const row = this.deps.store.getConnectionRow(connectionId);
    if (!row || row.credential_id === null) return;
    await this.deps.store.setConnectionState(connectionId, {
      state: 'auth_failed', errorKind: 'auth', lastError: err.message, authRetryAt: null, credentialStateIfAuth: 'auth_failed',
    });
  }

  /** The remote connection is gone or revoked (send/pull 404/409, doorbell 4410, directory refresh). */
  async onConnectionGone(connectionId: string, reason: ConnectorError | string): Promise<void> {
    const row = this.deps.store.getConnectionRow(connectionId);
    if (!row) return;
    const errorKind = typeof reason === 'string' ? reason : reason.kind;
    const lastError = typeof reason === 'string' ? 'The remote connection is gone.' : reason.message;
    await this.deps.store.setConnectionState(connectionId, { state: 'revoked', errorKind, lastError });
    this.forgetPairing(row.remote_id);
  }

  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------

  /**
   * Synchronous snapshot of what a previous process left unfinished. Taken at boot BEFORE this process can
   * start a connect of its own, so the (asynchronous) cleanup never touches work in progress.
   */
  captureBootState(): BootSnapshot {
    const { store } = this.deps;
    return {
      creating: store.listCreatingRemote().map((r) => r.id),
      swaps: store.listResumableSwaps().map((r) => r.id),
      revokes: store.listLeftoverRevokes().map((r) => r.id),
    };
  }

  /**
   * Removes what an interrupted connect left (its local rows), and every swap target an older build left (a
   * reconnect is now one inline replace): removed, and revoked first (best effort) only when that build cannot have
   * sent the directory's replace onto it yet (a later one may be the agent's connection there; the feed then brings it
   * back). A retired connection an older build was still revoking (nothing retries now) gets one best-effort revoke:
   * done, or given up, which the agent card shows. Acts only on rows of the snapshot that are still in that state.
   */
  async recoverOnBoot(snapshot: BootSnapshot = this.captureBootState()): Promise<void> {
    const { store } = this.deps;
    for (const id of snapshot.creating) {
      if (store.getConnectionRow(id)?.connect_state !== 'creating_remote') continue;
      await store.abortConnectionCreate(id, 'Interrupted while connecting').catch(() => undefined);
    }
    for (const id of snapshot.swaps) {
      const row = store.getConnectionRow(id);
      if (!row || row.swap_state === null) continue;
      if (row.remote_id !== null && SWAP_STATES_BEFORE_REPLACE.has(row.swap_state)) await this.revokeLeftover(id);
      await store.discardSwapTarget(id).catch((err: unknown) => {
        this.deps.logger.warn('[persistent-agents] could not remove a leftover reconnect', {
          connectionId: id, error: err instanceof Error ? err.name : 'unknown',
        });
      });
    }
    for (const id of snapshot.revokes) {
      const row = store.getConnectionRow(id);
      if (!row || row.is_current === 1 || row.remote_revoke_state !== 'pending') continue;
      const revoked = row.remote_id !== null && await this.revokeLeftover(id);
      await store.settleLeftoverRevoke(id, revoked).catch((err: unknown) => {
        this.deps.logger.warn('[persistent-agents] could not settle a leftover revoke', {
          connectionId: id, error: err instanceof Error ? err.name : 'unknown',
        });
      });
    }
  }

  /** A best-effort revoke at boot; true when the connection is revoked (or was already gone). */
  private async revokeLeftover(connectionId: string): Promise<boolean> {
    const h = this.deps.buildHandle(connectionId);
    const connector = h ? this.deps.registry.get(h.connectorId) : undefined;
    if (!h || !connector) return false;
    try {
      await connector.disconnect(h, { signal: AbortSignal.timeout(BOOT_REVOKE_TIMEOUT_MS) });
      return true;
    } catch (err) {
      if (err instanceof ConnectorError && err.kind === 'not_found') return true;
      this.deps.logger.info('[persistent-agents] a leftover connection could not be revoked', {
        connectionId, error: err instanceof ConnectorError ? err.kind : 'unexpected',
      });
      return false;
    }
  }
}
