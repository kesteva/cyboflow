/**
 * Pure derivations for a thread message: the receipt line of a post (from its post state and the deliveries of the
 * record, never a "read" or "seen"), the small markers (held, kept, expires, not in your account, moved by you), and
 * the text of a system note. The renderer shows these as escaped text only.
 */
import {
  THREAD_BAND_LEGACY,
  THREAD_BAND_PENDING,
  deriveSendLabel,
  type ConnectionState,
  type SendLabel,
} from '../../../../shared/types/persistentAgents';
import { parseTimestamp } from '../../utils/timestampUtils';
import type { AgentViewT, DeliveryT, ThreadMessage, ThreadStatusT, ThreadSummaryT } from './types';

export type LabelTone = SendLabel['tone'];

export interface DerivedLabel {
  label: string;
  tone: LabelTone;
  /** ISO time to show beside the label (a pickup), else null. */
  at: string | null;
}

const SKIP_COPY: Record<NonNullable<DeliveryT['reason']>, string> = {
  disconnected: 'agent disconnected',
  removed: 'removed from the thread',
  deleted: 'thread deleted',
  rejected: 'not accepted',
  unreadable: 'could not be read',
  archived: 'agent archived',
};

/**
 * One delivery as a label. The wording matches the pre-thread send labels where a state existed there (On the
 * bridge, Picked up, Accepted, Declined); a queued delivery to a revoked or unauthorised connection says it waits.
 */
export function deriveDeliveryLabel(delivery: DeliveryT, connectionState: ConnectionState | null): DerivedLabel {
  switch (delivery.state) {
    case 'queued':
      if (connectionState === 'revoked') return { label: 'Waiting · agent disconnected', tone: 'warning', at: null };
      if (connectionState === 'auth_failed') return { label: 'Waiting · reconnect to send', tone: 'warning', at: null };
      return { label: 'Queued', tone: 'neutral', at: null };
    case 'on_bridge':
      return { label: 'On the bridge', tone: 'success', at: null };
    case 'picked_up':
      return { label: 'Picked up', tone: 'success', at: delivery.at };
    case 'accepted':
      return { label: 'Accepted', tone: 'success', at: null };
    case 'declined':
      return { label: 'Declined', tone: 'warning', at: null };
    case 'held':
      return { label: 'Held', tone: 'warning', at: null };
    case 'digested':
      return { label: 'Passed on later', tone: 'neutral', at: null };
    case 'expired':
      return { label: 'Expired', tone: 'warning', at: null };
    case 'skipped':
      return {
        label: delivery.reason !== null ? `Skipped · ${SKIP_COPY[delivery.reason]}` : 'Skipped',
        tone: 'warning',
        at: null,
      };
    case 'too_large':
      return { label: 'Too large for the agent', tone: 'error', at: null };
  }
}

/** One member's line under the receipt of a message that went to several agents. */
export interface ReceiptRow {
  agentId: string;
  label: string;
  tone: LabelTone;
}

/** "Picked up by 2 of 3", and a line per member for the expanded view. */
export interface ReceiptSummary {
  text: string;
  tone: LabelTone;
  rows: ReceiptRow[];
}

const PICKED_UP_STATES: ReadonlySet<DeliveryT['state']> = new Set(['picked_up', 'accepted', 'declined']);

/**
 * The receipt of a message that went to several members. The count is of the members it was handed to: a skipped
 * member (disconnected, removed, archived, deleted, rejected, unreadable) is left out of it, and said once after it.
 * "Picked up" counts those whose vendor read it (picked up, accepted or declined). Every member still gets a row.
 * Pure; `connectionStateOf` lets a queued row say it waits for a revoked connection.
 */
export function deriveReceiptSummary(
  deliveries: readonly DeliveryT[],
  connectionStateOf: (agentId: string) => ConnectionState | null = () => null,
): ReceiptSummary {
  const rows = deliveries.map((d) => {
    const l = deriveDeliveryLabel(d, connectionStateOf(d.agentId));
    return { agentId: d.agentId, label: l.label, tone: l.tone };
  });
  const counted = deliveries.filter((d) => d.state !== 'skipped');
  const pickedUp = counted.filter((d) => PICKED_UP_STATES.has(d.state)).length;
  const skipped = deliveries.length - counted.length;
  if (counted.length === 0) return { text: 'Skipped', tone: 'warning', rows };
  const trouble = counted.some((d) => d.state === 'expired' || d.state === 'too_large' || d.state === 'declined');
  const text =
    `Picked up by ${pickedUp} of ${counted.length}` + (skipped > 0 ? ` · ${skipped} skipped` : '');
  return { text, tone: pickedUp === counted.length ? 'success' : trouble ? 'warning' : 'neutral', rows };
}

export interface MessageReceipt extends DerivedLabel {
  /** The reason a post failed, or what outcome unknown means; shown under the label. */
  detail: string | null;
  /** The post can be sent again (failed, or outcome unknown after a server restore). */
  canResend: boolean;
  /** Set when the post went to several members: the per-member rows behind the label. */
  summary?: ReceiptSummary;
}

export interface ReceiptContext {
  connectionState: ConnectionState | null;
  /** Each member's connection state, for the rows of a receipt that went to several; absent = unknown. */
  connectionStateOf?: (agentId: string) => ConnectionState | null;
  /** What the thread said about this machine's ability to post; a pending post says why it waits. */
  threadStatus: ThreadStatusT | null;
  now: Date;
}

const NO_RECEIPT: MessageReceipt = { label: '', tone: 'neutral', at: null, detail: null, canResend: false };

const WAITING_COPY: Partial<Record<ThreadStatusT, string>> = {
  not_signed_in: 'Waiting · sign in to send',
  paused: 'Waiting · threads paused',
  other_account: 'Waiting · another account',
  awaiting_cutover: 'Waiting · finishing the switch to agent threads',
};

export const OUTCOME_UNKNOWN_DETAIL =
  'The server restarted while this was being sent, so it may not have arrived. It is not sent again on its own.';

/**
 * The receipt line of a message. Only the user's own posts have one. A pre-cut-over row keeps its old send label; a
 * post this machine has not had acknowledged says Sending… (or why it waits); a failed one says Not sent with its
 * reason; one attempted before a server restore says the outcome is unknown; a sequenced post shows the delivery of
 * its one member, or "Picked up by 2 of 3" for several.
 */
export function deriveMessageReceipt(message: ThreadMessage, ctx: ReceiptContext): MessageReceipt {
  if (message.sender.kind !== 'user') return NO_RECEIPT;

  if (message.band === THREAD_BAND_LEGACY) {
    const r = deriveSendLabel(message, ctx.connectionState, ctx.now);
    return { ...r, detail: null, canResend: false };
  }

  switch (message.postState) {
    case 'failed':
      return { label: 'Not sent', tone: 'error', at: null, detail: message.lastError, canResend: true };
    case 'outcome_unknown':
      return { label: 'Outcome unknown', tone: 'warning', at: null, detail: OUTCOME_UNKNOWN_DETAIL, canResend: true };
    case 'pending': {
      const waiting = ctx.threadStatus !== null ? WAITING_COPY[ctx.threadStatus] : undefined;
      if (waiting !== undefined) return { label: waiting, tone: 'warning', at: null, detail: null, canResend: false };
      const next = message.nextAttemptAt !== null ? parseTimestamp(message.nextAttemptAt) : null;
      if (message.sendAttempts > 0 && next !== null && next.getTime() > ctx.now.getTime()) {
        return { label: 'Retrying…', tone: 'warning', at: message.nextAttemptAt, detail: null, canResend: false };
      }
      return { label: 'Sending…', tone: 'neutral', at: null, detail: null, canResend: false };
    }
    default:
      break;
  }
  // A pending band without a post state (a row built before the state was set) still waits to be sent. One marked
  // posted with no record was taken by the server, which no longer holds it: Sent.
  if (message.band === THREAD_BAND_PENDING && message.postState !== 'posted') {
    return { label: 'Sending…', tone: 'neutral', at: null, detail: null, canResend: false };
  }

  const deliveries = message.deliveries;
  if (deliveries.length === 0) return { label: 'Sent', tone: 'success', at: null, detail: null, canResend: false };
  if (deliveries.length === 1) return { ...deriveDeliveryLabel(deliveries[0], ctx.connectionState), detail: null, canResend: false };

  const summary = deriveReceiptSummary(deliveries, ctx.connectionStateOf);
  return { label: summary.text, tone: summary.tone, at: null, detail: null, canResend: false, summary };
}

export interface MessageMarker {
  id: 'held' | 'not_shared' | 'digested' | 'moved' | 'not_in_account' | 'kept' | 'expires' | 'expired';
  label: string;
  tone: LabelTone;
  /** Longer explanation for a tooltip. */
  title: string | null;
}

/** "Expires in 3 days", "Expires in 5 hours", "Expires within the hour". */
export function formatExpiresIn(ms: number): string {
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 1) return 'Expires within the hour';
  if (hours < 48) return `Expires in ${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  const days = Math.floor(hours / 24);
  return `Expires in ${days} days`;
}

/**
 * An agent's message that the other members did not get: it has deliveries and every one was skipped. A message
 * whose deliveries this machine does not hold, or one still held, is not judged.
 */
export function isNotShared(message: ThreadMessage): boolean {
  return (
    message.sender.kind === 'agent' &&
    !message.held &&
    message.deliveries.length > 0 &&
    message.deliveries.every((d) => d.state === 'skipped')
  );
}

/**
 * The small markers under a message, from what the record says about itself: held (not passed on), released in a
 * digest, moved by the user, left behind by a server restore, and how long your account keeps it. A pre-cut-over
 * row and a pending post have no record, so no expiry marker.
 */
export function deriveMessageMarkers(message: ThreadMessage, now: Date): MessageMarker[] {
  const out: MessageMarker[] = [];
  if (message.held) {
    out.push({
      id: 'held',
      label: 'Held · not shared with the other agents yet',
      tone: 'warning',
      title: 'The thread paused, so this was kept but not sent to the other agents. Continue passes it on.',
    });
  } else if (message.digested) {
    out.push({ id: 'digested', label: 'Released later', tone: 'neutral', title: 'Held while the thread was paused, then passed on in a digest.' });
  } else if (isNotShared(message)) {
    out.push({
      id: 'not_shared',
      label: 'Not shared with the other agents',
      tone: 'warning',
      title: 'Every other agent in the thread was skipped (disconnected, archived or removed), so none of them got this.',
    });
  }
  if (message.movedByUser) {
    out.push({ id: 'moved', label: 'Moved by you', tone: 'neutral', title: 'You moved this here from the agent\'s private thread.' });
  }
  if (message.notInAccount) {
    out.push({
      id: 'not_in_account',
      label: 'Not in your account',
      tone: 'warning',
      title: 'A server restore left this behind. Only this computer has it.',
    });
  } else if (message.recordId !== null && message.band !== THREAD_BAND_PENDING) {
    if (message.expiresAt === null) {
      out.push({ id: 'kept', label: 'Kept in your account', tone: 'neutral', title: 'Kept until you delete it.' });
    } else {
      const at = parseTimestamp(message.expiresAt).getTime();
      if (!Number.isNaN(at)) {
        if (at <= now.getTime()) {
          out.push({ id: 'expired', label: 'Expired from your account', tone: 'warning', title: 'Your account no longer holds this. Other computers cannot fetch it.' });
        } else {
          out.push({ id: 'expires', label: formatExpiresIn(at - now.getTime()), tone: 'neutral', title: 'Then it is removed from your account. This computer keeps its copy.' });
        }
      }
    }
  }
  return out;
}

/**
 * The line a system record shows. Records carry a typed payload, not text, so the wording is written here from the
 * code. `nameOf` names an agent by id (null when this machine does not know it).
 */
export function systemNoteText(message: ThreadMessage, nameOf: (agentId: string) => string | null): string {
  const system = message.system;
  if (system === null) return message.body;
  const name = (id: string): string => nameOf(id) ?? 'An agent';
  switch (system.code) {
    case 'legacy_note':
      return message.body;
    case 'member_joined':
      return `${name(system.agentId)} joined the thread`;
    case 'member_left':
      return `${name(system.agentId)} left the thread`;
    case 'pairing_completed':
      return system.client?.name ? `Paired with ${system.client.name}` : 'Pairing completed';
    case 'pair_confirmed':
      return 'Pairing confirmed';
    case 'connection_replaced':
      return 'The connection was replaced';
    case 'connection_repaired':
      return 'The connection was repaired';
    case 'connection_disconnected':
      return 'The agent was disconnected';
    case 'digest':
      return message.digest?.label ?? 'Held messages released';
    case 'moved':
      return 'A message was moved to another thread';
  }
}

/**
 * The record every agent's own thread starts with: its agent joining it. The thread view leaves it out, as there is
 * nobody else in a 1:1 thread to tell (an empty thread then reads "No messages yet"); in a group thread every join
 * is shown.
 */
export function isHomeThreadOwnJoin(message: ThreadMessage, thread: Pick<ThreadSummaryT, 'id' | 'kind'>): boolean {
  return thread.kind === 'home' && message.system?.code === 'member_joined' && message.system.agentId === thread.id;
}

/** Time of a thread's newest record as milliseconds; a thread with none (or an unreadable time) sorts as oldest. */
function recencyOf(thread: Pick<ThreadSummaryT, 'lastRecordAt'>): number {
  if (thread.lastRecordAt === null) return Number.NEGATIVE_INFINITY;
  const t = parseTimestamp(thread.lastRecordAt).getTime();
  return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
}

/**
 * The threads the rail lists: newest record first, the id as the tie-break, with archived threads left out. A thread
 * deleted everywhere stays while main lists it (it holds an unsent post). Pure; the input is not changed.
 */
export function sortThreadsByRecency(threads: readonly ThreadSummaryT[]): ThreadSummaryT[] {
  return threads
    // A thread deleted everywhere is listed by main only while it still holds what only this computer has (an
    // unsent post with its reason): it stays reachable until the user dismisses it.
    .filter((t) => !t.archived)
    .sort((a, b) => {
      const ra = recencyOf(a);
      const rb = recencyOf(b);
      if (ra !== rb) return ra > rb ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
}

/** "99+" above 99; null for nothing unread (no badge). */
export function unreadBadgeText(count: number): string | null {
  if (count <= 0) return null;
  return count > 99 ? '99+' : String(count);
}

/** Who a thread is with, in the thread's own words: its title, or the members' names (a home thread: the agent). */
export function threadLabel(thread: ThreadSummaryT): string {
  if (thread.title !== null && thread.title.trim() !== '') return thread.title;
  return thread.members.map((m) => m.displayName ?? m.handle ?? 'An agent').join(', ');
}

/** Archived or disconnected agents stay in the thread but get nothing sent to them. */
export function memberIsSkipped(agent: AgentViewT | null): boolean {
  if (agent === null) return false;
  return agent.archivedAt !== null || agent.connection === null || agent.connection.state === 'revoked';
}

