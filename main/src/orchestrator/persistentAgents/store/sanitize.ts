/**
 * Pure helpers of the persistent-agents store: untrusted-text sanitising, link validation, content hashes,
 * time normalisation and handle slugs. No SQL, no state. Re-exported from persistentAgentStore.ts so the
 * service layer and the tests keep their import paths.
 */
import { createHash } from 'node:crypto';
import {
  PERSISTENT_AGENT_LINK_RE,
  PERSISTENT_AGENT_MAX_LINK_LENGTH,
  PERSISTENT_AGENT_MAX_LINKS,
  PERSISTENT_AGENT_MAX_MESSAGE_BYTES,
} from '../../../../../shared/types/persistentAgents';
import { parseTimestamp } from '../../../../../shared/utils/timestamp';

const TRUNCATED_MARKER = '\n[truncated]';

/** C0 controls except \t \n \r, plus DEL. */
// eslint-disable-next-line no-control-regex
const BODY_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
/** Bidi embedding/override/isolate controls (can visually reorder surrounding UI text). ZWJ/ZWNJ/LRM/RLM are kept. */
const BIDI_OVERRIDE_RE = /[‪-‮⁦-⁩]/g;

/** Cut a string to at most `maxBytes` UTF-8 bytes on a code-point boundary. */
function cutUtf8(s: string, maxBytes: number): string {
  let bytes = 0;
  let out = '';
  for (const ch of s) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n > maxBytes) break;
    bytes += n;
    out += ch;
  }
  return out;
}

/** Untrusted inbound body → inert text (control + bidi-override stripped, ≤ MAX_MESSAGE_BYTES with a marker). */
export function sanitizeInboundBody(raw: unknown): string {
  const s = (typeof raw === 'string' ? raw : '').replace(BODY_CONTROL_RE, '').replace(BIDI_OVERRIDE_RE, '');
  if (Buffer.byteLength(s, 'utf8') <= PERSISTENT_AGENT_MAX_MESSAGE_BYTES) return s;
  return cutUtf8(s, PERSISTENT_AGENT_MAX_MESSAGE_BYTES - Buffer.byteLength(TRUNCATED_MARKER, 'utf8')) + TRUNCATED_MARKER;
}

/** The relay's link rule: http(s), no whitespace, ≤ 2 048 chars, parseable. */
export function isValidLink(url: unknown): url is string {
  if (typeof url !== 'string' || url.length > PERSISTENT_AGENT_MAX_LINK_LENGTH) return false;
  if (!PERSISTENT_AGENT_LINK_RE.test(url)) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Keep at most PERSISTENT_AGENT_MAX_LINKS valid links; drop the rest silently. */
export function sanitizeLinks(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isValidLink).slice(0, PERSISTENT_AGENT_MAX_LINKS);
}

export function contentHashOf(kind: string, body: string, links: readonly string[]): string {
  return createHash('sha256').update(`${kind}\n${body}\n${links.join('\n')}`).digest('hex');
}

/** Normalise a connector-supplied time to ISO; invalid / missing → fallback. */
export function normalizeIso(v: unknown, fallback: string): string {
  if (typeof v === 'number' && Number.isFinite(v)) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? fallback : d.toISOString();
  }
  if (typeof v !== 'string' || v === '') return fallback;
  const d = parseTimestamp(v);
  return Number.isNaN(d.getTime()) ? fallback : d.toISOString();
}

/** displayName → handle base: lowercase, NFKD, non [a-z0-9] → '-', collapsed/trimmed, ≤ 32, '' → 'agent'. */
export function slugifyHandle(displayName: string): string {
  const slug = displayName
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
  return slug === '' ? 'agent' : slug;
}

/** At most `max` characters; null/undefined stay null. */
export function cut(s: string | null | undefined, max: number): string | null {
  if (s === null || s === undefined) return null;
  return s.length > max ? s.slice(0, max) : s;
}

export function finiteOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function intOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) ? v : null;
}
