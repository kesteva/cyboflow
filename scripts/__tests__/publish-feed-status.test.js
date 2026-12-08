#!/usr/bin/env node
/**
 * Tests for scripts/publish-feed-status.mjs — the emergency lever that tells
 * old installs "the update feed can no longer update you" (docs/UPDATES.md →
 * "Deprecating the feed").
 *
 * Plain Node built-in test runner, matching release-scripts.test.js. Runs in
 * the `test:unit` chain. Nothing here reaches R2: the pure plan/merge functions
 * are imported directly and the CLI is only exercised under UPDATE_DRY_RUN
 * with the R2 credentials stripped.
 *
 * Why it matters: a `before` the app cannot parse is ignored by every install
 * (the notice silently does nothing), and a merge bug would drop the OTHER
 * platform's notice while editing one. Both would surface only mid-incident.
 *
 * Run: node scripts/__tests__/publish-feed-status.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const SCRIPT = path.resolve(__dirname, '../publish-feed-status.mjs');
const load = () => import(pathToFileURL(SCRIPT).href);

function runCli(args) {
  const env = { ...process.env, UPDATE_DRY_RUN: 'true' };
  for (const key of ['R2_ACCOUNT_ID', 'R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']) {
    delete env[key];
  }
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf-8', env });
}

test('parsePlan: a set plan defaults to both platforms', async () => {
  const { parsePlan } = await load();
  assert.deepEqual(parsePlan(['--variant', 'stable', '--before', '0.5.5']), {
    variant: 'stable',
    mode: 'set',
    before: '0.5.5',
    platforms: ['darwin', 'win32'],
  });
});

test('parsePlan: rejects what the app would ignore or refuse', async () => {
  const { parsePlan } = await load();
  const bad = [
    ['--before', '0.5.5'], // no variant
    ['--variant', 'beta', '--before', '0.5.5'],
    ['--variant', 'stable'], // no mode
    ['--variant', 'stable', '--before', '0.5.5', '--clear'], // two modes
    ['--variant', 'stable', '--before', '1.2'],
    ['--variant', 'stable', '--before', 'latest'],
    ['--variant', 'stable', '--before', '1.2.3+build'],
    ['--variant', 'stable', '--before', '0.5.5', '--platform', 'linux'],
    ['--variant', 'stable', '--before', '0.5.5', '--url', 'http://cyboflow.com/download'],
    ['--variant', 'stable', '--before', '0.5.5', '--url', 'https://cyboflow.com.evil.io/x'],
    ['--variant', 'stable', '--before', '0.5.5', '--message', 'x'.repeat(601)],
    ['--variant', 'stable', '--clear', '--message', 'only valid with --before'],
  ];
  for (const argv of bad) {
    assert.throws(() => parsePlan(argv), Error, argv.join(' '));
  }
});

test('applyPlan: setting one platform keeps the other', async () => {
  const { applyPlan, parsePlan } = await load();
  // A platform-less entry is how a hand-written file covers both platforms.
  const current = { schemaVersion: 1, deprecations: [{ before: '0.5.0', message: 'old' }] };
  const next = applyPlan(
    current,
    parsePlan(['--variant', 'stable', '--before', '0.5.5', '--platform', 'darwin']),
  );
  assert.deepEqual(next, {
    schemaVersion: 1,
    deprecations: [
      { before: '0.5.5', platforms: ['darwin'] },
      { before: '0.5.0', platforms: ['win32'], message: 'old' },
    ],
  });
});

test('applyPlan: clearing the last entry leaves nothing to publish', async () => {
  const { applyPlan, parsePlan } = await load();
  const current = { schemaVersion: 1, deprecations: [{ before: '0.5.5', platforms: ['darwin'] }] };
  const cleared = applyPlan(current, parsePlan(['--variant', 'stable', '--clear']));
  assert.deepEqual(cleared.deprecations, []);
});

test('cli: a dry run prints the file and writes nothing', () => {
  const res = runCli(['--variant', 'dev', '--before', '0.5.5-dev.61', '--platform', 'win32']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Would write r2:\/\/cyboflow-updates\/dev\/feed-status\.json/);
  assert.match(res.stdout, /"before": "0\.5\.5-dev\.61"/);
  assert.match(res.stdout, /https:\/\/updates\.cyboflow\.com\/dev\/feed-status\.json/);
});

test('cli: bad arguments exit non-zero with usage', () => {
  const res = runCli(['--variant', 'stable', '--before', 'latest']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /strict semver/);
  assert.match(res.stderr, /Usage:/);
});
