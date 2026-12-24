// A pull request with session logs and no block (DRAFT 0.2.0, spec D.17.9) through `dunstan check
// --session-log`: the verdict comes from the logs. It fails when a log names a 40-hex commit that a
// fully read commit list lacks, passes when the head is among the logs' 40-hex commits, and is
// otherwise unverifiable with the reasons. `predicate.sessionLogVerdict` and its digest are written
// only then; a record with a block, a record whose logs no adapter read and every record without
// --session-log are as they were. Offline verify recomputes the member. Hand-made logs only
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
import { titleFor } from '../action/outcome.js';
import { type DunstanRecord, serializeRecord } from '../record/build.js';
import { verifyRecord } from '../record/verify.js';
import { canonicalize, sha256Hex } from '../spec/jcs.js';
import type { JsonValue } from '../spec/json.js';
import { validateDraftRecord } from '../spec/schema.js';
import { main } from './main.js';

const LOGS = fileURLToPath(new URL('../../fixtures/session-logs/', import.meta.url));
const ROOT = '/home/dev/example-repo';
const OTHER = 'b0b0b0b0c0ffee00d00dfeed0000111122223333';
const NO_BLOCK = 'I changed src/a.ts and all tests pass.';
const FILES = [{ filename: 'src/a.ts', status: 'modified' }];
const BLOCK = { dunstan: '0.1', headCommit: HEAD, filesChanged: ['src/a.ts'] };
const WITH_BLOCK = `Done.\n\n\`\`\`dunstan-handback\n${JSON.stringify(BLOCK)}\n\`\`\`\n`;

interface SessionLogVerdict {
  verdict: string;
  reasons: string[];
}

interface Run {
  code: number;
  text: string;
  record: DunstanRecord;
  verified: number;
}

async function check(body: string, flags: string[], extra: Partial<Scenario> = {}): Promise<Run> {
  const dir = mkdtempSync(join(tmpdir(), 'dunstan-d179-'));
  try {
    const out = join(dir, 'r.json');
    const sink = { text: '' };
    const fake = fakeGitHub({
      pr: basePullRequest({ body, changed_files: FILES.length }),
      files: FILES,
      ...extra,
    });
    const io = {
      out: (t: string) => {
        sink.text += t;
      },
      err: (t: string) => {
        sink.text += t;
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
    const record = JSON.parse(readFileSync(out, 'utf8')) as DunstanRecord;
    const verified = await main(['verify', out], { ...io, out: () => {}, err: () => {} });
    return { code, text: sink.text, record, verified };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const logArgs = (...names: string[]) => [
  ...names.flatMap((n) => ['--session-log', join(LOGS, n)]),
  '--session-log-root',
  ROOT,
];

const member = (r: Run) =>
  (r.record.predicate as unknown as { sessionLogVerdict?: SessionLogVerdict }).sessionLogVerdict;
const memberDigest = (r: Run) =>
  (r.record.predicate.digests as unknown as { sessionLogVerdict?: string }).sessionLogVerdict;

function expectMember(r: Run, verdict: string, reasons: string[]) {
  expect(member(r)).toEqual({ verdict, reasons });
  expect(r.record.predicate.verdict).toBe(verdict);
  expect(r.record.predicate.block).toEqual({
    status: 'missing',
    reason: 'block_missing',
    sha256: null,
    value: null,
  });
  expect(r.record.predicate.claims).toEqual([]);
  expect(memberDigest(r)).toBe(
    sha256Hex(new TextEncoder().encode(canonicalize(member(r) as unknown as JsonValue))),
  );
  expect(validateDraftRecord(r.record)).toEqual([]);
  expect(r.verified).toBe(0);
}

describe('no block, logs an adapter read: the verdict comes from the logs', () => {
  it('a log naming the head and writing a pull request file: pass, reasons []', async () => {
    const r = await check(NO_BLOCK, logArgs('no-block-head.json'));
    expectMember(r, 'pass', []);
    expect(r.code).toBe(0);
  });

  it('the head named, a write outside the pull request and an unclassified command: still pass', async () => {
    const r = await check(NO_BLOCK, logArgs('no-block-head.json'));
    const observed = r.record.predicate.observedClaims ?? [];
    expect(observed.map((c) => [c.kind, c.value, c.verdict, c.reason])).toEqual([
      // D.17.10: the file list is read with no block, so each write is settled against it.
      ['file_written', 'src/a.ts', 'pass', undefined],
      ['file_written', 'docs/scratch.md', 'unverifiable', 'path_not_in_pull_request'],
      ['command_run', 'unclassified', 'unverifiable', 'command_unclassified'],
      ['commit_produced', HEAD, 'pass', undefined],
    ]);
    expectMember(r, 'pass', []);
  });

  it('a log naming a 40-hex commit a fully read commit list lacks: fail, commit_not_in_pull_request; the claim row is fail', async () => {
    const r = await check(NO_BLOCK, logArgs('compare-differ.json'), { prCommits: [HEAD] });
    expect(r.record.predicate.evidence.pullRequestCommits).toMatchObject({ status: 'ok' });
    const commit = r.record.predicate.observedClaims?.find((c) => c.kind === 'commit_produced');
    expect(commit).toMatchObject({
      value: OTHER,
      verdict: 'fail',
      reason: 'commit_not_in_pull_request',
    });
    expectMember(r, 'fail', ['commit_not_in_pull_request']);
    expect(r.code).toBe(1);
  });

  it('the commit list truncated: unverifiable with that read reason, never fail', async () => {
    const r = await check(NO_BLOCK, logArgs('compare-differ.json'), {
      prCommits: [HEAD],
      prCommitsTotal: 2,
    });
    // A list shorter than the count GitHub gives is unreadable (section 7.4).
    expect(r.record.predicate.evidence.pullRequestCommits).toEqual({
      status: 'unreadable',
      source: 'pull_request_commits',
    });
    expectMember(r, 'unverifiable', [
      'head_not_in_session_logs',
      'source_unreadable:pull_request_commits',
    ]);
    expect(r.code).toBe(2);
  });

  it('the commit list unreadable: unverifiable with that read reason, never fail', async () => {
    const r = await check(NO_BLOCK, logArgs('compare-differ.json'), { prCommitsStatus: 404 });
    expectMember(r, 'unverifiable', [
      'head_not_in_session_logs',
      'source_unreadable:pull_request_commits',
    ]);
  });

  it('a log with writes and commands and no commit: unverifiable, head_not_in_session_logs', async () => {
    const r = await check(NO_BLOCK, logArgs('cursor-commands.json'));
    expect(r.record.predicate.evidence.sessionLogs?.[0]?.commits).toEqual([]);
    expectMember(r, 'unverifiable', ['head_not_in_session_logs']);
  });

  it('a log naming a commit as 64 hex: unverifiable, commit_format_differs and head_not_in_session_logs', async () => {
    const r = await check(NO_BLOCK, logArgs('cursor-write.json'));
    expectMember(r, 'unverifiable', ['commit_format_differs', 'head_not_in_session_logs']);
  });

  it('two logs, one naming the head and one a commit outside the pull request: fail', async () => {
    const r = await check(NO_BLOCK, logArgs('no-block-head.json', 'compare-differ.json'), {
      prCommits: [HEAD],
    });
    expectMember(r, 'fail', ['commit_not_in_pull_request']);
  });
});

describe('outside the scope, the record is as it was', () => {
  it('no block, only a log of a harness with no adapter: block_missing, no member', async () => {
    const r = await check(NO_BLOCK, logArgs('compare-unknown-harness.json'));
    expect(r.record.predicate.evidence.sessionLogs?.[0]?.adapter).toBeNull();
    expect(r.record.predicate.verdict).toBe('unverifiable');
    expect(r.record.predicate).not.toHaveProperty('sessionLogVerdict');
    expect(r.record.predicate.digests).not.toHaveProperty('sessionLogVerdict');
    expect(r.record.predicate.observedClaims).toEqual([]);
    expect(r.text).not.toContain('verdict from');
    expect(r.verified).toBe(0);
  });

  it('a block and the same logs: verdict, claims and digests.claims as without logs; only the commit row reads fail', async () => {
    const off = await check(WITH_BLOCK, []);
    const on = await check(WITH_BLOCK, logArgs('compare-differ.json'), { prCommits: [HEAD] });
    expect(on.record.predicate.verdict).toBe(off.record.predicate.verdict);
    expect(on.record.predicate.verdict).toBe('pass');
    expect(on.code).toBe(off.code);
    expect(on.record.predicate.claims).toEqual(off.record.predicate.claims);
    expect(on.record.predicate.digests.claims).toBe(off.record.predicate.digests.claims);
    expect(on.record.predicate).not.toHaveProperty('sessionLogVerdict');
    expect(on.record.predicate.digests).not.toHaveProperty('sessionLogVerdict');
    expect(
      on.record.predicate.observedClaims?.filter((c) => c.verdict === 'fail').map((c) => c.id),
    ).toEqual(['commit_produced:/sessionLogs/0/commits/0']);
    expect(on.verified).toBe(0);
  });

  it('no --session-log: no member, a 0.1 record', async () => {
    const r = await check(NO_BLOCK, []);
    expect(r.record.predicate).not.toHaveProperty('sessionLogVerdict');
    expect(r.record.predicate.verdict).toBe('unverifiable');
    expect(r.text).not.toContain('verdict from');
  });
});

describe('what it prints', () => {
  it('pass: the verdict, then where it came from', async () => {
    const r = await check(NO_BLOCK, logArgs('no-block-head.json'));
    expect(r.text).toContain('\nverdict: pass\nno handback block: verdict from 1 session log\n');
    expect(titleFor(r.record)).toBe('pass: no handback block, verdict from 1 session log');
  });

  it('fail: the verdict, where it came from and the reason', async () => {
    const r = await check(NO_BLOCK, logArgs('no-block-head.json', 'compare-differ.json'), {
      prCommits: [HEAD],
    });
    expect(r.text).toContain(
      '\nverdict: fail\nno handback block: verdict from 2 session logs (commit_not_in_pull_request)\n',
    );
    expect(titleFor(r.record)).toBe(
      'fail: no handback block, verdict from 2 session logs (commit_not_in_pull_request)',
    );
  });

  it('unverifiable: the reasons, and the remedy for head_not_in_session_logs', async () => {
    const r = await check(NO_BLOCK, logArgs('cursor-commands.json'));
    expect(r.text).toContain(
      '\nverdict: unverifiable\nno handback block: verdict from 1 session log (head_not_in_session_logs)\n  remedy: ',
    );
  });
});

describe('offline verify', () => {
  it('catches a changed sessionLogVerdict and names the member', async () => {
    const r = await check(NO_BLOCK, logArgs('cursor-commands.json'));
    const record = structuredClone(r.record) as unknown as {
      predicate: { sessionLogVerdict: SessionLogVerdict };
    };
    record.predicate.sessionLogVerdict = { verdict: 'unverifiable', reasons: [] };
    const result = verifyRecord(JSON.parse(serializeRecord(record as unknown as DunstanRecord)));
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => p.member)).toContain('/predicate/sessionLogVerdict');
  });

  it('catches a forged predicate.verdict and names it', async () => {
    const r = await check(NO_BLOCK, logArgs('compare-differ.json'), { prCommits: [HEAD] });
    const record = structuredClone(r.record);
    record.predicate.verdict = 'pass';
    const result = verifyRecord(JSON.parse(serializeRecord(record)));
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => p.member)).toContain('/predicate/verdict');
  });

  it('catches the member removed, a digest that does not match, and the member outside the scope', async () => {
    const r = await check(NO_BLOCK, logArgs('no-block-head.json'));
    const removed = structuredClone(r.record) as unknown as {
      predicate: { sessionLogVerdict?: unknown; digests: { sessionLogVerdict?: unknown } };
    };
    delete removed.predicate.sessionLogVerdict;
    delete removed.predicate.digests.sessionLogVerdict;
    expect(
      verifyRecord(removed as unknown as DunstanRecord).problems.map((p) => p.member),
    ).toContain('/predicate/sessionLogVerdict');

    const digest = structuredClone(r.record);
    (digest.predicate.digests as unknown as { sessionLogVerdict: string }).sessionLogVerdict =
      'f'.repeat(64);
    expect(verifyRecord(digest).problems.map((p) => p.member)).toContain(
      '/predicate/digests/sessionLogVerdict',
    );

    const outside = await check(NO_BLOCK, logArgs('compare-unknown-harness.json'));
    const added = structuredClone(outside.record) as unknown as {
      predicate: { sessionLogVerdict?: unknown; digests: { sessionLogVerdict?: unknown } };
    };
    const value = { verdict: 'unverifiable', reasons: ['head_not_in_session_logs'] };
    added.predicate.sessionLogVerdict = value;
    added.predicate.digests.sessionLogVerdict = sha256Hex(
      new TextEncoder().encode(canonicalize(value as unknown as JsonValue)),
    );
    const result = verifyRecord(added as unknown as DunstanRecord);
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => p.member)).toContain('/predicate/sessionLogVerdict');
  });
});
