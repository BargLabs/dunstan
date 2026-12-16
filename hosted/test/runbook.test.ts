// The operator's runbook (docs/runbooks/hosted-provisioning.md) and the health endpoint as
// docs/hosted.md states it, held to the code: the spec version health reports is SPEC_VERSION, not a
// number written into the docs; step 7 captures the key issue-key.ts prints with a pattern that
// matches every key it can make and not its label line; and every command block pastes whole into
// zsh, which takes `#` at an interactive prompt as an argument, not a comment.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SPEC_VERSION } from '../../src/spec/constants.js';
import { newApiKey } from '../scripts/issue-key.js';
import { ROOT } from './support.js';

const RUNBOOK = readFileSync(join(ROOT, 'docs/runbooks/hosted-provisioning.md'), 'utf8');
const HOSTED = readFileSync(join(ROOT, 'docs/hosted.md'), 'utf8');

function shellBlocks(markdown: string): string[] {
  return [...markdown.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1] ?? '');
}

describe('the hosted runbook and docs/hosted.md', () => {
  it('name no spec version for health other than SPEC_VERSION', () => {
    for (const doc of [RUNBOOK, HOSTED]) {
      for (const m of doc.matchAll(/"spec":\s*"([^"]*)"/g)) expect(m[1]).toBe(SPEC_VERSION);
    }
    expect(HOSTED).toContain('`SPEC_VERSION` in `src/spec/constants.ts`');
    expect(RUNBOOK).toContain(`grep -o "SPEC_VERSION = '[^']*'" src/spec/constants.ts`);
  });

  it('capture the API key by command, with a pattern that fits every key and not the label', () => {
    const m = RUNBOOK.match(/issue-key\.ts --installation <id> \| grep -xE '([^']+)'/);
    expect(m).not.toBeNull();
    const pattern = new RegExp(`^(?:${m?.[1]})$`);
    for (let i = 0; i < 200; i += 1) {
      const { key } = newApiKey();
      expect(key).toHaveLength(51);
      expect(pattern.test(key)).toBe(true);
    }
    expect(pattern.test(newApiKey(new Uint8Array(32).fill(0xff)).key)).toBe(true);
    expect(
      pattern.test('API key for installation 1 (shown once; Dunstan keeps only its SHA-256):'),
    ).toBe(false);
    expect(RUNBOOK).toContain('The second line must print `51`.');
    for (const block of shellBlocks(RUNBOOK)) expect(block).not.toMatch(/\bread -s\b/);
  });

  it('carry no comment in any command block', () => {
    const blocks = shellBlocks(RUNBOOK);
    expect(blocks.length).toBeGreaterThan(10);
    for (const block of blocks) {
      for (const line of block.split('\n')) expect(line.replaceAll('${#', '${')).not.toMatch(/#/);
    }
  });
});
