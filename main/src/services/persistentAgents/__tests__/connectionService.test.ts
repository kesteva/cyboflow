import { describe, it, expect, vi, afterEach } from 'vitest';
import { ConnectorError } from '../connectorErrors';
import {
  ConnectionService, DIRECTORY_PROBE_FOR_KEY, DIRECTORY_PROBE_RETRY_MS, DIRECTORY_PROBE_SENT_AT_KEY, REVOKE_BACKOFF_MS,
  REVOKE_MAX_ATTEMPTS,
} from '../connectionService';
import { PROBE_WINDOW_MS } from '../../../orchestrator/persistentAgents/persistentAgentStore';
import { PROBE_SENT_AT_KEY } from '../../../orchestrator/persistentAgents/rows';
import {
  ConnectorUnavailableError,
  ControlNotSupportedError,
  CredentialUndecryptableError,
  NoSwapInProgressError,
} from '../errors';
import type { ConnectRequest, InboundBatch, ReconcileItem } from '../connectorContract';
import { THREADS_ERROR_CODES } from '../threadsContract';
import { buildConnectionView } from '../../../orchestrator/persistentAgents/views';
import type { SwapState } from '../../../../../shared/types/persistentAgents';
import { createFakeConnector, emptyBatch, makeHarness, type Harness } from './fakeConnector';

let h: Harness;
afterEach(() => { h?.raw.close(); });

const bridgeInput = (transport: 'relay-mcp' | 'relay-http' = 'relay-mcp') =>
  ({ kind: 'bridge' as const, connectorId: 'bridge' as const, transport });

async function connectBridge(name = 'Dot', transport: 'relay-mcp' | 'relay-http' = 'relay-mcp') {
  return h.connections.connect({ agent: { displayName: name, vendor: 'openai-dots' }, connection: bridgeInput(transport) });
}
async function connectNative(name = 'Cma', credentialId?: string) {
  return h.connections.connect({
    agent: { displayName: name, vendor: 'anthropic-cma' },
    connection: {
      kind: 'native', connectorId: 'claude-managed-agents', remote: {},
      credential: credentialId ? { mode: 'existing', credentialId } : { mode: 'new', label: 'k', secret: 'sk-ant-TEST-123456' },
    },
  });
}
const conn = (id: string): Record<string, unknown> | undefined =>
  h.raw.prepare('SELECT * FROM persistent_agent_connections WHERE id = ?').get(id) as Record<string, unknown> | undefined;
const setConn = (id: string, cols: Record<string, unknown>): void => {
  const keys = Object.keys(cols);
  h.raw.prepare(`UPDATE persistent_agent_connections SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => cols[k]), id);
};
const credOf = (connectionId: string): string => String(conn(connectionId)?.credential_id);

/** Switch the agent to a new connection of the same connector and mark it verified (not yet advanced). */
async function startSwitch(agentId: string, kind: 'bridge' | 'native' = 'bridge', credentialId?: string): Promise<string> {
  const r = await h.connections.switchConnection({
    agentId,
    connection: kind === 'bridge'
      ? bridgeInput()
      : { kind: 'native', connectorId: 'claude-managed-agents', remote: {}, credential: { mode: 'existing', credentialId: credentialId ?? '' } },
  });
  return r.connectionId;
}

describe('connect', () => {
  it('connect happy path returns the pairing payload with token once; getPairing returns it without token until expiry', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    const r = await connectBridge('Muse', 'relay-http');
    expect(r.pairing?.oneTimeToken).toBe('cbh_onetime_secret');
    expect(conn(r.connectionId)?.remote_json).not.toContain('cbh_');
    const cached = h.connections.getPairing(r.connectionId);
    expect(cached?.oneTimeToken).toBeNull();
    expect(cached?.instructionBrief).toBeNull();
    expect(cached?.mcpUrl).toBe(r.pairing?.mcpUrl);
    h.clock.advance(10 * 60_000);
    expect(h.connections.getPairing(r.connectionId)).toBeNull();
  });

  it('connect remote failure deletes the agent', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    fake.script.pushConnect(new ConnectorError('conflict', 'limit', { code: 'connection_limit' }));
    await expect(connectBridge()).rejects.toMatchObject({ kind: 'conflict' });
    expect((h.raw.prepare('SELECT COUNT(*) AS n FROM persistent_agents').get() as { n: number }).n).toBe(0);
  });

  it('rollbackConnect called when txn B throws', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    vi.spyOn(h.store, 'completeConnectionCreate').mockRejectedValueOnce(new Error('disk full'));
    await expect(connectBridge()).rejects.toThrow('disk full');
    expect(fake.calls.map((c) => c.method)).toEqual(['connect', 'rollbackConnect']);
    expect((h.raw.prepare('SELECT COUNT(*) AS n FROM persistent_agents').get() as { n: number }).n).toBe(0);
  });

  it('crash after createAgent → recoverOnBoot deletes it', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    await h.store.createAgent({
      agent: { displayName: 'Half', vendor: 'other' },
      connection: { kind: 'bridge', connectorId: 'bridge', connectorVersion: 1, transport: 'relay-mcp', credentialId: null, descriptor: fake.registration.definition.capabilities },
    });
    await h.connections.recoverOnBoot();
    expect((h.raw.prepare('SELECT COUNT(*) AS n FROM persistent_agents').get() as { n: number }).n).toBe(0);
  });

  it('disconnect while the first remote create is outstanding revokes the late remote object and hands out no pairing', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    fake.script.pushConnect(async () => {
      const req = fake.calls.find((c) => c.method === 'connect')?.args[0] as ConnectRequest;
      const res = await h.connections.disconnect(req.agent.id);
      expect(res.remoteRevoke).toBe('pending');
      return {
        remoteId: 'remote-late', remote: { label: 'x' }, transport: 'relay-mcp', inboundCursor: null, relayEpoch: 1, facts: [],
        pairing: {
          kind: 'bridge', connectionId: req.connectionId, transport: 'relay-mcp', mcpUrl: 'https://relay.example.test/mcp/late',
          httpBase: 'https://relay.example.test/http/late', pairingCode: 'LATE-CODE-0001',
          pairingExpiresAt: new Date(h.clock.now().getTime() + 600_000).toISOString(), oneTimeToken: null, instructionBrief: null,
        },
      };
    });
    const r = await connectBridge();
    expect(r.pairing).toBeNull();
    expect(h.connections.getPairing(r.connectionId)).toBeNull();
    expect(conn(r.connectionId)).toMatchObject({ state: 'revoked', remote_id: 'remote-late', remote_revoke_state: 'pending', connect_state: null });
    await h.connections.runRevokeRetries();
    expect(fake.calls.some((c) => c.method === 'disconnect' && c.handle?.connectionId === r.connectionId)).toBe(true);
    expect(conn(r.connectionId)?.remote_revoke_state).toBe('done');
  });

  it('an unexpected connect failure is wrapped as a retryable ConnectorError and reported', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    const boom = new TypeError('boom');
    fake.script.pushConnect(boom);
    await expect(connectBridge()).rejects.toMatchObject({ name: 'ConnectorError', kind: 'retryable' });
    expect(h.capture).toHaveBeenCalledWith('connector-connect', boom, expect.objectContaining({ connectorId: 'bridge', errorKind: 'retryable' }));
  });

  it('connect refused when connector unavailable (signed out)', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    fake.script.setAvailability({ state: 'signed_out', message: 'Sign in to cyboflow cloud to use the Bridge.', retryAt: null });
    await expect(connectBridge()).rejects.toBeInstanceOf(ConnectorUnavailableError);
    expect(fake.calls).toHaveLength(0);
    expect((h.raw.prepare('SELECT COUNT(*) AS n FROM persistent_agents').get() as { n: number }).n).toBe(0);
  });
});

describe('swap', () => {
  const RESUMABLE: SwapState[] = ['awaiting_verify', 'fencing', 'reconciling', 'revoking_remote', 'activating'];
  for (const state of RESUMABLE) {
    it(`crash at swap_state ${state} resumes`, async () => {
      const fake = createFakeConnector();
      h = makeHarness({ connectors: [fake] });
      const { agentId, connectionId: o } = await connectBridge();
      const n = await startSwitch(agentId);
      setConn(n, { swap_state: state, state: 'verified' });
      await h.connections.recoverOnBoot();
      expect(conn(o)).toMatchObject({ is_current: 0, state: 'revoked' });
      expect(conn(n)).toMatchObject({ is_current: 1, swap_state: null });
    });
  }

  it('crash at swap_state connecting resumes by aborting the new connection', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    const { agentId, connectionId: o } = await connectBridge();
    const { connectionId: n } = await h.store.createPendingConnection(agentId, {
      kind: 'bridge', connectorId: 'bridge', connectorVersion: 1, transport: 'relay-mcp', credentialId: null, descriptor: fake.registration.definition.capabilities,
    });
    await h.connections.recoverOnBoot();
    expect(conn(n)).toBeUndefined();
    expect(conn(o)).toMatchObject({ is_current: 1, swap_error: 'Interrupted while connecting' });
  });

  it('a swap reconciles nothing on the old connection (posts belong to the home thread)', async () => {
    const fake = createFakeConnector({ kind: 'native' });
    h = makeHarness({ connectors: [fake], cutover: true });
    const { agentId, connectionId: o } = await connectNative();
    const n = await startSwitch(agentId, 'native', credOf(o));
    setConn(n, { state: 'verified' });
    await h.connections.onConnectionVerified(n);
    expect(fake.calls.some((c) => c.method === 'reconcile')).toBe(false);
    expect(conn(n)).toMatchObject({ is_current: 1, swap_state: null });
    expect(conn(o)).toMatchObject({ is_current: 0, state: 'revoked' });
  });

  it('a directory-managed agent\'s swap is left to the directory: neither verification nor boot recovery advances it', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake], cutover: true });
    const { agentId } = await connectBridge();
    const n = await startSwitch(agentId);
    setConn(n, { state: 'verified' });
    const managed = new ConnectionService({
      store: h.store, registry: h.registry, credentials: h.credentials, buildHandle: h.buildHandle, budget: h.budget,
      pump: { kick: () => undefined, noteActive: () => undefined, drainNow: async () => ({ pages: 0, complete: true }) },
      outbox: { kick: () => undefined }, now: h.clock.now, sleep: async () => undefined, logger: h.logger,
      captureSeamError: () => undefined, directoryManaged: (id) => id === agentId,
    });
    await managed.onConnectionVerified(n);
    await managed.recoverOnBoot();
    expect(conn(n)).toMatchObject({ is_current: 0, swap_state: 'awaiting_verify' });
  });

  it('a remote revoke that keeps failing does not block activation and is retried', async () => {
    const fake = createFakeConnector({ kind: 'native' });
    h = makeHarness({ connectors: [fake] });
    const { agentId, connectionId: o } = await connectNative();
    for (let i = 0; i < REVOKE_MAX_ATTEMPTS + 5; i++) fake.script.pushDisconnect(new ConnectorError('retryable', 'Revoke pending', { code: 'revoke_pending' }));
    const n = await startSwitch(agentId, 'native', credOf(o));
    setConn(n, { state: 'verified' });
    await h.connections.onConnectionVerified(n);
    expect(conn(n)?.is_current).toBe(1);
    expect(conn(o)).toMatchObject({ remote_revoke_state: 'pending', remote_revoke_attempts: 1 });
    const gaps: number[] = [];
    let surfacedAt = -1;
    for (let attempt = 1; attempt < REVOKE_MAX_ATTEMPTS; attempt++) {
      const nextAt = Date.parse(String(conn(o)?.remote_revoke_next_at));
      gaps.push(nextAt - h.clock.now().getTime());
      h.clock.set(nextAt - 1);
      await h.connections.runRevokeRetries();
      expect(conn(o)?.remote_revoke_attempts).toBe(attempt); // not due yet
      h.clock.set(nextAt);
      await h.connections.runRevokeRetries();
      const row = h.store.getConnectionRow(o);
      if (row && surfacedAt < 0 && buildConnectionView(row, { lookup: () => undefined, agent: h.store.getAgentRow(agentId)!, credentials: new Map() }).remoteRevoke?.surfaced) {
        surfacedAt = row.remote_revoke_attempts;
      }
    }
    expect(gaps.slice(0, 6)).toEqual([...REVOKE_BACKOFF_MS, REVOKE_BACKOFF_MS[4]]);
    expect(surfacedAt).toBe(3);
    expect(conn(o)).toMatchObject({ remote_revoke_state: 'gave_up', remote_revoke_attempts: REVOKE_MAX_ATTEMPTS });
  });

  it('paused revoke failure does not count an attempt', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    const { agentId, connectionId } = await connectBridge();
    fake.script.pushDisconnect(new ConnectorError('paused', 'Signed out', { code: 'signed_out' }));
    const res = await h.connections.disconnect(agentId);
    expect(res.remoteRevoke).toBe('pending');
    expect(conn(connectionId)).toMatchObject({ remote_revoke_state: 'pending', remote_revoke_attempts: 0 });
    expect(Date.parse(String(conn(connectionId)?.remote_revoke_next_at)) - h.clock.now().getTime()).toBe(10 * 60_000);
  });

  it('swap fails if new connection is revoked before verify; old stays current', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    const { agentId, connectionId: o } = await connectBridge();
    const n = await startSwitch(agentId);
    await h.connections.onConnectionGone(n, new ConnectorError('not_found', 'gone', { httpStatus: 404 }));
    expect(conn(o)?.is_current).toBe(1);
    expect(conn(n)).toMatchObject({ is_current: 0, swap_state: null, state: 'revoked' });
  });

  it('cancelSwitch only before fencing', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    const { agentId } = await connectBridge();
    const n1 = await startSwitch(agentId);
    await h.connections.cancelSwitch(agentId);
    expect(conn(n1)).toMatchObject({ swap_state: null, swap_error: 'Switch cancelled', state: 'revoked', remote_revoke_state: 'pending' });
    const n2 = await startSwitch(agentId);
    setConn(n2, { swap_state: 'fencing' });
    await expect(h.connections.cancelSwitch(agentId)).rejects.toBeInstanceOf(NoSwapInProgressError);
    expect(conn(n2)?.swap_state).toBe('fencing');
  });

  it('cancelSwitch racing onConnectionVerified is rejected', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    const { agentId } = await connectBridge();
    const n = await startSwitch(agentId);
    setConn(n, { state: 'verified' });
    const verified = h.connections.onConnectionVerified(n);
    await expect(h.connections.cancelSwitch(agentId)).rejects.toThrow('The switch is already finishing.');
    await verified;
    expect(conn(n)).toMatchObject({ is_current: 1, swap_state: null });
  });

  it('swap reads o read-only before revoke (inbound posted after the last read is stored)', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    const { agentId, connectionId: o } = await connectBridge();
    const n = await startSwitch(agentId);
    const late: InboundBatch = emptyBatch({
      messages: [{ remoteEventId: 'late-reply', author: 'agent', kind: 'text', body: 'last words', links: [], remoteCreatedAt: null }],
      hasMore: false,
    });
    fake.script.pushPull(async () => late);
    let storedAtDisconnect = -1;
    const disconnect = fake.connector.disconnect.bind(fake.connector);
    fake.connector.disconnect = async (hh, opts) => {
      storedAtDisconnect = (h.raw.prepare(`SELECT COUNT(*) AS n FROM persistent_agent_thread_messages WHERE legacy_remote_event_id = 'late-reply'`).get() as { n: number }).n;
      return disconnect(hh, opts);
    };
    setConn(n, { state: 'verified' });
    await h.connections.onConnectionVerified(n);
    const order = fake.calls.map((c) => `${c.method}:${c.handle?.connectionId === o ? 'o' : 'n'}`);
    expect(order.indexOf('pull:o')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('pull:o')).toBeLessThan(order.indexOf('disconnect:o'));
    expect(storedAtDisconnect).toBe(1);
    expect(conn(o)?.remote_revoke_state).toBe('done');
    expect(fake.calls.some((c) => c.method === 'acknowledge')).toBe(false);
  });

  it('a failed revoke stays pending and is retried; the revoked connection is no longer read', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    const { agentId, connectionId: o } = await connectBridge();
    const n = await startSwitch(agentId);
    fake.script.pushDisconnect(new ConnectorError('retryable', 'Revoke pending', { code: 'revoke_pending', retryAfterMs: 5_000 }));
    setConn(n, { state: 'verified' });
    await h.connections.onConnectionVerified(n);
    expect(conn(o)).toMatchObject({ state: 'revoked', remote_revoke_state: 'pending' });
    expect(h.store.listRevokeDue(new Date(h.clock.now().getTime() + 60_000).toISOString()).map((r) => r.id)).toContain(o);
    expect(h.store.listLegacyPullTargets().map((t) => t.id)).not.toContain(o);
  });

  it('swap chain stops when a CAS fails', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake], cutover: true });
    const { agentId, connectionId: o } = await connectBridge();
    const n = await startSwitch(agentId);
    let release: () => void = () => undefined;
    fake.script.pushDisconnect(() => new Promise<void>((r) => { release = r; }));
    setConn(n, { state: 'verified' });
    const chain = h.connections.onConnectionVerified(n);
    await vi.waitFor(() => expect(fake.calls.some((c) => c.method === 'disconnect' && c.handle?.connectionId === o)).toBe(true));
    // the swap is failed underneath the chain (e.g. a disconnect)
    expect(await h.store.failSwap(n, 'Disconnected', { revokeNew: true, fromStates: ['revoking_remote'] })).toBe(true);
    release();
    await chain;
    expect(conn(n)).toMatchObject({ is_current: 0, swap_state: null });
    expect(conn(o)).toMatchObject({ is_current: 1 });
  });
});

describe('disconnect / control / repair', () => {
  it('disconnect offers forget only for the last reference', async () => {
    const fake = createFakeConnector({ kind: 'native' });
    h = makeHarness({ connectors: [fake] });
    const a = await connectNative('A');
    const credentialId = credOf(a.connectionId);
    const b = await connectNative('B', credentialId);
    const first = await h.connections.disconnect(a.agentId);
    expect(first.offerForgetCredentialId).toBeNull();
    expect(first.remoteRevoke).toBe('done');
    const second = await h.connections.disconnect(b.agentId);
    expect(second.offerForgetCredentialId).toBe(credentialId);
  });

  it('a named core error from a connector call passes through unchanged and is not reported', async () => {
    const fake = createFakeConnector({ kind: 'native', withControl: true });
    h = makeHarness({ connectors: [fake] });
    const { agentId, connectionId } = await connectNative();
    fake.script.pushVerify(new CredentialUndecryptableError(credOf(connectionId)));
    await expect(h.connections.verify(connectionId)).rejects.toBeInstanceOf(CredentialUndecryptableError);
    fake.connector.control = async () => { throw new CredentialUndecryptableError(credOf(connectionId)); };
    await expect(h.connections.control(agentId, 'interrupt')).rejects.toMatchObject({ name: 'CredentialUndecryptableError' });
    expect(h.capture).not.toHaveBeenCalled();
    expect(conn(connectionId)?.state).not.toBe('auth_failed');
  });

  it('control allowed when declared even if unobserved; refused when undeclared', async () => {
    const fake = createFakeConnector({ kind: 'native', withControl: true });
    h = makeHarness({ connectors: [fake] });
    const { agentId } = await connectNative();
    await h.connections.control(agentId, 'interrupt');
    expect(fake.calls.filter((c) => c.method === 'control').map((c) => c.args[0])).toEqual(['interrupt']);
    await expect(h.connections.control(agentId, 'end')).rejects.toBeInstanceOf(ControlNotSupportedError);
  });

  it('repairPairing sets pending and returns a new code', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    const { connectionId } = await connectBridge();
    setConn(connectionId, { state: 'verified', verified_at: h.clock.now().toISOString(), remote_json: JSON.stringify({ pairedClient: { name: 'x', redirectHost: 'x.test', pairedAt: 1 } }) });
    const kick = vi.spyOn(h.pump, 'noteActive');
    const pairing = await h.connections.repairPairing(connectionId);
    expect(pairing.pairingCode).toBe('NEW-CODE-9999');
    expect(conn(connectionId)).toMatchObject({ state: 'pending', relay_epoch: 2, inbound_cursor: 'bridge:v1:2:0' });
    expect(JSON.parse(String(conn(connectionId)?.remote_json)).pairedClient).toBeNull();
    expect(h.connections.getPairing(connectionId)?.pairingCode).toBe('NEW-CODE-9999');
    expect(kick).toHaveBeenCalledWith(connectionId);
  });
});

describe('verify: the protocol-1 probe of a connection not bound yet', () => {
  const probes = (fake: ReturnType<typeof createFakeConnector>): ReconcileItem[] => fake.calls
    .filter((c) => c.method === 'reconcile')
    .flatMap((c) => c.args[0] as ReconcileItem[])
    .filter((i) => i.messageId.startsWith('probe:'));
  const probeRows = (): string[] => (h.raw.prepare('SELECT id FROM persistent_agent_thread_messages WHERE is_probe = 1 ORDER BY order_key')
    .all() as Array<{ id: string }>).map((r) => r.id);

  it('sends the probe over the idempotent protocol-1 path, at most once per 10 minutes', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    fake.script.setDefaultReconcile('found');
    const { connectionId } = await connectBridge();
    fake.script.pushVerify({ facts: [], probe: { body: 'Reply with lantern.' } });
    expect((await h.connections.verify(connectionId)).probeQueued).toBe(true);
    expect(probes(fake)).toEqual([expect.objectContaining({ body: 'Reply with lantern.', kind: 'text', links: [] })]);
    // Not a thread post: one pre-cut-over outbound row flagged as a probe, keyed by its envelope id.
    expect(h.raw.prepare('SELECT id, band, is_probe, legacy_direction, legacy_send_state, legacy_remote_event_id, post_state, body FROM persistent_agent_thread_messages').all())
      .toEqual([{
        id: probes(fake)[0].messageId, band: 0, is_probe: 1, legacy_direction: 'out', legacy_send_state: 'on_bridge',
        legacy_remote_event_id: probes(fake)[0].messageId, post_state: null, body: 'Reply with lantern.',
      }]);

    h.clock.advance(5 * 60_000);
    fake.script.pushVerify({ facts: [], probe: { body: 'Reply with lantern.' } });
    expect((await h.connections.verify(connectionId)).probeQueued).toBe(false);
    expect(probes(fake)).toHaveLength(1);

    h.clock.advance(5 * 60_000);
    fake.script.pushVerify({ facts: [], probe: { body: 'Reply with lantern.' } });
    expect((await h.connections.verify(connectionId)).probeQueued).toBe(true);
    const sent = probes(fake);
    expect(sent).toHaveLength(2);
    expect(sent[0].messageId).not.toBe(sent[1].messageId);
  });

  it('a probe the relay did not take releases the window: the next verify sends one at once', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    const { connectionId } = await connectBridge();
    fake.script.pushReconcile(new ConnectorError('retryable', 'relay down'));
    fake.script.pushVerify({ facts: [], probe: { body: 'ping' } });
    expect((await h.connections.verify(connectionId)).probeQueued).toBe(false);
    // A probe the relay did not take leaves no row in the thread.
    expect(probeRows()).toEqual([]);
    fake.script.pushReconcile(async () => {
      const items = fake.calls.filter((c) => c.method === 'reconcile').at(-1)?.args[0] as ReconcileItem[];
      return items.map((i) => ({ messageId: i.messageId, outcome: 'found' as const, receipt: { state: 'on_bridge' as const, acceptedAt: h.clock.now().toISOString() } }));
    });
    fake.script.pushVerify({ facts: [], probe: { body: 'ping' } });
    expect((await h.connections.verify(connectionId)).probeQueued).toBe(true);
    expect(probes(fake)).toHaveLength(2);
    expect(probeRows()).toEqual([probes(fake)[1].messageId]);
  });

  it('a 426 connection_bound on the probe records the connection as bound elsewhere', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    const { connectionId } = await connectBridge();
    fake.script.pushReconcile(new ConnectorError('upgrade_required', 'bound', { code: THREADS_ERROR_CODES.connection_bound }));
    fake.script.pushVerify({ facts: [], probe: { body: 'ping' } });
    expect((await h.connections.verify(connectionId)).probeQueued).toBe(false);
    expect(conn(connectionId)?.bind_state).toBe('importing');
    expect(probeRows()).toEqual([]);
  });

  it('a connection that is bound (or binding) gets no protocol-1 probe: the directory probes it', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    fake.script.setDefaultReconcile('found');
    const { connectionId } = await connectBridge();
    for (const state of ['importing', 'bound']) {
      setConn(connectionId, { bind_state: state });
      fake.script.pushVerify({ facts: [], probe: { body: 'ping' } });
      expect((await h.connections.verify(connectionId)).probeQueued).toBe(false);
    }
    expect(probes(fake)).toHaveLength(0);
  });
});

describe('probeAfterPairing: the verification probe sent once the vendor paired', () => {
  const probes = (fake: ReturnType<typeof createFakeConnector>): ReconcileItem[] => fake.calls
    .filter((c) => c.method === 'reconcile')
    .flatMap((c) => c.args[0] as ReconcileItem[])
    .filter((i) => i.messageId.startsWith('probe:'));
  const verifies = (fake: ReturnType<typeof createFakeConnector>): number => fake.calls.filter((c) => c.method === 'verify').length;
  /** What the Bridge connector answers for a paired connection that is not verified yet. */
  const pairedVerify = (fake: ReturnType<typeof createFakeConnector>): void => {
    fake.script.pushVerify({ facts: [], probe: { body: 'Reply with lantern.' } });
  };

  it('a swap target awaiting verification gets exactly one probe; a second trigger inside the window sends none', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    fake.script.setDefaultReconcile('found');
    const { agentId } = await connectBridge();
    const n = await startSwitch(agentId);
    expect(conn(n)).toMatchObject({ swap_state: 'awaiting_verify', state: 'pending', is_current: 0 });
    pairedVerify(fake);
    expect(await h.connections.probeAfterPairing(n)).toBe(true);
    expect(probes(fake)).toHaveLength(1);
    expect(fake.calls.filter((c) => c.method === 'reconcile').every((c) => c.handle?.connectionId === n)).toBe(true);

    h.clock.advance(60_000);
    pairedVerify(fake);
    expect(await h.connections.probeAfterPairing(n)).toBe(false);
    expect(probes(fake)).toHaveLength(1);
    // Inside the window the relay is not even asked.
    expect(verifies(fake)).toBe(1);
  });

  it('the pending current connection made on this computer gets one; a failed send releases the window for the next trigger', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    const { connectionId } = await connectBridge();
    fake.script.pushReconcile(new ConnectorError('retryable', 'relay down'));
    pairedVerify(fake);
    expect(await h.connections.probeAfterPairing(connectionId)).toBe(false);
    fake.script.setDefaultReconcile('found');
    pairedVerify(fake);
    expect(await h.connections.probeAfterPairing(connectionId)).toBe(true);
    expect(probes(fake)).toHaveLength(2);
  });

  it('none for a directory mirror, a revoked, verified or bound connection, or one that is not current and not a swap target', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    fake.script.setDefaultReconcile('found');
    const cases: Array<Record<string, unknown>> = [
      { remote_json: JSON.stringify({ directoryMirror: true }) },
      { state: 'revoked' },
      { state: 'verified' },
      { bind_state: 'bound' },
      { is_current: 0 },
    ];
    for (const cols of cases) {
      const { connectionId } = await connectBridge(`Dot ${Object.keys(cols)[0]}`);
      setConn(connectionId, cols);
      pairedVerify(fake);
      expect(await h.connections.probeAfterPairing(connectionId)).toBe(false);
    }
    expect(verifies(fake)).toBe(0);
    expect(probes(fake)).toHaveLength(0);
  });

  it('a failing verify never throws', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    const { connectionId } = await connectBridge();
    fake.script.pushVerify(new ConnectorError('retryable', 'relay down'));
    await expect(h.connections.probeAfterPairing(connectionId)).resolves.toBe(false);
    expect(await h.connections.probeAfterPairing('missing')).toBe(false);
  });
});

/**
 * A ConnectionService wired as the composition wires it for an account with agent threads: agents in `managed`
 * are in the account directory, `probe` is the directory's probe, `created` the switch hook.
 */
function directoryService(opts: {
  managed: Set<string>;
  probe?: (agentId: string) => Promise<unknown>;
  created?: (agentId: string, connectionId: string) => void;
  capture?: (seam: string, err: unknown, tags?: Record<string, string>) => void;
}): ConnectionService {
  return new ConnectionService({
    store: h.store, registry: h.registry, credentials: h.credentials, buildHandle: h.buildHandle, budget: h.budget,
    pump: { kick: () => undefined, noteActive: () => undefined, drainNow: async () => ({ pages: 0, complete: true }) },
    outbox: { kick: () => undefined }, now: h.clock.now, sleep: async () => undefined, logger: h.logger,
    captureSeamError: opts.capture ?? (() => undefined), directoryManaged: (id) => opts.managed.has(id),
    ...(opts.probe ? { directoryProbe: opts.probe } : {}),
    ...(opts.created ? { onSwitchCreated: opts.created } : {}),
  });
}

/** Merge pairing facts into a connection's remote_json, as the directory's connection summary writes them. */
function setPairing(id: string, facts: Record<string, unknown>): void {
  const remote = JSON.parse(String(conn(id)?.remote_json ?? '{}')) as Record<string, unknown>;
  setConn(id, { remote_json: JSON.stringify({ ...remote, ...facts }) });
}

describe('switch created: the early replace hook', () => {
  it('reports the new connection once its remote create completed; a failed create reports nothing', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    const created: Array<[string, string]> = [];
    const svc = directoryService({ managed: new Set(), created: (a, c) => { created.push([a, c]); } });
    const { agentId } = await connectBridge('Muse');
    const r = await svc.switchConnection({ agentId, connection: bridgeInput() });
    expect(created).toEqual([[agentId, r.connectionId]]);
    expect(conn(r.connectionId)).toMatchObject({ swap_state: 'awaiting_verify', connect_state: null });

    const { agentId: other } = await connectBridge('Dot');
    fake.script.pushConnect(new ConnectorError('retryable', 'relay down'));
    await expect(svc.switchConnection({ agentId: other, connection: bridgeInput() })).rejects.toMatchObject({ kind: 'retryable' });
    expect(created).toEqual([[agentId, r.connectionId]]);
  });

  it('a hook that throws does not fail the switch', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    const capture = vi.fn<(seam: string, err: unknown, tags?: Record<string, string>) => void>();
    const svc = directoryService({ managed: new Set(), capture, created: () => { throw new Error('boom'); } });
    const { agentId } = await connectBridge('Muse');
    const r = await svc.switchConnection({ agentId, connection: bridgeInput() });
    expect(r.pairing).not.toBeNull();
    expect(capture).toHaveBeenCalledWith('persistent-agents-switch', expect.any(Error), expect.objectContaining({ errorKind: 'switch_created_listener' }));
  });
});

describe('probeBoundAfterPairing: the directory probe for a bound connection, once per pairing', () => {
  it('a bound, pending current connection gets ONE directory probe once the vendor paired, and none over protocol 1', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    fake.script.setDefaultReconcile('found');
    const { agentId, connectionId } = await connectBridge('Muse');
    const probed: string[] = [];
    const svc = directoryService({ managed: new Set([agentId]), probe: async (id) => { probed.push(id); } });
    setConn(connectionId, { bind_state: 'bound' });
    // Not paired yet: nothing to probe.
    expect(await svc.probeBoundAfterPairing()).toEqual([]);
    const pairedAt = h.clock.now().getTime();
    setPairing(connectionId, { pairedClient: { name: 'Muse', redirectHost: 'muse.example', pairedAt } });
    expect(await svc.probeBoundAfterPairing()).toEqual([connectionId]);
    expect(probed).toEqual([agentId]);
    expect(JSON.parse(String(conn(connectionId)?.remote_json))).toMatchObject({ [DIRECTORY_PROBE_FOR_KEY]: pairedAt });
    // Every later trigger for the same pairing sends nothing (the feed runs often).
    h.clock.advance(DIRECTORY_PROBE_RETRY_MS * 3);
    expect(await svc.probeBoundAfterPairing()).toEqual([]);
    expect(await svc.probeAfterPairing(connectionId)).toBe(false);
    expect(probed).toEqual([agentId]);
    expect(fake.calls.filter((c) => c.method === 'verify' || c.method === 'reconcile')).toEqual([]);
    // A new pairing (after a new pairing code) gets its own.
    setPairing(connectionId, { pairCalledAt: new Date(h.clock.now().getTime()).toISOString() });
    expect(await svc.probeAfterPairing(connectionId)).toBe(true);
    expect(probed).toEqual([agentId, agentId]);
  });

  it('a refused directory probe is tried again only after DIRECTORY_PROBE_RETRY_MS, then once', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    const { agentId, connectionId } = await connectBridge('Muse');
    let refuse = true;
    let calls = 0;
    const svc = directoryService({
      managed: new Set([agentId]),
      probe: async () => {
        calls += 1;
        if (refuse) throw new ConnectorError('conflict', 'busy', { code: 'operation_in_progress' });
      },
    });
    setConn(connectionId, { bind_state: 'bound' });
    setPairing(connectionId, { pairCalledAt: h.clock.now().toISOString() });
    expect(await svc.probeBoundAfterPairing()).toEqual([]);
    expect(await svc.probeBoundAfterPairing()).toEqual([]);
    expect(calls).toBe(1);
    refuse = false;
    h.clock.advance(DIRECTORY_PROBE_RETRY_MS);
    expect(await svc.probeBoundAfterPairing()).toEqual([connectionId]);
    expect(await svc.probeBoundAfterPairing()).toEqual([]);
    expect(calls).toBe(2);
  });

  it('none on top of a protocol-1 probe already sent for this pairing before the bind; one once that probe is older than the pairing and its window', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    const { agentId, connectionId } = await connectBridge('Muse');
    const probed: string[] = [];
    const svc = directoryService({ managed: new Set([agentId]), probe: async (id) => { probed.push(id); } });
    // The vendor paired while the connection was not bound yet: the protocol-1 probe went out (probeSentAt), then
    // the binder bound it while it was still pending.
    const pairedAt = h.clock.now().getTime();
    setPairing(connectionId, { pairedClient: { name: 'Muse', redirectHost: 'muse.example', pairedAt } });
    h.clock.advance(1_000);
    setPairing(connectionId, { [PROBE_SENT_AT_KEY]: h.clock.now().toISOString() });
    setConn(connectionId, { bind_state: 'bound' });
    expect(await svc.probeBoundAfterPairing()).toEqual([]);
    // Still none once the window closed: that probe was sent for this pairing.
    h.clock.advance(PROBE_WINDOW_MS + 1);
    expect(await svc.probeBoundAfterPairing()).toEqual([]);
    expect(probed).toEqual([]);
    // A new pairing after it: held back while the protocol-1 probe's window is open, sent once it closed.
    setPairing(connectionId, { [PROBE_SENT_AT_KEY]: h.clock.now().toISOString() });
    h.clock.advance(1_000);
    setPairing(connectionId, { pairCalledAt: h.clock.now().toISOString() });
    expect(await svc.probeBoundAfterPairing()).toEqual([]);
    h.clock.advance(PROBE_WINDOW_MS);
    expect(await svc.probeBoundAfterPairing()).toEqual([connectionId]);
    expect(probed).toEqual([agentId]);
  });

  it('none on top of a directory probe already sent at or after the pairing ("Send a test message" included)', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    const { agentId, connectionId } = await connectBridge('Muse');
    const probed: string[] = [];
    const svc = directoryService({ managed: new Set([agentId]), probe: async (id) => { probed.push(id); } });
    setConn(connectionId, { bind_state: 'bound' });
    const pairedAt = h.clock.now().getTime();
    setPairing(connectionId, { pairedClient: { name: 'Muse', redirectHost: 'muse.example', pairedAt } });
    // AgentLifecycle.probe records every directory probe it sends on the current connection.
    setPairing(connectionId, { [DIRECTORY_PROBE_SENT_AT_KEY]: pairedAt + 500 });
    expect(await svc.probeBoundAfterPairing()).toEqual([]);
    // A probe sent before a newer pairing does not count for it.
    setPairing(connectionId, { pairCalledAt: new Date(pairedAt + 1_000).toISOString() });
    expect(await svc.probeBoundAfterPairing()).toEqual([connectionId]);
    expect(probed).toEqual([agentId]);
  });

  it('none for an agent outside the directory, a connection not bound yet, a verified one, a swap target or a mirror', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    const managed = new Set<string>();
    const probed: string[] = [];
    const svc = directoryService({ managed, probe: async (id) => { probed.push(id); } });
    const paired = { pairCalledAt: h.clock.now().toISOString() };
    const cases: Array<{ cols: Record<string, unknown>; inDirectory: boolean }> = [
      { cols: { bind_state: 'bound' }, inDirectory: false },
      { cols: { bind_state: 'importing' }, inDirectory: true },
      { cols: { bind_state: 'bound', state: 'verified' }, inDirectory: true },
      { cols: { bind_state: 'bound', remote_json: JSON.stringify({ directoryMirror: true, ...paired }) }, inDirectory: true },
    ];
    for (const [i, c] of cases.entries()) {
      const { agentId, connectionId } = await connectBridge(`Dot ${i}`);
      if (c.inDirectory) managed.add(agentId);
      setPairing(connectionId, paired);
      setConn(connectionId, c.cols);
      expect(await svc.probeAfterPairing(connectionId)).toBe(false);
    }
    // A swap target: the directory does not know it until the replace.
    const { agentId } = await connectBridge('Swap');
    managed.add(agentId);
    const n = (await svc.switchConnection({ agentId, connection: bridgeInput() })).connectionId;
    setPairing(n, paired);
    setConn(n, { bind_state: 'bound' });
    expect(await svc.probeBoundAfterPairing()).toEqual([]);
    expect(probed).toEqual([]);
  });
});
