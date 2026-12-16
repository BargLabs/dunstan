// Scanner findings (DRAFT D.15): one row per `scans[i]`, `count:/scans/<i>/findings`, decided from
// the recorded evidence only, and left out of the overall verdict.

import { describe, expect, it } from 'vitest';
import { checkScans, runChecks, verdictClaims } from './index.js';
import type { Block, Evidence, FileEntry, SarifRecord, ScanRun, ScanTool } from './types.js';

const HEAD = 'a11ce5e0c0ffee00d00dfeed0000111122223333';
const REPO = 'example-org/example-repo';
const SARIF: SarifRecord = {
  kind: 'sarif',
  workflow: '.github/workflows/zizmor.yml',
  job: 'zizmor',
  artifact: 'zizmor-sarif',
  path: 'results.sarif',
};

function tool(name: string, levels: Partial<ScanTool['byLevel']>): ScanTool {
  const byLevel = { error: 0, warning: 0, note: 0, none: 0, ...levels };
  return {
    name,
    version: '1.0.0',
    findings: byLevel.error + byLevel.warning + byLevel.note + byLevel.none,
    byLevel,
    ruleIds: [],
  };
}

const ZIZMOR_3 = tool('zizmor', { warning: 2, error: 1 });
const OSV_1 = tool('osv-scanner', { warning: 1 });

function run(runId: number, ...tools: ScanTool[]): ScanRun {
  return { runId, runAttempt: 1, tools };
}

function block(findings: number, extra: Partial<Block> = {}, toolName = 'zizmor'): Block {
  return {
    dunstan: '0.2-draft',
    headCommit: HEAD,
    filesChanged: ['src/a.ts'],
    scans: [{ tool: toolName, findings, record: SARIF }],
    ...extra,
  };
}

function evidence(
  runs: ScanRun[] | null,
  files: FileEntry[] = [{ path: 'src/a.ts', status: 'modified' }],
): Evidence {
  const e: Evidence = {
    pullRequest: {
      status: 'ok',
      number: 7,
      state: 'open',
      merged: false,
      mergedAt: null,
      headSha: HEAD,
      mergeSha: null,
      changedFiles: files.length,
    },
    files: { status: 'ok', complete: true, entries: files },
    sources: [],
  };
  if (runs !== null) e.scanRecords = [{ record: SARIF, status: 'ok', runs }];
  return e;
}

const row = (b: Block, e: Evidence) => {
  const rows = checkScans(b, e);
  expect(rows).toHaveLength(1);
  return rows[0];
};

describe('the count', () => {
  it('passes when the declared count is the record count', () => {
    expect(row(block(3), evidence([run(501, ZIZMOR_3)]))).toEqual({
      id: 'count:/scans/0/findings',
      check: 'count',
      field: '/scans/0/findings',
      declared: 3,
      observed: 3,
      verdict: 'pass',
    });
  });

  it.each([0, 4])('fails with count_mismatch when %i is declared against 3', (declared) => {
    expect(row(block(declared), evidence([run(501, ZIZMOR_3)]))).toEqual({
      id: 'count:/scans/0/findings',
      check: 'count',
      field: '/scans/0/findings',
      declared,
      observed: 3,
      verdict: 'fail',
      reason: 'count_mismatch',
    });
  });

  it('is unverifiable with scan_tool_not_in_record when the file holds another tool only', () => {
    expect(row(block(1), evidence([run(501, OSV_1)]))).toMatchObject({
      verdict: 'unverifiable',
      observed: null,
      reason: 'scan_tool_not_in_record',
    });
  });

  it('compares the tool name exactly, case sensitive', () => {
    expect(row(block(3, {}, 'Zizmor'), evidence([run(501, ZIZMOR_3)]))).toMatchObject({
      verdict: 'unverifiable',
      reason: 'scan_tool_not_in_record',
    });
  });

  it("counts the declared tool's run only, in a file that holds two tools", () => {
    expect(row(block(3), evidence([run(501, ZIZMOR_3, OSV_1)]))).toMatchObject({
      verdict: 'pass',
      observed: 3,
    });
    expect(row(block(1, {}, 'osv-scanner'), evidence([run(501, ZIZMOR_3, OSV_1)]))).toMatchObject({
      verdict: 'pass',
      observed: 1,
    });
  });

  it('sums the runs of one tool in one file', () => {
    expect(
      row(block(4), evidence([run(501, ZIZMOR_3, tool('zizmor', { note: 1 }))])),
    ).toMatchObject({ verdict: 'pass', observed: 4 });
  });
});

describe('the candidate runs, as section 7.5 reads a junit record', () => {
  it('no candidate run is record_not_found', () => {
    expect(row(block(0), evidence([]))).toMatchObject({
      verdict: 'unverifiable',
      reason: 'record_not_found',
    });
  });

  it('two candidate runs that agree give their count', () => {
    expect(row(block(3), evidence([run(501, ZIZMOR_3), run(502, ZIZMOR_3)]))).toMatchObject({
      verdict: 'pass',
    });
  });

  it('two candidate runs whose counts differ are record_ambiguous', () => {
    expect(
      row(block(3), evidence([run(501, ZIZMOR_3), run(502, tool('zizmor', { error: 1 }))])),
    ).toMatchObject({ verdict: 'unverifiable', reason: 'record_ambiguous' });
  });

  it('two candidate runs, one without the tool, are record_ambiguous', () => {
    expect(row(block(3), evidence([run(501, ZIZMOR_3), run(502, OSV_1)]))).toMatchObject({
      verdict: 'unverifiable',
      reason: 'record_ambiguous',
    });
  });

  it('an unreadable artifact keeps its read status', () => {
    const e = evidence(null);
    e.scanRecords = [{ record: SARIF, status: 'unreadable', source: 'artifact' }];
    expect(row(block(3), e)).toMatchObject({
      verdict: 'unverifiable',
      reason: 'source_unreadable:artifact',
    });
  });

  it('an absent section is evidence_field_unpopulated:scanRecords', () => {
    expect(row(block(3), evidence(null))).toMatchObject({
      verdict: 'unverifiable',
      reason: 'evidence_field_unpopulated:scanRecords',
    });
  });

  it('a pull request that changes the named workflow is record_producer_changed_by_pr', () => {
    const e = evidence(
      [run(501, ZIZMOR_3)],
      [
        { path: 'src/a.ts', status: 'modified' },
        { path: SARIF.workflow, status: 'modified' },
      ],
    );
    expect(row(block(3), e)).toMatchObject({
      verdict: 'unverifiable',
      reason: 'record_producer_changed_by_pr',
    });
  });
});

describe('records that hold no count', () => {
  it('a local record is local_run_not_in_record', () => {
    const b = block(0);
    b.scans = [{ tool: 'zizmor', findings: 0, record: { kind: 'local' } }];
    expect(row(b, evidence(null))).toMatchObject({
      verdict: 'unverifiable',
      observed: null,
      reason: 'local_run_not_in_record',
    });
  });

  it('any other kind is no_comparable_record_field', () => {
    const b = block(0);
    b.scans = [{ tool: 'zizmor', findings: 0, record: { kind: 'codeql', database: 'x' } }];
    expect(row(b, evidence(null))).toMatchObject({
      verdict: 'unverifiable',
      reason: 'no_comparable_record_field',
    });
  });
});

describe('the rows in the claims, and the verdict', () => {
  it('come after every 0.1 count row and before mergedAt, in block order', () => {
    const b = block(3, {
      checks: { total: 0 },
      mergedAt: '2026-10-01T00:00:00Z',
    });
    b.scans?.push({ tool: 'osv-scanner', findings: 1, record: SARIF });
    const e = evidence([run(501, ZIZMOR_3, OSV_1)]);
    e.checkRuns = { status: 'ok', commit: HEAD, excludedIds: [], runs: [] };
    expect(runChecks(b, e, REPO).map((c) => c.id)).toEqual([
      'head:/headCommit',
      'scope:/filesChanged/0',
      'count:/checks/total',
      'count:/scans/0/findings',
      'count:/scans/1/findings',
      'time:/mergedAt',
    ]);
  });

  it('a 0.1 block gives no scan row', () => {
    const b: Block = { dunstan: '0.1', headCommit: HEAD, filesChanged: ['src/a.ts'] };
    expect(checkScans(b, evidence([run(501, ZIZMOR_3)]))).toEqual([]);
  });

  it('a scan row never enters the verdict: a failing scan row leaves the rest to decide', () => {
    const claims = runChecks(block(0), evidence([run(501, ZIZMOR_3)]), REPO);
    expect(claims.find((c) => c.field === '/scans/0/findings')?.verdict).toBe('fail');
    expect(verdictClaims(claims).map((c) => c.id)).toEqual([
      'head:/headCommit',
      'scope:/filesChanged/0',
    ]);
  });
});
