#!/usr/bin/env node

/**
 * publish-feed-status.mjs — maintain `<variant>/feed-status.json` in the R2 update bucket.
 *
 * What it is: an emergency lever. If a signing change (or anything else) breaks in-place
 * updates for old installs, publish "versions below X cannot auto-update" here. Installed
 * apps that ship feed-status support read the file on every update check (boot + daily);
 * when it applies to them they skip electron-updater and send the user to the website
 * download page instead. Only app versions that already contain the reader will see it.
 * Reader + validation rules: main/src/services/feedStatus.ts. Overview: docs/UPDATES.md.
 *
 * File shape (one entry per platform; the app also accepts platform-less entries):
 *   { "schemaVersion": 1,
 *     "deprecations": [{ "before": "0.5.5", "platforms": ["darwin"],
 *                        "message": "optional plain text", "downloadUrl": "https://cyboflow.com/download" }] }
 *
 * Usage (--variant is REQUIRED; exactly one of --before / --clear / --show):
 *   node scripts/publish-feed-status.mjs --variant stable --before 0.5.5 \
 *        [--platform darwin,win32] [--message "text"] [--url https://cyboflow.com/download]
 *   node scripts/publish-feed-status.mjs --variant stable --clear [--platform darwin]
 *   node scripts/publish-feed-status.mjs --variant stable --show
 *   (or `pnpm feed:status <args>` — no `--` separator: pnpm forwards it literally
 *   and the strict arg parser then rejects everything after it)
 *
 * Env (same as publish-update.mjs): R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY;
 * optional R2_BUCKET (default cyboflow-updates), R2_ENDPOINT, UPDATE_DRY_RUN=true
 * (prints what would be written/deleted, touches nothing; works without credentials).
 */

import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';

const PLATFORMS = ['darwin', 'win32'];
const MAX_MESSAGE_LENGTH = 600;
// Strict semver, no +build — identical to the app's reader (an unparseable `before`
// would make the app's comparison fall back to inequality and deprecate everyone).
const STRICT_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export const USAGE = `Usage:
  publish-feed-status.mjs --variant stable|dev --before <semver> [--platform darwin,win32] [--message "text"] [--url <https cyboflow.com url>]
  publish-feed-status.mjs --variant stable|dev --clear [--platform darwin,win32]
  publish-feed-status.mjs --variant stable|dev --show
Exactly one of --before / --clear / --show is required. --platform defaults to both.`;

export function isStrictSemver(v) {
  return typeof v === 'string' && STRICT_SEMVER.test(v);
}

/** Same rule as the app: https, cyboflow.com or a subdomain, no credentials. */
export function isAllowedDownloadUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return host === 'cyboflow.com' || host.endsWith('.cyboflow.com');
}

/** Validate CLI args into a plan, or throw an Error with a user-facing message. */
export function parsePlan(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      variant: { type: 'string' },
      before: { type: 'string' },
      platform: { type: 'string', multiple: true },
      message: { type: 'string' },
      url: { type: 'string' },
      clear: { type: 'boolean', default: false },
      show: { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (values.variant !== 'stable' && values.variant !== 'dev') {
    throw new Error('--variant is required and must be "stable" or "dev"');
  }
  const modes = [values.before !== undefined, values.clear, values.show].filter(Boolean).length;
  if (modes !== 1) throw new Error('exactly one of --before / --clear / --show is required');

  const platforms = values.platform
    ? [...new Set(values.platform.flatMap((p) => p.split(',')).map((p) => p.trim()).filter(Boolean))]
    : [...PLATFORMS];
  for (const p of platforms) {
    if (!PLATFORMS.includes(p)) throw new Error(`--platform must be one of ${PLATFORMS.join(', ')} (got "${p}")`);
  }
  if (platforms.length === 0) throw new Error('--platform given but empty');

  if (values.before !== undefined) {
    if (!isStrictSemver(values.before)) {
      throw new Error(`--before must be strict semver MAJOR.MINOR.PATCH[-prerelease] with no +build (got "${values.before}")`);
    }
    const message = values.message?.trim();
    if (message && message.length > MAX_MESSAGE_LENGTH) {
      throw new Error(`--message must be at most ${MAX_MESSAGE_LENGTH} characters (got ${message.length})`);
    }
    if (values.url !== undefined && !isAllowedDownloadUrl(values.url)) {
      throw new Error('--url must be an https URL on cyboflow.com (or a subdomain) without credentials');
    }
    return {
      variant: values.variant,
      mode: 'set',
      before: values.before,
      platforms,
      ...(message ? { message } : {}),
      ...(values.url ? { url: values.url } : {}),
    };
  }
  if ((values.message !== undefined || values.url !== undefined) && !values.before) {
    throw new Error('--message / --url only apply together with --before');
  }
  return { variant: values.variant, mode: values.clear ? 'clear' : 'show', platforms };
}

/**
 * Normalise a published file to ONE entry per platform, expanding platform-less
 * entries to both. Invalid entries are dropped. Returns entries sorted by platform.
 */
export function normalise(doc) {
  const out = new Map();
  const list = doc && typeof doc === 'object' && Array.isArray(doc.deprecations) ? doc.deprecations : [];
  for (const e of list) {
    if (!e || typeof e !== 'object' || !isStrictSemver(e.before)) continue;
    const platforms = e.platforms === undefined ? PLATFORMS : Array.isArray(e.platforms) ? e.platforms : [];
    for (const p of platforms) {
      if (!PLATFORMS.includes(p)) continue;
      const entry = { before: e.before, platforms: [p] };
      if (typeof e.message === 'string' && e.message.trim()) entry.message = e.message.trim();
      if (typeof e.downloadUrl === 'string' && isAllowedDownloadUrl(e.downloadUrl)) entry.downloadUrl = e.downloadUrl;
      out.set(p, entry);
    }
  }
  return [...out.values()].sort((a, b) => a.platforms[0].localeCompare(b.platforms[0]));
}

/** Apply a validated set/clear plan to the current file content; returns the new document. */
export function applyPlan(current, plan) {
  const byPlatform = new Map(normalise(current).map((e) => [e.platforms[0], e]));
  for (const p of plan.platforms) {
    if (plan.mode === 'clear') {
      byPlatform.delete(p);
    } else {
      byPlatform.set(p, {
        before: plan.before,
        platforms: [p],
        ...(plan.message ? { message: plan.message } : {}),
        ...(plan.url ? { downloadUrl: plan.url } : {}),
      });
    }
  }
  const deprecations = [...byPlatform.values()].sort((a, b) => a.platforms[0].localeCompare(b.platforms[0]));
  return { schemaVersion: 1, deprecations };
}

function fail(message) {
  console.error(`\n✗ ${message}\n`);
  process.exit(1);
}

async function readCurrent(client, bucket, key) {
  try {
    const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return JSON.parse(await res.Body.transformToString());
  } catch (error) {
    if (error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404) return null;
    throw error;
  }
}

async function main() {
  let plan;
  try {
    plan = parsePlan(process.argv.slice(2));
  } catch (error) {
    console.error(`\n✗ ${error.message}\n\n${USAGE}\n`);
    process.exit(1);
  }

  const accountId = process.env.R2_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  const bucket = process.env.R2_BUCKET || 'cyboflow-updates';
  const dryRun = process.env.UPDATE_DRY_RUN === 'true';
  const endpoint = process.env.R2_ENDPOINT || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : undefined);
  const key = `${plan.variant}/feed-status.json`;
  const publicUrl = `https://updates.cyboflow.com/${key}`;

  const haveCreds = Boolean(endpoint && accessKeyId && secretAccessKey);
  if (!haveCreds && !dryRun) {
    fail('R2_ACCOUNT_ID (or R2_ENDPOINT), R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY must be set. See docs/UPDATES.md.');
  }
  const client = haveCreds
    ? new S3Client({ region: 'auto', endpoint, credentials: { accessKeyId, secretAccessKey } })
    : null;

  let current = null;
  if (client) {
    try {
      current = await readCurrent(client, bucket, key);
    } catch (error) {
      fail(`could not read r2://${bucket}/${key}: ${error.message}`);
    }
  } else {
    console.log('(dry run with no credentials — treating the current published file as empty)');
  }

  if (plan.mode === 'show') {
    console.log(current ? JSON.stringify(current, null, 2) : '(nothing published)');
    console.log(`\n${publicUrl}`);
    return;
  }

  const next = applyPlan(current, plan);
  const remove = next.deprecations.length === 0;
  const body = `${JSON.stringify(next, null, 2)}\n`;

  if (dryRun) {
    console.log(remove ? `Would DELETE r2://${bucket}/${key}` : `Would write r2://${bucket}/${key}:\n${body}`);
    console.log(`(dry run — nothing changed)\n${publicUrl}`);
    return;
  }
  try {
    if (remove) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      console.log(`Deleted r2://${bucket}/${key} (no deprecations remain).`);
    } else {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: 'application/json; charset=utf-8',
          CacheControl: 'no-cache, no-store, must-revalidate',
        }),
      );
      console.log(`Wrote r2://${bucket}/${key}:\n${body}`);
    }
  } catch (error) {
    fail(`R2 write failed: ${error.message}`);
  }
  console.log(publicUrl);
  console.log('Note: only app versions that ship feed-status support will see this; installed apps pick it up on their next check (boot + daily).');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main();
}
