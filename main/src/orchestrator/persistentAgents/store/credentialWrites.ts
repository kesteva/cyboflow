/**
 * vendor_credentials rows (ciphertext only; plaintext never enters the store).
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline): each function takes the
 * StoreCore; a write runs as one queued transaction and emits after it commits.
 */
import type {
  CredentialReference,
  VendorCredentialState,
  VendorCredentialVendor,
} from '../../../../../shared/types/persistentAgents';
import { CredentialNotFoundError } from '../errors';
import { CREDENTIALS_QUEUE, MAX_ERROR_CHARS, a, type StoreCore } from './storeCore';
import { cut } from './sanitize';
import { getCredentialRow, listCredentialReferenceRows } from './reads';

export async function insertCredential(
  core: StoreCore,
  c: { vendor: VendorCredentialVendor; label: string; cipher: Buffer; fingerprint: string },
): Promise<{ id: string }> {
  const id = core.newId();
  return core.write(CREDENTIALS_QUEUE, () => {
    const now = core.iso();
    core.stmt(
      `INSERT INTO vendor_credentials (id, vendor, label, secret_ciphertext, fingerprint, state, version,
         last_error, last_verified_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'ok', 1, NULL, NULL, ?, ?)`,
    ).run(id, c.vendor, c.label, c.cipher, c.fingerprint, now, now);
    return { result: { id }, emits: [a('credentials', null)] };
  });
}

export async function rotateCredential(
  core: StoreCore,
  id: string,
  cipher: Buffer,
  fingerprint: string,
): Promise<{ version: number; reopenedConnectionIds: string[] }> {
  return core.write(CREDENTIALS_QUEUE, () => {
    const now = core.iso();
    const r = core.stmt(
      `UPDATE vendor_credentials SET secret_ciphertext = ?, fingerprint = ?, version = version + 1, state = 'ok',
          last_error = NULL, updated_at = ?
        WHERE id = ?`,
    ).run(cipher, fingerprint, now, id);
    if (r.changes !== 1) throw new CredentialNotFoundError(id);
    const reopened = core.stmt(
      `UPDATE persistent_agent_connections SET auth_retry_at = ?, updated_at = ?
        WHERE credential_id = ? AND state = 'auth_failed'
      RETURNING id, agent_id`,
    ).all(now, now, id) as Array<{ id: string; agent_id: string }>;
    const version = (core.stmt('SELECT version FROM vendor_credentials WHERE id = ?').get(id) as { version: number }).version;
    return {
      result: { version, reopenedConnectionIds: reopened.map((x) => x.id) },
      emits: [
        a('credentials', null),
        ...reopened.map((x) => a('connection', x.agent_id)),
      ],
    };
  });
}

export async function setCredentialState(
  core: StoreCore,
  id: string,
  state: VendorCredentialState,
  lastError: string | null,
): Promise<void> {
  return core.write(CREDENTIALS_QUEUE, () => {
    const r = core.stmt('UPDATE vendor_credentials SET state = ?, last_error = ?, updated_at = ? WHERE id = ?')
      .run(state, cut(lastError, MAX_ERROR_CHARS), core.iso(), id);
    if (r.changes !== 1) throw new CredentialNotFoundError(id);
    return { result: undefined, emits: [a('credentials', null)] };
  });
}

export async function forgetCredential(
  core: StoreCore,
  id: string,
  detach: boolean,
): Promise<{ forgotten: true } | { forgotten: false; referencedBy: CredentialReference[] }> {
  return core.write<{ forgotten: true } | { forgotten: false; referencedBy: CredentialReference[] }>(CREDENTIALS_QUEUE, () => {
    const now = core.iso();
    if (getCredentialRow(core, id) === null) throw new CredentialNotFoundError(id);
    const refs = listCredentialReferenceRows(core, id).map((r) => ({
      agentId: r.agent_id, displayName: r.display_name, connectionId: r.connection_id,
    }));
    if (refs.length > 0 && !detach) return { result: { forgotten: false as const, referencedBy: refs }, emits: [] };
    const detached = core.stmt(
      `UPDATE persistent_agent_connections
          SET state = 'auth_failed', error_kind = 'credential_forgotten', last_error = 'API key was removed',
              credential_id = NULL, updated_at = ?
        WHERE credential_id = ? AND state != 'revoked'
      RETURNING agent_id`,
    ).all(now, id) as Array<{ agent_id: string }>;
    core.stmt('DELETE FROM vendor_credentials WHERE id = ?').run(id);
    const agents = new Set(detached.map((d) => d.agent_id));
    return {
      result: { forgotten: true as const },
      emits: [
        a('credentials', null),
        ...[...agents].map((agentId) => a('connection', agentId)),
      ],
    };
  });
}
