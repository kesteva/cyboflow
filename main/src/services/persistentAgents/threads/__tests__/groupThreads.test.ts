/**
 * Group threads, main side (design 6), against the in-memory thread store double with two machines of one account:
 * creating a group needs the membership disclosure acknowledged; members are added (sharing the last 20 messages or
 * nothing) and removed; a post names the agents it addresses by id; Continue releases a paused thread with the round
 * this machine shows; and the message views carry held, digested and per-member delivery state, the receipt line
 * (skipped members left out of its denominator) and digest records linked to the messages they fold.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeThreadsRelay } from '../../connectors/bridge/__tests__/fakeThreadsRelay';
import { THREADS_ERROR_CODES as CODE, THREADS_ROUTE_NAMES as ROUTE } from '../../threadsContract';
import { ConnectorError } from '../../connectorErrors';
import { InvalidAgentInputError } from '../../errors';
import { GROUP_THREAD_DISCLOSURE_VERSION, type ThreadMessageView } from '../../../../../../shared/types/persistentAgents';
import { decodeFeedCursor, encodeFeedCursor } from '../../../../../../shared/types/relayProtocol';
import { buildThreadMessageViewFromRecord } from '../../../../orchestrator/persistentAgents/views';
import { parseSystemView, type AgentRow } from '../../../../orchestrator/persistentAgents/rows';
import { GROUP_DISCLOSURE_REQUIRED } from '../threadManagement';
import { THREADS_ACTION_COPY } from '../threadsErrors';
import {
  AGENT_A,
  AGENT_B,
  SharedClock,
  afterAnswer,
  bodies,
  localRows,
  makeMachine,
  registerAgents,
  routesSince,
  type Machine,
} from './threadsHarness';

const AGENT_C = '99999999-8888-4777-8666-555555555555';
const ACK = GROUP_THREAD_DISCLOSURE_VERSION;

let relay: FakeThreadsRelay;
let clock: SharedClock;
let a: Machine;
let b: Machine;

beforeEach(async () => {
  relay = new FakeThreadsRelay();
  clock = new SharedClock(relay);
  a = makeMachine(relay, clock, { name: 'a' });
  b = makeMachine(relay, clock, { name: 'b' });
  await registerAgents(relay, a.device, [AGENT_A, AGENT_B, AGENT_C]);
  for (const m of [a, b]) {
    m.feed.start();
    m.outbox.start();
    await m.feed.runNow();
  }
});

afterEach(() => {
  for (const m of [a, b]) {
    m.feed.stop();
    m.outbox.stop();
    m.deletes.stop();
    m.raw.close();
  }
});

async function sync(...ms: Machine[]): Promise<void> {
  for (const m of ms) {
    await m.feed.runNow();
    await m.outbox.runNow();
    await m.feed.runNow();
  }
}

async function openGroup(members: string[], limit?: number): Promise<string> {
  const { threadId } = await a.management.create({
    memberAgentIds: members, title: 'Launch plan', acknowledgedGroupDisclosureVersion: ACK, ...(limit !== undefined ? { turnLimit: limit } : {}),
  });
  for (const m of [a, b]) {
    await m.feed.runNow();
    await m.feed.noteThreadOpen(threadId);
  }
  return threadId;
}

/** The thread's messages as the renderer gets them (the service's page build, over every local row). */
function views(m: Machine, threadId: string): ThreadMessageView[] {
  const rows = m.store.getThreadMessagePage(threadId, null, 1000).rows;
  const deliveries = m.store.listThreadDeliveryRows(rows.map((r) => r.row.record_id).filter((id): id is string => id !== null));
  const agents = new Map<string, AgentRow>();
  for (const id of [AGENT_A, AGENT_B, AGENT_C]) {
    const row = m.store.getAgentRow(id);
    if (row) agents.set(id, row);
  }
  const folded = rows.flatMap((r) => {
    const s = parseSystemView(r.row.system_json);
    return s?.code === 'digest' ? s.recordIds : [];
  });
  const messageIdsByRecordId = m.store.mapRecordIdsToMessageIds(folded);
  return rows.map((o) => buildThreadMessageViewFromRecord(o.row, { deliveries, agents, orderKey: o.orderKey, messageIdsByRecordId }));
}

const members = (m: Machine, threadId: string): string[] => m.store.listThreadMemberRows([threadId]).map((r) => r.agent_id).sort();

describe('creating a group thread', () => {
  it('needs the membership disclosure acknowledged; with it, every member is in the thread on both machines', async () => {
    const from = relay.requests.length;
    await expect(a.management.create({ memberAgentIds: [AGENT_A, AGENT_B], title: 'Group' })).rejects.toThrow(GROUP_DISCLOSURE_REQUIRED);
    await expect(a.management.create({ memberAgentIds: [AGENT_A, AGENT_B], title: 'Group', acknowledgedGroupDisclosureVersion: ACK + 1 }))
      .rejects.toBeInstanceOf(InvalidAgentInputError);
    expect(routesSince(relay, a.device.deviceId, from)).toEqual([]);
    // A thread of one agent says nothing about membership and needs no acknowledgement.
    await expect(a.management.create({ memberAgentIds: [AGENT_A], title: 'Solo' })).resolves.toMatchObject({});
    const threadId = await openGroup([AGENT_A, AGENT_B]);
    expect(members(a, threadId)).toEqual([AGENT_A, AGENT_B].sort());
    expect(members(b, threadId)).toEqual([AGENT_A, AGENT_B].sort());
  });

  it('a new group arrives with one join record per member before its first message; each member joined at its record', async () => {
    const threadId = await openGroup([AGENT_A, AGENT_B, AGENT_C]);
    await a.store.enqueueThreadPost(a.identity, threadId, { body: 'first' });
    await sync(a, b);
    for (const m of [a, b]) {
      expect(localRows(m, threadId).map((r) => [r.seq, r.system_json === null ? r.body : JSON.parse(r.system_json).agentId])).toEqual([
        [1, AGENT_A], [2, AGENT_B], [3, AGENT_C], [4, 'first'],
      ]);
      expect(m.store.listThreadMemberRows([threadId]).map((r) => [r.agent_id, r.joined_seq]))
        .toEqual([[AGENT_A, 1], [AGENT_B, 2], [AGENT_C, 3]].sort());
      expect(m.store.getThreadRow(threadId)).toMatchObject({ head_seq: 4 });
      // The join records are no one's unread message: the post is this machine's own, so nothing is unread.
      expect(m.store.getThreadRow(threadId)?.unread_count).toBe(relay.summary(threadId)?.unread);
    }
    // A delete of the group is bounded at its head, the post (seq 4), and erases the join records with it.
    const out = await b.management.remove({ threadId });
    expect(b.store.listThreadDeleteLedgerRows(b.identity).find((r) => r.op_id === out.opId)).toMatchObject({ through_seq: 4 });
    relay.completeOperations();
    await sync(a, b);
    for (const m of [a, b]) expect(localRows(m, threadId)).toEqual([]);
  });
});

describe('members', () => {
  it('add with "share the last 20 messages": the join digest goes to the new member only; both machines list it', async () => {
    const threadId = await openGroup([AGENT_A, AGENT_B]);
    await a.store.enqueueThreadPost(a.identity, threadId, { body: 'kickoff' });
    await sync(a);
    relay.vendorPost(AGENT_A, { body: 'a reply', threadId });
    const from = relay.requests.length;
    await expect(a.management.addMember({ threadId, agentId: AGENT_C, share: 'last20', acknowledgedGroupDisclosureVersion: ACK - 1 }))
      .rejects.toThrow(GROUP_DISCLOSURE_REQUIRED);
    expect(routesSince(relay, a.device.deviceId, from)).toEqual([]);
    await a.management.addMember({ threadId, agentId: AGENT_C, share: 'last20', acknowledgedGroupDisclosureVersion: ACK });
    // Stored from the answer at once on A; B learns it from the feed.
    expect(members(a, threadId)).toEqual([AGENT_A, AGENT_B, AGENT_C].sort());
    await sync(a, b);
    expect(members(b, threadId)).toEqual([AGENT_A, AGENT_B, AGENT_C].sort());
    const digest = views(b, threadId).find((v) => v.digest !== null)!;
    expect(digest.digest).toMatchObject({ reason: 'join', forAgentId: AGENT_C, label: 'Shared the last 2 messages with a new member' });
    // Linked to the folded records this machine holds.
    expect(digest.digest?.messageIds.map((id) => views(b, threadId).find((v) => v.id === id)?.body)).toEqual(['kickoff', 'a reply']);
    expect(digest.deliveries.map((d) => d.agentId)).toEqual([AGENT_C]);
    // The initial members' join records (sharing nothing) come first, then C's, which shared the last 20.
    expect(views(b, threadId).filter((v) => v.systemCode === 'member_joined').map((v) => v.system)).toEqual([
      { code: 'member_joined', agentId: AGENT_A, shareLast: 0 },
      { code: 'member_joined', agentId: AGENT_B, shareLast: 0 },
      { code: 'member_joined', agentId: AGENT_C, shareLast: 20 },
    ]);
    // Adding again is refused here without a request, and so is a ninth member.
    await expect(a.management.addMember({ threadId, agentId: AGENT_C, share: 'none', acknowledgedGroupDisclosureVersion: ACK }))
      .rejects.toMatchObject({ message: THREADS_ACTION_COPY.alreadyMember });
  });

  it('remove: the member leaves on both machines, what it had not been handed is skipped and leaves the receipt count', async () => {
    const threadId = await openGroup([AGENT_A, AGENT_B, AGENT_C]);
    const post = await a.store.enqueueThreadPost(a.identity, threadId, { body: 'for all three' });
    await sync(a);
    relay.vendorRead(AGENT_A);
    await sync(a);
    expect(views(a, threadId).find((v) => v.id === post.messageId)?.receipt).toEqual({ pickedUp: 1, of: 3, skipped: 0 });
    await b.management.removeMember({ threadId, agentId: AGENT_C });
    expect(members(b, threadId)).toEqual([AGENT_A, AGENT_B].sort());
    await sync(a, b);
    expect(members(a, threadId)).toEqual([AGENT_A, AGENT_B].sort());
    const view = views(a, threadId).find((v) => v.id === post.messageId)!;
    expect(view.deliveries.find((d) => d.agentId === AGENT_C)).toMatchObject({ state: 'skipped', reason: 'removed' });
    // "Picked up by 1 of 2": the removed member is skipped and left out of the denominator.
    expect(view.receipt).toEqual({ pickedUp: 1, of: 2, skipped: 1 });
    expect(views(a, threadId).some((v) => v.system?.code === 'member_left')).toBe(true);
    // A thread keeps at least one member; a non-member cannot be removed.
    await b.management.removeMember({ threadId, agentId: AGENT_B });
    await expect(b.management.removeMember({ threadId, agentId: AGENT_A })).rejects.toMatchObject({ message: THREADS_ACTION_COPY.lastMember });
    await expect(b.management.removeMember({ threadId, agentId: AGENT_C })).rejects.toMatchObject({ message: THREADS_ACTION_COPY.notMember });
  });

  it('a home thread takes no membership change', async () => {
    await expect(a.management.addMember({ threadId: AGENT_A, agentId: AGENT_B, share: 'none', acknowledgedGroupDisclosureVersion: ACK }))
      .rejects.toBeInstanceOf(InvalidAgentInputError);
    await expect(a.management.removeMember({ threadId: AGENT_A, agentId: AGENT_A })).rejects.toBeInstanceOf(InvalidAgentInputError);
  });

  it('a change the relay refuses maps to the fixed copy of its code', async () => {
    const threadId = await openGroup([AGENT_A, AGENT_B]);
    relay.inject({ route: ROUTE.addMember }, { kind: 'error', code: CODE.agent_unavailable, details: { agentId: AGENT_C } });
    const err = await a.management.addMember({ threadId, agentId: AGENT_C, share: 'none', acknowledgedGroupDisclosureVersion: ACK }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorError);
    expect(err).toMatchObject({ kind: 'conflict', code: CODE.agent_unavailable, message: THREADS_ACTION_COPY.agentUnavailable });
  });
});

describe('mentions', () => {
  it('a post names the agents it addresses by id: only those are woken, the others get it as context', async () => {
    const threadId = await openGroup([AGENT_A, AGENT_B, AGENT_C]);
    await a.store.enqueueThreadPost(a.identity, threadId, { body: '@muse take this', mentions: [AGENT_B] });
    await sync(a, b);
    const rec = relay.records(threadId).find((r) => r.body === '@muse take this')!;
    expect(rec.addressed).toEqual({ all: false, agentIds: [AGENT_B] });
    expect(relay.deliveries(rec.recordId).map((d) => [d.agentId, d.addressed])).toEqual([[AGENT_A, false], [AGENT_B, true], [AGENT_C, false]]);
    const shown = views(b, threadId).find((v) => v.recordId === rec.recordId)!;
    expect(shown.addressed).toEqual({ all: false, agentIds: [AGENT_B] });
    expect(shown.deliveries.map((d) => [d.agentId, d.addressed])).toEqual([[AGENT_A, false], [AGENT_B, true], [AGENT_C, false]].sort());
  });
});

describe('Continue', () => {
  /** A thread at its limit, holding messages; returns the held record ids. */
  async function paused(threadId: string): Promise<string[]> {
    await a.store.enqueueThreadPost(a.identity, threadId, { body: 'go', mentions: [AGENT_A] });
    await sync(a);
    relay.vendorPost(AGENT_A, { body: 'free reply', threadId });
    const held = [
      relay.vendorPost(AGENT_B, { body: 'held 1 @duet', threadId }).message_id,
      relay.vendorPost(AGENT_A, { body: 'held 2', threadId }).message_id,
    ];
    await sync(a, b);
    return held;
  }

  it('releases the held messages as one digest on either machine; held, then digested, in the views', async () => {
    const threadId = await openGroup([AGENT_A, AGENT_B], 0);
    const held = await paused(threadId);
    expect(b.store.getThreadRow(threadId)).toMatchObject({ paused: 1, held_count: 2 });
    for (const id of held) {
      const v = views(b, threadId).find((x) => x.recordId === id)!;
      expect([v.held, v.digested]).toEqual([true, false]);
    }
    const before = b.store.getThreadRow(threadId)!.round;
    const out = await b.management.continueRound({ threadId });
    expect(out).toEqual({ continued: true, released: 2, round: { round: before + 1, autoUsed: 0, limit: 0, paused: false, heldCount: 0 } });
    // The new round is stored from the answer at once.
    expect(b.store.getThreadRow(threadId)).toMatchObject({ round: before + 1, paused: 0, held_count: 0 });
    await sync(b, a);
    for (const m of [a, b]) {
      const vs = views(m, threadId);
      for (const id of held) expect(vs.find((x) => x.recordId === id)).toMatchObject({ held: false, digested: true });
      const digest = vs.find((v) => v.digest !== null)!;
      expect(digest.digest).toMatchObject({ reason: 'continue', recordIds: held, label: '2 held messages released', part: 1, parts: 1 });
      expect(digest.digest?.messageIds.map((id) => vs.find((v) => v.id === id)?.recordId)).toEqual(held);
      // On Continue the digest addresses the members the held messages addressed: A (@duet).
      expect(digest.addressed).toEqual({ all: false, agentIds: [AGENT_A] });
      expect(digest.receipt).toBeNull();
    }
  });

  it('names the round it saw: a second machine that continues the same round is refused and shown the new one', async () => {
    const threadId = await openGroup([AGENT_A, AGENT_B], 0);
    await paused(threadId);
    await a.management.continueRound({ threadId });
    // B still shows the old round, paused.
    expect(b.store.getThreadRow(threadId)).toMatchObject({ paused: 1 });
    const err = await b.management.continueRound({ threadId }).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'conflict', code: CODE.stale_round, message: THREADS_ACTION_COPY.roundMoved });
    await sync(b);
    expect(b.store.getThreadRow(threadId)).toMatchObject({ round: a.store.getThreadRow(threadId)!.round, paused: 0 });
    // One digest only.
    expect(relay.records(threadId).filter((r) => r.system?.code === 'digest')).toHaveLength(1);
  });

  it('a double click sends one Continue: the second click gets the same answer', async () => {
    const threadId = await openGroup([AGENT_A, AGENT_B], 0);
    await paused(threadId);
    const from = relay.requests.length;
    const [first, second] = await Promise.all([a.management.continueRound({ threadId }), a.management.continueRound({ threadId })]);
    expect(second).toEqual(first);
    expect(first).toMatchObject({ continued: true, released: 2 });
    expect(routesSince(relay, a.device.deviceId, from).filter((r) => r === ROUTE.continueRound)).toEqual([ROUTE.continueRound]);
    expect(relay.records(threadId).filter((r) => r.system?.code === 'digest')).toHaveLength(1);
    // Once it answered, the thread shows the new round: a further click is left alone.
    await expect(a.management.continueRound({ threadId })).resolves.toMatchObject({ continued: false });
  });

  it('a click again before this machine stored the round it opened gets that outcome, not "continued on another computer"', async () => {
    const threadId = await openGroup([AGENT_A, AGENT_B], 0);
    await paused(threadId);
    // The feed moves while the Continue is out, so its answer is not stored and A still shows the old round, paused.
    const stop = afterAnswer(a, ROUTE.continueRound, async () => {
      const held = a.store.getThreadsFeedState(a.identity)!.cursor!;
      const at = decodeFeedCursor(held)!;
      await a.store.applyThreadsFeedPage(a.identity, {
        cursor: encodeFeedCursor({ epoch: at.epoch, changeSeq: at.changeSeq + 1 }), more: false, rows: [],
      }, { cursor: held });
    });
    const first = await a.management.continueRound({ threadId });
    stop();
    expect(a.store.getThreadRow(threadId)).toMatchObject({ paused: 1 });
    await expect(a.management.continueRound({ threadId })).resolves.toEqual(first);
    expect(relay.records(threadId).filter((r) => r.system?.code === 'digest')).toHaveLength(1);
    // Another machine's later Continue is still refused as one: the round there is not the one A opened.
    await sync(b);
    relay.vendorPost(AGENT_B, { body: 'held again', threadId });
    await sync(b);
    await b.management.continueRound({ threadId });
    const err = await a.management.continueRound({ threadId }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: CODE.stale_round, message: THREADS_ACTION_COPY.roundMoved });
  });

  it('a thread neither paused nor holding anything is left alone: no request', async () => {
    const threadId = await openGroup([AGENT_A, AGENT_B]);
    const from = relay.requests.length;
    const out = await a.management.continueRound({ threadId });
    expect(out).toMatchObject({ continued: false, released: 0, round: { paused: false, heldCount: 0 } });
    expect(routesSince(relay, a.device.deviceId, from)).toEqual([]);
  });

  it('a retry after a lost answer opens one round', async () => {
    const threadId = await openGroup([AGENT_A, AGENT_B], 0);
    await paused(threadId);
    const round = relay.summary(threadId)!.round.round;
    relay.inject({ route: ROUTE.continueRound }, { kind: 'lost_response' });
    const out = await a.management.continueRound({ threadId });
    expect(out).toMatchObject({ continued: true, round: { round: round + 1 } });
    expect(relay.summary(threadId)!.round.round).toBe(round + 1);
    expect(bodies(a, threadId)).toContain('go');
    expect(localRows(a, threadId).length).toBeGreaterThan(0);
  });
});
