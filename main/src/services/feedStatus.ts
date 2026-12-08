import type { FeedDeprecationNotice } from '../../../shared/types/updater';

/**
 * Out-of-band "this feed cannot update you" channel.
 *
 * If a signing change (or anything else) breaks in-place updates for old
 * installs, the operator publishes `<variant>/feed-status.json` next to the
 * update manifest (scripts/publish-feed-status.mjs). Installed apps read it on
 * every update check; when it applies to them they skip electron-updater and
 * send the user to the website instead.
 *
 * Everything here is pure (no electron, no I/O) and never throws: the file is an
 * unsigned channel, so malformed or hostile content must degrade to "no notice",
 * never to a crash or a wrongly-deprecated install.
 */

export const FEED_STATUS_FILENAME = 'feed-status.json';

const UPDATE_HOST = 'https://updates.cyboflow.com';
const MAX_MESSAGE_LENGTH = 600;

/** The website page that serves the current installer for a variant. */
export function defaultDownloadUrl(variant: 'stable' | 'dev'): string {
  return variant === 'dev' ? 'https://cyboflow.com/dev' : 'https://cyboflow.com/download';
}

export function feedStatusUrl(variant: 'stable' | 'dev'): string {
  return `${UPDATE_HOST}/${variant}/${FEED_STATUS_FILENAME}`;
}

/**
 * STRICT semver: MAJOR.MINOR.PATCH with an optional -prerelease and NO +build.
 * `isNewerVersion` falls back to plain inequality on unparseable input, which
 * here would deprecate every install, so anything looser than this is rejected
 * before it ever reaches the comparison.
 */
const STRICT_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function isStrictSemver(value: unknown): value is string {
  return typeof value === 'string' && STRICT_SEMVER.test(value);
}

/**
 * Accept only an https cyboflow.com (or subdomain) URL without credentials, so a
 * tampered feed cannot redirect users to a foreign download.
 */
function safeDownloadUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (host !== 'cyboflow.com' && !host.endsWith('.cyboflow.com')) return null;
  return url.toString();
}

function cleanMessage(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().slice(0, MAX_MESSAGE_LENGTH).trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Resolve the feed-status body against this install. Returns the notice to show
 * (the matching entry with the highest `before`), or null when nothing applies
 * or anything is malformed. `isNewer(a, b)` is true when `a` is strictly newer
 * than `b` — injected so this module stays free of appUpdater imports.
 */
export function resolveFeedDeprecation(
  raw: string,
  ctx: { currentVersion: string; platform: NodeJS.Platform; defaultDownloadUrl: string },
  isNewer: (a: string, b: string) => boolean,
): FeedDeprecationNotice | null {
  try {
    if (!isStrictSemver(ctx.currentVersion)) return null;
    const doc: unknown = JSON.parse(raw);
    if (!isRecord(doc)) return null;
    if (doc.schemaVersion !== undefined && doc.schemaVersion !== 1) return null;
    if (!Array.isArray(doc.deprecations)) return null;

    let best: FeedDeprecationNotice | null = null;
    for (const entry of doc.deprecations as unknown[]) {
      if (!isRecord(entry)) continue;
      if (!isStrictSemver(entry.before)) continue;
      if (entry.platforms !== undefined) {
        if (!Array.isArray(entry.platforms) || entry.platforms.length === 0) continue;
        if (!entry.platforms.includes(ctx.platform)) continue;
      }
      if (!isNewer(entry.before, ctx.currentVersion)) continue;
      if (best && !isNewer(entry.before, best.before)) continue;
      const message = cleanMessage(entry.message);
      best = {
        before: entry.before,
        downloadUrl: safeDownloadUrl(entry.downloadUrl) ?? ctx.defaultDownloadUrl,
        ...(message ? { message } : {}),
      };
    }
    return best;
  } catch {
    return null;
  }
}
