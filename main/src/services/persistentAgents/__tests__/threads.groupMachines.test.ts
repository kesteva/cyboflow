/**
 * Two-machine acceptance for group threads (design 6, the G activation list) on the in-memory thread store double:
 * two full persistent-agents compositions, each with its own database and its own device of one account, share one
 * double, and everything goes through the service facade the router calls, so what is asserted is what the
 * renderer is given. The agents were created elsewhere; both machines adopt them from the directory.
 *
 * - an 8-member round at the turn limit, every vendor answering everything it reads: at most the design's worst case
 *   of envelopes, the thread paused with the same count on both machines, the held cap reached, then refused;
 * - held, digest and Continue from the second machine: one digest each member reads, linked to what it folds, then
 *   the new round's free replies;
 * - a late reply, answering a message of an earlier round: judged against the current round, shown in log order;
 * - a member removed during a round: what it had not read is withdrawn and leaves the receipt count;
 * - a reply that named no thread lands in the agent's home thread and is moved into the group from either machine.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';
import type { ConfigManager } from '../../configManager';
import { dbAdapter } from '../../../orchestrator/__test_fixtures__/dbAdapter';
import { composePersistentAgents, type PersistentAgentsComposition, type PersistentAgentsCompositionDeps } from '../../../persistentAgentsComposition';
import { _resetPersistentAgentsFacadeForTesting } from '../../../orchestrator/persistentAgentsBridge';
import { GROUP_THREAD_DISCLOSURE_VERSION, type ThreadMessageView } from '../../../../../shared/types/persistentAgents';
import {
  THREAD_MEMBERS_MAX,
  TURN_LIMIT_DEFAULT,
  heldCap,
  type ThreadsErrorCode,
} from '../../../../../shared/types/relayProtocol';
import { FakeThreadsRelay, type FakeVendorItem } from '../connectors/bridge/__tests__/fakeThreadsRelay';
import { THREADS_ERROR_CODES as CODE, ThreadsTransportError } from '../threadsContract';
import { checked } from '../threads/__tests__/threadsHarness';
import { THREADS_MIGRATIONS, readThreadsMigration } from './threadsFixtures';
import { createFakeConnector, makeLogger } from './fakeConnector';

const ACK = GROUP_THREAD_DISCLOSURE_VERSION;
const AGENTS = Array.from({ length: THREAD_MEMBERS_MAX }, (_, i) => `aaaaaaaa-1111-4222-8333-44444444444${i}`);
const HANDLES = ['duet', 'muse', 'scout', 'lark', 'wren', 'kite', 'finch', 'robin'];

class FakeConfig extends EventEmitter {
  isAgentsAvailable(): boolean { return true; }
  isAgentsEnabled(): boolean { return true; }
  getConfig(): ReturnType<ConfigManager['getConfig']> {
    return { agents: { enabled: true } } as ReturnType<ConfigManager['getConfig']>;
  }
}

interface Machine {
  name: string;
  raw: Database.Database;
  comp: PersistentAgentsComposition;
}

const machines: Machine[] = [];
afterEach(() => {
  for (const m of machines.splice(0)) {
    m.comp.stop();
    m.raw.close();
  }
  _resetPersistentAgentsFacadeForTesting();
});

function machine(relay: FakeThreadsRelay, name: string): Machine {
  const raw = new Database(':memory:');
  raw.pragma('foreign_keys = ON');
  for (const f of THREADS_MIGRATIONS) raw.exec(readThreadsMigration(f));
  const fake = createFakeConnector({ now: () => new Date(relay.nowMs) });
  const device = checked(relay.device({ deviceId: `dev_${name}` }));
  const deps: PersistentAgentsCompositionDeps = {
    db: dbAdapter(raw),
    configManager: new FakeConfig() as unknown as PersistentAgentsCompositionDeps['configManager'],
    logger: makeLogger(),
    cloud: null,
    captureSeamError: () => undefined,
    encrypt: (p) => Buffer.from(p),
    decrypt: (c) => c.toString(),
    now: () => new Date(relay.nowMs),
    wireConnectors: (ctx) => {
      ctx.register(fake.registration);
      return { start() {}, stop() {}, threads: device };
    },
  };
  const m = { name, raw, comp: composePersistentAgents(deps) };
  machines.push(m);
  return m;
}

async function settle(...ms: Machine[]): Promise<void> {
  for (let i = 0; i < 3; i++) {
    for (const m of ms) {
      await m.comp.threads?.feed.runNow();
      await m.comp.threads?.outbox.runNow();
      await m.comp.threads?.feed.runNow();
    }
  }
}

/** An account whose agents were created elsewhere (registered and bound), and two machines that adopt them. */
async function account(count: number): Promise<{ relay: FakeThreadsRelay; a: Machine; b: Machine; agents: string[] }> {
  const relay = new FakeThreadsRelay();
  const origin = relay.device({ deviceId: 'dev_origin' });
  const agents = AGENTS.slice(0, count);
  for (const [i, agentId] of agents.entries()) {
    const connectionId = relay.createConnection('relay-http');
    await origin.registerAgent({ agentId, clientOpId: `reg-${i}`, handle: HANDLES[i], name: HANDLES[i], vendor: 'other', connectionId });
    await origin.bindAgent(agentId, { clientOpId: `bind-${i}`, expectGeneration: 1 });
  }
  const a = machine(relay, 'a');
  const b = machine(relay, 'b');
  for (const m of [a, b]) {
    m.comp.start();
    await vi.waitFor(() => expect(m.comp.service.listAgents({ includeArchived: false })).toHaveLength(count), { timeout: 5_000 });
  }
  return { relay, a, b, agents };
}

/** Create a group on A with these members, and open it on both machines (its records sync from then on). */
async function openGroup(a: Machine, b: Machine, members: string[], turnLimit = TURN_LIMIT_DEFAULT): Promise<string> {
  const { threadId } = await a.comp.service.createThread({ memberAgentIds: members, title: 'Launch plan', turnLimit, acknowledgedGroupDisclosureVersion: ACK });
  await settle(a, b);
  for (const m of [a, b]) m.comp.service.getThread({ threadId, limit: 1 });
  await settle(a, b);
  return threadId;
}

const page = (m: Machine, threadId: string): ThreadMessageView[] => m.comp.service.getThread({ threadId, limit: 200 }).messages;
const summary = (m: Machine, threadId: string) => m.comp.service.listThreads().find((t) => t.id === threadId);
const texts = (m: Machine, threadId: string): string[] => page(m, threadId).filter((v) => v.sender.kind !== 'system').map((v) => v.body);

function refusedWith(fn: () => unknown, code: ThreadsErrorCode): boolean {
  try {
    fn();
  } catch (e) {
    return e instanceof ThreadsTransportError && e.hasCode(code);
  }
  return false;
}

describe('group threads, two machines, one account', () => {
  it('an 8-member round at the limit, held, digest and Continue from the second machine, then a late reply', async () => {
    const { relay, a, b, agents } = await account(THREAD_MEMBERS_MAX);
    const group = await openGroup(a, b, agents);
    expect(summary(b, group)?.members.map((m) => m.handle)).toEqual(HANDLES);

    // The user writes to everyone; every vendor answers every message it reads, until nothing new arrives.
    await a.comp.service.send({ threadId: group, text: 'Everyone: what goes first?' });
    await settle(a);
    let envelopes = 0;
    let refused = 0;
    const firstRead = new Map<string, FakeVendorItem>();
    for (let pass = 0; pass < 50; pass++) {
      let read = 0;
      for (const [i, agent] of agents.entries()) {
        const items = relay.vendorRead(agent);
        read += items.length;
        envelopes += items.length;
        if (!firstRead.has(agent) && items[0]) firstRead.set(agent, items[0]);
        for (const item of items) {
          try {
            relay.vendorPost(agent, { body: `${HANDLES[i]} on ${item.recordId}`, threadId: group });
          } catch (e) {
            if (!(e instanceof ThreadsTransportError) || !e.hasCode(CODE.thread_paused)) throw e;
            refused += 1;
          }
        }
      }
      if (read === 0) break;
    }
    // Worst case per round with N members and limit L: N of the opener, N of the digest, (N + L)(N - 1) forwarded.
    const n = THREAD_MEMBERS_MAX;
    // With everyone answering everything, the round reaches that bound before its digest: the opener to all 8, each
    // member's free first reply and the 6 costing ones forwarded to the 7 others.
    expect(envelopes).toBe(n + (n + TURN_LIMIT_DEFAULT) * (n - 1));
    expect(refused).toBeGreaterThan(0);
    await settle(a, b);
    for (const m of [a, b]) {
      expect(summary(m, group)?.round).toMatchObject({ autoUsed: TURN_LIMIT_DEFAULT, limit: TURN_LIMIT_DEFAULT, paused: true, heldCount: heldCap(n) });
      expect(page(m, group).filter((v) => v.held)).toHaveLength(heldCap(n));
    }
    // The user's message: picked up by all 8.
    const opener = page(a, group).find((v) => v.body === 'Everyone: what goes first?')!;
    expect(opener.receipt).toEqual({ pickedUp: n, of: n, skipped: 0 });
    expect(page(b, group).find((v) => v.recordId === opener.recordId)?.receipt).toEqual({ pickedUp: n, of: n, skipped: 0 });
    // A paused thread refuses a vendor post past the held cap, and stores nothing.
    const stored = relay.records(group).length;
    expect(refusedWith(() => relay.vendorPost(agents[0], { body: 'one more', threadId: group }), CODE.thread_paused)).toBe(true);
    expect(relay.records(group)).toHaveLength(stored);

    // Continue from B: one digest of the 16 held messages; it addresses every member (they named nobody).
    const out = await b.comp.service.continueThread({ threadId: group });
    expect(out).toMatchObject({ continued: true, released: heldCap(n), round: { autoUsed: 0, paused: false, heldCount: 0 } });
    // A second Continue from A, which still shows the old round, is refused: one round was opened.
    await expect(a.comp.service.continueThread({ threadId: group })).rejects.toMatchObject({ code: CODE.stale_round });
    await settle(b, a);
    for (const m of [a, b]) {
      expect(summary(m, group)?.round).toMatchObject({ round: out.round.round, paused: false, heldCount: 0 });
      const vs = page(m, group);
      const digest = vs.filter((v) => v.digest !== null);
      expect(digest.map((v) => v.digest?.label)).toEqual([`${heldCap(n)} held messages released`]);
      expect(digest[0].addressed).toEqual({ all: true, agentIds: [] });
      expect(digest[0].digest?.messageIds.every((id) => id !== null && vs.some((v) => v.id === id && v.digested))).toBe(true);
      expect(vs.filter((v) => v.held)).toHaveLength(0);
    }
    // Each member reads the digest first (all 8: each has others' held messages to read), which brings the round to the
    // worst case exactly; then the new round's free replies are forwarded.
    const digestRecord = page(a, group).find((v) => v.digest !== null)!.recordId;
    expect(relay.deliveries(digestRecord ?? '').map((d) => d.agentId)).toEqual([...agents].sort());
    expect(envelopes + n).toBe(n + n + (n + TURN_LIMIT_DEFAULT) * (n - 1));
    expect(relay.vendorRead(agents[1]).map((i) => i.recordId)).toEqual([digestRecord]);
    relay.vendorPost(agents[1], { body: 'muse after the digest', threadId: group });
    expect(relay.summary(group)?.round.autoUsed).toBe(0);
    expect(relay.vendorRead(agents[2]).map((i) => i.record.body)).toEqual(expect.arrayContaining(['muse after the digest']));

    // A late reply: scout answers the very first message it read, rounds ago. It is judged against the current round
    // (scout was addressed by the digest that opened it and has not posted yet: free) and shown in log order.
    const late = relay.vendorPost(agents[2], { body: 'scout, late, on the first question', inReplyTo: firstRead.get(agents[2])!.envelopeId });
    expect(late.thread_id).toBe(group);
    expect(relay.summary(group)?.round.autoUsed).toBe(0);
    expect(relay.deliveries(late.message_id).map((d) => d.state)).toEqual(Array(n - 1).fill('queued'));
    await settle(a, b);
    for (const m of [a, b]) expect(texts(m, group).slice(-2)).toEqual(['muse after the digest', 'scout, late, on the first question']);
  });

  it('a member removed during a round from the second machine: its unread copies are withdrawn and leave the receipt count', async () => {
    const { relay, a, b, agents } = await account(3);
    const [duet, muse, scout] = agents;
    const group = await openGroup(a, b, agents);
    const { messageId } = await a.comp.service.send({ threadId: group, text: '@muse please start', mentions: [muse] });
    await settle(a);
    relay.handOff();
    relay.vendorRead(duet);
    relay.vendorRead(muse);
    // scout's copy is on its mailbox, not read yet. B removes scout.
    await b.comp.service.removeThreadMember({ threadId: group, agentId: scout });
    expect(relay.vendorRead(scout)).toEqual([]);
    await settle(b, a);
    for (const m of [a, b]) {
      expect(summary(m, group)?.members.map((x) => x.agentId)).toEqual([duet, muse]);
      expect(page(m, group).some((v) => v.system?.code === 'member_left')).toBe(true);
    }
    const post = page(a, group).find((v) => v.id === messageId)!;
    expect(post.deliveries.find((d) => d.agentId === scout)).toMatchObject({ state: 'skipped', reason: 'removed' });
    expect(post.receipt).toEqual({ pickedUp: 2, of: 2, skipped: 1 });
    expect(post.deliveries.find((d) => d.agentId === muse)?.addressed).toBe(true);
    // A later message from scout naming the thread is refused; muse's free reply goes on.
    expect(refusedWith(() => relay.vendorPost(scout, { body: 'still here?', threadId: group }), CODE.not_a_member)).toBe(true);
    relay.vendorPost(muse, { body: 'starting', threadId: group });
    expect(relay.summary(group)?.round.autoUsed).toBe(0);
    // Mentions are member ids: scout can no longer be addressed.
    await expect(a.comp.service.send({ threadId: group, text: '@scout?', mentions: [scout] })).rejects.toMatchObject({ name: 'InvalidAgentInputError' });
  });

  it('a reply that named no thread lands in the home thread; moved from the second machine, both machines show it in the group', async () => {
    const { relay, a, b, agents } = await account(3);
    const [duet, muse] = agents;
    const group = await openGroup(a, b, [duet, muse]);
    for (const m of [a, b]) m.comp.service.getThread({ threadId: duet, limit: 1 });
    const reply = relay.vendorPost(duet, { body: 'The migration should go first.' });
    // Stored privately; the tool result tells the agent how to answer in a group.
    expect([reply.thread_id, reply.stored_in_home_thread]).toEqual([duet, true]);
    await settle(a, b);
    const inHome = page(b, duet).find((v) => v.recordId === reply.message_id)!;
    expect(inHome.moveTargetThreadIds).toEqual([group]);
    // The third agent is in no group: nothing to move to.
    const solo = relay.vendorPost(agents[2], { body: 'solo' });
    expect(solo.stored_in_home_thread).toBe(false);

    const moved = await b.comp.service.moveToThread({ messageId: inHome.id, threadId: group, mentions: [muse] });
    await settle(b, a);
    for (const m of [a, b]) {
      const v = page(m, group).find((x) => x.recordId === moved.recordId)!;
      expect(v).toMatchObject({
        body: 'The migration should go first.', movedByUser: true, addressed: { all: false, agentIds: [muse] },
        sender: { kind: 'agent', agentId: duet, handle: 'duet' },
      });
      // Still in the home thread too.
      expect(page(m, duet).some((x) => x.recordId === reply.message_id)).toBe(true);
    }
    // Only muse is woken; the round the move opened gives muse a free reply.
    expect(relay.deliveries(moved.recordId ?? '').map((d) => [d.agentId, d.addressed])).toEqual([[muse, true]]);
    relay.vendorPost(muse, { body: 'agreed', threadId: group });
    expect(relay.summary(group)?.round.autoUsed).toBe(0);
  });
});
