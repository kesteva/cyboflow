import { describe, it, expect, vi, afterEach } from 'vitest';
import { ConnectorError } from '../connectorErrors';
import {
  ConnectorUnavailableError,
  ControlNotSupportedError,
  CredentialUndecryptableError,
} from '../errors';
import { createFakeConnector, makeHarness, type Harness } from './fakeConnector';

let h: Harness;
afterEach(() => { h?.raw.close(); });

const bridgeInput = (transport: 'relay-mcp' | 'relay-http' = 'relay-mcp') =>
  ({ kind: 'bridge' as const, connectorId: 'bridge' as const, transport });

async function connectBridge(name = 'Dot', transport: 'relay-mcp' | 'relay-http' = 'relay-mcp') {
  return h.connections.createAgentConnection({ agent: { displayName: name, vendor: 'openai-dots' }, connection: bridgeInput(transport) }, null);
}
async function connectNative(name = 'Cma', credentialId?: string) {
  return h.connections.createAgentConnection({
    agent: { displayName: name, vendor: 'anthropic-cma' },
    connection: {
      kind: 'native', connectorId: 'claude-managed-agents', remote: {},
      credential: credentialId ? { mode: 'existing', credentialId } : { mode: 'new', label: 'k', secret: 'sk-ant-TEST-123456' },
    },
  }, null);
}
const conn = (id: string): Record<string, unknown> | undefined =>
  h.raw.prepare('SELECT * FROM persistent_agent_connections WHERE id = ?').get(id) as Record<string, unknown> | undefined;
const setConn = (id: string, cols: Record<string, unknown>): void => {
  const keys = Object.keys(cols);
  h.raw.prepare(`UPDATE persistent_agent_connections SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => cols[k]), id);
};
const credOf = (connectionId: string): string => String(conn(connectionId)?.credential_id);
const agentCount = (): number => (h.raw.prepare('SELECT COUNT(*) AS n FROM persistent_agents').get() as { n: number }).n;

describe('createAgentConnection', () => {
  it('creates the agent and its connection here and remotely, and returns the pairing payload with its token', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    const r = await connectBridge('Muse', 'relay-http');
    expect(r.pairing?.oneTimeToken).toBe('cbh_onetime_secret');
    expect(r.relayConnectionId).toBe(conn(r.connectionId)?.remote_id);
    expect(conn(r.connectionId)).toMatchObject({ is_current: 1, connect_state: null, swap_state: null });
    expect(conn(r.connectionId)?.remote_json).not.toContain('cbh_');
    // Nothing is remembered until the caller says the connection is the agent's (after its bind).
    expect(h.connections.getPairing(r.connectionId)).toBeNull();
  });

  it('a remote failure deletes the agent', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    fake.script.pushConnect(new ConnectorError('conflict', 'limit', { code: 'connection_limit' }));
    await expect(connectBridge()).rejects.toMatchObject({ kind: 'conflict' });
    expect(agentCount()).toBe(0);
  });

  it('a failed save revokes the remote object and deletes the agent', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    vi.spyOn(h.store, 'completeConnectionCreate').mockRejectedValueOnce(new Error('disk full'));
    await expect(connectBridge()).rejects.toThrow('disk full');
    expect(fake.calls.map((c) => c.method)).toEqual(['connect', 'rollbackConnect']);
    expect(agentCount()).toBe(0);
  });

  it('an unexpected connect failure is wrapped as a retryable ConnectorError and reported', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    const boom = new TypeError('boom');
    fake.script.pushConnect(boom);
    await expect(connectBridge()).rejects.toMatchObject({ name: 'ConnectorError', kind: 'retryable' });
    expect(h.capture).toHaveBeenCalledWith('connector-connect', boom, expect.objectContaining({ connectorId: 'bridge', errorKind: 'retryable' }));
  });

  it('refused when the connector is unavailable (signed out): nothing is created', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    fake.script.setAvailability({ state: 'signed_out', message: 'Sign in to cyboflow cloud to use the Bridge.', retryAt: null });
    await expect(connectBridge()).rejects.toBeInstanceOf(ConnectorUnavailableError);
    expect(fake.calls).toHaveLength(0);
    expect(agentCount()).toBe(0);
  });

  it('discardCreatedAgent removes the local rows, revoking the remote connection only when asked', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    const kept = await connectBridge('Kept');
    await h.connections.discardCreatedAgent(kept, { revoke: false });
    expect(fake.calls.some((c) => c.method === 'rollbackConnect')).toBe(false);
    const gone = await connectBridge('Gone');
    await h.connections.discardCreatedAgent(gone, { revoke: true });
    expect(fake.calls.filter((c) => c.method === 'rollbackConnect')).toHaveLength(1);
    expect(agentCount()).toBe(0);
  });
});

describe('createDetachedConnection', () => {
  it('creates the remote connection for an existing agent and writes no local row; discardDetached revokes it', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    const { agentId } = await connectBridge();
    const before = (h.raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_connections').get() as { n: number }).n;
    const agent = h.store.getAgentRow(agentId);
    if (!agent) throw new Error('agent');
    const d = await h.connections.createDetachedConnection(agent, bridgeInput());
    expect(d.relayConnectionId).toBe(d.outcome.remoteId);
    expect(conn(d.connectionId)).toBeUndefined();
    expect((h.raw.prepare('SELECT COUNT(*) AS n FROM persistent_agent_connections').get() as { n: number }).n).toBe(before);
    await h.connections.discardDetached(d);
    expect(fake.calls.at(-1)?.method).toBe('rollbackConnect');
  });
});

describe('revokeUnclaimed', () => {
  it('revokes the connection over the connector; one already gone counts as revoked; another failure is thrown', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    const { connectionId } = await connectBridge();
    await h.connections.revokeUnclaimed(connectionId);
    fake.script.pushDisconnect(new ConnectorError('not_found', 'gone'));
    await h.connections.revokeUnclaimed(connectionId);
    fake.script.pushDisconnect(new ConnectorError('retryable', 'down'));
    await expect(h.connections.revokeUnclaimed(connectionId)).rejects.toMatchObject({ kind: 'retryable' });
    expect(fake.calls.filter((c) => c.method === 'disconnect')).toHaveLength(3);
  });
});

describe('the pairing cache', () => {
  it('is keyed by the relay connection: any local row of it sees the payload, without its token, until it expires', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    const r = await connectBridge('Muse', 'relay-http');
    h.connections.rememberPairing(r.relayConnectionId, null, r.pairing);
    const cached = h.connections.getPairing(r.connectionId);
    expect(cached).toMatchObject({ connectionId: r.connectionId, oneTimeToken: null, instructionBrief: null, mcpUrl: r.pairing?.mcpUrl });
    // Another local row for the same relay connection (a mirror the feed inserted in its place) finds it too.
    const other = await connectBridge('Other');
    setConn(r.connectionId, { remote_id: null });
    setConn(other.connectionId, { remote_id: r.relayConnectionId });
    expect(h.connections.getPairing(other.connectionId)?.connectionId).toBe(other.connectionId);
    setConn(other.connectionId, { remote_id: null });
    setConn(r.connectionId, { remote_id: r.relayConnectionId });
    h.clock.advance(10 * 60_000);
    expect(h.connections.getPairing(r.connectionId)).toBeNull();
  });

  it('is forgotten once the agent\'s generation moves past the one it was issued under (a new code voids it)', async () => {
    const fake = createFakeConnector({ now: () => h.clock.now() });
    h = makeHarness({ connectors: [fake] });
    const r = await connectBridge('Muse');
    h.raw.prepare('UPDATE persistent_agents SET relay_generation = 3 WHERE id = ?').run(r.agentId);
    h.connections.rememberPairing(r.relayConnectionId, 3, r.pairing);
    expect(h.connections.getPairing(r.connectionId)?.pairingCode).toBe(r.pairing?.pairingCode);
    // Another computer issued a new code: the feed raised the generation held here.
    h.raw.prepare('UPDATE persistent_agents SET relay_generation = 4 WHERE id = ?').run(r.agentId);
    expect(h.connections.getPairing(r.connectionId)).toBeNull();
    h.raw.prepare('UPDATE persistent_agents SET relay_generation = 3 WHERE id = ?').run(r.agentId);
    expect(h.connections.getPairing(r.connectionId)).toBeNull();
  });
});

describe('control', () => {
  it('allowed when declared even if unobserved; refused when undeclared', async () => {
    const fake = createFakeConnector({ kind: 'native', withControl: true });
    h = makeHarness({ connectors: [fake] });
    const { agentId } = await connectNative();
    await h.connections.control(agentId, 'interrupt');
    expect(fake.calls.filter((c) => c.method === 'control').map((c) => c.args[0])).toEqual(['interrupt']);
    await expect(h.connections.control(agentId, 'end')).rejects.toBeInstanceOf(ControlNotSupportedError);
  });

  it('works on a connection another computer created (a directory mirror)', async () => {
    const fake = createFakeConnector({ kind: 'native', withControl: true });
    h = makeHarness({ connectors: [fake] });
    const { agentId, connectionId } = await connectNative();
    setConn(connectionId, { remote_json: JSON.stringify({ directoryMirror: true }) });
    await h.connections.control(agentId, 'interrupt');
    expect(fake.calls.filter((c) => c.method === 'control')).toHaveLength(1);
  });

  it('a named core error from a connector call passes through unchanged and is not reported', async () => {
    const fake = createFakeConnector({ kind: 'native', withControl: true });
    h = makeHarness({ connectors: [fake] });
    const { agentId, connectionId } = await connectNative();
    fake.connector.control = async () => { throw new CredentialUndecryptableError(credOf(connectionId)); };
    await expect(h.connections.control(agentId, 'interrupt')).rejects.toMatchObject({ name: 'CredentialUndecryptableError' });
    expect(h.capture).not.toHaveBeenCalled();
    expect(conn(connectionId)?.state).not.toBe('auth_failed');
  });
});

describe('boot', () => {
  it('a connect a crash interrupted before its remote create finished: its agent is deleted', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    await h.store.createAgent({
      agent: { displayName: 'Half', vendor: 'other' },
      connection: { kind: 'bridge', connectorId: 'bridge', connectorVersion: 1, transport: 'relay-mcp', credentialId: null, descriptor: fake.registration.definition.capabilities },
    });
    await h.connections.recoverOnBoot();
    expect(agentCount()).toBe(0);
  });

  it('a swap target past the point where the older build may have sent the replace is removed but not revoked', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    const { agentId, connectionId } = await connectBridge();
    const leftover = await connectBridge('Leftover');
    setConn(leftover.connectionId, {
      agent_id: agentId, is_current: 0, swap_state: 'activating', swap_from_connection_id: connectionId,
    });
    h.raw.prepare('DELETE FROM persistent_agents WHERE id = ?').run(leftover.agentId);
    await h.connections.recoverOnBoot();
    expect(fake.calls.filter((c) => c.method === 'disconnect')).toEqual([]);
    expect(conn(leftover.connectionId)).toBeUndefined();
    expect(conn(connectionId)).toMatchObject({ is_current: 1 });
  });

  it('a retired connection an older build was still revoking gets one revoke: done, or given up', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    const { agentId } = await connectBridge();
    const ok = await connectBridge('Ok');
    const fails = await connectBridge('Fails');
    for (const x of [ok, fails]) {
      setConn(x.connectionId, { agent_id: agentId, is_current: 0, state: 'revoked', remote_revoke_state: 'pending', remote_revoke_attempts: 3 });
      h.raw.prepare('DELETE FROM persistent_agents WHERE id = ?').run(x.agentId);
    }
    const snapshot = h.connections.captureBootState();
    expect(new Set(snapshot.revokes)).toEqual(new Set([ok.connectionId, fails.connectionId]));
    const order = snapshot.revokes;
    for (const id of order) {
      if (id === fails.connectionId) fake.script.pushDisconnect(new ConnectorError('retryable', 'down'));
      else fake.script.pushDisconnect(undefined);
    }
    await h.connections.recoverOnBoot(snapshot);
    expect(conn(ok.connectionId)).toMatchObject({ remote_revoke_state: 'done' });
    expect(conn(fails.connectionId)).toMatchObject({ remote_revoke_state: 'gave_up' });
  });

  it('a swap target an older build left is revoked (best effort) and removed; the current connection is untouched', async () => {
    const fake = createFakeConnector();
    h = makeHarness({ connectors: [fake] });
    const { agentId, connectionId } = await connectBridge();
    const leftover = await connectBridge('Leftover');
    setConn(leftover.connectionId, {
      agent_id: agentId, is_current: 0, swap_state: 'awaiting_verify', swap_from_connection_id: connectionId,
    });
    h.raw.prepare('DELETE FROM persistent_agents WHERE id = ?').run(leftover.agentId);
    fake.script.pushDisconnect(new ConnectorError('paused', 'not yet'));
    const snapshot = h.connections.captureBootState();
    expect(snapshot.swaps).toEqual([leftover.connectionId]);
    await h.connections.recoverOnBoot(snapshot);
    expect(fake.calls.filter((c) => c.method === 'disconnect').map((c) => c.handle?.connectionId)).toEqual([leftover.connectionId]);
    expect(conn(leftover.connectionId)).toBeUndefined();
    expect(conn(connectionId)).toMatchObject({ is_current: 1, state: 'pending' });
  });
});
