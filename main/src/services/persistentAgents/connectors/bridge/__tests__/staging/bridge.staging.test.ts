/**
 * Live test of the protocol-1 calls the desktop still makes (create a connection, revoke one) against the staging
 * relay. Skipped unless CYBOFLOW_BRIDGE_STAGING_DEVICE_FILE names a JSON file
 * `{ "accountId": string, "deviceId": string, "token": "cbd_..." }` (mode 0600, outside the repo) for a
 * Bridge-entitled staging device. Never runs in CI. The file's contents are never printed.
 *
 * Run: cd main && CYBOFLOW_BRIDGE_STAGING_DEVICE_FILE=/path/device.json \
 *        npx vitest run src/services/persistentAgents/connectors/bridge/__tests__/staging
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLOUD_STAGING_ORIGIN } from '../../../../../../../../shared/types/cloudOrigins';
import { createBridge, type BridgeInstance } from '../../index';
import { RelayHttpError } from '../../relayErrors';
import { FakeCloud, fakeDevice } from '../fakeCloud';
import { connectRequest, FakeCore, opts } from '../fakeCore';

const DEVICE_FILE = process.env.CYBOFLOW_BRIDGE_STAGING_DEVICE_FILE ?? '';
const ORIGIN = (process.env.CYBOFLOW_BRIDGE_STAGING_ORIGIN ?? CLOUD_STAGING_ORIGIN).replace(/\/$/, '');
const enabled = DEVICE_FILE.length > 0;
const LABEL_PREFIX = 'cyboflow-desktop-staging-test';
const RUN = `${Date.now().toString(36)}`;

interface DeviceFile { accountId: string; deviceId: string; token: string }

function readDevice(): DeviceFile {
  const raw = JSON.parse(readFileSync(DEVICE_FILE, 'utf8')) as Partial<DeviceFile>;
  if (typeof raw.accountId !== 'string' || typeof raw.deviceId !== 'string' || typeof raw.token !== 'string') {
    throw new Error('staging device file is missing accountId / deviceId / token');
  }
  return { accountId: raw.accountId, deviceId: raw.deviceId, token: raw.token };
}

/** Global fetch that refuses to send the device token to any host but the staging origin's. */
function guardedFetch(): typeof fetch {
  const allowedHost = new URL(ORIGIN).host;
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const auth = Object.entries(headers).find(([k]) => k.toLowerCase() === 'authorization')?.[1] ?? '';
    if (auth.includes('cbd_') && url.host !== allowedHost) throw new Error('device token aimed at a foreign host');
    return fetch(input, init);
  }) as typeof fetch;
}

describe.skipIf(!enabled)('Bridge against staging', () => {
  let device: DeviceFile;
  let cloud: FakeCloud;
  let core: FakeCore;
  let bridge: BridgeInstance;
  const created: string[] = [];
  let connectionId = '';
  let relayId = '';

  beforeAll(async () => {
    device = readDevice();
    const fetchImpl = guardedFetch();
    cloud = new FakeCloud({
      fetch: fetchImpl,
      device: fakeDevice({ origin: ORIGIN, accountId: device.accountId, deviceId: device.deviceId }),
      token: device.token,
    });
    core = new FakeCore(cloud);
    bridge = createBridge({ ctx: core, cloud, fetch: fetchImpl, appVersion: 'staging-test', createWebSocket: null, env: {} });
    core.register({ definition: bridge.connector.definition, factory: () => bridge.connector });
    bridge.start();
  }, 120_000);

  afterAll(async () => {
    for (const id of created) {
      for (let i = 0; i < 5; i += 1) {
        try {
          await bridge.relay.revoke(id);
          break;
        } catch (e) {
          if (!(e instanceof RelayHttpError) || e.kind !== 'revoke_pending') break;
          await new Promise((r) => setTimeout(r, 5_000));
        }
      }
    }
    bridge?.dispose();
  }, 120_000);

  it('426 for an unsupported protocol header', async () => {
    const res = await fetch(`${ORIGIN}/bridge/v1/connections`, {
      headers: { Authorization: `Bearer ${device.token}`, 'Cyboflow-Relay-Protocol': '99' },
    });
    expect(res.status).toBe(426);
    expect(((await res.json()) as { error?: string }).error).toBe('unsupported_protocol');
    expect(res.headers.get('Cyboflow-Relay-Protocol-Min')).not.toBeNull();
    expect(res.headers.get('Cyboflow-Relay-Protocol-Max')).not.toBeNull();
  });

  it('401 for a malformed token', async () => {
    const res = await fetch(`${ORIGIN}/bridge/v1/connections`, {
      headers: { Authorization: 'Bearer cbd_short', 'Cyboflow-Relay-Protocol': '1' },
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error?: string }).error).toBe('unauthorized');
  });

  it('create relay-http connection', async () => {
    let outcome;
    try {
      outcome = await bridge.connector.connect(
        connectRequest('relay-http', { label: `${LABEL_PREFIX}-${RUN}`, handle: 'stagingbot' }),
        opts(AbortSignal.timeout(15_000)),
      );
    } catch (e) {
      if ((e as { kind?: string }).kind === 'not_entitled') throw new Error('staging device lacks the bridge entitlement');
      throw e;
    }
    created.push(outcome.remoteId);
    relayId = outcome.remoteId;
    connectionId = core.addFromOutcome(outcome, { handle: 'stagingbot' }).connectionId;
    expect(new URL(outcome.pairing?.httpBase ?? '').host).not.toBe(new URL(ORIGIN).host);
    expect(new URL(outcome.pairing?.mcpUrl ?? '').host).not.toBe(new URL(ORIGIN).host);
    expect((outcome.pairing?.oneTimeToken ?? '').startsWith('cbh_')).toBe(true);
  });

  it('revoke', async () => {
    await bridge.connector.disconnect(core.handle(connectionId), opts(AbortSignal.timeout(30_000)));
    // A repeat finds it already revoked (or gone), which counts as done.
    await bridge.connector.disconnect(core.handle(connectionId), opts(AbortSignal.timeout(30_000)));
    expect(relayId).not.toBe('');
  });
});
