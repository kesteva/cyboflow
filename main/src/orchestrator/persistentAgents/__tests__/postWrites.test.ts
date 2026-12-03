/**
 * Own posts (store/postWrites.ts), the home thread made with an agent (store/threadWrites.ts), and the
 * history pager's state (store/threadReads.ts getThreadHistoryState).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import type { PersistentAgentStore } from '../persistentAgentStore';
import { InvalidAgentInputError, ThreadNotWritableError } from '../errors';
import type { NewConnectionRow } from '../rows';
import { THREAD_MESSAGE_MAX_BYTES } from '../../../../../shared/types/relayProtocol';
import { threadOrderKey } from '../../../../../shared/types/persistentAgents';
import { BRIDGE_DESCRIPTOR } from '../../../../../shared/types/__tests__/persistentAgentsFixtures';
import { ISO_RE, allTimestampValues } from '../../../services/persistentAgents/__tests__/fakeConnector';
import { OUTCOME_UNKNOWN_POST_ERROR, THREAD_DELETED_POST_ERROR } from '../store/postWrites';
import {
  AGENT_A,
  IDENTITY,
  NOW_MS,
  OTHER_IDENTITY,
  cursor,
  groupId,
  makeThreadsStore,
  recordView,
  snapshot,
  summary,
} from './threadWireFixtures';

let raw: Database.Database;
let store: PersistentAgentStore;
const G1 = groupId(1);
const G2 = groupId(2);
const LEASE = 30_000;

beforeEach(async () => {
  ({ raw, store } = makeThreadsStore());
  await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 1, { threads: [summary(G1), summary(G2)] }), { cursor: null });
});

afterEach(() => {
  for (const v of allTimestampValues(raw)) expect(v.value, `${v.table}.${v.column}`).toMatch(ISO_RE);
  raw.close();
});

const now = (): Date => new Date(NOW_MS + 60_000 * 60);

function row(id: string): Record<string, unknown> {
  return raw.prepare('SELECT * FROM persistent_agent_thread_messages WHERE id = ?').get(id) as Record<string, unknown>;
}

async function history(threadId: string, seqs: number[]): Promise<void> {
  await store.applyThreadHistoryPage(IDENTITY, threadId, {
    threadId, epoch: 1, records: seqs.map((s) => recordView(threadId, s)), gaps: [], more: false, nextBeforeSeq: null,
  }, { epoch: 1 });
}

function order(threadId: string): Array<number | string> {
  const rows = store.getThreadMessagePage(threadId, null, 100).rows;
  expect(rows.map((r) => r.orderKey)).toEqual([...rows.map((r) => r.orderKey)].sort());
  return rows.map((r) => r.row.seq ?? r.row.id);
}

describe('enqueueThreadPost', () => {
  it('inserts a pending post at the bottom, stamped with the account, with a valid clientOpId; a repeat id is the same row', async () => {
    const a = await store.enqueueThreadPost(IDENTITY, G1, { body: 'one' });
    const b = await store.enqueueThreadPost(IDENTITY, G1, { body: 'two', mentions: [AGENT_A, AGENT_A], links: ['https://x.test/a'] });
    expect(row(a.messageId)).toMatchObject({
      band: 2, order_key: 1, post_state: 'pending', account_id: 'acct-1', origin: IDENTITY.origin, sender_kind: 'user',
      client_op_id: a.clientOpId, addressed_all: 1, attempted_epoch: null,
    });
    expect(row(b.messageId)).toMatchObject({ order_key: 2, addressed_all: 0, mentions_json: JSON.stringify([AGENT_A]) });
    const again = await store.enqueueThreadPost(IDENTITY, G1, { body: 'two', clientOpId: b.clientOpId });
    expect(again.messageId).toBe(b.messageId);
  });

  it('refuses a thread that is deleted, being deleted, archived, not in the account, unknown, or another account\'s', async () => {
    const reason = async (threadId: string, identity = IDENTITY): Promise<string> => {
      try {
        await store.enqueueThreadPost(identity, threadId, { body: 'x' });
        return 'accepted';
      } catch (err) {
        return err instanceof ThreadNotWritableError ? err.reason : String(err);
      }
    };
    expect(await reason(G1, OTHER_IDENTITY)).toBe('other_account');
    expect(await reason(groupId(9))).toBe('not_found');
    for (const [col, expected] of [['deleting', 'deleting'], ['archived', 'archived'], ['not_in_account', 'not_in_account']] as const) {
      raw.prepare(`UPDATE persistent_agent_threads SET ${col} = 1 WHERE id = ?`).run(G2);
      expect(await reason(G2)).toBe(expected);
      raw.prepare(`UPDATE persistent_agent_threads SET ${col} = 0 WHERE id = ?`).run(G2);
    }
    raw.prepare(`UPDATE persistent_agent_threads SET deleted_at = ? WHERE id = ?`).run(new Date(NOW_MS).toISOString(), G2);
    expect(await reason(G2)).toBe('deleted');
  });

  it('refuses an empty body, a bad link and a message over the protocol limit', async () => {
    await expect(store.enqueueThreadPost(IDENTITY, G1, { body: '  ' })).rejects.toBeInstanceOf(InvalidAgentInputError);
    await expect(store.enqueueThreadPost(IDENTITY, G1, { body: 'x', links: ['javascript:alert(1)'] })).rejects.toBeInstanceOf(InvalidAgentInputError);
    await expect(store.enqueueThreadPost(IDENTITY, G1, { body: 'x'.repeat(THREAD_MESSAGE_MAX_BYTES + 1) }))
      .rejects.toMatchObject({ reason: 'too_large' });
  });
});

describe('claimThreadPost / settleThreadPost', () => {
  it('claims in insert order per thread, records the first attempt epoch, leases, and never claims another account\'s post', async () => {
    const a = await store.enqueueThreadPost(IDENTITY, G1, { body: 'a' });
    const b = await store.enqueueThreadPost(IDENTITY, G1, { body: 'b' });
    expect(await store.claimThreadPost(OTHER_IDENTITY, { epoch: 1, now: now(), leaseMs: LEASE })).toBeNull();
    const c1 = await store.claimThreadPost(IDENTITY, { epoch: 1, now: now(), leaseMs: LEASE });
    expect(c1).toMatchObject({ attempt: 1, row: { id: a.messageId, attempted_epoch: 1, post_attempts: 1 } });
    // a is leased and still pending: b waits behind it (one thread's posts leave in order).
    expect(await store.claimThreadPost(IDENTITY, { epoch: 1, now: now(), leaseMs: LEASE })).toBeNull();
    // The lease runs out: a again, attempt 2, epoch of the first attempt kept.
    const later = new Date(now().getTime() + LEASE + 1);
    const c2 = await store.claimThreadPost(IDENTITY, { epoch: 1, now: later, leaseMs: LEASE });
    expect(c2).toMatchObject({ attempt: 2, row: { id: a.messageId, attempted_epoch: 1 } });
    // A settle from the first claim is stale; the current one applies.
    expect(await store.settleThreadPost(IDENTITY, a.messageId, { attempt: 1 }, { kind: 'retry', nextAttemptAt: later.toISOString(), error: null }))
      .toBe('stale');
    const rec = recordView(G1, 1, { clientOpId: a.clientOpId, sender: { kind: 'user', agentId: null }, body: 'a' });
    expect(await store.settleThreadPost(IDENTITY, a.messageId, { attempt: 2 }, { kind: 'posted', record: rec, epoch: 1 })).toBe('applied');
    expect(row(a.messageId)).toMatchObject({ band: 1, seq: 1, post_state: 'posted', next_attempt_at: null });
    // A second settle of the same attempt (a concurrent path) is stale and changes nothing.
    expect(await store.settleThreadPost(IDENTITY, a.messageId, { attempt: 2 }, { kind: 'failed', error: 'x' })).toBe('stale');
    expect((await store.claimThreadPost(IDENTITY, { epoch: 1, now: later, leaseMs: LEASE }))?.row.id).toBe(b.messageId);
  });

  it('a posted answer under an epoch the account has left writes nothing', async () => {
    const a = await store.enqueueThreadPost(IDENTITY, G1, { body: 'a' });
    const c = await store.claimThreadPost(IDENTITY, { epoch: 1, now: now(), leaseMs: LEASE });
    const rec = recordView(G1, 1, { clientOpId: a.clientOpId, sender: { kind: 'user', agentId: null } });
    // An answer naming an epoch that is not the stored one is fenced.
    expect(await store.settleThreadPost(IDENTITY, a.messageId, { attempt: c?.attempt ?? 0 }, { kind: 'posted', record: rec, epoch: 9 })).toBe('fenced');
    expect(row(a.messageId)).toMatchObject({ band: 2, post_state: 'pending' });
    // The new epoch's snapshot already stopped the attempted post (outcome unknown): the old answer is stale.
    await store.applyThreadsSnapshot(IDENTITY, snapshot(2, 1, { threads: [summary(G1), summary(G2)] }), { cursor: cursor(1, 1) });
    expect(await store.settleThreadPost(IDENTITY, a.messageId, { attempt: c?.attempt ?? 0 }, { kind: 'posted', record: rec, epoch: 1 })).toBe('stale');
    expect(row(a.messageId)).toMatchObject({ band: 2, post_state: 'outcome_unknown', record_id: null });
  });

  it('after an epoch change an attempted post becomes outcome_unknown (never re-sent); an untried one is sent', async () => {
    const tried = await store.enqueueThreadPost(IDENTITY, G1, { body: 'tried' });
    await store.claimThreadPost(IDENTITY, { epoch: 1, now: now(), leaseMs: LEASE });
    const untried = await store.enqueueThreadPost(IDENTITY, G2, { body: 'untried' });
    await store.applyThreadsSnapshot(IDENTITY, snapshot(2, 1, { threads: [summary(G1), summary(G2)] }), { cursor: cursor(1, 1) });
    const c = await store.claimThreadPost(IDENTITY, { epoch: 2, now: new Date(now().getTime() + LEASE + 1), leaseMs: LEASE });
    expect(c?.row.id).toBe(untried.messageId);
    expect(c?.row.attempted_epoch).toBe(2);
    expect(row(tried.messageId)).toMatchObject({
      post_state: 'outcome_unknown', last_error: OUTCOME_UNKNOWN_POST_ERROR, next_attempt_at: null, frozen_after_seq: 0,
    });
    // Only the untried post is ever claimed again; the stopped one waits for Resend.
    const again = await store.claimThreadPost(IDENTITY, { epoch: 2, now: new Date(now().getTime() + 10 * LEASE), leaseMs: LEASE });
    expect(again?.row.id).toBe(untried.messageId);
    expect(row(tried.messageId).post_state).toBe('outcome_unknown');
  });

  it('a posted answer that cannot be applied (another clientOpId, a malformed record, a record of another thread) is stale and writes nothing', async () => {
    await history(G2, [5]);
    const a = await store.enqueueThreadPost(IDENTITY, G1, { body: 'a' });
    const c = await store.claimThreadPost(IDENTITY, { epoch: 1, now: now(), leaseMs: LEASE });
    const attempt = c?.attempt ?? 0;
    const before = row(a.messageId);
    expect(before).toMatchObject({ band: 2, post_state: 'pending', post_attempts: 1 });
    const user = { kind: 'user', agentId: null } as const;
    const answers = [
      recordView(G1, 1, { clientOpId: '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f', sender: user }),
      recordView(G1, 1, { clientOpId: a.clientOpId, sender: user, recordId: 'not-a-record-id' }),
      recordView(G1, 0, { clientOpId: a.clientOpId, sender: user }),
      recordView(G1, 5, { clientOpId: a.clientOpId, sender: user }),
    ];
    for (const record of answers) {
      expect(await store.settleThreadPost(IDENTITY, a.messageId, { attempt }, { kind: 'posted', record, epoch: 1 })).toBe('stale');
      expect(row(a.messageId)).toEqual(before);
    }
    expect(raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_thread_messages WHERE thread_id = ?').get(G1)).toEqual({ n: 1 });
    // The claim still holds: the row can still be settled on this attempt, and a well-formed answer applies.
    const good = recordView(G1, 1, { clientOpId: a.clientOpId, sender: user });
    expect(await store.settleThreadPost(IDENTITY, a.messageId, { attempt }, { kind: 'posted', record: good, epoch: 1 })).toBe('applied');
    expect(row(a.messageId)).toMatchObject({ band: 1, seq: 1, post_state: 'posted' });
  });

  it('a claim under an epoch that is not the stored one (or before any snapshot) claims and writes nothing', async () => {
    const tried = await store.enqueueThreadPost(IDENTITY, G1, { body: 'tried' });
    expect(await store.claimThreadPost(IDENTITY, { epoch: 1, now: now(), leaseMs: LEASE })).toMatchObject({ row: { attempted_epoch: 1 } });
    await store.applyThreadsSnapshot(IDENTITY, snapshot(2, 1, { threads: [summary(G1), summary(G2)] }), { cursor: cursor(1, 1) });
    const before = row(tried.messageId);
    // A service still holding epoch 1 after the lease ran out: the attempted post is not re-claimed or re-sent.
    const later = new Date(now().getTime() + LEASE + 1);
    expect(await store.claimThreadPost(IDENTITY, { epoch: 1, now: later, leaseMs: LEASE })).toBeNull();
    expect(row(tried.messageId)).toEqual(before);
    // A future epoch is fenced the same way.
    expect(await store.claimThreadPost(IDENTITY, { epoch: 3, now: later, leaseMs: LEASE })).toBeNull();
    expect(row(tried.messageId)).toEqual(before);
    // Under the stored epoch it becomes outcome_unknown and is never claimed.
    expect(await store.claimThreadPost(IDENTITY, { epoch: 2, now: later, leaseMs: LEASE })).toBeNull();
    expect(row(tried.messageId)).toMatchObject({ post_state: 'outcome_unknown', post_attempts: 1, attempted_epoch: 1 });
    // An account with no snapshot yet claims nothing, whatever epoch it names.
    const other = makeThreadsStore();
    try {
      expect(await other.store.claimThreadPost(IDENTITY, { epoch: 1, now: now(), leaseMs: LEASE })).toBeNull();
    } finally {
      other.raw.close();
    }
  });

  it('a pending post in a deleted thread fails with that reason and keeps its text', async () => {
    const p = await store.enqueueThreadPost(IDENTITY, G2, { body: 'keep me' });
    await store.applyThreadsFeedPage(IDENTITY, { cursor: cursor(1, 2), more: false, rows: [{ type: 'deleted', changeSeq: 2, threadId: G2, opId: null }] },
      { cursor: cursor(1, 1) });
    expect(await store.claimThreadPost(IDENTITY, { epoch: 1, now: now(), leaseMs: LEASE })).toBeNull();
    expect(row(p.messageId)).toMatchObject({ post_state: 'failed', last_error: THREAD_DELETED_POST_ERROR, body: 'keep me' });
  });

  it('a failed post is frozen at the place it had: later records go below it, newer pending posts stay at the bottom', async () => {
    await history(G1, [1, 2, 3]);
    const f = await store.enqueueThreadPost(IDENTITY, G1, { body: 'will fail' });
    const c = await store.claimThreadPost(IDENTITY, { epoch: 1, now: now(), leaseMs: LEASE });
    expect(await store.settleThreadPost(IDENTITY, f.messageId, { attempt: c?.attempt ?? 0 }, { kind: 'failed', error: 'message_too_large' }))
      .toBe('applied');
    expect(row(f.messageId)).toMatchObject({ post_state: 'failed', frozen_after_epoch: 1, frozen_after_seq: 3, band: 2 });
    const p = await store.enqueueThreadPost(IDENTITY, G1, { body: 'pending' });
    await store.applyThreadSyncPage(IDENTITY, G1, {
      threadId: G1, epoch: 1, records: [recordView(G1, 4), recordView(G1, 5)], gaps: [], deliveries: [],
      recordsThroughSeq: 5, deliveriesThrough: 0, head: { epoch: 1, seq: 5 }, deliveriesHead: 0, more: false,
    }, { epoch: 1, afterSeq: 0, deliveriesSince: 0 });
    expect(order(G1)).toEqual([1, 2, 3, f.messageId, 4, 5, p.messageId]);
    const frozenKey = store.getThreadMessagePage(G1, null, 100).rows.find((r) => r.row.id === f.messageId)?.orderKey;
    expect(frozenKey).toBe(threadOrderKey(1, 3, 1, 2));
    // Resend: pending again, same clientOpId, at the bottom (after the newer pending post).
    await store.resendThreadPost(IDENTITY, f.messageId);
    expect(row(f.messageId)).toMatchObject({
      post_state: 'pending', post_attempts: 0, attempted_epoch: null, frozen_after_seq: null, client_op_id: f.clientOpId, last_error: null,
    });
    expect(order(G1)).toEqual([1, 2, 3, 4, 5, p.messageId, f.messageId]);
    await expect(store.resendThreadPost(IDENTITY, f.messageId)).rejects.toBeInstanceOf(InvalidAgentInputError);
  });

  it('the freeze point is the thread head when it is ahead of what this machine holds', async () => {
    await history(G1, [1]);
    await store.applyThreadsFeedPage(IDENTITY, {
      cursor: cursor(1, 2), more: false, rows: [{ type: 'thread', changeSeq: 2, thread: summary(G1, { head: { epoch: 1, seq: 7 } }) }],
    }, { cursor: cursor(1, 1) });
    const f = await store.enqueueThreadPost(IDENTITY, G1, { body: 'x' });
    const c = await store.claimThreadPost(IDENTITY, { epoch: 1, now: now(), leaseMs: LEASE });
    await store.settleThreadPost(IDENTITY, f.messageId, { attempt: c?.attempt ?? 0 }, { kind: 'outcome_unknown', error: null });
    expect(row(f.messageId)).toMatchObject({ post_state: 'outcome_unknown', frozen_after_epoch: 1, frozen_after_seq: 7 });
  });
});

describe('home thread on agent create', () => {
  const CONN: NewConnectionRow = {
    kind: 'bridge', connectorId: 'bridge', connectorVersion: 1, transport: 'relay-mcp', credentialId: null, descriptor: BRIDGE_DESCRIPTOR,
  };

  it('createAgent makes exactly one home thread whose id is the agent id, with the agent as its one member', async () => {
    const { agentId } = await store.createAgent({ agent: { displayName: 'Duet', vendor: 'anthropic-duet' }, connection: CONN, identity: IDENTITY });
    const t = raw.prepare('SELECT * FROM persistent_agent_threads WHERE home_agent_id = ?').all(agentId) as Array<Record<string, unknown>>;
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ id: agentId, is_home: 1, account_id: 'acct-1', origin: IDENTITY.origin, title: null });
    expect(store.listThreadMemberRows([agentId]).map((m) => [m.agent_id, m.joined_seq])).toEqual([[agentId, 0]]);
    const other = await store.createAgent({ agent: { displayName: 'Muse', vendor: 'meta-muse' }, connection: CONN });
    expect(raw.prepare('SELECT account_id, origin FROM persistent_agent_threads WHERE id = ?').get(other.agentId))
      .toEqual({ account_id: null, origin: null });
  });

  it('an aborted create removes the agent and its empty home thread', async () => {
    const { agentId, connectionId } = await store.createAgent({ agent: { displayName: 'Gone', vendor: 'other' }, connection: CONN });
    expect(await store.abortConnectionCreate(connectionId, 'cancelled')).toEqual({ agentDeleted: true });
    expect(raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_threads WHERE id = ?').get(agentId)).toEqual({ n: 0 });
    expect(raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_thread_members WHERE thread_id = ?').get(agentId)).toEqual({ n: 0 });
  });

  it('markThreadOpened sets the mark once', async () => {
    expect(await store.markThreadOpened(G1)).toBe(true);
    expect(await store.markThreadOpened(G1)).toBe(false);
    expect(store.getThreadRow(G1)?.opened_at).toMatch(ISO_RE);
  });
});

describe('getThreadHistoryState', () => {
  it('starts from the head, then pages below the block that reaches the newest seq, and stops at seq 1', async () => {
    expect(store.getThreadHistoryState(G1, 1)).toEqual({ next: null, earlierNotKept: false });
    await store.applyThreadsFeedPage(IDENTITY, {
      cursor: cursor(1, 2), more: false, rows: [{ type: 'thread', changeSeq: 2, thread: summary(G1, { head: { epoch: 1, seq: 30 } }) }],
    }, { cursor: cursor(1, 1) });
    expect(store.getThreadHistoryState(G1, 1)).toEqual({ next: { beforeSeq: null }, earlierNotKept: false });
    await history(G1, [25, 26, 27, 28, 29, 30]);
    await history(G1, [3, 4]);
    expect(store.getThreadHistoryState(G1, 1)).toEqual({ next: { beforeSeq: 25 }, earlierNotKept: false });
    await store.applyThreadHistoryPage(IDENTITY, G1, {
      threadId: G1, epoch: 1, records: [recordView(G1, 24)], gaps: [{ fromSeq: 5, toSeq: 23, reason: 'expired' }], more: true, nextBeforeSeq: 5,
    }, { epoch: 1 });
    expect(store.getThreadHistoryState(G1, 1)).toEqual({ next: { beforeSeq: 3 }, earlierNotKept: true });
    await store.applyThreadHistoryPage(IDENTITY, G1, {
      threadId: G1, epoch: 1, records: [recordView(G1, 1), recordView(G1, 2)], gaps: [], more: false, nextBeforeSeq: null,
    }, { epoch: 1 });
    expect(store.getThreadHistoryState(G1, 1)).toEqual({ next: null, earlierNotKept: true });
  });
});
