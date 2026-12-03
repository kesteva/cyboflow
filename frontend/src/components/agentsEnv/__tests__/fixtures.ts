/** Typed fixtures for the Agents & Environments tests (a contract drift fails tsc, not the runtime). */
import { HISTORY_DISCLOSURE_VERSION, type ConnectorCapabilities } from '../../../../../shared/types/persistentAgents';
import type {
  CloudDisplayState,
  CloudSignInFailure,
  CloudStatus,
} from '../../../../../shared/types/cloudAccountWire';
import type {
  HostView,
  HostsFeatureStatus,
  PreflightCheckResult,
  PreflightResult,
} from '../../../../../shared/types/hosts';
import { THREAD_BAND_SEQUENCED, threadOrderKey } from '../../../../../shared/types/persistentAgents';
import type {
  AgentViewT,
  AgentsFeatureStatus,
  ConnectionViewT,
  ConnectorViewT,
  DeliveryT,
  HistoryStateT,
  ThreadMemberT,
  ThreadMessage,
  ThreadSummaryT,
} from '../types';

export const bridgeDescriptor: ConnectorCapabilities = {
  messaging: 'two-way',
  inbound: ['agent-initiated'],
  activityStream: false,
  usage: false,
  control: [],
  taskBriefs: 'message',
  deliveries: 'agent-reported',
  attachments: false,
};

export const cmaDescriptor: ConnectorCapabilities = {
  messaging: 'two-way',
  inbound: ['push'],
  activityStream: true,
  usage: true,
  control: ['interrupt'],
  taskBriefs: 'structured',
  deliveries: 'github-only',
  attachments: false,
};

export function makeStatus(over: Partial<AgentsFeatureStatus> = {}): AgentsFeatureStatus {
  return {
    devBuild: true,
    configEnabled: true,
    enabled: true,
    killed: false,
    running: true,
    bridgeDisabled: false,
    threadsDisabled: false,
    ...over,
  };
}

export function makeConnection(over: Partial<ConnectionViewT> = {}): ConnectionViewT {
  return {
    id: 'conn-1',
    kind: 'bridge',
    connectorId: 'bridge',
    connectorVersion: 1,
    connectorDisplayName: 'cyboflow Bridge',
    transport: 'relay-mcp',
    state: 'verified',
    isCurrent: true,
    lastSeenAt: new Date().toISOString(),
    verifiedAt: new Date().toISOString(),
    createdAt: '2026-10-07T09:00:00.000Z',
    remoteStatus: null,
    rateLimitedUntil: null,
    capabilities: { descriptor: bridgeDescriptor, descriptorVersion: 1, observed: {} },
    availability: { state: 'ok', message: null, retryAt: null },
    credential: null,
    endpoints: { mcpUrl: 'https://relay.example/mcp/c1', httpBase: 'https://relay.example/c/c1' },
    mirrored: false,
    pairedClient: null,
    verifyFacts: [],
    remoteRevoke: null,
    lastError: null,
    ...over,
  };
}

export function makeAgent(over: Partial<AgentViewT> = {}): AgentViewT {
  return {
    id: 'a1',
    handle: 'my-dot',
    displayName: 'My dot',
    vendor: 'openai-dots',
    githubLogin: null,
    archivedAt: null,
    createdAt: '2026-10-07T09:00:00.000Z',
    unreadCount: 0,
    lastMessageAt: null,
    connection: makeConnection(),
    pendingSwitch: null,
    lastSwitchError: null,
    retiredConnections: [],
    registration: 'ok',
    accountHandle: null,
    adopted: false,
    ...over,
  };
}

export function makeMessage(over: Partial<ThreadMessage> = {}): ThreadMessage {
  return {
    id: 'm1',
    connectionId: 'conn-1',
    direction: 'in',
    author: 'agent',
    kind: 'text',
    body: 'hello',
    links: [],
    delivery: null,
    createdAt: '2026-10-07T10:00:00.000Z',
    remoteCreatedAt: null,
    isProbe: false,
    sendState: null,
    sendAttempts: 0,
    nextAttemptAt: null,
    lastError: null,
    sentAt: null,
    pickedUpAt: null,
    remoteAck: null,
    readAt: null,
    threadId: 'a1',
    recordId: null,
    band: 0,
    orderKey: '0:0000000000000001:0000000000000000',
    epoch: null,
    seq: null,
    sender: { kind: 'agent', agentId: 'a1', handle: null, displayName: null },
    addressed: { all: false, agentIds: [] },
    postState: null,
    deliveries: [],
    held: false,
    digested: false,
    receipt: null,
    digest: null,
    moveTargetThreadIds: [],
    systemCode: null,
    system: null,
    movedByUser: false,
    expiresAt: null,
    notInAccount: false,
    ...over,
  };
}

/** A member of the home thread of {@link makeAgent}. */
export function makeMember(over: Partial<ThreadMemberT> = {}): ThreadMemberT {
  return {
    agentId: 'a1',
    handle: 'my-dot',
    displayName: 'My dot',
    vendor: 'openai-dots',
    joinedSeq: 0,
    ...over,
  };
}

/** The home thread of {@link makeAgent}: id 'a1' (a home thread's id is its agent's id), one member, nothing unread. */
export function makeThread(over: Partial<ThreadSummaryT> = {}): ThreadSummaryT {
  return {
    id: 'a1',
    kind: 'home',
    title: null,
    homeAgentId: 'a1',
    members: [makeMember()],
    unreadCount: 0,
    lastRecordAt: null,
    round: { round: 0, autoUsed: 0, limit: 6, paused: false, heldCount: 0 },
    archived: false,
    deleting: false,
    deleteStatus: null,
    deletedAt: null,
    earlierNotKept: false,
    notInAccount: false,
    otherAccount: false,
    ...over,
  };
}

/** One delivery of a record to the agent of {@link makeAgent}. */
export function makeDelivery(over: Partial<DeliveryT> = {}): DeliveryT {
  return { agentId: 'a1', state: 'queued', reason: null, addressed: true, at: null, ...over };
}

/**
 * A record the user posted that the relay sequenced (band 1, order key from `seq`), with one delivery to the agent
 * unless `deliveries` says otherwise. Override `postState` / `deliveries` for the other states.
 */
export function makeUserPost(over: Partial<ThreadMessage> = {}): ThreadMessage {
  const seq = over.seq ?? 1;
  return makeMessage({
    id: `u${seq}`,
    direction: 'out',
    author: 'user',
    sendState: 'on_bridge',
    sender: { kind: 'user', agentId: null, handle: null, displayName: null },
    addressed: { all: true, agentIds: [] },
    band: THREAD_BAND_SEQUENCED,
    epoch: 1,
    seq,
    recordId: `rec_${seq}`,
    orderKey: threadOrderKey(THREAD_BAND_SEQUENCED, seq, 1),
    postState: 'posted',
    deliveries: [makeDelivery()],
    ...over,
  });
}

/** Account history state: known, off, nothing kept. */
export function makeHistoryState(over: Partial<HistoryStateT> = {}): HistoryStateT {
  return {
    known: true,
    enabled: false,
    keptBytes: 0,
    quotaBytes: 1_000_000_000,
    historyFull: false,
    storeFull: false,
    historyGeneration: 0,
    deletePending: false,
    deleteReason: null,
    deleteRefused: false,
    disclosureVersion: HISTORY_DISCLOSURE_VERSION,
    ...over,
  };
}

export function makeBridgeConnector(over: Partial<ConnectorViewT> = {}): ConnectorViewT {
  return {
    definition: {
      id: 'bridge',
      kind: 'bridge',
      version: 1,
      vendors: ['anthropic-duet', 'openai-dots', 'meta-muse', 'other'],
      displayName: 'cyboflow Bridge',
      connectsVia: 'bridge',
      capabilities: bridgeDescriptor,
      credentialVendor: null,
      transports: ['relay-mcp', 'relay-http'],
      limits: { maxMessageBytes: 65_536, maxLinks: 20 },
    },
    availability: { state: 'ok', message: null, retryAt: null },
    ...over,
  };
}

// ---- cyboflow cloud ---------------------------------------------------------------------

export interface CloudStatusOver {
  lastOkAt?: string | null;
  bridgeEntitled?: boolean;
  displayLogin?: string | null;
  signIn?: Extract<CloudStatus, { available: true }>['signIn'];
  lastSignInFailure?: CloudSignInFailure | null;
}

/** An available cloud status in the given display state (an account exists except when signed out). */
export function makeCloudStatus(display: CloudDisplayState = 'signed_in', over: CloudStatusOver = {}): CloudStatus {
  const hasAccount = display !== 'signed_out' && display !== 'signing_in';
  return {
    available: true,
    display,
    configuredOrigin: 'https://cloud.example',
    staging: false,
    originMismatch: false,
    signIn: over.signIn ?? { phase: 'idle' },
    lastSignInFailure: over.lastSignInFailure ?? null,
    lastError: null,
    defaultDeviceName: 'my-mac',
    account: hasAccount
      ? {
          state: 'ok',
          origin: 'https://cloud.example',
          displayLogin: over.displayLogin === undefined ? 'octo' : over.displayLogin,
          deviceName: 'my-mac',
          deviceCode: 'ABC',
          entitlements: ['bridge'],
          scopes: ['bridge'],
          bridgeEntitled: over.bridgeEntitled ?? true,
          signedInAt: '2026-10-07T10:00:00.000Z',
          lastOkAt: over.lastOkAt === undefined ? '2026-10-07T10:01:00.000Z' : over.lastOkAt,
        }
      : null,
  };
}

export function makeHostsStatus(over: Partial<HostsFeatureStatus> = {}): HostsFeatureStatus {
  return { available: true, enabled: true, killed: false, scheduleKilled: false, running: true, ...over };
}

export function makeCheck(over: Partial<PreflightCheckResult> = {}): PreflightCheckResult {
  return {
    id: 'ssh-reachable',
    label: 'SSH reachable',
    status: 'pass',
    detail: 'Connected',
    tierImpact: 'none',
    durationMs: 120,
    ...over,
  };
}

export function makePreflight(over: Partial<PreflightResult> = {}): PreflightResult {
  return {
    hostId: 'h2',
    mode: 'full',
    startedAt: '2026-10-09T10:00:00.000Z',
    finishedAt: '2026-10-09T10:00:05.000Z',
    results: [
      makeCheck(),
      makeCheck({ id: 'git', label: 'git installed', detail: 'git 2.45' }),
      makeCheck({
        id: 'sleep-settings',
        label: 'Sleep settings',
        status: 'warn',
        detail: 'Machine sleeps after 10 minutes',
        fix: 'sudo pmset -a sleep 0',
      }),
      makeCheck({ id: 'mcp-roundtrip', label: 'MCP round trip', status: 'skipped', detail: 'Arrives with remote flows' }),
    ],
    reachable: true,
    probeComplete: true,
    detectedTier: 'cli',
    runtimes: { claudeSdk: false, codexSdk: false, claudeCli: true, codexCli: false },
    arch: 'arm64',
    osVersion: '15.1',
    toolchainHash: null,
    appVersion: '0.5.1',
    ...over,
  };
}

export function makeHost(over: Partial<HostView> = {}): HostView {
  return {
    id: 'h2',
    label: 'Build box',
    kind: 'ssh',
    sshTarget: 'build@10.0.0.5',
    remoteRoot: null,
    arch: 'arm64',
    osVersion: '15.1',
    detectedTier: 'cli',
    userCapTier: null,
    effectiveTier: 'cli',
    tierSource: 'detected',
    lifecycleState: 'online',
    lastSeenAt: '2026-10-09T10:00:05.000Z',
    preflight: makePreflight(),
    preflightAt: '2026-10-09T10:00:05.000Z',
    lastAttempt: null,
    preflightRunning: false,
    remoteReady: false,
    linkState: 'idle',
    installRunning: false,
    runningSessions: 0,
    runningRuns: 0,
    archivedAt: null,
    createdAt: '2026-10-08T10:00:00.000Z',
    ...over,
  };
}

export function makeLocalHost(over: Partial<HostView> = {}): HostView {
  return makeHost({
    id: 'local',
    label: 'This Mac',
    kind: 'local',
    sshTarget: null,
    detectedTier: 'full',
    effectiveTier: 'full',
    tierSource: 'fixed',
    preflight: null,
    preflightAt: null,
    ...over,
  });
}
