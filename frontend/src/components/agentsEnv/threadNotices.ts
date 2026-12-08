/**
 * What the thread view tells the reader about the thread as a whole, in the user's words: paused, signed out,
 * waiting for the switch to agent threads, another account's, deleted, deleting, a clear or delete issued here that
 * has not finished or was refused, archived, or kept after a server restore. Pure; the view renders the result, and the composer is locked while one of them says nothing can be sent.
 */
import type { ThreadStatusT, ThreadSummaryT } from './types';

export interface ThreadNotice {
  /** Stable id (test id suffix). */
  id:
    | 'deleted'
    | 'deleting'
    | 'delete_pending'
    | 'delete_refused'
    | 'other_account'
    | 'not_signed_in'
    | 'paused'
    | 'awaiting_cutover'
    | 'archived'
    | 'not_in_account';
  tone: 'info' | 'warning';
  text: string;
  /** Set when nothing can be sent while this applies: the composer shows this short reason and is disabled. */
  composerLock: string | null;
}

/**
 * Notices in the order they should show (most blocking first). `status` is what the newest page said about this
 * machine's ability to post and sync (null before a page arrived).
 */
export function deriveThreadNotices(
  thread: Pick<ThreadSummaryT, 'archived' | 'deleting' | 'deletedAt' | 'notInAccount' | 'otherAccount'> &
    Partial<Pick<ThreadSummaryT, 'kind' | 'deleteStatus'>>,
  status: ThreadStatusT | null,
): ThreadNotice[] {
  const out: ThreadNotice[] = [];
  if (thread.deletedAt !== null) {
    out.push({ id: 'deleted', tone: 'warning', text: 'This thread was deleted everywhere.', composerLock: 'Thread deleted' });
  } else if (thread.deleting) {
    out.push({ id: 'deleting', tone: 'warning', text: 'Deleting this thread everywhere…', composerLock: 'Deleting thread' });
  } else if (thread.deleteStatus?.state === 'pending') {
    // Issued here and not finished: until cyboflow cloud takes it, the thread is not marked deleting.
    const doing = thread.deleteStatus.action === 'clear' ? 'Clearing this thread on every computer…' : 'Deleting this thread everywhere…';
    const reason = thread.deleteStatus.reason;
    out.push({ id: 'delete_pending', tone: 'info', text: reason === null ? doing : `${doing} ${reason}`, composerLock: null });
  } else if (thread.deleteStatus?.state === 'refused') {
    out.push({
      id: 'delete_refused',
      tone: 'warning',
      text: thread.deleteStatus.action === 'clear'
        ? 'cyboflow cloud refused the clear. Nothing was cleared.'
        : 'cyboflow cloud refused the delete. Nothing was deleted.',
      composerLock: null,
    });
  }
  if (thread.otherAccount || status === 'other_account') {
    out.push({
      id: 'other_account',
      tone: 'warning',
      text: 'This thread belongs to another cyboflow cloud account. You can read it here but not send.',
      composerLock: 'Another account',
    });
  } else if (status === 'not_signed_in') {
    out.push({
      id: 'not_signed_in',
      tone: 'warning',
      text: 'Sign in to cyboflow cloud to send and sync messages. What you write waits here.',
      composerLock: null,
    });
  } else if (status === 'paused') {
    out.push({
      id: 'paused',
      tone: 'warning',
      text: 'Threads are paused. What you write waits here and is sent when they resume.',
      composerLock: null,
    });
  } else if (status === 'awaiting_cutover') {
    out.push({
      id: 'awaiting_cutover',
      tone: 'info',
      text: 'This agent is still switching to agent threads. What you write waits here and is sent once that finishes.',
      composerLock: null,
    });
  }
  if (thread.archived) {
    // A home thread is archived because its agent is: say so in the agent's terms.
    out.push(
      thread.kind === 'home'
        ? { id: 'archived', tone: 'info', text: 'This agent is archived. You can read its messages here.', composerLock: 'Agent archived' }
        : { id: 'archived', tone: 'info', text: 'This thread is archived.', composerLock: 'Thread archived' },
    );
  }
  if (thread.notInAccount) {
    out.push({
      id: 'not_in_account',
      tone: 'info',
      text: 'This thread is no longer in your account after a server restore. It stays here, on this computer only.',
      composerLock: null,
    });
  }
  return out;
}

/** Notices that only inform: the thread can still be posted to and synced while they show. */
export const INFORMATIONAL_NOTICE_IDS: ReadonlySet<ThreadNotice['id']> = new Set(['not_in_account', 'delete_pending', 'delete_refused']);

/** The composer's lock reason: the first notice that blocks sending, else null. */
export function composerLockReason(notices: readonly ThreadNotice[]): string | null {
  return notices.find((n) => n.composerLock !== null)?.composerLock ?? null;
}
