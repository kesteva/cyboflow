/**
 * Self-tests of the in-memory thread store double: it answers in the shapes the real thread API client accepts,
 * and it follows the service rules the thread services will be tested against.
 */
import { describe, expect, it } from 'vitest';
import {
  THREAD_RECORD_TTL_MS,
  TURN_LIMIT_DEFAULT,
  decodeFeedCursor,
  encodeFeedCursor,
  heldCap,
  isLeftBehindByRestore,
  type ThreadRecordView,
  type ThreadsFeedPage,
  type ThreadsFeedRow,
  type ThreadsWriteExpectation,
} from '../../../../../../../shared/types/relayProtocol';
import {
  THREADS_ERROR_CODES as CODE,
  THREADS_HTTP_ROUTE_NAMES,
  THREADS_IDENTITY_CHANGED_CODE,
  THREADS_ROUTE_NAMES as ROUTE,
  ThreadsTransportError,
  type ThreadsHttpRouteName,
  type ThreadsTransport,
} from '../../../threadsContract';
import { THREADS_RESPONSE_GUARDS } from '../threadsGuards';
import { FakeThreadsRelay, type FakeThreadsDoorbellFrame } from './fakeThreadsRelay';

const A = '11111111-2222-4333-8444-555555555555';
const B = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const C = '99999999-8888-4777-8666-555555555555';
const G = `th_${'a'.repeat(25)}b`;
const G2 = `th_${'a'.repeat(25)}c`;

/** Every answer must pass the thread client's own response guard for that route. */
function checked(t: ThreadsTransport): ThreadsTransport {
  const routes = new Set<string>(THREADS_HTTP_ROUTE_NAMES);
  return new Proxy(t, {
    get(target, prop, receiver) {
      const v: unknown = Reflect.get(target, prop, receiver);
      if (typeof prop !== 'string' || !routes.has(prop) || typeof v !== 'function') return v;
      const fn = v as (...args: unknown[]) => Promise<unknown>;
      return async (...args: unknown[]) => {
        const out = await fn.apply(target, args);
        if (!THREADS_RESPONSE_GUARDS[prop as ThreadsHttpRouteName](out)) {
          throw new Error(`the fake answered ${prop} with a shape the thread client rejects: ${JSON.stringify(out)}`);
        }
        return out;
      };
    },
  });
}

/** A home thread's records after its agent's join record (every home thread starts with it, at seq 1). */
function homeRecords(relay: FakeThreadsRelay, agentId: string): ThreadRecordView[] {
  return relay.records(agentId).filter((r) => !(r.system?.code === 'member_joined' && r.system.agentId === agentId));
}

async function failure(p: Promise<unknown>): Promise<ThreadsTransportError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ThreadsTransportError) return e;
    throw e;
  }
  throw new Error('expected a ThreadsTransportError');
}

function vendorFailure(fn: () => unknown): ThreadsTransportError {
  try {
    fn();
  } catch (e) {
    if (e instanceof ThreadsTransportError) return e;
    throw e;
  }
  throw new Error('expected a ThreadsTransportError');
}

interface Account {
  relay: FakeThreadsRelay;
  d1: ThreadsTransport;
  d2: ThreadsTransport;
  conns: Record<string, string>;
  w(): ThreadsWriteExpectation;
}

let ops = 0;
const op = (p: string): string => `${p}-${++ops}`;

/** One account, two devices, agents registered and bound. */
async function account(agents: string[] = [A], opts: { completeOperationsImmediately?: boolean } = {}): Promise<Account> {
  const relay = new FakeThreadsRelay(opts);
  const d1 = checked(relay.device());
  const d2 = checked(relay.device());
  const conns: Record<string, string> = {};
  const handles = ['duet', 'muse', 'scout'];
  for (const [i, id] of agents.entries()) {
    conns[id] = relay.createConnection();
    await d1.registerAgent({ agentId: id, clientOpId: op('reg'), handle: handles[i], name: handles[i], vendor: 'v', connectionId: conns[id] });
    await d1.bindAgent(id, { clientOpId: op('bind'), expectGeneration: 1 });
  }
  return {
    relay, d1, d2, conns,
    w: () => ({ expectHistoryGeneration: relay.accountState().historyGeneration, expectEpoch: relay.epoch }),
  };
}

async function post(acc: Account, threadId: string, body: string, opts: { clientOpId?: string; mentions?: string[]; device?: ThreadsTransport } = {}): Promise<ThreadRecordView> {
  const r = await (opts.device ?? acc.d1).postMessage(threadId, {
    clientOpId: opts.clientOpId ?? op('post'), body, mentions: opts.mentions ?? [], ...acc.w(),
  });
  return r.record;
}

async function readFeed(t: ThreadsTransport, cursor: string, limit?: number): Promise<{ rows: ThreadsFeedRow[]; cursor: string; pages: number }> {
  const rows: ThreadsFeedRow[] = [];
  let c = cursor;
  let pages = 0;
  for (;;) {
    const page = await t.getEvents({ cursor: c, limit });
    if (!('rows' in page)) throw new Error(`unexpected feed answer ${JSON.stringify(page)}`);
    rows.push(...page.rows);
    c = page.cursor;
    pages += 1;
    if (!page.more) return { rows, cursor: c, pages };
  }
}

describe('fake thread store: shapes', () => {
  it('answers every HTTP route with a shape the thread client accepts', async () => {
    const acc = await account([A, B]);
    const { d1, relay } = acc;
    await d1.getState();
    await d1.putSettings({ clientOpId: op('set'), history: 'on' });
    const snap = await d1.getSnapshot();
    await d1.getEvents({ cursor: snap.cursor });
    await d1.createThread({ threadId: G, clientOpId: op('ct'), title: 'Plan', memberAgentIds: [A], ...acc.w() });
    await d1.patchThread(G, { clientOpId: op('pt'), title: 'Plan 2', turnLimit: 3, ...acc.w() });
    await d1.addMember(G, { clientOpId: op('am'), agentId: B, shareLast: 20, ...acc.w() });
    const rec = await post(acc, G, 'hello @muse', { mentions: [B] });
    relay.vendorPost(A, { body: 'from duet, in private' });
    const homeRec = relay.records(A).find((r) => r.sender.kind === 'agent')!;
    await d1.moveRecord(G, { clientOpId: op('mv'), sourceRecordId: homeRec.recordId, mentions: [], ...acc.w() });
    await d1.getMessages(G, {});
    await d1.syncThread(G, { afterSeq: 0, deliveriesSince: 0 });
    await d1.markRead(G, { epoch: rec.epoch, seq: rec.seq });
    await d1.continueRound(G, { clientOpId: op('cr'), expectRound: relay.summary(G)!.round.round, ...acc.w() });
    await d1.removeMember(G, { agentId: B, clientOpId: op('rm'), ...acc.w() });
    await d1.patchAgent(A, { clientOpId: op('pa'), name: 'Duet 2' });
    await d1.probeAgent(A, { clientOpId: op('pr') });
    await d1.repairAgent(A, { clientOpId: op('rp'), expectGeneration: 1 });
    await d1.replaceAgent(A, { clientOpId: op('re'), expectGeneration: 2, newConnectionId: relay.createConnection() });
    await d1.disconnectAgent(B, { clientOpId: op('dc'), expectGeneration: 1 });
    await d1.deleteThread(G, { opId: op('del') });
    await d1.deleteThread(A, { opId: op('clr') });
    // A history delete waits for every running delete (operation arbitration).
    relay.completeOperations();
    await d1.deleteHistory({ opId: op('hist') });
    relay.completeOperations();
    await d1.getEvents({ cursor: snap.cursor });
    const ok = new Set(relay.requests.filter((r) => r.outcome === 'ok').map((r) => r.route));
    expect([...THREADS_HTTP_ROUTE_NAMES].filter((n) => !ok.has(n))).toEqual([]);
  });

  it('returns copies: mutating an answer changes nothing on the server', async () => {
    const acc = await account();
    const rec = await post(acc, A, 'original');
    rec.body = 'tampered';
    expect(homeRecords(acc.relay, A)[0].body).toBe('original');
  });
});

describe('fake thread store: posts and devices', () => {
  it("registering an agent writes its member_joined record first in its home thread, carrying the registration's clientOpId", async () => {
    const relay = new FakeThreadsRelay();
    const d = checked(relay.device());
    const conn = relay.createConnection();
    const reg = await d.registerAgent({ agentId: A, clientOpId: 'reg-home', handle: 'duet', name: 'Duet', vendor: 'v', connectionId: conn });
    expect(reg.homeThread.head).toEqual({ epoch: 1, seq: 1 });
    expect(reg.homeThread.members).toEqual([{ agentId: A, joinedSeq: 1 }]);
    expect(relay.records(A).map((r) => [r.seq, r.kind, r.clientOpId, r.system])).toEqual([
      [1, 'system', 'reg-home', { code: 'member_joined', agentId: A, shareLast: 0 }],
    ]);
    expect(relay.deliveries(relay.records(A)[0].recordId)).toEqual([]);
    // A repeat writes nothing more.
    await d.registerAgent({ agentId: A, clientOpId: 'reg-home', handle: 'duet', name: 'Duet', vendor: 'v', connectionId: conn });
    expect(relay.records(A)).toHaveLength(1);
  });

  it('a post repeated with the same clientOpId returns the same record and seq', async () => {
    const acc = await account();
    const first = await acc.d1.postMessage(A, { clientOpId: 'same-op', body: 'hi', mentions: [], ...acc.w() });
    const again = await acc.d2.postMessage(A, { clientOpId: 'same-op', body: 'hi', mentions: [], ...acc.w() });
    expect(first.duplicate).toBe(false);
    expect(again.duplicate).toBe(true);
    expect(again.record.recordId).toBe(first.record.recordId);
    expect(again.record.seq).toBe(first.record.seq);
    expect(homeRecords(acc.relay, A)).toHaveLength(1);
    const next = await post(acc, A, 'two');
    expect(next.seq).toBe(first.record.seq + 1);
    expect(next.epoch).toBe(1);
    // a home-thread user post's one delivery uses the clientOpId as its envelope id
    expect(acc.relay.vendorRead(A).map((i) => i.envelopeId)).toEqual(['same-op', next.clientOpId]);
  });

  it('two devices on one account: the second sees the first one\'s post through the feed and thread sync', async () => {
    const acc = await account();
    const snap = await acc.d2.getSnapshot();
    const rec = await post(acc, A, 'from device one', { clientOpId: 'op-one' });
    const feed = await readFeed(acc.d2, snap.cursor);
    const row = feed.rows.find((r): r is Extract<ThreadsFeedRow, { type: 'thread' }> => r.type === 'thread' && r.thread.threadId === A);
    expect(row?.thread.head).toEqual({ epoch: 1, seq: rec.seq });
    expect(JSON.stringify(feed.rows)).not.toContain('from device one');
    // After the agent's join record (seq 1).
    const sync = await acc.d2.syncThread(A, { afterSeq: 1, deliveriesSince: 0 });
    expect(sync.records.map((r) => [r.clientOpId, r.body])).toEqual([['op-one', 'from device one']]);
    expect(sync.deliveries.map((d) => d.state)).toEqual(['queued']);
    expect(sync.more).toBe(false);
    acc.relay.vendorRead(A);
    const later = await acc.d2.syncThread(A, { afterSeq: sync.recordsThroughSeq, deliveriesSince: sync.deliveriesThrough });
    expect(later.records).toEqual([]);
    expect(later.deliveries.map((d) => [d.agentId, d.state])).toEqual([[A, 'picked_up']]);
    expect(later.deliveriesThrough).toBe(later.deliveriesHead);
  });

  it('refuses a write that names a stale history generation or epoch, and an unknown mention', async () => {
    const acc = await account();
    const e = await failure(acc.d1.postMessage(A, { clientOpId: op('p'), body: 'x', mentions: [], expectHistoryGeneration: 9, expectEpoch: 1 }));
    expect(e.detailsOf(CODE.stale_generation)).toEqual({ historyGeneration: 1 });
    const e2 = await failure(acc.d1.postMessage(A, { clientOpId: op('p'), body: 'x', mentions: [], expectHistoryGeneration: 1, expectEpoch: 4 }));
    expect(e2.detailsOf(CODE.stale_epoch)).toEqual({ epoch: 1 });
    const e3 = await failure(acc.d1.postMessage(A, { clientOpId: op('p'), body: 'x', mentions: [B], ...acc.w() }));
    expect(e3.detailsOf(CODE.invalid_mention)).toEqual({ agentIds: [B] });
    const e4 = await failure(acc.d1.postMessage(A, { clientOpId: op('p'), body: 'x'.repeat(70_000), mentions: [], ...acc.w() }));
    expect(e4.hasCode(CODE.message_too_large)).toBe(true);
    expect(homeRecords(acc.relay, A)).toHaveLength(0);
  });

  it('a lost response after commit: the retry with the same clientOpId gets the original record', async () => {
    const acc = await account();
    acc.relay.inject({ route: ROUTE.postMessage }, { kind: 'lost_response' });
    const lost = await failure(acc.d1.postMessage(A, { clientOpId: 'op-lost', body: 'x', mentions: [], ...acc.w() }));
    expect(lost.kind).toBe('network');
    expect(lost.maybeReachedServer).toBe(true);
    const retry = await acc.d1.postMessage(A, { clientOpId: 'op-lost', body: 'x', mentions: [], ...acc.w() });
    expect(retry.duplicate).toBe(true);
    expect(homeRecords(acc.relay, A)).toHaveLength(1);
    expect(acc.relay.requests.slice(-2).map((r) => r.outcome)).toEqual(['lost_response', 'ok']);
  });

  it('a retry after a lost response is answered from the dedupe even after the thread was archived', async () => {
    const acc = await account();
    acc.relay.inject({ route: ROUTE.postMessage }, { kind: 'lost_response' });
    await failure(acc.d1.postMessage(A, { clientOpId: 'op-arch', body: 'x', mentions: [], ...acc.w() }));
    const committed = homeRecords(acc.relay, A)[0];
    await acc.d2.patchThread(A, { clientOpId: op('pt'), archived: true, ...acc.w() });
    const retry = await acc.d1.postMessage(A, { clientOpId: 'op-arch', body: 'x', mentions: [], ...acc.w() });
    expect([retry.duplicate, retry.record.recordId, retry.record.seq]).toEqual([true, committed.recordId, committed.seq]);
    // a new post is still refused
    expect((await failure(post(acc, A, 'new'))).hasCode(CODE.thread_archived)).toBe(true);
  });

  it('a post retry after a lost response is answered from the dedupe while the thread is being deleted; a membership retry is refused', async () => {
    const acc = await account([A, B]);
    await acc.d1.createThread({ threadId: G, clientOpId: op('ct'), title: 'Plan', memberAgentIds: [A, B], ...acc.w() });
    acc.relay.inject({ route: ROUTE.postMessage }, { kind: 'lost_response' });
    await failure(acc.d1.postMessage(G, { clientOpId: 'op-del', body: 'x', mentions: [], ...acc.w() }));
    acc.relay.inject({ route: ROUTE.addMember }, { kind: 'lost_response' });
    await acc.d1.removeMember(G, { agentId: B, clientOpId: op('rm'), ...acc.w() });
    await failure(acc.d1.addMember(G, { clientOpId: 'op-add', agentId: B, shareLast: 0, ...acc.w() }));
    const committed = acc.relay.records(G).find((r) => r.clientOpId === 'op-del')!;
    await acc.d2.deleteThread(G, { opId: op('del') });
    expect(acc.relay.summary(G)?.deleting).toBe(true);
    const retry = await acc.d1.postMessage(G, { clientOpId: 'op-del', body: 'x', mentions: [], ...acc.w() });
    expect([retry.duplicate, retry.record.recordId]).toEqual([true, committed.recordId]);
    // As the relay: a membership change (and a thread patch) re-checks that the thread takes changes before its dedupe.
    expect((await failure(acc.d1.addMember(G, { clientOpId: 'op-add', agentId: B, shareLast: 0, ...acc.w() }))).hasCode(CODE.thread_deleting))
      .toBe(true);
    expect((await failure(post(acc, G, 'new'))).hasCode(CODE.thread_deleting)).toBe(true);
    // once the thread is gone there is nothing left to answer with
    acc.relay.completeOperations();
    expect((await failure(acc.d1.postMessage(G, { clientOpId: 'op-del', body: 'x', mentions: [], ...acc.w() }))).hasCode(CODE.thread_deleted))
      .toBe(true);
  });

  it('a repeat whose record is no longer served is refused 400 invalid_request naming clientOpId', async () => {
    const acc = await account([A, B]);
    await post(acc, A, 'kept a week');
    const committed = homeRecords(acc.relay, A).find((r) => r.sender.kind === 'user')!;
    expect((await acc.d1.postMessage(A, { clientOpId: committed.clientOpId!, body: 'kept a week', mentions: [], ...acc.w() })).duplicate)
      .toBe(true);
    acc.relay.advance(8 * 24 * 60 * 60_000);
    const refused = await failure(acc.d1.postMessage(A, { clientOpId: committed.clientOpId!, body: 'kept a week', mentions: [], ...acc.w() }));
    expect([refused.code, refused.detailsOf(CODE.invalid_request)?.field]).toEqual([CODE.invalid_request, 'clientOpId']);
  });

  it('injected network failures and protocol errors apply nothing', async () => {
    const acc = await account();
    acc.relay.inject({ deviceId: 'dev_1' }, { kind: 'network' });
    expect((await failure(post(acc, A, 'x'))).maybeReachedServer).toBe(false);
    acc.relay.inject({}, { kind: 'error', code: CODE.rate_limited, details: { retryAfter: 2 }, retryAfterMs: 2000 });
    const rl = await failure(post(acc, A, 'x'));
    expect(rl.kind).toBe('rate_limited');
    expect(rl.retryAfterMs).toBe(2000);
    expect(homeRecords(acc.relay, A)).toHaveLength(0);
    await post(acc, A, 'x');
    expect(homeRecords(acc.relay, A)).toHaveLength(1);
  });
});

describe('fake thread store: feed', () => {
  it('is ordered by change_seq, contiguous across bounded pages, and lists a row changed twice once', async () => {
    const acc = await account([A, B]);
    const snap = await acc.d1.getSnapshot();
    await acc.d1.createThread({ threadId: G, clientOpId: op('ct'), title: 'Plan', memberAgentIds: [A, B], ...acc.w() });
    await acc.d1.patchThread(G, { clientOpId: op('pt'), title: 'Plan 2', ...acc.w() });
    await acc.d1.patchThread(G, { clientOpId: op('pt'), title: 'Plan 3', ...acc.w() });
    await post(acc, A, 'one');
    await post(acc, G, 'two');
    await acc.d1.putSettings({ clientOpId: op('set'), history: 'on' });
    const paged = await readFeed(acc.d1, snap.cursor, 2);
    expect(paged.pages).toBeGreaterThan(1);
    const seqs = paged.rows.map((r) => r.changeSeq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(decodeFeedCursor(paged.cursor)?.changeSeq).toBe(seqs[seqs.length - 1]);
    const groupRows = paged.rows.filter((r) => r.type === 'thread' && r.thread.threadId === G);
    expect(groupRows).toHaveLength(1);
    expect(groupRows[0].type === 'thread' && groupRows[0].thread.title).toBe('Plan 3');
    expect(paged.rows.some((r) => r.type === 'account')).toBe(true);
    // caught up: an empty page keeps the cursor
    const empty = await acc.d1.getEvents({ cursor: paged.cursor }) as ThreadsFeedPage;
    expect(empty).toEqual({ cursor: paged.cursor, more: false, rows: [] });
  });

  it('a cursor below the pruned deletion floor resyncs; one from another epoch resets; a bad one is invalid', async () => {
    const acc = await account();
    const old = (await acc.d1.getSnapshot()).cursor;
    await acc.d1.createThread({ threadId: G, clientOpId: op('ct'), title: 'Plan', memberAgentIds: [A], ...acc.w() });
    await acc.d1.deleteThread(G, { opId: op('del') });
    acc.relay.completeOperations();
    acc.relay.pruneDeletions();
    expect(await acc.d1.getEvents({ cursor: old })).toEqual({ resync: true });
    const fresh = (await acc.d1.getSnapshot()).cursor;
    expect(await acc.d1.getEvents({ cursor: fresh })).toEqual({ cursor: fresh, more: false, rows: [] });
    expect(await acc.d1.getEvents({ cursor: encodeFeedCursor({ epoch: 7, changeSeq: 1 }) })).toEqual({ reset: true, epoch: 1 });
    expect((await failure(acc.d1.getEvents({ cursor: 'nope' }))).detailsOf(CODE.invalid_request)).toEqual({ field: 'cursor' });
  });

  it('rings the doorbell with the account change_seq', async () => {
    const acc = await account();
    const frames: FakeThreadsDoorbellFrame[] = [];
    acc.relay.onDoorbell((f) => frames.push(f));
    await post(acc, A, 'x');
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({ v: 2, epoch: 1, seq: acc.relay.changeSeq });
    await acc.d1.getSnapshot();
    expect(frames).toHaveLength(1);
  });
});

describe('fake thread store: history, sync and read markers', () => {
  it('history pages run backward with closed gaps: expired, unreadable and deleted', async () => {
    const acc = await account();
    await post(acc, A, 'p1');
    acc.relay.advance(THREAD_RECORD_TTL_MS + 1);
    await post(acc, A, 'p2');
    const p3 = await post(acc, A, 'p3');
    await post(acc, A, 'p4');
    acc.relay.markUnreadable(p3.recordId);
    const full = await acc.d1.getMessages(A, {});
    // The agent's join record (seq 1) expired with p1 (seq 2).
    expect(full.records.map((r) => r.body)).toEqual(['p2', 'p4']);
    expect(full.gaps).toEqual([{ fromSeq: 1, toSeq: 2, reason: 'expired' }, { fromSeq: 4, toSeq: 4, reason: 'unreadable' }]);
    expect(full.more).toBe(false);

    const page1 = await acc.d1.getMessages(A, { limit: 1 });
    expect([page1.records.map((r) => r.seq), page1.more]).toEqual([[5], true]);
    const page2 = await acc.d1.getMessages(A, { beforeSeq: 5, limit: 1 });
    expect([page2.records.map((r) => r.seq), page2.gaps, page2.more]).toEqual([[3], [{ fromSeq: 4, toSeq: 4, reason: 'unreadable' }], true]);
    const page3 = await acc.d1.getMessages(A, { beforeSeq: 3, limit: 1 });
    expect([page3.records, page3.gaps, page3.more]).toEqual([[], [{ fromSeq: 1, toSeq: 2, reason: 'expired' }], false]);

    const clear = await acc.d1.deleteThread(A, { opId: op('clr') });
    expect(clear.bound).toEqual({ kind: 'clear_thread', threadId: A, through: { epoch: 1, seq: 5 } });
    await post(acc, A, 'p5');
    const after = await acc.d1.getMessages(A, {});
    expect(after.records.map((r) => r.body)).toEqual(['p5']);
    expect(after.gaps).toEqual([{ fromSeq: 1, toSeq: 5, reason: 'deleted' }]);
    expect(acc.relay.summary(A)?.clearedThrough).toEqual({ epoch: 1, seq: 5 });
  });

  it('thread sync pages forward with resume positions', async () => {
    const acc = await account();
    for (const b of ['a', 'b', 'c']) await post(acc, A, b);
    // After the agent's join record (seq 1).
    const first = await acc.d1.syncThread(A, { afterSeq: 1, deliveriesSince: 0, limit: 2 });
    expect(first.records.map((r) => r.body)).toEqual(['a', 'b']);
    expect(first.recordsThroughSeq).toBe(3);
    expect(first.more).toBe(true);
    const second = await acc.d1.syncThread(A, { afterSeq: first.recordsThroughSeq, deliveriesSince: first.deliveriesThrough, limit: 2 });
    expect(second.records.map((r) => r.body)).toEqual(['c']);
    expect(second.recordsThroughSeq).toBe(4);
    expect(second.more).toBe(false);
    expect(second.head).toEqual({ epoch: 1, seq: 4 });
  });

  it('read markers clamp to the head and keep the maximum in write order', async () => {
    const acc = await account();
    acc.relay.vendorPost(A, { body: 'one' });
    acc.relay.vendorPost(A, { body: 'two' });
    expect(acc.relay.summary(A)?.unread).toBe(2);
    expect(await acc.d1.markRead(A, { epoch: 1, seq: 99 })).toEqual({ readThrough: { epoch: 1, seq: 3 }, unread: 0 });
    expect(await acc.d2.markRead(A, { epoch: 1, seq: 1 })).toEqual({ readThrough: { epoch: 1, seq: 3 }, unread: 0 });
    acc.relay.vendorPost(A, { body: 'three' });
    expect(acc.relay.summary(A)?.unread).toBe(1);
    const snap = await acc.d1.getSnapshot();
    expect(snap.threads.find((t) => t.threadId === A)?.readThrough).toEqual({ epoch: 1, seq: 3 });
  });
});

describe('fake thread store: deletes', () => {
  it('fixes the bound at first acceptance, returns it on a repeat, and reports completion in the feed', async () => {
    const acc = await account();
    const snap = await acc.d1.getSnapshot();
    await acc.d1.createThread({ threadId: G, clientOpId: op('ct'), title: 'Plan', memberAgentIds: [A], ...acc.w() });
    await post(acc, G, 'one');
    const accepted = await acc.d1.deleteThread(G, { opId: 'op-del' });
    // The head is the post at seq 2: the create wrote the member's join record at seq 1.
    expect(accepted).toEqual({ opId: 'op-del', bound: { kind: 'delete_thread', threadId: G, through: { epoch: 1, seq: 2 } }, state: 'pending', repeat: false });
    expect((await failure(post(acc, G, 'late'))).hasCode(CODE.thread_deleting)).toBe(true);
    const repeat = await acc.d2.deleteThread(G, { opId: 'op-del', throughEpoch: 1, throughSeq: 2 });
    expect(repeat).toEqual({ ...accepted, repeat: true });
    acc.relay.completeOperations();
    const feed = await readFeed(acc.d1, snap.cursor);
    expect(feed.rows.filter((r) => r.type === 'deleted').map((r) => r.type === 'deleted' && [r.threadId, r.opId])).toEqual([[G, 'op-del']]);
    expect(feed.rows.filter((r) => r.type === 'operation').map((r) => r.type === 'operation' && r.state)).toEqual(['done']);
    expect((await acc.d1.getSnapshot()).deletedThreadIds).toEqual([G]);
    expect((await failure(post(acc, G, 'late'))).hasCode(CODE.thread_deleted)).toBe(true);
    expect((await failure(acc.d1.syncThread(G, { afterSeq: 0, deliveriesSince: 0 }))).hasCode(CODE.thread_deleted)).toBe(true);
    expect((await acc.d1.deleteThread(G, { opId: 'op-del' })).state).toBe('done');
  });

  it('refuses a half bound and a bound ahead of the thread', async () => {
    const acc = await account();
    await post(acc, A, 'one');
    expect((await failure(acc.d1.deleteThread(A, { opId: op('d'), throughEpoch: 1 }))).hasCode(CODE.invalid_request)).toBe(true);
    expect((await failure(acc.d1.deleteThread(A, { opId: op('d'), throughEpoch: 1, throughSeq: 5 }))).hasCode(CODE.invalid_request)).toBe(true);
    expect((await failure(acc.d1.deleteThread(A, { opId: op('d'), throughEpoch: 2, throughSeq: 0 }))).hasCode(CODE.invalid_request)).toBe(true);
    expect((await failure(acc.d1.deleteThread(G, { opId: op('d') }))).hasCode(CODE.thread_not_found)).toBe(true);
  });

  it('deleting history starts a new generation, clears every thread, and stale writers are refused', async () => {
    const acc = await account([A, B], { completeOperationsImmediately: true });
    await post(acc, A, 'a');
    await post(acc, B, 'b');
    const stale = acc.w();
    const accepted = await acc.d1.deleteHistory({ opId: 'op-hist' });
    expect(accepted).toEqual({ opId: 'op-hist', bound: { kind: 'delete_history', historyGeneration: 2 }, state: 'done', repeat: false });
    expect(homeRecords(acc.relay, A)).toEqual([]);
    expect(homeRecords(acc.relay, B)).toEqual([]);
    expect(acc.relay.summary(B)?.clearedThrough).toEqual({ epoch: 1, seq: 2 });
    const e = await failure(acc.d1.postMessage(A, { clientOpId: op('p'), body: 'x', mentions: [], ...stale }));
    expect(e.detailsOf(CODE.stale_generation)).toEqual({ historyGeneration: 2 });
    expect((await acc.d2.deleteHistory({ opId: 'op-hist', historyGeneration: 2 })).repeat).toBe(true);
  });

  it('a delete re-sent after a restore that kept its fence changes nothing and erases no newer record', async () => {
    const acc = await account();
    await post(acc, A, 'one');
    await post(acc, A, 'two');
    const cp = acc.relay.checkpoint();
    const accepted = await acc.d1.deleteThread(A, { opId: 'op-clear' });
    expect(accepted.bound).toEqual({ kind: 'clear_thread', threadId: A, through: { epoch: 1, seq: 3 } });
    acc.relay.restore(cp);
    // the restore fence re-applied the clear the checkpoint predates, before any re-send
    expect(homeRecords(acc.relay, A)).toEqual([]);
    const newer = await post(acc, A, 'three');
    expect([newer.epoch, newer.seq]).toEqual([2, 4]);
    const resent = await acc.d1.deleteThread(A, { opId: 'op-clear', throughEpoch: 1, throughSeq: 3 });
    expect(resent.bound).toEqual(accepted.bound);
    expect(homeRecords(acc.relay, A).map((r) => r.body)).toEqual(['three']);
  });

  describe('a restore that also lost the fences: only the re-sent ledger erases', () => {
    it('a clear re-sent with its original bound erases exactly the records at or below it', async () => {
      const acc = await account();
      await post(acc, A, 'one');
      await post(acc, A, 'two');
      const cp = acc.relay.checkpoint();
      const accepted = await acc.d1.deleteThread(A, { opId: 'op-clear' });
      acc.relay.restore(cp, { fencesLost: true });
      expect(homeRecords(acc.relay, A).map((r) => r.body)).toEqual(['one', 'two']);
      expect(acc.relay.summary(A)?.clearedThrough).toBeNull();
      const newer = await post(acc, A, 'three');
      expect([newer.epoch, newer.seq]).toEqual([2, 4]);
      const resent = await acc.d2.deleteThread(A, { opId: 'op-clear', throughEpoch: 1, throughSeq: 3 });
      expect([resent.bound, resent.repeat]).toEqual([accepted.bound, false]);
      expect(homeRecords(acc.relay, A).map((r) => r.body)).toEqual(['three']);
      expect(acc.relay.summary(A)?.clearedThrough).toEqual({ epoch: 1, seq: 3 });
    });

    it('a thread delete re-sent with a bound below the head erases up to it and keeps the thread', async () => {
      const acc = await account();
      await acc.d1.createThread({ threadId: G, clientOpId: op('ct'), title: 'Plan', memberAgentIds: [A], ...acc.w() });
      await post(acc, G, 'one');
      const cp = acc.relay.checkpoint();
      const accepted = await acc.d1.deleteThread(G, { opId: 'op-del' });
      acc.relay.completeOperations();
      acc.relay.restore(cp, { fencesLost: true });
      // The member's join record (seq 1) and the post (seq 2) came back.
      expect(acc.relay.records(G).map((r) => r.system?.code ?? r.body)).toEqual(['member_joined', 'one']);
      expect((await acc.d1.getSnapshot()).deletedThreadIds).toEqual([]);
      await post(acc, G, 'written after the restore');
      const resent = await acc.d2.deleteThread(G, { opId: 'op-del', throughEpoch: 1, throughSeq: 2 });
      expect(resent.bound).toEqual(accepted.bound);
      acc.relay.completeOperations();
      expect(acc.relay.records(G).map((r) => r.body)).toEqual(['written after the restore']);
      const snap = await acc.d1.getSnapshot();
      expect(snap.deletedThreadIds).toEqual([]);
      expect(snap.threads.find((t) => t.threadId === G)).toMatchObject({ deleting: false, clearedThrough: { epoch: 1, seq: 2 } });
    });

    it('a history delete re-sent with its generation erases what predates the restore and keeps the rest', async () => {
      const acc = await account([A, B]);
      await post(acc, A, 'a');
      await post(acc, B, 'b');
      const cp = acc.relay.checkpoint();
      await acc.d1.deleteHistory({ opId: 'op-hist' });
      acc.relay.restore(cp, { fencesLost: true });
      expect(acc.relay.accountState().historyGeneration).toBe(1);
      expect([homeRecords(acc.relay, A).length, homeRecords(acc.relay, B).length]).toEqual([1, 1]);
      await post(acc, A, 'written after the restore');
      const resent = await acc.d2.deleteHistory({ opId: 'op-hist', historyGeneration: 2 });
      expect(resent.bound).toEqual({ kind: 'delete_history', historyGeneration: 2 });
      expect(homeRecords(acc.relay, A).map((r) => r.body)).toEqual(['written after the restore']);
      expect(homeRecords(acc.relay, B)).toEqual([]);
      expect(acc.relay.accountState().historyGeneration).toBe(2);
    });
  });

  it('the turn limit and archive can be patched; a home thread takes no title', async () => {
    const acc = await account();
    expect((await failure(acc.d1.patchThread(A, { clientOpId: op('pt'), title: 'x', ...acc.w() }))).hasCode(CODE.home_thread)).toBe(true);
    const s = await acc.d1.patchThread(A, { clientOpId: op('pt'), archived: true, turnLimit: 0, ...acc.w() });
    expect([s.archived, s.round.limit]).toEqual([true, 0]);
    expect((await failure(post(acc, A, 'x'))).hasCode(CODE.thread_archived)).toBe(true);
    expect((await failure(acc.d1.patchThread(A, { clientOpId: op('pt'), turnLimit: 21, ...acc.w() }))).hasCode(CODE.invalid_request)).toBe(true);
  });
});

describe('fake thread store: history option and expiry', () => {
  it('fixes expiry at append, never changes it on a switch, and falls back to 7 days at the kept quota', async () => {
    const acc = await account();
    const off = await post(acc, A, 'off');
    expect(off.expiresAt).toBe(off.at + THREAD_RECORD_TTL_MS);
    await acc.d1.putSettings({ clientOpId: op('on'), history: 'on' });
    const kept = await post(acc, A, 'kept');
    expect(kept.expiresAt).toBeNull();
    expect(homeRecords(acc.relay, A)[0].expiresAt).toBe(off.expiresAt);
    expect(acc.relay.accountState().keptBytes).toBe(4);
    acc.relay.setQuota(5);
    const fallback = await post(acc, A, 'more');
    expect([fallback.quotaFallback, fallback.expiresAt]).toEqual([true, fallback.at + THREAD_RECORD_TTL_MS]);
    expect(acc.relay.accountState().historyFull).toBe(false);
    acc.relay.setQuota(4);
    expect(acc.relay.accountState().historyFull).toBe(true);
    // the switch-off body answers without the entitlement and while threads are off
    acc.relay.entitled = false;
    acc.relay.threadsEnabled = false;
    expect((await acc.d1.putSettings({ clientOpId: op('off'), history: 'off' })).history).toBe('off');
    expect(homeRecords(acc.relay, A)[1].expiresAt).toBeNull();
  });

  it('expiry is an admission check; the sweep erases expired records with their deliveries and expires undelivered copies', async () => {
    const acc = await account();
    const rec = await post(acc, A, 'soon gone');
    acc.relay.advance(THREAD_RECORD_TTL_MS);
    expect((await acc.d1.getMessages(A, {})).records).toEqual([]);
    expect(homeRecords(acc.relay, A)).toHaveLength(1);
    acc.relay.sweep();
    expect(homeRecords(acc.relay, A)).toHaveLength(0);
    expect(acc.relay.deliveries(rec.recordId)).toEqual([]);

    // A kept record's undelivered copy expires on the sweep, and a late pickup report still wins over it.
    await acc.d1.putSettings({ clientOpId: op('on'), history: 'on' });
    const kept = await post(acc, A, 'kept');
    acc.relay.advance(THREAD_RECORD_TTL_MS);
    acc.relay.sweep();
    expect(acc.relay.deliveries(kept.recordId).map((d) => d.state)).toEqual(['expired']);
    expect(acc.relay.setDeliveryState(kept.recordId, A, 'picked_up')).toBe(true);
  });

  it('erasing a record deletes its deliveries; thread sync still reaches deliveriesHead over the rows that are gone', async () => {
    const acc = await account([A, B]);
    await acc.d1.createThread({ threadId: G, clientOpId: op('ct'), title: 'Plan', memberAgentIds: [A, B], ...acc.w() });
    const cleared = await post(acc, A, 'to be cleared');
    await post(acc, G, 'to be deleted');
    // A clear of the home thread: its records go, and their deliveries with them.
    await acc.d1.deleteThread(A, { opId: op('clr') });
    acc.relay.completeOperations();
    expect(acc.relay.deliveries(cleared.recordId)).toEqual([]);
    const home = await acc.d2.syncThread(A, { afterSeq: 0, deliveriesSince: 0 });
    expect(home.deliveries).toEqual([]);
    expect(home.deliveriesThrough).toBe(home.deliveriesHead);
    expect(home.deliveriesHead).toBeGreaterThan(0);
    expect(home.more).toBe(false);

    // A history delete erases every record; the group's sync also reaches its deliveriesHead.
    await acc.d1.deleteHistory({ opId: op('hist') });
    acc.relay.completeOperations();
    const group = await acc.d2.syncThread(G, { afterSeq: 0, deliveriesSince: 0 });
    expect(group.deliveries).toEqual([]);
    expect(group.deliveriesThrough).toBe(group.deliveriesHead);

    // Later deliveries are carried from where that page ended, and the next page ends at the new head.
    for (let i = 0; i < 3; i++) await post(acc, G, `more ${i}`);
    const head = acc.relay.summary(G)!.deliveriesHead;
    const after = await acc.d2.syncThread(G, { afterSeq: 0, deliveriesSince: group.deliveriesThrough });
    expect(after.deliveries.length).toBeGreaterThan(0);
    expect(after.deliveriesThrough).toBe(head);
  });

  it('with history on, a mailbox copy is not served 7 days after hand-off, with no sweep run', async () => {
    const acc = await account();
    await acc.d1.putSettings({ clientOpId: op('on'), history: 'on' });
    const rec = await post(acc, A, 'kept, but the copy is not');
    expect(rec.expiresAt).toBeNull();
    acc.relay.handOff();
    expect(acc.relay.deliveries(rec.recordId).map((d) => d.state)).toEqual(['on_bridge']);
    acc.relay.advance(THREAD_RECORD_TTL_MS);
    expect(acc.relay.vendorRead(A)).toEqual([]);
    expect(acc.relay.deliveries(rec.recordId).map((d) => d.state)).toEqual(['expired']);
    // the record itself is kept
    expect((await acc.d1.getMessages(A, {})).records.map((r) => r.recordId)).toEqual([rec.recordId]);
  });

  it('a delivery still queued 7 days after creation expires at hand-off instead of leaving', async () => {
    const acc = await account();
    await acc.d1.putSettings({ clientOpId: op('on'), history: 'on' });
    const rec = await post(acc, A, 'waited too long');
    acc.relay.advance(THREAD_RECORD_TTL_MS);
    expect(acc.relay.vendorRead(A)).toEqual([]);
    expect(acc.relay.deliveries(rec.recordId).map((d) => d.state)).toEqual(['expired']);
  });
});

describe('fake thread store: restore', () => {
  it('rolls a thread back, starts a new epoch with a boundary, resets cursors and requeues copies on a mailbox', async () => {
    const acc = await account();
    await post(acc, A, 'one');
    await post(acc, A, 'two');
    acc.relay.handOff();
    const cp = acc.relay.checkpoint();
    await post(acc, A, 'three');
    const cursor = (await acc.d2.getSnapshot()).cursor;
    acc.relay.restore(cp);
    expect(acc.relay.epoch).toBe(2);
    expect(await acc.d2.getEvents({ cursor })).toEqual({ reset: true, epoch: 2 });
    const snap = await acc.d2.getSnapshot();
    const home = snap.threads.find((t) => t.threadId === A)!;
    expect(home.head).toEqual({ epoch: 1, seq: 3 });
    expect(home.epochStarts).toEqual([{ epoch: 2, firstSeq: 4 }]);
    // a record this desktop fetched before the restore is no longer in the account
    expect(isLeftBehindByRestore({ epoch: 1, seq: 4 }, home.epochStarts)).toBe(true);
    expect(isLeftBehindByRestore({ epoch: 1, seq: 3 }, home.epochStarts)).toBe(false);
    const newer = await post(acc, A, 'after restore', { device: acc.d2, clientOpId: 'op-after' });
    expect([newer.epoch, newer.seq]).toEqual([2, 4]);
    // copies the mailbox held go back to queued for a new hand-off
    expect(homeRecords(acc.relay, A).flatMap((r) => acc.relay.deliveries(r.recordId).map((d) => d.state))).toEqual(['queued', 'queued', 'queued']);
    // agent generations moved past both values
    expect(snap.agents[0].generation).toBe(2);
  });

  it('forgets client ids written after the checkpoint (the desktop must not re-send on its own)', async () => {
    const acc = await account();
    const cp = acc.relay.checkpoint();
    const first = await acc.d1.postMessage(A, { clientOpId: 'op-x', body: 'x', mentions: [], ...acc.w() });
    acc.relay.restore(cp);
    const again = await acc.d1.postMessage(A, { clientOpId: 'op-x', body: 'x', mentions: [], ...acc.w() });
    expect(again.duplicate).toBe(false);
    expect(again.record.epoch).toBe(2);
    expect(again.record.recordId).not.toBe(first.record.recordId);
  });

  it('a delete accepted after the checkpoint is applied again by recovery', async () => {
    const acc = await account();
    await acc.d1.createThread({ threadId: G, clientOpId: op('ct'), title: 'Plan', memberAgentIds: [A], ...acc.w() });
    await post(acc, G, 'secret');
    const cp = acc.relay.checkpoint();
    await acc.d1.deleteThread(G, { opId: op('del') });
    acc.relay.completeOperations();
    acc.relay.restore(cp);
    const snap = await acc.d1.getSnapshot();
    expect(snap.threads.map((t) => t.threadId)).toEqual([A]);
    expect(snap.deletedThreadIds).toEqual([G]);
  });

  it('answers recovering until recovery finishes', async () => {
    const acc = await account();
    acc.relay.restore(acc.relay.checkpoint(), { recovering: true });
    const e = await failure(acc.d1.getState());
    expect(e.hasCode(CODE.recovering)).toBe(true);
    expect(e.retryAfterMs).toBe(5000);
    acc.relay.finishRecovery();
    expect((await acc.d1.getState()).epoch).toBe(2);
  });
});

describe('fake thread store: admission', () => {
  it('with threads switched off only state, switch-off and deletes answer', async () => {
    const acc = await account();
    acc.relay.threadsEnabled = false;
    await acc.d1.getState();
    await acc.d1.deleteThread(A, { opId: op('clr') });
    acc.relay.completeOperations();
    await acc.d1.deleteHistory({ opId: op('h') });
    expect((await failure(acc.d1.getSnapshot())).kind).toBe('threads_disabled');
    expect((await failure(acc.d1.putSettings({ clientOpId: op('on'), history: 'on' }))).kind).toBe('threads_disabled');
    expect((await failure(post(acc, A, 'x'))).kind).toBe('threads_disabled');
    // and nothing is handed off
    acc.relay.threadsEnabled = true;
    await post(acc, A, 'x');
    acc.relay.threadsEnabled = false;
    acc.relay.handOff();
    expect(acc.relay.deliveries(homeRecords(acc.relay, A)[0].recordId)[0].state).toBe('queued');
  });

  it('without the entitlement only state, switch-off and deletes answer', async () => {
    const acc = await account();
    acc.relay.entitled = false;
    await acc.d1.getState();
    await acc.d1.deleteThread(A, { opId: op('clr') });
    const e = await failure(acc.d1.getSnapshot());
    expect(e.kind).toBe('not_entitled');
    expect(e.detailsOf(CODE.not_entitled)).toEqual({ required: 'bridge' });
  });

  it('a not-entitled device reports lifecycle calls as available and the rest as not', () => {
    const relay = new FakeThreadsRelay();
    const dev = relay.device();
    dev.availabilityOverride = { state: 'not_entitled', message: null, retryAt: null };
    expect(dev.availability().state).toBe('not_entitled');
    expect(dev.availability({ lifecycle: true }).state).toBe('ok');
    dev.availabilityOverride = { state: 'locked', message: null, retryAt: null };
    expect(dev.availability({ lifecycle: true }).state).toBe('locked');
    dev.signedIn = false;
    expect(dev.availability({ lifecycle: true }).state).toBe('signed_out');
  });

  it('a call pinned to another identity is refused without reaching the server', async () => {
    const relay = new FakeThreadsRelay();
    const dev = relay.device();
    const id = dev.identity()!;
    await dev.getState({ expectIdentity: id });
    const e = await failure(dev.getState({ expectIdentity: { ...id, accountId: 'acct_other' } }));
    expect([e.kind, e.code, e.maybeReachedServer]).toEqual(['paused', THREADS_IDENTITY_CHANGED_CODE, false]);
    expect(relay.requests.map((r) => r.outcome)).toEqual(['ok']);
  });

  it('a signed-out device sends nothing', async () => {
    const relay = new FakeThreadsRelay();
    const dev = relay.device();
    dev.signedIn = false;
    expect(dev.identity()).toBeNull();
    expect((await failure(dev.getState())).kind).toBe('paused');
    expect(relay.requests).toEqual([]);
  });
});

describe('fake thread store: directory and connections', () => {
  it('a taken handle registers under a provisional one; a rename resolves it', async () => {
    const acc = await account([A]);
    const conn = acc.relay.createConnection();
    const reg = await acc.d2.registerAgent({ agentId: B, clientOpId: op('reg'), handle: 'duet', name: 'Other', vendor: 'v', connectionId: conn });
    expect(reg.agent.handle).toMatch(/^duet-[0-9a-f]{4}$/);
    expect(reg.agent.handleConflict).toEqual({ requested: 'duet' });
    expect(reg.homeThread.threadId).toBe(B);
    expect((await failure(acc.d2.patchAgent(B, { clientOpId: op('pa'), handle: 'duet' }))).detailsOf(CODE.handle_taken)).toEqual({ handle: 'duet' });
    const renamed = await acc.d2.patchAgent(B, { clientOpId: op('pa'), handle: 'echo' });
    expect([renamed.handle, renamed.handleConflict]).toEqual(['echo', null]);
    // a connection already registered is unavailable
    expect((await failure(acc.d2.registerAgent({ agentId: C, clientOpId: op('reg'), handle: 'c', name: 'C', vendor: 'v', connectionId: conn })))
      .hasCode(CODE.connection_unavailable)).toBe(true);
  });

  it('connection operations compare-and-set on the generation', async () => {
    const acc = await account();
    const stale = await failure(acc.d2.replaceAgent(A, { clientOpId: op('re'), expectGeneration: 0, newConnectionId: acc.relay.createConnection() }));
    expect(stale.detailsOf(CODE.generation_conflict)).toEqual({ generation: 1, connectionId: acc.conns[A] });
    await post(acc, A, 'in flight');
    acc.relay.handOff();
    const repaired = await acc.d1.repairAgent(A, { clientOpId: 'op-repair', expectGeneration: 1 });
    expect(repaired.generation).toBe(2);
    expect((await acc.d1.repairAgent(A, { clientOpId: 'op-repair', expectGeneration: 1 })).duplicate).toBe(true);
    const next = acc.relay.createConnection();
    const replaced = await acc.d2.replaceAgent(A, { clientOpId: op('re'), expectGeneration: 2, newConnectionId: next });
    expect(replaced).toMatchObject({ operation: 'replace', state: 'done', generation: 3 });
    // the copy the old mailbox held goes back to queued for the new connection
    const rec = homeRecords(acc.relay, A).find((r) => r.sender.kind === 'user')!;
    expect(acc.relay.deliveries(rec.recordId)[0].state).toBe('queued');
    expect(homeRecords(acc.relay, A).filter((r) => r.kind === 'system').map((r) => r.system?.code)).toEqual(['connection_repaired', 'connection_replaced']);
    const snap = await acc.d1.getSnapshot();
    expect(snap.agents[0].connection?.connectionId).toBe(next);
    expect(vendorFailure(() => acc.relay.vendorPost(A, { body: 'stale credential', generation: 2 })).hasCode(CODE.unauthorized)).toBe(true);
  });

  it('a probe pickup verifies the connection', async () => {
    const acc = await account();
    await acc.d1.probeAgent(A, { clientOpId: op('pr') });
    acc.relay.vendorRead(A);
    const snap = await acc.d1.getSnapshot();
    expect(snap.agents[0].connection?.state).toBe('verified');
  });

  it('disconnect skips what was waiting; nothing is handed off before the bind', async () => {
    const acc = await account([A]);
    const conn = acc.relay.createConnection();
    await acc.d1.registerAgent({ agentId: B, clientOpId: op('reg'), handle: 'muse', name: 'Muse', vendor: 'v', connectionId: conn });
    const rec = await post(acc, B, 'waiting');
    acc.relay.handOff();
    expect(acc.relay.deliveries(rec.recordId)[0].state).toBe('queued');
    await acc.d1.disconnectAgent(B, { clientOpId: op('dc'), expectGeneration: 1 });
    expect(acc.relay.deliveries(rec.recordId)[0]).toMatchObject({ state: 'skipped', reason: 'disconnected' });
  });

  it('one operation per agent: a running one refuses another until it completes', async () => {
    const acc = await account([A]);
    acc.relay.completeAgentOperationsImmediately = false;
    const next = acc.relay.createConnection();
    const replaced = await acc.d1.replaceAgent(A, { clientOpId: 'op-run', expectGeneration: 1, newConnectionId: next });
    expect(replaced).toMatchObject({ state: 'running', generation: 2 });
    expect((await acc.d1.getSnapshot()).agents[0].operation).toBe('replace');
    const busy = await failure(acc.d2.disconnectAgent(A, { clientOpId: op('dc'), expectGeneration: 2 }));
    expect(busy.detailsOf(CODE.operation_in_progress)).toEqual({ operation: 'replace' });
    acc.relay.completeAgentOperations();
    expect((await acc.d1.getSnapshot()).agents[0].operation).toBeNull();
    expect((await acc.d1.replaceAgent(A, { clientOpId: 'op-run', expectGeneration: 1, newConnectionId: next })))
      .toMatchObject({ state: 'done', duplicate: true });
    await acc.d2.disconnectAgent(A, { clientOpId: op('dc'), expectGeneration: 2 });
  });

  it('applied on completion: while running the agent keeps its old connection and generation', async () => {
    const acc = await account([A]);
    acc.relay.completeAgentOperationsImmediately = false;
    acc.relay.applyAgentOperationsOnComplete = true;
    const next = acc.relay.createConnection();
    // a connection that cannot be used is refused at acceptance, not at completion
    const spare = acc.relay.createConnection();
    acc.relay.v1Revoke(spare);
    expect((await failure(acc.d1.replaceAgent(A, { clientOpId: op('re'), expectGeneration: 1, newConnectionId: spare })))
      .hasCode(CODE.connection_unavailable)).toBe(true);
    const replaced = await acc.d1.replaceAgent(A, { clientOpId: 'op-defer', expectGeneration: 1, newConnectionId: next });
    expect(replaced).toMatchObject({ state: 'running', generation: 2 });
    expect((await acc.d1.getSnapshot()).agents[0]).toMatchObject({
      operation: 'replace', generation: 1, connection: { connectionId: acc.conns[A] },
    });
    expect(homeRecords(acc.relay, A).filter((r) => r.kind === 'system')).toEqual([]);
    expect(acc.relay.connectionInfo(next)).toEqual({ active: true, agentId: null });
    acc.relay.completeAgentOperations();
    expect((await acc.d1.getSnapshot()).agents[0]).toMatchObject({ operation: null, generation: 2, connection: { connectionId: next } });
    expect(acc.relay.connectionInfo(acc.conns[A])?.active).toBe(false);
    expect(homeRecords(acc.relay, A).filter((r) => r.kind === 'system').map((r) => r.system?.code)).toEqual(['connection_replaced']);
    expect((await acc.d1.replaceAgent(A, { clientOpId: 'op-defer', expectGeneration: 1, newConnectionId: next })))
      .toMatchObject({ state: 'done', generation: 2, duplicate: true });
  });

  it('a protocol-1 revoke works on an unbound connection and is refused once the bind began', async () => {
    const acc = await account([A]);
    expect((() => { try { acc.relay.v1Revoke(acc.conns[A]); return null; } catch (e) { return e as ThreadsTransportError; } })()
      ?.hasCode(CODE.connection_bound)).toBe(true);
    expect(acc.relay.connectionInfo(acc.conns[A])).toEqual({ active: true, agentId: A });
    const spare = acc.relay.createConnection();
    acc.relay.v1Revoke(spare);
    expect(acc.relay.connectionInfo(spare)).toEqual({ active: false, agentId: null });
    // a revoked connection cannot be used to replace
    expect((await failure(acc.d1.replaceAgent(A, { clientOpId: op('re'), expectGeneration: 1, newConnectionId: spare })))
      .hasCode(CODE.connection_unavailable)).toBe(true);
  });

  it('a probe needs a live connection', async () => {
    const acc = await account([A]);
    await acc.d1.disconnectAgent(A, { clientOpId: op('dc'), expectGeneration: 1 });
    expect((await failure(acc.d1.probeAgent(A, { clientOpId: op('pr') }))).hasCode(CODE.connection_unavailable)).toBe(true);
  });

  it('delivery states only move forward', async () => {
    const acc = await account();
    const rec = await post(acc, A, 'x');
    expect(acc.relay.setDeliveryState(rec.recordId, A, 'on_bridge')).toBe(true);
    expect(acc.relay.setDeliveryState(rec.recordId, A, 'picked_up')).toBe(true);
    expect(acc.relay.setDeliveryState(rec.recordId, A, 'on_bridge')).toBe(false);
    expect(acc.relay.setDeliveryState(rec.recordId, A, 'accepted')).toBe(true);
    expect(acc.relay.setDeliveryState(rec.recordId, A, 'declined')).toBe(false);
  });
});

describe('fake thread store: group threads', () => {
  async function group(limit = TURN_LIMIT_DEFAULT): Promise<Account> {
    const acc = await account([A, B, C]);
    await acc.d1.createThread({ threadId: G, clientOpId: op('ct'), title: 'Plan', memberAgentIds: [A, B], turnLimit: limit, ...acc.w() });
    return acc;
  }

  it('routes a vendor reply by thread_id, in_reply_to, or to the home thread; never infers a group', async () => {
    const acc = await group();
    const userRec = await post(acc, G, 'kickoff');
    const items = acc.relay.vendorRead(A);
    const noThread = acc.relay.vendorPost(A, { body: 'private by default' });
    expect([noThread.thread_id, noThread.stored_in_home_thread, typeof noThread.note]).toEqual([A, true, 'string']);
    expect(acc.relay.vendorPost(A, { body: 'to the group', threadId: G }).thread_id).toBe(G);
    expect(acc.relay.vendorPost(A, { body: 'by envelope', inReplyTo: items[0].envelopeId }).thread_id).toBe(G);
    expect(acc.relay.vendorPost(A, { body: 'by record', inReplyTo: userRec.recordId }).thread_id).toBe(G);
    const unknown = acc.relay.vendorPost(A, { body: 'unknown ref', inReplyTo: 'nope' });
    expect([unknown.thread_id, unknown.stored_in_home_thread]).toEqual([A, true]);
    const homeRec = homeRecords(acc.relay, A).find((r) => r.sender.kind === 'agent')!;
    expect(vendorFailure(() => acc.relay.vendorPost(A, { body: 'x', threadId: G, inReplyTo: homeRec.recordId })).detailsOf(CODE.conflicting_thread))
      .toEqual({ threadId: G, inReplyToThreadId: A });
    expect(vendorFailure(() => acc.relay.vendorPost(C, { body: 'x', threadId: G })).hasCode(CODE.not_a_member)).toBe(true);
    const first = acc.relay.vendorPost(B, { body: 'retry me', threadId: G, idempotencyKey: 'k1' });
    const retry = acc.relay.vendorPost(B, { body: 'retry me', threadId: G, idempotencyKey: 'k1' });
    expect([retry.duplicate, retry.message_id]).toEqual([true, first.message_id]);
    await acc.d1.removeMember(G, { agentId: A, clientOpId: op('rm'), ...acc.w() });
    expect(vendorFailure(() => acc.relay.vendorPost(A, { body: 'after leaving', threadId: G })).hasCode(CODE.not_a_member)).toBe(true);
    // C is in no group: its private reply carries no note
    expect(acc.relay.vendorPost(C, { body: 'solo' }).stored_in_home_thread).toBe(false);
  });

  it('mentions address members; a record never goes to its author', async () => {
    const acc = await group();
    await post(acc, G, 'go');
    const r = acc.relay.vendorPost(A, { body: 'cc @muse please', threadId: G });
    const ds = acc.relay.deliveries(r.message_id);
    expect(ds.map((d) => [d.agentId, d.addressed])).toEqual([[B, true]]);
    const rec = acc.relay.records(G).find((x) => x.recordId === r.message_id)!;
    expect(rec.addressed).toEqual({ all: false, agentIds: [B] });
  });

  it('turn budget: free replies, then the limit, then held until the cap, then refused; Continue releases a digest', async () => {
    const acc = await group(1);
    await post(acc, G, 'everyone, go');
    acc.relay.vendorPost(A, { body: 'free a', threadId: G });
    acc.relay.vendorPost(B, { body: 'free b', threadId: G });
    expect(acc.relay.summary(G)?.round).toMatchObject({ autoUsed: 0, paused: false });
    acc.relay.vendorPost(A, { body: 'costs one', threadId: G });
    expect(acc.relay.summary(G)?.round).toMatchObject({ autoUsed: 1, paused: false });
    const held: string[] = [];
    for (let i = 0; i < heldCap(2); i++) held.push(acc.relay.vendorPost(i % 2 ? A : B, { body: `held ${i}`, threadId: G }).message_id);
    expect(acc.relay.summary(G)?.round).toMatchObject({ paused: true, heldCount: heldCap(2) });
    expect(acc.relay.deliveries(held[0]).map((d) => d.state)).toEqual(['held']);
    const before = acc.relay.records(G).length;
    expect(vendorFailure(() => acc.relay.vendorPost(A, { body: 'over the cap', threadId: G })).hasCode(CODE.thread_paused)).toBe(true);
    expect(acc.relay.records(G)).toHaveLength(before);

    const round = acc.relay.summary(G)!.round.round;
    expect((await failure(acc.d1.continueRound(G, { clientOpId: op('k'), expectRound: round - 1, ...acc.w() }))).detailsOf(CODE.stale_round))
      .toEqual({ round });
    const cont = await acc.d1.continueRound(G, { clientOpId: 'op-continue', expectRound: round, ...acc.w() });
    expect(cont.round).toMatchObject({ round: round + 1, autoUsed: 0, paused: false, heldCount: 0 });
    expect(cont.digests).toHaveLength(1);
    expect(cont.digests[0].system).toMatchObject({ code: 'digest', reason: 'continue', recordIds: held, part: 1, parts: 1 });
    expect(cont.digests[0].addressed).toEqual({ all: true, agentIds: [] });
    expect(acc.relay.deliveries(held[0]).map((d) => d.state)).toEqual(['digested']);
    expect(acc.relay.deliveries(cont.digests[0].recordId).map((d) => [d.agentId, d.addressed])).toEqual([[A, true], [B, true]]);
    expect((await acc.d2.continueRound(G, { clientOpId: 'op-continue', expectRound: round, ...acc.w() })).duplicate).toBe(true);
    // after Continue the digest opened the round: each addressed member has a free reply again
    acc.relay.vendorPost(A, { body: 'free again', threadId: G });
    expect(acc.relay.summary(G)?.round.autoUsed).toBe(0);
  });

  it('Continue: refused on an archived thread; with nothing held it addresses every member, so each has a free reply', async () => {
    const acc = await group(0);
    await post(acc, G, 'go', { mentions: [A] });
    acc.relay.vendorPost(A, { body: 'free for A', threadId: G });
    // B was not addressed and the limit is 0: its message is held and the thread pauses.
    acc.relay.vendorPost(B, { body: 'held for B', threadId: G });
    expect(acc.relay.summary(G)?.round).toMatchObject({ paused: true, heldCount: 1 });
    await acc.d1.patchThread(G, { clientOpId: op('pt'), archived: true, ...acc.w() });
    const round = acc.relay.summary(G)!.round.round;
    expect((await failure(acc.d1.continueRound(G, { clientOpId: op('k'), expectRound: round, ...acc.w() }))).hasCode(CODE.thread_archived))
      .toBe(true);
    await acc.d1.patchThread(G, { clientOpId: op('pt'), archived: false, ...acc.w() });
    const first = await acc.d1.continueRound(G, { clientOpId: 'op-k1', expectRound: round, ...acc.w() });
    // The held message addressed nobody: the digest addresses every member.
    expect(first.digests.map((d) => d.addressed)).toEqual([{ all: true, agentIds: [] }]);
    // Nothing held now: a Continue opens a round with no record and addresses every member.
    const second = await acc.d1.continueRound(G, { clientOpId: 'op-k2', expectRound: round + 1, ...acc.w() });
    expect([second.digests, second.round.round]).toEqual([[], round + 2]);
    acc.relay.vendorPost(A, { body: 'free a', threadId: G });
    acc.relay.vendorPost(B, { body: 'free b', threadId: G });
    expect(acc.relay.summary(G)?.round).toMatchObject({ autoUsed: 0, paused: false, heldCount: 0 });
    // A repeat answers the round as it is now.
    expect((await acc.d2.continueRound(G, { clientOpId: 'op-k1', expectRound: round, ...acc.w() })).round.round).toBe(round + 2);
  });

  it('a digest leaves out what a recipient cannot read: its own messages, and what was written before it joined', async () => {
    const acc = await group(0);
    await post(acc, G, 'go', { mentions: [A] });
    acc.relay.vendorPost(A, { body: 'free', threadId: G });
    const held = acc.relay.vendorPost(A, { body: 'held, by A', threadId: G }).message_id;
    // C joins after the held message was written, sharing nothing.
    await acc.d1.addMember(G, { clientOpId: op('am'), agentId: C, shareLast: 0, ...acc.w() });
    const cont = await acc.d1.continueRound(G, { clientOpId: op('k'), expectRound: acc.relay.summary(G)!.round.round, ...acc.w() });
    expect(cont.digests[0].system).toMatchObject({ code: 'digest', reason: 'continue', recordIds: [held] });
    // A wrote it and C joined after it: only B gets the digest.
    expect(acc.relay.deliveries(cont.digests[0].recordId).map((d) => d.agentId)).toEqual([B]);
  });

  it('a thread with one member never charges or pauses', async () => {
    const acc = await account();
    await acc.d1.patchThread(A, { clientOpId: op('pt'), turnLimit: 0, ...acc.w() });
    for (let i = 0; i < 10; i++) acc.relay.vendorPost(A, { body: `note ${i}` });
    expect(acc.relay.summary(A)?.round).toMatchObject({ paused: false, heldCount: 0 });
  });

  it('adding a member offers a join digest to that member only; a home thread has fixed membership', async () => {
    const acc = await group();
    await post(acc, G, 'one');
    acc.relay.vendorPost(A, { body: 'two', threadId: G });
    const added = await acc.d1.addMember(G, { clientOpId: op('am'), agentId: C, shareLast: 20, ...acc.w() });
    expect(added.record.system).toEqual({ code: 'member_joined', agentId: C, shareLast: 20 });
    expect(added.thread.members.map((m) => m.agentId)).toEqual([A, B, C]);
    const digest = acc.relay.records(G).find((r) => r.system?.code === 'digest')!;
    expect(digest.system).toMatchObject({ reason: 'join', forAgentId: C });
    expect(acc.relay.deliveries(digest.recordId).map((d) => d.agentId)).toEqual([C]);
    expect((await failure(acc.d1.addMember(G, { clientOpId: op('am'), agentId: C, shareLast: 0, ...acc.w() }))).hasCode(CODE.already_member)).toBe(true);
    expect((await failure(acc.d1.addMember(A, { clientOpId: op('am'), agentId: B, shareLast: 0, ...acc.w() }))).hasCode(CODE.home_thread)).toBe(true);
    await acc.d1.removeMember(G, { agentId: A, clientOpId: op('rm'), ...acc.w() });
    await acc.d1.removeMember(G, { agentId: B, clientOpId: op('rm'), ...acc.w() });
    expect((await failure(acc.d1.removeMember(G, { agentId: C, clientOpId: op('rm'), ...acc.w() }))).hasCode(CODE.last_member)).toBe(true);
  });

  it('removing a member checks the write expectations, after answering a repeat of the same clientOpId', async () => {
    const acc = await group();
    const w = acc.w();
    const stale = await failure(acc.d1.removeMember(G, { agentId: B, clientOpId: 'op-rm-stale', ...w, expectEpoch: w.expectEpoch + 1 }));
    expect(stale.hasCode(CODE.stale_epoch)).toBe(true);
    const staleGen = await failure(acc.d1.removeMember(G, { agentId: B, clientOpId: 'op-rm-stale', ...w, expectHistoryGeneration: w.expectHistoryGeneration + 1 }));
    expect(staleGen.hasCode(CODE.stale_generation)).toBe(true);
    expect(acc.relay.records(G).some((r) => r.system?.code === 'member_left')).toBe(false);
    const done = await acc.d1.removeMember(G, { agentId: B, clientOpId: 'op-rm-ok', ...w });
    expect(done.duplicate).toBe(false);
    const again = await acc.d1.removeMember(G, { agentId: B, clientOpId: 'op-rm-ok', ...w, expectEpoch: w.expectEpoch + 5 });
    expect(again.duplicate).toBe(true);
  });

  it('removing a member fences its copies through the remove record; a re-add receives only later records', async () => {
    const acc = await group();
    const first = await post(acc, G, 'before the removal');
    acc.relay.handOff();
    expect(acc.relay.deliveries(first.recordId).map((d) => [d.agentId, d.state])).toEqual([[A, 'on_bridge'], [B, 'on_bridge']]);
    await acc.d1.removeMember(G, { agentId: B, clientOpId: op('rm'), ...acc.w() });
    expect(acc.relay.vendorRead(B)).toEqual([]);
    expect(acc.relay.deliveries(first.recordId).find((d) => d.agentId === B)).toMatchObject({ state: 'skipped', reason: 'removed' });
    // the remaining member still reads its copy
    expect(acc.relay.vendorRead(A).map((i) => i.recordId)).toEqual([first.recordId]);
    const second = await post(acc, G, 'only for A');
    expect(acc.relay.deliveries(second.recordId).map((d) => d.agentId)).toEqual([A]);
    await acc.d1.addMember(G, { clientOpId: op('am'), agentId: B, shareLast: 0, ...acc.w() });
    const later = await post(acc, G, 'after the re-add');
    expect(acc.relay.vendorRead(B).map((i) => i.recordId)).toEqual([later.recordId]);
  });

  it('a removal fence refuses at hand-off a fenced copy that a replace put back to queued', async () => {
    const acc = await group();
    const rec = await post(acc, G, 'handed off before the removal');
    acc.relay.handOff(B);
    await acc.d1.removeMember(G, { agentId: B, clientOpId: op('rm'), ...acc.w() });
    // the replace sets every non-terminal delivery of B back to queued for its new connection
    await acc.d1.replaceAgent(B, { clientOpId: op('re'), expectGeneration: 1, newConnectionId: acc.relay.createConnection() });
    expect(acc.relay.deliveries(rec.recordId).find((d) => d.agentId === B)?.state).toBe('queued');
    acc.relay.handOff(B);
    expect(acc.relay.deliveries(rec.recordId).find((d) => d.agentId === B)).toMatchObject({ state: 'skipped', reason: 'removed' });
  });

  it('moves an agent\'s private record into a group it is a member of', async () => {
    const acc = await group();
    const priv = acc.relay.vendorPost(A, { body: 'meant for the group' });
    const moved = await acc.d1.moveRecord(G, { clientOpId: op('mv'), sourceRecordId: priv.message_id, mentions: [B], ...acc.w() });
    expect(moved.record).toMatchObject({
      sender: { kind: 'agent', agentId: A }, body: 'meant for the group', addressed: { all: false, agentIds: [B] },
      moved: { by: 'user', sourceRecordId: priv.message_id, sourceThreadId: A },
    });
    expect(acc.relay.deliveries(moved.record.recordId).map((d) => d.agentId)).toEqual([B]);
    // The source stays where it was; nothing is written to the home thread.
    expect(homeRecords(acc.relay, A).map((r) => r.recordId)).toEqual([priv.message_id]);
    // Moving is a user act: it opens a round, addressing only the members named (B has a free reply, A has none).
    expect(acc.relay.summary(G)?.round).toMatchObject({ autoUsed: 0 });
    acc.relay.vendorPost(B, { body: 'free for B', threadId: G });
    acc.relay.vendorPost(A, { body: 'costs A one', threadId: G });
    expect(acc.relay.summary(G)?.round.autoUsed).toBe(1);
    // An expired source can no longer be moved.
    const old = acc.relay.vendorPost(A, { body: 'about to expire' });
    acc.relay.advance(THREAD_RECORD_TTL_MS + 1);
    expect((await failure(acc.d1.moveRecord(G, { clientOpId: op('mv'), sourceRecordId: old.message_id, mentions: [], ...acc.w() })))
      .hasCode(CODE.move_source_invalid)).toBe(true);
    const notMember = acc.relay.vendorPost(C, { body: 'c private' });
    expect((await failure(acc.d1.moveRecord(G, { clientOpId: op('mv'), sourceRecordId: notMember.message_id, mentions: [], ...acc.w() })))
      .hasCode(CODE.not_member)).toBe(true);
    const userRec = await post(acc, G, 'user text');
    expect((await failure(acc.d1.moveRecord(G2, { clientOpId: op('mv'), sourceRecordId: userRec.recordId, mentions: [], ...acc.w() })))
      .hasCode(CODE.thread_not_found)).toBe(true);
    expect((await failure(acc.d1.moveRecord(G, { clientOpId: op('mv'), sourceRecordId: userRec.recordId, mentions: [], ...acc.w() })))
      .hasCode(CODE.move_source_invalid)).toBe(true);
  });

  it('refuses a thread title with a control character, on create and on rename, like the real relay', async () => {
    const acc = await account([A]);
    for (const title of ['two\nlines', 'tab\t', 'nul\u0000', 'del\u007f']) {
      expect((await failure(acc.d1.createThread({ threadId: G, clientOpId: op('ct'), title, memberAgentIds: [A], ...acc.w() }))).code)
        .toBe(CODE.invalid_request);
    }
    await acc.d1.createThread({ threadId: G, clientOpId: op('ct'), title: 'ok \u00e9', memberAgentIds: [A], ...acc.w() });
    expect((await failure(acc.d1.patchThread(G, { clientOpId: op('pt'), title: 'a\rb', ...acc.w() }))).code).toBe(CODE.invalid_request);
    expect(acc.relay.summary(G)?.title).toBe('ok \u00e9');
  });

  it('creating threads checks members, limits and the client-minted id', async () => {
    const acc = await account([A]);
    expect((await failure(acc.d1.createThread({ threadId: 'th_bad', clientOpId: op('ct'), title: 'x', memberAgentIds: [A], ...acc.w() })))
      .hasCode(CODE.invalid_request)).toBe(true);
    expect((await failure(acc.d1.createThread({ threadId: G, clientOpId: op('ct'), title: 'x', memberAgentIds: [B], ...acc.w() })))
      .hasCode(CODE.agent_unavailable)).toBe(true);
    const created = await acc.d1.createThread({ threadId: G, clientOpId: 'op-create', title: 'x', memberAgentIds: [A], ...acc.w() });
    expect(created.isHome).toBe(false);
    // idempotent on the id and on the clientOpId
    expect(await acc.d2.createThread({ threadId: G, clientOpId: 'op-create', title: 'x', memberAgentIds: [A], ...acc.w() })).toEqual(created);
    expect((await acc.d2.createThread({ threadId: G, clientOpId: op('ct'), title: 'y', memberAgentIds: [A], ...acc.w() })).title).toBe('x');
  });

  it("a create writes one member_joined record per member, sharing nothing and carrying the create's clientOpId", async () => {
    const acc = await account([A, B, C]);
    const created = await acc.d1.createThread({ threadId: G, clientOpId: 'op-create', title: 'x', memberAgentIds: [A, B, C], ...acc.w() });
    // Each member joined at its own record, and the thread's head is the last of them.
    expect(created.members).toEqual([{ agentId: A, joinedSeq: 1 }, { agentId: B, joinedSeq: 2 }, { agentId: C, joinedSeq: 3 }]);
    expect(created.head).toEqual({ epoch: 1, seq: 3 });
    expect(acc.relay.records(G).map((r) => [r.seq, r.clientOpId, r.system])).toEqual([
      [1, 'op-create', { code: 'member_joined', agentId: A, shareLast: 0 }],
      [2, 'op-create', { code: 'member_joined', agentId: B, shareLast: 0 }],
      [3, 'op-create', { code: 'member_joined', agentId: C, shareLast: 0 }],
    ]);
    // Join records go to no one.
    for (const r of acc.relay.records(G)) expect(acc.relay.deliveries(r.recordId)).toEqual([]);
    // A repeat writes nothing more.
    await acc.d2.createThread({ threadId: G, clientOpId: 'op-create', title: 'x', memberAgentIds: [A, B, C], ...acc.w() });
    expect(acc.relay.records(G)).toHaveLength(3);
  });

  it("a join digest carries the add's clientOpId, a Continue digest the Continue's; the digest ahead of a post carries none", async () => {
    const acc = await account([A, B, C]);
    await acc.d1.createThread({ threadId: G, clientOpId: op('ct'), title: 'x', memberAgentIds: [A, B], turnLimit: 0, ...acc.w() });
    await post(acc, G, 'go', { mentions: [A] });
    acc.relay.vendorPost(A, { body: 'free', threadId: G });
    acc.relay.vendorPost(B, { body: 'held 1', threadId: G });
    await acc.d1.addMember(G, { clientOpId: 'op-add', agentId: C, shareLast: 20, ...acc.w() });
    const join = acc.relay.records(G).filter((r) => r.clientOpId === 'op-add');
    expect(join.map((r) => r.system?.code)).toEqual(['member_joined', 'digest']);
    const cont = await acc.d1.continueRound(G, { clientOpId: 'op-cont', expectRound: acc.relay.summary(G)!.round.round, ...acc.w() });
    expect(cont.digests.map((d) => d.clientOpId)).toEqual(['op-cont']);
    const left = await acc.d1.removeMember(G, { agentId: C, clientOpId: 'op-rm', ...acc.w() });
    expect([left.record.system?.code, left.record.clientOpId]).toEqual(['member_left', 'op-rm']);
    // The Continue digest addressed every member: B's first reply is free, its second is held (limit 0).
    acc.relay.vendorPost(B, { body: 'free for B', threadId: G });
    acc.relay.vendorPost(B, { body: 'held 2', threadId: G });
    expect(acc.relay.summary(G)?.round.heldCount).toBe(1);
    const posted = await post(acc, G, 'next round', { clientOpId: 'op-next' });
    const released = acc.relay.records(G).find((r) => r.system?.code === 'digest' && r.system.reason === 'held')!;
    expect([released.clientOpId, posted.clientOpId]).toEqual([null, 'op-next']);
  });
});

describe('FakeThreadsRelay — the bind\'s import of a protocol-1 mailbox', () => {
  it('imports inbound as agent records and held outbound as user records named by their envelope id, once', async () => {
    const relay = new FakeThreadsRelay();
    const d = checked(relay.device());
    const conn = relay.createConnection();
    await d.registerAgent({ agentId: A, clientOpId: 'reg-1', handle: 'duet', name: 'Duet', vendor: 'v', connectionId: conn });
    const created = relay.nowMs - 3 * 24 * 3_600_000;
    relay.v1Inbound(conn, { id: 'env-in-1', body: 'reply before the bind', createdAt: created });
    relay.v1Outbound(conn, { id: 'out-1', body: 'sent before the bind', createdAt: created, pickedUp: true });
    await d.bindAgent(A, { clientOpId: 'bind-1', expectGeneration: 1 });
    const recs = relay.records(A).filter((r) => r.importedFrom !== null);
    expect(recs.map((r) => [r.sender.kind, r.importedFrom, r.clientOpId, r.body])).toEqual([
      ['agent', 'env-in-1', null, 'reply before the bind'],
      ['user', 'out-1', 'out-1', 'sent before the bind'],
    ]);
    for (const r of recs) expect(r.expiresAt).toBe(created + 7 * 24 * 3_600_000);
    expect(relay.deliveries(recs[1].recordId).map((x) => [x.agentId, x.state])).toEqual([[A, 'picked_up']]);
    expect(relay.v1Mailbox(conn).inbound).toEqual([]);
    // A re-post under the old envelope id is answered with the imported record.
    const state = relay.accountState();
    const again = await d.postMessage(A, {
      clientOpId: 'out-1', body: 'sent before the bind', mentions: [], expectEpoch: state.epoch,
      expectHistoryGeneration: state.historyGeneration,
    });
    expect(again).toMatchObject({ duplicate: true, record: { recordId: recs[1].recordId } });
    // A repeat bind imports nothing more.
    await d.bindAgent(A, { clientOpId: 'bind-2', expectGeneration: 1 });
    expect(relay.records(A).filter((r) => r.importedFrom !== null)).toHaveLength(2);
  });

  it('skips an outbound envelope whose id a delivery already holds: the re-post that came first is the only record', async () => {
    const relay = new FakeThreadsRelay();
    const d = checked(relay.device());
    const conn = relay.createConnection();
    await d.registerAgent({ agentId: A, clientOpId: 'reg-1', handle: 'duet', name: 'Duet', vendor: 'v', connectionId: conn });
    relay.v1Outbound(conn, { id: 'out-2', body: 'sent twice?', createdAt: relay.nowMs - 3_600_000 });
    // The cut-over re-post of the same send reaches the relay before the bind's import.
    const state = relay.accountState();
    const reposted = await d.postMessage(A, {
      clientOpId: 'out-2', body: 'sent twice?', mentions: [], expectEpoch: state.epoch, expectHistoryGeneration: state.historyGeneration,
    });
    await d.bindAgent(A, { clientOpId: 'bind-1', expectGeneration: 1 });
    const users = relay.records(A).filter((r) => r.sender.kind === 'user');
    expect(users.map((r) => [r.recordId, r.clientOpId, r.importedFrom])).toEqual([[reposted.record.recordId, 'out-2', null]]);
    expect(relay.deliveries(reposted.record.recordId)).toHaveLength(1);
  });
});
