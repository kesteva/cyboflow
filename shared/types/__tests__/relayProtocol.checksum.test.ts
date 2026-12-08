import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Same value the relay pins for its copy. Change both copies in lockstep, then re-pin both tests. */
const PINNED_SHA256 = 'b0237113eeb93eece5f093fbbf4f9c542eb80ea7f4c27e8b6158b3c6c9f1e176';
const SOURCE = join(__dirname, '..', 'relayProtocol.ts');

describe('vendored relay protocol', () => {
  it('relayProtocol.ts matches the pinned sha256', () => {
    const actual = createHash('sha256').update(readFileSync(SOURCE)).digest('hex');
    expect(
      actual,
      'shared/types/relayProtocol.ts changed. It must stay byte-identical to the relay copy: apply the SAME ' +
        'change to the relay copy, then update PINNED_SHA256 in both tests.',
    ).toBe(PINNED_SHA256);
  });

  it('relayProtocol.ts has no imports', () => {
    const source = readFileSync(SOURCE, 'utf-8');
    // `[^;\n]` (not `[^;]`): a multi-line `[^;]*` runs from `export const RELAY_TOOLS … = [` into
    // the word " from " inside a tool description and false-positives on the pinned file.
    expect(source).not.toMatch(/^\s*import\s|^\s*export\s[^;\n]*\sfrom\s|require\(/m);
  });
});
