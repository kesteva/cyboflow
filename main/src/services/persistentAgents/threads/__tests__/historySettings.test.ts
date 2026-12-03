/**
 * HistorySettings against the in-memory thread store double, two machines on one account: the history option (on
 * needs the disclosure acknowledged, off works without the entitlement), the expiry each record gets when it is
 * written, kept size and quota from the account state (on the other machine through the feed's account row), the
 * quota fallback, and "Delete history in my account" through the delete ledger.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeThreadsRelay } from '../../connectors/bridge/__tests__/fakeThreadsRelay';
import { THREADS_ERROR_CODES as CODE, THREADS_ROUTE_NAMES as ROUTE } from '../../threadsContract';
import { ConnectorError } from '../../connectorErrors';
import { InvalidAgentInputError } from '../../errors';
import { HISTORY_DISCLOSURE_VERSION } from '../../../../../../shared/types/persistentAgents';
import { UNKNOWN_HISTORY_VIEW } from '../historySettings';
import {
  AGENT_A,
  SharedClock,
  afterAnswer,
  bodies,
  localRows,
  makeMachine,
  registerAgents,
  routesSince,
  type Machine,
  relayRecords,
} from './threadsHarness';

let relay: FakeThreadsRelay;
let clock: SharedClock;
let a: Machine;
let b: Machine;
const ACK = { acknowledgedDisclosureVersion: HISTORY_DISCLOSURE_VERSION };

beforeEach(async () => {
  relay = new FakeThreadsRelay();
  clock = new SharedClock(relay);
  a = makeMachine(relay, clock, { name: 'a' });
  b = makeMachine(relay, clock, { name: 'b' });
  await registerAgents(relay, a.device, [AGENT_A]);
  for (const m of [a, b]) {
    m.feed.start();
    m.outbox.start();
    await m.feed.runNow();
    await m.feed.noteThreadOpen(AGENT_A);
  }
});

afterEach(() => {
  for (const m of [a, b]) {
    m.feed.stop();
    m.outbox.stop();
    m.deletes.stop();
    m.raw.close();
  }
});

const rowOf = (m: Machine, body: string) => localRows(m, AGENT_A).find((r) => r.body === body);

describe('the history option', () => {
  it('is unknown before the account state is known, and when signed out', () => {
    const fresh = makeMachine(relay, clock, { name: 'fresh' });
    try {
      expect(fresh.history.current()).toEqual(UNKNOWN_HISTORY_VIEW);
      fresh.device.signedIn = false;
      expect(fresh.history.current()).toEqual(UNKNOWN_HISTORY_VIEW);
    } finally {
      fresh.raw.close();
    }
    expect(a.history.current()).toMatchObject({ known: true, enabled: false, keptBytes: 0, historyGeneration: 1 });
  });

  it('on needs the disclosure acknowledged; records written from then on are kept; off again: new ones expire, kept ones stay', async () => {
    await expect(a.history.setEnabled({ enabled: true })).rejects.toBeInstanceOf(InvalidAgentInputError);
    await expect(a.history.setEnabled({ enabled: true, acknowledgedDisclosureVersion: HISTORY_DISCLOSURE_VERSION + 1 }))
      .rejects.toBeInstanceOf(InvalidAgentInputError);
    relay.vendorPost(AGENT_A, { body: 'before' });
    expect(await a.history.setEnabled({ enabled: true, ...ACK })).toMatchObject({ known: true, enabled: true });
    relay.vendorPost(AGENT_A, { body: 'kept' });
    // The other machine follows through the feed's account row.
    await b.feed.runNow();
    expect(b.history.current()).toMatchObject({ enabled: true });
    expect(b.history.current().keptBytes).toBeGreaterThan(0);
    expect(rowOf(b, 'before')?.expires_at).not.toBeNull();
    expect(rowOf(b, 'kept')?.expires_at).toBeNull();

    expect(await b.history.setEnabled({ enabled: false })).toMatchObject({ enabled: false });
    relay.vendorPost(AGENT_A, { body: 'after' });
    await a.feed.runNow();
    expect(a.history.current()).toMatchObject({ enabled: false });
    // Switching never changes a record already written.
    expect(rowOf(a, 'kept')?.expires_at).toBeNull();
    expect(rowOf(a, 'after')?.expires_at).not.toBeNull();
    expect(relayRecords(relay, AGENT_A).map((r) => [r.body, r.expiresAt === null])).toEqual([['before', false], ['kept', true], ['after', false]]);
  });

  it('off, refresh and delete work while the entitlement gate is closed; on does not', async () => {
    await a.history.setEnabled({ enabled: true, ...ACK });
    a.device.availabilityOverride = { state: 'not_entitled', message: null, retryAt: null };
    relay.entitled = false;
    await expect(a.history.setEnabled({ enabled: true, ...ACK })).rejects.toBeInstanceOf(ConnectorError);
    const from = relay.requests.length;
    expect(await a.history.setEnabled({ enabled: false })).toMatchObject({ enabled: false });
    expect(await a.history.refresh()).toMatchObject({ known: true, enabled: false });
    expect(await a.history.deleteHistory()).toMatchObject({ state: 'pending' });
    expect(routesSince(relay, a.device.deviceId, from)).toEqual([ROUTE.putSettings, ROUTE.getState, ROUTE.deleteHistory]);
    expect(relay.requests.slice(from).every((r) => r.outcome === 'ok')).toBe(true);
  });

  it('refresh reads kept size and quota from cyboflow cloud; a state from another epoch is not applied', async () => {
    relay.setQuota(5_000);
    expect(await a.history.refresh()).toMatchObject({ quotaBytes: 5_000 });
    relay.restore(relay.checkpoint());
    relay.setQuota(7_000);
    expect(await a.history.refresh()).toMatchObject({ quotaBytes: 5_000 });
    await a.feed.runNow();
    expect(a.history.current()).toMatchObject({ quotaBytes: 7_000 });
  });

  it("an answer that lands after the feed applied another machine's newer state is not written over it", async () => {
    // A switches on; before A's answer arrives, B switches off and A's feed applies B's state.
    let restore = afterAnswer(a, ROUTE.putSettings, async () => {
      await b.history.setEnabled({ enabled: false });
      await a.feed.runNow();
    });
    expect(await a.history.setEnabled({ enabled: true, ...ACK })).toMatchObject({ enabled: false });
    restore();
    expect(relay.accountState().history).toBe('off');
    // A state read before "Delete history in my account" lands after the feed brought the new generation.
    restore = afterAnswer(a, ROUTE.getState, async () => {
      await b.history.deleteHistory();
      relay.completeOperations();
      await a.feed.runNow();
    });
    expect(await a.history.refresh()).toMatchObject({ historyGeneration: 2 });
    restore();
    expect(relay.accountState().historyGeneration).toBe(2);
  });

  it('quota fallback: at the kept quota a new record gets a 7-day expiry and is flagged, and both machines show history full', async () => {
    await a.history.setEnabled({ enabled: true, ...ACK });
    // 'fits' is 4 bytes: it fills the quota exactly, so the account is full and the next record falls back.
    relay.setQuota(4);
    relay.vendorPost(AGENT_A, { body: 'fits' });
    relay.vendorPost(AGENT_A, { body: 'over the quota now' });
    for (const m of [a, b]) {
      await m.feed.runNow();
      expect(m.history.current()).toMatchObject({ enabled: true, historyFull: true, quotaBytes: 4, keptBytes: 4 });
      expect(rowOf(m, 'fits')).toMatchObject({ expires_at: null, quota_fallback: 0 });
      expect(rowOf(m, 'over the quota now')?.quota_fallback).toBe(1);
      expect(rowOf(m, 'over the quota now')?.expires_at).not.toBeNull();
    }
    // Posting is not blocked by the kept quota.
    await a.store.enqueueThreadPost(a.identity, AGENT_A, { body: 'still posting' });
    await a.outbox.runNow();
    expect(relayRecords(relay, AGENT_A).map((r) => r.body)).toContain('still posting');
  });
});

describe('Delete history in my account', () => {
  it('a ledger delete with its generation bound: kept records go on both machines, threads, pending posts and local rows stay', async () => {
    await a.history.setEnabled({ enabled: true, ...ACK });
    relay.vendorPost(AGENT_A, { body: 'secret' });
    for (const m of [a, b]) await m.feed.runNow();
    a.raw.prepare(
      `INSERT INTO persistent_agent_thread_messages (id, thread_id, band, order_key, record_kind, sender_kind, body,
         legacy_direction, created_at, updated_at)
       VALUES ('legacy-1', ?, 0, 1, 'message', 'agent', 'from before threads', 'in', '2026-12-02T12:00:00.000Z', '2026-12-02T12:00:00.000Z')`,
    ).run(AGENT_A);
    // A post B has not sent yet (B is offline from cyboflow cloud for now).
    b.device.signedIn = false;
    await b.store.enqueueThreadPost(b.identity, AGENT_A, { body: 'waiting on b' });

    const out = await a.history.deleteHistory();
    expect(out.state).toBe('pending');
    expect(a.store.listThreadDeleteLedgerRows(a.identity)).toEqual([
      expect.objectContaining({ op_id: out.opId, kind: 'delete_history', history_generation: 2, sent_epoch: 1 }),
    ]);
    expect(a.history.current().deletePending).toBe(true);
    relay.completeOperations();
    await a.feed.runNow();
    expect(a.history.current()).toMatchObject({ deletePending: false, historyGeneration: 2, keptBytes: 0 });
    expect(bodies(a, AGENT_A)).toEqual(['from before threads']);
    expect(a.store.getThreadRow(AGENT_A)?.deleted_at).toBeNull();

    // B comes back and sends before its feed has seen the delete. Its post was queued BEFORE "Delete history in my
    // account" and names the old history generation: cyboflow cloud refuses that request (409 stale_generation),
    // and the outbox sends the post once more under the new generation, so it is uploaded after the delete and is
    // not erased by it. (Whether such a post should instead stop as failed with Resend is an open owner decision;
    // this pins today's behaviour.)
    b.device.signedIn = true;
    const from = relay.requests.length;
    await b.outbox.runNow();
    expect(relay.requests.slice(from).filter((r) => r.route === ROUTE.postMessage).map((r) => r.outcome))
      .toEqual([CODE.stale_generation, 'ok']);
    expect(relayRecords(relay, AGENT_A).map((r) => r.body)).toEqual(['waiting on b']);
    await b.feed.runNow();
    expect(b.history.current()).toMatchObject({ historyGeneration: 2 });
    expect(bodies(b, AGENT_A)).toEqual(['waiting on b']);
  });

  it('a history delete cyboflow cloud refuses is reported as refused, never as finished, and can be issued again', async () => {
    await a.history.setEnabled({ enabled: true, ...ACK });
    relay.vendorPost(AGENT_A, { body: 'kept' });
    await a.feed.runNow();
    relay.inject({ route: ROUTE.deleteHistory, times: 1 }, { kind: 'error', code: CODE.invalid_request, details: { field: 'historyGeneration' } });
    const out = await a.history.deleteHistory();
    expect(out.state).toBe('refused');
    expect(a.history.current()).toMatchObject({ deletePending: false, deleteRefused: true, historyGeneration: 1 });
    await a.feed.runNow();
    expect(bodies(a, AGENT_A)).toEqual(['kept']);
    expect(relayRecords(relay, AGENT_A).map((r) => r.body)).toEqual(['kept']);
    // Issued again: pending, then done; the refusal no longer shows.
    expect(await a.history.deleteHistory()).toMatchObject({ state: 'pending' });
    expect(a.history.current()).toMatchObject({ deletePending: true, deleteRefused: false });
    relay.completeOperations();
    await a.feed.runNow();
    expect(a.history.current()).toMatchObject({ deletePending: false, deleteRefused: false, historyGeneration: 2 });
    expect(bodies(a, AGENT_A)).toEqual([]);
  });

  it('a history delete that has not reached cyboflow cloud stays pending and says why; once taken, no reason', async () => {
    relay.inject({ route: ROUTE.deleteHistory, times: 1 }, { kind: 'network' });
    expect((await a.history.deleteHistory()).state).toBe('unsent');
    expect(a.history.current()).toMatchObject({
      deletePending: true, deleteRefused: false, deleteReason: 'It has not reached cyboflow cloud yet. It is tried again.',
    });
    clock.advance(60_000);
    await a.deletes.runNow();
    expect(a.history.current()).toMatchObject({ deletePending: true, deleteReason: null });
    relay.completeOperations();
    await a.feed.runNow();
    expect(a.history.current()).toMatchObject({ deletePending: false, deleteReason: null, deleteRefused: false });
  });
});
