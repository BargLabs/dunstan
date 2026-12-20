// docs/hosted.md, "Session logs (DRAFT 0.2.0, spec D.17)", held to DRAFT D.17.9 (#214): a sentence
// there that says the verdict is the same with or without the logs limits it to a pull request with
// a block, because with no block the verdict comes from the logs (hosted/test/parity.test.ts, "hosted
// parity with dunstan check --session-log"). It reads that one section, sentence by sentence.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROOT } from './support.js';

const HOSTED = readFileSync(join(ROOT, 'docs/hosted.md'), 'utf8');
const HEADING = '#### Session logs (DRAFT 0.2.0, spec D.17)';

function sessionLogSection(): string {
  const start = HOSTED.indexOf(HEADING);
  if (start < 0) throw new Error(`docs/hosted.md has no heading ${HEADING}`);
  const rest = HOSTED.slice(start + HEADING.length);
  const next = rest.search(/^#{1,4} /m);
  return next < 0 ? rest : rest.slice(0, next);
}

// The section's prose as sentences: each paragraph and list item apart, its whitespace folded, split
// after a full stop and before a capital, so a `digests.claims` or a test file's name stays inside
// its sentence.
function sentences(text: string): string[] {
  return text
    .replace(/```[\s\S]*?```/g, '\n\n')
    .split(/\n\s*\n|\n- /)
    .flatMap((block) =>
      block
        .replace(/\s+/g, ' ')
        .trim()
        .split(/(?<=\.)\s+(?=[A-Z`])/),
    );
}

describe('docs/hosted.md, session logs and the verdict (DRAFT D.17.9)', () => {
  it('says the verdict is the same with or without the logs only for a pull request with a block', () => {
    const same = sentences(sessionLogSection()).filter(
      (s) => /with or without (the )?(session )?logs/i.test(s) && /\bverdict\b/.test(s),
    );
    expect(same.length).toBeGreaterThan(0);
    for (const s of same) expect(s).toMatch(/\bwith a (handback )?block\b/i);
  });

  it('says that with no block the verdict comes from the logs', () => {
    const noBlock = sentences(sessionLogSection()).filter(
      (s) => /\bno block\b/i.test(s) && /\bverdict\b/.test(s),
    );
    expect(noBlock.some((s) => /verdict comes from the logs/.test(s))).toBe(true);
  });
});
