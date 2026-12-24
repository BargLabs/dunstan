// CI failures the block does not declare (DRAFT 0.2.0, spec D.19): a pure function of the block and
// the evidence, one of four states, worked out from the counted check runs (section 7.5's
// countedCheckRuns) and the declared junit records' failed counts. It never decides a row: the
// `checks` and `tests` rows are what they are on main, with or without it.

import { describe, expect, it } from 'vitest';
import { ciFailures } from './ci-failures.js';
import { runChecks } from './index.js';
import type { Block, CheckRun, Evidence, JunitRecord } from './types.js';

const HEAD = 'a11ce5e0c0ffee00d00dfeed0000111122223333';
const WORKFLOW = '.github/workflows/ci.yml';

const RECORD: JunitRecord = {
  kind: 'junit',
  workflow: WORKFLOW,
  job: 'test',
  artifact: 'junit-report',
  path: 'reports/junit.xml',
};

function block(extra: Partial<Block> = {}): Block {
  return { dunstan: '0.1', headCommit: HEAD, filesChanged: ['src/a.ts'], ...extra };
}

// A job of the CI workflow, in workflow run `runId` (its check suite is the run's).
function job(
  id: number,
  name: string,
  conclusion: string | null,
  status = 'completed',
  extra: Partial<CheckRun> = {},
): CheckRun {
  return {
    id,
    name,
    status,
    conclusion,
    checkSuiteId: 9000,
    appSlug: 'github-actions',
    workflowPath: WORKFLOW,
    workflowRunId: 500,
    runAttempt: 1,
    ...extra,
  };
}

function evidence(runs: CheckRun[] | Evidence['checkRuns'], extra: Partial<Evidence> = {}) {
  const e: Evidence = {
    pullRequest: {
      status: 'ok',
      number: 7,
      state: 'open',
      merged: false,
      mergedAt: null,
      headSha: HEAD,
      mergeSha: null,
      changedFiles: 1,
    },
    files: { status: 'ok', complete: true, entries: [{ path: 'src/a.ts', status: 'modified' }] },
    sources: [],
    ...extra,
  };
  if (Array.isArray(runs)) {
    e.checkRuns = { status: 'ok', commit: HEAD, excludedIds: [], runs };
  } else if (runs !== undefined) {
    e.checkRuns = runs;
  }
  return e;
}

const LINT = job(101, 'lint', 'success');
const TEST_FAILED = job(102, 'test', 'failure');
const TEST_OK = job(102, 'test', 'success');

describe('a failure the block declares', () => {
  it('checks.noneFailed false and one counted run failed: declared', () => {
    const b = block({ checks: { noneFailed: false } });
    const e = evidence([LINT, TEST_FAILED]);
    expect(ciFailures(b, e)).toEqual({
      state: 'declared',
      countedCheckRuns: 2,
      failures: [
        { kind: 'check_run', id: 102, name: 'test', conclusion: 'failure', declared: true },
      ],
    });
  });

  it('checks.noneFailed true: declared, and the noneFailed row fails exactly as on main', () => {
    const b = block({ checks: { noneFailed: true } });
    const e = evidence([LINT, TEST_FAILED]);
    expect(ciFailures(b, e).state).toBe('declared');
    const row = runChecks(b, e, 'example-org/example-repo').find(
      (c) => c.field === '/checks/noneFailed',
    );
    expect(row).toEqual({
      id: 'count:/checks/noneFailed',
      check: 'count',
      field: '/checks/noneFailed',
      declared: true,
      observed: false,
      verdict: 'fail',
      reason: 'none_failed_mismatch',
    });
  });

  it('any checks member declares the check runs: total alone is enough', () => {
    expect(ciFailures(block({ checks: { total: 2 } }), evidence([LINT, TEST_FAILED])).state).toBe(
      'declared',
    );
  });
});

describe('a failure the block does not declare', () => {
  it('headCommit and filesChanged only, one counted run failed: not_declared, naming it', () => {
    expect(ciFailures(block(), evidence([LINT, TEST_FAILED]))).toEqual({
      state: 'not_declared',
      countedCheckRuns: 2,
      failures: [
        { kind: 'check_run', id: 102, name: 'test', conclusion: 'failure', declared: false },
      ],
    });
  });

  it('no tests and no checks: a failed test job is not_declared; every run success is none', () => {
    expect(ciFailures(block(), evidence([LINT, TEST_FAILED])).state).toBe('not_declared');
    expect(ciFailures(block(), evidence([LINT, TEST_OK]))).toEqual({
      state: 'none',
      countedCheckRuns: 2,
      failures: [],
    });
  });
});

describe('CI that cannot be read', () => {
  it('check runs unreadable: unverifiable, source_unreadable:check_runs, never none', () => {
    expect(ciFailures(block(), evidence({ status: 'unreadable', source: 'check_runs' }))).toEqual({
      state: 'unverifiable',
      reason: 'source_unreadable:check_runs',
      countedCheckRuns: null,
      failures: [],
    });
  });

  it('the workflow runs listing unreadable: unverifiable, source_unreadable:workflow_runs', () => {
    expect(
      ciFailures(block(), evidence({ status: 'unreadable', source: 'workflow_runs' })),
    ).toMatchObject({ state: 'unverifiable', reason: 'source_unreadable:workflow_runs' });
  });

  it('no check runs section at all: unverifiable, evidence_field_unpopulated:checkRuns', () => {
    expect(ciFailures(block(), evidence(undefined))).toMatchObject({
      state: 'unverifiable',
      reason: 'evidence_field_unpopulated:checkRuns',
    });
  });

  it('no check runs at the head: unverifiable, no_check_runs', () => {
    expect(ciFailures(block(), evidence([]))).toMatchObject({
      state: 'unverifiable',
      reason: 'no_check_runs',
      countedCheckRuns: 0,
    });
  });

  it('check runs read at a commit that is not the head: unverifiable, check_runs_not_at_head', () => {
    const e = evidence([LINT, TEST_OK]);
    e.pullRequest.headSha = 'b'.repeat(40);
    expect(ciFailures(block(), e)).toMatchObject({
      state: 'unverifiable',
      reason: 'check_runs_not_at_head',
    });
  });

  it('an unreadable record and a failed run, no checks declared: not_declared wins', () => {
    const b = block({ tests: [{ command: 'pnpm test', count: 3, record: RECORD }] });
    const e = evidence([LINT, TEST_FAILED], {
      testRecords: [{ record: RECORD, status: 'unreadable', source: 'artifact' }],
    });
    expect(ciFailures(b, e).state).toBe('not_declared');
  });
});

describe('failures in a declared junit record', () => {
  const recordEvidence = (failed: number) =>
    evidence([LINT, TEST_OK], {
      testRecords: [
        {
          record: RECORD,
          status: 'ok',
          runs: [{ runId: 500, runAttempt: 1, executed: 10, skipped: 0, failed }],
        },
      ],
    });

  it('a tests entry with count and no failures, its record showing 2 failed: not_declared', () => {
    const b = block({ tests: [{ command: 'pnpm test', count: 10, record: RECORD }] });
    expect(ciFailures(b, recordEvidence(2))).toEqual({
      state: 'not_declared',
      countedCheckRuns: 2,
      failures: [{ kind: 'test_record', record: RECORD, runId: 500, failed: 2, declared: false }],
    });
  });

  it('the same entry with failures: 2: declared', () => {
    const b = block({ tests: [{ command: 'pnpm test', count: 10, failures: 2, record: RECORD }] });
    expect(ciFailures(b, recordEvidence(2))).toMatchObject({
      state: 'declared',
      failures: [{ kind: 'test_record', runId: 500, failed: 2, declared: true }],
    });
  });

  it('a record showing 0 failed adds nothing', () => {
    const b = block({ tests: [{ command: 'pnpm test', count: 10, record: RECORD }] });
    expect(ciFailures(b, recordEvidence(0)).state).toBe('none');
  });
});

describe('runs not completed', () => {
  it('one in progress and none failed: unverifiable, checks_incomplete', () => {
    expect(ciFailures(block(), evidence([LINT, job(102, 'test', null, 'in_progress')]))).toEqual({
      state: 'unverifiable',
      reason: 'checks_incomplete',
      countedCheckRuns: 2,
      failures: [],
    });
  });

  it('one in progress and one failed, no checks declared: not_declared', () => {
    const e = evidence([job(101, 'lint', null, 'in_progress'), TEST_FAILED]);
    expect(ciFailures(block(), e).state).toBe('not_declared');
  });
});

describe("section 7.5's closed list of conclusions that do not fail", () => {
  it.each([
    'cancelled',
    'timed_out',
    'action_required',
    'startup_failure',
    'stale',
    'a_conclusion_no_spec_names',
  ])('%s is a failure', (conclusion) => {
    const found = ciFailures(block(), evidence([LINT, job(102, 'test', conclusion)]));
    expect(found.state).toBe('not_declared');
    expect(found.failures).toEqual([
      { kind: 'check_run', id: 102, name: 'test', conclusion, declared: false },
    ]);
  });

  it('a completed run with no conclusion is a failure', () => {
    const found = ciFailures(block(), evidence([LINT, job(102, 'test', null)]));
    expect(found.state).toBe('not_declared');
    expect(found.failures[0]).toMatchObject({ id: 102, conclusion: null });
  });

  it.each(['skipped', 'neutral'])('%s is not a failure', (conclusion) => {
    expect(ciFailures(block(), evidence([LINT, job(102, 'test', conclusion)])).state).toBe('none');
  });

  it('every run skipped: unverifiable, no_succeeded_check_runs', () => {
    const e = evidence([job(101, 'lint', 'skipped'), job(102, 'test', 'skipped')]);
    expect(ciFailures(block(), e)).toMatchObject({
      state: 'unverifiable',
      reason: 'no_succeeded_check_runs',
    });
  });
});

describe("the checker's own runs are not counted", () => {
  it('an excluded run that failed, and an earlier run of its identity that failed: none', () => {
    const app = (id: number, suite: number, conclusion: string): CheckRun => ({
      id,
      name: 'dunstan',
      status: 'completed',
      conclusion,
      checkSuiteId: suite,
      appSlug: 'dunstan-checker',
    });
    const e = evidence([LINT, TEST_OK, app(20, 7020, 'failure'), app(30, 7030, 'failure')]);
    if (e.checkRuns?.status === 'ok') e.checkRuns.excludedIds = [30];
    expect(ciFailures(block(), e)).toEqual({ state: 'none', countedCheckRuns: 2, failures: [] });
  });

  it('a workflow job run again: only its latest run counts', () => {
    const earlier = job(90, 'test', 'failure', 'completed', {
      workflowRunId: 400,
      checkSuiteId: 8000,
    });
    expect(ciFailures(block(), evidence([earlier, LINT, TEST_OK])).state).toBe('none');
  });
});
