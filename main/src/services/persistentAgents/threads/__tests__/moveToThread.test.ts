/**
 * "Move to thread…" (design 6.2) against the in-memory thread store double, two machines of one account: a vendor
 * reply that names no thread lands in the agent's private home thread (the tool result says so); the view offers the
 * group threads the agent is in; a move from either machine appends one record in the group, sent by the agent,
 * marked moved by the user, addressing only the members named, and opens a round; the message stays in the home
 * thread. What cannot be moved is refused here without a request, and what cyboflow cloud refuses maps to fixed copy.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeThreadsRelay } from '../../connectors/bridge/__tests__/fakeThreadsRelay';
import { THREADS_ERROR_CODES as CODE, THREADS_ROUTE_NAMES as ROUTE } from '../../threadsContract';
import { InvalidAgentInputError } from '../../errors';
import { GROUP_THREAD_DISCLOSURE_VERSION, type ThreadMessageView } from '../../../../../../shared/types/persistentAgents';
import { THREAD_RECORD_TTL_MS, isClientOpId } from '../../../../../../shared/types/relayProtocol';
import { buildThreadMessageViewFromRecord } from '../../../../orchestrator/persistentAgents/views';
import { THREADS_ACTION_COPY } from '../threadsErrors';
import { moveRecordOpId } from '../threadManagement';
import {
  AGENT_A,
  AGENT_B,
  SharedClock,
  localRows,
  makeMachine,
  registerAgents,
  routesSince,
  type Machine,
} from './threadsHarness';

const AGENT_C = '99999999-8888-4777-8666-555555555555';

let relay: FakeThreadsRelay;
let clock: SharedClock;
let a: Machine;
let b: Machine;
let group: string;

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
  ({ threadId: group } = await a.management.create({
    memberAgentIds: [AGENT_A, AGENT_B], title: 'Launch plan', acknowledgedGroupDisclosureVersion: GROUP_THREAD_DISCLOSURE_VERSION,
  }));
  for (const m of [a, b]) {
    await m.feed.runNow();
    await m.feed.noteThreadOpen(AGENT_A);
    await m.feed.noteThreadOpen(group);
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

/** A home thread's messages as the service builds them (move targets from the store, judged at the shared clock). */
function homeViews(m: Machine, agentId: string): ThreadMessageView[] {
  const rows = m.store.getThreadMessagePage(agentId, null, 1000).rows;
  const deliveries = m.store.listThreadDeliveryRows(rows.map((r) => r.row.record_id).filter((id): id is string => id !== null));
  const move = { targetThreadIds: m.store.listMoveTargetThreadIds(m.identity, agentId), now: clock.now().toISOString() };
  return rows.map((o) => buildThreadMessageViewFromRecord(o.row, { deliveries, agents: new Map(), orderKey: o.orderKey, move }));
}

describe('Move to thread', () => {
  it('a reply that named no thread is offered for the groups its agent is in, and moved from the other machine', async () => {
    const reply = relay.vendorPost(AGENT_A, { body: 'I think the migration should go first.' });
    // The relay never infers a group: the reply is stored privately and the tool result says so.
    expect([reply.thread_id, reply.stored_in_home_thread]).toEqual([AGENT_A, true]);
    await sync(a, b);
    const offered = homeViews(b, AGENT_A).find((v) => v.recordId === reply.message_id)!;
    expect(offered.moveTargetThreadIds).toEqual([group]);

    const moved = await b.management.moveToThread({ messageId: offered.id, threadId: group, mentions: [AGENT_B] });
    expect(moved.threadId).toBe(group);
    await sync(b, a);
    for (const m of [a, b]) {
      const row = localRows(m, group).find((r) => r.record_id === moved.recordId)!;
      expect(row).toMatchObject({ sender_kind: 'agent', sender_agent_id: AGENT_A, body: 'I think the migration should go first.' });
      expect(JSON.parse(row.moved_json ?? 'null')).toEqual({ by: 'user', sourceRecordId: reply.message_id, sourceThreadId: AGENT_A });
      expect(JSON.parse(row.addressed_json ?? 'null')).toEqual([AGENT_B]);
      // The message stays where it was.
      expect(localRows(m, AGENT_A).map((r) => r.record_id)).toEqual([reply.message_id]);
    }
    // Only B is addressed (woken); the author gets no copy of its own message.
    expect(relay.deliveries(moved.recordId ?? '').map((d) => [d.agentId, d.addressed])).toEqual([[AGENT_B, true]]);
    // Moving opened a round whose opener addressed B: B's reply is free, A's costs one.
    relay.vendorPost(AGENT_B, { body: 'agreed', threadId: group });
    relay.vendorPost(AGENT_A, { body: 'then let us go', threadId: group });
    expect(relay.summary(group)?.round.autoUsed).toBe(1);
  });

  it('nothing to offer for an agent in no group, a user message, an expired message or one a restore left behind', async () => {
    const solo = relay.vendorPost(AGENT_C, { body: 'C is in no group' });
    await a.store.enqueueThreadPost(a.identity, AGENT_A, { body: 'from the user' });
    const old = relay.vendorPost(AGENT_A, { body: 'about to expire' });
    await sync(a);
    await a.feed.noteThreadOpen(AGENT_C);
    await sync(a);
    expect(homeViews(a, AGENT_C).find((v) => v.recordId === solo.message_id)?.moveTargetThreadIds).toEqual([]);
    expect(homeViews(a, AGENT_A).find((v) => v.body === 'from the user')?.moveTargetThreadIds).toEqual([]);
    expect(homeViews(a, AGENT_A).find((v) => v.recordId === old.message_id)?.moveTargetThreadIds).toEqual([group]);
    clock.advance(THREAD_RECORD_TTL_MS + 1);
    expect(homeViews(a, AGENT_A).find((v) => v.recordId === old.message_id)?.moveTargetThreadIds).toEqual([]);
    // An archived group is no target either.
    await a.management.update({ threadId: group, archived: true });
    expect(a.store.listMoveTargetThreadIds(a.identity, AGENT_A)).toEqual([]);
  });

  it('refused without a request: a user message, an agent not in the target, a mention of a non-member, a home thread as target', async () => {
    const reply = relay.vendorPost(AGENT_C, { body: 'from C' });
    await a.store.enqueueThreadPost(a.identity, AGENT_A, { body: 'from the user' });
    await sync(a);
    await a.feed.noteThreadOpen(AGENT_C);
    await sync(a);
    const userMsg = localRows(a, AGENT_A).find((r) => r.body === 'from the user')!;
    const cMsg = localRows(a, AGENT_C).find((r) => r.record_id === reply.message_id)!;
    const from = relay.requests.length;
    await expect(a.management.moveToThread({ messageId: userMsg.id, threadId: group, mentions: [] })).rejects.toBeInstanceOf(InvalidAgentInputError);
    await expect(a.management.moveToThread({ messageId: cMsg.id, threadId: group, mentions: [] }))
      .rejects.toMatchObject({ code: CODE.not_member, message: THREADS_ACTION_COPY.moveNotMember });
    const aReply = relay.vendorPost(AGENT_A, { body: 'from A' });
    await sync(a);
    const aMsg = localRows(a, AGENT_A).find((r) => r.record_id === aReply.message_id)!;
    const fromAfter = relay.requests.length;
    await expect(a.management.moveToThread({ messageId: aMsg.id, threadId: group, mentions: [AGENT_C] })).rejects.toBeInstanceOf(InvalidAgentInputError);
    await expect(a.management.moveToThread({ messageId: aMsg.id, threadId: AGENT_B, mentions: [] })).rejects.toBeInstanceOf(InvalidAgentInputError);
    expect(routesSince(relay, a.device.deviceId, from).filter((r) => r === ROUTE.moveRecord)).toEqual([]);
    expect(routesSince(relay, a.device.deviceId, fromAfter).filter((r) => r === ROUTE.moveRecord)).toEqual([]);
  });

  it('what cyboflow cloud refuses maps to fixed copy: the agent removed meanwhile, the source expired there', async () => {
    const reply = relay.vendorPost(AGENT_A, { body: 'for the group' });
    await sync(a, b);
    const msg = localRows(a, AGENT_A).find((r) => r.record_id === reply.message_id)!;
    // B removes A from the group; A has not seen it yet.
    await b.management.removeMember({ threadId: group, agentId: AGENT_A });
    await expect(a.management.moveToThread({ messageId: msg.id, threadId: group, mentions: [] }))
      .rejects.toMatchObject({ kind: 'conflict', code: CODE.not_member, message: THREADS_ACTION_COPY.moveNotMember });
    await b.management.addMember({ threadId: group, agentId: AGENT_A, share: 'none', acknowledgedGroupDisclosureVersion: GROUP_THREAD_DISCLOSURE_VERSION });
    await sync(a);
    relay.inject({ route: ROUTE.moveRecord }, { kind: 'error', code: CODE.move_source_invalid, details: { recordId: reply.message_id } });
    await expect(a.management.moveToThread({ messageId: msg.id, threadId: group, mentions: [] }))
      .rejects.toMatchObject({ kind: 'conflict', code: CODE.move_source_invalid, message: THREADS_ACTION_COPY.moveSourceInvalid });
  });

  it('a retry after a lost answer appends one record', async () => {
    const reply = relay.vendorPost(AGENT_A, { body: 'once' });
    await sync(a);
    const msg = localRows(a, AGENT_A).find((r) => r.record_id === reply.message_id)!;
    relay.inject({ route: ROUTE.moveRecord }, { kind: 'lost_response' });
    const moved = await a.management.moveToThread({ messageId: msg.id, threadId: group, mentions: [] });
    expect(relay.records(group).filter((r) => r.moved !== null).map((r) => r.recordId)).toEqual([moved.recordId]);
  });

  it('a retry after a lost answer whose record is no longer held is the move already done (no record id), not an error', async () => {
    const reply = relay.vendorPost(AGENT_A, { body: 'moved once' });
    await sync(a);
    const msg = localRows(a, AGENT_A).find((r) => r.record_id === reply.message_id)!;
    relay.inject({ route: ROUTE.moveRecord }, { kind: 'lost_response' });
    relay.inject({ route: ROUTE.moveRecord }, { kind: 'error', code: CODE.invalid_request, details: { field: 'clientOpId' } });
    expect(await a.management.moveToThread({ messageId: msg.id, threadId: group, mentions: [] })).toEqual({ threadId: group, recordId: null });
    expect(relay.records(group).filter((r) => r.moved !== null)).toHaveLength(1);
  });

  it('moving again once the first move\'s record expired says it was already moved there', async () => {
    const reply = relay.vendorPost(AGENT_A, { body: 'moved long ago' });
    await sync(a);
    const msg = localRows(a, AGENT_A).find((r) => r.record_id === reply.message_id)!;
    await a.management.moveToThread({ messageId: msg.id, threadId: group, mentions: [] });
    clock.advance(8 * 24 * 60 * 60_000);
    await expect(a.management.moveToThread({ messageId: msg.id, threadId: group, mentions: [] }))
      .rejects.toMatchObject({ kind: 'conflict', message: THREADS_ACTION_COPY.moveAlreadyDone });
    expect(relay.records(group).filter((r) => r.moved !== null)).toHaveLength(1);
  });

  it('the same move again (a double click, a click after a lost answer) appends one record and wakes each member once', async () => {
    const reply = relay.vendorPost(AGENT_A, { body: 'once only' });
    await sync(a);
    const msg = localRows(a, AGENT_A).find((r) => r.record_id === reply.message_id)!;
    const move = { messageId: msg.id, threadId: group, mentions: [AGENT_B] };
    // Two clicks while the first is out, then a third after it answered: every one names the same write.
    const [first, second] = await Promise.all([a.management.moveToThread(move), a.management.moveToThread(move)]);
    const third = await a.management.moveToThread(move);
    expect([second.recordId, third.recordId]).toEqual([first.recordId, first.recordId]);
    expect(relay.records(group).filter((r) => r.moved !== null).map((r) => r.recordId)).toEqual([first.recordId]);
    expect(relay.deliveries(first.recordId ?? '').map((d) => d.agentId)).toEqual([AGENT_B]);
    expect(relay.requests.filter((r) => r.route === ROUTE.moveRecord).map((r) => r.outcome)).toEqual(['ok', 'ok', 'ok']);
    expect(relay.records(group).find((r) => r.recordId === first.recordId)?.clientOpId).toBe(moveRecordOpId(reply.message_id, group, [AGENT_B]));
    // The other machine moving the same message to the same members is the same write too.
    await sync(b);
    const onB = localRows(b, AGENT_A).find((r) => r.record_id === reply.message_id)!;
    expect((await b.management.moveToThread({ ...move, messageId: onB.id })).recordId).toBe(first.recordId);
    // Addressing other members is another act: a second record.
    const other = await a.management.moveToThread({ ...move, mentions: [] });
    expect(other.recordId).not.toBe(first.recordId);
    expect(relay.records(group).filter((r) => r.moved !== null)).toHaveLength(2);
  });

  it('the move id fits the clientOpId pattern and ignores the order the members were named in', () => {
    const id = moveRecordOpId(`rec_${'a'.repeat(26)}`, group, [AGENT_B, AGENT_A]);
    expect(isClientOpId(id)).toBe(true);
    expect(id).toBe(moveRecordOpId(`rec_${'a'.repeat(26)}`, group, [AGENT_A, AGENT_B]));
    expect(id).not.toBe(moveRecordOpId(`rec_${'a'.repeat(26)}`, group, [AGENT_A]));
  });
});
