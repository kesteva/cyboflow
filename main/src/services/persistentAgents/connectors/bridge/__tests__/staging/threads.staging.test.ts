/**
 * Live two-machine test of agent threads against the staging service. OPT-IN: skipped unless BOTH
 * CYBOFLOW_BRIDGE_STAGING_DEVICE_FILE and CYBOFLOW_BRIDGE_STAGING_DEVICE_FILE_B name a JSON file
 * `{ "accountId": string, "deviceId": string, "token": "cbd_..." }` (mode 0600, outside the repo) for two
 * Bridge-entitled devices of ONE staging account. Never runs in CI. The files' contents are never printed, and the
 * device token is only ever sent to the staging origin.
 *
 * Each device is a machine: its own Bridge (the real thread API client on the shared request pipeline), its own
 * database, and the thread workers the app runs (feed, post outbox, deletes, thread actions, history option).
 * Vendors are relay-http connections driven over their HTTP mailbox. It covers, in order: a post and its receipt; a
 * vendor reply seen on both machines; a group thread with a mention (addressed and context copies); the turn limit,
 * held messages and Continue from the second machine; a reply that named no thread moved into the group; replace and
 * repair through the directory; the history option off, on and off; and the deletes. It leaves the account as it
 * found it (agents disconnected, threads deleted, the option off).
 *
 * Run (by hand, against staging):
 *   cd main && CYBOFLOW_BRIDGE_STAGING_DEVICE_FILE=/path/a.json CYBOFLOW_BRIDGE_STAGING_DEVICE_FILE_B=/path/b.json \
 *     npx vitest run src/services/persistentAgents/connectors/bridge/__tests__/staging/threads.staging.test.ts
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLOUD_STAGING_ORIGIN } from '../../../../../../../../shared/types/cloudOrigins';
import {
  GROUP_THREAD_DISCLOSURE_VERSION,
  HISTORY_DISCLOSURE_VERSION,
  THREAD_BAND_SEQUENCED,
  isConnectorCallable,
} from '../../../../../../../../shared/types/persistentAgents';
import {
  RELAY_PROTOCOL_HEADER,
  RELAY_PROTOCOL_VERSION,
  isRelayThreadEnvelope,
  type CreateConnectionResponse,
  type MailboxInboxRequest,
  type RelayThreadWriteResult,
  type RelayVendorReadPage,
} from '../../../../../../../../shared/types/relayProtocol';
import { PersistentAgentStore } from '../../../../../../orchestrator/persistentAgents/persistentAgentStore';
import type { ThreadsIdentity } from '../../../../../../orchestrator/persistentAgents/rows';
import { makeThreadsTestDb } from '../../../../__tests__/threadsFixtures';
import { THREADS_ERROR_CODES as CODE, type ThreadsTransport } from '../../../../threadsContract';
import { ThreadFeed } from '../../../../threads/threadFeed';
import { PostOutbox } from '../../../../threads/postOutbox';
import { ThreadDeletes } from '../../../../threads/threadDeletes';
import { ThreadManagement } from '../../../../threads/threadManagement';
import { HistorySettings } from '../../../../threads/historySettings';
import { createBridge, type BridgeInstance } from '../../index';
import { FakeCloud, fakeDevice } from '../fakeCloud';
import { FakeCore } from '../fakeCore';

const DEVICE_FILE_A = process.env.CYBOFLOW_BRIDGE_STAGING_DEVICE_FILE ?? '';
const DEVICE_FILE_B = process.env.CYBOFLOW_BRIDGE_STAGING_DEVICE_FILE_B ?? '';
const ORIGIN = (process.env.CYBOFLOW_BRIDGE_STAGING_ORIGIN ?? CLOUD_STAGING_ORIGIN).replace(/\/$/, '');
const enabled = DEVICE_FILE_A.length > 0 && DEVICE_FILE_B.length > 0;
const LABEL_PREFIX = 'cyboflow-desktop-threads-staging-test';
const RUN = Date.now().toString(36);

interface DeviceFile { accountId: string; deviceId: string; token: string }

function readDevice(path: string): DeviceFile {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<DeviceFile>;
  if (typeof raw.accountId !== 'string' || typeof raw.deviceId !== 'string' || typeof raw.token !== 'string') {
    throw new Error('a staging device file is missing accountId / deviceId / token');
  }
  return { accountId: raw.accountId, deviceId: raw.deviceId, token: raw.token };
}

/** Global fetch that refuses to send a device token to any host but the staging origin's. */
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

async function waitFor(pred: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return pred();
}

function inertTimer(): ReturnType<typeof setInterval> {
  const t = setInterval(() => undefined, 1 << 30);
  clearInterval(t);
  return t;
}

const quietLogger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };

interface LiveMachine {
  bridge: BridgeInstance;
  raw: Database.Database;
  store: PersistentAgentStore;
  transport: ThreadsTransport;
  identity: ThreadsIdentity;
  feed: ThreadFeed;
  outbox: PostOutbox;
  deletes: ThreadDeletes;
  management: ThreadManagement;
  history: HistorySettings;
}

function liveMachine(device: DeviceFile): LiveMachine {
  const fetchImpl = guardedFetch();
  const cloud = new FakeCloud({
    fetch: fetchImpl,
    device: fakeDevice({ origin: ORIGIN, accountId: device.accountId, deviceId: device.deviceId }),
    token: device.token,
  });
  const core = new FakeCore(cloud);
  const bridge = createBridge({ ctx: core, cloud, fetch: fetchImpl, appVersion: 'staging-test', createWebSocket: null, env: {} });
  core.register({ definition: bridge.connector.definition, factory: () => bridge.connector });
  bridge.start();
  const { raw, db } = makeThreadsTestDb();
  const store = new PersistentAgentStore(db, { now: () => new Date() });
  const transport = bridge.threads;
  const common = {
    store, transport, isRunning: () => true, isThreadsKilled: () => false, logger: quietLogger,
    captureSeamError: () => undefined,
  };
  const timers = { setInterval: () => inertTimer(), clearInterval: () => undefined };
  const feed = new ThreadFeed({ ...common, ...timers, now: () => new Date(), hasPendingPosts: (i) => store.hasPendingThreadPosts(i) });
  const outbox = new PostOutbox({ ...common, ...timers, now: () => new Date() });
  const deletes = new ThreadDeletes({ ...common, now: () => new Date() });
  const management = new ThreadManagement({ ...common, deletes });
  const history = new HistorySettings({ ...common, deletes });
  feed.start();
  outbox.start();
  deletes.start();
  return {
    bridge, raw, store, transport, identity: { origin: ORIGIN, accountId: device.accountId }, feed, outbox, deletes, management, history,
  };
}

async function sync(...ms: LiveMachine[]): Promise<void> {
  for (const m of ms) {
    await m.feed.runNow();
    await m.deletes.runNow();
    await m.outbox.runNow();
    await m.feed.runNow();
  }
}

/** A relay-http vendor: its connection, registered as an agent of the account and bound to agent threads. */
interface Vendor { agentId: string; handle: string; connectionId: string; httpBase: string; token: string }

async function vendorInbox(v: Vendor, body: MailboxInboxRequest): Promise<RelayThreadWriteResult> {
  const res = await fetch(`${v.httpBase}/inbox`, {
    method: 'POST', headers: { Authorization: `Bearer ${v.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`vendor inbox answered ${res.status}`);
  return (await res.json()) as RelayThreadWriteResult;
}

async function vendorRead(v: Vendor): Promise<RelayVendorReadPage['items']> {
  const items: RelayVendorReadPage['items'] = [];
  let cursor = '';
  for (let i = 0; i < 20; i++) {
    const res = await fetch(`${v.httpBase}/outbox${cursor ? `?since_cursor=${encodeURIComponent(cursor)}` : ''}`, {
      headers: { Authorization: `Bearer ${v.token}` },
    });
    if (!res.ok) throw new Error(`vendor outbox answered ${res.status}`);
    const page = (await res.json()) as RelayVendorReadPage;
    items.push(...page.items);
    cursor = page.cursor;
    if (!page.more) break;
  }
  return items;
}

describe.skipIf(!enabled)('agent threads against staging, two machines', () => {
  let a: LiveMachine;
  let b: LiveMachine;
  const vendors: Vendor[] = [];
  let group = '';

  const expectation = (m: LiveMachine) => {
    const fs = m.store.getThreadsFeedState(m.identity);
    return { expectHistoryGeneration: fs?.history_generation ?? 0, expectEpoch: fs?.epoch ?? 0 };
  };

  async function newVendor(handle: string): Promise<Vendor> {
    const created: CreateConnectionResponse = await a.bridge.relay.createConnection({ transport: 'relay-http', label: `${LABEL_PREFIX}-${RUN}` });
    const agentId = randomUUID();
    const registered = await a.transport.registerAgent({
      agentId, clientOpId: `stg-reg-${RUN}-${handle}`, handle: `${handle}-${RUN}`.slice(0, 32), name: handle, vendor: 'other',
      connectionId: created.connectionId,
    });
    await a.transport.bindAgent(agentId, { clientOpId: `stg-bind-${RUN}-${handle}`, expectGeneration: registered.agent.generation });
    const v = { agentId, handle: registered.agent.handle, connectionId: created.connectionId, httpBase: created.httpBase, token: created.token ?? '' };
    vendors.push(v);
    return v;
  }

  beforeAll(async () => {
    const devA = readDevice(DEVICE_FILE_A);
    const devB = readDevice(DEVICE_FILE_B);
    if (devA.accountId !== devB.accountId) throw new Error('the two staging devices must belong to one account');
    a = liveMachine(devA);
    b = liveMachine(devB);
    // Thread calls wait for the Bridge's start delay.
    expect(await waitFor(() => isConnectorCallable(a.transport.availability()) && isConnectorCallable(b.transport.availability()), 30_000)).toBe(true);
    await sync(a, b);
    expect(a.store.getThreadsFeedState(a.identity)?.epoch).not.toBeNull();
  }, 120_000);

  afterAll(async () => {
    for (const v of vendors) {
      try {
        const agent = await a.transport.patchAgent(v.agentId, { clientOpId: `stg-arch-${RUN}-${v.handle}`, archived: true });
        await a.transport.disconnectAgent(v.agentId, { clientOpId: `stg-disc-${RUN}-${v.handle}`, expectGeneration: agent.generation });
      } catch {
        // best effort: a later run's sweep of the label prefix cleans up
      }
    }
    try {
      await a.history.setEnabled({ enabled: false });
    } catch {
      // best effort
    }
    for (const m of [a, b]) {
      m?.feed.stop();
      m?.outbox.stop();
      m?.deletes.stop();
      m?.bridge.dispose();
      m?.raw.close();
    }
  }, 120_000);

  it('the protocol-1 header still answers for the connection list (the thread API is mounted beside it)', async () => {
    const res = await fetch(`${ORIGIN}/bridge/v1/connections`, {
      headers: { Authorization: 'Bearer cbd_short', [RELAY_PROTOCOL_HEADER]: String(RELAY_PROTOCOL_VERSION) },
    });
    expect(res.status).toBe(401);
  });

  it('a post on A reaches the vendor and both machines; the pickup receipt reaches both', async () => {
    const muse = await newVendor('muse');
    await sync(a, b);
    for (const m of [a, b]) await m.feed.noteThreadOpen(muse.agentId);
    const post = await a.store.enqueueThreadPost(a.identity, muse.agentId, { body: `hello ${RUN}` });
    await sync(a, b);
    const items = await vendorRead(muse);
    expect(items.map((i) => i.body)).toContain(`hello ${RUN}`);
    expect(await waitFor(async () => {
      await sync(a, b);
      const row = b.store.getThreadMessagePage(muse.agentId, null, 100).rows.find((r) => r.row.body === `hello ${RUN}`)?.row;
      return row?.record_id !== null && row !== undefined
        && b.store.listThreadDeliveryRows([row.record_id ?? '']).some((d) => d.state === 'picked_up');
    }, 30_000)).toBe(true);
    expect(a.store.getThreadMessagePage(muse.agentId, null, 100).rows.find((r) => r.row.id === post.messageId)?.row.post_state).toBe('posted');
  }, 120_000);

  it('a vendor reply shows on both machines at the same position', async () => {
    const muse = vendors[0];
    const res = await vendorInbox(muse, { id: `stg-reply-${RUN}`, text: `lantern ${RUN}` });
    expect(res.thread_id).toBe(muse.agentId);
    expect(await waitFor(async () => {
      await sync(a, b);
      const seqOf = (m: LiveMachine) => m.store.getThreadMessagePage(muse.agentId, null, 100).rows.find((r) => r.row.body === `lantern ${RUN}`)?.row.seq;
      return seqOf(a) !== undefined && seqOf(a) === seqOf(b);
    }, 30_000)).toBe(true);
  }, 120_000);

  it('a group with a mention: the addressed member is woken, the other gets context; a reply naming the thread is forwarded', async () => {
    const muse = vendors[0];
    const duet = await newVendor('duet');
    await sync(a, b);
    ({ threadId: group } = await a.management.create({
      memberAgentIds: [muse.agentId, duet.agentId], title: `Launch plan ${RUN}`, turnLimit: 0,
      acknowledgedGroupDisclosureVersion: GROUP_THREAD_DISCLOSURE_VERSION,
    }));
    await sync(a, b);
    for (const m of [a, b]) await m.feed.noteThreadOpen(group);
    await a.store.enqueueThreadPost(a.identity, group, { body: `@${duet.handle} go ${RUN}`, mentions: [duet.agentId] });
    await sync(a);
    const duetItems = (await vendorRead(duet)).filter(isRelayThreadEnvelope).filter((i) => i.thread.id === group);
    const museItems = (await vendorRead(muse)).filter(isRelayThreadEnvelope).filter((i) => i.thread.id === group);
    expect(duetItems.map((i) => i.addressed.you)).toEqual([true]);
    expect(museItems.map((i) => i.addressed.you)).toEqual([false]);
    // duet's first reply in the round is free; muse reads it as context.
    await vendorInbox(duet, { id: `stg-duet-${RUN}`, text: 'on it', thread_id: group });
    const forwarded = (await vendorRead(muse)).filter(isRelayThreadEnvelope).filter((i) => i.thread.id === group);
    expect(forwarded.map((i) => [i.sender.kind, i.body.includes('on it')])).toEqual([['agent', true]]);
  }, 120_000);

  it('the turn limit holds a costing reply; Continue from B releases it as a digest', async () => {
    const [muse, duet] = vendors;
    // Limit 0: muse was not addressed by the opener, so its message costs one and is held.
    await vendorInbox(muse, { id: `stg-held-${RUN}`, text: 'held reply', thread_id: group });
    await vendorInbox(duet, { id: `stg-held2-${RUN}`, text: 'held too', thread_id: group });
    expect(await waitFor(async () => {
      await sync(b);
      return b.store.getThreadRow(group)?.paused === 1;
    }, 30_000)).toBe(true);
    const out = await b.management.continueRound({ threadId: group });
    expect(out).toMatchObject({ continued: true, released: 2 });
    await sync(a, b);
    expect(await waitFor(async () => {
      await sync(a);
      return a.store.getThreadRow(group)?.round === out.round.round;
    }, 30_000)).toBe(true);
  }, 120_000);

  it('a reply that named no thread lands in the home thread and is moved into the group from B', async () => {
    const [muse, duet] = vendors;
    const reply = await vendorInbox(muse, { id: `stg-private-${RUN}`, text: `meant for the group ${RUN}` });
    expect([reply.thread_id, reply.stored_in_home_thread]).toEqual([muse.agentId, true]);
    let messageId = '';
    expect(await waitFor(async () => {
      await sync(b);
      messageId = b.store.getThreadMessagePage(muse.agentId, null, 100).rows.find((r) => r.row.record_id === reply.message_id)?.row.id ?? '';
      return messageId !== '';
    }, 30_000)).toBe(true);
    const moved = await b.management.moveToThread({ messageId, threadId: group, mentions: [duet.agentId] });
    expect(await waitFor(async () => {
      await sync(a);
      return a.store.getThreadMessagePage(group, null, 200).rows.some((r) => r.row.record_id === moved.recordId && r.row.moved_json !== null);
    }, 30_000)).toBe(true);
  }, 120_000);

  it('replace from A and repair from B, each through the directory, are seen by the other machine', async () => {
    const muse = vendors[0];
    const next: CreateConnectionResponse = await a.bridge.relay.createConnection({ transport: 'relay-http', label: `${LABEL_PREFIX}-${RUN}` });
    const generation = a.store.getAgentRow(muse.agentId)?.relay_generation ?? 1;
    const replaced = await a.transport.replaceAgent(muse.agentId, {
      clientOpId: `stg-replace-${RUN}`, expectGeneration: generation, newConnectionId: next.connectionId,
    });
    expect(replaced.generation).toBe(generation + 1);
    muse.connectionId = next.connectionId;
    muse.httpBase = next.httpBase;
    muse.token = next.token ?? '';
    expect(await waitFor(async () => {
      await sync(b);
      return b.store.getAgentRow(muse.agentId)?.relay_generation === replaced.generation;
    }, 60_000)).toBe(true);
    const repaired = await b.transport.repairAgent(muse.agentId, { clientOpId: `stg-repair-${RUN}`, expectGeneration: replaced.generation });
    expect(repaired.generation).toBe(replaced.generation + 1);
    muse.token = repaired.token ?? muse.token;
    expect(await waitFor(async () => {
      await sync(a);
      return a.store.getAgentRow(muse.agentId)?.relay_generation === repaired.generation;
    }, 60_000)).toBe(true);
  }, 180_000);

  it('the history option off, on and off: expiry is fixed when a record is written', async () => {
    const muse = vendors[0];
    await a.history.setEnabled({ enabled: true, acknowledgedDisclosureVersion: HISTORY_DISCLOSURE_VERSION });
    const kept = await vendorInbox(muse, { id: `stg-kept-${RUN}`, text: 'kept' });
    await a.history.setEnabled({ enabled: false });
    const expiring = await vendorInbox(muse, { id: `stg-expiring-${RUN}`, text: 'expiring' });
    expect(await waitFor(async () => {
      await sync(b);
      const rows = b.store.getThreadMessagePage(muse.agentId, null, 200).rows.map((r) => r.row);
      const k = rows.find((r) => r.record_id === kept.message_id);
      const e = rows.find((r) => r.record_id === expiring.message_id);
      return k !== undefined && e !== undefined && k.expires_at === null && e.expires_at !== null;
    }, 30_000)).toBe(true);
    expect(b.history.current()).toMatchObject({ known: true, enabled: false });
  }, 120_000);

  it('deletes: the group deleted everywhere disappears on B; a home thread is cleared, not deleted', async () => {
    const muse = vendors[0];
    await a.management.remove({ threadId: group });
    expect(await waitFor(async () => {
      await sync(a, b);
      return b.store.getThreadRow(group)?.deleted_at !== null && b.store.getThreadRow(group) !== null;
    }, 60_000)).toBe(true);
    const cleared = await b.management.remove({ threadId: muse.agentId });
    expect(cleared.kind).toBe('clear_thread');
    expect(await waitFor(async () => {
      await sync(a, b);
      return a.store.getThreadMessagePage(muse.agentId, null, 200).rows.every((r) => r.row.band !== THREAD_BAND_SEQUENCED);
    }, 60_000)).toBe(true);
    expect(a.store.getThreadRow(muse.agentId)?.deleted_at).toBeNull();
    // A stale write naming the old generation is refused with the current one.
    const stale = { ...expectation(a), expectHistoryGeneration: expectation(a).expectHistoryGeneration - 1 };
    await expect(a.transport.postMessage(muse.agentId, { clientOpId: `stg-stale-${RUN}`, body: 'stale', mentions: [], ...stale }))
      .rejects.toMatchObject({ threadsCode: CODE.stale_generation });
  }, 180_000);
});
