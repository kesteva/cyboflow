/**
 * ThreadManagement against the in-memory thread store double, two machines on one account: several threads per
 * agent (create with a client-minted id, idempotent), rename, archive, turn limit, "Delete thread everywhere"
 * (seen on the other machine through the feed, a stale post there fails and recreates nothing) and "Clear" for a
 * home thread (cleared, never deleted), each delete recorded in the ledger with its opId and bound and completed
 * from the feed.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeThreadsRelay } from '../../connectors/bridge/__tests__/fakeThreadsRelay';
import { THREADS_ROUTE_NAMES as ROUTE } from '../../threadsContract';
import { ConnectorError } from '../../connectorErrors';
import { InvalidAgentInputError, ThreadNotWritableError } from '../../errors';
import { POST_FAILURE_COPY } from '../postOutbox';
import { createThreadOpId, mintThreadId, threadTitleProblem } from '../threadManagement';
import { isGroupThreadId } from '../../../../../../shared/types/relayProtocol';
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

let relay: FakeThreadsRelay;
let clock: SharedClock;
let a: Machine;
let b: Machine;

beforeEach(async () => {
  relay = new FakeThreadsRelay();
  clock = new SharedClock(relay);
  a = makeMachine(relay, clock, { name: 'a' });
  b = makeMachine(relay, clock, { name: 'b' });
  await registerAgents(relay, a.device, [AGENT_A, AGENT_B]);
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

const ledger = (m: Machine) => m.store.listThreadDeleteLedgerRows(m.identity);

describe('mintThreadId', () => {
  it('mints protocol thread ids', () => {
    for (let i = 0; i < 50; i++) expect(isGroupThreadId(mintThreadId())).toBe(true);
    expect(mintThreadId(Buffer.alloc(16, 0))).toBe(`th_${'a'.repeat(26)}`);
    expect(mintThreadId(Buffer.alloc(16, 0xff))).toBe(`th_${'7'.repeat(25)}4`);
  });
});

describe('several threads per agent', () => {
  it('creates a second thread for an agent: stored at once here, on the other machine through the feed', async () => {
    const { threadId } = await a.management.create({ memberAgentIds: [AGENT_A], title: 'Release notes' });
    expect(isGroupThreadId(threadId)).toBe(true);
    expect(a.store.getThreadRow(threadId)).toMatchObject({ title: 'Release notes', is_home: 0, account_id: relay.accountId });
    expect(relay.summary(threadId)?.members.map((m) => m.agentId)).toEqual([AGENT_A]);
    await b.feed.runNow();
    expect(b.store.getThreadRow(threadId)).toMatchObject({ title: 'Release notes', deleted_at: null });
    // The agent's threads on B: its home thread and the new one.
    expect(b.store.listThreadRows(b.identity).map((t) => t.id).sort()).toEqual([AGENT_A, AGENT_B, threadId].sort());
  });

  it('a thread of several agents is refused without a request unless the membership disclosure was acknowledged', async () => {
    const from = relay.requests.length;
    await expect(a.management.create({ memberAgentIds: [AGENT_A, AGENT_B], title: 'Group' })).rejects.toBeInstanceOf(InvalidAgentInputError);
    expect(routesSince(relay, a.device.deviceId, from)).toEqual([]);
  });

  it('a title with a control character or over the limit is refused here with a plain message, without a request', async () => {
    const { threadId } = await a.management.create({ memberAgentIds: [AGENT_A], title: 'Fine' });
    const from = relay.requests.length;
    for (const title of ['Line\nbreak', 'Tab\there', 'Nul\u0000', 'Del\u007f']) {
      await expect(a.management.create({ memberAgentIds: [AGENT_A], title })).rejects.toThrow(
        new InvalidAgentInputError(threadTitleProblem(title) ?? ''),
      );
      await expect(a.management.update({ threadId, title })).rejects.toBeInstanceOf(InvalidAgentInputError);
    }
    expect(threadTitleProblem('Line\nbreak')).toBe('A title cannot contain line breaks, tabs or other control characters.');
    expect(threadTitleProblem('x'.repeat(201))).toBe('A title has at most 200 characters.');
    expect(threadTitleProblem('Plan \u00e9t\u00e9 \u2014 v2')).toBeNull();
    await expect(a.management.update({ threadId, title: 'x'.repeat(201) })).rejects.toBeInstanceOf(InvalidAgentInputError);
    expect(routesSince(relay, a.device.deviceId, from)).toEqual([]);
  });

  it('a create whose answer is lost is sent again with the same id and creates one thread', async () => {
    relay.inject({ route: ROUTE.createThread }, { kind: 'lost_response' });
    const threadId = mintThreadId();
    await a.management.create({ memberAgentIds: [AGENT_A], title: 'Once', threadId });
    // A caller repeating the same create (same id) gets the same thread.
    await a.management.create({ memberAgentIds: [AGENT_A], title: 'Once', threadId });
    expect(relay.requests.filter((r) => r.route === ROUTE.createThread).map((r) => r.outcome)).toEqual(['lost_response', 'ok', 'ok']);
    expect(relay.summary(threadId)).not.toBeNull();
    expect(createThreadOpId(threadId)).toBe(`ct:${threadId}`);
  });

  it('rename, archive and turn limit: applied here at once and on the other machine through the feed', async () => {
    const { threadId } = await a.management.create({ memberAgentIds: [AGENT_A], title: 'Draft' });
    await b.feed.runNow();
    await a.management.update({ threadId, title: 'Final', turnLimit: 0 });
    expect(a.store.getThreadRow(threadId)).toMatchObject({ title: 'Final', turn_limit: 0, archived: 0 });
    await a.management.update({ threadId, archived: true });
    expect(a.store.getThreadRow(threadId)?.archived).toBe(1);
    await b.feed.runNow();
    expect(b.store.getThreadRow(threadId)).toMatchObject({ title: 'Final', turn_limit: 0, archived: 1 });
    // An archived thread takes no post here; restoring it does.
    await expect(b.store.enqueueThreadPost(b.identity, threadId, { body: 'x' })).rejects.toBeInstanceOf(ThreadNotWritableError);
    await b.management.update({ threadId, archived: false });
    await a.feed.runNow();
    expect(a.store.getThreadRow(threadId)?.archived).toBe(0);
    // A home thread takes archived and a turn limit, never a title.
    await a.management.update({ threadId: AGENT_A, turnLimit: 3 });
    expect(relay.summary(AGENT_A)?.round.limit).toBe(3);
    await expect(a.management.update({ threadId: AGENT_A, title: 'x' })).rejects.toBeInstanceOf(InvalidAgentInputError);
    await expect(a.management.update({ threadId, turnLimit: 21 })).rejects.toBeInstanceOf(InvalidAgentInputError);
    await expect(a.management.update({ threadId })).rejects.toBeInstanceOf(InvalidAgentInputError);
  });

  it("a change's answer that lands after the feed applied another machine's newer change is not written over it", async () => {
    const { threadId } = await a.management.create({ memberAgentIds: [AGENT_A], title: 'Draft' });
    await b.feed.runNow();
    // A renames; before A's answer arrives, B renames and archives, and A's feed applies B's change.
    const restore = afterAnswer(a, ROUTE.patchThread, async () => {
      await b.management.update({ threadId, title: 'Newer', archived: true });
      await a.feed.runNow();
    });
    await a.management.update({ threadId, title: 'Older' });
    restore();
    expect(relay.summary(threadId)).toMatchObject({ title: 'Newer', archived: true });
    expect(a.store.getThreadRow(threadId)).toMatchObject({ title: 'Newer', archived: 1 });
  });

  it('a write named with an old history generation is refreshed and sent once more', async () => {
    const { threadId } = await a.management.create({ memberAgentIds: [AGENT_A], title: 'T' });
    await b.device.deleteHistory({ opId: 'hist-b' });
    await a.management.update({ threadId, title: 'After the history delete' });
    expect(relay.summary(threadId)?.title).toBe('After the history delete');
    expect(relay.requests.filter((r) => r.route === ROUTE.patchThread).map((r) => r.outcome)).toEqual(['stale_generation', 'ok']);
  });
});

describe('Delete thread everywhere', () => {
  it('recorded in the ledger with its opId and bound, completed from the feed; the other machine drops the thread', async () => {
    const { threadId } = await a.management.create({ memberAgentIds: [AGENT_A], title: 'Doomed' });
    await b.feed.runNow();
    await b.feed.noteThreadOpen(threadId);
    // B writes a post the relay will never take (it does not know about the delete yet).
    const stale = await b.store.enqueueThreadPost(b.identity, threadId, { body: 'too late' });

    const out = await a.management.remove({ threadId });
    expect(out).toMatchObject({ kind: 'delete_thread', state: 'pending' });
    // The bound is the head: the create's join record for its one member (seq 1).
    expect(ledger(a)).toEqual([expect.objectContaining({ op_id: out.opId, kind: 'delete_thread', thread_id: threadId, through_epoch: 1, through_seq: 1 })]);
    // Posts are refused here while it is being deleted.
    expect(a.store.getThreadRow(threadId)?.deleting).toBe(1);
    await expect(a.store.enqueueThreadPost(a.identity, threadId, { body: 'x' })).rejects.toBeInstanceOf(ThreadNotWritableError);

    relay.completeOperations();
    await a.feed.runNow();
    expect(a.store.getThreadRow(threadId)?.deleted_at).not.toBeNull();
    expect(ledger(a)[0].state).toBe('done');

    // B's stale post fails, recreates nothing, and keeps its text; B drops the thread through the feed.
    await b.outbox.runNow();
    expect(localRows(b, threadId).find((r) => r.id === stale.messageId)).toMatchObject({
      post_state: 'failed', last_error: POST_FAILURE_COPY.deleted, body: 'too late',
    });
    expect(relay.summary(threadId)).toBeNull();
    await b.feed.runNow();
    expect(b.store.getThreadRow(threadId)?.deleted_at).not.toBeNull();
    // B still lists it, read-only, for the unsent post it holds, until the user dismisses it.
    expect(b.store.listVisibleThreadRows().map((t) => t.id)).toContain(threadId);
    expect(await b.store.dismissDeletedThread(threadId)).toBe(true);
    expect(b.store.listVisibleThreadRows().map((t) => t.id)).not.toContain(threadId);
  });

  it('a home thread is cleared, never deleted: what was written before goes everywhere, what comes after stays', async () => {
    relay.vendorPost(AGENT_A, { body: 'old 1' });
    relay.vendorPost(AGENT_A, { body: 'old 2' });
    for (const m of [a, b]) {
      await m.feed.noteThreadOpen(AGENT_A);
      await m.feed.runNow();
      expect(bodies(m, AGENT_A)).toEqual(['old 1', 'old 2']);
    }
    const out = await a.management.remove({ threadId: AGENT_A });
    expect(out).toMatchObject({ kind: 'clear_thread', state: 'pending' });
    expect(ledger(a)[0]).toMatchObject({ kind: 'clear_thread', through_epoch: 1, through_seq: 3 });
    // Cleared here at once; the thread stays.
    expect(bodies(a, AGENT_A)).toEqual([]);
    expect(a.store.getThreadRow(AGENT_A)).toMatchObject({ deleted_at: null, cleared_through_seq: 3 });
    relay.vendorPost(AGENT_A, { body: 'new' });
    relay.completeOperations();
    for (const m of [a, b]) await m.feed.runNow();
    expect(bodies(b, AGENT_A)).toEqual(['new']);
    expect(bodies(a, AGENT_A)).toEqual(['new']);
    expect(ledger(a)[0].state).toBe('done');
    expect(relay.summary(AGENT_A)).not.toBeNull();
  });

  it('a delete goes out while the entitlement gate is closed; creating a thread does not', async () => {
    const { threadId } = await a.management.create({ memberAgentIds: [AGENT_A], title: 'T' });
    a.device.availabilityOverride = { state: 'not_entitled', message: null, retryAt: null };
    relay.entitled = false;
    await expect(a.management.create({ memberAgentIds: [AGENT_A], title: 'U' })).rejects.toBeInstanceOf(ConnectorError);
    const from = relay.requests.length;
    expect(await a.management.remove({ threadId })).toMatchObject({ state: 'pending' });
    expect(routesSince(relay, a.device.deviceId, from)).toEqual([ROUTE.deleteThread]);
  });

  it('refused without a request when signed out, and for a thread of another account', async () => {
    const { threadId } = await a.management.create({ memberAgentIds: [AGENT_A], title: 'T' });
    a.device.signedIn = false;
    await expect(a.management.remove({ threadId })).rejects.toBeInstanceOf(ConnectorError);
    a.device.signedIn = true;
    a.raw.prepare("UPDATE persistent_agent_threads SET account_id = 'acct_other' WHERE id = ?").run(threadId);
    await expect(a.management.remove({ threadId })).rejects.toMatchObject({ reason: 'other_account' });
    expect(ledger(a)).toEqual([]);
  });
});
