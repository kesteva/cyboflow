/**
 * persistentAgentsComposition — the composition root of the persistent-agents core (Agents & Environments): store,
 * connector registry, token buckets, credentials, the connection service, the agent-thread workers (feed
 * consumer and thread syncer, post outbox, history pager, directory registration, connection lifecycle through
 * the account directory, the delete runner) and the facade the tRPC router calls. A SIBLING of index.ts (like
 * webViewerComposition.ts), so it may import services and electron-backed seams that orchestrator/** may not.
 *
 * The thread workers exist only when the connector wiring provides a thread transport (the Bridge, when a cloud
 * account handle exists): a release build and a build with no account handle construct none and make no thread
 * request. Hooks between them: an applied feed run kicks the post outbox and the delete runner (after a server
 * restore that re-sends the delete ledger with its original bounds); a registration kicks the feed; a
 * sign-in change (the Bridge's availability) runs registration again and re-reads the feed; the doorbell opens
 * the account-wide thread socket while the feed can use it.
 *
 * Constructing touches no keychain and no network. start() boots only when the feature is running (dev build +
 * Settings toggle, no kill switch); the config toggle applies LIVE (off stops every worker and the connector
 * wiring with data kept; on restarts them). stop() is the synchronous quit-drain hook.
 */
import type { ConfigManager } from './services/configManager';
import type { DatabaseLike, LoggerLike } from './orchestrator/types';
import type { CloudAccountHandle } from './services/cloud/cloudAccountHandle';
import {
  emitPersistentAgentsChanged,
  persistentAgentEvents,
  PERSISTENT_AGENTS_CHANNEL,
  setPersistentAgentsFacade,
} from './orchestrator/persistentAgentsBridge';
import { PersistentAgentStore } from './orchestrator/persistentAgents/persistentAgentStore';
import { isDirectoryAgent, toConnectionHandle, type ConnectionRow } from './orchestrator/persistentAgents/rows';
import type { PersistentAgentsChangedEvent } from '../../shared/types/persistentAgents';
import { captureSeamError as defaultCaptureSeamError } from './services/telemetry';
import { decryptSecret, encryptSecret } from './services/secrets/safeStorageSecret';
import type {
  ConnectionHandle,
  ConnectorWiring,
  ConnectorWiringContext,
} from './services/persistentAgents/connectorContract';
import { ConnectorRegistry } from './services/persistentAgents/connectorRegistry';
import { ConnectionService } from './services/persistentAgents/connectionService';
import { LegacyInboundMirror } from './services/persistentAgents/legacyInboundMirror';
import { CredentialService } from './services/persistentAgents/credentialService';
import { isBridgeKilled, isPersistentAgentsKilled, isThreadsKilled } from './services/persistentAgents/flags';
import { PersistentAgentsService, type PersistentAgentsThreadsDeps } from './services/persistentAgents/persistentAgentsService';
import { TokenBuckets } from './services/persistentAgents/tokenBucket';
import { AgentLifecycle } from './services/persistentAgents/threads/agentLifecycle';
import { ConnectionBinder } from './services/persistentAgents/threads/connectionBinder';
import { DirectorySync } from './services/persistentAgents/threads/directorySync';
import { HistoryPager } from './services/persistentAgents/threads/historyPager';
import { PostOutbox } from './services/persistentAgents/threads/postOutbox';
import { ThreadDeletes } from './services/persistentAgents/threads/threadDeletes';
import { ThreadManagement } from './services/persistentAgents/threads/threadManagement';
import { HistorySettings } from './services/persistentAgents/threads/historySettings';
import { ThreadFeed } from './services/persistentAgents/threads/threadFeed';
import { errorName } from './services/persistentAgents/threads/threadsWork';

export const RETENTION_FIRST_SWEEP_MS = 60_000;
export const RETENTION_SWEEP_INTERVAL_MS = 24 * 3_600_000;
export const EVENT_RETENTION_MS = 30 * 24 * 3_600_000;
/** Remote-revoke retries (protocol 1 and through the directory) and unfinished replaces. */
export const MAINTENANCE_INTERVAL_MS = 30_000;
/** Verified Bridge connections with no evidence for a day become stale. */
export const STALE_SWEEP_INTERVAL_MS = 60_000;

export interface PersistentAgentsCompositionDeps {
  db: DatabaseLike;
  configManager: Pick<ConfigManager, 'isAgentsAvailable' | 'isAgentsEnabled' | 'getConfig' | 'on' | 'off'>;
  logger: LoggerLike;
  cloud: CloudAccountHandle | null;
  /** Connector wiring (the Bridge); omitted → no connector is registered. */
  wireConnectors?: (ctx: ConnectorWiringContext) => ConnectorWiring;
  // ---- test seams (production omits them) ----
  now?: () => Date;
  encrypt?: (plain: string) => Buffer;
  decrypt?: (cipher: Buffer) => string;
  captureSeamError?: (seam: string, err: unknown, tags?: Record<string, string>) => void;
  sleep?: (ms: number) => Promise<void>;
}

/** The thread workers, when the wiring provides a thread transport. */
export interface PersistentAgentsThreadWorkers extends PersistentAgentsThreadsDeps {
  feed: ThreadFeed;
  outbox: PostOutbox;
  pager: HistoryPager;
  directory: DirectorySync;
  lifecycle: AgentLifecycle;
  binder: ConnectionBinder;
  deletes: ThreadDeletes;
  management: ThreadManagement;
  history: HistorySettings;
}

export interface PersistentAgentsComposition {
  service: PersistentAgentsService;
  /** The composition-owned registry (never a process singleton). */
  registry: ConnectorRegistry;
  /** The thread workers (null without a thread transport). Exposed for tests. */
  threads: PersistentAgentsThreadWorkers | null;
  /** The read-only protocol-1 pull of connections not bound yet. Exposed for tests. */
  mirror: LegacyInboundMirror;
  /** Idempotent. */
  start(): void;
  /** Synchronous and idempotent (quit drain): no timers, no listeners left. */
  stop(): void;
}

export function composePersistentAgents(deps: PersistentAgentsCompositionDeps): PersistentAgentsComposition {
  const { db, configManager, logger } = deps;
  const now = deps.now ?? (() => new Date());
  const capture = deps.captureSeamError ?? defaultCaptureSeamError;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    (t as { unref?: () => void }).unref?.();
  }));
  const running = (): boolean => configManager.isAgentsEnabled() && !isPersistentAgentsKilled();

  const store = new PersistentAgentStore(db, { now, logger });
  const registry = new ConnectorRegistry();
  const budget = new TokenBuckets({ now: () => now().getTime() });

  const handleFromRow = (conn: ConnectionRow): ConnectionHandle | null => {
    const agent = store.getAgentRow(conn.agent_id);
    if (!agent) return null;
    const version = conn.credential_id !== null ? store.getCredentialRow(conn.credential_id)?.version ?? null : null;
    return toConnectionHandle(conn, agent, version);
  };
  const buildHandle = (connectionId: string): ConnectionHandle | null => {
    const conn = store.getConnectionRow(connectionId);
    return conn ? handleFromRow(conn) : null;
  };

  // Late-bound: the wiring context, the feed and the lifecycle call into services constructed after them.
  let connections: ConnectionService | null = null;
  const conn = (): ConnectionService => {
    if (connections === null) throw new Error('persistent agents: connection service not constructed');
    return connections;
  };
  let threads: PersistentAgentsThreadWorkers | null = null;

  const credentials = new CredentialService({
    store,
    encrypt: deps.encrypt ?? encryptSecret,
    decrypt: deps.decrypt ?? decryptSecret,
    onCredentialReopened: (ids) => { for (const id of ids) mirror.kick(id); },
    logger,
  });
  registry.configure({ fetch: globalThis.fetch, now, log: logger, secret: (id) => credentials.secret(id) });

  /** A connection showed round-trip evidence: the directory's replace for an agent it knows, else the local swap. */
  const onConnectionVerified = (connectionId: string): void => {
    const row = store.getConnectionRow(connectionId);
    const agent = row ? store.getAgentRow(row.agent_id) : null;
    if (threads && agent && isDirectoryAgent(agent)) {
      void threads.lifecycle.onConnectionVerified(connectionId).catch(() => undefined);
    } else {
      void conn().onConnectionVerified(connectionId).catch(() => undefined);
    }
  };

  const runBind = (): void => {
    if (!threads || !running()) return;
    void threads.binder.run().catch((err: unknown) => {
      logger.warn('[persistent-agents] bind run failed', { error: errorName(err) });
    });
  };

  /** The automatic test message for bound connections the vendor paired with (ConnectionService decides which). */
  const probeBound = (): void => {
    if (!threads || !running()) return;
    void conn().probeBoundAfterPairing().catch((err: unknown) => {
      logger.warn('[persistent-agents] verification probe after pairing failed', { error: errorName(err) });
    });
  };

  const signInChanged = (): void => {
    if (!threads || !running()) return;
    const t = threads;
    void t.directory.registerPending()
      .catch((err: unknown) => {
        logger.warn('[persistent-agents] directory registration failed', { error: errorName(err) });
      })
      .then(() => runBind());
    // The feed and the outbox hold no timer while signed out or with the transport closed: this re-arms them.
    t.feed.kick();
    t.outbox.kick();
  };

  // The read-only pull of connections not bound yet (constructed before the connection service it reports to).
  const mirror = new LegacyInboundMirror({
    store, registry, buildHandle, budget, isRunning: running, now, logger, captureSeamError: capture,
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (t) => clearInterval(t),
    connections: {
      onConnectionVerified: (id) => onConnectionVerified(id),
      onAuthFailure: (id, e) => conn().onAuthFailure(id, e),
      onConnectionGone: (id, e) => conn().onConnectionGone(id, e),
    },
    onBound: () => {
      runBind();
      threads?.feed.kick();
    },
    // The vendor paired: send the verification probe without waiting for the user to ask (the connection service
    // decides whether this connection gets one). A failure only means the manual "Send a test message" is needed.
    onPairingConfirmed: (id) => {
      if (!running()) return;
      void conn().probeAfterPairing(id).catch((err: unknown) => {
        logger.warn('[persistent-agents] verification probe after pairing failed', { connectionId: id, error: errorName(err) });
      });
    },
  });

  const ctx: ConnectorWiringContext = {
    register: (reg, opts) => registry.register(reg, opts),
    cloud: deps.cloud,
    listHandles: (connectorId) => store.listHandleRows(connectorId)
      .map(handleFromRow)
      .filter((h): h is ConnectionHandle => h !== null),
    onConnectionsChanged: (listener) => {
      const h = (ev: PersistentAgentsChangedEvent): void => {
        if (ev.kind === 'agents' || ev.kind === 'connection') listener();
      };
      persistentAgentEvents.on(PERSISTENT_AGENTS_CHANNEL, h);
      return () => { persistentAgentEvents.off(PERSISTENT_AGENTS_CHANNEL, h); };
    },
    findConnectionIdByRemoteId: (connectorId, remoteId) => store.findConnectionIdByRemoteId(connectorId, remoteId),
    kick: (id) => mirror.kick(id),
    kickAll: () => {
      mirror.kickAll();
      threads?.feed.kick();
    },
    reportRemotePatch: (id, patch) => store.patchRemote(id, patch),
    reportConnectionGone: (id, reason) => conn().onConnectionGone(id, reason),
    notifyAvailabilityChanged: () => {
      emitPersistentAgentsChanged({ kind: 'connection', agentId: null });
      signInChanged();
    },
    isRunning: running,
    logger,
    captureSeamError: capture,
    threadsDoorbell: {
      // Read on every doorbell reconcile: the account socket while the feed can use it.
      wanted: () => threads !== null && running() && !isThreadsKilled() && threads.transport.identity() !== null,
      onRing: (frame) => threads?.feed.noteRing(frame),
    },
  };
  const wiring: ConnectorWiring | null = deps.wireConnectors ? deps.wireConnectors(ctx) : null;
  const transport = wiring?.threads ?? null;

  if (transport) {
    const common = {
      store, transport, isRunning: running, isThreadsKilled: () => isThreadsKilled(), logger, captureSeamError: capture,
    };
    const pager = new HistoryPager(common);
    let feedRef: ThreadFeed | null = null;
    const deletes = new ThreadDeletes({ ...common, now, onAccepted: () => feedRef?.kick() });
    const outbox = new PostOutbox({
      ...common, now,
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (t) => clearInterval(t),
      onPosted: () => feedRef?.noteActivity(),
      onRefreshNeeded: () => feedRef?.kick(),
    });
    const feed = new ThreadFeed({
      ...common, now,
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (t) => clearInterval(t),
      doorbellOpen: () => wiring?.threadsDoorbell?.isOpen() === true,
      hasPendingPosts: (identity) => store.hasPendingThreadPosts(identity),
      onApplied: () => {
        // The directory's pairing facts just arrived: a bound connection the vendor paired with gets its test message.
        probeBound();
        outbox.kick();
        // After a server restore (a new epoch) this re-sends the delete ledger with its original bounds.
        deletes.kick();
        // Threads may just have become enabled for this account: bind what is not bound yet.
        runBind();
      },
      history: pager,
      onConnectionVerified,
      // Threads were off on the server (registration and the bind stopped there): register and bind now.
      onThreadsEnabled: () => signInChanged(),
    });
    feedRef = feed;
    const directory = new DirectorySync({ ...common, onRegistered: () => feed.kick() });
    const binder = new ConnectionBinder({
      ...common, now,
      reconcile: (connectionId, items) => {
        const h = buildHandle(connectionId);
        const connector = h ? registry.get(h.connectorId) : undefined;
        if (!h || !connector || h.state === 'revoked') return null;
        return connector.reconcile(h, items, items[0]?.createdAt ?? now().toISOString(), { signal: AbortSignal.timeout(30_000) });
      },
      onBound: () => {
        feedRef?.kick();
        outbox.kick();
        wiring?.threadsDoorbell?.changed();
      },
    });
    const lifecycle = new AgentLifecycle({
      ...common, now,
      // The losing candidate's revoke is queued on its row (failSwap with revokeNew); run the protocol-1 retries.
      revokeUnregistered: () => conn().runRevokeRetries(),
      // A replace refused because the current connection is not bound yet binds it first.
      bindOwnConnections: () => binder.run(),
    });
    const management = new ThreadManagement({ ...common, deletes, onChanged: () => feed.kick() });
    const history = new HistorySettings({ ...common, deletes, onChanged: () => feed.kick() });
    threads = { transport, feed, outbox, pager, directory, lifecycle, binder, deletes, management, history };
  }

  const lifecycleRef: AgentLifecycle | null = threads?.lifecycle ?? null;
  connections = new ConnectionService({
    store, registry, credentials, buildHandle, budget, now, sleep, logger, captureSeamError: capture,
    pump: mirror,
    outbox: { kick: () => threads?.outbox.kick() },
    directoryManaged: (agentId) => {
      const agent = threads ? store.getAgentRow(agentId) : null;
      return agent !== null && isDirectoryAgent(agent);
    },
    ...(lifecycleRef !== null ? { directoryProbe: (agentId: string) => lifecycleRef.probe(agentId) } : {}),
    // A switch of an agent in the directory with no live connection is replaced at once (AgentLifecycle).
    onSwitchCreated: (agentId, connectionId) => {
      const agent = threads ? store.getAgentRow(agentId) : null;
      if (!threads || !agent || !isDirectoryAgent(agent)) return;
      void threads.lifecycle.onSwapTargetCreated(connectionId).catch((err: unknown) => {
        logger.warn('[persistent-agents] early replace failed', { connectionId, error: errorName(err) });
      });
    },
  });

  const service = new PersistentAgentsService({
    store, registry, connections, credentials, threads, now, logger,
    isAvailable: () => configManager.isAgentsAvailable(),
    isConfigEnabled: () => configManager.getConfig().agents?.enabled === true,
    isEnabled: () => configManager.isAgentsEnabled(),
    isKilled: () => isPersistentAgentsKilled(),
    isBridgeKilled: () => isBridgeKilled(),
    isThreadsKilled: () => isThreadsKilled(),
  });
  setPersistentAgentsFacade(service);

  let started = false;
  let booted = false;
  let paused = false;
  let retentionFirst: ReturnType<typeof setTimeout> | null = null;
  let retentionInterval: ReturnType<typeof setInterval> | null = null;
  let maintenance: ReturnType<typeof setInterval> | null = null;
  let lastStaleSweep = 0;

  const sweepRetention = (): void => {
    const cutoff = new Date(now().getTime() - EVENT_RETENTION_MS).toISOString();
    store.pruneEvents(cutoff).catch((err: unknown) => {
      logger.warn('[persistent-agents] retention sweep failed', { error: err instanceof Error ? err.name : 'unknown' });
    });
  };

  const maintain = (): void => {
    if (!running()) return;
    void conn().runRevokeRetries().catch(() => undefined);
    if (threads) {
      void threads.lifecycle.runRevokeRetries().catch(() => undefined);
      void threads.lifecycle.resumePending().catch(() => undefined);
      probeBound();
      // Deletes run while threads are switched off on the server too (the feed does not apply anything then).
      threads.deletes.kick();
    }
    const t = now().getTime();
    if (t - lastStaleSweep >= STALE_SWEEP_INTERVAL_MS) {
      lastStaleSweep = t;
      void store.markStale(now()).catch((err: unknown) => {
        logger.warn('[persistent-agents] stale sweep failed', { error: errorName(err) });
      });
    }
  };

  const refreshDescriptors = (): void => {
    for (const def of registry.list()) {
      for (const row of store.listConnectionsForConnector(def.id)) {
        if (row.connector_version < def.version) {
          void store.refreshDescriptor(row.id, def.capabilities, def.version).catch(() => undefined);
        }
      }
    }
  };

  const startWorkers = (): void => {
    mirror.start();
    threads?.feed.start();
    threads?.outbox.start();
    threads?.deletes.start();
    wiring?.start();
    maintenance = setInterval(maintain, MAINTENANCE_INTERVAL_MS);
    (maintenance as { unref?: () => void }).unref?.();
    // Registration at start (and on every sign-in change, see notifyAvailabilityChanged).
    signInChanged();
  };

  const stopWorkers = (): void => {
    mirror.stop();
    threads?.feed.stop();
    threads?.outbox.stop();
    threads?.deletes.stop();
    if (maintenance !== null) clearInterval(maintenance);
    maintenance = null;
  };

  const boot = (): void => {
    booted = true;
    paused = false;
    refreshDescriptors();
    // Snapshot synchronously: a connect or switch this process starts after boot is never "recovered".
    const leftover = conn().captureBootState();
    void conn().recoverOnBoot(leftover).catch((err: unknown) => {
      logger.warn('[persistent-agents] boot recovery failed', { error: err instanceof Error ? err.name : 'unknown' });
    });
    if (threads) {
      void threads.lifecycle.resumePending().catch((err: unknown) => {
        logger.warn('[persistent-agents] resuming replaces failed', { error: errorName(err) });
      });
    }
    startWorkers();
    retentionFirst = setTimeout(sweepRetention, RETENTION_FIRST_SWEEP_MS);
    (retentionFirst as { unref?: () => void }).unref?.();
    retentionInterval = setInterval(sweepRetention, RETENTION_SWEEP_INTERVAL_MS);
    (retentionInterval as { unref?: () => void }).unref?.();
  };

  const pauseAll = (): void => {
    if (!booted || paused) return;
    paused = true;
    stopWorkers();
    wiring?.stop();
  };

  const resumeAll = (): void => {
    if (!booted || !paused) return;
    paused = false;
    startWorkers();
  };

  const onConfig = (): void => {
    if (running()) {
      if (!booted) boot();
      else resumeAll();
    } else {
      pauseAll();
    }
    emitPersistentAgentsChanged({ kind: 'status', agentId: null });
  };

  return {
    service,
    registry,
    threads,
    mirror,
    start(): void {
      if (started) return;
      started = true;
      configManager.on('config-updated', onConfig);
      if (running()) {
        if (!booted) boot();
        else resumeAll();
      }
      emitPersistentAgentsChanged({ kind: 'status', agentId: null });
    },
    stop(): void {
      configManager.off('config-updated', onConfig);
      started = false;
      if (booted) paused = true;
      stopWorkers();
      try {
        wiring?.stop();
      } catch {
        // quit drain is best-effort
      }
      registry.disposeAll();
      if (retentionFirst !== null) clearTimeout(retentionFirst);
      if (retentionInterval !== null) clearInterval(retentionInterval);
      retentionFirst = null;
      retentionInterval = null;
    },
  };
}
