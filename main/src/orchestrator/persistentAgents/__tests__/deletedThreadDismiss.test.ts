/**
 * A thread deleted everywhere while this machine held an unsent post in it stays listed, read-only, with that post
 * and its reason, until the user dismisses it (store/threadReads.ts listVisibleThreadRows, store/threadWrites.ts
 * dismissDeletedThread).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import type { PersistentAgentStore } from '../persistentAgentStore';
import { ISO_RE, allTimestampValues } from '../../../services/persistentAgents/__tests__/fakeConnector';
import { IDENTITY, cursor, groupId, makeThreadsStore, snapshot, summary } from './threadWireFixtures';

let raw: Database.Database;
let store: PersistentAgentStore;
const G1 = groupId(1);
const G2 = groupId(2);
const NOW = '2026-12-02T12:00:00.000Z';

beforeEach(async () => {
  ({ raw, store } = makeThreadsStore());
  await store.applyThreadsSnapshot(IDENTITY, snapshot(1, 1, { threads: [summary(G1), summary(G2)] }), { cursor: null });
});

afterEach(() => {
  for (const v of allTimestampValues(raw)) expect(v.value, `${v.table}.${v.column}`).toMatch(ISO_RE);
  raw.close();
});

function failedPost(id: string, threadId: string): void {
  raw.prepare(
    `INSERT INTO persistent_agent_thread_messages (id, thread_id, account_id, origin, band, order_key, client_op_id,
       record_kind, sender_kind, body, post_state, last_error, created_at, updated_at)
     VALUES (?, ?, ?, ?, 2, 1, ?, 'message', 'user', 'my unsent words', 'failed', 'This thread was deleted on another computer.', ?, ?)`,
  ).run(id, threadId, IDENTITY.accountId, IDENTITY.origin, `op-${id}`, NOW, NOW);
}

const listed = (): string[] => store.listVisibleThreadRows().map((t) => t.id).sort();

describe('a thread deleted everywhere with an unsent post', () => {
  it('stays listed with the post and its reason, and leaves the list once dismissed', async () => {
    failedPost('p1', G1);
    await store.applyThreadsFeedPage(IDENTITY, {
      cursor: cursor(1, 3), more: false,
      rows: [{ type: 'deleted', changeSeq: 2, threadId: G1, opId: null }, { type: 'deleted', changeSeq: 3, threadId: G2, opId: null }],
    }, { cursor: cursor(1, 1) });
    // G2 held nothing of this machine's own: gone from the list. G1 holds the unsent post: listed, deleted.
    expect(listed()).toEqual([G1]);
    expect(store.getThreadRow(G1)?.deleted_at).toMatch(ISO_RE);
    expect(raw.prepare('SELECT body, last_error FROM persistent_agent_thread_messages WHERE id = ?').get('p1'))
      .toEqual({ body: 'my unsent words', last_error: 'This thread was deleted on another computer.' });

    expect(await store.dismissDeletedThread(G1)).toBe(true);
    expect(listed()).toEqual([]);
    expect(raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_thread_messages WHERE thread_id = ?').get(G1)).toEqual({ n: 0 });
    // The row stays deleted (a delete this machine still owes keeps it so).
    expect(store.getThreadRow(G1)?.deleted_at).toMatch(ISO_RE);
  });

  it('a thread that is not deleted cannot be dismissed', async () => {
    failedPost('p2', G1);
    expect(await store.dismissDeletedThread(G1)).toBe(false);
    expect(raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_thread_messages WHERE thread_id = ?').get(G1)).toEqual({ n: 1 });
  });
});
