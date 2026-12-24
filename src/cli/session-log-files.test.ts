// The pull request's file list with session logs and no block (DRAFT 0.2.0, spec D.17.10): read
// once, by the route a block reads it by, so a log's `file_written` claims are settled. A list that
// cannot be read, or is cut short, leaves those claims unverifiable and never makes a verdict pass.
// Without logs, and with a block, nothing about the read changes. Hand-made logs only
// (fixtures/session-logs/).

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  basePullRequest,
  fakeGitHub,
  HEAD,
  REPO,
  type Scenario,
} from '../__tests__/fake-github.js';
import type { DunstanRecord } from '../record/build.js';
import { validateDraftRecord } from '../spec/schema.js';
import { main } from './main.js';

const LOGS = fileURLToPath(new URL('../../fixtures/session-logs/', import.meta.url));
const ROOT = '/home/dev/example-repo';
const NO_BLOCK = 'I changed src/a.ts and all tests pass.';
const BLOCK = { dunstan: '0.1', headCommit: HEAD, filesChanged: ['src/a.ts'] };
const WITH_BLOCK = `Done.\n\n\`\`\`dunstan-handback\n${JSON.stringify(BLOCK)}\n\`\`\`\n`;
const FILES_PATH = `/repos/${REPO}/pulls/7/files`;

interface Run {
  code: number;
  record: DunstanRecord;
  verified: number;
  fileReads: number;
}

async function check(body: string, logs: string[], extra: Partial<Scenario> = {}): Promise<Run> {
  const dir = mkdtempSync(join(tmpdir(), 'dunstan-d1710-'));
  try {
    const out = join(dir, 'r.json');
    const fake = fakeGitHub({
      pr: basePullRequest({ body, changed_files: 1 }),
      files: [{ filename: 'src/a.ts', status: 'modified' }],
      ...extra,
    });
    const io = {
      out: () => {},
      err: () => {},
      env: { GITHUB_TOKEN: 'test-token' },
      artifact: import.meta.url,
      fetch: fake.fetch,
      readStdin: () => new Uint8Array(),
    };
    const flags =
      logs.length === 0
        ? []
        : [...logs.flatMap((n) => ['--session-log', join(LOGS, n)]), '--session-log-root', ROOT];
    const code = await main(
      ['check', '--repo', REPO, '--pr', '7', '--report-pr-body', '--out', out, ...flags],
      io,
    );
    const record = JSON.parse(readFileSync(out, 'utf8')) as DunstanRecord;
    const verified = await main(['verify', out], io);
    const fileReads = fake.requests.filter((r) => r.includes(FILES_PATH)).length;
    return { code, record, verified, fileReads };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const writes = (r: Run) =>
  (r.record.predicate.observedClaims ?? [])
    .filter((c) => c.kind === 'file_written')
    .map((c) => [c.value, c.verdict, c.reason]);
const member = (r: Run) =>
  (r.record.predicate as unknown as { sessionLogVerdict?: unknown }).sessionLogVerdict;

describe('no block and session logs: the file list is read once', () => {
  it('read once, recorded, and each write settled against it', async () => {
    const r = await check(NO_BLOCK, ['cursor-commands.json']);
    expect(r.fileReads).toBe(1);
    expect(r.record.predicate.evidence.files).toEqual({
      status: 'ok',
      complete: true,
      entries: [{ path: 'src/a.ts', status: 'modified' }],
    });
    expect(writes(r)).toEqual([
      ['src/a.ts', 'pass', undefined],
      [null, 'unverifiable', 'path_unmapped'],
    ]);
    // A write in the pull request does not make the verdict pass: the head is not in the logs.
    expect(member(r)).toEqual({ verdict: 'unverifiable', reasons: ['head_not_in_session_logs'] });
    expect(validateDraftRecord(r.record)).toEqual([]);
    expect(r.verified).toBe(0);
  });

  it('nothing else a block needs is read', async () => {
    const fake = { closing: [], checkRuns: [] };
    const r = await check(NO_BLOCK, ['cursor-commands.json'], fake);
    const evidence = Object.keys(r.record.predicate.evidence).sort();
    expect(evidence).toEqual(['files', 'pullRequest', 'sessionLogs', 'sources']);
  });

  it('a list cut short: the write it lacks is unverifiable, file_list_truncated, and the verdict is not pass', async () => {
    const r = await check(NO_BLOCK, ['cursor-commands.json'], {
      pr: basePullRequest({ body: NO_BLOCK, changed_files: 5 }),
      files: [{ filename: 'src/other.ts', status: 'modified' }],
    });
    expect(r.record.predicate.evidence.files).toMatchObject({ status: 'ok', complete: false });
    expect(writes(r)).toEqual([
      ['src/a.ts', 'unverifiable', 'file_list_truncated'],
      [null, 'unverifiable', 'path_unmapped'],
    ]);
    expect(member(r)).toEqual({ verdict: 'unverifiable', reasons: ['head_not_in_session_logs'] });
    expect(r.record.predicate.verdict).toBe('unverifiable');
    expect(r.verified).toBe(0);
  });

  it('a list that cannot be read: each write unverifiable, source_unreadable, and the verdict is not pass', async () => {
    const r = await check(NO_BLOCK, ['cursor-commands.json'], {
      flaky: { [FILES_PATH]: [404] },
    });
    expect(r.record.predicate.evidence.files).toEqual({
      status: 'unreadable',
      source: 'pull_request_files',
    });
    expect(writes(r)).toEqual([
      ['src/a.ts', 'unverifiable', 'source_unreadable:pull_request_files'],
      [null, 'unverifiable', 'path_unmapped'],
    ]);
    expect(member(r)).toEqual({ verdict: 'unverifiable', reasons: ['head_not_in_session_logs'] });
    expect(r.record.predicate.verdict).toBe('unverifiable');
    expect(r.verified).toBe(0);
  });
});

describe('outside it, the read is as it was', () => {
  it('no block and no logs: the file list is not read', async () => {
    const r = await check(NO_BLOCK, []);
    expect(r.fileReads).toBe(0);
    expect(r.record.predicate.evidence.files).toBeUndefined();
  });

  it('a block and logs: read once, for the block', async () => {
    const withLogs = await check(WITH_BLOCK, ['cursor-commands.json']);
    const without = await check(WITH_BLOCK, []);
    expect(withLogs.fileReads).toBe(1);
    expect(without.fileReads).toBe(1);
    expect(withLogs.record.predicate.evidence.files).toEqual(
      without.record.predicate.evidence.files,
    );
    expect(withLogs.record.predicate.claims).toEqual(without.record.predicate.claims);
    expect(withLogs.record.predicate.verdict).toBe(without.record.predicate.verdict);
  });
});

describe('offline verify recomputes the observed claims with and without a file list', () => {
  it('with a file list: a write changed from pass to unverifiable is caught', async () => {
    const r = await check(NO_BLOCK, ['no-block-head.json']);
    expect(r.record.predicate.evidence.files).toMatchObject({ status: 'ok' });
    expect(r.verified).toBe(0);
    const dir = mkdtempSync(join(tmpdir(), 'dunstan-d1710-verify-'));
    try {
      const forged = structuredClone(r.record);
      const claim = forged.predicate.observedClaims?.find((c) => c.kind === 'file_written');
      if (claim === undefined) throw new Error('no file_written claim');
      Object.assign(claim, { verdict: 'unverifiable', reason: 'evidence_field_unpopulated:files' });
      const file = join(dir, 'forged.json');
      const { writeFileSync } = await import('node:fs');
      const { serializeRecord } = await import('../record/build.js');
      writeFileSync(file, serializeRecord(forged));
      const sink = { text: '' };
      const io = {
        out: (t: string) => {
          sink.text += t;
        },
        err: (t: string) => {
          sink.text += t;
        },
        env: {},
        artifact: import.meta.url,
        readStdin: () => new Uint8Array(),
      };
      expect(await main(['verify', file], io)).toBe(1);
      expect(sink.text).toContain('observedClaims');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('without a file list (a record from before D.17.10): still verifies', async () => {
    const r = await check(NO_BLOCK, ['no-block-head.json']);
    const p = r.record.predicate;
    const evidence = structuredClone(p.evidence);
    delete (evidence as { files?: unknown }).files;
    const { buildRecord, serializeRecord } = await import('../record/build.js');
    const { verifyRecord } = await import('../record/verify.js');
    const old = buildRecord({
      checker: p.checker,
      report: p.report,
      block: p.block,
      repository: REPO,
      evidence,
      rerun: p.rerun,
    });
    expect(
      old.predicate.observedClaims?.filter((c) => c.kind === 'file_written').map((c) => c.reason),
    ).toEqual(['evidence_field_unpopulated:files', 'evidence_field_unpopulated:files']);
    expect(verifyRecord(JSON.parse(serializeRecord(old)))).toMatchObject({
      ok: true,
      problems: [],
    });
  });
});
