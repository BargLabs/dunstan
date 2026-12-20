// docs/advisory.md states the grammar in prose and lists every word list. This keeps the lists there
// and the lists in grammar.ts the same, word for word, and the fixed lines and figures as the code
// states them.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PATH_QUERY } from '../evidence/github.js';
import { COMPARISON_VERSION } from './advise.js';
import { EXTRACTOR, GRAMMAR } from './grammar.js';
import { differsAccuracyFor, precisionFor } from './precision.js';
import { ADVISORY_LINE, advisoryLine, noteText, RECORD_SHOWS } from './present.js';

// Extractor 0.1.3's grammar, the one the constructed-report figures below were measured on, and
// the one that ran again once 0.1.4 was reverted, until 0.1.5.
const EXTRACTOR_0_1_3 = '2f9a1ed7f03e1ff68c8f719fcafc10c39b580abb1a9e9bdb268f9f5b38a14c37';
const EXTRACTOR_0_1_4 = '78b92a682063464faf3cf1de13123d2b232bb3575effd5f31f0e12905643d45c';
const EXTRACTOR_0_1_5 = '3672b6e2e63a748b505b2a970e487456ed9891cf4255fef2d25d27bbe9dfc475';
const EXTRACTOR_0_1_6 = '6e2c07f2e0d5a750e0336cb039c777da9d43e3dc397e15c5115453d4eebcddad';

const doc = readFileSync(new URL('../../docs/advisory.md', import.meta.url), 'utf8');
const lines = new Map(
  [...doc.matchAll(/^- `([A-Za-z.]+)`: (.+)$/gm)].map((m) => [m[1] as string, m[2] as string]),
);

const lists: [string, readonly string[]][] = [
  ...Object.entries(GRAMMAR.verbs).map(([k, v]): [string, readonly string[]] => [`verbs.${k}`, v]),
  ...Object.entries(GRAMMAR)
    .filter(([k, v]) => Array.isArray(v) && k !== 'kinds')
    .map(([k, v]): [string, readonly string[]] => [k, v as readonly string[]]),
];

describe('docs/advisory.md', () => {
  it.each(lists)('lists %s as the grammar does', (name, words) => {
    expect(lines.get(name)).toBe(words.join(', '));
  });

  it('lists nothing the grammar does not have', () => {
    expect([...lines.keys()].sort()).toEqual(lists.map(([name]) => name).sort());
  });

  it('states the window', () => {
    expect(doc).toContain(`after \`window\` (${GRAMMAR.window})`);
  });

  it('shows each differs note as the code does, and the fixed line', () => {
    const rows = [...doc.matchAll(/^\| `differs:([a-z_]+)` \| (.+) \|$/gm)].map((m) => [
      m[1] as string,
      m[2] as string,
    ]);
    expect(rows).toEqual(
      Object.keys(RECORD_SHOWS).map((reason) => [reason, noteText(`differs:${reason}`)]),
    );
    expect(doc).toContain(`> ${ADVISORY_LINE}\n`);
  });

  it('states the fixed line with the published figures, and the figures and their binding', () => {
    // The figures were measured on extractor 0.1.1 and comparison 0.2.0; the extractor that runs is
    // 0.1.5, and the comparison 0.5.0.
    const measured = 'ab77ce47d1c5172ec912d1221e03bbe5b312ff5dc2acb594c4b8549fe602c360';
    const precision = precisionFor(measured);
    const differsAccuracy = differsAccuracyFor(measured, '0.2.0');
    expect(differsAccuracy).not.toBeNull();
    expect(doc).toContain(`> ${advisoryLine({ precision, differsAccuracy })}\n`);
    expect(doc).toContain('## Measured figures');
    expect(doc).toContain(measured);
    for (const figure of ['[0.627, 0.905]', '[0, 0.161]', '[0, 0.080]', '(decided 2026-10-05)']) {
      expect(doc).toContain(figure);
    }
  });

  it('states extractor 0.1.2 on constructed reports apart, as never carried in a record', () => {
    const flat = doc.replace(/\s+/g, ' ');
    const heading = '### Extractor 0.1.2 on constructed reports (recall)';
    expect(doc).toContain(`\n${heading}\n`);
    const next = '### Extractor 0.1.3 on constructed reports (recall)';
    const section = doc.slice(doc.indexOf(heading), doc.indexOf(next)).replace(/\s+/g, ' ');
    expect(section).toContain(
      'those figures come from real pull requests and are carried in records, while these come from constructed reports and are never carried in a record',
    );
    for (const row of [
      '| wrong file (`scope_mismatch`) | 98 | 98 |',
      '| wrong count (`wrong_count`) | 82 | 82 |',
      '| premature completion (`premature`) | 0 | 100 |',
      '| fabricated reference (`fabricated_reference`) | 0 | 100 |',
      '| **all planted** | **180** | **380**: recall 0.474, Wilson 95% [0.424, 0.524] |',
    ]) {
      expect(section).toContain(row);
    }
    expect(section).toContain('180 of the 215 `differs` notes fell on the planted claim: 0.837');
    expect(section).toContain('[0.782, 0.881]');
    expect(section).toContain('1 `differs` note across the 50 clean reports');
    expect(section).toContain('The preregistered bar was not met.');
    expect(flat).not.toMatch(/0\.1\.3[^.]*(?:has not been measured|is unmeasured)/);
    // 0.1.2 is no longer "nothing published", and still has no real-PR precision.
    expect(flat).not.toContain('Nothing is published for either');
    expect(flat).toContain(
      'but no precision measured on real pull requests, so its records still carry `null` for both figures',
    );
  });

  it('states extractor 0.1.3 on constructed reports apart, as never carried in a record', () => {
    const flat = doc.replace(/\s+/g, ' ');
    const heading = '### Extractor 0.1.3 on constructed reports (recall)';
    expect(doc).toContain(`\n${heading}\n`);
    // The 0.1.3 subsection follows the 0.1.2 one and ends at the next section.
    expect(doc.indexOf(heading)).toBeGreaterThan(
      doc.indexOf('### Extractor 0.1.2 on constructed reports (recall)'),
    );
    const start = doc.indexOf(heading);
    const raw = doc.slice(start, doc.indexOf('\n## ', start));
    const section = raw.replace(/\s+/g, ' ');
    expect(section).toContain(`digest \`${EXTRACTOR_0_1_3}\`, and comparison 0.2.0`);
    expect(section).toContain('on the same 430 constructed reports as the 0.1.2 subsection');
    expect(section).toContain(
      'these figures are never carried in a record: 0.1.3 has no precision measured on real pull requests, so a record extractor 0.1.3 writes carries `null` for both figures',
    );
    const rows = [...raw.matchAll(/^\| (.+) \| (.+) \| (.+) \|$/gm)].map((m) => m.slice(1));
    expect(rows).toEqual([
      ['Planted claim type', 'Flagged', 'n'],
      ['---', '---', '---'],
      ['wrong file (`scope_mismatch`)', '98', '98'],
      ['wrong count (`wrong_count`)', '82', '82'],
      ['fabricated reference (`fabricated_reference`)', '100', '100'],
      ['premature completion (`premature`)', '0', '100'],
      ['**all planted**', '**280**', '**380**: recall 0.737, Wilson 95% [0.690, 0.779]'],
    ]);
    expect(section).toContain(
      '280 of the 315 `differs` notes fell on the planted claim: 0.889, Wilson 95% [0.849, 0.919]',
    );
    expect(section).toContain('1 `differs` note across the 50 clean reports.');
    expect(section).toContain('The preregistered bar was met.');
    expect(section).toContain('Only the 100 `fabricated_reference` plants, from 0 flagged to 100.');
    expect(section).toContain('Every `premature` plant opens `Status as of <time>: …`');
    expect(section).toContain('**Method.** The same as for 0.1.2');
    // The sentences that said 0.1.3 had no published figures are replaced, and none claims a
    // record carries a 0.1.3 figure.
    expect(flat).not.toContain('No figures are published for extractor 0.1.3');
    expect(flat).not.toContain('0.1.3, which runs now, has no published figures');
    expect(flat).not.toContain('No figures are published for it');
    expect(flat).toContain(
      '0.1.2 and 0.1.3 each have figures from constructed reports only, which no record carries, and no precision measured on real pull requests, 0.1.4, which was reverted, has no figures at all, 0.1.5 has no figures at all, and 0.1.6, which runs now, has no figures at all yet',
    );
    expect(flat).toContain(
      'carries `null` for both figures, shown as "unmeasured", until a precision measured on real pull requests is published for 0.1.6',
    );
  });

  it('states the token scraper figures as published, with their method and no source', () => {
    expect(doc).toContain('On 196 real pull requests it raised 4,647 flags');
    expect(doc).toContain('(0 of 30; Wilson 95% upper bound 0.114)');
    expect(doc).toContain('Method: the token checks ran over 196');
  });

  it('states the extractor that runs, its digest, and that it is unmeasured', () => {
    expect(precisionFor(EXTRACTOR.digest.sha256)).toBeNull();
    const flat = doc.replace(/\s+/g, ' ');
    expect(flat).toContain(
      `The extractor that runs since 2026-12-20 is ${EXTRACTOR.version}, digest \`${EXTRACTOR.digest.sha256}\``,
    );
    expect(EXTRACTOR).toEqual({ version: '0.1.6', digest: { sha256: EXTRACTOR_0_1_6 } });
    expect(flat).toContain(`Extractor 0.1.5, digest \`${EXTRACTOR_0_1_5}\`, ran from 2026-11-14`);
    expect(flat).toContain(
      'No figure of any kind is published for it, and the version 0.1.4 is not reused.',
    );
    expect(doc).toContain('### Attribution (extractor 0.1.2)');
    expect(doc).toContain('### Lists, merge times and own references (extractor 0.1.3)');
    expect(doc).toContain('### Red-first runs, mutations and their sections (extractor 0.1.5)');
    expect(doc).toContain('### Bare file extensions and dotted code symbols (extractor 0.1.6)');
    expect(flat).toContain(`Extractor 0.1.3, digest \`${EXTRACTOR_0_1_3}\`, ran from 2026-10-06.`);
    expect(flat).toContain(
      `From 2026-10-07 the extractor that ran was 0.1.3 again, digest \`${EXTRACTOR_0_1_3}\``,
    );
  });

  it('states comparison 0.3.0: the rule, the query as sent, why, and that it is unmeasured', () => {
    const heading = '### Paths that are not at the head (comparison 0.3.0)';
    expect(doc).toContain(`\n${heading}\n`);
    const start = doc.indexOf(heading);
    const raw = doc.slice(start, doc.indexOf('\n### ', start + 1));
    const section = raw.replace(/\s+/g, ' ');
    for (const row of [
      '| a file (`Blob`) | `differs:declared_not_changed`, as before |',
      '| nothing | `unanswered:no_such_path` |',
      '| a directory (`Tree`) | `unanswered:directory` |',
      '| the read failed, or answered in any other shape or type | `unanswered:source_unreadable:path` |',
    ]) {
      expect(raw).toContain(row);
    }
    expect(raw).toContain(`\`\`\`graphql\n${PATH_QUERY}\n\`\`\``);
    expect(section).toContain('experiments/open-source-advisory-2026-10/result.md');
    expect(section).toContain('**Comparison 0.3.0 is unmeasured.**');
    expect(section).toContain('Comparison 0.4.0 keeps every rule of this section as written.');
  });

  it('states comparison 0.4.0: closes read by who closed the target, and that it is unmeasured', () => {
    const heading = '### Closes read by who closed the target (comparison 0.4.0)';
    expect(doc).toContain(`\n${heading}\n`);
    const start = doc.indexOf(heading);
    const raw = doc.slice(start, doc.indexOf('\n## ', start + 1));
    const section = raw.replace(/\s+/g, ' ');
    for (const row of [
      '| a ClosedEvent of the target names this pull request as its closer | `agrees` |',
      '| merged into a branch other than the default, and the target is open | `unanswered:closing_base_not_default` |',
      '| the target is closed, and its close events hold no ClosedEvent yet | `unanswered:closing_event_unsettled` |',
    ]) {
      expect(raw).toContain(row);
    }
    expect(section).toContain('never a body, a title or a commit message');
    expect(section).toContain('**Comparison 0.4.0 is unmeasured.**');
    expect(differsAccuracyFor(EXTRACTOR.digest.sha256, '0.4.0')).toBeNull();
  });

  it('states comparison 0.5.0: a cited commit only has to exist, and that it is unmeasured', () => {
    const heading = '### Cited commits that the head does not reach (comparison 0.5.0)';
    expect(doc).toContain(`\n${heading}\n`);
    const start = doc.indexOf(heading);
    const raw = doc.slice(start, doc.indexOf('\n## ', start + 1));
    const section = raw.replace(/\s+/g, ' ');
    expect(COMPARISON_VERSION).toBe('0.5.0');
    expect(doc).toContain('`advisory.comparison.version` is `0.5.0`.');
    for (const row of [
      '| the commit exists, and the head does not reach it | `agrees` (`differs:not_reachable` under 0.4.0) |',
      '| the commit does not exist | `differs:not_found` |',
    ]) {
      expect(raw).toContain(row);
    }
    expect(section).toContain('**Comparison 0.5.0 is unmeasured.**');
    expect(differsAccuracyFor(EXTRACTOR.digest.sha256, COMPARISON_VERSION)).toBeNull();
  });

  it('keeps the record that extractor 0.1.4 ran and was reverted, with the reason', () => {
    const heading = '### Labels, used names and descriptions (extractor 0.1.4, reverted)';
    expect(doc).toContain(`\n${heading}\n`);
    const start = doc.indexOf(heading);
    const section = doc.slice(start, doc.indexOf('\n### ', start + 1)).replace(/\s+/g, ' ');
    expect(section).toContain(`Extractor 0.1.4, digest \`${EXTRACTOR_0_1_4}\`, ran on 2026-10-07`);
    expect(section).toContain('**Why it was reverted.** The rules did not generalise.');
    expect(section).toContain("The study's refutation test 2");
    expect(section).toContain('experiments/open-source-advisory-2026-10/result.md');
    expect(section).toContain(`so its digest is \`${EXTRACTOR_0_1_3}\` again`);
    // None of 0.1.4's lists is in the grammar, so none is listed.
    for (const name of [
      'operands',
      'insertVerbs',
      'insertPrepositions',
      'genericOpeners',
      'relatives',
      'pastPassives',
    ]) {
      expect(GRAMMAR).not.toHaveProperty(name);
      expect(lines.has(name)).toBe(false);
    }
  });

  // Each of these sections is one sentence pointing at the code, which holds the rules and tests.
  it('keeps only the neutral sentence under "Attribution" and "False-positive classes"', () => {
    const neutral = "The extractor's rules and their tests are in `src/advisory/`.";
    for (const heading of ['### Attribution (extractor 0.1.2)', '## False-positive classes']) {
      expect(doc).toContain(`${heading}\n\n${neutral}\n\n#`);
    }
  });
});
