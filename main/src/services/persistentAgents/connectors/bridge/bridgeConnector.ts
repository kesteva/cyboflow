/**
 * The cyboflow Bridge connector: an AgentConnector over the relay's desktop API. Since the account directory became
 * the authority on a connection, the connector only creates a connection (POST /bridge/v1/connections), revokes one
 * the directory never took (the v1 revoke), describes the verify checklist from the directory's facts, and builds the
 * pairing payload of a re-pairing the directory performed.
 *
 * - Every public method checks availability first and refuses WITHOUT network when the Bridge is not
 *   callable (kill switch, signed out, locked, revoked, relay gate, other account, unreadable record).
 * - Every call honours `o.signal`: budget wait, fetch, lock wait and revoke retry sleep.
 */
import { PAIRING_TTL_MS } from '../../../../../../shared/types/relayProtocol';
import {
  isConnectorCallable,
  PAIRING_DISPLAY_SAFETY_MS,
  vendorAppName,
  type BridgePairingPayload,
  type ConnectorAvailability,
  type VerifyFact,
} from '../../../../../../shared/types/persistentAgents';
import type { LoggerLike } from '../../../../orchestrator/types';
import type { CloudAccountHandle } from '../../../cloud/cloudAccountHandle';
import type {
  AgentConnector,
  ConnectionHandle,
  ConnectorCallOptions,
  ConnectOutcome,
  ConnectRequest,
} from '../../connectorContract';
import { ConnectorError } from '../../connectorErrors';
import {
  bridgeRemoteMatchesAccount,
  parseBridgeRemote,
  sanitizeClientName,
  sanitizeLabel,
  type BridgeRemoteV1,
} from './bridgeRemote';
import type { BridgeAvailabilityDetail, BridgeRuntime } from './bridgeRuntime';
import { BRIDGE_COPY } from './copy';
import {
  BRIDGE_BUDGET_KEY,
  CONNECT_INIT_FAILED_RETRIES,
  RELAY_BUDGET_CAPACITY,
  RELAY_BUDGET_REFILL_PER_MIN,
  REVOKE_DEFAULT_RETRY_MS,
  REVOKE_INLINE_ATTEMPTS,
} from './constants';
import { BRIDGE_DEFINITION } from './descriptor';
import { buildHttpInstructionBrief } from './instructionBrief';
import { isRelayHttpError, toConnectorError } from './relayErrors';
import type { RelayClient } from './relayClient';
import type { CaptureSeamErrorFn } from './types';

export interface BridgeConnectorDeps {
  relay: RelayClient;
  runtime: Pick<BridgeRuntime, 'availabilityDetail' | 'signal'>;
  cloud: Pick<CloudAccountHandle, 'getDevice'>;
  captureSeamError: CaptureSeamErrorFn;
  logger: LoggerLike;
  now?: () => number;
  /** Terminal teardown of the owning Bridge (quit only). */
  onDispose?: () => void;
}

class SleepAborted extends Error {
  constructor() {
    super('sleep aborted');
    this.name = 'AbortError';
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new SleepAborted());
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(t);
      reject(new SleepAborted());
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    (t as { unref?: () => void }).unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function timeoutError(): ConnectorError {
  return new ConnectorError('retryable', 'Bridge call timed out', { code: 'timeout', maybeDelivered: false });
}

function isoOrNull(ms: number): string | null {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

export class BridgeConnector implements AgentConnector {
  readonly definition = BRIDGE_DEFINITION;
  private readonly now: () => number;
  private readonly locks = new Map<string, Promise<void>>();
  private readonly invalidRemoteCaptured = new Set<string>();

  constructor(private readonly deps: BridgeConnectorDeps) {
    this.now = deps.now ?? Date.now;
  }

  // ---- availability -------------------------------------------------------------------------------

  private availabilityFor(h?: ConnectionHandle): BridgeAvailabilityDetail {
    const account = this.deps.runtime.availabilityDetail();
    if (!h || !isConnectorCallable(account.availability)) return account;
    const remote = parseBridgeRemote(h.remote);
    if (remote === null) {
      if (!this.invalidRemoteCaptured.has(h.connectionId)) {
        this.invalidRemoteCaptured.add(h.connectionId);
        this.deps.captureSeamError('relay-drain', new Error('Bridge connection record is unreadable'), {
          connectorId: 'bridge', relayCode: 'invalid_remote',
        });
      }
      return {
        availability: { state: 'disabled', message: BRIDGE_COPY.invalid_remote, retryAt: null },
        code: 'invalid_remote',
      };
    }
    if (!bridgeRemoteMatchesAccount(remote, this.deps.cloud.getDevice())) {
      return {
        availability: { state: 'other_account', message: BRIDGE_COPY.other_account, retryAt: null },
        code: 'other_account',
      };
    }
    return account;
  }

  availability(h?: ConnectionHandle): ConnectorAvailability {
    return this.availabilityFor(h).availability;
  }

  /** Throws (no network) unless callable. Returns the parsed remote when a handle was given. */
  private ensureCallable(h: ConnectionHandle): BridgeRemoteV1;
  private ensureCallable(h?: undefined): null;
  private ensureCallable(h?: ConnectionHandle): BridgeRemoteV1 | null {
    const d = this.availabilityFor(h);
    if (!isConnectorCallable(d.availability)) {
      // Every non-callable availability is a paused refusal (no network, attempt not counted). A relay
      // block (429/503 Retry-After) also carries its wait; the block's end flips availability back to
      // callable and notifies the core, which wakes the paused work.
      if (d.code === 'blocked' && d.availability.retryAt !== null) {
        return this.throwBlocked(d.availability.retryAt, d.availability.message);
      }
      throw new ConnectorError('paused', d.availability.message ?? 'The Bridge is paused.', { code: d.code });
    }
    if (!h) return null;
    const remote = parseBridgeRemote(h.remote);
    if (remote === null) {
      throw new ConnectorError('paused', BRIDGE_COPY.invalid_remote, { code: 'invalid_remote' });
    }
    return remote;
  }

  private throwBlocked(retryAt: string, message: string | null): never {
    throw new ConnectorError('paused', message ?? BRIDGE_COPY.rate_limited, {
      code: 'rate_limited', retryAfterMs: Math.max(0, Date.parse(retryAt) - this.now()),
    });
  }

  budget(_h: ConnectionHandle): { key: string; ratePerMinute: number; capacity: number } {
    return { key: BRIDGE_BUDGET_KEY, ratePerMinute: RELAY_BUDGET_REFILL_PER_MIN, capacity: RELAY_BUDGET_CAPACITY };
  }

  // ---- per-connection serialisation --------------------------------------------------------------

  private async withLock<T>(key: string, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const mine = new Promise<void>((r) => { release = r; });
    const chain = prev.then(() => mine);
    this.locks.set(key, chain);
    try {
      if (signal.aborted) throw timeoutError();
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => reject(timeoutError());
        signal.addEventListener('abort', onAbort, { once: true });
        prev.then(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        });
      });
      return await fn();
    } finally {
      release();
      // Drop the entry only once the whole chain has settled: a waiter that gave up (abort) must not
      // leave the next caller an empty slot while an earlier holder is still running.
      void chain.then(() => {
        if (this.locks.get(key) === chain) this.locks.delete(key);
      });
    }
  }

  // ---- facts ------------------------------------------------------------------------------------

  /**
   * The verify checklist from the account directory's facts only (as the feed mirrors them into remote_json): the
   * paired client and the connector's confirmation (relay-mcp), the last vendor call (relay-http's first call),
   * the last pickup, and the connection's state.
   */
  describeFacts(h: ConnectionHandle): VerifyFact[] {
    const remote = parseBridgeRemote(h.remote);
    if (remote === null) return [];
    const done = (key: string, label: string, at: string | null, subject?: VerifyFact['subject']): VerifyFact =>
      ({ key, label, at, status: 'done', ...(subject ? { subject } : {}) });
    const waiting = (key: string, label: string): VerifyFact => ({ key, label, at: null, status: 'waiting' });
    const facts: VerifyFact[] = [];
    if (remote.transport === 'relay-mcp') {
      facts.push(done('pairing-issued', 'Pairing code issued', null));
      const pc = remote.pairedClient;
      facts.push(pc
        ? done('paired', 'Paired with', isoOrNull(pc.pairedAt), { name: sanitizeClientName(pc.name), host: pc.redirectHost })
        : waiting('paired', `Waiting for ${vendorAppName(h.vendor)} to sign in with the code…`));
      facts.push(remote.pairCalledAt !== null
        ? done('pair-called', 'Connector confirmed the pairing', remote.pairCalledAt)
        : waiting('pair-called', 'Waiting for the connector to confirm the pairing…'));
    } else {
      facts.push(done('token-issued', 'Token issued', null));
      facts.push(remote.lastVendorCallAt !== null
        ? done('first-call', 'First call received', remote.lastVendorCallAt)
        : waiting('first-call', 'Waiting for its first call to the mailbox…'));
    }
    facts.push(remote.lastPickupAt !== null
      ? done('picked-up', 'Picked up a message', remote.lastPickupAt)
      : waiting('picked-up', 'Waiting for it to pick up a message…'));
    facts.push(h.state === 'verified' || h.state === 'stale'
      ? done('round-trip', 'Round trip verified', null)
      : waiting('round-trip', 'Waiting for its first reply…'));
    return facts;
  }

  // ---- connect ---------------------------------------------------------------------------------

  async connect(req: ConnectRequest, o: ConnectorCallOptions): Promise<ConnectOutcome> {
    this.ensureCallable();
    if (req.input.kind !== 'bridge') {
      throw new ConnectorError('invalid', 'The Bridge only creates Bridge connections', { code: 'unsupported_kind' });
    }
    const transport = req.input.transport;
    const label = sanitizeLabel(req.input.label ?? req.agent.displayName);
    const before = this.deps.relay.identity();
    let res: Awaited<ReturnType<RelayClient['createConnection']>> | null = null;
    for (let attempt = 0; attempt <= CONNECT_INIT_FAILED_RETRIES; attempt += 1) {
      try {
        res = await this.deps.relay.createConnection(
          { transport, ...(label !== null ? { label } : {}) },
          { signal: o.signal },
        );
        break;
      } catch (e) {
        if (isRelayHttpError(e) && e.kind === 'connection_init_failed' && attempt < CONNECT_INIT_FAILED_RETRIES) continue;
        throw toConnectorError(e, 'connect');
      }
    }
    if (res === null) throw new ConnectorError('retryable', 'Bridge connect failed', { code: 'connection_init_failed' });

    const after = this.deps.relay.identity();
    if (before === null || after === null || before.deviceId !== after.deviceId
      || before.origin !== after.origin || before.accountId !== after.accountId) {
      await this.bestEffortRevoke(res.connectionId, o.signal);
      throw new ConnectorError('paused', BRIDGE_COPY.other_account, { code: 'other_account' });
    }
    if (transport === 'relay-http' && (typeof res.token !== 'string' || res.token === '')) {
      this.deps.captureSeamError('connector-verify', new Error('Bridge relay-http connection created without a token'), {
        connectorId: 'bridge', relayCode: 'missing_token',
      });
      await this.bestEffortRevoke(res.connectionId, o.signal);
      throw new ConnectorError('permanent', 'Bridge connect failed (missing_token)', { code: 'missing_token' });
    }

    const issuedAt = this.now();
    const issuedIso = new Date(issuedAt).toISOString();
    const remote: BridgeRemoteV1 = {
      v: 1,
      origin: before.origin,
      accountId: before.accountId,
      relayConnectionId: res.connectionId,
      transport,
      label,
      mcpUrl: res.mcpUrl,
      httpBase: res.httpBase,
      pairedClient: null,
      pairCalledAt: null,
      lastVendorCallAt: null,
      lastPickupAt: null,
      relayState: 'active',
    };
    const pairing = this.pairingPayload(req.connectionId, remote, issuedAt, res.pairingCode, res.token ?? null, req.agent.handle);
    const mcp = transport === 'relay-mcp';
    return {
      remoteId: res.connectionId,
      remote: { ...remote },
      transport,
      inboundCursor: null,
      relayEpoch: null,
      pairing,
      facts: [{
        key: mcp ? 'pairing-issued' : 'token-issued',
        label: mcp ? 'Pairing code issued' : 'Token issued',
        at: issuedIso,
        status: 'done',
      }],
    };
  }

  private pairingPayload(
    connectionId: string,
    remote: BridgeRemoteV1,
    issuedAt: number,
    pairingCode: string,
    token: string | null,
    handle: string,
  ): BridgePairingPayload {
    if (remote.transport === 'relay-mcp') {
      return {
        kind: 'bridge',
        connectionId,
        transport: 'relay-mcp',
        mcpUrl: remote.mcpUrl,
        httpBase: remote.httpBase,
        pairingCode,
        pairingExpiresAt: new Date(issuedAt + PAIRING_TTL_MS - PAIRING_DISPLAY_SAFETY_MS).toISOString(),
        oneTimeToken: null,
        instructionBrief: null,
      };
    }
    return {
      kind: 'bridge',
      connectionId,
      transport: 'relay-http',
      mcpUrl: remote.mcpUrl,
      httpBase: remote.httpBase,
      pairingCode: null,
      pairingExpiresAt: null,
      oneTimeToken: token,
      instructionBrief: token !== null ? buildHttpInstructionBrief({ httpBase: remote.httpBase, token, handle }) : null,
    };
  }

  private async bestEffortRevoke(relayId: string, signal: AbortSignal): Promise<void> {
    try {
      await this.deps.relay.revoke(relayId, { signal });
    } catch (e) {
      this.deps.logger.info('[bridge] rollback revoke failed', {
        relay: relayId.slice(0, 10), kind: isRelayHttpError(e) ? e.kind : 'unknown',
      });
    }
  }

  async rollbackConnect(_req: ConnectRequest, outcome: ConnectOutcome, o: ConnectorCallOptions): Promise<void> {
    try {
      const remote = parseBridgeRemote(outcome.remote);
      const relayId = remote?.relayConnectionId ?? outcome.remoteId;
      if (typeof relayId !== 'string' || relayId === '') return;
      await this.bestEffortRevoke(relayId, o.signal);
    } catch {
      // never throws
    }
  }

  // ---- disconnect / pairing ----------------------------------------------------------------------

  async disconnect(h: ConnectionHandle, o: ConnectorCallOptions): Promise<void> {
    const remote = this.ensureCallable(h);
    const relayId = remote.relayConnectionId;
    const revokePending = (retryAfterMs: number): ConnectorError =>
      new ConnectorError('retryable', 'Revoke pending', { code: 'revoke_pending', retryAfterMs });
    return this.withLock(relayId, o.signal, async () => {
      let lastPendingMs: number | null = null;
      for (let attempt = 1; attempt <= REVOKE_INLINE_ATTEMPTS; attempt += 1) {
        if (o.signal.aborted) throw lastPendingMs !== null ? revokePending(lastPendingMs) : timeoutError();
        try {
          await this.deps.relay.revoke(relayId, { signal: o.signal });
          return;
        } catch (e) {
          if (isRelayHttpError(e) && e.kind === 'not_found') {
            this.deps.logger.info('[bridge] revoke: connection already gone', { connectionId: h.connectionId });
            return;
          }
          if (isRelayHttpError(e) && e.kind === 'revoke_pending') {
            const ms = e.retryAfterMs ?? REVOKE_DEFAULT_RETRY_MS;
            lastPendingMs = ms;
            if (attempt >= REVOKE_INLINE_ATTEMPTS || o.signal.aborted) throw revokePending(ms);
            try {
              await sleep(ms, AbortSignal.any([o.signal, this.deps.runtime.signal]));
            } catch {
              throw revokePending(ms);
            }
            continue;
          }
          if (lastPendingMs !== null && o.signal.aborted) throw revokePending(lastPendingMs);
          throw toConnectorError(e, 'revoke');
        }
      }
      throw revokePending(lastPendingMs ?? REVOKE_DEFAULT_RETRY_MS);
    });
  }

  /**
   * The pairing payload of a re-pairing the account directory performed (POST /agents/:id/repair answered with
   * a new code, and a new token for relay-http). Null when the row is not a Bridge connection.
   */
  pairingFor(h: ConnectionHandle, p: { pairingCode: string; token: string | null; issuedAtMs: number }): BridgePairingPayload | null {
    const remote = parseBridgeRemote(h.remote);
    if (remote === null) return null;
    return this.pairingPayload(h.connectionId, remote, p.issuedAtMs, p.pairingCode, p.token, h.agentHandle);
  }

  // ---- lifecycle ----------------------------------------------------------------------------------

  /** In-memory per-connection state (none of it is needed for correctness after a restart). */
  clearMemory(): void {
    this.invalidRemoteCaptured.clear();
  }

  dispose(): void {
    this.deps.onDispose?.();
  }
}
