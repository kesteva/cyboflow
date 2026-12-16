/**
 * The non-secret per-connection record the Bridge keeps in remote_json, and the sanitisers applied to vendor-declared
 * text before it is shown or sent.
 * Never stored here: pairing codes, relay-http tokens, instruction briefs, the device token.
 */
import type { PairedClient, RelayTransport } from '../../../../../../shared/types/relayProtocol';
import type { CloudDevice } from '../../../cloud/cloudAccountHandle';
import { BRIDGE_LABEL_MAX, RELAY_CONNECTION_ID_RE } from './constants';

export interface BridgeRemoteV1 {
  v: 1;
  /** Cloud origin at connect time. */
  origin: string;
  /** Cloud accountId at connect time. */
  accountId: string;
  relayConnectionId: string;
  transport: RelayTransport;
  /** What was sent to the relay as the connection label. */
  label: string | null;
  /** From the relay response, never built client-side. */
  mcpUrl: string;
  httpBase: string;
  /** The account directory's paired client (name already sanitised). */
  pairedClient: PairedClient | null;
  /** ISO: when the connector confirmed the pairing, as the account directory reports it. */
  pairCalledAt: string | null;
  /** ISO: the vendor's last call, as the account directory reports it. */
  lastVendorCallAt: string | null;
  /** ISO: the vendor's last pickup, as the account directory reports it. */
  lastPickupAt: string | null;
  relayState: 'active' | 'revoked';
}

function isTransport(v: unknown): v is RelayTransport {
  return v === 'relay-mcp' || v === 'relay-http';
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** A stored pairedClient (already sanitised when written); anything malformed reads as null. */
function readPairedClient(v: unknown): PairedClient | null {
  if (v === null || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.redirectHost !== 'string' || typeof o.pairedAt !== 'number') return null;
  if (o.name !== null && typeof o.name !== 'string') return null;
  return { name: o.name, redirectHost: o.redirectHost, pairedAt: o.pairedAt };
}

/** remote_json → BridgeRemoteV1, or null when it is not a valid v1 Bridge record. */
export function parseBridgeRemote(raw: unknown): BridgeRemoteV1 | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.v !== 1) return null;
  if (typeof o.origin !== 'string' || o.origin === '') return null;
  if (typeof o.accountId !== 'string' || o.accountId === '') return null;
  if (typeof o.relayConnectionId !== 'string' || !RELAY_CONNECTION_ID_RE.test(o.relayConnectionId)) return null;
  if (!isTransport(o.transport)) return null;
  if (typeof o.mcpUrl !== 'string' || typeof o.httpBase !== 'string') return null;
  return {
    v: 1,
    origin: o.origin,
    accountId: o.accountId,
    relayConnectionId: o.relayConnectionId,
    transport: o.transport,
    label: strOrNull(o.label),
    mcpUrl: o.mcpUrl,
    httpBase: o.httpBase,
    pairedClient: readPairedClient(o.pairedClient),
    pairCalledAt: strOrNull(o.pairCalledAt),
    lastVendorCallAt: strOrNull(o.lastVendorCallAt),
    lastPickupAt: strOrNull(o.lastPickupAt),
    relayState: o.relayState === 'revoked' ? 'revoked' : 'active',
  };
}

/** The connection belongs to the currently signed-in account on the same origin. */
export function bridgeRemoteMatchesAccount(r: BridgeRemoteV1, dev: CloudDevice | null): boolean {
  return dev !== null && r.origin === dev.origin && r.accountId === dev.accountId;
}

// ---- Sanitisers --------------------------------------------------------------------------------------

/** C0/C1 controls, zero-width characters, bidi embeddings/overrides/isolates, BOM. */
// eslint-disable-next-line no-control-regex
const CLIENT_NAME_STRIP_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** Vendor-declared client name → safe display text (≤ 100 chars) or null. */
export function sanitizeClientName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(CLIENT_NAME_STRIP_RE, '').trim().slice(0, 100);
  return cleaned === '' ? null : cleaned;
}

// eslint-disable-next-line no-control-regex
const LABEL_STRIP_RE = /[\u0000-\u001f\u007f]/g;

/** Relay connection label: control characters stripped, trimmed, ≤ 100 chars; '' → null (omitted). */
export function sanitizeLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(LABEL_STRIP_RE, '').trim().slice(0, BRIDGE_LABEL_MAX).trim();
  return cleaned === '' ? null : cleaned;
}
