import { describe, it, expect } from 'vitest';
import { INFORMATIONAL_NOTICE_IDS, composerLockReason, deriveThreadNotices } from '../threadNotices';
import { makeThread } from './fixtures';

const ids = (t: Partial<ReturnType<typeof makeThread>>, status: Parameters<typeof deriveThreadNotices>[1]): string[] =>
  deriveThreadNotices(makeThread(t), status).map((n) => n.id);

describe('deriveThreadNotices', () => {
  it('says nothing about a thread that is ready, and something once it is not', () => {
    expect(ids({}, 'ready')).toEqual([]);
    expect(ids({}, null)).toEqual([]);
    expect(ids({}, 'paused')).toEqual(['paused']);
  });

  it('names each state: paused, signed out, another account (summary or page), deleted, deleting, archived, not in account', () => {
    expect(ids({}, 'paused')).toEqual(['paused']);
    expect(ids({}, 'not_signed_in')).toEqual(['not_signed_in']);
    expect(ids({}, 'other_account')).toEqual(['other_account']);
    expect(ids({ otherAccount: true }, 'ready')).toEqual(['other_account']);
    expect(ids({ deletedAt: '2026-12-01T10:00:00.000Z' }, 'ready')).toEqual(['deleted']);
    expect(ids({ deleting: true }, 'ready')).toEqual(['deleting']);
    expect(ids({ archived: true }, 'ready')).toEqual(['archived']);
    expect(ids({ notInAccount: true }, 'ready')).toEqual(['not_in_account']);
    expect(ids({}, 'awaiting_cutover')).toEqual(['awaiting_cutover']);
  });

  it('a clear or delete issued here that has not finished says so, with why when a try failed; a refused one says nothing was deleted', () => {
    const notice = (deleteStatus: ReturnType<typeof makeThread>['deleteStatus'], over: Partial<ReturnType<typeof makeThread>> = {}) =>
      deriveThreadNotices(makeThread({ ...over, deleteStatus }), 'ready');
    expect(notice({ action: 'clear', state: 'pending', reason: null })).toEqual([
      { id: 'delete_pending', tone: 'info', text: 'Clearing this thread on every computer…', composerLock: null },
    ]);
    expect(notice({ action: 'delete', state: 'pending', reason: 'It has not reached cyboflow cloud yet. It is tried again.' }, { kind: 'group' })).toEqual([
      {
        id: 'delete_pending', tone: 'info', composerLock: null,
        text: 'Deleting this thread everywhere… It has not reached cyboflow cloud yet. It is tried again.',
      },
    ]);
    expect(notice({ action: 'clear', state: 'refused', reason: 'cyboflow cloud refused it. Nothing was deleted.' })).toEqual([
      { id: 'delete_refused', tone: 'warning', text: 'cyboflow cloud refused the clear. Nothing was cleared.', composerLock: null },
    ]);
    expect(notice({ action: 'delete', state: 'refused', reason: null }, { kind: 'group' })[0].text).toBe(
      'cyboflow cloud refused the delete. Nothing was deleted.',
    );
    // Once cyboflow cloud took a delete the thread reads as deleting; when the feed reports it done, nothing is left.
    expect(notice({ action: 'delete', state: 'pending', reason: null }, { kind: 'group', deleting: true }).map((n) => n.id)).toEqual(['deleting']);
    expect(notice(null)).toEqual([]);
    expect(INFORMATIONAL_NOTICE_IDS.has('delete_pending') && INFORMATIONAL_NOTICE_IDS.has('delete_refused')).toBe(true);
  });

  it('shows deleted rather than deleting once the delete finished, and another account instead of a paused or signed-out line', () => {
    expect(ids({ deletedAt: '2026-12-01T10:00:00.000Z', deleting: true }, 'ready')).toEqual(['deleted']);
    expect(ids({ otherAccount: true }, 'paused')).toEqual(['other_account']);
  });

  it('locks the composer only where nothing can be sent', () => {
    const lock = (t: Partial<ReturnType<typeof makeThread>>, s: Parameters<typeof deriveThreadNotices>[1]): string | null =>
      composerLockReason(deriveThreadNotices(makeThread(t), s));
    expect(lock({}, 'paused')).toBeNull();
    expect(lock({}, 'not_signed_in')).toBeNull();
    expect(lock({}, 'awaiting_cutover')).toBeNull();
    expect(lock({ notInAccount: true }, 'ready')).toBeNull();
    expect(lock({ otherAccount: true }, 'ready')).toBe('Another account');
    expect(lock({ deletedAt: '2026-12-01T10:00:00.000Z' }, 'ready')).toBe('Thread deleted');
    expect(lock({ deleting: true }, 'ready')).toBe('Deleting thread');
    expect(lock({ archived: true }, 'ready')).toBe('Agent archived');
    expect(lock({ archived: true, kind: 'group', homeAgentId: null }, 'ready')).toBe('Thread archived');
  });

  it("a home thread is archived with its agent, and says so in the agent's terms", () => {
    const [home] = deriveThreadNotices(makeThread({ archived: true }), 'ready');
    expect(home.text).toBe('This agent is archived. You can read its messages here.');
    const [group] = deriveThreadNotices(makeThread({ archived: true, kind: 'group', homeAgentId: null }), 'ready');
    expect(group.text).toBe('This thread is archived.');
  });

  it('uses plain wording with no implementation terms', () => {
    const all = [
      ...deriveThreadNotices(makeThread({ archived: true, notInAccount: true, deleting: true }), 'paused'),
      ...deriveThreadNotices(makeThread({ deletedAt: '2026-12-01T10:00:00.000Z', otherAccount: true }), 'ready'),
      ...deriveThreadNotices(makeThread(), 'not_signed_in'),
      ...deriveThreadNotices(makeThread(), 'awaiting_cutover'),
      ...deriveThreadNotices(makeThread({ deleteStatus: { action: 'clear', state: 'pending', reason: null } }), 'ready'),
      ...deriveThreadNotices(makeThread({ deleteStatus: { action: 'delete', state: 'refused', reason: null } }), 'ready'),
    ];
    // Every kind of notice is checked, so the loop below cannot pass on an empty list.
    expect(new Set(all.map((n) => n.id))).toEqual(new Set([
      'deleting', 'paused', 'archived', 'not_in_account', 'deleted', 'other_account', 'not_signed_in', 'awaiting_cutover',
      'delete_pending', 'delete_refused',
    ]));
    for (const n of all) expect(n.text).not.toMatch(/relay|durable|epoch|seq|outbox/i);
  });
});
