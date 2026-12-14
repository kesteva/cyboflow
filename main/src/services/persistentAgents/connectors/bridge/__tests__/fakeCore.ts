/**
 * Minimal in-memory model of the persistent-agents core seams the Bridge depends on: the wiring context (register,
 * availability notices, seam captures) plus connection rows built from a connect outcome.
 */
import type { ConnectionState, PersistentAgentVendor } from '../../../../../../../shared/types/persistentAgents';
import type { LoggerLike } from '../../../../../orchestrator/types';
import type { CloudAccountHandle } from '../../../../cloud/cloudAccountHandle';
import type {
  AgentConnector,
  ConnectRequest,
  ConnectionHandle,
  ConnectorDeps,
  ConnectorRegistration,
  ConnectorWiringContext,
  ConnectOutcome,
} from '../../../connectorContract';
import type { BridgeConnector } from '../bridgeConnector';
import { BRIDGE_DEFINITION } from '../descriptor';
import type { DoorbellSocketFactory } from '../doorbellSocket';
import { createBridge, type BridgeInstance } from '../index';
import { FakeCloud } from './fakeCloud';
import { FakeRelay } from './fakeRelay';

export interface LogEntry { level: 'info' | 'warn' | 'error' | 'debug'; message: string; context?: Record<string, unknown> }

export class SpyLogger implements LoggerLike {
  readonly entries: LogEntry[] = [];
  info(message: string, context?: Record<string, unknown>): void { this.entries.push({ level: 'info', message, context }); }
  warn(message: string, context?: Record<string, unknown>): void { this.entries.push({ level: 'warn', message, context }); }
  error(message: string, context?: Record<string, unknown>): void { this.entries.push({ level: 'error', message, context }); }
  debug(message: string, context?: Record<string, unknown>): void { this.entries.push({ level: 'debug', message, context }); }
}

export interface FakeRow {
  connectionId: string;
  agentId: string;
  agentHandle: string;
  agentDisplayName: string;
  vendor: PersistentAgentVendor;
  connectorId: string;
  connectorVersion: number;
  transport: 'relay-mcp' | 'relay-http' | null;
  state: ConnectionState;
  generation: number;
  remoteId: string | null;
  remote: Record<string, unknown>;
  inboundCursor: string | null;
  relayEpoch: number | null;
}

export class FakeCore implements ConnectorWiringContext {
  readonly rows = new Map<string, FakeRow>();
  readonly registrations: ConnectorRegistration[] = [];
  readonly availabilityNotices: string[] = [];
  readonly captures: Array<{ seam: string; err: unknown; tags?: Record<string, string> }> = [];
  readonly logger = new SpyLogger();
  private seq = 0;

  constructor(readonly cloud: CloudAccountHandle | null) {}

  // ---- ConnectorWiringContext ----------------------------------------------------------------------

  register(reg: ConnectorRegistration): void {
    this.registrations.push(reg);
  }

  notifyAvailabilityChanged(connectorId: string): void {
    this.availabilityNotices.push(connectorId);
  }

  isRunning(): boolean {
    return true;
  }

  captureSeamError(seam: string, err: unknown, tags?: Record<string, string>): void {
    this.captures.push({ seam, err, tags });
  }

  // ---- model ----------------------------------------------------------------------------------------

  /** The registered connector (factory invoked with stub deps). */
  connector(): AgentConnector {
    const reg = this.registrations[0];
    if (!reg) throw new Error('no connector registered');
    const deps: ConnectorDeps = {
      fetch: (() => Promise.reject(new Error('unused'))) as typeof fetch,
      now: () => new Date(),
      log: this.logger,
      secret: () => Promise.reject(new Error('no secrets for the Bridge')),
    };
    return reg.factory(deps);
  }

  addFromOutcome(
    outcome: ConnectOutcome,
    opts: { connectionId?: string; agentId?: string; handle?: string; vendor?: PersistentAgentVendor } = {},
  ): FakeRow {
    const connectionId = opts.connectionId ?? `conn_${++this.seq}`;
    const row: FakeRow = {
      connectionId,
      agentId: opts.agentId ?? `agent_${connectionId}`,
      agentHandle: opts.handle ?? 'scout',
      agentDisplayName: 'Scout',
      vendor: opts.vendor ?? 'openai-dots',
      connectorId: 'bridge',
      connectorVersion: 1,
      transport: outcome.transport === 'relay-mcp' || outcome.transport === 'relay-http' ? outcome.transport : null,
      state: 'pending',
      generation: 1,
      remoteId: outcome.remoteId,
      remote: { ...outcome.remote, remoteId: outcome.remoteId, transport: outcome.transport },
      inboundCursor: outcome.inboundCursor,
      relayEpoch: outcome.relayEpoch,
    };
    this.rows.set(connectionId, row);
    return row;
  }

  row(connectionId: string): FakeRow {
    const r = this.rows.get(connectionId);
    if (!r) throw new Error(`no row ${connectionId}`);
    return r;
  }

  handle(connectionId: string): ConnectionHandle {
    const r = this.row(connectionId);
    return {
      connectionId: r.connectionId,
      agentId: r.agentId,
      agentHandle: r.agentHandle,
      agentDisplayName: r.agentDisplayName,
      vendor: r.vendor,
      connectorId: r.connectorId,
      connectorVersion: r.connectorVersion,
      kind: 'bridge',
      transport: r.transport,
      state: r.state,
      generation: r.generation,
      remoteId: r.remoteId,
      remote: { ...r.remote },
      credential: null,
      inboundCursor: r.inboundCursor,
      relayEpoch: r.relayEpoch,
    };
  }
}

// ---- Harness ------------------------------------------------------------------------------------------

export interface BridgeHarness {
  relay: FakeRelay;
  cloud: FakeCloud;
  core: FakeCore;
  bridge: BridgeInstance;
  connector: BridgeConnector;
}

export interface HarnessOptions {
  relay?: FakeRelay;
  cloud?: FakeCloud;
  core?: FakeCore;
  env?: NodeJS.ProcessEnv;
  createWebSocket?: DoorbellSocketFactory | null;
  random?: () => number;
  /** Overrides the relay's fetch (e.g. a wrapper that mutates state mid-request). */
  fetch?: typeof fetch;
  /** Default true. */
  start?: boolean;
}

/** A fresh call option (the core always passes a deadline). */
export function opts(signal?: AbortSignal): { signal: AbortSignal } {
  return { signal: signal ?? new AbortController().signal };
}

export function setupBridge(o: HarnessOptions = {}): BridgeHarness {
  const relay = o.relay ?? new FakeRelay();
  const cloud = o.cloud ?? new FakeCloud({ fetch: relay.fetch });
  const core = o.core ?? new FakeCore(cloud);
  const bridge = createBridge({
    ctx: core,
    cloud,
    fetch: o.fetch ?? relay.fetch,
    appVersion: cloud.appVersion,
    createWebSocket: o.createWebSocket ?? null,
    env: o.env ?? {},
    random: o.random ?? (() => 1),
  });
  core.register({ definition: BRIDGE_DEFINITION, factory: () => bridge.connector });
  if (o.start !== false) bridge.start();
  return { relay, cloud, core, bridge, connector: bridge.connector };
}

export function connectRequest(
  transport: 'relay-mcp' | 'relay-http',
  over: { connectionId?: string; displayName?: string; handle?: string; label?: string } = {},
): ConnectRequest {
  return {
    connectionId: over.connectionId ?? `conn_req_${transport}`,
    agent: { id: 'agent_1', handle: over.handle ?? 'scout', displayName: over.displayName ?? 'Scout', vendor: 'openai-dots' },
    input: { kind: 'bridge', connectorId: 'bridge', transport, ...(over.label !== undefined ? { label: over.label } : {}) },
    credential: null,
  };
}

/** connect() through the connector and persist the outcome in the fake core. */
export async function connectAgent(
  h: BridgeHarness,
  transport: 'relay-mcp' | 'relay-http' = 'relay-mcp',
  over: { connectionId?: string; displayName?: string; handle?: string } = {},
): Promise<{ row: FakeRow; outcome: ConnectOutcome; relayId: string }> {
  const outcome = await h.connector.connect(connectRequest(transport, over), opts());
  const row = h.core.addFromOutcome(outcome, { connectionId: over.connectionId, handle: over.handle });
  return { row, outcome, relayId: outcome.remoteId };
}
