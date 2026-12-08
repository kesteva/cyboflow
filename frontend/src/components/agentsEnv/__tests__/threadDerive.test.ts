import { describe, it, expect } from 'vitest';
import {
  THREAD_BAND_LEGACY,
  THREAD_BAND_PENDING,
  THREAD_BAND_SEQUENCED,
  THREAD_DELIVERY_STATES,
  THREAD_SKIP_REASONS,
} from '../../../../../shared/types/persistentAgents';
import {
  deriveDeliveryLabel,
  deriveMessageMarkers,
  deriveMessageReceipt,
  deriveReceiptSummary,
  formatExpiresIn,
  isNotShared,
  sortThreadsByRecency,
  systemNoteText,
  unreadBadgeText,
} from '../threadDerive';
import { makeDelivery, makeMessage, makeThread, makeUserPost } from './fixtures';

const NOW = new Date('2026-10-07T12:00:00Z');
const ctx = { connectionState: 'verified' as const, threadStatus: null, now: NOW };

describe('deriveDeliveryLabel', () => {
  it('labels every delivery state with non-empty text and skipped reasons with their own', () => {
    for (const state of THREAD_DELIVERY_STATES) {
      expect(deriveDeliveryLabel(makeDelivery({ state }), 'verified').label, state).not.toBe('');
    }
    const seen = new Set<string>();
    for (const reason of THREAD_SKIP_REASONS) {
      seen.add(deriveDeliveryLabel(makeDelivery({ state: 'skipped', reason }), 'verified').label);
    }
    expect(seen.size).toBe(THREAD_SKIP_REASONS.length);
  });

  it('uses the pre-thread wording where a state existed', () => {
    const label = (state: (typeof THREAD_DELIVERY_STATES)[number]): string =>
      deriveDeliveryLabel(makeDelivery({ state }), 'verified').label;
    expect(label('on_bridge')).toBe('On the bridge');
    expect(label('picked_up')).toBe('Picked up');
    expect(label('accepted')).toBe('Accepted');
    expect(label('declined')).toBe('Declined');
  });

  it('a queued delivery waits on a revoked or unauthorised connection', () => {
    const q = makeDelivery({ state: 'queued' });
    expect(deriveDeliveryLabel(q, 'revoked').label).toBe('Waiting · agent disconnected');
    expect(deriveDeliveryLabel(q, 'auth_failed').label).toBe('Waiting · reconnect to send');
    expect(deriveDeliveryLabel(q, null).label).toBe('Queued');
  });

  it('a skipped delivery without a reason still says skipped', () => {
    expect(deriveDeliveryLabel(makeDelivery({ state: 'skipped', reason: null }), null).label).toBe('Skipped');
  });
});

describe('deriveMessageReceipt', () => {
  it('has no receipt for anything but the user\'s own post', () => {
    expect(deriveMessageReceipt(makeMessage(), ctx).label).toBe('');
  });

  it('keeps the old send label for a pre-cut-over row', () => {
    const m = makeUserPost({ band: THREAD_BAND_LEGACY, postState: null, sendState: 'on_bridge', deliveries: [] });
    expect(deriveMessageReceipt(m, ctx).label).toBe('On the bridge');
  });

  it('pending reads Sending…; failed Not sent with its reason; outcome unknown can be resent', () => {
    const pending = makeUserPost({ band: THREAD_BAND_PENDING, postState: 'pending', deliveries: [] });
    expect(deriveMessageReceipt(pending, ctx)).toMatchObject({ label: 'Sending…', canResend: false });
    const failed = makeUserPost({ postState: 'failed', lastError: 'Too long', deliveries: [] });
    expect(deriveMessageReceipt(failed, ctx)).toMatchObject({ label: 'Not sent', detail: 'Too long', canResend: true, tone: 'error' });
    const unknown = makeUserPost({ postState: 'outcome_unknown', deliveries: [] });
    expect(deriveMessageReceipt(unknown, ctx)).toMatchObject({ label: 'Outcome unknown', canResend: true });
  });

  it('a pending post says why it waits: threads paused, or the agent not switched to agent threads yet', () => {
    const pending = makeUserPost({ band: THREAD_BAND_PENDING, postState: 'pending', deliveries: [] });
    expect(deriveMessageReceipt(pending, { ...ctx, threadStatus: 'paused' }).label).toBe('Waiting · threads paused');
    expect(deriveMessageReceipt(pending, { ...ctx, threadStatus: 'awaiting_cutover' }))
      .toMatchObject({ label: 'Waiting · finishing the switch to agent threads', tone: 'warning', canResend: false });
  });

  it('a post the server took earlier but no longer holds (posted, no record) reads Sent, with no Resend', () => {
    const m = makeUserPost({ band: THREAD_BAND_PENDING, postState: 'posted', deliveries: [] });
    expect(deriveMessageReceipt(m, ctx)).toMatchObject({ label: 'Sent', canResend: false, tone: 'success' });
  });

  it('a pending post whose sequenced copy has a delivery still reads from its post state first', () => {
    const m = makeUserPost({ postState: 'pending', band: THREAD_BAND_PENDING, deliveries: [makeDelivery({ state: 'picked_up' })] });
    expect(deriveMessageReceipt(m, ctx).label).toBe('Sending…');
  });

  it('a single delivery decides a posted record; several use the receipt; all skipped reads Skipped', () => {
    const one = makeUserPost({ deliveries: [makeDelivery({ state: 'accepted' })] });
    expect(deriveMessageReceipt(one, ctx).label).toBe('Accepted');
    const many = makeUserPost({
      deliveries: [makeDelivery({ state: 'picked_up' }), makeDelivery({ agentId: 'a2', state: 'picked_up' })],
      receipt: { pickedUp: 2, of: 2, skipped: 0 },
    });
    expect(deriveMessageReceipt(many, ctx)).toMatchObject({ label: 'Picked up by 2 of 2', tone: 'success' });
    const none = makeUserPost({
      deliveries: [makeDelivery({ state: 'skipped', reason: 'removed' }), makeDelivery({ agentId: 'a2', state: 'skipped', reason: 'removed' })],
      receipt: { pickedUp: 0, of: 0, skipped: 2 },
    });
    expect(deriveMessageReceipt(none, ctx).label).toBe('Skipped');
  });

  it('never says read, seen or delivered', () => {
    for (const state of THREAD_DELIVERY_STATES) {
      const r = deriveMessageReceipt(makeUserPost({ deliveries: [makeDelivery({ state, reason: state === 'skipped' ? 'rejected' : null })] }), ctx);
      expect(r.label).not.toMatch(/\b(read|seen|delivered)\b/i);
    }
  });
});

describe('deriveReceiptSummary', () => {
  it('counts the members the message was handed to: two of three picked up', () => {
    const s = deriveReceiptSummary([
      makeDelivery({ agentId: 'a1', state: 'picked_up' }),
      makeDelivery({ agentId: 'a2', state: 'accepted' }),
      makeDelivery({ agentId: 'a3', state: 'queued' }),
    ]);
    expect(s.text).toBe('Picked up by 2 of 3');
    expect(s.tone).toBe('neutral');
    expect(s.rows.map((r) => r.agentId)).toEqual(['a1', 'a2', 'a3']);
    expect(s.rows[2]).toMatchObject({ label: 'Queued', tone: 'neutral' });
  });

  it('accepted and declined count as picked up; everyone picked up is success', () => {
    expect(deriveReceiptSummary([makeDelivery({ state: 'declined' }), makeDelivery({ agentId: 'a2', state: 'picked_up' })])).toMatchObject({
      text: 'Picked up by 2 of 2',
      tone: 'success',
    });
  });

  it('leaves skipped members out of the count, says so once, and still gives them a row', () => {
    const s = deriveReceiptSummary([
      makeDelivery({ agentId: 'a1', state: 'picked_up' }),
      makeDelivery({ agentId: 'a2', state: 'skipped', reason: 'archived' }),
      makeDelivery({ agentId: 'a3', state: 'skipped', reason: 'removed' }),
    ]);
    expect(s.text).toBe('Picked up by 1 of 1 · 2 skipped');
    expect(s.tone).toBe('success');
    expect(s.rows).toHaveLength(3);
    expect(s.rows[1].label).toBe('Skipped · agent archived');
  });

  it('all skipped reads Skipped, and an expired or too large delivery makes it a warning', () => {
    expect(deriveReceiptSummary([makeDelivery({ state: 'skipped', reason: 'removed' })])).toMatchObject({ text: 'Skipped', tone: 'warning' });
    expect(deriveReceiptSummary([makeDelivery({ state: 'picked_up' }), makeDelivery({ agentId: 'a2', state: 'expired' })])).toMatchObject({
      text: 'Picked up by 1 of 2',
      tone: 'warning',
    });
    expect(deriveReceiptSummary([makeDelivery({ state: 'picked_up' }), makeDelivery({ agentId: 'a2', state: 'too_large' })]).tone).toBe('warning');
  });

  it('a queued row waits when its connection is revoked', () => {
    const s = deriveReceiptSummary([makeDelivery({ agentId: 'a1', state: 'queued' })], () => 'revoked');
    expect(s.rows[0].label).toBe('Waiting · agent disconnected');
  });

  it('never says read, seen or delivered', () => {
    for (const state of THREAD_DELIVERY_STATES) {
      const s = deriveReceiptSummary([makeDelivery({ state, reason: state === 'skipped' ? 'rejected' : null }), makeDelivery({ agentId: 'a2' })]);
      expect([s.text, ...s.rows.map((r) => r.label)].join(' ')).not.toMatch(/\b(read|seen|delivered)\b/i);
    }
  });
});

describe('isNotShared and the held marker', () => {
  const agentMsg = (over: Parameters<typeof makeMessage>[0]) => makeMessage({ sender: { kind: 'agent', agentId: 'a2', handle: null, displayName: null }, ...over });

  it('is true only for an agent message whose deliveries were all skipped', () => {
    expect(isNotShared(agentMsg({ deliveries: [makeDelivery({ state: 'skipped', reason: 'disconnected' })] }))).toBe(true);
    expect(isNotShared(agentMsg({ deliveries: [makeDelivery({ state: 'skipped', reason: 'disconnected' }), makeDelivery({ agentId: 'a3', state: 'queued' })] }))).toBe(false);
    expect(isNotShared(agentMsg({ deliveries: [] }))).toBe(false);
    expect(isNotShared(agentMsg({ held: true, deliveries: [makeDelivery({ state: 'skipped' })] }))).toBe(false);
    expect(isNotShared(makeUserPost({ deliveries: [makeDelivery({ state: 'skipped' })] }))).toBe(false);
  });

  it('the held marker says the other agents do not have it yet', () => {
    const m = deriveMessageMarkers(makeMessage({ held: true }), NOW);
    expect(m[0]).toMatchObject({ id: 'held', label: 'Held · not shared with the other agents yet', tone: 'warning' });
  });
});

describe('deriveMessageMarkers', () => {
  it('has none for a pre-cut-over row or a pending post, where a sequenced record has one', () => {
    expect(deriveMessageMarkers(makeMessage(), NOW)).toEqual([]);
    expect(deriveMessageMarkers(makeMessage({ band: THREAD_BAND_PENDING, recordId: 'rec_1' }), NOW)).toEqual([]);
    // The same message once it is a sequenced record of the account does get a marker.
    expect(deriveMessageMarkers(makeMessage({ band: THREAD_BAND_SEQUENCED, recordId: 'rec_1', expiresAt: null }), NOW).map((m) => m.id))
      .toEqual(['kept']);
  });

  it('a record with no expiry is kept; one with an expiry counts down; an expired one says so', () => {
    const ids = (expiresAt: string | null): string[] =>
      deriveMessageMarkers(makeMessage({ recordId: 'rec_1', expiresAt }), NOW).map((m) => m.id);
    expect(ids(null)).toEqual(['kept']);
    expect(ids(new Date(NOW.getTime() + 3_600_000).toISOString())).toEqual(['expires']);
    expect(ids(new Date(NOW.getTime() - 1).toISOString())).toEqual(['expired']);
    expect(ids('not a date')).toEqual([]);
  });

  it('not in your account replaces the kept and expiry markers', () => {
    expect(deriveMessageMarkers(makeMessage({ recordId: 'rec_1', notInAccount: true }), NOW).map((m) => m.id)).toEqual(['not_in_account']);
  });

  it('held beats released; moved sits beside them', () => {
    expect(deriveMessageMarkers(makeMessage({ held: true, digested: true }), NOW).map((m) => m.id)).toEqual(['held']);
    expect(deriveMessageMarkers(makeMessage({ digested: true, movedByUser: true }), NOW).map((m) => m.id)).toEqual(['digested', 'moved']);
  });
});

describe('formatExpiresIn', () => {
  it('counts down in the largest sensible unit', () => {
    expect(formatExpiresIn(10 * 60_000)).toBe('Expires within the hour');
    expect(formatExpiresIn(3_600_000)).toBe('Expires in 1 hour');
    expect(formatExpiresIn(5 * 3_600_000)).toBe('Expires in 5 hours');
    expect(formatExpiresIn(47 * 3_600_000)).toBe('Expires in 47 hours');
    expect(formatExpiresIn(7 * 86_400_000)).toBe('Expires in 7 days');
  });
});

describe('systemNoteText', () => {
  const none = (): string | null => null;
  it('falls back to the body for a note without a typed payload', () => {
    expect(systemNoteText(makeMessage({ kind: 'system', body: 'Paired.' }), none)).toBe('Paired.');
  });

  it('writes each typed code', () => {
    const t = (system: NonNullable<ReturnType<typeof makeMessage>['system']>): string =>
      systemNoteText(makeMessage({ kind: 'system', body: '', systemCode: system.code, system }), (id) => (id === 'a2' ? 'Muse' : null));
    expect(t({ code: 'member_joined', agentId: 'a2', shareLast: 0 })).toBe('Muse joined the thread');
    expect(t({ code: 'member_left', agentId: 'a9' })).toBe('An agent left the thread');
    expect(t({ code: 'pairing_completed', connectionId: 'c', client: null })).toBe('Pairing completed');
    expect(t({ code: 'pair_confirmed', connectionId: 'c' })).toBe('Pairing confirmed');
    expect(t({ code: 'connection_replaced', fromConnectionId: 'a', toConnectionId: 'b', generation: 2 })).toBe('The connection was replaced');
    expect(t({ code: 'connection_repaired', connectionId: 'c', generation: 2 })).toBe('The connection was repaired');
    expect(t({ code: 'connection_disconnected', connectionId: 'c' })).toBe('The agent was disconnected');
    expect(t({ code: 'moved', recordId: 'r', toThreadId: 'th' })).toBe('A message was moved to another thread');
    expect(t({ code: 'digest', reason: 'join', round: 1, recordIds: [], forAgentId: 'a2', part: 1, parts: 1 })).toBe('Held messages released');
  });
});

describe('sortThreadsByRecency / unreadBadgeText', () => {
  const t = (id: string, over: Partial<ReturnType<typeof makeThread>> = {}) => makeThread({ id, ...over });

  it('orders by the newest record, newest first, with the id as the tie-break and no-record threads last', () => {
    const list = [
      t('b', { lastRecordAt: '2026-12-01T10:00:00.000Z' }),
      t('c', { lastRecordAt: null }),
      t('a', { lastRecordAt: '2026-12-01T10:00:00.000Z' }),
      t('d', { lastRecordAt: '2026-12-03T09:00:00.000Z' }),
    ];
    expect(sortThreadsByRecency(list).map((x) => x.id)).toEqual(['d', 'a', 'b', 'c']);
  });

  it('compares times as times, not as text (a zone offset does not reorder them)', () => {
    const list = [
      t('early', { lastRecordAt: '2026-12-01T10:00:00.000+05:00' }),
      t('late', { lastRecordAt: '2026-12-01T06:00:00.000Z' }),
    ];
    expect(sortThreadsByRecency(list).map((x) => x.id)).toEqual(['late', 'early']);
  });

  it('leaves archived threads out, keeps a deleted one main still lists, and does not change its input', () => {
    const list = [t('a'), t('b', { archived: true }), t('c', { deletedAt: '2026-12-01T00:00:00.000Z' })];
    const copy = [...list];
    expect(sortThreadsByRecency(list).map((x) => x.id)).toEqual(['a', 'c']);
    expect(list).toEqual(copy);
  });

  it('the badge is absent for nothing unread and caps at 99+', () => {
    expect(unreadBadgeText(0)).toBeNull();
    expect(unreadBadgeText(-1)).toBeNull();
    expect(unreadBadgeText(99)).toBe('99');
    expect(unreadBadgeText(100)).toBe('99+');
  });
});
