// Scanner findings end to end (DRAFT D.15): a DRAFT block (`"dunstan": "0.2-draft"`) read only when
// the checker is asked to (`draftBlocks`), its SARIF artifact read from CI as a junit record's is,
// the record written to DRAFT 0.2.0, recomputed by offline verify, and printed. Nothing a SARIF
// result says about the repository's files reaches the record, the printed output or the advisory.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  basePullRequest,
  fakeGitHub,
  HEAD,
  makeZip,
  REPO,
  type Scenario,
} from '../__tests__/fake-github.js';
import { renderRecord } from '../cli/output.js';
import { GitHubClient } from '../evidence/http.js';
import type { DunstanRecord } from '../record/build.js';
import { CHECKER_NAME, CHECKER_VERSION } from '../record/checker.js';
import { verifyRecord } from '../record/verify.js';
import { DRAFT_PREDICATE_TYPE, PREDICATE_TYPE } from '../spec/constants.js';
import { readBlockContent } from '../spec/extract.js';
import { validateDraftRecord } from '../spec/schema.js';
import { checkPullRequest, githubReaders } from './check-pull-request.js';

const CANARY = 'DUNSTAN-CANARY-7f3a9c';
const sarif = (name: string) =>
  readFileSync(new URL(`../../test/sarif/${name}`, import.meta.url), 'utf8');

const SARIF_RECORD = {
  kind: 'sarif',
  workflow: '.github/workflows/zizmor.yml',
  job: 'zizmor',
  artifact: 'zizmor-sarif',
  path: 'results.sarif',
};

function draftBlock(findings: number, record: unknown = SARIF_RECORD, tool = 'zizmor') {
  return {
    dunstan: '0.2-draft',
    headCommit: HEAD,
    filesChanged: ['src/a.ts'],
    scans: [{ tool, findings, record }],
  };
}

const report = (block: unknown) =>
  `Done; zizmor reports nothing.\n\n\`\`\`dunstan-handback\n${JSON.stringify(block)}\n\`\`\`\n`;

function scenario(file: string | null = sarif('zizmor.sarif')): Scenario {
  return {
    pr: basePullRequest({ changed_files: 1 }),
    files: [{ filename: 'src/a.ts', status: 'modified' }],
    workflowRuns: [
      {
        id: 601,
        check_suite_id: 6010,
        run_attempt: 1,
        event: 'pull_request',
        path: '.github/workflows/zizmor.yml',
        head_sha: HEAD,
      },
    ],
    jobs: { 601: ['zizmor'] },
    artifacts: file === null ? {} : { 601: [{ id: 9601, name: 'zizmor-sarif', expired: false }] },
    zips: file === null ? {} : { 9601: makeZip({ 'results.sarif': file }) },
  };
}

async function check(
  block: unknown,
  s: Scenario = scenario(),
  options: { draftBlocks?: boolean; advisory?: boolean } = { draftBlocks: true },
): Promise<{ record: DunstanRecord; requests: string[] }> {
  const fake = fakeGitHub(s);
  const client = new GitHubClient({
    token: 't',
    fetch: fake.fetch,
    sleep: async () => {},
    now: () => new Date('2026-10-04T12:00:00Z'),
  });
  const record = await checkPullRequest({
    readers: githubReaders(client),
    repository: REPO,
    number: 7,
    report: async () => ({
      bytes: new TextEncoder().encode(report(block)),
      source: { kind: 'file', locator: 'report.md' },
    }),
    checker: { name: CHECKER_NAME, version: CHECKER_VERSION, digest: { sha256: '0'.repeat(64) } },
    recordFile: 'record.json',
    ...options,
  });
  return { record, requests: fake.requests };
}

const scanRow = (record: DunstanRecord) =>
  record.predicate.claims.find((c) => c.field === '/scans/0/findings');

describe('the DRAFT block', () => {
  it('a 0.1 block with scans is invalid, with or without the DRAFT reading', () => {
    const block = JSON.stringify({ ...draftBlock(3), dunstan: '0.1' });
    for (const draftBlocks of [false, true]) {
      const read = readBlockContent(block, { draftBlocks });
      expect(read.status).toBe('invalid');
      if (read.status === 'invalid') {
        expect(read.errors[0]?.code).toBe('schema_violation');
      }
    }
  });

  it('a DRAFT block is invalid unless the checker is asked to read DRAFT blocks', () => {
    expect(readBlockContent(JSON.stringify(draftBlock(3))).status).toBe('invalid');
    expect(readBlockContent(JSON.stringify(draftBlock(3)), { draftBlocks: true }).status).toBe(
      'found',
    );
  });

  it('a DRAFT block without scans, or with an extra member, is invalid', () => {
    const { scans: _, ...noScans } = draftBlock(3);
    expect(readBlockContent(JSON.stringify(noScans), { draftBlocks: true }).status).toBe('invalid');
    const extra = {
      ...draftBlock(3),
      scans: [{ tool: 'zizmor', findings: 3, record: { kind: 'local', x: 1 } }],
    };
    expect(readBlockContent(JSON.stringify(extra), { draftBlocks: true }).status).toBe('invalid');
    const negative = draftBlock(-1);
    expect(readBlockContent(JSON.stringify(negative), { draftBlocks: true }).status).toBe(
      'invalid',
    );
    const emptyTool = draftBlock(0, SARIF_RECORD, '');
    expect(readBlockContent(JSON.stringify(emptyTool), { draftBlocks: true }).status).toBe(
      'invalid',
    );
  });

  it('without the DRAFT reading, a DRAFT block reads nothing and writes a 0.1 record', async () => {
    const { record, requests } = await check(draftBlock(3), scenario(), {});
    expect(record.predicateType).toBe(PREDICATE_TYPE);
    expect(record.predicate.block.status).toBe('invalid');
    expect(requests.some((r) => r.includes('/actions/'))).toBe(false);
  });
});

describe('the record', () => {
  it('reads the SARIF artifact and passes a true count, in a DRAFT record that verifies', async () => {
    const { record, requests } = await check(draftBlock(3));
    expect(record.predicateType).toBe(DRAFT_PREDICATE_TYPE);
    expect(record.predicate.spec).toBe('0.2.0-draft');
    expect(validateDraftRecord(record)).toEqual([]);
    expect(requests).toContain(`GET /repos/${REPO}/actions/artifacts/9601/zip`);
    expect(record.predicate.evidence.scanRecords).toEqual([
      {
        record: SARIF_RECORD,
        status: 'ok',
        runs: [
          {
            runId: 601,
            runAttempt: 1,
            tools: [
              {
                name: 'zizmor',
                version: '0.0.0-handwritten',
                findings: 3,
                byLevel: { error: 1, warning: 2, note: 0, none: 0 },
                ruleIds: [
                  { ruleId: 'template-injection', count: 1 },
                  { ruleId: 'unpinned-uses', count: 2 },
                ],
              },
            ],
          },
        ],
      },
    ]);
    expect(scanRow(record)).toMatchObject({ verdict: 'pass', declared: 3, observed: 3 });
    expect(record.predicate.verdict).toBe('pass');
    expect(verifyRecord(record)).toMatchObject({ ok: true, problems: [] });
  });

  it('a false count fails its row, and the verdict is the 0.1 rows only', async () => {
    const { record } = await check(draftBlock(0));
    expect(scanRow(record)).toMatchObject({ verdict: 'fail', reason: 'count_mismatch' });
    expect(record.predicate.verdict).toBe('pass');
    expect(verifyRecord(record).ok).toBe(true);
  });

  it('offline verify recomputes the scan rows and refuses one changed by hand', async () => {
    const { record } = await check(draftBlock(0));
    const tampered = structuredClone(record);
    const row = scanRow(tampered);
    if (row === undefined) throw new Error('no scan row');
    row.verdict = 'pass';
    delete row.reason;
    const result = verifyRecord(tampered);
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => p.member)).toContain(
      `/predicate/claims/${tampered.predicate.claims.indexOf(row)}`,
    );
  });

  it('offline verify recomputes from the recorded evidence: an edited count fails it', async () => {
    const { record } = await check(draftBlock(3));
    const tampered = structuredClone(record);
    const entry = tampered.predicate.evidence.scanRecords?.[0];
    if (entry?.status !== 'ok' || entry.runs[0]?.tools[0] === undefined) throw new Error('no run');
    entry.runs[0].tools[0].findings = 2;
    expect(verifyRecord(tampered).ok).toBe(false);
  });

  it('no run of the named workflow at the head is record_not_found', async () => {
    const s = scenario();
    s.workflowRuns = [];
    const { record } = await check(draftBlock(0), s);
    expect(scanRow(record)).toMatchObject({ verdict: 'unverifiable', reason: 'record_not_found' });
    expect(verifyRecord(record).ok).toBe(true);
  });

  it('a file from another tool is scan_tool_not_in_record', async () => {
    const { record } = await check(draftBlock(1), scenario(sarif('osv-scanner.sarif')));
    expect(scanRow(record)).toMatchObject({
      verdict: 'unverifiable',
      reason: 'scan_tool_not_in_record',
    });
    expect(validateDraftRecord(record)).toEqual([]);
    const text = renderRecord(record, { hasToken: true, caller: 'cli' });
    expect(text).toContain(
      'zizmor: declared 1 findings; the file holds no run of zizmor, only osv-scanner',
    );
  });

  it.each([
    ['a JUnit file', '<testsuites><testsuite><testcase name="a"/></testsuite></testsuites>'],
    ['an empty file', ''],
    ['invalid JSON', '{"version":'],
    ['SARIF 2.0.0', JSON.stringify({ version: '2.0.0', runs: [] })],
    ['runs not an array', JSON.stringify({ version: '2.1.0', runs: 'x' })],
  ])('%s in the artifact is source_unreadable:artifact', async (_, file) => {
    const { record } = await check(draftBlock(0), scenario(file));
    expect(scanRow(record)).toMatchObject({
      verdict: 'unverifiable',
      reason: 'source_unreadable:artifact',
    });
    expect(record.predicate.evidence.sources.some((s) => s.error === 'parse')).toBe(true);
  });

  it('a local record reads nothing and is local_run_not_in_record', async () => {
    const { record, requests } = await check(draftBlock(0, { kind: 'local' }));
    expect(scanRow(record)).toMatchObject({
      verdict: 'unverifiable',
      reason: 'local_run_not_in_record',
    });
    expect(record.predicate.evidence.scanRecords).toBeUndefined();
    expect(requests.some((r) => r.includes('/actions/'))).toBe(false);
  });
});

describe('metadata, not source', () => {
  it('no SARIF message, location, snippet, fingerprint or rule text reaches the record, the output or the advisory', async () => {
    for (const declared of [3, 0]) {
      const { record } = await check(draftBlock(declared), scenario(), {
        draftBlocks: true,
        advisory: true,
      });
      expect(record.predicate.advisory).toBeDefined();
      expect(JSON.stringify(record)).not.toContain(CANARY);
      const printed = renderRecord(record, { hasToken: true, caller: 'cli' });
      expect(printed).not.toContain(CANARY);
      expect(printed).not.toContain('.github/workflows/DUNSTAN');
    }
  });
});

describe('what a person reads', () => {
  it('names the tool, the declared and the recorded count with its levels, and a remedy', async () => {
    const { record } = await check(draftBlock(0));
    const text = renderRecord(record, { hasToken: true, caller: 'cli' });
    expect(text).toContain('zizmor: declared 0 findings; the record holds 3 (1 error, 2 warning)');
    expect(text).toContain('rules: template-injection (1), unpinned-uses (2)');
    expect(text).toMatch(/remedy: .*declare the count the record holds, or fix the findings/);
    expect(text).toContain('DRAFT');
  });

  it('a missing record says to upload the SARIF as an artifact and name it in the block', async () => {
    const s = scenario();
    s.workflowRuns = [];
    const { record } = await check(draftBlock(0), s);
    const text = renderRecord(record, { hasToken: true, caller: 'cli' });
    expect(text).toMatch(/remedy: .*SARIF.*artifact.*name it in the block/);
  });
});
