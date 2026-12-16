/**
 * Public-repo hygiene for the Agents & Environments build (persistent agents, cyboflow cloud sign-in,
 * the Bridge connector).
 *
 * This repository is public. The relay and the accounts service are described here only through the
 * vendored wire protocol (shared/types/relayProtocol.ts) and their observable HTTP behaviour, so none of
 * the files this feature added — code, comments, test names or doc sections — may cite the private
 * server repository's paths or name its server-side libraries or storage primitives.
 *
 * Shell equivalent for a quick manual check:
 *   rg -n 'remote:apps/|Better Auth|Durable Object|([A-Z][a-z]+){2,}DO\b' shared/ main/src frontend/src docs/
 */
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const REPO = join(__dirname, '..', '..', '..');

/**
 * Case-sensitive on purpose: the repo's "DO NOT" comment idiom must never trip the standalone-`DO` arm.
 * Built from fragments so this file does not match itself if it is ever scanned.
 */
const FORBIDDEN = new RegExp(
  [
    'remote:apps\\/',
    'remote:packages\\/',
    'apps\\/(?:accounts|bridge-relay)\\/',
    'packages\\/accounts-contract',
    'Better' + ' Auth',
    'Durable' + ' Object',
    // Sentence-initial articles too ("Each DO …"); "DO NOT" never follows one of these words.
    '\\b(?:[Aa]|[Tt]he|[Bb]lank|[Ii]ts|[Ee]ach|per-connection|per-account) DOs?\\b',
    // A pasted server object class name has no article in front of it: two or more camel-cased words ending in the
    // storage-object suffix. "DO NOT", "TODO" and "undo" never fit this shape.
    '\\b(?:[A-Z][a-z]+){2,}' + 'DO\\b',
  ].join('|'),
);

/**
 * Specific server-side identifiers (object classes, secret names, table names), held only as SHA-256 digests so this
 * public file never spells them. Every identifier token of a scanned line is hashed and compared; a match is a leak.
 */
const FORBIDDEN_TOKEN_DIGESTS = new Set<string>([
  'f0cf95f53745b40459b5a8a140125295ceee4ab1b01b68d4acd0ff7394ef0ec0',
  'f5aa01d8cde585420e9397d55199f06349679cb38336b3f60a60d3c2f4bd1280',
  'bf4b1c12023e1b68c6b3390b2626ca68a77c0a124faa3526fcb102b6c1f07220',
  'd5686d1886bbc68901aaf7d80e6aecbfcd8c677f5850f935d6bcabdef7456d37',
  '7405ed75133f57ea55c7c64749d933caf72aa9b720c8ceddab4797e4dd61a74c',
  '0b9446b5402667becdea813cdbc1550b81a1f901ba80579324b70ffa3d00f338',
  'af02487d63015c0c90169321640bd48bb8dca2a22324d3e484153a6d4478bd36',
  '7695959aa9efb989161b3d09ffb31c23bfebdfb66b2086612e4a7b055663829e',
  '378bbcabb33e194a08b0d3779e3d840666d78841a4747ca8a4cbfa67ee87b3ab',
]);

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** Tokens of `text` whose digest is in `digests`, as `label:line: <digest prefix>` (never the token itself). */
function tokenViolations(label: string, text: string, digests: ReadonlySet<string> = FORBIDDEN_TOKEN_DIGESTS): string[] {
  const hits: string[] = [];
  text.split('\n').forEach((line, i) => {
    for (const tok of line.match(/[A-Za-z0-9_]+/g) ?? []) {
      const d = sha256(tok);
      if (digests.has(d)) hits.push(`${label}:${i + 1}: token sha256 ${d.slice(0, 12)}`);
    }
  });
  return hits;
}

/** Joins adjacent string fragments (`'ab' + 'cd'` → `'abcd'`) so a name split to dodge the scan is still seen. */
const joinFragments = (text: string): string => text.replace(/'\s*\+\s*'/g, '');

/** Single files added by this build (repo-relative). */
const FILES = [
  'shared/types/persistentAgents.ts',
  'shared/types/hosts.ts',
  'shared/types/cloudAccountWire.ts',
  'shared/types/cloudOrigins.ts',
  'shared/types/relayProtocol.ts',
  'main/src/cloudAccountComposition.ts',
  'main/src/persistentAgentsComposition.ts',
  'main/src/orchestrator/cloudAccountBridge.ts',
  'main/src/orchestrator/persistentAgentsBridge.ts',
  'main/src/orchestrator/hostsBridge.ts',
  'main/src/orchestrator/trpc/routers/cloud.ts',
  'main/src/orchestrator/trpc/routers/persistentAgents.ts',
  'main/src/orchestrator/trpc/routers/__tests__/persistentAgents.noSecrets.test.ts',
  'main/src/services/secrets/safeStorageSecret.ts',
  'main/src/database/migrations/150_cloud_account.sql',
  'main/src/database/migrations/151_persistent_agents.sql',
  'main/src/database/migrations/152_hosts.sql',
  'main/src/database/migrations/154_persistent_agent_threads.sql',
  'main/src/database/__tests__/migration154.test.ts',
  'main/src/database/migrations/155_persistent_agent_frozen_posts.sql',
  'main/src/database/__tests__/migration155.test.ts',
  'main/src/database/migrations/156_persistent_agent_relay_handle.sql',
  'main/src/database/__tests__/migration156.test.ts',
  'main/src/database/migrations/157_persistent_agent_threads_cutover.sql',
  'main/src/database/__tests__/migration157.test.ts',
  'main/src/database/migrations/158_persistent_agent_delete_replay.sql',
  'main/src/database/__tests__/migration158.test.ts',
  'main/src/database/migrations/159_persistent_agent_home_threads_opened.sql',
  'main/src/database/__tests__/migration159.test.ts',
  'main/src/database/migrations/160_persistent_agent_directory_name_owed.sql',
  'main/src/database/__tests__/migration160.test.ts',
  'main/src/database/migrations/161_persistent_agent_feed_resnapshot.sql',
  'main/src/database/__tests__/migration161.test.ts',
  'main/src/__tests__/agentsWiring.test.ts',
  'main/src/__tests__/bridgeConnector.store.test.ts',
  'main/src/__tests__/cloudAccountComposition.test.ts',
  'main/src/__tests__/persistentAgentsComposition.test.ts',
  'main/src/__tests__/persistentAgentsSoleWriter.test.ts',
  'main/src/__tests__/hostsSoleWriter.test.ts',
  'main/src/__tests__/hostsSharedTypes.test.ts',
  'main/src/__tests__/hostsBridge.test.ts',
  'frontend/src/stores/cloudAccountStore.ts',
  'frontend/src/stores/persistentAgentsStore.ts',
  'frontend/src/stores/threadHistoryStore.ts',
  'frontend/src/stores/__tests__/threadHistoryStore.test.ts',
  'frontend/src/stores/__tests__/persistentAgentsStore.test.ts',
  'frontend/src/stores/__tests__/navigationStore.agentsEnv.test.ts',
  'tests/agents-environments.spec.ts',
];

/** Directories added by this build: every .ts / .tsx file under them, recursively (tests included). */
const DIRS = [
  'main/src/services/cloud',
  'main/src/services/persistentAgents',
  'main/src/orchestrator/persistentAgents',
  'main/src/orchestrator/hosts',
  'frontend/src/components/agentsEnv',
  'frontend/src/components/settings/agents',
  'frontend/src/components/settings/cloud',
];

/** Doc sections added by this build: [file, start marker (line prefix), end rule]. */
type SectionEnd = 'next-h3-or-h2' | 'next-h2' | 'bullet' | 'file';
const DOC_SECTIONS: Array<{ file: string; start: string; end: SectionEnd }> = [
  { file: 'docs/ARCHITECTURE.md', start: '### Agents & Environments', end: 'next-h3-or-h2' },
  { file: 'docs/BACKUP-RESTORE.md', start: '## Secrets do not restore across machines', end: 'next-h2' },
  { file: 'docs/BACKUP-RESTORE.md', start: '## Agent threads and cyboflow cloud', end: 'next-h2' },
  { file: 'docs/CODE-PATTERNS.md', start: '### `persistent_agent*` + `vendor_credentials` write chokepoint', end: 'next-h2' },
  { file: 'docs/SHELL-LAYOUT.md', start: '- **Agents & Environments**', end: 'bullet' },
  // A whole new file: the live smoke matrix names the service only by what it does, never by its internals.
  { file: 'docs/smoke/agent-threads-live-smoke.md', start: '# Agent threads', end: 'file' },
];

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

/**
 * The section starting at the first line that begins with `start`, up to (not including) its end. `file` runs to
 * the end of the file, for a doc this build added whole.
 */
function sliceSection(text: string, start: string, end: SectionEnd): string | null {
  const lines = text.split('\n');
  const from = lines.findIndex((l) => l.startsWith(start));
  if (from < 0) return null;
  let to = lines.length;
  for (let i = from + 1; i < lines.length; i += 1) {
    const l = lines[i];
    const isH2 = l.startsWith('## ');
    const isH3 = l.startsWith('### ');
    if (end === 'next-h2' && isH2) { to = i; break; }
    if (end === 'next-h3-or-h2' && (isH2 || isH3)) { to = i; break; }
    if (end === 'bullet' && (l.startsWith('- ') || l.startsWith('#') || l.trim() === '')) { to = i; break; }
  }
  return lines.slice(from, to).join('\n');
}

function violations(label: string, text: string): string[] {
  const hits: string[] = [];
  text.split('\n').forEach((line, i) => {
    const m = FORBIDDEN.exec(line);
    if (m) hits.push(`${label}:${i + 1}: "${m[0]}"`);
  });
  return hits;
}

describe('public-repo hygiene (Agents & Environments)', () => {
  it('the forbidden pattern matches what it must and spares the "DO NOT" idiom', () => {
    expect(FORBIDDEN.test('see remote:apps/x')).toBe(true);
    expect(FORBIDDEN.test('apps/bridge-relay/src/protocol.ts')).toBe(true);
    expect(FORBIDDEN.test('packages/accounts-contract')).toBe(true);
    expect(FORBIDDEN.test('a blank DO is re-initialized')).toBe(true);
    expect(FORBIDDEN.test('each DOs state')).toBe(true);
    expect(FORBIDDEN.test('Each DO keeps its own cursor')).toBe(true);
    expect(FORBIDDEN.test('Durable' + ' Object')).toBe(true);
    // Any pasted server object class name, by its shape: two or more camel-cased words ending in the suffix.
    expect(FORBIDDEN.test('export class ' + 'Some' + 'OtherStore' + 'DO {')).toBe(true);
    // Desktop column names that merely start with relay_ stay allowed.
    expect(FORBIDDEN.test('relay_generation, relay_epoch, relay_seq')).toBe(false);
    expect(FORBIDDEN.test('// TODO: undo this')).toBe(false);
    expect(FORBIDDEN.test('DO NOT edit this file')).toBe(false);
    expect(FORBIDDEN.test('do not do this')).toBe(false);
  });

  it('every listed file and directory exists (the scan cannot silently shrink)', () => {
    const missing = [...FILES, ...DIRS].filter((p) => !existsSync(join(REPO, p)));
    expect(missing).toEqual([]);
  });

  it('no new code, comment or test file cites private server paths or internals', () => {
    const files = new Set<string>(FILES.map((f) => join(REPO, f)));
    for (const d of DIRS) for (const f of walk(join(REPO, d))) files.add(f);
    expect(files.size).toBeGreaterThan(FILES.length);
    const hits: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, 'utf-8');
      hits.push(...tokenViolations(relative(REPO, f), joinFragments(text)));
      if (f === __filename) continue;
      hits.push(...violations(relative(REPO, f), text));
    }
    expect(hits).toEqual([]);
  });

  it('the digest scan finds a listed token, also when split into fragments, and nothing else', () => {
    // A synthetic token stands in for the real names, which this file never spells.
    const probe = new Set([sha256('cyboflowSynthetic' + 'ProbeToken')]);
    expect(tokenViolations('x', 'const a = cyboflowSyntheticProbeToken;', probe)).toHaveLength(1);
    expect(tokenViolations('x', joinFragments("'cyboflowSynthetic' + 'ProbeToken'"), probe)).toHaveLength(1);
    expect(tokenViolations('x', 'cyboflowSyntheticProbeTokens relay_generation', probe)).toEqual([]);
    expect(tokenViolations('x', 'relay_generation, relay_epoch, relay_seq')).toEqual([]);
  });

  it('the new doc sections describe the desktop side only', () => {
    const hits: string[] = [];
    const missing: string[] = [];
    for (const s of DOC_SECTIONS) {
      const section = sliceSection(readFileSync(join(REPO, s.file), 'utf-8'), s.start, s.end);
      if (section === null) {
        missing.push(`${s.file} → ${s.start}`);
        continue;
      }
      expect(section.length, s.file).toBeGreaterThan(s.start.length);
      hits.push(...violations(`${s.file} (${s.start})`, section));
      hits.push(...tokenViolations(`${s.file} (${s.start})`, section));
    }
    expect(missing).toEqual([]);
    expect(hits).toEqual([]);
  });

  it('section slicing stops at the right boundary', () => {
    const md = ['## A', 'x', '### Agents & Environments (y)', 'body', '#### sub', 'more', '### Next', 'other', '## B'].join('\n');
    expect(sliceSection(md, '### Agents & Environments', 'next-h3-or-h2')).toBe('### Agents & Environments (y)\nbody\n#### sub\nmore');
    expect(sliceSection(md, '### Agents & Environments', 'next-h2')).toContain('### Next');
    const list = ['- **Other**', '- **Agents & Environments** (`agentsEnvOpen`): a', '  continued line', '- **Next**'].join('\n');
    expect(sliceSection(list, '- **Agents & Environments**', 'bullet')).toBe('- **Agents & Environments** (`agentsEnvOpen`): a\n  continued line');
    const whole = ['# Agent threads: x', 'a', '## B', 'b', '### C', 'c'].join('\n');
    expect(sliceSection(whole, '# Agent threads', 'file')).toBe(whole);
  });
});
