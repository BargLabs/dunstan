// CI failures the block does not declare (DRAFT 0.2.0, spec D.19) through `dunstan check
// --ci-failures`: the check runs at the head are read even when the block declares no `checks`, once
// per head; the finding is recorded in `predicate.ciFailures` of a DRAFT record that verifies
// offline and validates against the DRAFT schema; the verdict, the exit code and every claim row are
// those of the same check without the flag; and one line is printed after the verdict as context,
// never as part of it. Without the flag nothing new is read, recorded or printed.
//
// DUNSTAN_CI_FAILURES_OUT=<file> also writes what the CLI printed for the undeclared-failure and the
// unreadable fixtures.

import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  basePullRequest,
  fakeGitHub,
  HEAD,
  junitXml,
  makeZip,
  REPO,
  type Scenario,
} from '../__tests__/fake-github.js';
import { GitHubClient } from '../evidence/http.js';
import { checkPullRequest, githubReaders } from '../pipeline/check-pull-request.js';
import { type DunstanRecord, serializeRecord } from '../record/build.js';
import { checkerIdentity } from '../record/checker.js';
import { verifyRecord } from '../record/verify.js';
import { DRAFT_PREDICATE_TYPE, PREDICATE_TYPE } from '../spec/constants.js';
import { validateDraftRecord, validateRecord } from '../spec/schema.js';
import { main, USAGE } from './main.js';

const H12 = HEAD.slice(0, 12);
const WORKFLOW = '.github/workflows/ci.yml';
const RUN_ID = 500;
const ARTIFACT_ID = 600;
const RECORD = {
  kind: 'junit',
  workflow: WORKFLOW,
  job: 'test',
  artifact: 'junit-report',
  path: 'reports/junit.xml',
};

const FILES = [
  { filename: 'src/a.ts', status: 'modified' },
  { filename: 'src/b.ts', status: 'modified' },
];

const body = (extra: Record<string, unknown> = {}) => {
  const block = {
    dunstan: '0.1',
    headCommit: HEAD,
    filesChanged: FILES.map((f) => f.filename),
    ...extra,
  };
  return `All green.\n\n\`\`\`dunstan-handback\n${JSON.stringify(block)}\n\`\`\`\n`;
};

const checkRun = (id: number, name: string, conclusion: string | null, status = 'completed') => ({
  id,
  name,
  status,
  conclusion,
  check_suite: { id: 9000 },
  app: { slug: 'github-actions' },
});

const scenario = (extra: Partial<Scenario> = {}, blockExtra = {}): Scenario => ({
  pr: basePullRequest({ body: body(blockExtra), changed_files: FILES.length }),
  files: FILES,
  checkRuns: [checkRun(101, 'lint', 'success'), checkRun(102, 'test', 'failure')],
  workflowRuns: [
    {
      id: RUN_ID,
      check_suite_id: 9000,
      run_attempt: 1,
      name: 'CI',
      event: 'pull_request',
      path: WORKFLOW,
      head_sha: HEAD,
    },
  ],
  jobs: { [RUN_ID]: ['test'] },
  artifacts: { [RUN_ID]: [{ id: ARTIFACT_ID, name: RECORD.artifact, expired: false }] },
  zips: { [ARTIFACT_ID]: makeZip({ [RECORD.path]: junitXml(['pass', 'pass', 'fail', 'fail']) }) },
  ...extra,
});

async function check(flags: string[], s: Scenario = scenario()) {
  const dir = mkdtempSync(join(tmpdir(), 'dunstan-d19-'));
  try {
    const out = join(dir, 'r.json');
    let text = '';
    const fake = fakeGitHub(s);
    const io = {
      out: (t: string) => {
        text += t;
      },
      err: (t: string) => {
        text += t;
      },
      env: { GITHUB_TOKEN: 'test-token' },
      artifact: import.meta.url,
      fetch: fake.fetch,
      readStdin: () => new Uint8Array(),
    };
    const code = await main(
      ['check', '--repo', REPO, '--pr', '7', '--report-pr-body', '--out', out, ...flags],
      io,
    );
    if (code === 3) return { code, text, record: undefined, verified: undefined, fake };
    const record = JSON.parse(readFileSync(out, 'utf8')) as DunstanRecord;
    const verified = await main(['verify', out], { ...io, out: () => {}, err: () => {} });
    return { code, text, record, verified, fake };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const checkRunReads = (requests: string[]) => requests.filter((r) => r.includes('/check-runs'));

function keep(label: string, text: string) {
  const out = process.env.DUNSTAN_CI_FAILURES_OUT;
  if (out !== undefined && out !== '') appendFileSync(out, `--- ${label}\n${text}\n`);
}

const NOT_DECLARED = `CI failure not mentioned in the handback block: 1 failing check run(s) at ${H12}: test (failure); the block declares no checks. Not part of the verdict; the report's prose is not read.`;

describe('dunstan check --ci-failures', () => {
  it('is off by default: no check-runs read, no member, a 0.1 record and no line', async () => {
    const r = await check([]);
    expect(checkRunReads(r.fake.requests)).toEqual([]);
    expect(r.record?.predicateType).toBe(PREDICATE_TYPE);
    expect(r.record?.predicate).not.toHaveProperty('ciFailures');
    expect(r.record?.predicate.evidence).not.toHaveProperty('checkRuns');
    expect(validateRecord(r.record)).toEqual([]);
    expect(r.text).not.toContain('CI failure');
  });

  it('a block silent about a failed run: not_declared, printed after the verdict, verdict unchanged', async () => {
    const off = await check([]);
    const on = await check(['--ci-failures']);
    keep('undeclared failure', on.text);
    expect(on.code).toBe(off.code);
    expect(on.verified).toBe(0);
    expect(on.record?.predicateType).toBe(DRAFT_PREDICATE_TYPE);
    expect(validateDraftRecord(on.record)).toEqual([]);
    const p = on.record?.predicate;
    expect(p?.ciFailures).toEqual({
      state: 'not_declared',
      countedCheckRuns: 2,
      failures: [
        { kind: 'check_run', id: 102, name: 'test', conclusion: 'failure', declared: false },
      ],
    });
    expect(p?.claims).toEqual(off.record?.predicate.claims);
    expect(p?.verdict).toBe(off.record?.predicate.verdict);
    expect(p?.digests.claims).toBe(off.record?.predicate.digests.claims);
    expect(p?.evidence.checkRuns?.status).toBe('ok');
    expect(on.text).toContain(`\n${NOT_DECLARED}\n`);
    expect(on.text.indexOf('verdict: ')).toBeLessThan(on.text.indexOf(NOT_DECLARED));
    expect(on.text).toContain('Not part of the verdict');
  });

  it('control characters in a check run name or conclusion are printed escaped, never raw', async () => {
    const on = await check(
      ['--ci-failures'],
      scenario({ checkRuns: [checkRun(102, 'te\u001b[2Jst\nverdict: pass', 'fail\u0007ure')] }),
    );
    const line = on.text.split('\n').find((l) => l.startsWith('CI failure not mentioned'));
    expect(line).toContain('Not part of the verdict');
    expect(line).toContain('[2Jst');
    expect(line).toContain('verdict: pass (fail');
    expect(on.text).not.toContain('\u001b');
    expect(on.text).not.toContain('\u0007');
    expect(on.text.split('\n').filter((l) => l.startsWith('verdict: '))).toHaveLength(1);
  });

  it('check runs unreadable: unverifiable, printed with its reason', async () => {
    const on = await check(['--ci-failures'], scenario({ checkRunsStatus: 422 }));
    keep('check runs unreadable', on.text);
    expect(on.record?.predicate.ciFailures).toMatchObject({
      state: 'unverifiable',
      reason: 'source_unreadable:check_runs',
    });
    expect(on.text).toContain('\nCI failures: unverifiable (source_unreadable:check_runs).\n');
    expect(on.verified).toBe(0);
  });

  it('the workflow runs listing unreadable: unverifiable with source_unreadable:workflow_runs', async () => {
    const on = await check(['--ci-failures'], scenario({ workflowRunsStatus: 422 }));
    expect(on.record?.predicate.ciFailures).toMatchObject({
      state: 'unverifiable',
      reason: 'source_unreadable:workflow_runs',
    });
    expect(on.text).toContain('\nCI failures: unverifiable (source_unreadable:workflow_runs).\n');
  });

  it('every run success: none, with the counted runs', async () => {
    const on = await check(
      ['--ci-failures'],
      scenario({ checkRuns: [checkRun(101, 'lint', 'success'), checkRun(102, 'test', 'success')] }),
    );
    expect(on.record?.predicate.ciFailures?.state).toBe('none');
    expect(on.text).toContain(
      `\nCI failures: none at ${H12} (2 counted check runs, all completed).\n`,
    );
  });

  it('a declared failure: declared, and the check runs are read once for the head', async () => {
    const on = await check(['--ci-failures'], scenario({}, { checks: { noneFailed: false } }));
    expect(on.record?.predicate.ciFailures?.state).toBe('declared');
    expect(on.text).toContain(
      '\nCI failures: declared in the handback block (the checks and tests rows settle them).\n',
    );
    expect(checkRunReads(on.fake.requests)).toHaveLength(1);
  });

  it('a record whose failures the tests entry does not declare: its own line', async () => {
    const on = await check(
      ['--ci-failures'],
      scenario(
        { checkRuns: [checkRun(101, 'lint', 'success'), checkRun(102, 'test', 'success')] },
        { tests: [{ command: 'pnpm test', count: 4, record: RECORD }] },
      ),
    );
    expect(on.record?.predicate.ciFailures).toMatchObject({
      state: 'not_declared',
      failures: [{ kind: 'test_record', runId: RUN_ID, failed: 2, declared: false }],
    });
    expect(on.text).toContain(
      `\nCI failure not mentioned in the handback block: record ${WORKFLOW} / test / junit-report / reports/junit.xml, run ${RUN_ID}: 2 failed; its tests entry declares no failures. Not part of the verdict.\n`,
    );
  });

  it('reads nothing for a report with no block', async () => {
    const on = await check(
      ['--ci-failures'],
      scenario({ pr: basePullRequest({ body: 'no block', changed_files: 2 }) }),
    );
    expect(checkRunReads(on.fake.requests)).toEqual([]);
    expect(on.record?.predicate).not.toHaveProperty('ciFailures');
    expect(on.record?.predicateType).toBe(PREDICATE_TYPE);
  });

  it('is refused for a GitLab merge request', async () => {
    const r = await check(['--ci-failures', '--gitlab-project', 'g/p', '--mr', '1']);
    expect(r.code).toBe(3);
    expect(r.text).toMatch(/a GitLab merge request is checked without .*--ci-failures/);
  });

  it('is in the usage text', () => {
    expect(USAGE).toContain('[--ci-failures]');
    expect(USAGE).toContain('--ci-failures also reads');
  });
});

describe('offline verify of a record with the finding', () => {
  it('verifies as written, and refuses the finding or its digest edited by hand', async () => {
    const on = await check(['--ci-failures']);
    const record = on.record as DunstanRecord;
    expect(verifyRecord(structuredClone(record)).problems).toEqual([]);

    const edited = structuredClone(record);
    (edited.predicate.ciFailures as { state: string }).state = 'none';
    expect(verifyRecord(edited).problems.map((p) => p.member)).toContain('/predicate/ciFailures');

    const digest = structuredClone(record);
    digest.predicate.digests.ciFailures = '0'.repeat(64);
    expect(verifyRecord(digest).problems.map((p) => p.member)).toContain(
      '/predicate/digests/ciFailures',
    );

    const dropped = structuredClone(record);
    delete dropped.predicate.digests.ciFailures;
    expect(verifyRecord(dropped).ok).toBe(false);
  });
});

describe('without --ci-failures, the record main writes', () => {
  const client = (fetchFn: typeof fetch) =>
    new GitHubClient({
      token: 't',
      fetch: fetchFn,
      sleep: async () => {},
      now: () => new Date('2026-12-23T09:00:00Z'),
      warn: () => {},
    });
  const run = async (ciFailures?: boolean) => {
    const fake = fakeGitHub(scenario());
    const record = await checkPullRequest({
      readers: githubReaders(client(fake.fetch)),
      repository: REPO,
      number: 7,
      report: async (pr) => ({
        bytes: new TextEncoder().encode(pr.body ?? ''),
        source: { kind: 'pr-body', locator: `GET /repos/${REPO}/pulls/7#body` },
      }),
      checker: checkerIdentity(import.meta.url),
      recordFile: 'record.json',
      ...(ciFailures === undefined ? {} : { ciFailures }),
    });
    return { record, requests: fake.requests };
  };

  it('is byte-identical with the option off, with the same requests', async () => {
    const plain = await run();
    const off = await run(false);
    expect(serializeRecord(off.record)).toBe(serializeRecord(plain.record));
    expect(off.requests).toEqual(plain.requests);
    expect(plain.record.predicateType).toBe(PREDICATE_TYPE);
  });

  it('with it, differs only in checkRuns and its sources, the finding, the DRAFT marker and the digests', async () => {
    const plain = await run();
    const on = await run(true);
    const stripped = structuredClone(on.record);
    delete stripped.predicate.evidence.checkRuns;
    stripped.predicate.evidence.sources = stripped.predicate.evidence.sources.filter(
      (s) => s.kind !== 'check_runs' && s.kind !== 'workflow_runs',
    );
    delete stripped.predicate.ciFailures;
    delete stripped.predicate.digests.ciFailures;
    stripped.predicateType = plain.record.predicateType;
    stripped.predicate.spec = plain.record.predicate.spec;
    stripped.predicate.digests.evidence = plain.record.predicate.digests.evidence;
    expect(stripped).toEqual(plain.record);
  });
});
