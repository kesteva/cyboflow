import { describe, it, expect, afterEach, vi } from 'vitest';
import { PersistentAgentsService, type PersistentAgentsThreadsDeps } from '../persistentAgentsService';
import { InvalidAgentInputError, PersistentAgentsDisabledError } from '../errors';
import { ConnectorError } from '../connectorErrors';
import type { PersistentAgentsFacade } from '../../../orchestrator/persistentAgentsBridge';
import type { ThreadsTransport, ThreadsTransportIdentity } from '../threadsContract';
import { THREAD_MESSAGE_MAX_BYTES } from '../../../../../shared/types/relayProtocol';
import { createFakeConnector, makeHarness, type Harness } from './fakeConnector';
import { UNKNOWN_HISTORY_VIEW } from '../threads/historySettings';
import { BRIDGE_FIXTURE_DEFINITION } from '../../../../../shared/types/__tests__/persistentAgentsFixtures';

let h: Harness;
afterEach(() => { h?.raw.close(); });

interface Flags { available: boolean; configEnabled: boolean; enabled: boolean; killed: boolean; bridgeKilled: boolean; threadsKilled: boolean }

const IDENTITY: ThreadsTransportIdentity = { origin: 'https://cloud.test', accountId: 'acct_1', deviceId: 'dev_1' };

function stubThreads(identity: ThreadsTransportIdentity | null = IDENTITY): PersistentAgentsThreadsDeps & {
  transport: ThreadsTransport & { markRead: ReturnType<typeof vi.fn> };
} {
  const transport = {
    identity: () => identity,
    availability: () => ({ state: 'ok', message: null, retryAt: null }),
    markRead: vi.fn(async () => ({ readThrough: { epoch: 1, seq: 1 }, unread: 0 })),
  } as unknown as ThreadsTransport & { markRead: ReturnType<typeof vi.fn> };
  return {
    transport,
    feed: { kick: vi.fn(), noteActivity: vi.fn(), noteThreadOpen: vi.fn(async () => undefined), noteThreadClosed: vi.fn() },
    outbox: { kick: vi.fn(), resend: vi.fn(async () => undefined) },
    pager: {
      view: vi.fn(() => ({ hasMore: false, earlierNotKept: false, ranges: [] })),
      loadOlder: vi.fn(async () => ({ outcome: 'loaded' as const, added: 3, view: { hasMore: true, earlierNotKept: true, ranges: [] } })),
    },
    directory: {
      registerPending: vi.fn(async () => ({ outcome: 'done' as const, registered: [], conflicts: [], refused: [] })),
      renameAgent: vi.fn(async (_agentId: string, input: { handle?: string; displayName?: string }) => ({
        handle: input.handle ?? 'same', displayName: input.displayName ?? 'Same', relayHandle: input.handle ?? 'same',
      })),
    },
    lifecycle: {
      disconnect: vi.fn(async () => ({ connectionId: 'c', remoteRevoke: 'done' as const, offerForgetCredentialId: null, supersededBy: null })),
      repair: vi.fn(),
      probe: vi.fn(async () => ({ probeId: 'pb', queuedAt: 1 })),
    },
    management: {
      create: vi.fn(async () => ({ threadId: `th_${'a'.repeat(26)}` })),
      update: vi.fn(async () => undefined),
      remove: vi.fn(async () => ({ opId: 'clr:1', kind: 'clear_thread' as const, state: 'pending' as const })),
      addMember: vi.fn(async () => undefined),
      removeMember: vi.fn(async () => undefined),
      continueRound: vi.fn(async () => ({ continued: false, round: { round: 1, autoUsed: 0, limit: 6, paused: false, heldCount: 0 }, released: 0 })),
      moveToThread: vi.fn(async () => ({ threadId: `th_${'a'.repeat(26)}`, recordId: `rec_${'b'.repeat(26)}` })),
    },
    history: {
      view: vi.fn(() => ({ ...UNKNOWN_HISTORY_VIEW, known: true, enabled: true })),
      refresh: vi.fn(async () => ({ ...UNKNOWN_HISTORY_VIEW, known: true })),
      setEnabled: vi.fn(async () => ({ ...UNKNOWN_HISTORY_VIEW, known: true })),
      deleteHistory: vi.fn(async () => ({ opId: 'hdel:1', state: 'pending' as const })),
    },
  };
}

function makeService(flags: Flags, threads: PersistentAgentsThreadsDeps | null = null): PersistentAgentsService {
  return new PersistentAgentsService({
    store: h.store, registry: h.registry, connections: h.connections, credentials: h.credentials,
    threads, now: h.clock.now, logger: h.logger,
    isAvailable: () => flags.available,
    isConfigEnabled: () => flags.configEnabled,
    isEnabled: () => flags.enabled,
    isKilled: () => flags.killed,
    isBridgeKilled: () => flags.bridgeKilled,
    isThreadsKilled: () => flags.threadsKilled,
  });
}
const ON: Flags = { available: true, configEnabled: true, enabled: true, killed: false, bridgeKilled: false, threadsKilled: false };
const BRIDGE = { kind: 'bridge', connectorId: 'bridge', transport: 'relay-mcp' } as const;

describe('PersistentAgentsService', () => {
  it('status() derives every field from its own input', () => {
    h = makeHarness({ cutover: true });
    expect(makeService(ON).status()).toEqual({
      devBuild: true, configEnabled: true, enabled: true, killed: false, running: true, bridgeDisabled: false,
      threadsDisabled: false,
    });
    expect(makeService({ ...ON, available: false }).status().devBuild).toBe(false);
    expect(makeService({ ...ON, configEnabled: false }).status().configEnabled).toBe(false);
    expect(makeService({ ...ON, enabled: false }).status()).toMatchObject({ enabled: false, running: false });
    expect(makeService({ ...ON, killed: true }).status()).toMatchObject({ enabled: true, killed: true, running: false });
    expect(makeService({ ...ON, bridgeKilled: true }).status()).toMatchObject({ bridgeDisabled: true, running: true });
    expect(makeService({ ...ON, threadsKilled: true }).status()).toMatchObject({ threadsDisabled: true, running: true });
  });

  it('status().threadsDisabled reads the threads switch on every call', () => {
    h = makeHarness({ cutover: true });
    const flags: Flags = { ...ON };
    const svc = makeService(flags);
    expect(svc.status().threadsDisabled).toBe(false);
    flags.threadsKilled = true;
    expect(svc.status().threadsDisabled).toBe(true);
  });

  it('every mutation refuses when not running; reads still answer', async () => {
    h = makeHarness({ connectors: [createFakeConnector()], cutover: true });
    const live = makeService(ON);
    const { agentId, connectionId } = await live.connect({ agent: { displayName: 'Dot', vendor: 'openai-dots' }, connection: BRIDGE });
    const off = makeService({ ...ON, killed: true });
    const mutations: Array<[string, (f: PersistentAgentsFacade) => Promise<unknown>]> = [
      ['send', (f) => f.send({ agentId, text: 'x' })],
      ['connect', (f) => f.connect({ agent: { displayName: 'X', vendor: 'other' }, connection: BRIDGE })],
      ['verify', (f) => f.verify({ connectionId })],
      ['switchConnection', (f) => f.switchConnection({ agentId, connection: BRIDGE })],
      ['cancelSwitch', (f) => f.cancelSwitch({ agentId })],
      ['disconnect', (f) => f.disconnect({ agentId })],
      ['archiveAgent', (f) => f.archiveAgent({ agentId })],
      ['control', (f) => f.control({ agentId, verb: 'interrupt' })],
      ['markRead', (f) => f.markRead({ agentId })],
      ['addCredential', (f) => f.addCredential({ vendor: 'anthropic', label: 'k', secret: 'sk-ant-12345678' })],
      ['rotateCredential', (f) => f.rotateCredential({ id: 'x', secret: 'sk-ant-12345678' })],
      ['forgetCredential', (f) => f.forgetCredential({ id: 'x', detach: false })],
      ['repairPairing', (f) => f.repairPairing({ connectionId })],
    ];
    for (const [name, call] of mutations) {
      await expect(call(off), name).rejects.toBeInstanceOf(PersistentAgentsDisabledError);
    }
    expect(off.listAgents({ includeArchived: false })).toHaveLength(1);
    expect(off.getThread({ agentId, limit: 10 })).toMatchObject({ threadId: agentId, messages: [] });
    expect(off.listCredentials()).toEqual([]);
  });

  it('send is a pending post in the home thread under the signed-in account; limits are the thread limits', async () => {
    h = makeHarness({ connectors: [createFakeConnector()], cutover: true });
    const threads = stubThreads();
    const svc = makeService(ON, threads);
    const { agentId } = await svc.connect({ agent: { displayName: 'Dot', vendor: 'openai-dots' }, connection: BRIDGE });
    expect(threads.directory.registerPending).toHaveBeenCalled();
    await expect(svc.send({ agentId, text: 'x'.repeat(THREAD_MESSAGE_MAX_BYTES + 1) }))
      .rejects.toMatchObject({ name: 'InvalidAgentInputError', reason: 'too_large', field: 'text' });
    await expect(svc.send({ agentId, text: '   ' })).rejects.toBeInstanceOf(InvalidAgentInputError);
    await expect(svc.send({ agentId, text: 'ok', links: ['javascript:alert(1)'] })).rejects.toBeInstanceOf(InvalidAgentInputError);
    const { messageId } = await svc.send({ agentId, text: 'hello', links: ['https://a.test'] });
    const row = h.raw.prepare('SELECT * FROM persistent_agent_thread_messages WHERE id = ?').get(messageId) as Record<string, unknown>;
    expect(row).toMatchObject({
      thread_id: agentId, band: 2, post_state: 'pending', body: 'hello', account_id: 'acct_1', origin: 'https://cloud.test',
    });
    expect(threads.outbox.kick).toHaveBeenCalled();
    expect(threads.feed.noteActivity).toHaveBeenCalled();
    const page = svc.getThread({ agentId, limit: 10 });
    expect(page.messages.map((m) => [m.id, m.postState, m.sendState])).toEqual([[messageId, 'pending', 'queued']]);
    // A message addresses members of its thread only (by agent id); nothing is stored otherwise.
    await expect(svc.send({ agentId, text: 'hi', mentions: ['99999999-8888-4777-8666-555555555555'] }))
      .rejects.toMatchObject({ name: 'InvalidAgentInputError', field: 'text' });
  });

  it('group actions go to the thread workers: add and remove a member, Continue, Move to thread', async () => {
    h = makeHarness({ connectors: [createFakeConnector()], cutover: true });
    const threads = stubThreads();
    const svc = makeService(ON, threads);
    const TH = `th_${'a'.repeat(26)}`;
    const add = { threadId: TH, agentId: '99999999-8888-4777-8666-555555555555', share: 'last20' as const, acknowledgedGroupDisclosureVersion: 1 };
    await svc.addThreadMember(add);
    await svc.removeThreadMember({ threadId: TH, agentId: add.agentId });
    expect(await svc.continueThread({ threadId: TH })).toMatchObject({ continued: false });
    expect(threads.management.addMember).toHaveBeenCalledWith(add);
    expect(threads.management.removeMember).toHaveBeenCalledWith({ threadId: TH, agentId: add.agentId });
    expect(threads.management.continueRound).toHaveBeenCalledWith({ threadId: TH });
    const move = { messageId: 'm-1', threadId: TH, mentions: [add.agentId] };
    expect(await svc.moveToThread(move)).toEqual({ threadId: TH, recordId: `rec_${'b'.repeat(26)}` });
    expect(threads.management.moveToThread).toHaveBeenCalledWith(move);
    const off = makeService({ ...ON, killed: true }, threads);
    await expect(off.continueThread({ threadId: TH })).rejects.toBeInstanceOf(PersistentAgentsDisabledError);
  });

  it('verify probes a directory agent through the directory only once its connection is bound; before that over protocol 1', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake], cutover: true });
    fake.script.setDefaultReconcile('found');
    const threads = stubThreads();
    const svc = makeService(ON, threads);
    const { agentId, connectionId } = await svc.connect({ agent: { displayName: 'Dot', vendor: 'openai-dots' }, connection: BRIDGE });
    h.raw.prepare(`UPDATE persistent_agents SET relay_generation = 1, directory_state = 'registered' WHERE id = ?`).run(agentId);
    const v1Probes = (): number => fake.calls.filter((c) => c.method === 'reconcile').length;

    fake.script.pushVerify({ facts: [], probe: { body: 'ping' } });
    expect((await svc.verify({ connectionId })).probeQueued).toBe(true);
    expect(threads.lifecycle.probe).not.toHaveBeenCalled();
    expect(v1Probes()).toBe(1);

    // Importing (the bind is running): the directory would refuse a probe (operation in progress, not bound yet).
    h.raw.prepare(`UPDATE persistent_agent_connections SET bind_state = 'importing' WHERE id = ?`).run(connectionId);
    h.clock.advance(11 * 60_000);
    fake.script.pushVerify({ facts: [] });
    await svc.verify({ connectionId });
    expect(threads.lifecycle.probe).not.toHaveBeenCalled();

    h.raw.prepare(`UPDATE persistent_agent_connections SET bind_state = 'bound' WHERE id = ?`).run(connectionId);
    h.clock.advance(11 * 60_000);
    fake.script.pushVerify({ facts: [], probe: { body: 'ping' } });
    expect((await svc.verify({ connectionId })).probeQueued).toBe(true);
    expect(threads.lifecycle.probe).toHaveBeenCalledWith(agentId);
    expect(v1Probes()).toBe(1);

    // A probe the directory refuses (an operation on the agent running) does not fail Verify: the connection is
    // verified directly instead.
    vi.mocked(threads.lifecycle.probe).mockRejectedValueOnce(new ConnectorError('conflict', 'busy', { code: 'operation_in_progress' }));
    h.clock.advance(11 * 60_000);
    fake.script.pushVerify({ facts: [] });
    const view = await svc.verify({ connectionId });
    expect(view.connectionId).toBe(connectionId);
    expect(fake.calls.filter((c) => c.method === 'verify')).toHaveLength(4);
  });

  it('send with nobody signed in and an unstamped agent asks to sign in; nothing is stored', async () => {
    h = makeHarness({ connectors: [createFakeConnector()], cutover: true });
    const svc = makeService(ON, stubThreads(null));
    const { agentId } = await svc.connect({ agent: { displayName: 'Dot', vendor: 'openai-dots' }, connection: BRIDGE });
    await expect(svc.send({ agentId, text: 'hi' })).rejects.toMatchObject({ name: 'ConnectorError', kind: 'paused', code: 'signed_out' });
    expect(h.raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_thread_messages').get()).toEqual({ n: 0 });
  });

  it('getThread pages in display order and accepts a message id as the page boundary; reading marks the thread opened', async () => {
    h = makeHarness({ connectors: [createFakeConnector()], cutover: true });
    const threads = stubThreads();
    const svc = makeService(ON, threads);
    const { agentId } = await svc.connect({ agent: { displayName: 'Dot', vendor: 'openai-dots' }, connection: BRIDGE });
    // An agent created here is opened from the start; as for an adopted one, reading marks a thread opened.
    expect(h.store.getThreadRow(agentId)?.opened_at).not.toBeNull();
    h.raw.prepare('UPDATE persistent_agent_threads SET opened_at = NULL WHERE id = ?').run(agentId);
    const ids: string[] = [];
    for (const t of ['one', 'two', 'three']) ids.push((await svc.send({ agentId, text: t })).messageId);
    const newest = svc.getThread({ agentId, limit: 2 });
    expect(newest.messages.map((m) => m.body)).toEqual(['two', 'three']);
    expect(newest.hasMore).toBe(true);
    const older = svc.getThread({ agentId, limit: 2, before: newest.messages[0].id });
    expect(older.messages.map((m) => m.body)).toEqual(['one']);
    expect(svc.getThread({ agentId, limit: 2, before: 'not-a-message' }).messages).toEqual([]);
    await vi.waitFor(() => expect(threads.feed.kick).toHaveBeenCalled());
    expect(h.store.getThreadRow(agentId)?.opened_at).not.toBeNull();
  });

  it('while older records are still to be fetched, paging back stops before the pre-cut-over rows', async () => {
    h = makeHarness({ connectors: [createFakeConnector()], cutover: true });
    const threads = stubThreads();
    let olderOnRelay = true;
    threads.pager.view = vi.fn(() => ({ hasMore: olderOnRelay, earlierNotKept: false, ranges: [] }));
    const svc = makeService(ON, threads);
    const { agentId } = await svc.connect({ agent: { displayName: 'Dot', vendor: 'openai-dots' }, connection: BRIDGE });
    const NOW = '2026-10-07T12:00:00.000Z';
    const legacy = h.raw.prepare(
      `INSERT INTO persistent_agent_thread_messages (id, thread_id, band, order_key, record_kind, sender_kind, body,
         legacy_direction, legacy_author, legacy_kind, created_at, updated_at)
       VALUES (?, ?, 0, ?, 'message', 'agent', ?, 'in', 'agent', 'text', ?, ?)`,
    );
    for (const k of [1, 2, 3]) legacy.run(`old-${k}`, agentId, k, `old ${k}`, NOW, NOW);
    const rec = h.raw.prepare(
      `INSERT INTO persistent_agent_thread_messages (id, thread_id, band, order_key, record_id, epoch, seq, record_kind, sender_kind,
         body, created_at, updated_at)
       VALUES (?, ?, 1, ?, ?, 1, ?, 'message', 'agent', ?, ?, ?)`,
    );
    for (const seq of [71, 72]) rec.run(`r-${seq}`, agentId, seq, `rec_${String(seq).padStart(26, 'a')}`, seq, `record ${seq}`, NOW, NOW);

    // Records 1..70 are not fetched yet: the newest page and the next one stop at the records.
    const newest = svc.getThread({ threadId: agentId, limit: 10 });
    expect(newest.messages.map((m) => m.body)).toEqual(['record 71', 'record 72']);
    expect(newest.hasMore).toBe(true);
    const earlier = svc.getThread({ threadId: agentId, limit: 10, before: newest.messages[0].id });
    expect(earlier.messages).toEqual([]);
    expect(earlier.hasMore).toBe(true);
    // Once every older record is here, the pre-cut-over rows follow below them.
    olderOnRelay = false;
    expect(svc.getThread({ threadId: agentId, limit: 10, before: newest.messages[0].id }).messages.map((m) => m.body))
      .toEqual(['old 1', 'old 2', 'old 3']);
  });

  it('markRead marks pre-cut-over rows read here and sends the account read marker for a sequenced head', async () => {
    h = makeHarness({ connectors: [createFakeConnector()], cutover: true });
    const threads = stubThreads();
    const svc = makeService(ON, threads);
    const { agentId } = await svc.connect({ agent: { displayName: 'Dot', vendor: 'openai-dots' }, connection: BRIDGE });
    const NOW = '2026-10-07T12:00:00.000Z';
    h.raw.prepare(
      `INSERT INTO persistent_agent_thread_messages (id, thread_id, band, order_key, record_kind, sender_kind, body,
         legacy_direction, legacy_author, legacy_kind, created_at, updated_at)
       VALUES ('old-in', ?, 0, 1, 'message', 'agent', 'hi', 'in', 'agent', 'text', ?, ?)`,
    ).run(agentId, NOW, NOW);
    h.raw.prepare(`UPDATE persistent_agent_threads SET account_id = 'acct_1', origin = 'https://cloud.test', head_epoch = 1, head_seq = 1 WHERE id = ?`).run(agentId);
    h.raw.prepare(`INSERT INTO persistent_agent_feed_state (origin, account_id, epoch, created_at, updated_at) VALUES ('https://cloud.test', 'acct_1', 1, ?, ?)`).run(NOW, NOW);
    expect(svc.listAgents({ includeArchived: false })[0].unreadCount).toBe(1);
    const res = await svc.markRead({ agentId });
    expect(res.unread).toBe(0);
    expect(svc.listAgents({ includeArchived: false })[0].unreadCount).toBe(0);
    await vi.waitFor(() => expect(threads.transport.markRead).toHaveBeenCalledWith(agentId, { epoch: 1, seq: 1 }, expect.anything()));
  });

  it('a directory agent is disconnected through the directory, a local one through its connector', async () => {
    h = makeHarness({ connectors: [createFakeConnector()], cutover: true });
    const threads = stubThreads();
    const svc = makeService(ON, threads);
    const { agentId } = await svc.connect({ agent: { displayName: 'Dot', vendor: 'openai-dots' }, connection: BRIDGE });
    h.raw.prepare(`UPDATE persistent_agents SET relay_generation = 1, directory_state = 'registered' WHERE id = ?`).run(agentId);
    await svc.disconnect({ agentId });
    expect(threads.lifecycle.disconnect).toHaveBeenCalledWith(agentId);
    const other = await svc.connect({ agent: { displayName: 'Muse', vendor: 'other' }, connection: BRIDGE });
    const out = await svc.disconnect({ agentId: other.agentId });
    expect(threads.lifecycle.disconnect).toHaveBeenCalledTimes(1);
    expect(out.connectionId).toBe(other.connectionId);
  });

  it('repairing the current connection of a registered, bound, locally created agent goes through the directory repair, never the connector', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake], cutover: true });
    const threads = stubThreads();
    (threads.lifecycle.repair as ReturnType<typeof vi.fn>).mockImplementation(async (id: string) => ({
      connectionId: h.store.getCurrentConnection(id)?.id ?? '', generation: 2, pairingCode: 'AMBER-RIVER-1001', token: null,
    }));
    const svc = makeService(ON, threads);
    const { agentId, connectionId } = await svc.connect({ agent: { displayName: 'Dot', vendor: 'openai-dots' }, connection: BRIDGE });
    h.raw.prepare(`UPDATE persistent_agents SET relay_generation = 1, directory_state = 'registered' WHERE id = ?`).run(agentId);
    h.raw.prepare(`UPDATE persistent_agent_connections SET state = 'verified', bind_state = 'bound' WHERE id = ?`).run(connectionId);
    const before = fake.calls.filter((c) => c.method === 'repairPairing').length;

    const pairing = await svc.repairPairing({ connectionId });

    expect(pairing.pairingCode).toBe('AMBER-RIVER-1001');
    expect(pairing.connectionId).toBe(connectionId);
    expect(threads.lifecycle.repair).toHaveBeenCalledWith(agentId);
    expect(fake.calls.filter((c) => c.method === 'repairPairing')).toHaveLength(before);
  });

  it('an adopted agent on a mirrored connection: Stop is refused here; Pairing, verify, Reconnect and Disconnect go through the account', async () => {
    // A connector that would accept Stop, to show the refusal comes from the mirror and not from the descriptor.
    const fake = createFakeConnector({ withControl: true, descriptor: { ...BRIDGE_FIXTURE_DEFINITION.capabilities, control: ['interrupt'] } });
    h = makeHarness({ connectors: [fake], cutover: true });
    const threads = stubThreads();
    (threads.lifecycle.repair as ReturnType<typeof vi.fn>).mockImplementation(async (id: string) => ({
      connectionId: h.store.getCurrentConnection(id)?.id ?? '', generation: 2, pairingCode: 'AMBER-RIVER-1001', token: null,
    }));
    const svc = makeService(ON, threads);
    const { agentId, connectionId } = await svc.connect({ agent: { displayName: 'Muse', vendor: 'other' }, connection: BRIDGE });
    // As adoption leaves it: directory state 'adopted', and a current connection this computer only mirrors.
    h.raw.prepare(`UPDATE persistent_agents SET relay_generation = 1, directory_state = 'adopted', relay_handle = handle WHERE id = ?`).run(agentId);
    const row = h.store.getConnectionRow(connectionId)!;
    // A mirror of a connection its owner bound (the directory probes only a bound connection).
    h.raw.prepare(`UPDATE persistent_agent_connections SET state = 'verified', bind_state = 'bound', remote_json = ?, credential_id = NULL WHERE id = ?`)
      .run(JSON.stringify({ ...JSON.parse(row.remote_json ?? '{}'), directoryMirror: true }), connectionId);
    const view = svc.listAgents({ includeArchived: false })[0];
    expect(view).toMatchObject({ adopted: true, connection: { mirrored: true } });

    // Stop: nothing is sent for a connection this computer did not make.
    await expect(svc.control({ agentId, verb: 'interrupt' })).rejects.toMatchObject({ name: 'ControlNotSupportedError' });
    expect(fake.calls.filter((c) => c.method === 'control')).toEqual([]);

    // Pairing details (a new code): the account's repair, never the local connector's.
    const pairing = await svc.repairPairing({ connectionId });
    expect(pairing.pairingCode).toBe('AMBER-RIVER-1001');
    expect(threads.lifecycle.repair).toHaveBeenCalledWith(agentId);
    expect(fake.calls.filter((c) => c.method === 'repairPairing')).toEqual([]);

    // Verify: a probe through the account.
    expect((await svc.verify({ connectionId })).probeQueued).toBe(true);
    expect(threads.lifecycle.probe).toHaveBeenCalledWith(agentId);

    // Reconnect once revoked: a new connection made here (protocol 1), waiting to be installed through the account.
    h.raw.prepare(`UPDATE persistent_agent_connections SET state = 'revoked' WHERE id = ?`).run(connectionId);
    const sw = await svc.switchConnection({ agentId, connection: BRIDGE });
    expect(sw.pairing).toMatchObject({ kind: 'bridge', pairingCode: expect.any(String) });
    expect(h.store.getConnectionRow(sw.connectionId)).toMatchObject({ is_current: 0, swap_state: 'awaiting_verify' });
    await svc.cancelSwitch({ agentId });

    // Disconnect: the account's operation.
    await svc.disconnect({ agentId });
    expect(threads.lifecycle.disconnect).toHaveBeenCalledWith(agentId);
  });

  it('Stop still goes to the connector for a connection this computer made', async () => {
    const fake = createFakeConnector({ withControl: true, descriptor: { ...BRIDGE_FIXTURE_DEFINITION.capabilities, control: ['interrupt'] } });
    h = makeHarness({ connectors: [fake], cutover: true });
    const svc = makeService(ON, stubThreads());
    const { agentId } = await svc.connect({ agent: { displayName: 'Muse', vendor: 'other' }, connection: BRIDGE });
    expect(svc.listAgents({ includeArchived: false })[0].connection?.mirrored).toBe(false);
    await svc.control({ agentId, verb: 'interrupt' });
    expect(fake.calls.filter((c) => c.method === 'control').map((c) => c.args[0])).toEqual(['interrupt']);
  });

  it('listAgents orders by the newest message of the home thread, else creation', async () => {
    h = makeHarness({ connectors: [createFakeConnector()], cutover: true });
    const svc = makeService(ON, stubThreads());
    const mk = (name: string) => svc.connect({ agent: { displayName: name, vendor: 'openai-dots' }, connection: BRIDGE });
    const a = await mk('First');
    h.clock.advance(1_000);
    const b = await mk('Second');
    h.clock.advance(1_000);
    const c = await mk('Third');
    h.clock.advance(1_000);
    await svc.send({ agentId: a.agentId, text: 'bump' });
    expect(svc.listAgents({ includeArchived: false }).map((v) => v.id)).toEqual([a.agentId, c.agentId, b.agentId]);
  });

  it('renameAgent renames an agent only on this computer here, with threads off or signed out', async () => {
    h = makeHarness({ connectors: [createFakeConnector()], cutover: true });
    const { agentId } = await makeService(ON).connect({ agent: { displayName: 'Dot', vendor: 'openai-dots' }, connection: BRIDGE });
    expect(await makeService(ON, null).renameAgent({ agentId, displayName: ' Dot Prime ' }))
      .toEqual({ handle: 'dot', displayName: 'Dot Prime', relayHandle: null });
    const signedOut = stubThreads(null);
    expect(await makeService(ON, signedOut).renameAgent({ agentId, handle: 'dots' }))
      .toEqual({ handle: 'dots', displayName: 'Dot Prime', relayHandle: null });
    expect(signedOut.directory.renameAgent).not.toHaveBeenCalled();
    expect(h.store.getAgentRow(agentId)).toMatchObject({ display_name: 'Dot Prime', handle: 'dots' });
    await expect(makeService(ON, null).renameAgent({ agentId, displayName: '' }))
      .rejects.toMatchObject({ name: 'InvalidAgentInputError', field: 'displayName' });
    await expect(makeService(ON, null).renameAgent({ agentId: 'missing', handle: 'x' })).rejects.toMatchObject({ name: 'AgentNotFoundError' });
  });

  it('renameAgent hands an agent in the account directory to the directory, and needs cyboflow cloud for it', async () => {
    h = makeHarness({ connectors: [createFakeConnector()], cutover: true });
    const { agentId } = await makeService(ON).connect({ agent: { displayName: 'Dot', vendor: 'openai-dots' }, connection: BRIDGE });
    h.raw.prepare(`UPDATE persistent_agents SET directory_state = 'registered', relay_generation = 1, relay_handle = 'dot' WHERE id = ?`).run(agentId);
    const threads = stubThreads();
    const svc = makeService(ON, threads);
    expect(await svc.renameAgent({ agentId, displayName: 'Dot Prime', handle: 'fresh' }))
      .toEqual({ handle: 'fresh', displayName: 'Dot Prime', relayHandle: 'fresh' });
    expect(threads.directory.renameAgent).toHaveBeenCalledWith(agentId, { displayName: 'Dot Prime', handle: 'fresh' });
    await expect(makeService(ON, null).renameAgent({ agentId, displayName: 'Dot Prime' })).rejects.toMatchObject({ name: 'ConnectorError' });
    await expect(makeService(ON, stubThreads(null)).renameAgent({ agentId, handle: 'fresh' })).rejects.toMatchObject({ name: 'ConnectorError' });
    expect(h.store.getAgentRow(agentId)).toMatchObject({ display_name: 'Dot', handle: 'dot' });
  });

  it('getThread carries the thread\'s closed gaps, and not the ranges it holds', async () => {
    h = makeHarness({ connectors: [createFakeConnector()], cutover: true });
    const threads = stubThreads();
    (threads.pager.view as ReturnType<typeof vi.fn>).mockReturnValue({
      hasMore: false,
      earlierNotKept: true,
      ranges: [
        { fromSeq: 1, toSeq: 4, kind: 'gap', reason: 'deleted' },
        { fromSeq: 5, toSeq: 9, kind: 'held', reason: null },
        { fromSeq: 10, toSeq: 12, kind: 'gap', reason: 'unreadable' },
      ],
    });
    const svc = makeService(ON, threads);
    const { agentId } = await svc.connect({ agent: { displayName: 'Dot', vendor: 'openai-dots' }, connection: BRIDGE });
    expect(svc.getThread({ threadId: agentId, limit: 10 }).gaps).toEqual([
      { fromSeq: 1, toSeq: 4, reason: 'deleted' },
      { fromSeq: 10, toSeq: 12, reason: 'unreadable' },
    ]);
  });

  it('thread-keyed: listThreads, the thread status, getThread and send by threadId, loadOlder, noteThreadOpen, resendPost', async () => {
    h = makeHarness({ connectors: [createFakeConnector()], cutover: true });
    const threads = stubThreads();
    const svc = makeService(ON, threads);
    const { agentId } = await svc.connect({ agent: { displayName: 'Dot', vendor: 'openai-dots' }, connection: BRIDGE });
    const list = svc.listThreads();
    // (The harness mints non-UUID ids, so the row is not recognised as a home thread by its id shape here.)
    expect(list.map((t) => [t.id, t.otherAccount])).toEqual([[agentId, false]]);
    // Not stamped yet, signed in, no feed state, but the agent's connection is not bound yet: its posts wait for the
    // switch to agent threads.
    expect(svc.threadStatus(agentId)).toBe('awaiting_cutover');
    expect(svc.threadsStatus()).toEqual({ state: 'ready', account: { origin: IDENTITY.origin, accountId: IDENTITY.accountId } });
    // Bound: ready.
    h.raw.prepare(`UPDATE persistent_agent_connections SET bind_state = 'bound' WHERE agent_id = ?`).run(agentId);
    expect(svc.threadStatus(agentId)).toBe('ready');
    const { messageId } = await svc.send({ threadId: agentId, text: 'by thread id' });
    expect(svc.getThread({ threadId: agentId, limit: 10 })).toMatchObject({ agentId, threadId: agentId, status: 'ready' });
    expect(await svc.loadOlder({ threadId: agentId })).toEqual({ outcome: 'loaded', added: 3, hasMore: true, earlierNotKept: true });
    svc.noteThreadOpen({ threadId: agentId, open: true });
    svc.noteThreadOpen({ threadId: agentId, open: false });
    expect(threads.feed.noteThreadOpen).toHaveBeenCalledWith(agentId);
    expect(threads.feed.noteThreadClosed).toHaveBeenCalledWith(agentId);
    await svc.resendPost({ messageId });
    expect(threads.outbox.resend).toHaveBeenCalledWith(messageId);
    expect(() => svc.getThread({ limit: 10 })).toThrow(InvalidAgentInputError);

    // A thread of another account: left in place in the list, shown as such, status other_account.
    h.raw.prepare(`UPDATE persistent_agent_threads SET account_id = 'acct_2', origin = 'https://cloud.test' WHERE id = ?`).run(agentId);
    expect(svc.listThreads().map((t) => [t.id, t.otherAccount])).toEqual([[agentId, true]]);
    expect(svc.threadStatus(agentId)).toBe('other_account');
    // Its page still opens (read-only), and says why it cannot be posted to.
    expect(svc.getThread({ threadId: agentId, limit: 10 })).toMatchObject({ threadId: agentId, status: 'other_account' });
    // A deleted thread is listed only while it holds what only this machine has (here the unsent post), deleted.
    h.raw.prepare(`UPDATE persistent_agent_threads SET deleted_at = '2026-10-07 10:00:00' WHERE id = ?`).run(agentId);
    expect(svc.listThreads().map((t) => [t.id, t.deletedAt !== null])).toEqual([[agentId, true]]);
    h.raw.prepare(`UPDATE persistent_agent_thread_messages SET band = 1, seq = 9, epoch = 1 WHERE thread_id = ?`).run(agentId);
    expect(svc.listThreads()).toEqual([]);
    h.raw.prepare(`UPDATE persistent_agent_threads SET deleted_at = NULL WHERE id = ?`).run(agentId);
    // Signed out: not signed in.
    const out = makeService(ON, stubThreads(null));
    expect(out.threadStatus(agentId)).toBe('not_signed_in');
    expect(out.listThreads().map((t) => t.otherAccount)).toEqual([true]);
    expect(makeService({ ...ON, threadsKilled: true }, threads).threadsStatus().state).toBe('killed');
  });
});
