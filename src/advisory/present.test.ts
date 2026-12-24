// A `differs` note is shown as a possible disagreement, unverified. Presentation only: this file
// pins that no record field and no schema moved with the wording. The measured figures were then
// published (2026-10-05): the advisory section gained the figure fields and the fixed line
// states them, and nothing else in the record moved.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HEAD, REPO } from '../__tests__/fake-github.js';
import { renderSummary, titleFor } from '../action/outcome.js';
import { runChecks } from '../check/index.js';
import type { Block, Claim, Evidence } from '../check/types.js';
import { renderRecord } from '../cli/output.js';
import { handbackResult } from '../mcp/server.js';
import { buildRecord, recordBlock, serializeRecord } from '../record/build.js';
import { CHECKER_NAME, CHECKER_VERSION } from '../record/checker.js';
import { verifyRecord } from '../record/verify.js';
import { remedyFor } from '../remedy/remedies.js';
import { extractHandbackBlock } from '../spec/extract.js';
import { sha256Canonical } from '../spec/jcs.js';
import type { JsonValue } from '../spec/json.js';
import { validateDraftRecord } from '../spec/schema.js';
import { COMPARISON_VERSION } from './advise.js';
import { extractClaims } from './extract.js';
import { EXTRACTOR } from './grammar.js';
import { differsAccuracyFor, precisionFor } from './precision.js';
import {
  ADVISORY_LINE,
  advisoryLine,
  isPossibleDisagreement,
  noteText,
  POSSIBLE_DISAGREEMENT,
  RECORD_SHOWS,
  testCountLine,
} from './present.js';

const OLD_WORDING = /differs|mismatch|false claim/i;
// The grammar the published figures were measured on. The extractor that runs is 0.1.5 (0.1.2 and
// 0.1.3 before it, and 0.1.4 reverted to 0.1.3), and no figure is published for it.
const EXTRACTOR_0_1_1 = 'ab77ce47d1c5172ec912d1221e03bbe5b312ff5dc2acb594c4b8549fe602c360';
// The comparison the published differs figure was measured on. The one that runs is 0.3.0.
const COMPARISON_0_2_0 = '0.2.0';

describe('the words a reader is shown for a note', () => {
  it('shows each differs reason as a possible disagreement and what the record shows', () => {
    // Every fail reason of spec section 16 that an advisory's gate check can give.
    expect(Object.keys(RECORD_SHOWS).sort()).toEqual(
      [
        'all_succeeded_mismatch',
        'count_mismatch',
        'declared_not_changed',
        'head_mismatch',
        'not_closing',
        'not_found',
        'not_merged',
        'not_reachable',
        'premature',
      ].sort(),
    );
    for (const [reason, shows] of Object.entries(RECORD_SHOWS)) {
      const text = noteText(`differs:${reason}`);
      expect(text).toBe(`${POSSIBLE_DISAGREEMENT}: ${shows}`);
      expect(text).not.toMatch(OLD_WORDING);
      expect(text).not.toMatch(/wrong|false|lie|incorrect/i);
    }
    expect(noteText('differs:a_reason_not_yet_written')).toBe(
      'possible disagreement, unverified: see the record',
    );
  });

  it('shows every other note as written', () => {
    for (const note of [
      'agrees',
      'agrees_by_name',
      'unanswered:ambiguous_path',
      'unanswered:evidence_field_unpopulated:closingIssuesReferences',
    ]) {
      expect(noteText(note)).toBe(note);
      expect(isPossibleDisagreement(note)).toBe(false);
    }
    expect(isPossibleDisagreement('differs:declared_not_changed')).toBe(true);
  });

  it('the fixed line for a record with no figure states no figure', () => {
    expect(ADVISORY_LINE).toBe(
      'Advisories never affect the verdict. A possible disagreement is unverified: on the reports measured so far it usually reflected a misread of the report, not a false claim.',
    );
    expect(ADVISORY_LINE).not.toMatch(/[0-9%]/);
  });

  it('the fixed line for a record with the published figures states them', () => {
    const figures = {
      precision: precisionFor(EXTRACTOR_0_1_1),
      differsAccuracy: differsAccuracyFor(EXTRACTOR_0_1_1, COMPARISON_0_2_0),
    };
    expect(advisoryLine(figures)).toBe(FIGURES_LINE);
    // A later extractor or comparison finds no figure, and the line falls back to ADVISORY_LINE.
    expect(advisoryLine({ ...figures, precision: null })).toBe(ADVISORY_LINE);
    expect(advisoryLine({ ...figures, differsAccuracy: null })).toBe(ADVISORY_LINE);
    expect(advisoryLine({ precision: null, differsAccuracy: null })).toBe(ADVISORY_LINE);
    // "None was a false claim" is said only of a base rate of zero.
    const d = figures.differsAccuracy;
    if (d === null) throw new Error('fixture');
    expect(
      advisoryLine({
        ...figures,
        differsAccuracy: { ...d, baseRate: { ...d.baseRate, value: 0.02 } },
      }),
    ).toBe(ADVISORY_LINE);
  });
});

// The exact wording published with the figures, filled from them.
const FIGURES_LINE =
  'Advisories never affect the verdict. Extraction precision 0.80 (24/30, 95% CI 0.63–0.90). A possible disagreement is unverified: on 170 of our own agent PRs, 0 of 20 marked a false claim, and of the 44 advisories the record could check there, none was a false claim (0 of 44).';

// ---------------------------------------------------------------- the record does not change

// The schemas as they stood before the presentation change, but for the DRAFT 0.2.0 schema, which
// gained the figure fields of the advisory section when the figures were published, and a reader
// claim's retrieval arm "A-fill" with its k when filling to k became the default; and but for the
// reason `closing_link_unsettled` of spec 0.1.2, which the 0.1 record schema's claim reason and the
// DRAFT schema's advisory note both gained; and but for comparison 0.3.0, for which the DRAFT
// schema's advisory section gained `pathsAtHead` and its note the three existence notes; and but
// for spec 0.1.3, for which the 0.1 record schema's issue reference evidence gained `resolvedAs`;
// and but for spec 0.1.4 and comparison 0.4.0, for which the 0.1 record schema gained the
// `closeEvents` section, the `pull_request_commits` source kind and the reason
// `closing_base_not_default`, and the DRAFT schema's evidence the section and its advisory note the
// reason, and, amended 2026-10-12, both schemas the reason `closing_event_unsettled` and the 0.1
// record schema's check runs the optional `checkSuiteId` and `appSlug`, and, amended 2026-10-13,
// `workflowPath`, `workflowRunId` and `runAttempt`; and but for the reader claim reason
// `ambiguous_candidates` the DRAFT schema gained when ties that disagree became ambiguous; and but
// for the reader claim kind `reference_closes`, decided by the 7.4 closes row, for which the DRAFT
// schema's reader claim reason gained that row's reasons (`not_closing`, `not_found`, the three
// `closing_*` reasons and the sources `closing_references`, `repository` and `issue`); and but for
// the reader claim reason `workflow_not_in_record` the DRAFT schema gained when a check_succeeded
// claim that names its job's workflow came to read that workflow's runs; and but for spec 0.1.5,
// for which the 0.1 record schema's check runs gained the optional `workflowName`, requiring
// `workflowPath`, and the DRAFT schema's reader claim reason `workflow_name_ambiguous`, for a
// workflow named by a name two workflow paths hold; and but for the source `workflow_runs` the
// DRAFT schema's reader claim reason gained, which a check_succeeded claim gives when the check runs
// are unreadable because the workflow runs are; and but for spec 0.1.6, for which the block schema's
// `checks` gained `noneFailed` and the 0.1 record schema's claim reason `none_failed_mismatch` and
// `no_succeeded_check_runs`; and but for spec 0.1.8, for which the 0.1 record schema's claim reason
// gained `check_runs_not_at_head` and the DRAFT schema's advisory note
// `unanswered:check_runs_not_at_head`; and but for the DRAFT schema's reader claim reason
// `duplicate_record_item`, for a test case two entries of the evidence share; and but for spec
// 0.1.9, for which the block schema's test record gained the `local` kind and the 0.1 record
// schema's claim reason `local_run_not_in_record`; and but for spec 0.1.10, for which the 0.1
// record schema's claim reason gained `record_producer_changed_by_pr`. A change to any of them is a
// record change. The
// DRAFT survey schema is new beside them and changes none of them; it gained `selection.reader`,
// then the listing's and its pages' `duplicates` and `uniqueItems` on the listed pull requests, the
// selected numbers and the entries, then the listing's required `abandoned` reads (at most two, each
// a list of pages of the shape the listing's pages share, now `$defs/listingPage`), recorded when a
// page that repeats an earlier item starts the listing's read again from page 1. The DRAFT GitLab
// profile 0.1 schema is new beside them too and changes none of them: it refers into the 0.1 record
// schema for every member a GitLab record shares with a GitHub one. It then gained a project's full
// path in a subgroup, its own `repository` and `issueRef`, and restates the three evidence sections
// that hold issue references with them; the 0.1 record and block schemas are unchanged. And but
// for comparison 0.5.0 (spec 0.1.11), whose name the DRAFT schema's comparison description gained,
// and the GitLab profile schema's `spec` description, which names 0.1.11 as its example; no other
// schema changed. The survey schema was then renamed from its DRAFT name, survey-0.1-draft, when
// the operator promoted survey 0.1 (2026-11-15): its format admits both names, and nothing else in
// it changed. And the GitLab profile schema was renamed from its DRAFT name when the operator made
// the profile normative (spec 0.1.13): it admits the normative predicate type and spec and still the
// DRAFT pair, each with its own; the 0.1 record and block schemas are unchanged. And the DRAFT
// schema gained the evidence member `baseline` and its `countedRuns` (D.13, 2026-11-17), then the
// evidence member `testPaths` (D.14, 2026-11-18), then the DRAFT block, its `scans`, the evidence
// member `scanRecords`, and the claim reason `scan_tool_not_in_record` (D.15, 2026-11-24), then the
// advisory's cited workflow-run coverage (D.11, 2026-11-29), then the evidence member `trailers` and
// its `trailer` (D.16, 2026-12-11), then the evidence members `sessionLogs` and
// `pullRequestCommits`, the predicate member `observedClaims` with its digest, and a subject entry
// per session log (D.17, 2026-12-18), then the predicate member `sourceComparison` with its digest
// (D.17.8, 2026-12-18; `files_not_read` by the operator's ruling the same day), then the predicate
// member `sessionLogVerdict` with its digest and an observed claim's one `fail` (D.17.9,
// 2026-12-19), then the predicate member `reviewChain` with its digest, `$defs/reviewBlock` and the
// evidence member `reviewCommits` (D.18, 2026-12-19), then the evidence member `agentFiles` (D.18,
// the agent's own changed files, 2026-12-19), then the predicate member `ciFailures` with its
// digest (D.19, 2026-12-23). And the 0.1 record schema gained each test-record run's optional `skipped` (spec
// 0.1.14); no other schema changed.
const SCHEMA_SHA256: Record<string, string> = {
  'handback-block-0.1.schema.json':
    'f61ddacb345dc9d0529fec2d0e4d2742b9bc6c7f3b7887795f097a9671eab8ff',
  'record-0.1.schema.json': 'be4cee1c1fd827a519fc97aa555bb95665d8a7994f52789a67b5939f66aba1d6',
  'record-0.2-draft.schema.json':
    'e84f6b274f7ed0b8038b490208bf8b953e81d39efb2de5858b65dc62d64b6c60',
  'record-gitlab-0.1.schema.json':
    '4e2214e5bb096d968bce886df4d47905a760d3dac5fb83c44c402da886469f95',
  'survey-0.1.schema.json': 'ecf312cf268c6928156bd9986fb95ee1f47c3236394f0e97e144be503298fa3c',
};

const evidence: Evidence = {
  pullRequest: {
    status: 'ok',
    number: 7,
    state: 'closed',
    merged: true,
    mergedAt: '2026-10-01T12:00:00Z',
    headSha: HEAD,
    mergeSha: 'feedface00000000000000000000000000000001',
    changedFiles: 2,
  },
  files: {
    status: 'ok',
    complete: true,
    entries: [
      { path: 'src/a.ts', status: 'modified' },
      { path: 'pkg/b.ts', status: 'modified' },
    ],
  },
  closingReferences: { status: 'ok', issues: [`${REPO}#12`] },
  references: [{ kind: 'issue', ref: `${REPO}#13`, status: 'ok', exists: true }],
  // Spec 0.1.4: #13 is open, and the pull request merged into the default branch.
  closeEvents: {
    pullRequest: { status: 'ok', baseRef: 'main', defaultBranch: 'main', commits: [HEAD] },
    targets: [{ ref: `${REPO}#13`, status: 'ok', type: 'issue', state: 'open', events: [] }],
  },
  checkRuns: {
    status: 'ok',
    commit: HEAD,
    excludedIds: [],
    runs: [
      { id: 1, name: 'lint', status: 'completed', conclusion: 'success' },
      { id: 2, name: 'test', status: 'completed', conclusion: 'failure' },
    ],
  },
  sources: [],
};

const REPORT = [
  'I changed src/a.ts, `b.ts` and src/z.ts. Closes #12 and fixes #13.',
  'The head is now 9e8d7c6. All 3 checks pass. It was merged at 2026-10-01T11:00:00Z.',
  '',
  `\`\`\`dunstan-handback\n${JSON.stringify({ dunstan: '0.1', headCommit: HEAD, filesChanged: ['src/a.ts', 'pkg/b.ts'] })}\n\`\`\``,
  '',
].join('\n');

function build() {
  return buildRecord({
    checker: { name: CHECKER_NAME, version: CHECKER_VERSION, digest: { sha256: '0'.repeat(64) } },
    report: { sha256: '1'.repeat(64), source: { kind: 'stdin', locator: '-' } },
    block: recordBlock(extractHandbackBlock(REPORT)),
    repository: REPO,
    evidence,
    rerun: { offline: 'dunstan verify r.json', online: 'dunstan rerun r.json' },
    advisory: extractClaims(REPORT),
    // src/z.ts is a file at the head that the pull request did not change (comparison 0.3.0).
    pathsAtHead: [{ path: 'src/z.ts', status: 'ok', object: 'Blob' }],
  });
}

describe('the record does not change, but for the figure fields', () => {
  it('leaves every schema byte for byte as it was', () => {
    const dir = join(import.meta.dirname, '..', '..', 'spec', 'schema');
    const actual = Object.fromEntries(
      readdirSync(dir)
        .sort()
        .map((f) => [
          f,
          createHash('sha256')
            .update(readFileSync(join(dir, f)))
            .digest('hex'),
        ]),
    );
    expect(actual).toEqual(SCHEMA_SHA256);
  });

  it('keeps the notes, the comparison and the extractor, and every digest of a record', () => {
    const record = build();
    const a = record.predicate.advisory;
    expect(a?.comparison).toEqual({ version: '0.5.0' });
    expect(COMPARISON_VERSION).toBe('0.5.0');
    expect(a?.pathsAtHead).toEqual([{ path: 'src/z.ts', status: 'ok', object: 'Blob' }]);
    expect(a?.extractor).toEqual(EXTRACTOR);
    expect(EXTRACTOR.version).toBe('0.1.6');
    expect(a?.advisories.map((x) => [x.kind, x.value, x.observed, x.note])).toEqual([
      ['file_changed', 'src/a.ts', 'src/a.ts', 'agrees'],
      ['file_changed', 'b.ts', 'pkg/b.ts', 'agrees_by_name'],
      ['file_changed', 'src/z.ts', null, 'differs:declared_not_changed'],
      ['reference_closes', '#12', { closing: [`${REPO}#12`] }, 'agrees'],
      [
        'reference_closes',
        '#13',
        { closing: [`${REPO}#12`], state: 'open', events: [] },
        'differs:not_closing',
      ],
      ['head_commit', '9e8d7c6', HEAD, 'differs:head_mismatch'],
      ['checks_succeeded', true, false, 'differs:all_succeeded_mismatch'],
      ['check_count', 3, 2, 'differs:count_mismatch'],
      ['merged_at', '2026-10-01T11:00:00Z', '2026-10-01T12:00:00Z', 'differs:premature'],
    ]);
    // Pinned. A digest that moves is a record that changed. The claims and evidence digests are as
    // they were before the presentation change; the advisory digest moved when the section gained
    // the published figures, and again when the extractor became 0.1.2, 0.1.3 and 0.1.4: each names
    // a new grammar with no figure published. 0.1.4 was reverted, and the digest was 0.1.3's
    // again, 4abc9677…; then comparison 0.3.0 named itself and recorded the answer for src/z.ts.
    // Spec 0.1.4 and comparison 0.4.0: the evidence gained #13's close events (9ff3e3e4… before),
    // and the advisory digest moved (455e8b97… before) with the comparison's name and #13's
    // `observed`, which now carries the state and close events read. #13's note is unchanged.
    // Spec 0.1.11 and comparison 0.5.0: the advisory digest moved (2b4b5132… before) with the
    // comparison's name only; this report cites no commit, so no note or `observed` changed.
    // Extractor 0.1.5: the advisory digest moved (2e94790a… before) with the extractor's name and
    // digest only; no advisory of this report changed.
    // Extractor 0.1.6: the advisory digest moved (f4e20749… before) with the extractor's name and
    // digest only; no advisory of this report changed.
    expect(record.predicate.digests).toEqual({
      claims: '56cccb4067679d0c95cf609ad87d9ea8eae7198b330baaa9cc0babeb0991b576',
      evidence: '4f508a64cc2f97ef466366f01e6b9491d0f698b43a96817c1a6517e90bcdea09',
      advisory: 'dfe5419400f27fb3e037196d8b42b9191b9eb90166638fc2542a873f9e375066',
    });
    // Named as extractor 0.1.1 and comparison 0.2.0, with their figures and without the answers
    // 0.3.0 records, the section is byte for byte the one pinned when the figures were published:
    // extractors 0.1.2, 0.1.3, 0.1.4 and 0.1.5 changed the extractor's identity and figures here, and
    // comparison 0.3.0 its identity and the answers, and no advisory of this report. Comparison
    // 0.4.0 changed one advisory's `observed` and nothing else: #13's, which now also carries the
    // state and close events the closes check read. With #13's `observed` as 0.3.0 gave it, the
    // section is the published one again.
    if (a === undefined) throw new Error('fixture');
    const { pathsAtHead: _answers, ...section } = a;
    const changed = section.advisories.filter(
      (x) => JSON.stringify(x.observed) !== JSON.stringify(build030Observed(x)),
    );
    expect(changed.map((x) => [x.kind, x.value, x.note])).toEqual([
      ['reference_closes', '#13', 'differs:not_closing'],
    ]);
    const as011 = {
      ...section,
      advisories: section.advisories.map((x) => ({ ...x, observed: build030Observed(x) })),
      extractor: { version: '0.1.1', digest: { sha256: EXTRACTOR_0_1_1 } },
      comparison: { version: COMPARISON_0_2_0 },
      precision: precisionFor(EXTRACTOR_0_1_1),
      differsAccuracy: differsAccuracyFor(EXTRACTOR_0_1_1, COMPARISON_0_2_0),
    };
    expect(sha256Canonical(as011 as unknown as JsonValue)).toBe(
      'd0c343cfdb569d526fd162ea22444626db57bef3d212cf750020ed4a11f6c6ec',
    );
    // Without the figure fields, that section is byte for byte the one pinned when the wording
    // changed.
    const { precision: _, differsAccuracy: __, ...rest } = as011;
    expect(sha256Canonical({ ...rest, precision: null } as unknown as JsonValue)).toBe(
      '55947784a54d3a9323b7946c69ad3f7bc8a302fe8ba3663e54564e9192dba999',
    );
    const parsed = JSON.parse(serializeRecord(record));
    expect(validateDraftRecord(parsed)).toEqual([]);
    expect(verifyRecord(parsed).problems).toEqual([]);
  });

  it('no surface changes a byte of the record it shows', () => {
    const record = build();
    const before = serializeRecord(record);
    renderRecord(record, { hasToken: true, caller: 'cli' });
    renderSummary({
      conclusion: 'success',
      verdict: record.predicate.verdict,
      title: titleFor(record),
      record,
      notes: [],
    });
    const response = handbackResult(record, undefined, [], { hasToken: true });
    expect(serializeRecord(record)).toBe(before);
    const last = response.content.at(-1);
    expect(last?.type === 'text' ? last.text : '').toBe(before);
  });

  it('every surface words each differs note as a possible disagreement, beside the line with the figures', () => {
    // A record written by extractor 0.1.1, which carries the figures published for it. Extractors
    // 0.1.2, 0.1.3 and 0.1.4 have none: the next test.
    const record = build();
    const a = record.predicate.advisory;
    if (a === undefined) throw new Error('fixture');
    a.extractor = { version: '0.1.1', digest: { sha256: EXTRACTOR_0_1_1 } };
    a.comparison = { version: COMPARISON_0_2_0 };
    a.precision = precisionFor(EXTRACTOR_0_1_1);
    a.differsAccuracy = differsAccuracyFor(EXTRACTOR_0_1_1, COMPARISON_0_2_0);
    const surfaces = surfacesOf(record);
    for (const [name, text] of Object.entries(surfaces)) {
      expect(text.replaceAll(FIGURES_LINE, ''), name).not.toMatch(OLD_WORDING);
      if (name === 'title') continue;
      expect(text, name).toContain(POSSIBLE_DISAGREEMENT);
      expect(text.split(FIGURES_LINE), name).toHaveLength(2);
      expect(text, name).not.toContain(ADVISORY_LINE);
      for (const shows of [
        'not among the changed files',
        'not closed by this pull request or its commits',
        'the head is another commit',
        'the check runs read otherwise',
        'the record holds another count',
        'the recorded merge time is later',
      ]) {
        expect(text, name).toContain(`${POSSIBLE_DISAGREEMENT}: ${shows}`);
      }
    }
    expect(surfaces.title).toBe('pass: 3 of 3 claims hold');
  });

  it('every surface falls back to the line with no figure for a record that carries none', () => {
    // A record from a later extractor or comparison, which no published figure is bound to. That
    // includes the extractor that runs, 0.1.3; a later one, 9.9.9, is the same.
    for (const extractor of [EXTRACTOR, { version: '9.9.9', digest: { sha256: 'f'.repeat(64) } }]) {
      const record = build();
      const a = record.predicate.advisory;
      if (a === undefined) throw new Error('fixture');
      a.extractor = extractor;
      a.precision = precisionFor(a.extractor.digest.sha256);
      a.differsAccuracy = differsAccuracyFor(a.extractor.digest.sha256, a.comparison.version);
      expect([a.precision, a.differsAccuracy]).toEqual([null, null]);
      fallsBack(record);
    }
  });
});

// An advisory's `observed` as comparison 0.3.0 gave it: a `not_closing` closes note observed the
// closing references only (spec 0.1.3).
function build030Observed(advisory: { note: string; observed: unknown }): unknown {
  if (advisory.note !== 'differs:not_closing') return advisory.observed;
  const { closing } = advisory.observed as { closing: unknown };
  return { closing };
}

function fallsBack(record: ReturnType<typeof build>): void {
  for (const [name, text] of Object.entries(surfacesOf(record))) {
    expect(text, name).not.toContain(FIGURES_LINE);
    expect(text, name).not.toMatch(/0\.80|24\/30|of 44/);
    if (name === 'title') continue;
    expect(text.split(ADVISORY_LINE), name).toHaveLength(2);
  }
}

function surfacesOf(record: ReturnType<typeof build>): Record<string, string> {
  const summary = renderSummary({
    conclusion: 'success',
    verdict: record.predicate.verdict,
    title: titleFor(record),
    record,
    notes: [],
  });
  const response = handbackResult(record, undefined, [], { hasToken: true }).content.map((c) =>
    c.type === 'text' ? c.text : '',
  );
  return {
    cli: renderRecord(record, { hasToken: true, caller: 'cli' }),
    title: titleFor(record),
    summary,
    mcp: response.slice(0, -1).join('\n'),
  };
}

// Spec 0.1.14, section 7.5: the line under a JUnit count row names the declared total
// and the record's executed and skipped test cases; a total that counts the skipped ones says so.
describe('the line a person reads under a JUnit count row', () => {
  const junit = {
    kind: 'junit',
    workflow: '.github/workflows/ci.yml',
    job: 'test',
    artifact: 'junit-report',
    path: 'packages/bede/junit-test.xml',
  } as const;
  const blockOf = (count: number): Block => ({
    dunstan: '0.1',
    headCommit: HEAD,
    filesChanged: ['a.ts'],
    tests: [{ command: 'pnpm test', count, failures: 0, record: junit }],
  });
  const recordOf = (runs: { executed: number; skipped?: number; failed: number }[]): Evidence => ({
    ...evidence,
    testRecords: [
      {
        record: junit,
        status: 'ok',
        runs: runs.map((r, i) => ({ runId: 100 + i, runAttempt: 1, ...r })),
      },
    ],
  });
  const lineFor = (count: number, e: Evidence, id = 'count:/tests/0/count') => {
    const b = blockOf(count);
    const claim = runChecks(b, e, REPO).find((c) => c.id === id) as Claim;
    return testCountLine(claim, b, e);
  };
  const BEDE = recordOf([{ executed: 1067, skipped: 3, failed: 0 }]);

  it('says a total that counts skipped cases is the sum, with all three numbers', () => {
    expect(lineFor(1070, BEDE)).toBe('declared 1070 = 1067 executed + 3 skipped in the record');
  });

  it('names all three numbers for a total equal to the executed count', () => {
    expect(lineFor(1067, BEDE)).toBe(
      'declared 1067; the record holds 1067 executed and 3 skipped test cases',
    );
  });

  it('names all three numbers for a mismatch, and the remedy is the one before', () => {
    expect(lineFor(1071, BEDE)).toBe(
      'declared 1071; the record holds 1067 executed and 3 skipped test cases',
    );
    const b = blockOf(1071);
    const claim = runChecks(b, BEDE, REPO).find((c) => c.id === 'count:/tests/0/count') as Claim;
    expect(claim.reason).toBe('count_mismatch');
    expect(remedyFor(claim, { hasToken: true, caller: 'cli' })).toBe(
      remedyFor({ ...claim, observed: 1067 }, { hasToken: true, caller: 'cli' }),
    );
  });

  it('gives no line for a failures row, an unsettled row, or a record that holds no skipped count', () => {
    expect(lineFor(1070, BEDE, 'count:/tests/0/failures')).toBeUndefined();
    const split = recordOf([
      { executed: 1067, skipped: 3, failed: 0 },
      { executed: 1067, skipped: 5, failed: 0 },
    ]);
    expect(lineFor(1070, split)).toBeUndefined();
    expect(lineFor(1070, recordOf([{ executed: 1067, failed: 0 }]))).toBeUndefined();
    // No test case skipped: the row's declared and observed counts are the whole of it.
    const none = recordOf([{ executed: 1067, skipped: 0, failed: 0 }]);
    expect(lineFor(1067, none)).toBeUndefined();
    expect(lineFor(1070, none)).toBeUndefined();
  });

  it('the CLI prints it under the row', () => {
    const record = buildRecord({
      checker: { name: CHECKER_NAME, version: CHECKER_VERSION, digest: { sha256: '0'.repeat(64) } },
      report: { sha256: '0'.repeat(64), source: { kind: 'file', locator: 'report.md' } },
      block: recordBlock(
        extractHandbackBlock(`\`\`\`dunstan-handback\n${JSON.stringify(blockOf(1070))}\n\`\`\`\n`),
      ),
      repository: REPO,
      evidence: BEDE,
      rerun: { offline: 'dunstan verify r.json', online: 'dunstan rerun r.json' },
    });
    const lines = renderRecord(record, { hasToken: true, caller: 'cli' }).split('\n');
    const at = lines.findIndex((l) => l.includes('count:/tests/0/count'));
    expect(lines[at + 1]).toBe('  tests: declared 1070 = 1067 executed + 3 skipped in the record');
  });

  it('the Action summary renders a passing count row with testCountLine instead of raw JSON', () => {
    const record = buildRecord({
      checker: { name: CHECKER_NAME, version: CHECKER_VERSION, digest: { sha256: '0'.repeat(64) } },
      report: { sha256: '0'.repeat(64), source: { kind: 'file', locator: 'report.md' } },
      block: recordBlock(
        extractHandbackBlock(`\`\`\`dunstan-handback\n${JSON.stringify(blockOf(1070))}\n\`\`\`\n`),
      ),
      repository: REPO,
      evidence: BEDE,
      rerun: { offline: 'dunstan verify r.json', online: 'dunstan rerun r.json' },
    });
    const summary = renderSummary({
      conclusion: 'success',
      verdict: record.predicate.verdict,
      title: titleFor(record),
      record,
      notes: [],
    });
    const row = summary.split('\n').find((l) => l.includes('count:/tests/0/count'));
    expect(row).toBe(
      '| <code>count:/tests/0/count</code> | <code>1070</code> | declared 1070 = 1067 executed + 3 skipped in the record | pass |  |',
    );
    expect(summary).not.toContain('{"executed":1067,"skipped":3}');
  });

  it('the Action summary keeps a plain numeric count when no test case was skipped', () => {
    const none = recordOf([{ executed: 1067, skipped: 0, failed: 0 }]);
    const record = buildRecord({
      checker: { name: CHECKER_NAME, version: CHECKER_VERSION, digest: { sha256: '0'.repeat(64) } },
      report: { sha256: '0'.repeat(64), source: { kind: 'file', locator: 'report.md' } },
      block: recordBlock(
        extractHandbackBlock(`\`\`\`dunstan-handback\n${JSON.stringify(blockOf(1067))}\n\`\`\`\n`),
      ),
      repository: REPO,
      evidence: none,
      rerun: { offline: 'dunstan verify r.json', online: 'dunstan rerun r.json' },
    });
    const summary = renderSummary({
      conclusion: 'success',
      verdict: record.predicate.verdict,
      title: titleFor(record),
      record,
      notes: [],
    });
    const row = summary.split('\n').find((l) => l.includes('count:/tests/0/count'));
    expect(row).toBe(
      '| <code>count:/tests/0/count</code> | <code>1067</code> | <code>1067</code> | pass |  |',
    );
  });

  it('the Action summary renders a failing count row with skipped cases via testCountLine', () => {
    const record = buildRecord({
      checker: { name: CHECKER_NAME, version: CHECKER_VERSION, digest: { sha256: '0'.repeat(64) } },
      report: { sha256: '0'.repeat(64), source: { kind: 'file', locator: 'report.md' } },
      block: recordBlock(
        extractHandbackBlock(`\`\`\`dunstan-handback\n${JSON.stringify(blockOf(1071))}\n\`\`\`\n`),
      ),
      repository: REPO,
      evidence: BEDE,
      rerun: { offline: 'dunstan verify r.json', online: 'dunstan rerun r.json' },
    });
    const summary = renderSummary({
      conclusion: 'failure',
      verdict: record.predicate.verdict,
      title: titleFor(record),
      record,
      notes: [],
    });
    const row = summary.split('\n').find((l) => l.includes('count:/tests/0/count'));
    expect(row).toBe(
      '| <code>count:/tests/0/count</code> | <code>1071</code> | declared 1071; the record holds 1067 executed and 3 skipped test cases | **fail** | <code>count_mismatch</code> |',
    );
  });
});
