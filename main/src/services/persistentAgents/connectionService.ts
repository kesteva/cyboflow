/**
 * ConnectionService — connect / verify / switch (the resumable swap) / cancel / disconnect / archive /
 * control / repair, remote-revoke retries and boot recovery for persistent-agent connections.
 *
 * The swap lives on the NEW connection `n` (swap_state):
 *   connecting → awaiting_verify → (n verified) fencing → reconciling → revoking_remote → activating → done.
 * An agent registered in the account directory is swapped by the directory's replace instead (AgentLifecycle);
 * this chain then leaves its swap alone (directoryManaged).
 * Every step is a compare-and-set in the store; when one returns false the swap was cancelled,
 * disconnected or failed underneath this chain, and nothing further is written. A Bridge connection being
 * retired is drained one last time before its remote revoke (the relay deletes the mailbox on revoke), and
 * a revoke that keeps failing never blocks activation: it is retried durably (runRevokeRetries).
 *
 * Pairing payloads are cached in memory only, always without the one-time token / brief.
 */
import type { LoggerLike } from '../../orchestrator/types';
import { PROBE_WINDOW_MS, type PersistentAgentStore, type ProtocolOneProbe } from '../../orchestrator/persistentAgents/persistentAgentStore';
import {
  PROBE_SENT_AT_KEY, parseCapabilities, parseRemote, parseVerifyFacts, type ConnectionRow, type NewConnectionRow,
} from '../../orchestrator/persistentAgents/rows';
import {
  PERSISTENT_AGENT_MAX_DISPLAY_NAME,
  PERSISTENT_AGENT_PAIRING_TTL_MS,
  REVOKE_SURFACE_AFTER,
  isConnectorCallable,
  type ConnectInput,
  type ConnectResultData,
  type ConnectionInput,
  type ControlVerb,
  type NewAgentInput,
  type PairingPayload,
  type SwitchConnectionInput,
  type VerifyView,
} from '../../../../shared/types/persistentAgents';
import type { DisconnectOutcome } from '../../orchestrator/persistentAgentsBridge';
import type { AgentConnector, ConnectRequest, ConnectRequestInput, ConnectionHandle, ReconcileItem } from './connectorContract';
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
  NoSwapInProgressError,
  PairingNotSupportedError,
  SwapInProgressError,
} from './errors';
import { isConnectionBound } from './legacyInboundMirror';
import { budgetKeyFor, type TokenBuckets } from './tokenBucket';

export const REVOKE_BACKOFF_MS = [30_000, 120_000, 600_000, 3_600_000, 21_600_000] as const;
export const REVOKE_MAX_ATTEMPTS = 20;
export { REVOKE_SURFACE_AFTER };
export const DRAIN_BUDGET_MS = 20_000;
export const CONNECT_TIMEOUT_MS = 15_000;
export const CALL_TIMEOUT_MS = 15_000;
export const SWAP_REVOKE_TIMEOUT_MS = 10_000;
export const REVOKE_TIMEOUT_MS = 15_000;
/** A revoke refused without network (gate closed, account mismatch): retried later, attempt not counted. */
export const REVOKE_PAUSED_RETRY_MS = 10 * 60_000;
export const REVOKE_MISSING_CONNECTOR_RETRY_MS = 6 * 3_600_000;
const NOT_COUNTED_KINDS = new Set(['paused', 'device_auth', 'not_entitled', 'upgrade_required']);
/**
 * The remote_json key holding the pairing (its latest pairing fact, epoch ms) a directory probe was last sent for:
 * one automatic test message per pairing of a bound connection.
 */
export const DIRECTORY_PROBE_FOR_KEY = 'directoryProbeFor';
/**
 * The remote_json key holding when a directory probe last went out for the agent's current connection (epoch ms),
 * written by AgentLifecycle.probe for every directory probe, the manual "Send a test message" included.
 */
export const DIRECTORY_PROBE_SENT_AT_KEY = 'directoryProbeSentAt';
/** A directory probe that failed is tried again no sooner than this (feed runs and maintenance call often). */
export const DIRECTORY_PROBE_RETRY_MS = 2 * 60_000;

/** Epoch ms of a pairing fact stored in remote_json (an ISO string or epoch ms), else null. */
function factMs(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v !== '') {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

/**
 * When the vendor's app last paired with a connection (epoch ms), from the pairing facts in its remote_json: the
 * pair call and the paired client. Null when it has not paired (a repair clears both).
 */
function latestPairingMs(remote: Record<string, unknown>): number | null {
  const called = factMs(remote.pairCalledAt);
  const pc = remote.pairedClient;
  const client = pc !== null && typeof pc === 'object' ? factMs((pc as Record<string, unknown>).pairedAt) ?? 0 : null;
  if (called === null && client === null) return null;
  return Math.max(called ?? 0, client ?? 0);
}

/** What reads a connection's own mailbox (the read-only protocol-1 pull of a connection not bound yet). */
export interface ConnectionInboundHooks {
  /** Read this connection's mailbox now. */
  kick(connectionId: string): void;
  /** A fresh pairing or a repair: read it actively for a while. */
  noteActive(connectionId: string): void;
  /** Read what the mailbox still holds before it is revoked (bounded; never throws). */
  drainNow(connectionId: string, opts?: { maxPages?: number; signal?: AbortSignal }): Promise<{ pages: number; complete: boolean }>;
}

export interface ConnectionServiceDeps {
  store: PersistentAgentStore;
  registry: ConnectorRegistry;
  credentials: Pick<CredentialService, 'add' | 'version'>;
  buildHandle(connectionId: string): ConnectionHandle | null;
  budget: TokenBuckets;
  pump: ConnectionInboundHooks;
  /** The post outbox: posts held back while a connection was not usable may go now. */
  outbox: { kick(agentId: string): void };
  /**
   * True when the agent's connection lifecycle goes through the account directory (it is registered there): its
   * swap is finished by the directory's replace, never by the local chain, so this service leaves it alone.
   */
  directoryManaged?: (agentId: string) => boolean;
  /**
   * Queue the account directory's probe to an agent's current connection (AgentLifecycle.probe): the automatic test
   * message for a connection already bound to agent threads. Without it, a bound connection gets none.
   */
  directoryProbe?: (agentId: string) => Promise<unknown>;
  /**
   * A swap target's remote connection was just created (switchConnection). The composition starts the directory's
   * replace from here when the agent has no live connection to protect. Called synchronously; must not throw.
   */
  onSwitchCreated?: (agentId: string, connectionId: string) => void;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  logger: LoggerLike;
  captureSeamError: (seam: string, err: unknown, tags?: Record<string, string>) => void;
}

/** Unfinished work found at boot (see captureBootState). */
export interface BootSnapshot { creating: string[]; swaps: Array<{ id: string; swapState: string | null }> }

type RevokeAttempt = { ok: true } | { ok: false; error: ConnectorError; missingConnector?: boolean };

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export class ConnectionService {
  private readonly pairings = new Map<string, { payload: PairingPayload; expiresAtMs: number }>();
  private readonly chains = new Map<string, Promise<void>>();
  private revokeRetriesRunning = false;
  /** Directory probes in flight, and when one last failed, per connection (in memory: a restart may try again). */
  private readonly directoryProbesInFlight = new Set<string>();
  private readonly directoryProbeFailedAt = new Map<string, number>();

  constructor(private readonly deps: ConnectionServiceDeps) {}

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private nowMs(): number {
    return this.deps.now().getTime();
  }

  private isoIn(ms: number): string {
    return new Date(this.nowMs() + ms).toISOString();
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

  private rememberPairing(connectionId: string, payload: PairingPayload | null): void {
    if (!payload) return;
    const parsed = payload.pairingExpiresAt ? Date.parse(payload.pairingExpiresAt) : NaN;
    const expiresAtMs = Number.isNaN(parsed) ? this.nowMs() + PERSISTENT_AGENT_PAIRING_TTL_MS : parsed;
    this.pairings.set(connectionId, { payload: { ...payload, oneTimeToken: null, instructionBrief: null }, expiresAtMs });
  }

  private forgetPairing(connectionId: string | null | undefined): void {
    if (connectionId) this.pairings.delete(connectionId);
  }

  private displayNameOf(connectorId: string): string {
    return this.deps.registry.getDefinition(connectorId)?.displayName ?? connectorId;
  }

  /** Validation shared by connect and switchConnection; resolves (or creates) the credential. */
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

  /** Remote connect + txn B, with rollback of the remote object and txn C when either fails. */
  private async connectRemote(connector: AgentConnector, req: ConnectRequest): Promise<PairingPayload | null> {
    let outcome;
    try {
      outcome = await connector.connect(req, { signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS) });
    } catch (err) {
      await this.deps.store.abortConnectionCreate(req.connectionId, 'Could not create the connection').catch(() => undefined);
      throw await this.connectorFailure('connector-connect', err, connector.definition, null);
    }
    try {
      await this.deps.store.completeConnectionCreate(req.connectionId, outcome);
    } catch (err) {
      try {
        await connector.rollbackConnect?.(req, outcome, { signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS) });
      } catch {
        // best-effort; the remote object expires unpaired
      }
      await this.deps.store.abortConnectionCreate(req.connectionId, 'Could not save the connection').catch(() => undefined);
      throw err;
    }
    // Disconnected, archived or cancelled while the remote create was outstanding: the row is revoked and
    // completeConnectionCreate queued the new remote object's revoke. Its pairing code is never handed out.
    if (this.deps.store.getConnectionRow(req.connectionId)?.state === 'revoked') return null;
    this.rememberPairing(req.connectionId, outcome.pairing);
    this.deps.pump.noteActive(req.connectionId);
    this.deps.pump.kick(req.connectionId);
    return outcome.pairing;
  }

  // -------------------------------------------------------------------------
  // Connect / verify
  // -------------------------------------------------------------------------

  async connect(input: ConnectInput): Promise<ConnectResultData> {
    const displayName = input.agent.displayName.trim();
    if (displayName.length < 1 || displayName.length > PERSISTENT_AGENT_MAX_DISPLAY_NAME || CONTROL_RE.test(displayName)) {
      throw new InvalidAgentInputError('Keep the name under 80 characters.', { field: 'displayName' });
    }
    const prep = await this.prepareConnection({ displayName, vendor: input.agent.vendor }, input.connection);
    const created = await this.deps.store.createAgent({ agent: { ...input.agent, displayName }, connection: prep.row });
    const req: ConnectRequest = {
      connectionId: created.connectionId,
      agent: { id: created.agentId, handle: created.handle, displayName, vendor: input.agent.vendor },
      input: prep.requestInput,
      credential: prep.credential,
    };
    const pairing = await this.connectRemote(prep.connector, req);
    this.deps.logger.info('[persistent-agents] connected', { agentId: created.agentId, connectionId: created.connectionId });
    return { agentId: created.agentId, connectionId: created.connectionId, pairing };
  }

  async verify(connectionId: string): Promise<VerifyView> {
    const row = this.deps.store.getConnectionRow(connectionId);
    if (!row) throw new ConnectionNotFoundError(connectionId);
    if (row.state === 'revoked') throw new AgentNotSendableError('revoked');
    const connector = this.connectorFor(row.connector_id);
    const h = this.requireHandle(connectionId);
    const a = connector.availability(h);
    if (!isConnectorCallable(a)) throw new ConnectorUnavailableError(a);
    await this.takeToken(connector, h);
    let outcome;
    try {
      outcome = await connector.verify(h, { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    } catch (err) {
      throw await this.connectorFailure('connector-verify', err, { id: h.connectorId, version: h.connectorVersion }, connectionId);
    }
    const { probe } = await this.deps.store.applyVerifyOutcome(connectionId, outcome);
    const probeQueued = probe !== null && (await this.sendProtocolOneProbe(connector, h, probe));
    this.deps.pump.kick(connectionId);
    const after = this.deps.store.getConnectionRow(connectionId) ?? row;
    const h2 = this.deps.buildHandle(connectionId);
    let facts = parseVerifyFacts(after.verify_json);
    if (connector.describeFacts && h2) {
      try {
        facts = connector.describeFacts(h2);
      } catch {
        // keep the stored facts
      }
    }
    return {
      connectionId,
      state: h2?.state ?? 'pending',
      facts,
      probeQueued,
    };
  }

  /**
   * The vendor just paired with (or confirmed the pairing of) a connection, as a read of its mailbox showed: send
   * the verification probe at once, so the user does not have to find "Send a test message". Only for a connection
   * of this computer that still needs its round trip and gets it from the probe: a swap target awaiting
   * verification, or the agent's current connection while it is pending. Never for a directory mirror, a revoked or
   * verified connection, or while a probe sent in the last PROBE_WINDOW_MS is still outstanding (verify also
   * enforces the window). A connection already bound to agent threads gets the directory's probe instead, once per
   * pairing (see directoryProbeAfterPairing). Never throws; returns whether a probe was sent.
   */
  async probeAfterPairing(connectionId: string): Promise<boolean> {
    const row = this.deps.store.getConnectionRow(connectionId);
    if (!row || row.kind !== 'bridge' || row.state !== 'pending' || row.connect_state !== null || row.remote_id === null) return false;
    const remote = parseRemote(row.remote_json);
    if (remote.directoryMirror === true) return false;
    if ((row.bind_state ?? 'unbound') !== 'unbound') return this.directoryProbeAfterPairing(row, remote);
    const needsRoundTrip = row.swap_state === 'awaiting_verify' || (row.is_current === 1 && row.swap_state === null);
    if (!needsRoundTrip) return false;
    const sentAt = remote[PROBE_SENT_AT_KEY];
    const last = typeof sentAt === 'string' ? Date.parse(sentAt) : Number.NaN;
    if (Number.isFinite(last) && this.nowMs() - last < PROBE_WINDOW_MS) return false;
    try {
      const v = await this.verify(connectionId);
      if (v.probeQueued) this.deps.logger.info('[persistent-agents] verification probe sent after pairing', { connectionId });
      return v.probeQueued;
    } catch (err) {
      this.deps.logger.info('[persistent-agents] verification probe after pairing not sent', {
        connectionId, error: err instanceof ConnectorError ? err.kind : err instanceof Error ? err.name : 'unknown',
      });
      return false;
    }
  }

  /**
   * The automatic test message for this machine's own Bridge connections already bound to agent threads (a switch
   * the directory finished before the new connection verified, or a connection bound while it was still pending):
   * probeAfterPairing for each. The read-only pull that reports a pairing stops at the bind, so the composition
   * calls this after each applied feed run (which brings the directory's pairing facts) and from maintenance.
   * Never throws; returns the connections probed.
   */
  async probeBoundAfterPairing(): Promise<string[]> {
    const sent: string[] = [];
    if (!this.deps.directoryProbe) return sent;
    for (const def of this.deps.registry.list()) {
      if (def.kind !== 'bridge') continue;
      for (const row of this.deps.store.listHandleRows(def.id)) {
        if (row.is_current !== 1 || row.state !== 'pending' || (row.bind_state ?? 'unbound') !== 'bound') continue;
        if (await this.probeAfterPairing(row.id)) sent.push(row.id);
      }
    }
    return sent;
  }

  /**
   * One directory probe (POST /agents/:id/probe) for a bound, pending, current connection of an agent in the account
   * directory, once the vendor's app paired with it: at most once per pairing (DIRECTORY_PROBE_FOR_KEY records the
   * pairing it was sent for, so a new pairing after a repair gets its own; pairingAlreadyProbed also counts a manual
   * directory probe and a protocol-1 probe sent before the bind), one at a time per connection, and no
   * sooner than DIRECTORY_PROBE_RETRY_MS after one that failed (the directory refuses while another operation runs on
   * the agent, or while the bind has not finished). Its pickup verifies the connection through the feed.
   */
  private async directoryProbeAfterPairing(row: ConnectionRow, remote: Record<string, unknown>): Promise<boolean> {
    const probe = this.deps.directoryProbe;
    if (!probe || row.bind_state !== 'bound' || row.is_current !== 1 || row.swap_state !== null) return false;
    if (!this.deps.directoryManaged?.(row.agent_id)) return false;
    const pairing = latestPairingMs(remote);
    if (pairing === null) return false;
    if (this.pairingAlreadyProbed(remote, pairing)) return false;
    if (this.directoryProbesInFlight.has(row.id)) return false;
    const failedAt = this.directoryProbeFailedAt.get(row.id);
    if (failedAt !== undefined && this.nowMs() - failedAt < DIRECTORY_PROBE_RETRY_MS) return false;
    this.directoryProbesInFlight.add(row.id);
    try {
      await probe(row.agent_id);
      this.directoryProbeFailedAt.delete(row.id);
      await this.deps.store.patchRemote(row.id, { [DIRECTORY_PROBE_FOR_KEY]: pairing }).catch(() => undefined);
      this.deps.logger.info('[persistent-agents] verification probe sent through the directory after pairing', { connectionId: row.id });
      return true;
    } catch (err) {
      this.directoryProbeFailedAt.set(row.id, this.nowMs());
      this.deps.logger.info('[persistent-agents] verification probe through the directory not sent', {
        connectionId: row.id, error: err instanceof ConnectorError ? err.code ?? err.kind : err instanceof Error ? err.name : 'unknown',
      });
      return false;
    } finally {
      this.directoryProbesInFlight.delete(row.id);
    }
  }

  /**
   * Whether the pairing at `pairing` (epoch ms) already got its test message, so the directory probe is not sent on
   * top of it: an automatic directory probe recorded for this pairing (DIRECTORY_PROBE_FOR_KEY), any directory probe
   * sent at or after it (DIRECTORY_PROBE_SENT_AT_KEY, the manual one included), or a protocol-1 probe sent while
   * the connection was not bound yet (PROBE_SENT_AT_KEY) at or after it or still inside PROBE_WINDOW_MS. A probe
   * held back only by the window goes out on a later pass once the window closes.
   */
  private pairingAlreadyProbed(remote: Record<string, unknown>, pairing: number): boolean {
    const sentFor = remote[DIRECTORY_PROBE_FOR_KEY];
    if (typeof sentFor === 'number' && sentFor >= pairing) return true;
    const directorySentAt = factMs(remote[DIRECTORY_PROBE_SENT_AT_KEY]);
    if (directorySentAt !== null && directorySentAt >= pairing) return true;
    const protocolOneSentAt = factMs(remote[PROBE_SENT_AT_KEY]);
    if (protocolOneSentAt === null) return false;
    return protocolOneSentAt >= pairing || this.nowMs() - protocolOneSentAt < PROBE_WINDOW_MS;
  }

  /**
   * Send a verification probe to a connection that is not bound to agent threads yet, through the connector's
   * idempotent protocol-1 outbound path (the reconcile re-post: the probe's id is its envelope id). It is not a
   * user post (those are held until the bind): it is the envelope whose pickup, followed by a reply, is the
   * connection's round-trip evidence. Returns whether the relay took it; a failure releases the probe window so
   * the next verify tries again, and a 426 connection_bound records the connection as bound elsewhere. A probe the
   * relay took is written into the agent's home thread at once (store.recordLegacyProbe), before any reply to it
   * can be mirrored, so the thread shows the test message above the reply.
   */
  private async sendProtocolOneProbe(connector: AgentConnector, h: ConnectionHandle, probe: ProtocolOneProbe): Promise<boolean> {
    const item: ReconcileItem = {
      messageId: probe.messageId, contentHash: '', createdAt: this.deps.now().toISOString(), body: probe.body, links: [],
      kind: 'text',
    };
    try {
      const [res] = await connector.reconcile(h, [item], item.createdAt, { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
      if (res?.outcome === 'found') {
        await this.deps.store.recordLegacyProbe(h.connectionId, {
          messageId: probe.messageId, body: probe.body, at: item.createdAt, sentAt: res.receipt.acceptedAt,
        }).catch((err: unknown) => {
          this.deps.logger.warn('[persistent-agents] verification probe sent but not recorded in the thread', {
            connectionId: h.connectionId, error: err instanceof Error ? err.name : 'unknown',
          });
        });
        return true;
      }
      this.deps.logger.warn('[persistent-agents] verification probe refused', { connectionId: h.connectionId });
    } catch (err) {
      if (isConnectionBound(err)) await this.deps.store.recordConnectionBindState(h.connectionId, 'importing').catch(() => false);
      this.deps.logger.info('[persistent-agents] verification probe not sent', {
        connectionId: h.connectionId, error: err instanceof ConnectorError ? err.kind : 'unexpected',
      });
    }
    await this.deps.store.clearProbeWindow(h.connectionId).catch(() => undefined);
    return false;
  }

  // -------------------------------------------------------------------------
  // Swap
  // -------------------------------------------------------------------------

  async switchConnection(input: SwitchConnectionInput): Promise<ConnectResultData> {
    const agent = this.deps.store.getAgentRow(input.agentId);
    if (!agent) throw new AgentNotFoundError(input.agentId);
    if (agent.archived_at !== null) throw new AgentNotSendableError('archived');
    if (!this.deps.store.getCurrentConnection(input.agentId)) throw new AgentNotSendableError('no_connection');
    if (this.deps.store.getSwapTarget(input.agentId)) throw new SwapInProgressError(input.agentId);
    const vendor = agent.vendor as NewAgentInput['vendor'];
    const prep = await this.prepareConnection({ displayName: agent.display_name, vendor }, input.connection);
    const { connectionId } = await this.deps.store.createPendingConnection(input.agentId, prep.row);
    const req: ConnectRequest = {
      connectionId,
      agent: { id: agent.id, handle: agent.handle, displayName: agent.display_name, vendor },
      input: prep.requestInput,
      credential: prep.credential,
    };
    const pairing = await this.connectRemote(prep.connector, req);
    this.deps.logger.info('[persistent-agents] switch started', { agentId: agent.id, connectionId });
    try {
      this.deps.onSwitchCreated?.(agent.id, connectionId);
    } catch (err) {
      this.deps.captureSeamError('persistent-agents-switch', err, { errorKind: 'switch_created_listener' });
    }
    return { agentId: agent.id, connectionId, pairing };
  }

  async cancelSwitch(agentId: string): Promise<void> {
    const n = this.deps.store.getSwapTarget(agentId);
    if (!n) throw new NoSwapInProgressError(agentId);
    const ok = await this.deps.store.failSwap(n.id, 'Switch cancelled', {
      revokeNew: true, fromStates: ['connecting', 'awaiting_verify'],
    });
    if (!ok) throw new NoSwapInProgressError(agentId, 'The switch is already finishing.');
    this.forgetPairing(n.id);
  }

  /** Advances an awaiting_verify swap once its new connection verified (the read-only pull → becameVerified). */
  async onConnectionVerified(connectionId: string): Promise<void> {
    const n = this.deps.store.getConnectionRow(connectionId);
    if (!n || n.swap_state !== 'awaiting_verify') return;
    if (this.deps.directoryManaged?.(n.agent_id)) return;
    if (!(await this.deps.store.markSwapState(connectionId, 'awaiting_verify', 'fencing'))) return;
    await this.continueSwap(connectionId);
  }

  /** Run the rest of a swap from its persisted state. One chain per swap target at a time. */
  private continueSwap(n: string): Promise<void> {
    const existing = this.chains.get(n);
    if (existing) return existing;
    const chain = this.runSwapChain(n)
      .catch((err: unknown) => {
        this.deps.logger.warn('[persistent-agents] swap step failed; it resumes at the next boot', {
          connectionId: n, error: err instanceof Error ? err.name : 'unknown',
        });
      })
      .finally(() => this.chains.delete(n));
    this.chains.set(n, chain);
    return chain;
  }

  private async runSwapChain(n: string): Promise<void> {
    const { store } = this.deps;
    const row = store.getConnectionRow(n);
    if (!row || row.swap_state === null) return;
    const o = row.swap_from_connection_id;
    let state = row.swap_state;

    if (state === 'fencing') {
      // No local outbox to fence any more: the step only moves the persisted state on.
      if (!(await store.markSwapState(n, 'fencing', 'reconciling'))) return;
      state = 'reconciling';
    }
    if (state === 'reconciling') {
      // Nothing to reconcile here: the agent's posts belong to its home thread. The pre-thread sends the old
      // connection's mailbox still held for the vendor go with it at the revoke; activateSwap settles them.
      if (!(await store.markSwapState(n, 'reconciling', 'revoking_remote'))) return;
      state = 'revoking_remote';
    }
    if (state === 'revoking_remote') {
      const orow = o !== null ? store.getConnectionRow(o) : null;
      if (orow && orow.remote_revoke_state === null) {
        await store.beginRemoteRevoke(orow.id, new Date(this.nowMs()).toISOString());
        const r = await this.revokeRemoteOnce(orow.id, SWAP_REVOKE_TIMEOUT_MS);
        await this.recordRevoke(orow.id, r);
      }
      if (!(await store.markSwapState(n, 'revoking_remote', 'activating'))) return;
      state = 'activating';
    }
    if (state === 'activating') {
      const current = store.getConnectionRow(n);
      const from = o !== null ? store.getConnectionRow(o) : null;
      const names = {
        to: this.displayNameOf(current?.connector_id ?? ''),
        from: from ? this.displayNameOf(from.connector_id) : 'the previous connection',
      };
      if (!(await store.activateSwap(n, names))) return;
      this.forgetPairing(o);
      this.deps.pump.kick(n);
      if (current) this.deps.outbox.kick(current.agent_id);
      this.deps.logger.info('[persistent-agents] switch completed', { agentId: current?.agent_id, connectionId: n });
    }
  }

  // -------------------------------------------------------------------------
  // Remote revoke
  // -------------------------------------------------------------------------

  /**
   * One remote revoke attempt. A Bridge connection is drained first (bounded): replies, delivery
   * reports and pickup receipts that reached its mailbox after the last poll are stored before the relay
   * deletes the mailbox. The drain result never blocks the revoke.
   */
  private async revokeRemoteOnce(connectionId: string, timeoutMs: number): Promise<RevokeAttempt> {
    const h = this.deps.buildHandle(connectionId);
    const connector = h ? this.deps.registry.get(h.connectorId) : undefined;
    if (!h || !connector) {
      return { ok: false, error: new ConnectorError('paused', 'Connector disabled', { code: 'disabled' }), missingConnector: true };
    }
    if (h.kind === 'bridge') {
      const deadline = AbortSignal.timeout(timeoutMs + DRAIN_BUDGET_MS);
      const drain = await this.deps.pump.drainNow(connectionId, { maxPages: 50, signal: deadline });
      if (!drain.complete) this.deps.logger.info('[persistent-agents] final drain incomplete before revoke', { connectionId, pages: drain.pages });
    }
    const fresh = this.deps.buildHandle(connectionId) ?? h;
    const a = connector.availability(fresh);
    if (!isConnectorCallable(a)) {
      return { ok: false, error: new ConnectorError('paused', a.message ?? 'Paused', { code: a.state }) };
    }
    const key = budgetKeyFor(this.deps.budget, connector, fresh);
    if (!(await this.deps.budget.take(key, 5_000))) {
      return { ok: false, error: new ConnectorError('rate_limited', 'Too many requests', { retryAfterMs: 60_000 }) };
    }
    try {
      await connector.disconnect(fresh, { signal: AbortSignal.timeout(timeoutMs) });
      return { ok: true };
    } catch (err) {
      const e = asConnectorError(err);
      if (e.kind === 'not_found') return { ok: true };
      return { ok: false, error: e };
    }
  }

  private async recordRevoke(connectionId: string, r: RevokeAttempt): Promise<void> {
    const { store } = this.deps;
    if (r.ok) {
      await store.recordRemoteRevoke(connectionId, { ok: true });
      return;
    }
    if (r.missingConnector) {
      await store.recordRemoteRevoke(connectionId, {
        ok: false, error: 'Connector disabled', nextAt: this.isoIn(REVOKE_MISSING_CONNECTOR_RETRY_MS), countAttempt: false,
      });
      return;
    }
    if (NOT_COUNTED_KINDS.has(r.error.kind)) {
      await store.recordRemoteRevoke(connectionId, {
        ok: false, error: r.error.message, nextAt: this.isoIn(REVOKE_PAUSED_RETRY_MS), countAttempt: false,
      });
      return;
    }
    const attempts = store.getConnectionRow(connectionId)?.remote_revoke_attempts ?? 0;
    const nextAt = attempts + 1 >= REVOKE_MAX_ATTEMPTS
      ? null
      : this.isoIn(Math.max(REVOKE_BACKOFF_MS[Math.min(attempts, REVOKE_BACKOFF_MS.length - 1)], r.error.retryAfterMs ?? 0));
    await store.recordRemoteRevoke(connectionId, { ok: false, error: r.error.message, nextAt });
  }

  /** Durable remote-revoke retries (the composition's maintenance tick calls this every 30 s). */
  async runRevokeRetries(): Promise<void> {
    if (this.revokeRetriesRunning) return;
    this.revokeRetriesRunning = true;
    try {
      for (const row of this.deps.store.listRevokeDue(new Date(this.nowMs()).toISOString())) {
        try {
          const r = await this.revokeRemoteOnce(row.id, REVOKE_TIMEOUT_MS);
          await this.recordRevoke(row.id, r);
        } catch (err) {
          this.deps.logger.warn('[persistent-agents] revoke retry failed', { connectionId: row.id, error: err instanceof Error ? err.name : 'unknown' });
        }
      }
    } finally {
      this.revokeRetriesRunning = false;
    }
  }

  // -------------------------------------------------------------------------
  // Disconnect / archive / control / repair
  // -------------------------------------------------------------------------

  async disconnect(agentId: string): Promise<DisconnectOutcome> {
    const res = await this.deps.store.disconnectAgent(agentId);
    const row = this.deps.store.getConnectionRow(res.connectionId);
    if (row?.remote_revoke_state === 'pending') {
      const r = await this.revokeRemoteOnce(res.connectionId, REVOKE_TIMEOUT_MS);
      await this.recordRevoke(res.connectionId, r);
    }
    this.forgetPairing(res.connectionId);
    const after = this.deps.store.getConnectionRow(res.connectionId);
    this.deps.logger.info('[persistent-agents] disconnected', { agentId, connectionId: res.connectionId });
    return {
      connectionId: res.connectionId,
      remoteRevoke: after?.remote_revoke_state === 'done' ? 'done' : 'pending',
      offerForgetCredentialId: res.lastReference ? res.credentialId : null,
    };
  }

  async archive(agentId: string): Promise<void> {
    if (!this.deps.store.getAgentRow(agentId)) throw new AgentNotFoundError(agentId);
    const cur = this.deps.store.getCurrentConnection(agentId);
    if (cur && cur.state !== 'revoked') await this.disconnect(agentId);
    await this.deps.store.archiveAgent(agentId);
  }

  /**
   * Allowed iff the current connection's DESCRIPTOR declares the verb (not gated on observation), and this machine
   * made the connection: a connection mirrored from the account directory holds no secret and the account carries
   * no vendor control, so nothing is sent for it.
   */
  async control(agentId: string, verb: ControlVerb): Promise<void> {
    if (!this.deps.store.getAgentRow(agentId)) throw new AgentNotFoundError(agentId);
    const cur = this.deps.store.getCurrentConnection(agentId);
    if (!cur) throw new AgentNotSendableError('no_connection');
    if (cur.state === 'revoked') throw new AgentNotSendableError('revoked');
    if (parseRemote(cur.remote_json).directoryMirror === true) throw new ControlNotSupportedError(verb);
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

  async repairPairing(connectionId: string): Promise<PairingPayload> {
    const row = this.deps.store.getConnectionRow(connectionId);
    if (!row) throw new ConnectionNotFoundError(connectionId);
    if (row.state === 'revoked') throw new AgentNotSendableError('revoked');
    const connector = this.connectorFor(row.connector_id);
    if (!connector.repairPairing) throw new PairingNotSupportedError(row.connector_id);
    const h = this.requireHandle(connectionId);
    const a = connector.availability(h);
    if (!isConnectorCallable(a)) throw new ConnectorUnavailableError(a);
    await this.takeToken(connector, h);
    let r;
    try {
      r = await connector.repairPairing(h, { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    } catch (err) {
      throw await this.connectorFailure('connector-repair', err, { id: h.connectorId, version: h.connectorVersion }, connectionId);
    }
    await this.deps.store.applyRepair(connectionId, r);
    this.rememberPairing(connectionId, r.pairing);
    this.deps.pump.noteActive(connectionId);
    this.deps.pump.kick(connectionId);
    return r.pairing;
  }

  /**
   * A re-pairing the account directory performed (AgentLifecycle.repair): remember its payload like a local
   * repair's (token and brief dropped), poll the connection actively, and return the payload for the caller.
   */
  notePairing(connectionId: string, payload: PairingPayload): PairingPayload {
    this.rememberPairing(connectionId, payload);
    this.deps.pump.noteActive(connectionId);
    this.deps.pump.kick(connectionId);
    return payload;
  }

  /** The remembered payload (token and brief always null) while unexpired. */
  getPairing(connectionId: string): PairingPayload | null {
    const e = this.pairings.get(connectionId);
    if (!e) return null;
    if (this.nowMs() >= e.expiresAtMs) {
      this.pairings.delete(connectionId);
      return null;
    }
    return { ...e.payload, oneTimeToken: null, instructionBrief: null };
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
    this.forgetPairing(connectionId);
  }

  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------

  /**
   * Synchronous snapshot of what a previous process left unfinished. Taken at boot BEFORE this process can
   * start a connect or a switch of its own, so the (asynchronous) recovery never aborts work in progress.
   */
  captureBootState(): BootSnapshot {
    const { store } = this.deps;
    return {
      creating: store.listCreatingRemote().map((r) => r.id),
      swaps: store.listResumableSwaps().filter((r) => r.connect_state === null).map((r) => ({ id: r.id, swapState: r.swap_state })),
    };
  }

  /**
   * Aborts creates a crash interrupted and resumes swaps, acting only on rows of the snapshot that are still in
   * the snapshotted state (a directory-managed agent's swap is left to the directory's replace).
   */
  async recoverOnBoot(snapshot: BootSnapshot = this.captureBootState()): Promise<void> {
    const { store } = this.deps;
    for (const id of snapshot.creating) {
      if (store.getConnectionRow(id)?.connect_state !== 'creating_remote') continue;
      await store.abortConnectionCreate(id, 'Interrupted while connecting').catch(() => undefined);
    }
    const chains: Promise<void>[] = [];
    for (const s of snapshot.swaps) {
      const n = store.getConnectionRow(s.id);
      if (!n || n.swap_state !== s.swapState) continue;
      chains.push(this.resumeSwap(n));
    }
    await Promise.all(chains);
  }

  private async resumeSwap(n: ConnectionRow): Promise<void> {
    if (this.deps.directoryManaged?.(n.agent_id)) return;
    switch (n.swap_state) {
      case 'connecting':
        // A 'connecting' row whose create finished cannot make progress (never written normally): fail it.
        await this.deps.store.failSwap(n.id, 'Interrupted while connecting', { revokeNew: true, fromStates: ['connecting'] });
        return;
      case 'awaiting_verify':
        if (n.state === 'verified') await this.onConnectionVerified(n.id);
        return;
      case 'fencing':
      case 'reconciling':
      case 'revoking_remote':
      case 'activating':
        await this.continueSwap(n.id);
        return;
      default:
        return;
    }
  }
}
