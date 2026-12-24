// No verdict change on the corpus (DRAFT 0.2.0, spec D.19): every preregistered fixture, planted and
// control, is built once as `dunstan check` builds it and once as `dunstan check --ci-failures`
// builds it. With the option, a fixture whose block declares no `checks` gets the check runs the
// option reads (a failed `test` job beside a passing `lint`, at the declared head, with the read's
// source), so the finding has something to find; a fixture that declares `checks` keeps its own.
// The verdict, the exit code, the block, the subject and every claim row are the same; the records
// differ only in `evidence.checkRuns` (where `checks` is not declared) and its source, the finding,
// the DRAFT marker (predicateType and spec) and the digests. With the option the record validates
// against the DRAFT schema and verifies offline.
//
// Without the option nothing here changes: the golden digests (acceptance.test.ts), the pinned record
// bytes (record-bytes.test.ts) and the records under cases/ (src/__tests__/cases.test.ts) are
// recomputed by their own tests.

import { describe, expect, it } from 'vitest';
import type { Evidence } from '../check/types.js';
import { exitFor } from '../cli/output.js';
import { buildRecord, recordBlock } from '../record/build.js';
import { CHECKER_NAME, CHECKER_VERSION } from '../record/checker.js';
import { verifyRecord } from '../record/verify.js';
import { DRAFT_PREDICATE_TYPE, DRAFT_SPEC_VERSION } from '../spec/constants.js';
import { extractHandbackBlock } from '../spec/extract.js';
import { sha256Hex } from '../spec/jcs.js';
import { validateDraftRecord } from '../spec/schema.js';
import { FIXTURE_REPOSITORY, type FixtureCase, loadCases, runCase } from './fixtures.js';

const cases: FixtureCase[] = [...loadCases('planted'), ...loadCases('controls')];

// As runCase builds it, with the option on.
function runWithOption(c: FixtureCase) {
  const block = recordBlock(extractHandbackBlock(c.report.toString('utf8')));
  const evidence = structuredClone(c.evidence);
  if (block.status === 'found' && block.value.checks === undefined) {
    const head = block.value.headCommit;
    const job = (id: number, name: string, conclusion: string) => ({
      id,
      name,
      status: 'completed',
      conclusion,
      checkSuiteId: 9000,
      appSlug: 'github-actions',
      workflowPath: '.github/workflows/ci.yml',
      workflowRunId: 500,
      runAttempt: 1,
    });
    evidence.checkRuns = {
      status: 'ok',
      commit: head,
      excludedIds: [],
      runs: [job(101, 'lint', 'success'), job(102, 'test', 'failure')],
    };
    evidence.sources = [
      ...evidence.sources,
      {
        kind: 'check_runs',
        locator: `GET /repos/${FIXTURE_REPOSITORY}/commits/${head}/check-runs?filter=latest&per_page=100&page=1`,
        sha256: 'e'.repeat(64),
        readAt: '2026-12-23T09:00:00Z',
      },
    ];
  }
  const locator = `fixtures/${c.set}/${c.name}/report.md`;
  return {
    block,
    added: block.status === 'found' && block.value.checks === undefined,
    record: buildRecord({
      checker: { name: CHECKER_NAME, version: CHECKER_VERSION, digest: { sha256: '0'.repeat(64) } },
      report: { sha256: sha256Hex(c.report), source: { kind: 'file', locator } },
      block,
      repository: FIXTURE_REPOSITORY,
      evidence: evidence as Evidence,
      rerun: { offline: `dunstan verify ${c.name}.json`, online: `dunstan rerun ${c.name}.json` },
      ciFailures: true,
    }),
  };
}

describe('--ci-failures changes no verdict, exit code or claim row on the corpus', () => {
  it.each(cases.map((c) => [`${c.set}/${c.name}`, c] as const))('%s', (_, c) => {
    const off = runCase(c);
    const { block, added, record: on } = runWithOption(c);

    expect(on.predicate.verdict).toBe(off.predicate.verdict);
    expect(exitFor(on.predicate.verdict)).toBe(exitFor(off.predicate.verdict));
    expect(on.predicate.claims).toEqual(off.predicate.claims);
    expect(on.predicate.digests.claims).toBe(off.predicate.digests.claims);
    expect(on.predicate.block).toEqual(off.predicate.block);
    expect(on.subject).toEqual(off.subject);

    if (block.status !== 'found') {
      // No block: nothing is read or recorded, and the record is the one without the option.
      expect(on).toEqual(off);
      return;
    }
    expect(on.predicateType).toBe(DRAFT_PREDICATE_TYPE);
    expect(on.predicate.spec).toBe(DRAFT_SPEC_VERSION);
    expect(on.predicate.ciFailures).toBeDefined();
    if (added) expect(on.predicate.ciFailures?.state).toBe('not_declared');

    // Everything else is the record without it.
    const stripped = structuredClone(on);
    if (added) {
      delete stripped.predicate.evidence.checkRuns;
      stripped.predicate.evidence.sources = stripped.predicate.evidence.sources.filter(
        (s) => s.kind !== 'check_runs',
      );
    }
    delete stripped.predicate.ciFailures;
    delete stripped.predicate.digests.ciFailures;
    stripped.predicateType = off.predicateType;
    stripped.predicate.spec = off.predicate.spec;
    stripped.predicate.digests.evidence = off.predicate.digests.evidence;
    expect(stripped).toEqual(off);

    const written = JSON.parse(JSON.stringify(on));
    expect(validateDraftRecord(written)).toEqual([]);
    expect(verifyRecord(written).problems).toEqual([]);
  });
});
