/**
 * Agents & Environments wiring as index.ts composes it: composePersistentAgents with the real
 * wireBridgeConnector and a cloud account handle.
 *
 * - the Bridge is registered when a cloud handle exists, and nothing is registered without one;
 * - start() makes no request inside the Bridge's start delay (no network on boot), then only reads the
 *   account's threads (nothing protocol-1 with zero connections);
 * - stop() leaves no timer behind (quit drain);
 * - the Settings toggle off → on restarts the Bridge without a restart of the app: nothing is asked while off,
 *   and requests resume after the start delay.
 *
 * Each composition owns its own ConnectorRegistry, so two compositions in one file need no global reset.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type Database from 'better-sqlite3';
import type { ConfigManager } from '../services/configManager';
import {
  composePersistentAgents,
  type PersistentAgentsComposition,
  type PersistentAgentsCompositionDeps,
} from '../persistentAgentsComposition';
import { _resetPersistentAgentsFacadeForTesting } from '../orchestrator/persistentAgentsBridge';
import { wireBridgeConnector } from '../services/persistentAgents/connectors/bridge';
import { FakeCloud } from '../services/persistentAgents/connectors/bridge/__tests__/fakeCloud';
import { BRIDGE_START_DELAY_MS } from '../services/persistentAgents/connectors/bridge/constants';
import { makeLogger } from '../services/persistentAgents/__tests__/fakeConnector';
import { makeThreadsTestDb } from '../services/persistentAgents/__tests__/threadsFixtures';
import type { FetchLike } from '../services/cloud/fetchLike';

class FakeConfig extends EventEmitter {
  enabled = true;
  isAgentsAvailable(): boolean { return true; }
  isAgentsEnabled(): boolean { return this.enabled; }
  getConfig(): ReturnType<ConfigManager['getConfig']> {
    return { agents: { enabled: this.enabled } } as ReturnType<ConfigManager['getConfig']>;
  }
  toggle(enabled: boolean): void {
    this.enabled = enabled;
    this.emit('config-updated', this.getConfig());
  }
}

/** A WebSocket that must never be constructed (no doorbell without a live Bridge connection). */
class ForbiddenWebSocket {
  constructor() {
    throw new Error('the doorbell must not open in this test');
  }
}

let raws: Database.Database[];
let comps: PersistentAgentsComposition[];
let config: FakeConfig;

function compose(over: Partial<PersistentAgentsCompositionDeps>): PersistentAgentsComposition {
  const t = makeThreadsTestDb();
  raws.push(t.raw);
  const c = composePersistentAgents({
    db: t.db,
    configManager: config as unknown as PersistentAgentsCompositionDeps['configManager'],
    logger: makeLogger(),
    cloud: null,
    captureSeamError: vi.fn(),
    encrypt: (plain) => Buffer.from(plain),
    decrypt: (cipher) => cipher.toString(),
    ...over,
  });
  comps.push(c);
  return c;
}

beforeEach(() => {
  comps = [];
  raws = [];
  config = new FakeConfig();
  vi.useFakeTimers({ now: new Date('2026-10-07T12:00:00.000Z') });
  vi.stubGlobal('WebSocket', ForbiddenWebSocket);
});

afterEach(() => {
  for (const c of comps.splice(0)) c.stop();
  _resetPersistentAgentsFacadeForTesting();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  for (const r of raws) r.close();
});

describe('agents wiring (composePersistentAgents + wireBridgeConnector)', () => {
  it('registers the Bridge, makes no request inside the start delay, then only reads the account threads; stop() leaves no timers', async () => {
    const fetch = vi.fn<FetchLike>(() => Promise.reject(new Error('offline')));
    const cloud = new FakeCloud({ fetch });
    const c = compose({ cloud, wireConnectors: wireBridgeConnector });
    expect(c.service.listConnectors().map((v) => v.definition.id)).toContain('bridge');
    const tokenCallsBefore = cloud.tokenCalls;

    c.start();
    expect(c.service.status()).toMatchObject({ running: true });
    await vi.advanceTimersByTimeAsync(BRIDGE_START_DELAY_MS - 1_000);
    expect(fetch).not.toHaveBeenCalled();
    expect(cloud.tokenCalls).toBe(tokenCallsBefore);
    await vi.advanceTimersByTimeAsync(60_000);
    // With zero connections nothing protocol-1 is asked; the feed bootstraps the account's threads.
    const urls = fetch.mock.calls.map((call) => String(call[0]));
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((u) => u.includes('/bridge/v2/'))).toBe(true);

    c.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(config.listenerCount('config-updated')).toBe(0);
  });

  it('a composition without a cloud account registers no connector (each composition owns its registry)', () => {
    const withCloud = compose({ cloud: new FakeCloud(), wireConnectors: wireBridgeConnector });
    const without = compose({ cloud: null, wireConnectors: wireBridgeConnector });
    expect(withCloud.service.listConnectors().map((v) => v.definition.id)).toEqual(['bridge']);
    expect(without.service.listConnectors()).toEqual([]);
    expect(without.registry).not.toBe(withCloud.registry);
    without.start();
    without.stop();
    withCloud.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('config toggle off → on: no request while off, requests resume after the start delay', async () => {
    const fetch = vi.fn<FetchLike>(() => Promise.reject(new Error('offline')));
    const cloud = new FakeCloud({ fetch });
    const c = compose({ cloud, wireConnectors: (wctx) => wireBridgeConnector(wctx, { createWebSocket: null, env: {}, random: () => 1 }) });
    c.start();
    await vi.advanceTimersByTimeAsync(BRIDGE_START_DELAY_MS + 10_000);
    expect(fetch.mock.calls.length).toBeGreaterThan(0);

    config.toggle(false);
    expect(c.service.status().running).toBe(false);
    const whileOff = fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetch.mock.calls.length).toBe(whileOff);

    config.toggle(true);
    expect(c.service.status().running).toBe(true);
    await vi.advanceTimersByTimeAsync(BRIDGE_START_DELAY_MS + 10_000);
    expect(fetch.mock.calls.length).toBeGreaterThan(whileOff);
    c.stop();
  });
});
