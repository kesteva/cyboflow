/**
 * This machine's own posts: a pending row (band 2) first, then the idempotent POST, then the row is promoted
 * in place to the record the relay sequenced (same row id).
 *
 * - A post carries its clientOpId (unique per account; a re-posted pre-thread send keeps its old envelope id)
 *   and the account and origin it was written under: it is only ever claimed under that account.
 * - Posts of one thread leave in insert order: a later post waits while an earlier one is still pending.
 * - A post to a home thread waits while the agent's current connection is not bound to agent threads yet
 *   (design 8: the user's posts to that agent stay pending until the cut-over of its connection).
 * - A pending post records the account epoch of its FIRST attempt. After an epoch change (a server restore)
 *   an attempted post is never re-sent on its own: it becomes outcome_unknown and waits for Resend.
 * - A post that stops (failed for good, or outcome unknown) keeps its text and its reason and is frozen at
 *   the place it had in the thread (frozen_after_*: right after the newest sequenced position then), so later
 *   records do not push it to the bottom. Resend makes it pending again, at the bottom.
 * - A claim is a lease (next_attempt_at) plus an attempt number; a settle is compare-and-set on that number.
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline).
 */
import {
  THREAD_LINKS_MAX,
  THREAD_MESSAGE_MAX_BYTES,
  comparePositions,
  isAgentId,
  isClientOpId,
  threadMessageBytes,
  type ThreadPosition,
  type ThreadPostState,
  type ThreadRecordView,
} from '../../../../../shared/types/relayProtocol';
import { THREAD_BAND_PENDING, THREAD_BAND_SEQUENCED } from '../../../../../shared/types/persistentAgents';
import { InvalidAgentInputError, ThreadNotWritableError } from '../errors';
import type { ThreadMessageRow, ThreadRow, ThreadsIdentity } from '../rows';
import { cut, isValidLink } from './sanitize';
import { MAX_ERROR_CHARS, THREADS_QUEUE, type StoreCore } from './storeCore';
import { ThreadTouches, applyRecordInTxn, stampedFor } from './threadApply';
import { HOME_THREAD_HELD_UNTIL_BOUND_SQL, getFeedStateRow, getThreadMessageRow, getThreadRow } from './threadReads';

export const THREAD_DELETED_POST_ERROR = 'The thread was deleted before this message was sent.';
export const OUTCOME_UNKNOWN_POST_ERROR = 'Not confirmed before a server restore. Resend it if it is missing.';

export interface NewPostInput {
  body: string;
  links?: readonly string[];
  /** Agent ids of the members this post addresses (none = everyone). */
  mentions?: readonly string[];
  /** Reuse an id (a re-posted pre-thread send keeps its envelope id); minted when absent. */
  clientOpId?: string;
}

export interface ClaimedPost {
  row: ThreadMessageRow;
  /** Pass back to settlePost: the settle applies only while the row is still on this attempt. */
  attempt: number;
}

export type SettlePostOutcome =
  /** The relay answered with the record (epoch = the account epoch the request was made under). */
  | { kind: 'posted'; record: ThreadRecordView; epoch: number }
  | { kind: 'retry'; nextAttemptAt: string; error: string | null }
  | { kind: 'failed'; error: string }
  | { kind: 'outcome_unknown'; error: string | null }
  /**
   * The relay took this clientOpId earlier but no longer holds the record (cleared, expired or erased before this
   * machine heard the answer): the post was sent. It stays here as posted, frozen where it was, never re-sent.
   */
  | { kind: 'accepted_unheld' };

/**
 * applied; fenced = the epoch moved; stale = nothing was written: the row moved on (another settle, a sync
 * promoted it, a Resend), or a posted answer could not be applied to it (it names another clientOpId, or its
 * record is malformed or belongs to another thread). In that second case the row stays pending under its
 * lease: thread sync promotes it on its clientOpId, or the next attempt re-posts it (the relay answers a
 * repeat with the original record).
 */
export type SettlePostResult = 'applied' | 'stale' | 'fenced';

function writableReason(thread: ThreadRow | null, identity: ThreadsIdentity): ThreadNotWritableError | null {
  if (!thread) return new ThreadNotWritableError('not_found');
  if (!stampedFor(thread, identity) && !(thread.account_id === null && thread.origin === null)) {
    return new ThreadNotWritableError('other_account');
  }
  if (thread.deleted_at !== null) return new ThreadNotWritableError('deleted');
  if (thread.deleting === 1) return new ThreadNotWritableError('deleting');
  if (thread.archived === 1) return new ThreadNotWritableError('archived');
  if (thread.not_in_account === 1) return new ThreadNotWritableError('not_in_account');
  return null;
}

function nextInsertOrder(core: StoreCore, threadId: string): number {
  const r = core.stmt(
    `SELECT COALESCE(MAX(order_key), 0) AS n FROM persistent_agent_thread_messages WHERE thread_id = ? AND band = ${THREAD_BAND_PENDING}`,
  ).get(threadId) as { n: number };
  return r.n + 1;
}

/**
 * Where a stopping post is frozen: the later, in display order, of the thread's head and the newest
 * sequenced record held here. (0, 0) for a thread with nothing yet (it then sorts before seq 1).
 */
function freezePoint(core: StoreCore, thread: ThreadRow): ThreadPosition {
  const held = core.stmt(
    `SELECT epoch, seq FROM persistent_agent_thread_messages
      WHERE thread_id = ? AND band = ${THREAD_BAND_SEQUENCED} AND seq IS NOT NULL AND epoch IS NOT NULL
      ORDER BY seq DESC, epoch DESC LIMIT 1`,
  ).get(thread.id) as ThreadPosition | undefined;
  const head = thread.head_epoch !== null && thread.head_seq !== null ? { epoch: thread.head_epoch, seq: thread.head_seq } : null;
  const candidates = [held, head].filter((p): p is ThreadPosition => p !== undefined && p !== null);
  if (candidates.length === 0) return { epoch: 0, seq: 0 };
  return candidates.reduce((x, y) => (comparePositions(x, y) >= 0 ? x : y));
}

/** Stop a pending post: failed or outcome_unknown, frozen where it was. Runs INSIDE a transaction. */
function freezePostInTxn(
  core: StoreCore, row: ThreadMessageRow, state: Extract<ThreadPostState, 'failed' | 'outcome_unknown' | 'posted'>,
  error: string | null, now: string,
): boolean {
  const thread = getThreadRow(core, row.thread_id);
  if (!thread) return false;
  const at = freezePoint(core, thread);
  return core.stmt(
    `UPDATE persistent_agent_thread_messages
        SET post_state = ?, last_error = ?, next_attempt_at = NULL, frozen_after_epoch = ?, frozen_after_seq = ?, updated_at = ?
      WHERE id = ? AND band = ${THREAD_BAND_PENDING} AND post_state = 'pending'`,
  ).run(state, cut(error, MAX_ERROR_CHARS), at.epoch, at.seq, now, row.id).changes === 1;
}

/**
 * Posts of this account first attempted under another account epoch than `epoch` (a server restore happened
 * since): outcome_unknown, frozen where they were, never re-sent on their own. Runs INSIDE a transaction;
 * returns the stopped rows (their threads are touched).
 */
export function stopAttemptedPostsInTxn(
  core: StoreCore, identity: ThreadsIdentity, epoch: number, now: string, touches: ThreadTouches,
): string[] {
  const stale = core.stmt(
    `SELECT * FROM persistent_agent_thread_messages
      WHERE account_id = ? AND origin = ? AND band = ${THREAD_BAND_PENDING} AND post_state = 'pending'
        AND attempted_epoch IS NOT NULL AND attempted_epoch != ?`,
  ).all(identity.accountId, identity.origin, epoch) as ThreadMessageRow[];
  const ids: string[] = [];
  for (const r of stale) {
    if (!freezePostInTxn(core, r, 'outcome_unknown', OUTCOME_UNKNOWN_POST_ERROR, now)) continue;
    ids.push(r.id);
    touches.touch({ id: r.thread_id, home_agent_id: getThreadRow(core, r.thread_id)?.home_agent_id ?? null }, [r.id]);
  }
  return ids;
}

function validatePost(input: NewPostInput): { links: string[]; mentions: string[] } {
  if (typeof input.body !== 'string' || input.body.trim() === '') {
    throw new InvalidAgentInputError('Type a message first.', { field: 'text' });
  }
  const links = [...(input.links ?? [])];
  if (links.length > THREAD_LINKS_MAX || !links.every(isValidLink)) {
    throw new InvalidAgentInputError('One of the links is not a valid web address.', { field: 'text' });
  }
  if (threadMessageBytes(input.body, links) > THREAD_MESSAGE_MAX_BYTES) {
    throw new InvalidAgentInputError('This message is too long.', { field: 'text', reason: 'too_large' });
  }
  const mentions = [...new Set(input.mentions ?? [])];
  if (!mentions.every(isAgentId)) throw new InvalidAgentInputError('Unknown agent mentioned.', { field: 'text' });
  if (input.clientOpId !== undefined && !isClientOpId(input.clientOpId)) {
    throw new InvalidAgentInputError('Invalid message id.');
  }
  return { links, mentions };
}

/**
 * A pending post at the bottom of its thread (insert order). Refused (ThreadNotWritableError) when the thread
 * is unknown, another account's, deleted or being deleted, archived, or no longer in the account. A repeat
 * with the same clientOpId returns the existing row.
 */
export async function enqueuePost(
  core: StoreCore, identity: ThreadsIdentity, threadId: string, input: NewPostInput,
): Promise<{ messageId: string; clientOpId: string }> {
  const { links, mentions } = validatePost(input);
  return core.write(THREADS_QUEUE, () => {
    const thread = getThreadRow(core, threadId);
    const refusal = writableReason(thread, identity);
    if (refusal || !thread) throw refusal ?? new ThreadNotWritableError('not_found');
    const clientOpId = input.clientOpId ?? core.newId();
    if (!isClientOpId(clientOpId)) throw new Error('minted client op id does not satisfy the protocol pattern');
    const existing = core.stmt('SELECT id FROM persistent_agent_thread_messages WHERE thread_id = ? AND client_op_id = ?')
      .get(threadId, clientOpId) as { id: string } | undefined;
    if (existing) return { result: { messageId: existing.id, clientOpId }, emits: [] };
    const now = core.iso();
    const id = core.newId();
    core.stmt(
      `INSERT INTO persistent_agent_thread_messages
         (id, thread_id, account_id, origin, band, order_key, client_op_id, record_kind, sender_kind, addressed_all,
          addressed_json, mentions_json, body, links_json, post_state, post_attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, ${THREAD_BAND_PENDING}, ?, ?, 'message', 'user', ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
    ).run(
      id, threadId, identity.accountId, identity.origin, nextInsertOrder(core, threadId), clientOpId,
      mentions.length === 0 ? 1 : 0, JSON.stringify(mentions), JSON.stringify(mentions), input.body,
      JSON.stringify(links), now, now,
    );
    const touches = new ThreadTouches();
    touches.touch(thread, [id]);
    return { result: { messageId: id, clientOpId }, emits: touches.emits() };
  });
}

/**
 * Claim the next post to send under `identity` at account epoch `epoch`, as a lease of `leaseMs`. Fenced on
 * the stored account epoch: with no feed state for the account yet, or when `epoch` is not the stored one (a
 * caller holding an epoch from before a snapshot), nothing is written and nothing is claimed, so an attempted
 * post can never be re-sent across an epoch change on a stale epoch. Otherwise, first, in the same
 * transaction: attempted posts from another epoch become outcome_unknown, and pending posts in a deleted
 * thread fail with that reason (both frozen where they were).
 */
export function claimPost(
  core: StoreCore, identity: ThreadsIdentity, opts: { epoch: number; now: Date; leaseMs: number },
): Promise<ClaimedPost | null> {
  return core.write<ClaimedPost | null>(THREADS_QUEUE, () => {
    const fs = getFeedStateRow(core, identity);
    if (!fs || fs.epoch !== opts.epoch) return { result: null, emits: [] };
    const now = core.iso();
    const nowIso = opts.now.toISOString();
    const touches = new ThreadTouches();
    stopAttemptedPostsInTxn(core, identity, opts.epoch, now, touches);
    const stopped = (r: ThreadMessageRow): void => {
      touches.touch({ id: r.thread_id, home_agent_id: getThreadRow(core, r.thread_id)?.home_agent_id ?? null }, [r.id]);
    };
    const orphaned = core.stmt(
      `SELECT m.* FROM persistent_agent_thread_messages m JOIN persistent_agent_threads t ON t.id = m.thread_id
        WHERE m.account_id = ? AND m.origin = ? AND m.band = ${THREAD_BAND_PENDING} AND m.post_state = 'pending'
          AND t.deleted_at IS NOT NULL`,
    ).all(identity.accountId, identity.origin) as ThreadMessageRow[];
    for (const r of orphaned) {
      if (freezePostInTxn(core, r, 'failed', THREAD_DELETED_POST_ERROR, now)) stopped(r);
    }
    const next = core.stmt(
      `SELECT m.* FROM persistent_agent_thread_messages m JOIN persistent_agent_threads t ON t.id = m.thread_id
        WHERE m.account_id = ? AND m.origin = ? AND m.band = ${THREAD_BAND_PENDING} AND m.post_state = 'pending'
          AND (m.next_attempt_at IS NULL OR m.next_attempt_at <= ?)
          AND t.deleted_at IS NULL AND t.deleting = 0
          AND NOT ${HOME_THREAD_HELD_UNTIL_BOUND_SQL}
          AND NOT EXISTS (SELECT 1 FROM persistent_agent_thread_messages e
                           WHERE e.thread_id = m.thread_id AND e.band = ${THREAD_BAND_PENDING}
                             AND e.post_state = 'pending' AND e.order_key < m.order_key)
        ORDER BY m.rowid LIMIT 1`,
    ).get(identity.accountId, identity.origin, nowIso) as ThreadMessageRow | undefined;
    if (!next) return { result: null, emits: touches.emits() };
    const attempt = next.post_attempts + 1;
    const lease = new Date(opts.now.getTime() + Math.max(0, opts.leaseMs)).toISOString();
    const claimed = core.stmt(
      `UPDATE persistent_agent_thread_messages
          SET post_attempts = ?, attempted_epoch = COALESCE(attempted_epoch, ?), next_attempt_at = ?, updated_at = ?
        WHERE id = ? AND post_state = 'pending' AND post_attempts = ?`,
    ).run(attempt, opts.epoch, lease, now, next.id, next.post_attempts).changes === 1;
    const row = claimed ? getThreadMessageRow(core, next.id) : null;
    return { result: row ? { row, attempt } : null, emits: touches.emits() };
  });
}

/** Settle a claimed post (compare-and-set on its attempt). See SettlePostOutcome. */
export function settlePost(
  core: StoreCore, identity: ThreadsIdentity, messageId: string, claim: { attempt: number }, outcome: SettlePostOutcome,
): Promise<SettlePostResult> {
  return core.write<SettlePostResult>(THREADS_QUEUE, () => {
    const row = getThreadMessageRow(core, messageId);
    if (!row || row.band !== THREAD_BAND_PENDING || row.post_state !== 'pending' || row.post_attempts !== claim.attempt
      || row.account_id !== identity.accountId || row.origin !== identity.origin) {
      return { result: 'stale', emits: [] };
    }
    const thread = getThreadRow(core, row.thread_id);
    if (!thread) return { result: 'stale', emits: [] };
    const now = core.iso();
    const touches = new ThreadTouches();
    switch (outcome.kind) {
      case 'posted': {
        const fs = getFeedStateRow(core, identity);
        if (!fs || fs.epoch !== outcome.epoch) return { result: 'fenced', emits: [] };
        if (outcome.record.clientOpId !== row.client_op_id) {
          core.logger?.warn('[persistent-agents] a post answer named another clientOpId; left for thread sync');
          return { result: 'stale', emits: [] };
        }
        const r = applyRecordInTxn(core, identity, thread, outcome.record, now);
        if (r.kind === 'skipped') {
          core.logger?.warn('[persistent-agents] a post answer carried a record that could not be applied; left for thread sync');
          return { result: 'stale', emits: [] };
        }
        touches.touch(thread, [messageId, ...r.removedIds]);
        break;
      }
      case 'retry':
        core.stmt(
          `UPDATE persistent_agent_thread_messages SET next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?`,
        ).run(outcome.nextAttemptAt, cut(outcome.error, MAX_ERROR_CHARS), now, messageId);
        touches.touch(thread, [messageId]);
        break;
      case 'failed':
      case 'outcome_unknown':
        freezePostInTxn(core, row, outcome.kind, outcome.error, now);
        touches.touch(thread, [messageId]);
        break;
      case 'accepted_unheld':
        freezePostInTxn(core, row, 'posted', null, now);
        touches.touch(thread, [messageId]);
        break;
    }
    return { result: 'applied', emits: touches.emits() };
  });
}

/**
 * Resend a stopped post (failed or outcome_unknown): pending again with the same clientOpId (the relay answers
 * a repeat with the original record), at the bottom of its thread, attempt count and epoch cleared.
 */
export function resendPost(core: StoreCore, identity: ThreadsIdentity, messageId: string): Promise<void> {
  return core.write(THREADS_QUEUE, () => {
    const row = getThreadMessageRow(core, messageId);
    if (!row || row.band !== THREAD_BAND_PENDING || (row.post_state !== 'failed' && row.post_state !== 'outcome_unknown')) {
      throw new InvalidAgentInputError('Only a message that was not sent can be resent.');
    }
    if (row.account_id !== identity.accountId || row.origin !== identity.origin) throw new ThreadNotWritableError('other_account');
    const thread = getThreadRow(core, row.thread_id);
    const refusal = writableReason(thread, identity);
    if (refusal || !thread) throw refusal ?? new ThreadNotWritableError('not_found');
    const now = core.iso();
    core.stmt(
      `UPDATE persistent_agent_thread_messages
          SET post_state = 'pending', order_key = ?, post_attempts = 0, attempted_epoch = NULL, next_attempt_at = NULL,
              last_error = NULL, frozen_after_epoch = NULL, frozen_after_seq = NULL, updated_at = ?
        WHERE id = ?`,
    ).run(nextInsertOrder(core, row.thread_id), now, messageId);
    const touches = new ThreadTouches();
    touches.touch(thread, [messageId]);
    return { result: undefined, emits: touches.emits() };
  });
}
