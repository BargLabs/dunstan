// docs/hosted.md, review blocks (DRAFT 0.2.0, spec D.18): every factual statement about the three
// review-block GitHub routes, Contents: read disclosure, how POST /v0.1/check reads dunstan-review
// blocks, what a stored record keeps, and the cited test titles is pinned here.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROOT } from './support.js';

const HOSTED = readFileSync(join(ROOT, 'docs/hosted.md'), 'utf8');
const SPEC = readFileSync(join(ROOT, 'spec/claim-format.md'), 'utf8');
const PARITY = readFileSync(join(ROOT, 'hosted/test/parity.test.ts'), 'utf8');
const PRIVACY = readFileSync(join(ROOT, 'hosted/test/privacy.test.ts'), 'utf8');
const WORKER = readFileSync(join(ROOT, 'hosted/test/worker.test.ts'), 'utf8');
const HEADING = '#### Review blocks (DRAFT 0.2.0, spec D.18)';

function reviewBlockSection(): string {
  const start = HOSTED.indexOf(HEADING);
  if (start < 0) throw new Error(`docs/hosted.md has no heading ${HEADING}`);
  const rest = HOSTED.slice(start + HEADING.length);
  const next = rest.search(/^#{1,4} /m);
  return next < 0 ? rest : rest.slice(0, next);
}

describe('docs/hosted.md, review blocks (DRAFT D.18)', () => {
  it('lists all three review-block GitHub routes in What is read and discloses REST commits in Contents: read', () => {
    const start = HOSTED.indexOf('## What is read');
    const end = HOSTED.indexOf('### Artifact size');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const table = HOSTED.slice(start, end);
    expect(table).toContain('GET /repos/{o}/{r}/commits/{sha}?per_page=100&page={n}');
    expect(table).toContain('GET /repos/{o}/{r}/compare/{a}...{b}?per_page=100&page={n}');
    expect(table).toContain('GET /repos/{o}/{r}/compare/{base}...{head}?per_page=1&page=1');

    const contentsStart = HOSTED.indexOf('### Contents: read');
    const keptStart = HOSTED.indexOf('## What is kept, and for how long');
    const contents = HOSTED.slice(contentsStart, keptStart);
    expect(contents).toContain('commits/{sha}?per_page=100&page={n}');
    expect(contents).toContain('dunstan-review');
  });

  it('documents review blocks under POST /v0.1/check, links an existing D.18 heading, and cites real tests', () => {
    const section = reviewBlockSection();
    expect(section).toContain('dunstan-review');
    expect(section).toContain(
      'spec/claim-format.md#d18-review-blocks-commits-declared-after-the-handbacks-head',
    );
    expect(SPEC).toContain("### D.18 Review blocks: commits declared after the handback's head");
    expect(section).toContain('sent as `block`');
    expect(section).toContain('reviewChain');
    expect(section).toContain('reviewCommits');
    expect(section).toContain('pullRequestCommits');
    expect(section).toContain('agentFiles');
    expect(section).toMatch(/No\s+author or committer names/i);
    // Every cited test title exists verbatim in the test file named beside it.
    expect(PARITY).toContain('hosted parity with dunstan check on review blocks (DRAFT D.18)');
    expect(PARITY).toContain('never reads review blocks when the request sends block as an object');
    expect(PRIVACY).toContain('what the hosted tier keeps of review-block reads');
    expect(WORKER).toContain(
      'validates and checks dunstan-review blocks on the Workers runtime without runtime compilation',
    );
  });
});
