import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { AgentMessageBubble } from '../AgentMessageBubble';
import {
  THREAD_BAND_PENDING,
  THREAD_BAND_SEQUENCED,
  threadOrderKey,
  type AgentThreadDigestView,
} from '../../../../../shared/types/persistentAgents';
import { makeDelivery, makeMessage, makeUserPost } from './fixtures';
import { formatClock } from '../agentsEnvFormat';

const NOW = Date.parse('2026-10-07T12:00:00Z');

function renderBubble(over: Parameters<typeof makeMessage>[0], state: 'verified' | 'revoked' | null = 'verified'): ReturnType<typeof render> {
  return render(<AgentMessageBubble message={makeMessage(over)} agentName="My dot" connectionState={state} now={NOW} />);
}

/** A pre-cut-over row the user wrote: band 0, the old send fields, the user as sender. */
const legacyOut = (over: Parameters<typeof makeMessage>[0]): Parameters<typeof makeMessage>[0] => ({
  direction: 'out',
  author: 'user',
  sender: { kind: 'user', agentId: null, handle: null, displayName: null },
  ...over,
});

describe('AgentMessageBubble', () => {
  it('an outbound message shows its receipt; an inbound one has none', () => {
    renderBubble(legacyOut({ id: 'o1', sendState: 'on_bridge' }));
    expect(screen.getByTestId('receipt-o1')).toHaveTextContent('On the bridge');
  });

  it('inbound messages carry no receipt', () => {
    renderBubble({ id: 'i1', direction: 'in' });
    expect(screen.queryByTestId('receipt-i1')).toBeNull();
  });

  it('Picked up shows the clock time', () => {
    const pickedUpAt = '2026-10-07T11:30:00.000Z';
    renderBubble(legacyOut({ id: 'o2', sendState: 'on_bridge', pickedUpAt }));
    expect(screen.getByTestId('receipt-o2')).toHaveTextContent(`Picked up ${formatClock(pickedUpAt, new Date(NOW))}`);
  });

  it('an accepted brief reads Accepted and a declined one Declined', () => {
    const { unmount } = renderBubble(legacyOut({ id: 'b1', kind: 'brief', sendState: 'on_bridge', remoteAck: 'acked' }));
    expect(screen.getByTestId('receipt-b1')).toHaveTextContent('Accepted');
    expect(screen.getByText('Brief')).toBeInTheDocument();
    unmount();
    renderBubble(legacyOut({ id: 'b2', kind: 'brief', sendState: 'on_bridge', remoteAck: 'declined' }));
    expect(screen.getByTestId('receipt-b2')).toHaveTextContent('Declined');
  });

  it('a queued message to a revoked connection says it is waiting', () => {
    renderBubble(legacyOut({ id: 'q', sendState: 'queued' }), 'revoked');
    expect(screen.getByTestId('receipt-q')).toHaveTextContent('Waiting · agent disconnected');
  });

  it('an inbound body is shown as exact literal text, never as markup', () => {
    const body = '<script>alert(1)</script> **bold** [x](https://evil)';
    const { container } = renderBubble({ id: 'x', body });
    expect(screen.getByText(body)).toBeInTheDocument();
    const bubble = screen.getByTestId('message-x');
    expect(bubble.querySelector('script')).toBeNull();
    expect(bubble.querySelector('strong')).toBeNull();
    expect(bubble.querySelector('a')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
  });

  describe('links', () => {
    const openExternal = vi.fn();
    beforeEach(() => {
      openExternal.mockReset();
      (window as unknown as { electronAPI: { openExternal: typeof openExternal } }).electronAPI = { openExternal };
    });
    afterEach(() => {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    });

    it('shows the domain and a truncated URL; clicking opens only through openExternal', () => {
      const url = `https://github.com/org/repo/pull/${'1'.repeat(120)}`;
      renderBubble({ links: [{ url, domain: 'github.com' }] });
      expect(screen.getByText('github.com')).toBeInTheDocument();
      const shown = screen.getByText(/^https:\/\/github\.com\/org\/repo\/pull\/1+…$/);
      expect(shown.textContent?.length).toBe(78);
      fireEvent.click(screen.getByText('github.com'));
      expect(openExternal).toHaveBeenCalledWith(url);
    });

    it('a javascript: link renders inert and a click does nothing', () => {
      renderBubble({ links: [{ url: 'javascript:alert(1)', domain: 'x' }] });
      expect(screen.getByText('unsupported link')).toBeInTheDocument();
      fireEvent.click(screen.getByText('unsupported link'));
      expect(openExternal).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: /javascript/ })).toBeNull();
    });

    it('shows a punycode domain for a lookalike host', () => {
      renderBubble({ links: [{ url: 'https://xn--pple-43d.com/login', domain: 'xn--pple-43d.com' }] });
      expect(screen.getByText('xn--pple-43d.com')).toBeInTheDocument();
    });
  });

  it('a system note renders its body verbatim as plain text', () => {
    const body = 'A message from this agent expired on the cyboflow Bridge before this computer collected it.';
    renderBubble({ id: 's', direction: 'local', author: 'local', kind: 'system', body });
    expect(screen.getByTestId('message-s')).toHaveTextContent(body);
  });

  it('a system note with markup in it stays text', () => {
    renderBubble({ id: 's2', direction: 'in', author: 'relay', kind: 'system', body: '<b>paired</b>' });
    expect(screen.getByTestId('message-s2').querySelector('b')).toBeNull();
    expect(screen.getByText('<b>paired</b>')).toBeInTheDocument();
  });

  it('a body over 2000 characters is collapsed and expands on demand', () => {
    const body = 'a'.repeat(2500);
    renderBubble({ body });
    expect(screen.queryByText(body)).toBeNull();
    fireEvent.click(screen.getByText('Show all (2500 characters)'));
    expect(screen.getByText(body)).toBeInTheDocument();
  });

  it('labels a delivery report and lists its pull request link with the domain', () => {
    renderBubble({
      kind: 'delivery_report',
      body: 'Opened a PR',
      delivery: { prUrl: 'https://github.com/o/r/pull/9', prDomain: 'github.com', summary: null, briefId: null },
    });
    expect(screen.getByText('My dot reported a pull request')).toBeInTheDocument();
    expect(screen.getByText('github.com')).toBeInTheDocument();
  });

  describe('sender identity', () => {
    it('names an agent\'s message by the sender on the message, falling back to the agent name given', () => {
      const { unmount } = renderBubble({ sender: { kind: 'agent', agentId: 'a2', handle: 'muse', displayName: 'Muse' } });
      expect(screen.getByText('Muse')).toBeInTheDocument();
      expect(screen.queryByText('My dot')).toBeNull();
      unmount();
      renderBubble({ sender: { kind: 'agent', agentId: 'a2', handle: 'muse', displayName: null } });
      expect(screen.getByText('muse')).toBeInTheDocument();
      cleanup();
      renderBubble({ sender: { kind: 'agent', agentId: 'a9', handle: null, displayName: null } });
      expect(screen.getByText('My dot')).toBeInTheDocument();
    });

    it('a sender name with markup stays text', () => {
      renderBubble({ sender: { kind: 'agent', agentId: 'a2', handle: null, displayName: '<img src=x onerror=alert(1)>' } });
      const bubble = screen.getByTestId('message-m1');
      expect(bubble.querySelector('img')).toBeNull();
      expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
    });

    it('a delivery report names its sender', () => {
      renderBubble({
        kind: 'delivery_report',
        sender: { kind: 'agent', agentId: 'a2', handle: 'muse', displayName: 'Muse' },
        delivery: { prUrl: 'https://github.com/o/r/pull/9', prDomain: 'github.com', summary: null, briefId: null },
      });
      expect(screen.getByText('Muse reported a pull request')).toBeInTheDocument();
    });

    it('only the user\'s own post is outbound, whatever the legacy direction says', () => {
      renderBubble({ id: 'x', direction: 'out', sender: { kind: 'agent', agentId: 'a1', handle: null, displayName: null } });
      expect(screen.getByTestId('message-x')).not.toHaveClass('ml-auto');
      expect(screen.queryByTestId('receipt-x')).toBeNull();
    });
  });

  describe('post state and delivery receipts', () => {
    const cases: Array<[string, Parameters<typeof makeDelivery>[0], string]> = [
      ['queued', { state: 'queued' }, 'Queued'],
      ['on_bridge', { state: 'on_bridge' }, 'On the bridge'],
      ['accepted', { state: 'accepted' }, 'Accepted'],
      ['declined', { state: 'declined' }, 'Declined'],
      ['held', { state: 'held' }, 'Held'],
      ['expired', { state: 'expired' }, 'Expired'],
      ['too_large', { state: 'too_large' }, 'Too large for the agent'],
      ['skipped (disconnected)', { state: 'skipped', reason: 'disconnected' }, 'Skipped · agent disconnected'],
      ['skipped (archived)', { state: 'skipped', reason: 'archived' }, 'Skipped · agent archived'],
    ];
    for (const [name, delivery, label] of cases) {
      it(`a single ${name} delivery reads ${label}`, () => {
        renderBubble(makeUserPost({ id: 'u1', deliveries: [makeDelivery(delivery)] }));
        expect(screen.getByTestId('receipt-u1')).toHaveTextContent(label);
      });
    }

    it('picked up shows the clock time of the pickup', () => {
      const at = '2026-10-07T11:30:00.000Z';
      renderBubble(makeUserPost({ id: 'u2', deliveries: [makeDelivery({ state: 'picked_up', at })] }));
      expect(screen.getByTestId('receipt-u2')).toHaveTextContent(`Picked up ${formatClock(at, new Date(NOW))}`);
    });

    it('a queued delivery to a revoked connection says it is waiting', () => {
      renderBubble(makeUserPost({ id: 'u3', deliveries: [makeDelivery({ state: 'queued' })] }), 'revoked');
      expect(screen.getByTestId('receipt-u3')).toHaveTextContent('Waiting · agent disconnected');
    });

    it('a posted record whose deliveries are not synced yet reads Sent', () => {
      renderBubble(makeUserPost({ id: 'u4', deliveries: [] }));
      expect(screen.getByTestId('receipt-u4')).toHaveTextContent('Sent');
    });

    it('a pending local post reads Sending…, and has no Resend', () => {
      renderBubble(
        makeUserPost({
          id: 'p1',
          band: THREAD_BAND_PENDING,
          seq: null,
          epoch: null,
          recordId: null,
          orderKey: threadOrderKey(THREAD_BAND_PENDING, 1),
          postState: 'pending',
          deliveries: [],
        }),
      );
      expect(screen.getByTestId('receipt-p1')).toHaveTextContent('Sending…');
      expect(screen.queryByTestId('resend-p1')).toBeNull();
    });

    it('a pending post says why it waits when threads are paused, nobody is signed in, or the thread is another account\'s', () => {
      const pending = makeUserPost({ id: 'p2', band: THREAD_BAND_PENDING, postState: 'pending', recordId: null, deliveries: [] });
      for (const [status, text] of [
        ['paused', 'Waiting · threads paused'],
        ['not_signed_in', 'Waiting · sign in to send'],
        ['other_account', 'Waiting · another account'],
      ] as const) {
        const { unmount } = render(
          <AgentMessageBubble message={pending} agentName="My dot" connectionState="verified" now={NOW} threadStatus={status} />,
        );
        expect(screen.getByTestId('receipt-p2')).toHaveTextContent(text);
        unmount();
      }
    });

    it('a pending post being retried says Retrying…', () => {
      renderBubble(
        makeUserPost({
          id: 'p3',
          band: THREAD_BAND_PENDING,
          postState: 'pending',
          sendAttempts: 2,
          nextAttemptAt: new Date(NOW + 60_000).toISOString(),
          deliveries: [],
        }),
      );
      expect(screen.getByTestId('receipt-p3')).toHaveTextContent('Retrying…');
    });

    it('a failed post reads Not sent with its reason and a Resend that resends it by id', () => {
      const onResend = vi.fn();
      render(
        <AgentMessageBubble
          message={makeUserPost({ id: 'f1', postState: 'failed', lastError: 'This thread was deleted.', deliveries: [] })}
          agentName="My dot"
          connectionState="verified"
          now={NOW}
          onResend={onResend}
        />,
      );
      expect(screen.getByTestId('receipt-f1')).toHaveTextContent('Not sent');
      expect(screen.getByTestId('receipt-detail-f1')).toHaveTextContent('This thread was deleted.');
      fireEvent.click(screen.getByTestId('resend-f1'));
      expect(onResend).toHaveBeenCalledWith('f1');
    });

    it('a failed post with no recorded reason still reads Not sent', () => {
      renderBubble(makeUserPost({ id: 'f2', postState: 'failed', lastError: null, deliveries: [] }));
      expect(screen.getByTestId('receipt-f2')).toHaveTextContent('Not sent');
      expect(screen.queryByTestId('receipt-detail-f2')).toBeNull();
    });

    it('an outcome-unknown post says so, explains it, and offers Resend', () => {
      const onResend = vi.fn();
      render(
        <AgentMessageBubble
          message={makeUserPost({ id: 'ou', postState: 'outcome_unknown', deliveries: [] })}
          agentName="My dot"
          connectionState="verified"
          now={NOW}
          onResend={onResend}
        />,
      );
      expect(screen.getByTestId('receipt-ou')).toHaveTextContent('Outcome unknown');
      expect(screen.getByTestId('receipt-detail-ou')).toHaveTextContent('may not have arrived');
      fireEvent.click(screen.getByTestId('resend-ou'));
      expect(onResend).toHaveBeenCalledWith('ou');
    });

    it('shows no Resend button unless a handler is given', () => {
      renderBubble(makeUserPost({ id: 'ou2', postState: 'outcome_unknown', deliveries: [] }));
      expect(screen.queryByTestId('resend-ou2')).toBeNull();
    });

    it('several deliveries read as Picked up by N of M, skipped members left out', () => {
      renderBubble(
        makeUserPost({
          id: 'g1',
          deliveries: [
            makeDelivery({ agentId: 'a1', state: 'picked_up' }),
            makeDelivery({ agentId: 'a2', state: 'on_bridge' }),
            makeDelivery({ agentId: 'a3', state: 'skipped', reason: 'disconnected' }),
          ],
          receipt: { pickedUp: 1, of: 2, skipped: 1 },
        }),
      );
      expect(screen.getByTestId('receipt-g1')).toHaveTextContent('Picked up by 1 of 2 · 1 skipped');
    });

    it('three deliveries (two picked up, one queued) read Picked up by 2 of 3, and expand to a row per member', () => {
      render(
        <AgentMessageBubble
          message={makeUserPost({
            id: 'g3',
            deliveries: [
              makeDelivery({ agentId: 'a1', state: 'picked_up' }),
              makeDelivery({ agentId: 'a2', state: 'accepted' }),
              makeDelivery({ agentId: 'a3', state: 'queued' }),
            ],
          })}
          agentName="My dot"
          connectionState="verified"
          now={NOW}
          nameOf={(id) => ({ a1: 'Duet', a2: 'Muse', a3: 'Dot' })[id] ?? null}
        />,
      );
      expect(screen.getByTestId('receipt-g3')).toHaveTextContent('Picked up by 2 of 3');
      expect(screen.queryByTestId('receipt-rows-g3')).toBeNull();
      fireEvent.click(screen.getByTestId('receipt-expand-g3'));
      const rows = screen.getByTestId('receipt-rows-g3');
      expect(rows.querySelectorAll('li')).toHaveLength(3);
      expect(screen.getByTestId('receipt-row-g3-a1')).toHaveTextContent('Duet');
      expect(screen.getByTestId('receipt-row-g3-a1')).toHaveTextContent('Picked up');
      expect(screen.getByTestId('receipt-row-g3-a2')).toHaveTextContent('Muse');
      expect(screen.getByTestId('receipt-row-g3-a2')).toHaveTextContent('Accepted');
      expect(screen.getByTestId('receipt-row-g3-a3')).toHaveTextContent('Dot');
      expect(screen.getByTestId('receipt-row-g3-a3')).toHaveTextContent('Queued');
      fireEvent.click(screen.getByTestId('receipt-expand-g3'));
      expect(screen.queryByTestId('receipt-rows-g3')).toBeNull();
    });

    it('an expired delivery shows Expired in the expanded rows, and a one-delivery receipt has no expand control', () => {
      renderBubble(
        makeUserPost({
          id: 'g4',
          deliveries: [makeDelivery({ agentId: 'a1', state: 'picked_up' }), makeDelivery({ agentId: 'a2', state: 'expired' })],
        }),
      );
      fireEvent.click(screen.getByTestId('receipt-expand-g4'));
      expect(screen.getByTestId('receipt-row-g4-a2')).toHaveTextContent('Expired');
      cleanup();
      renderBubble(makeUserPost({ id: 'g5' }));
      expect(screen.queryByTestId('receipt-expand-g5')).toBeNull();
    });

    it('an agent\'s message has no receipt', () => {
      renderBubble(makeMessage({ id: 'i2', band: THREAD_BAND_SEQUENCED, deliveries: [makeDelivery()] }));
      expect(screen.queryByTestId('receipt-i2')).toBeNull();
    });
  });

  describe('group threads', () => {
    const members = [
      { agentId: 'a1', handle: 'duet', displayName: 'Duet', vendor: 'anthropic-duet' as const, joinedSeq: 0 },
      { agentId: 'a2', handle: 'muse', displayName: 'Muse', vendor: 'meta-muse' as const, joinedSeq: 0 },
    ];
    const agentMsg = (over: Parameters<typeof makeMessage>[0]) =>
      makeMessage({ sender: { kind: 'agent', agentId: 'a2', handle: 'muse', displayName: 'Muse' }, ...over });
    const bubble = (message: ReturnType<typeof makeMessage>, group = true) =>
      render(<AgentMessageBubble message={message} agentName="x" connectionState="verified" now={NOW} members={members} group={group} />);

    it('an agent message shows its name and handle, and "to @handle" for who it addresses', () => {
      bubble(agentMsg({ id: 'ga', addressed: { all: false, agentIds: ['a1'] } }));
      expect(screen.getByTestId('sender-ga')).toHaveTextContent('Muse');
      expect(screen.getByTestId('message-ga')).toHaveTextContent('@muse');
      expect(screen.getByTestId('addressed-ga')).toHaveTextContent('to @duet');
    });

    it('no addressed line when nobody is addressed, and ids this computer does not know are left out', () => {
      bubble(agentMsg({ id: 'gb', addressed: { all: false, agentIds: [] } }));
      expect(screen.queryByTestId('addressed-gb')).toBeNull();
      cleanup();
      bubble(agentMsg({ id: 'gc', addressed: { all: false, agentIds: ['a9', 'a1'] } }));
      expect(screen.getByTestId('addressed-gc')).toHaveTextContent('to @duet');
      expect(screen.getByTestId('addressed-gc')).not.toHaveTextContent('a9');
    });

    it('the user\'s message with mentions shows who it names', () => {
      bubble(makeUserPost({ id: 'gu', addressed: { all: false, agentIds: ['a1', 'a2'] } }));
      expect(screen.getByTestId('addressed-gu')).toHaveTextContent('to @duet, @muse');
    });

    it('a handle with markup is shown as text', () => {
      render(
        <AgentMessageBubble
          message={agentMsg({ id: 'gx', sender: { kind: 'agent', agentId: 'a2', handle: '<b>x</b>', displayName: '<i>Muse</i>' } })}
          agentName="x"
          connectionState="verified"
          now={NOW}
          members={members}
          group
        />,
      );
      const el = screen.getByTestId('message-gx');
      expect(el.querySelector('b')).toBeNull();
      expect(el.querySelector('i')).toBeNull();
      expect(el).toHaveTextContent('<i>Muse</i>');
    });

    it('a one-member thread keeps the plain sender line (no handle, no avatar)', () => {
      bubble(agentMsg({ id: 'gp' }), false);
      expect(screen.getByTestId('message-gp')).not.toHaveTextContent('@muse');
    });

    it('a message every other member was skipped for says it was not shared; a normal one never does', () => {
      bubble(agentMsg({ id: 'ns', deliveries: [makeDelivery({ agentId: 'a1', state: 'skipped', reason: 'disconnected' })] }));
      expect(screen.getByTestId('marker-not_shared-ns')).toHaveTextContent('Not shared with the other agents');
      cleanup();
      bubble(agentMsg({ id: 'ok', deliveries: [makeDelivery({ agentId: 'a1', state: 'picked_up' })] }));
      expect(screen.queryByTestId('marker-not_shared-ok')).toBeNull();
      expect(screen.queryByTestId('marker-held-ok')).toBeNull();
      cleanup();
      bubble(agentMsg({ id: 'none', deliveries: [] }));
      expect(screen.queryByTestId(/^marker-(held|not_shared)/)).toBeNull();
    });

    it('a held message shows the held marker and not the not-shared one', () => {
      bubble(agentMsg({ id: 'hh', held: true, deliveries: [makeDelivery({ agentId: 'a1', state: 'held' })] }));
      expect(screen.getByTestId('marker-held-hh')).toBeInTheDocument();
      expect(screen.queryByTestId('marker-not_shared-hh')).toBeNull();
    });
  });

  describe('move to thread', () => {
    it('an agent\'s private message with targets offers Move to thread…, which hands the message back', () => {
      const onMove = vi.fn();
      const m = makeMessage({ id: 'mv', moveTargetThreadIds: ['th_g'] });
      render(<AgentMessageBubble message={m} agentName="x" connectionState="verified" now={NOW} onMoveToThread={onMove} />);
      fireEvent.click(screen.getByTestId('move-to-thread-mv'));
      expect(onMove).toHaveBeenCalledWith(m);
    });

    it('no action without targets, without a handler, or on the user\'s own post', () => {
      const onMove = vi.fn();
      const { unmount } = render(
        <AgentMessageBubble message={makeMessage({ id: 'n1' })} agentName="x" connectionState="verified" now={NOW} onMoveToThread={onMove} />,
      );
      expect(screen.queryByTestId('move-to-thread-n1')).toBeNull();
      unmount();
      const { unmount: u2 } = render(
        <AgentMessageBubble message={makeMessage({ id: 'n2', moveTargetThreadIds: ['th_g'] })} agentName="x" connectionState="verified" now={NOW} />,
      );
      expect(screen.queryByTestId('move-to-thread-n2')).toBeNull();
      u2();
      render(
        <AgentMessageBubble message={makeUserPost({ id: 'n3', moveTargetThreadIds: ['th_g'] })} agentName="x" connectionState="verified" now={NOW} onMoveToThread={onMove} />,
      );
      expect(screen.queryByTestId('move-to-thread-n3')).toBeNull();
    });

    it('a moved message carries the "moved by you" marker and the sender it had', () => {
      const members = [{ agentId: 'a2', handle: 'muse', displayName: 'Muse', vendor: 'meta-muse' as const, joinedSeq: 0 }];
      render(
        <AgentMessageBubble
          message={makeMessage({ id: 'mb', movedByUser: true, sender: { kind: 'agent', agentId: 'a2', handle: 'muse', displayName: 'Muse' } })}
          agentName="x"
          connectionState="verified"
          now={NOW}
          members={members}
          group
        />,
      );
      expect(screen.getByTestId('marker-moved-mb')).toHaveTextContent('Moved by you');
      expect(screen.getByTestId('sender-mb')).toHaveTextContent('Muse');
    });
  });

  describe('digest rows', () => {
    const digest = (over: Partial<AgentThreadDigestView> = {}) => ({
      reason: 'continue' as const,
      round: 2,
      recordIds: ['rec_1', 'rec_2', 'rec_3'],
      messageIds: ['h1', null, 'h3'] as Array<string | null>,
      forAgentId: null,
      part: 1,
      parts: 1,
      label: '3 held messages released',
      ...over,
    });
    const sys = (over: Parameters<typeof makeMessage>[0]) =>
      makeMessage({
        direction: 'in',
        author: 'relay',
        kind: 'system',
        body: '',
        sender: { kind: 'system', agentId: null, handle: null, displayName: null },
        systemCode: 'digest',
        system: { code: 'digest', reason: 'continue', round: 2, recordIds: ['rec_1'], forAgentId: null, part: 1, parts: 1 },
        ...over,
      });

    it('reads "N held messages released" and links to the first one this machine holds', () => {
      const onShow = vi.fn();
      render(
        <AgentMessageBubble message={sys({ id: 'dg', digest: digest() })} agentName="x" connectionState="verified" now={NOW} onShowMessage={onShow} />,
      );
      expect(screen.getByTestId('message-dg')).toHaveTextContent('3 held messages released');
      fireEvent.click(screen.getByTestId('digest-show-dg'));
      expect(onShow).toHaveBeenCalledWith('h1');
    });

    it('a split digest says which part it is; a digest folding nothing held here has no link', () => {
      render(
        <AgentMessageBubble
          message={sys({ id: 'dp', digest: digest({ part: 2, parts: 3, label: '1 held message released (part 2 of 3)', messageIds: [null] }) })}
          agentName="x"
          connectionState="verified"
          now={NOW}
          onShowMessage={vi.fn()}
        />,
      );
      expect(screen.getByTestId('message-dp')).toHaveTextContent('1 held message released (part 2 of 3)');
      expect(screen.queryByTestId('digest-show-dp')).toBeNull();
    });

    it('a join digest keeps its own wording', () => {
      render(
        <AgentMessageBubble
          message={sys({ id: 'dj', digest: digest({ reason: 'join', label: 'Shared the last 20 messages with a new member' }) })}
          agentName="x"
          connectionState="verified"
          now={NOW}
        />,
      );
      expect(screen.getByTestId('message-dj')).toHaveTextContent('Shared the last 20 messages with a new member');
    });
  });

  describe('markers', () => {
    it('shows held, released, moved, not in your account, kept and expiry from the record', () => {
      const { unmount } = renderBubble(makeMessage({ id: 'h', held: true }));
      expect(screen.getByTestId('marker-held-h')).toHaveTextContent('Held · not shared with the other agents yet');
      unmount();
      const r2 = renderBubble(makeMessage({ id: 'd', digested: true, movedByUser: true }));
      expect(screen.getByTestId('marker-digested-d')).toBeInTheDocument();
      expect(screen.getByTestId('marker-moved-d')).toHaveTextContent('Moved by you');
      r2.unmount();
      const r3 = renderBubble(makeMessage({ id: 'n', notInAccount: true, recordId: 'rec_1', expiresAt: null }));
      expect(screen.getByTestId('marker-not_in_account-n')).toHaveTextContent('Not in your account');
      expect(screen.queryByTestId('marker-kept-n')).toBeNull();
      r3.unmount();
      const r4 = renderBubble(makeMessage({ id: 'k', recordId: 'rec_2', expiresAt: null }));
      expect(screen.getByTestId('marker-kept-k')).toHaveTextContent('Kept in your account');
      r4.unmount();
      const r5 = renderBubble(makeMessage({ id: 'e', recordId: 'rec_3', expiresAt: new Date(NOW + 3 * 86_400_000 + 1000).toISOString() }));
      expect(screen.getByTestId('marker-expires-e')).toHaveTextContent('Expires in 3 days');
      r5.unmount();
      renderBubble(makeMessage({ id: 'x', recordId: 'rec_4', expiresAt: new Date(NOW - 1000).toISOString() }));
      expect(screen.getByTestId('marker-expired-x')).toHaveTextContent('Expired from your account');
    });

    it('a pre-cut-over row has no record, so no kept or expiry marker; the same row with a record has one', () => {
      const { unmount } = renderBubble(makeMessage({ id: 'old', body: 'written before the cut-over', recordId: null }));
      expect(screen.getByTestId('message-old')).toHaveTextContent('written before the cut-over');
      expect(screen.queryByTestId(/^marker-/)).toBeNull();
      unmount();
      renderBubble(makeMessage({ id: 'old', body: 'written before the cut-over', recordId: 'rec_9', epoch: 1, seq: 9, expiresAt: null }));
      expect(screen.getByTestId('message-old')).toHaveTextContent('written before the cut-over');
      expect(screen.getByTestId('marker-kept-old')).toHaveTextContent('Kept in your account');
    });
  });

  describe('system records', () => {
    const sys = (over: Parameters<typeof makeMessage>[0]) =>
      makeMessage({ direction: 'in', author: 'relay', kind: 'system', body: '', sender: { kind: 'system', agentId: null, handle: null, displayName: null }, ...over });

    it('writes a typed record\'s line from its code, naming members it knows', () => {
      renderBubble(
        sys({ id: 'j', systemCode: 'member_joined', system: { code: 'member_joined', agentId: 'a2', shareLast: 20 } }),
      );
      expect(screen.getByTestId('message-j')).toHaveTextContent('An agent joined the thread');
      cleanup();
      render(
        <AgentMessageBubble
          message={sys({ id: 'j2', systemCode: 'member_left', system: { code: 'member_left', agentId: 'a2' } })}
          agentName="My dot"
          connectionState="verified"
          now={NOW}
          nameOf={(id) => (id === 'a2' ? 'Muse' : null)}
        />,
      );
      expect(screen.getByTestId('message-j2')).toHaveTextContent('Muse left the thread');
    });

    it('shows a digest as its label and a pairing note with the client name as plain text', () => {
      renderBubble(
        sys({
          id: 'dg',
          systemCode: 'digest',
          system: { code: 'digest', reason: 'held', round: 2, recordIds: ['r1'], forAgentId: null, part: 1, parts: 1 },
          digest: { reason: 'held', round: 2, recordIds: ['r1'], messageIds: ['m1'], forAgentId: null, part: 1, parts: 1, label: '1 held message released' },
        }),
      );
      expect(screen.getByTestId('message-dg')).toHaveTextContent('1 held message released');
      cleanup();
      renderBubble(
        sys({
          id: 'pc',
          systemCode: 'pairing_completed',
          system: { code: 'pairing_completed', connectionId: 'c1', client: { name: '<b>Muse</b>', redirectHost: 'x.example' } },
        }),
      );
      expect(screen.getByTestId('message-pc').querySelector('b')).toBeNull();
      expect(screen.getByTestId('message-pc')).toHaveTextContent('Paired with <b>Muse</b>');
    });

    it('a legacy note keeps its text', () => {
      renderBubble(sys({ id: 'ln', body: 'Imported note', systemCode: 'legacy_note', system: { code: 'legacy_note' } }));
      expect(screen.getByTestId('message-ln')).toHaveTextContent('Imported note');
    });
  });
});
