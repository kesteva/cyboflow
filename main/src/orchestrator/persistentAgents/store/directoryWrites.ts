/**
 * An agent's place in the account directory: which local agents still have to be registered, what a
 * registration answered (the generation, the directory's handle, a provisional handle when the requested one
 * was taken there), a refusal, and a rename (of the name, the handle, or both; a handle rename also resolves a
 * handle conflict).
 *
 * Local handles stay unique across this machine (they are the cf/<handle>/ branch prefix). The directory's
 * handle is unique within the account and kept apart, in relay_handle; when the two differ the agent shows as
 * needing a rename (rows.agentHandleConflict). Nothing here renames an agent on its own.
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline): each function takes the
 * StoreCore; a write runs as one queued transaction and emits after it commits.
 */
import {
  THREADS_BIND_STATES,
  THREADS_CONNECTION_STATES,
  isAgentHandle,
  isAgentId,
  provisionalHandle,
  type DirectoryAgentView,
  type PairedClient,
  type ThreadsConnectionSummaryView,
} from '../../../../../shared/types/relayProtocol';
import { PERSISTENT_AGENT_HANDLE_RE, agentDisplayNameError, isOneOf } from '../../../../../shared/types/persistentAgents';
import { AgentNotFoundError, HandleTakenError, InvalidAgentInputError } from '../errors';
import {
  HANDLE_CONFLICT_COPY,
  HANDLE_PLACEHOLDER_COPY,
  parseRemote,
  type AgentRow,
  type ConnectionRow,
  type ThreadsIdentity,
} from '../rows';
import { MAX_ERROR_CHARS, a, failSwapInTxn, mergeRemoteJson, type StoreCore } from './storeCore';
import { ensureHomeThreadInTxn } from './threadWrites';
import { cut } from './sanitize';
import { getAgentRow, getSwapTarget } from './reads';
import { REPLACE_LOST_COPY, THREADS_REPLACE_FROM } from './lifecycleWrites';

export { HANDLE_CONFLICT_COPY, HANDLE_PLACEHOLDER_COPY };

/** A local agent the account directory does not know yet, with what POST /agents needs. */
export interface AgentToRegister {
  agentId: string;
  handle: string;
  displayName: string;
  vendor: string;
  /** The relay connection id of its current connection. */
  relayConnectionId: string;
}

/**
 * Local agents of this account the directory does not know yet: directory_state 'local', not archived, with a
 * live current Bridge connection whose remote create finished. An agent stamped with another account is never
 * listed; an unstamped one is listed when its connection was made under this account.
 */
export function listAgentsToRegister(core: StoreCore, identity: ThreadsIdentity): AgentToRegister[] {
  const rows = core.stmt(
    `SELECT a.id, a.handle, a.display_name, a.vendor, a.account_id, a.origin, c.remote_id, c.remote_json
       FROM persistent_agents a
       JOIN persistent_agent_connections c ON c.agent_id = a.id AND c.is_current = 1
      WHERE a.directory_state = 'local' AND a.archived_at IS NULL
        AND c.kind = 'bridge' AND c.connect_state IS NULL AND c.state != 'revoked' AND c.remote_id IS NOT NULL
      ORDER BY a.created_at ASC, a.id ASC`,
  ).all() as Array<{
    id: string; handle: string; display_name: string; vendor: string; account_id: string | null; origin: string | null;
    remote_id: string; remote_json: string | null;
  }>;
  const out: AgentToRegister[] = [];
  for (const r of rows) {
    if (r.account_id !== null || r.origin !== null) {
      if (r.account_id !== identity.accountId || r.origin !== identity.origin) continue;
    } else {
      const remote = parseRemote(r.remote_json);
      if (remote.accountId !== identity.accountId || remote.origin !== identity.origin) continue;
    }
    out.push({ agentId: r.id, handle: r.handle, displayName: r.display_name, vendor: r.vendor, relayConnectionId: r.remote_id });
  }
  return out;
}

/**
 * Agents of this account in the directory whose name given on this machine has not reached it yet
 * (directory_name_owed): renamed while their registration was in flight, and the name could not be sent since.
 */
export function listAgentsOwingDirectoryName(core: StoreCore, identity: ThreadsIdentity): string[] {
  const rows = core.stmt(
    `SELECT id FROM persistent_agents
      WHERE directory_name_owed = 1 AND directory_state != 'local' AND account_id = ? AND origin = ?
      ORDER BY created_at ASC, id ASC`,
  ).all(identity.accountId, identity.origin) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

/**
 * The directory accepted `name` for this agent: it is no longer owed. Only while the agent still has that name (a
 * later rename here is owed in its turn).
 */
export function clearDirectoryNameOwed(core: StoreCore, agentId: string, name: string): Promise<void> {
  return core.write(agentId, () => {
    core.stmt(
      'UPDATE persistent_agents SET directory_name_owed = NULL, updated_at = ? WHERE id = ? AND display_name = ? AND directory_name_owed = 1',
    ).run(core.iso(), agentId, name);
    return { result: undefined, emits: [] };
  });
}

/** True when another agent on this machine uses `handle`. */
export function isHandleTakenLocally(core: StoreCore, handle: string, exceptAgentId: string | null): boolean {
  return core.stmt('SELECT 1 FROM persistent_agents WHERE handle = ? AND id IS NOT ?').get(handle, exceptAgentId) !== undefined;
}

const isGeneration = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/**
 * True when a directory report is older than what this machine holds for the agent: its generation is below the
 * held one. This machine learns a generation first from an operation's answer (a replace accepted while it is
 * still running in the directory), and a feed page written before that operation completed still carries the
 * old connection and generation. Such a report changes nothing here.
 */
export function isStaleDirectoryReport(row: Pick<AgentRow, 'relay_generation'>, view: Pick<DirectoryAgentView, 'generation'>): boolean {
  return typeof row.relay_generation === 'number' && isGeneration(view.generation) && view.generation < row.relay_generation;
}

/**
 * Write what the directory holds for an agent onto its row, INSIDE the caller's transaction: the account stamp
 * (when unstamped), the generation (never lowered), the directory's handle, and the registration state. An
 * adopted agent stays adopted. Returns false (nothing written) for an unknown agent or another account's.
 */
export function writeDirectoryEntryInTxn(
  core: StoreCore, identity: ThreadsIdentity, row: AgentRow, view: DirectoryAgentView, now: string,
): boolean {
  const accountId = row.account_id ?? null;
  const origin = row.origin ?? null;
  const owned = (accountId === null && origin === null) || (accountId === identity.accountId && origin === identity.origin);
  if (!owned) return false;
  const conflict = view.handleConflict !== null && view.handleConflict !== undefined;
  core.stmt(
    `UPDATE persistent_agents
        SET account_id = COALESCE(account_id, ?), origin = COALESCE(origin, ?),
            relay_generation = CASE WHEN ? IS NULL THEN relay_generation
                                    ELSE MAX(COALESCE(relay_generation, 0), ?) END,
            relay_handle = COALESCE(?, relay_handle),
            directory_state = CASE WHEN directory_state = 'adopted' THEN 'adopted' WHEN ? = 1 THEN 'handle_conflict'
                                   ELSE 'registered' END,
            directory_error = CASE WHEN ? = 1 THEN ?
                                   WHEN COALESCE(?, relay_handle) IS NOT handle
                                    AND (directory_error IS NOT NULL OR relay_handle IS NULL
                                         OR COALESCE(?, relay_handle) IS NOT relay_handle) THEN ?
                                   ELSE NULL END,
            registered_at = COALESCE(registered_at, ?), updated_at = ?
      WHERE id = ?`,
  ).run(
    identity.accountId, identity.origin,
    isGeneration(view.generation) ? view.generation : null, isGeneration(view.generation) ? view.generation : null,
    isAgentHandle(view.handle) ? view.handle : null,
    conflict ? 1 : 0, conflict ? 1 : 0, HANDLE_CONFLICT_COPY,
    isAgentHandle(view.handle) ? view.handle : null, isAgentHandle(view.handle) ? view.handle : null,
    HANDLE_PLACEHOLDER_COPY, now, now, row.id,
  );
  return true;
}

/**
 * POST /agents answered for this agent (a new entry or a repeat): record it, stamp the agent and its home
 * thread with the account, and make sure the home thread exists. Returns false when the agent is gone or
 * belongs to another account (nothing written).
 */
export function markAgentRegistered(
  core: StoreCore, identity: ThreadsIdentity, agentId: string, view: DirectoryAgentView,
): Promise<boolean> {
  return core.write(agentId, () => {
    const row = getAgentRow(core, agentId);
    if (!row || view.agentId !== agentId) return { result: false, emits: [] };
    const now = core.iso();
    if (!writeDirectoryEntryInTxn(core, identity, row, view, now)) return { result: false, emits: [] };
    ensureHomeThreadInTxn(core, agentId, identity, now);
    core.stmt(
      `UPDATE persistent_agent_threads SET account_id = ?, origin = ?, updated_at = ?
        WHERE id = ? AND account_id IS NULL AND origin IS NULL`,
    ).run(identity.accountId, identity.origin, now, agentId);
    return { result: true, emits: [a('agents', agentId)] };
  });
}

/** The directory refused to register this agent: keep why, for the agent's card. Only while still unregistered. */
export function recordAgentDirectoryError(core: StoreCore, agentId: string, message: string): Promise<void> {
  return core.write(agentId, () => {
    const r = core.stmt(
      `UPDATE persistent_agents SET directory_error = ?, updated_at = ? WHERE id = ? AND directory_state = 'local'`,
    ).run(cut(message, MAX_ERROR_CHARS), core.iso(), agentId);
    return { result: undefined, emits: r.changes === 1 ? [a('agents', agentId)] : [] };
  });
}

/** The copy of a refused handle (field 'handle'). */
export const HANDLE_RULE_ERROR_COPY = 'Use lowercase letters, digits and dashes for the handle.';

/**
 * Check a rename before anything is written or sent: the handle against the handle rules, the name (trimmed)
 * against the create rules. Returns the trimmed name; throws InvalidAgentInputError naming the field, or when
 * neither is given.
 */
export function checkAgentRename(input: { handle?: string; displayName?: string }): { handle?: string; displayName?: string } {
  if (input.handle === undefined && input.displayName === undefined) {
    throw new InvalidAgentInputError('Change the name or the handle.');
  }
  if (input.handle !== undefined && (!PERSISTENT_AGENT_HANDLE_RE.test(input.handle) || !isAgentHandle(input.handle))) {
    throw new InvalidAgentInputError(HANDLE_RULE_ERROR_COPY, { field: 'handle' });
  }
  if (input.displayName !== undefined) {
    const problem = agentDisplayNameError(input.displayName);
    if (problem !== null) throw new InvalidAgentInputError(problem, { field: 'displayName' });
  }
  return {
    ...(input.handle !== undefined ? { handle: input.handle } : {}),
    ...(input.displayName !== undefined ? { displayName: input.displayName.trim() } : {}),
  };
}

/**
 * Rename an agent on this machine: its handle, its name, or both, in one transaction (a refused handle leaves the
 * name unchanged too). `relay` is the directory entry the rename was accepted with (PATCH /agents/:id answered),
 * so the directory's handle and generation are recorded with it. Without it only the local columns change: an
 * agent never registered, or one whose account handle another local agent uses (a local placeholder), whose
 * handle rename stays here; the handle the user picks then settles it (its reason is cleared). Refuses a
 * malformed handle or name, or a handle another local agent uses.
 */
export function renameAgent(
  core: StoreCore, identity: ThreadsIdentity | null, agentId: string,
  input: { handle?: string; displayName?: string; relay?: DirectoryAgentView | null },
): Promise<void> {
  let checked: { handle?: string; displayName?: string };
  try {
    checked = checkAgentRename(input);
  } catch (err) {
    return Promise.reject(err);
  }
  const { handle, displayName } = checked;
  return core.write(agentId, () => {
    const row = getAgentRow(core, agentId);
    if (!row) throw new AgentNotFoundError(agentId);
    if (handle !== undefined && isHandleTakenLocally(core, handle, agentId)) throw new HandleTakenError(handle);
    const now = core.iso();
    if (handle !== undefined) {
      core.stmt(
        `UPDATE persistent_agents
            SET handle = ?, directory_error = CASE WHEN relay_handle IS NULL THEN directory_error ELSE NULL END, updated_at = ?
          WHERE id = ?`,
      ).run(handle, now, agentId);
    }
    if (displayName !== undefined) {
      core.stmt('UPDATE persistent_agents SET display_name = ?, updated_at = ? WHERE id = ?').run(displayName, now, agentId);
    }
    // A new name given here for an agent the directory does not know yet is owed to it (a registration already in
    // flight asked for the old one). Once the directory answers with the agent's name, it is no longer owed.
    const name = displayName ?? row.display_name;
    const wasOwed = row.directory_name_owed === 1;
    const owed = input.relay
      ? wasOwed && !(typeof input.relay.name === 'string' && cut(input.relay.name.trim(), 80) === name)
      : wasOwed || ((row.directory_state ?? 'local') === 'local' && displayName !== undefined && displayName !== row.display_name);
    if (owed !== wasOwed) {
      core.stmt('UPDATE persistent_agents SET directory_name_owed = ? WHERE id = ?').run(owed ? 1 : null, agentId);
    }
    if (input.relay && identity) {
      const fresh = getAgentRow(core, agentId) ?? row;
      writeDirectoryEntryInTxn(core, identity, fresh, input.relay, now);
    }
    // A home thread is titled with its agent's name.
    const emits = displayName !== undefined ? [a('agents', agentId), a('threads', agentId)] : [a('agents', agentId)];
    return { result: undefined, emits };
  });
}

// ---------------------------------------------------------------------------
// The directory's connection summary
// ---------------------------------------------------------------------------

function isoOf(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** The vendor-facing URLs a directory summary names, or null for each it does not (revoked, or not reported). */
function endpointsOf(summary: ThreadsConnectionSummaryView): { mcpUrl: string | null; httpBase: string | null } {
  const ep: unknown = summary.endpoints;
  if (ep === null || typeof ep !== 'object') return { mcpUrl: null, httpBase: null };
  const o = ep as { mcpUrl?: unknown; httpBase?: unknown };
  const url = (v: unknown): string | null => (typeof v === 'string' && /^https?:\/\/\S{1,2000}$/.test(v) ? v : null);
  return { mcpUrl: url(o.mcpUrl), httpBase: url(o.httpBase) };
}

/** The later of two ISO times (either may be null). */
function laterIso(x: string | null, y: string | null): string | null {
  if (x === null) return y;
  if (y === null) return x;
  return x >= y ? x : y;
}

// eslint-disable-next-line no-control-regex
const CLIENT_NAME_STRIP_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
const REDIRECT_HOST_RE = /^[A-Za-z0-9.:[\]-]{1,253}$/;

/** A vendor-declared paired client as the directory reports it → a storable value (undefined = malformed, skip). */
function pairedClientOf(v: PairedClient | null | undefined): PairedClient | null | undefined {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'object' || typeof v.redirectHost !== 'string' || !REDIRECT_HOST_RE.test(v.redirectHost)) return undefined;
  const name = typeof v.name === 'string' ? v.name.replace(CLIENT_NAME_STRIP_RE, '').trim().slice(0, 100) : '';
  const pairedAt = typeof v.pairedAt === 'number' && Number.isFinite(v.pairedAt) ? v.pairedAt : 0;
  return { name: name === '' ? null : name, redirectHost: v.redirectHost, pairedAt };
}

/**
 * Mirror the directory's summary of an agent's connection onto the local row of that connection (matched by its
 * relay connection id), INSIDE the caller's transaction: its state (a row revoked here stays revoked; a 'pending'
 * report does not lower a 'verified' or 'stale' row while the connection is unbound), when it
 * was verified and last heard from (never earlier than what is stored), its pairing facts in remote_json (the
 * Bridge shows the verify checklist from them) and its bind state (a 'bound' row stays bound). Works the same for a connection this machine
 * created and for one it only mirrors. Returns the local connection id when the row became verified by this
 * report (round-trip evidence: a probe or a message picked up), else null.
 */
export function mirrorConnectionSummaryInTxn(
  core: StoreCore, agentId: string, summary: ThreadsConnectionSummaryView, now: string,
): string | null {
  if (typeof summary.connectionId !== 'string' || summary.connectionId === '') return null;
  const row = core.stmt(
    `SELECT * FROM persistent_agent_connections WHERE agent_id = ? AND remote_id = ? ORDER BY is_current DESC, created_at DESC LIMIT 1`,
  ).get(agentId, summary.connectionId) as ConnectionRow | undefined;
  if (!row) return null;
  // 'bound' is final for a connection (its protocol-1 mailbox was imported), so a report saying less, such as a
  // feed page written before the bind completed, does not lower it. Below 'bound' the report is taken as given.
  const reportedBind = isOneOf(THREADS_BIND_STATES, summary.bindState) ? summary.bindState : null;
  const bindState = row.bind_state === 'bound' ? 'bound' : reportedBind ?? row.bind_state ?? null;
  // Until a connection is bound, the directory sees none of its round trips (they happen on the protocol-1
  // mailbox this machine reads), so its 'pending' there means "no evidence", not "unverified": a local 'verified'
  // or 'stale' earned from that mailbox is kept. Once bound, the directory's state is applied in both directions.
  // A re-pair made elsewhere is applied before this (applyDirectoryChangesInTxn).
  const keepLocal = bindState !== 'bound' && summary.state === 'pending' && (row.state === 'verified' || row.state === 'stale');
  let state = row.state;
  if (row.state !== 'revoked' && !keepLocal && isOneOf(THREADS_CONNECTION_STATES, summary.state)) state = summary.state;
  const remote = parseRemote(row.remote_json);
  const patch: Record<string, unknown> = {
    pairCalledAt: isoOf(summary.pairCalledAt),
    firstPickupAt: (typeof remote.firstPickupAt === 'string' ? remote.firstPickupAt : null) ?? isoOf(summary.lastPickupAt),
    relayState: state === 'revoked' ? 'revoked' : 'active',
  };
  const paired = pairedClientOf(summary.pairedClient);
  if (paired !== undefined) patch.pairedClient = paired;
  // Where the vendor reaches it, so Pairing details work on a machine that only mirrors it. A revoked connection
  // reports none; the last known URLs stay.
  const endpoints = endpointsOf(summary);
  if (endpoints.mcpUrl !== null) patch.mcpUrl = endpoints.mcpUrl;
  if (endpoints.httpBase !== null) patch.httpBase = endpoints.httpBase;
  core.stmt(
    `UPDATE persistent_agent_connections
        SET state = ?, verified_at = ?, last_seen_at = ?, remote_json = ?, bind_state = ?, updated_at = ?
      WHERE id = ?`,
  ).run(
    state,
    laterIso(row.verified_at, isoOf(summary.verifiedAt)),
    laterIso(row.last_seen_at, laterIso(isoOf(summary.lastVendorCallAt), isoOf(summary.lastPickupAt))),
    mergeRemoteJson(row.remote_json, patch),
    bindState,
    now,
    row.id,
  );
  return row.state !== 'verified' && state === 'verified' ? row.id : null;
}

// ---------------------------------------------------------------------------
// Adoption, and changes other computers made
// ---------------------------------------------------------------------------

const RETIRED_REVOKE_STATE = `CASE WHEN remote_revoke_state IS NULL OR remote_revoke_state IN ('pending', 'gave_up')
                                  THEN 'done' ELSE remote_revoke_state END`;

/**
 * A free local handle for an agent whose directory handle `requested` another local agent uses: the same
 * `<handle>-<4 hex>` shape the directory uses for a provisional handle, the suffix seeded from the agent id so
 * every replay picks the same one. Null when none is free (practically never).
 */
function placeholderHandle(core: StoreCore, requested: string, agentId: string): string | null {
  const seed = Number.parseInt(agentId.replace(/-/g, '').slice(0, 4), 16) || 0;
  for (let i = 0; i < 256; i++) {
    const h = provisionalHandle(requested, ((seed + i) % 0x10000).toString(16).padStart(4, '0'));
    if (!isHandleTakenLocally(core, h, null)) return h;
  }
  return null;
}

/** The local row state for a directory connection state. */
function localState(s: unknown): string {
  return isOneOf(THREADS_CONNECTION_STATES, s) ? s : 'pending';
}

/**
 * A row that mirrors a connection of the account directory this machine did not create: no secret, no pairing,
 * never pulled (remote_json.directoryMirror), the Bridge's record shape with what the directory says about it,
 * its vendor-facing URLs included (a re-pairing from this machine shows them). Inserted current. Runs INSIDE the
 * caller's transaction; returns the new row id.
 */
function insertMirrorConnectionInTxn(
  core: StoreCore, identity: ThreadsIdentity, agentId: string, c: ThreadsConnectionSummaryView, now: string,
): string {
  const id = core.newId();
  const transport = c.transport === 'relay-http' ? 'relay-http' : 'relay-mcp';
  const state = localState(c.state);
  const endpoints = endpointsOf(c);
  const remote = {
    v: 1, origin: identity.origin, accountId: identity.accountId, relayConnectionId: c.connectionId, transport, label: null,
    mcpUrl: endpoints.mcpUrl ?? '', httpBase: endpoints.httpBase ?? '', pairingIssuedAt: null,
    pairedClient: pairedClientOf(c.pairedClient) ?? null,
    pairCalledAt: isoOf(c.pairCalledAt), firstInboundAt: null, firstPickupAt: isoOf(c.lastPickupAt),
    relayState: state === 'revoked' ? 'revoked' : 'active', directoryMirror: true,
  };
  core.stmt(
    `INSERT INTO persistent_agent_connections
       (id, agent_id, kind, connector_id, connector_version, transport, state, credential_id, capabilities_json, remote_id,
        remote_json, is_current, generation, bind_state, verified_at, last_seen_at, created_at, updated_at)
     VALUES (?, ?, 'bridge', 'bridge', 0, ?, ?, NULL, '{}', ?, ?, 1, 1, ?, ?, ?, ?, ?)`,
  ).run(
    id, agentId, transport, state, c.connectionId, JSON.stringify(remote),
    isOneOf(THREADS_BIND_STATES, c.bindState) ? c.bindState : null, isoOf(c.verifiedAt),
    laterIso(isoOf(c.lastVendorCallAt), isoOf(c.lastPickupAt)), now, now,
  );
  return id;
}

/**
 * Adopt an agent another computer created: an agent row (directory_state 'adopted', the account stamp, the
 * directory's generation and handle), a read-only mirror of its connection, and its home thread (thread id =
 * agent id, so a replay never makes a second one). It needs no pairing and holds no secret. When its handle is
 * taken by another agent on this machine it gets a placeholder handle and shows as needing a rename. Runs INSIDE
 * the caller's transaction; returns false (nothing written) for a malformed entry.
 */
export function adoptAgentInTxn(core: StoreCore, identity: ThreadsIdentity, agent: DirectoryAgentView, now: string): boolean {
  if (!isAgentId(agent.agentId) || !isAgentHandle(agent.handle) || typeof agent.vendor !== 'string') return false;
  const taken = isHandleTakenLocally(core, agent.handle, null);
  const handle = taken ? placeholderHandle(core, agent.handle, agent.agentId) : agent.handle;
  if (handle === null) return false;
  const name = typeof agent.name === 'string' && agent.name.trim() !== '' ? cut(agent.name.trim(), 80) ?? handle : handle;
  const conflict = agent.handleConflict !== null && agent.handleConflict !== undefined;
  const createdAt = isoOf(agent.createdAt) ?? now;
  core.stmt(
    `INSERT INTO persistent_agents
       (id, handle, display_name, vendor, github_login, archived_at, created_at, updated_at, account_id, origin,
        relay_generation, relay_handle, directory_state, directory_error, registered_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'adopted', ?, ?)`,
  ).run(
    agent.agentId, handle, name, cut(agent.vendor, 64) ?? 'other', agent.archived === true ? now : null, createdAt, now,
    identity.accountId, identity.origin, isGeneration(agent.generation) ? agent.generation : null, agent.handle,
    taken ? HANDLE_PLACEHOLDER_COPY : conflict ? HANDLE_CONFLICT_COPY : null, createdAt,
  );
  if (agent.connection && typeof agent.connection.connectionId === 'string' && agent.connection.connectionId !== '') {
    insertMirrorConnectionInTxn(core, identity, agent.agentId, agent.connection, now);
  }
  ensureHomeThreadInTxn(core, agent.agentId, identity, now);
  core.stmt(
    `UPDATE persistent_agent_threads SET account_id = ?, origin = ?, updated_at = ?
      WHERE id = ? AND account_id IS NULL AND origin IS NULL`,
  ).run(identity.accountId, identity.origin, now, agent.agentId);
  return true;
}

/**
 * What another computer changed on an agent this machine has, INSIDE the caller's transaction. `before` is the
 * row as it was before this report was written. A report a generation behind what is held changes nothing.
 * - A rename made in the directory (its handle changed since the last report, with no conflict) is followed here
 *   when the handle is free on this machine; otherwise the local handle stays and the agent shows as needing a
 *   rename.
 * - A name change made in the directory is followed here, whichever computer created the agent (the name has no
 *   addressing or branch effect), except while this machine still owes the directory a newer name
 *   (directory_name_owed): that name is kept and sent; once the directory reports it, nothing is owed.
 * - Archived in the directory: archived here. An adopted agent also follows an unarchive.
 * - No connection (disconnected elsewhere): the current row is revoked, its remote revoke done.
 * - The same connection reported pending under a higher generation (re-paired elsewhere): a verified or stale
 *   current row goes back to pending.
 * - Another connection is now the agent's (replaced elsewhere, or this machine's own replace whose answer was
 *   lost): the current row is retired (revoked by the directory) and the row for that connection becomes current,
 *   inserted as a mirror when this machine has none. The summary itself is mirrored afterwards.
 * - Either way, a swap this machine has waiting for its replace (a new connection it created, not the one the
 *   directory now names) lost to that change: it fails in this transaction and its connection, which the
 *   directory never took, is queued for the protocol-1 revoke. Replacing it later would overwrite the change.
 */
export function applyDirectoryChangesInTxn(
  core: StoreCore, before: AgentRow, agent: DirectoryAgentView, now: string, identity: ThreadsIdentity,
): void {
  if (isStaleDirectoryReport(before, agent)) return;
  const adopted = before.directory_state === 'adopted';
  const prevRelayHandle = before.relay_handle ?? null;
  if (isAgentHandle(agent.handle) && (agent.handleConflict === null || agent.handleConflict === undefined)
    && prevRelayHandle !== null && prevRelayHandle !== agent.handle && before.handle !== agent.handle
    && !isHandleTakenLocally(core, agent.handle, before.id)) {
    core.stmt('UPDATE persistent_agents SET handle = ?, directory_error = NULL, updated_at = ? WHERE id = ?')
      .run(agent.handle, now, before.id);
  }
  if (typeof agent.name === 'string' && agent.name.trim() !== '') {
    const name = cut(agent.name.trim(), 80);
    if (before.directory_name_owed !== 1) {
      core.stmt('UPDATE persistent_agents SET display_name = ?, updated_at = ? WHERE id = ?').run(name, now, before.id);
    } else if (name === before.display_name) {
      // The directory has the name this machine owed it: nothing is owed any more.
      core.stmt('UPDATE persistent_agents SET directory_name_owed = NULL, updated_at = ? WHERE id = ?').run(now, before.id);
    }
  }
  if (agent.archived === true) {
    core.stmt('UPDATE persistent_agents SET archived_at = COALESCE(archived_at, ?), updated_at = ? WHERE id = ?').run(now, now, before.id);
  } else if (adopted && agent.archived === false) {
    core.stmt('UPDATE persistent_agents SET archived_at = NULL, updated_at = ? WHERE id = ?').run(now, before.id);
  }
  const cur = core.stmt('SELECT * FROM persistent_agent_connections WHERE agent_id = ? AND is_current = 1').get(before.id) as
    ConnectionRow | undefined;
  const c = agent.connection;
  const reported = c === null ? null
    : c && typeof c.connectionId === 'string' && c.connectionId !== '' ? c.connectionId : undefined;
  if (reported !== undefined) failSupersededSwapInTxn(core, before.id, cur, reported, now);
  if (c === null) {
    if (cur && cur.remote_id !== null) {
      core.stmt(
        `UPDATE persistent_agent_connections
            SET state = 'revoked', remote_revoke_state = ${RETIRED_REVOKE_STATE}, remote_revoke_next_at = NULL,
                remote_json = ?, updated_at = ?
          WHERE id = ?`,
      ).run(mergeRemoteJson(cur.remote_json, { relayState: 'revoked' }), now, cur.id);
    }
    return;
  }
  if (!c || typeof c.connectionId !== 'string' || c.connectionId === '') return;
  if (cur?.remote_id === c.connectionId) {
    // Re-paired elsewhere: the same connection, reported pending under a generation above the one held. This
    // machine raises the held generation on its own repair and replace before the feed carries them, so a higher
    // generation seen first here is another computer's change. The vendor has to pair again, so a local 'verified'
    // or 'stale' goes back to 'pending' even while unbound, where the summary mirror would otherwise keep it.
    if (typeof before.relay_generation === 'number' && isGeneration(agent.generation) && agent.generation > before.relay_generation
      && c.state === 'pending' && (cur.state === 'verified' || cur.state === 'stale')) {
      core.stmt(`UPDATE persistent_agent_connections SET state = 'pending', updated_at = ? WHERE id = ?`).run(now, cur.id);
    }
    return;
  }
  const known = core.stmt(
    `SELECT * FROM persistent_agent_connections WHERE agent_id = ? AND remote_id = ? ORDER BY created_at DESC LIMIT 1`,
  ).get(before.id, c.connectionId) as ConnectionRow | undefined;
  // Retire before promoting (idx_pac_current).
  core.stmt(
    `UPDATE persistent_agent_connections
        SET is_current = 0, replaced_at = COALESCE(replaced_at, ?), state = 'revoked',
            remote_revoke_state = ${RETIRED_REVOKE_STATE}, remote_revoke_next_at = NULL, updated_at = ?
      WHERE agent_id = ? AND is_current = 1`,
  ).run(now, now, before.id);
  if (known) {
    core.stmt(
      `UPDATE persistent_agent_connections SET is_current = 1, swap_state = NULL, swap_error = NULL, updated_at = ? WHERE id = ?`,
    ).run(now, known.id);
  } else {
    insertMirrorConnectionInTxn(core, identity, before.id, c, now);
  }
}

/**
 * The directory reports `reported` (null: no connection) as the agent's connection while this machine has a swap
 * waiting to replace it with another one. When the report is a change (a different connection than the current
 * row, or a disconnect of a live one), another computer changed the agent first: the swap fails as a lost replace
 * and its connection is queued for the protocol-1 revoke. A report of the swap's own connection is this machine's
 * replace (its answer lost), promoted by the caller; a report of the unchanged current connection changes nothing.
 */
function failSupersededSwapInTxn(
  core: StoreCore, agentId: string, cur: ConnectionRow | undefined, reported: string | null, now: string,
): void {
  const swap = getSwapTarget(core, agentId);
  if (!swap || !(THREADS_REPLACE_FROM as readonly string[]).includes(swap.swap_state ?? '') || swap.remote_id === null
    || swap.remote_id === reported) {
    return;
  }
  const changed = reported === null ? cur !== undefined && cur.state !== 'revoked' : cur?.remote_id !== reported;
  if (!changed) return;
  if (failSwapInTxn(core, swap, REPLACE_LOST_COPY, true, now)) {
    core.logger?.info('[persistent-agents] a pending replace lost to a change another computer made', { connectionId: swap.id });
  }
}
