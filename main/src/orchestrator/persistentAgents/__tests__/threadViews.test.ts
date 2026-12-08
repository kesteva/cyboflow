/**
 * Agent-thread view builders: record rows → ThreadMessageView (with the pre-thread send fields the renderer's
 * send label reads), deliveries, members and thread summaries, plus the row mappers' safe defaults.
 */
import { describe, it, expect } from 'vitest';
import {
  buildDeliveryView,
  buildThreadMessageView,
  buildThreadMessageViewFromRecord,
  buildThreadSummaryView,
  legacySendFields,
  buildReceiptView,
  digestLabel,
} from '../views';
import {
  parseEpochStarts,
  parseSystemView,
  toDeliveryState,
  toDirectoryState,
  toPostState,
  toRecordKind,
  toSenderKind,
  toSkipReason,
  toThreadBand,
  type AgentRow,
  type DeliveryRow,
  type MessageRow,
  type ThreadMemberRow,
  type ThreadMessageRow,
  type ThreadRow,
} from '../rows';
import {
  deriveSendLabel,
  threadOrderKey,
  type AgentThreadDeliveryView,
  type ConnectionState,
  type SendState,
} from '../../../../../shared/types/persistentAgents';
import {
  THREAD_DELIVERY_STATES,
  THREAD_POST_STATES,
  TURN_LIMIT_DEFAULT,
  type ThreadDeliveryState,
  type ThreadPostState,
} from '../../../../../shared/types/relayProtocol';

const NOW = '2026-12-02T12:00:00.000Z';
const LATER = '2026-12-02T12:05:00.000Z';
const NOW_DATE = new Date(NOW);
const AGENT = '11111111-2222-4333-8444-555555555555';
const OTHER = '66666666-7777-4888-9999-aaaaaaaaaaaa';

const agentRow: AgentRow = {
  id: AGENT, handle: 'duet', display_name: 'Duet', vendor: 'anthropic-duet', github_login: null, archived_at: null,
  created_at: NOW, updated_at: NOW,
};
const agents = new Map([[AGENT, agentRow]]);

function record(over: Partial<ThreadMessageRow> = {}): ThreadMessageRow {
  return {
    id: 'local-1', thread_id: AGENT, account_id: 'acct-1', origin: 'https://cloud.test', band: 1, order_key: 7,
    record_id: 'rec_aaaaaaaaaaaaaaaaaaaaaaaaaa', client_op_id: 'op-1', epoch: 1, seq: 7, record_kind: 'message',
    sender_kind: 'user', sender_agent_id: null, addressed_all: 1, addressed_json: '[]', mentions_json: null,
    body: 'hello', links_json: null, system_json: null, delivery_json: null, moved_json: null, imported_from: null,
    quota_fallback: 0, at: NOW, expires_at: null, post_state: 'posted', post_attempts: 1, next_attempt_at: null,
    last_error: null, attempted_epoch: 1, not_in_account: 0, legacy_direction: null, legacy_author: null,
    legacy_kind: null, legacy_connection_id: null, legacy_send_state: null, legacy_remote_event_id: null,
    legacy_sent_at: null, legacy_picked_up_at: null, legacy_remote_ack: null, legacy_remote_ack_at: null, is_probe: 0,
    read_at: null, created_at: NOW, updated_at: NOW, frozen_after_epoch: null, frozen_after_seq: null,
    ...over,
  };
}

function delivery(state: string, over: Partial<DeliveryRow> = {}): DeliveryRow {
  return {
    record_id: 'rec_aaaaaaaaaaaaaaaaaaaaaaaaaa', agent_id: AGENT, thread_id: AGENT, state, reason: null, addressed: 1,
    at: LATER, created_at: NOW, updated_at: NOW,
    ...over,
  };
}

function dv(state: ThreadDeliveryState, at: string | null = LATER, agentId = AGENT): AgentThreadDeliveryView {
  return { agentId, state, reason: null, addressed: true, at };
}

function threadRow(over: Partial<ThreadRow> = {}): ThreadRow {
  return {
    id: AGENT, account_id: 'acct-1', origin: 'https://cloud.test', is_home: 1, home_agent_id: AGENT, title: null,
    archived: 0, deleting: 0, head_epoch: 1, head_seq: 7, head_at: NOW, deliveries_head: 3, synced_seq: 7,
    synced_deliveries_head: 3, cleared_through_epoch: null, cleared_through_seq: null, epoch_starts_json: null,
    read_through_epoch: 1, read_through_seq: 5, unread_count: 2, round: 4, auto_used: 1, turn_limit: null, paused: 0,
    held_count: 0, opened_at: NOW, not_in_account: 0, deleted_at: null, relay_created_at: NOW, created_at: NOW,
    updated_at: NOW,
    ...over,
  };
}

const legacyBase: MessageRow = {
  _rowid: 3, id: 'm1', agent_id: AGENT, connection_id: 'c1', direction: 'out', author: 'user', kind: 'text',
  body: 'hi', links_json: null, delivery_json: null, attachments_json: null, brief_entity_type: null,
  brief_entity_id: null, remote_ref: null, relay_seq: null, relay_epoch: null, remote_out_seq: null,
  remote_event_id: null, remote_created_at: null, is_probe: 0, send_state: 'queued', send_attempts: 0,
  reconcile_attempts: 0, next_attempt_at: null, last_error: null, content_hash: null, claim_generation: null,
  sent_at: null, picked_up_at: null, remote_ack: null, remote_ack_at: null, read_at: null,
  client_correlation_id: null, intent_id: null, assignment_generation: null, created_at: NOW, updated_at: NOW,
};

/** The band-0 row a pre-thread message becomes once copied into the thread table (column for column). */
function band0Copy(m: MessageRow): ThreadMessageRow {
  return record({
    id: m.id, thread_id: m.agent_id, band: 0, order_key: m._rowid, record_id: null, client_op_id: null, epoch: null,
    seq: null, record_kind: m.kind === 'text' || m.kind === 'brief' ? 'message' : m.kind,
    sender_kind: m.author === 'user' ? 'user' : m.author === 'agent' ? 'agent' : 'system', body: m.body,
    at: m.remote_created_at, post_state: null, post_attempts: m.send_attempts, next_attempt_at: m.next_attempt_at,
    last_error: m.last_error, attempted_epoch: null, legacy_direction: m.direction, legacy_author: m.author,
    legacy_kind: m.kind, legacy_connection_id: m.connection_id, legacy_send_state: m.send_state,
    legacy_remote_event_id: m.remote_event_id, legacy_sent_at: m.sent_at, legacy_picked_up_at: m.picked_up_at,
    legacy_remote_ack: m.remote_ack, legacy_remote_ack_at: m.remote_ack_at, read_at: m.read_at,
  });
}

describe('legacySendFields: post state × deliveries onto the pre-thread send fields', () => {
  const expected = (postState: ThreadPostState, state: ThreadDeliveryState): SendState => {
    if (postState === 'pending') return 'queued';
    if (postState === 'outcome_unknown') return 'ambiguous';
    if (postState === 'failed') return 'failed';
    return state === 'skipped' || state === 'expired' || state === 'too_large' ? 'failed' : 'on_bridge';
  };

  for (const postState of THREAD_POST_STATES) {
    for (const state of THREAD_DELIVERY_STATES) {
      it(`${postState} with one ${state} delivery`, () => {
        const f = legacySendFields('user', postState, [dv(state)]);
        expect(f.sendState).toBe(expected(postState, state));
        const pickedUp = state === 'picked_up' || state === 'accepted' || state === 'declined';
        expect(f.pickedUpAt).toBe(pickedUp ? LATER : null);
        expect(f.remoteAck).toBe(state === 'accepted' ? 'acked' : state === 'declined' ? 'declined' : null);
      });
    }
  }

  it('a posted record with no deliveries yet is on the bridge; null post state (another machine) is posted', () => {
    expect(legacySendFields('user', 'posted', []).sendState).toBe('on_bridge');
    expect(legacySendFields('user', null, [dv('queued')]).sendState).toBe('on_bridge');
  });

  it('several deliveries: earliest pickup, accepted beats declined, failed only when none can arrive', () => {
    const f = legacySendFields('user', 'posted', [
      dv('declined', '2026-12-02T12:09:00.000Z', 'a'),
      dv('picked_up', '2026-12-02T12:03:00.000Z', 'b'),
      dv('accepted', '2026-12-02T12:07:00.000Z', 'c'),
    ]);
    expect(f.pickedUpAt).toBe('2026-12-02T12:03:00.000Z');
    expect(f.remoteAck).toBe('acked');
    expect(legacySendFields('user', 'posted', [dv('skipped', null, 'a'), dv('queued', null, 'b')]).sendState).toBe('on_bridge');
    expect(legacySendFields('user', 'posted', [dv('skipped', null, 'a'), dv('expired', null, 'b')]).sendState).toBe('failed');
  });

  it('records not written by the user have no send fields', () => {
    expect(legacySendFields('agent', null, [dv('picked_up')])).toEqual({ sendState: null, pickedUpAt: null, remoteAck: null });
    expect(legacySendFields('system', 'posted', [])).toEqual({ sendState: null, pickedUpAt: null, remoteAck: null });
  });
});

describe('deriveSendLabel is unchanged for an equivalent pre-thread row', () => {
  const cases: Array<{ legacy: Partial<MessageRow>; post: ThreadPostState; deliveries: string[] }> = [
    { legacy: { send_state: 'queued' }, post: 'pending', deliveries: [] },
    { legacy: { send_state: 'ambiguous' }, post: 'outcome_unknown', deliveries: [] },
    { legacy: { send_state: 'failed' }, post: 'failed', deliveries: [] },
    { legacy: { send_state: 'on_bridge', sent_at: NOW }, post: 'posted', deliveries: ['on_bridge'] },
    { legacy: { send_state: 'on_bridge', sent_at: NOW, picked_up_at: LATER }, post: 'posted', deliveries: ['picked_up'] },
    {
      legacy: { send_state: 'on_bridge', sent_at: NOW, picked_up_at: LATER, remote_ack: 'acked', remote_ack_at: LATER },
      post: 'posted', deliveries: ['accepted'],
    },
    {
      legacy: { send_state: 'on_bridge', sent_at: NOW, picked_up_at: LATER, remote_ack: 'declined', remote_ack_at: LATER },
      post: 'posted', deliveries: ['declined'],
    },
  ];
  const states: Array<ConnectionState | null> = ['verified', 'revoked', 'auth_failed', null];
  for (const c of cases) {
    it(`${c.post} [${c.deliveries.join(',')}]`, () => {
      const legacyView = buildThreadMessageView({ ...legacyBase, ...c.legacy });
      const recordView = buildThreadMessageViewFromRecord(
        record({ post_state: c.post, post_attempts: 0 }),
        { deliveries: c.deliveries.map((s) => delivery(s)), agents },
      );
      for (const s of states) expect(deriveSendLabel(recordView, s, NOW_DATE)).toEqual(deriveSendLabel(legacyView, s, NOW_DATE));
    });

    it(`${c.post} [${c.deliveries.join(',')}]: a band-0 copy of the old row reads the same`, () => {
      const old = { ...legacyBase, ...c.legacy };
      const legacyView = buildThreadMessageView(old);
      const band0View = buildThreadMessageViewFromRecord(band0Copy(old), { deliveries: [], agents });
      for (const s of states) expect(deriveSendLabel(band0View, s, NOW_DATE)).toEqual(deriveSendLabel(legacyView, s, NOW_DATE));
      expect({ sendState: band0View.sendState, sentAt: band0View.sentAt, pickedUpAt: band0View.pickedUpAt, remoteAck: band0View.remoteAck })
        .toEqual({ sendState: legacyView.sendState, sentAt: legacyView.sentAt, pickedUpAt: legacyView.pickedUpAt, remoteAck: legacyView.remoteAck });
    });
  }

  it('a band-0 inbound row carries no send marks; an unknown ack value is dropped', () => {
    const inbound = buildThreadMessageViewFromRecord(
      band0Copy({ ...legacyBase, direction: 'in', author: 'agent', send_state: null, sent_at: NOW, picked_up_at: LATER, remote_ack: 'acked' }),
      { deliveries: [], agents },
    );
    expect({ sendState: inbound.sendState, sentAt: inbound.sentAt, pickedUpAt: inbound.pickedUpAt, remoteAck: inbound.remoteAck })
      .toEqual({ sendState: null, sentAt: null, pickedUpAt: null, remoteAck: null });
    const odd = buildThreadMessageViewFromRecord(band0Copy({ ...legacyBase, send_state: 'on_bridge', remote_ack: 'maybe' }), { deliveries: [], agents });
    expect(odd.remoteAck).toBeNull();
  });

  it('a pending post being retried reads "Retrying…" like a queued legacy row', () => {
    const next = '2026-12-02T12:01:00.000Z';
    const legacyView = buildThreadMessageView({ ...legacyBase, send_attempts: 2, next_attempt_at: next });
    const recordView = buildThreadMessageViewFromRecord(
      record({ band: 2, record_id: null, epoch: null, seq: null, post_state: 'pending', post_attempts: 2, next_attempt_at: next }),
      { deliveries: [], agents },
    );
    expect(deriveSendLabel(recordView, 'verified', NOW_DATE)).toEqual(deriveSendLabel(legacyView, 'verified', NOW_DATE));
    expect(deriveSendLabel(recordView, 'verified', NOW_DATE).label).toBe('Retrying…');
  });
});

describe('buildThreadMessageViewFromRecord', () => {
  it('an agent record: sender from the local agent row, inbound legacy fields, deliveries of this record only', () => {
    const v = buildThreadMessageViewFromRecord(
      record({ sender_kind: 'agent', sender_agent_id: AGENT, post_state: null, addressed_all: 0, addressed_json: JSON.stringify([OTHER]), read_at: null }),
      { deliveries: [delivery('picked_up', { agent_id: OTHER }), delivery('queued', { record_id: 'rec_other' })], agents },
    );
    expect(v.sender).toEqual({ kind: 'agent', agentId: AGENT, handle: 'duet', displayName: 'Duet' });
    expect(v.direction).toBe('in');
    expect(v.author).toBe('agent');
    expect(v.kind).toBe('text');
    expect(v.sendState).toBeNull();
    expect(v.addressed).toEqual({ all: false, agentIds: [OTHER] });
    expect(v.deliveries).toEqual([{ agentId: OTHER, state: 'picked_up', reason: null, addressed: true, at: LATER }]);
    expect(v.threadId).toBe(AGENT);
    expect(v.recordId).toBe('rec_aaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(v.orderKey).toBe(threadOrderKey(1, 7, 1));
  });

  it('an unknown sender agent keeps its id with no handle; a system digest carries its typed payload', () => {
    const unknown = buildThreadMessageViewFromRecord(record({ sender_kind: 'agent', sender_agent_id: OTHER, post_state: null }), { deliveries: [], agents });
    expect(unknown.sender).toEqual({ kind: 'agent', agentId: OTHER, handle: null, displayName: null });
    const digest = { code: 'digest', reason: 'held', round: 4, recordIds: ['rec_a'], forAgentId: null, part: 1, parts: 1 };
    const v = buildThreadMessageViewFromRecord(
      record({ sender_kind: 'system', record_kind: 'system', body: '', post_state: null, system_json: JSON.stringify(digest) }),
      { deliveries: [], agents },
    );
    expect(v.author).toBe('relay');
    expect(v.kind).toBe('system');
    expect(v.systemCode).toBe('digest');
    expect(v.system).toEqual(digest);
  });

  it('a digest links the records it folds to the local messages held here, with fixed copy', () => {
    const digest = { code: 'digest', reason: 'continue', round: 4, recordIds: ['rec_a', 'rec_b', 'rec_c'], forAgentId: null, part: 2, parts: 3 };
    const v = buildThreadMessageViewFromRecord(
      record({ sender_kind: 'system', record_kind: 'system', body: '', post_state: null, system_json: JSON.stringify(digest) }),
      { deliveries: [], agents, messageIdsByRecordId: new Map([['rec_a', 'm-a'], ['rec_c', 'm-c']]) },
    );
    expect(v.digest).toEqual({
      reason: 'continue', round: 4, recordIds: ['rec_a', 'rec_b', 'rec_c'], messageIds: ['m-a', null, 'm-c'], forAgentId: null,
      part: 2, parts: 3, label: '3 held messages released (part 2 of 3)',
    });
    expect(digestLabel('held', 1, 1, 1)).toBe('1 held message released');
    expect(digestLabel('join', 20, 1, 1)).toBe('Shared the last 20 messages with a new member');
    // Any other record has no digest.
    expect(buildThreadMessageViewFromRecord(record(), { deliveries: [], agents }).digest).toBeNull();
  });

  it('a user message\'s receipt counts pickups among the members it went to, leaving the skipped ones out', () => {
    const v = buildThreadMessageViewFromRecord(record({ sender_kind: 'user', post_state: 'posted' }), {
      deliveries: [
        delivery('picked_up', { agent_id: AGENT }),
        delivery('accepted', { agent_id: OTHER }),
        delivery('on_bridge', { agent_id: '99999999-8888-4777-8666-555555555555' }),
        delivery('skipped', { agent_id: '99999999-8888-4777-8666-555555555556', reason: 'removed' }),
      ],
      agents,
    });
    expect(v.receipt).toEqual({ pickedUp: 2, of: 3, skipped: 1 });
    expect(buildReceiptView('user', [])).toBeNull();
    expect(buildReceiptView('agent', [dv('picked_up')])).toBeNull();
    expect(buildReceiptView('user', [dv('expired'), dv('declined', LATER, OTHER)])).toEqual({ pickedUp: 1, of: 2, skipped: 0 });
  });

  it('digested once released and no copy is still held', () => {
    const released = buildThreadMessageViewFromRecord(record({ sender_kind: 'agent', sender_agent_id: AGENT, post_state: null }), {
      deliveries: [delivery('digested', { agent_id: OTHER })], agents,
    });
    expect([released.held, released.digested]).toEqual([false, true]);
  });

  it('held, moved, expiry and the left-behind marker', () => {
    const v = buildThreadMessageViewFromRecord(
      record({ sender_kind: 'agent', sender_agent_id: AGENT, post_state: null, moved_json: '{"by":"user"}', expires_at: LATER, not_in_account: 1 }),
      { deliveries: [delivery('held', { agent_id: OTHER })], agents },
    );
    expect(v.held).toBe(true);
    expect(v.movedByUser).toBe(true);
    expect(v.expiresAt).toBe(LATER);
    expect(v.notInAccount).toBe(true);
  });

  it('a pending post sorts after every sequenced record; a pre-cut-over row before them', () => {
    const pending = buildThreadMessageViewFromRecord(record({ band: 2, order_key: 1, record_id: null, epoch: null, seq: null, post_state: 'pending' }), { deliveries: [], agents });
    const sequenced = buildThreadMessageViewFromRecord(record({ seq: 999_999 }), { deliveries: [], agents });
    const legacy = buildThreadMessageViewFromRecord(
      record({ band: 0, order_key: 5_000, record_id: null, epoch: null, seq: null, post_state: null, legacy_direction: 'in', legacy_author: 'agent', legacy_kind: 'brief', legacy_connection_id: 'c9', read_at: NOW }),
      { deliveries: [], agents },
    );
    expect([pending.orderKey, sequenced.orderKey, legacy.orderKey].sort()).toEqual([legacy.orderKey, sequenced.orderKey, pending.orderKey]);
    expect(pending.sendState).toBe('queued');
    expect(pending.sentAt).toBeNull();
    expect(legacy).toMatchObject({ direction: 'in', author: 'agent', kind: 'brief', connectionId: 'c9', readAt: NOW, band: 0 });
  });

  it('display order across a restore: same seq, the older epoch first; a later seq after both', () => {
    const keys = [threadOrderKey(1, 8, 1), threadOrderKey(1, 7, 2), threadOrderKey(1, 7, 1)].sort();
    expect(keys).toEqual([threadOrderKey(1, 7, 1), threadOrderKey(1, 7, 2), threadOrderKey(1, 8, 1)]);
    expect(threadOrderKey(1, -3, Number.NaN)).toBe(threadOrderKey(1, 0, 0));
  });

  it('a frozen post keys right after the record it followed, before the next one; the read decides the key', () => {
    const frozen = threadOrderKey(1, 7, 1, 3);
    const keys = [threadOrderKey(1, 8, 1), frozen, threadOrderKey(1, 7, 1), threadOrderKey(1, 7, 2)].sort();
    expect(keys).toEqual([threadOrderKey(1, 7, 1), frozen, threadOrderKey(1, 7, 2), threadOrderKey(1, 8, 1)]);
    expect(threadOrderKey(1, 7, 1, 0)).toBe(threadOrderKey(1, 7, 1));
    const v = buildThreadMessageViewFromRecord(
      record({ band: 2, order_key: 3, record_id: null, epoch: null, seq: null, post_state: 'failed' }),
      { deliveries: [], agents, orderKey: frozen },
    );
    expect(v.orderKey).toBe(frozen);
    expect(v.band).toBe(2);
  });
});

describe('the pre-thread builder fills the thread fields', () => {
  it('home thread = agent id, band 0, sender from the author', () => {
    const user = buildThreadMessageView(legacyBase);
    expect(user).toMatchObject({
      threadId: AGENT, band: 0, recordId: null, seq: null, epoch: null, postState: null, deliveries: [], held: false,
      sender: { kind: 'user', agentId: null }, addressed: { all: true, agentIds: [] }, orderKey: threadOrderKey(0, 3),
    });
    expect(buildThreadMessageView({ ...legacyBase, direction: 'in', author: 'agent' }).sender).toEqual({
      kind: 'agent', agentId: AGENT, handle: null, displayName: null,
    });
    expect(buildThreadMessageView({ ...legacyBase, direction: 'in', author: 'relay' }).sender.kind).toBe('system');
  });
});

describe('buildThreadSummaryView', () => {
  const members: ThreadMemberRow[] = [
    { thread_id: AGENT, agent_id: AGENT, joined_seq: 0, created_at: NOW, updated_at: NOW },
    { thread_id: 'th_other', agent_id: OTHER, joined_seq: 0, created_at: NOW, updated_at: NOW },
  ];
  const identity = { origin: 'https://cloud.test', accountId: 'acct-1' };

  it('a home thread: no title, its agent, members of this thread only, the default turn limit', () => {
    const v = buildThreadSummaryView(threadRow({ title: 'ignored' }), { members, agents, identity, earlierNotKept: false });
    expect(v).toMatchObject({
      id: AGENT, kind: 'home', title: null, homeAgentId: AGENT, unreadCount: 2, lastRecordAt: NOW,
      round: { round: 4, autoUsed: 1, limit: TURN_LIMIT_DEFAULT, paused: false, heldCount: 0 }, otherAccount: false,
    });
    expect(v.members).toEqual([{ agentId: AGENT, handle: 'duet', displayName: 'Duet', vendor: 'anthropic-duet', joinedSeq: 0 }]);
  });

  it('a group thread keeps its title; an unknown member has no handle', () => {
    const group = 'th_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    const v = buildThreadSummaryView(
      threadRow({ id: group, is_home: 0, home_agent_id: null, title: 'Launch plan', turn_limit: 3, paused: 1, held_count: 2 }),
      { members: [{ thread_id: group, agent_id: OTHER, joined_seq: 4, created_at: NOW, updated_at: NOW }], agents, identity, earlierNotKept: true },
    );
    expect(v).toMatchObject({ kind: 'group', title: 'Launch plan', homeAgentId: null, earlierNotKept: true });
    expect(v.round).toEqual({ round: 4, autoUsed: 1, limit: 3, paused: true, heldCount: 2 });
    expect(v.members).toEqual([{ agentId: OTHER, handle: null, displayName: null, vendor: null, joinedSeq: 4 }]);
  });

  it('a thread of another account (or any stamped thread while signed out) is marked', () => {
    expect(buildThreadSummaryView(threadRow({ account_id: 'acct-2' }), { members, agents, identity, earlierNotKept: false }).otherAccount).toBe(true);
    expect(buildThreadSummaryView(threadRow({ origin: 'https://staging.test' }), { members, agents, identity, earlierNotKept: false }).otherAccount).toBe(true);
    expect(buildThreadSummaryView(threadRow(), { members, agents, identity: null, earlierNotKept: false }).otherAccount).toBe(true);
    expect(buildThreadSummaryView(threadRow({ account_id: null }), { members, agents, identity: null, earlierNotKept: false }).otherAccount).toBe(false);
  });

  it('a home thread whose agent is archived reads as archived; a group thread with an archived member does not', () => {
    const archivedAgents = new Map([[AGENT, { ...agentRow, archived_at: NOW }]]);
    expect(buildThreadSummaryView(threadRow(), { members, agents: archivedAgents, identity, earlierNotKept: false }).archived).toBe(true);
    // The agent's row alone decides it, even with no member row for it yet.
    expect(buildThreadSummaryView(threadRow(), { members: [], agents: archivedAgents, identity, earlierNotKept: false }).archived).toBe(true);
    expect(buildThreadSummaryView(threadRow(), { members, agents, identity, earlierNotKept: false }).archived).toBe(false);
    // Unknown agent: nothing says it is archived.
    expect(buildThreadSummaryView(threadRow(), { members, agents: new Map(), identity, earlierNotKept: false }).archived).toBe(false);
    const group = 'th_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    expect(buildThreadSummaryView(
      threadRow({ id: group, is_home: 0, home_agent_id: null, title: 'Launch plan' }),
      { members: [{ thread_id: group, agent_id: AGENT, joined_seq: 0, created_at: NOW, updated_at: NOW }], agents: archivedAgents, identity, earlierNotKept: false },
    ).archived).toBe(false);
  });

  it('a row flagged home whose id is not an agent id reads as a group thread', () => {
    expect(buildThreadSummaryView(threadRow({ id: 'th_cccccccccccccccccccccccccc' }), { members, agents, identity, earlierNotKept: false }).kind).toBe('group');
  });
});

describe('row mappers: safe defaults', () => {
  it('unknown enum values never claim more than is known', () => {
    expect(toDeliveryState('teleported')).toBe('queued');
    expect(toPostState('posting')).toBe('outcome_unknown');
    expect(toSenderKind('admin')).toBe('system');
    expect(toRecordKind('brief')).toBe('system');
    expect(toDirectoryState(undefined)).toBe('local');
    expect(toThreadBand(7)).toBe(0);
    expect(toThreadBand(2)).toBe(2);
    expect(toSkipReason('bored')).toBeNull();
    expect(buildDeliveryView(delivery('skipped', { reason: 'removed' })).reason).toBe('removed');
    expect(buildDeliveryView(delivery('queued', { reason: 'removed' })).reason).toBeNull();
  });

  it('parseSystemView validates per code', () => {
    expect(parseSystemView(JSON.stringify({ code: 'member_joined', agentId: AGENT, shareLast: 20 })))
      .toEqual({ code: 'member_joined', agentId: AGENT, shareLast: 20 });
    expect(parseSystemView(JSON.stringify({ code: 'member_joined', agentId: AGENT, shareLast: 5 }))).toBeNull();
    expect(parseSystemView(JSON.stringify({ code: 'connection_replaced', fromConnectionId: 'a', toConnectionId: 'b', generation: 3 })))
      .toEqual({ code: 'connection_replaced', fromConnectionId: 'a', toConnectionId: 'b', generation: 3 });
    expect(parseSystemView(JSON.stringify({ code: 'pairing_completed', connectionId: 'c', client: { name: null, redirectHost: 'x.test' } })))
      .toEqual({ code: 'pairing_completed', connectionId: 'c', client: { name: null, redirectHost: 'x.test' } });
    expect(parseSystemView(JSON.stringify({ code: 'digest', reason: 'held', round: 1, recordIds: [1], forAgentId: null, part: 1, parts: 1 }))).toBeNull();
    expect(parseSystemView(JSON.stringify({ code: 'nope' }))).toBeNull();
    expect(parseSystemView('{bad')).toBeNull();
    expect(parseSystemView(null)).toBeNull();
  });

  it('parseEpochStarts drops malformed entries', () => {
    expect(parseEpochStarts(JSON.stringify([{ epoch: 2, firstSeq: 10 }, { epoch: 'x', firstSeq: 1 }, null]))).toEqual([{ epoch: 2, firstSeq: 10 }]);
    expect(parseEpochStarts('nope')).toEqual([]);
  });
});

describe('a pre-cut-over row the import matched', () => {
  it('takes a pickup and an acknowledgement from its record\'s deliveries when it had none of its own', () => {
    const row = record({
      band: 0, order_key: 3, record_id: 'rec_imported', sender_kind: 'user', legacy_direction: 'out', legacy_author: 'user',
      legacy_kind: 'text', legacy_send_state: 'on_bridge', legacy_picked_up_at: null, legacy_remote_ack: null,
    });
    const before = buildThreadMessageViewFromRecord(row, { deliveries: [], agents });
    expect([before.sendState, before.pickedUpAt, before.remoteAck]).toEqual(['on_bridge', null, null]);
    const after = buildThreadMessageViewFromRecord(row, {
      deliveries: [delivery('accepted', { record_id: 'rec_imported', at: LATER })], agents,
    });
    expect([after.sendState, after.pickedUpAt, after.remoteAck]).toEqual(['on_bridge', LATER, 'acked']);
    // Its own marks win.
    const own = buildThreadMessageViewFromRecord({ ...row, legacy_picked_up_at: NOW, legacy_remote_ack: 'declined' }, {
      deliveries: [delivery('accepted', { record_id: 'rec_imported', at: LATER })], agents,
    });
    expect([own.pickedUpAt, own.remoteAck]).toEqual([NOW, 'declined']);
  });
  it('reads as pre-cut-over although it stores its record\'s position (the renderer places gaps by seq)', () => {
    const row = record({ band: 0, order_key: 3, record_id: 'rec_imported', epoch: 1, seq: 9, legacy_direction: 'in', legacy_author: 'agent' });
    const view = buildThreadMessageViewFromRecord(row, { deliveries: [], agents });
    expect({ band: view.band, epoch: view.epoch, seq: view.seq }).toEqual({ band: 0, epoch: null, seq: null });
  });
});
