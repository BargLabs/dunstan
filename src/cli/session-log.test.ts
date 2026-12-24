// Observed claims from session logs (DRAFT 0.2.0, spec D.17) through `dunstan check --session-log`:
// the record is a DRAFT record with `evidence.sessionLogs`, one subject per log and
// `observedClaims`, which never enter the verdict or the claim rows; it holds no prompt, response,
// command string, absolute path or hash value; offline verify recomputes the observed claims; the
// online re-run needs the same log files. Without the flag nothing is read and the record is the one
// main writes. Hand-made logs only (fixtures/session-logs/).

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { type DunstanRecord, serializeRecord } from '../record/build.js';
import { verifyRecord } from '../record/verify.js';
import { convert } from '../sessionlog/claude-code.js';
import { DRAFT_PREDICATE_TYPE, PREDICATE_TYPE } from '../spec/constants.js';
import { canonicalize, sha256Hex } from '../spec/jcs.js';
import type { JsonValue } from '../spec/json.js';
import { validateDraftRecord, validateRecord } from '../spec/schema.js';
import { main, USAGE } from './main.js';

const LOGS = fileURLToPath(new URL('../../fixtures/session-logs/', import.meta.url));
const logFile = (name: string) => join(LOGS, name);
const ROOT = '/home/dev/example-repo';
const OTHER = 'b0b0b0b0c0ffee00d00dfeed0000111122223333';

const FILES = [
  { filename: 'src/a.ts', status: 'modified' },
  { filename: 'src/b.ts', status: 'modified' },
];
const BLOCK = { dunstan: '0.1', headCommit: HEAD, filesChanged: FILES.map((f) => f.filename) };
const BODY = `Done.\n\n\`\`\`dunstan-handback\n${JSON.stringify(BLOCK)}\n\`\`\`\n`;

const scenario = (extra: Partial<Scenario> = {}): Scenario => ({
  pr: basePullRequest({ body: BODY, changed_files: FILES.length }),
  files: FILES,
  ...extra,
});

interface Run {
  code: number;
  text: string;
  record: DunstanRecord | undefined;
  written: string | undefined;
  verified: number | undefined;
  fake: ReturnType<typeof fakeGitHub>;
  dir: string;
}

function io(fake: ReturnType<typeof fakeGitHub>, sink: { text: string }) {
  return {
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
}

async function check(flags: string[], extra: Partial<Scenario> = {}, keep = false): Promise<Run> {
  const dir = mkdtempSync(join(tmpdir(), 'dunstan-d17-'));
  try {
    const out = join(dir, 'r.json');
    const sink = { text: '' };
    const fake = fakeGitHub(scenario(extra));
    const code = await main(
      ['check', '--repo', REPO, '--pr', '7', '--report-pr-body', '--out', out, ...flags],
      io(fake, sink),
    );
    let written: string | undefined;
    try {
      written = readFileSync(out, 'utf8');
    } catch {
      written = undefined;
    }
    const record = written === undefined ? undefined : (JSON.parse(written) as DunstanRecord);
    const verified =
      written === undefined
        ? undefined
        : await main(['verify', out], { ...io(fake, { text: '' }), out: () => {} });
    return { code, text: sink.text, record, written, verified, fake, dir };
  } finally {
    if (!keep) rmSync(dir, { recursive: true, force: true });
  }
}

const logArgs = (...names: string[]) => names.flatMap((n) => ['--session-log', logFile(n)]);

describe('the usage text', () => {
  it('names --session-log and --session-log-root', () => {
    expect(USAGE).toContain('[--session-log <file>]... [--session-log-root <abs path>]');
    expect(USAGE).toContain('--session-log also reads');
  });
});

describe('dunstan check --session-log', () => {
  it('is off by default: a 0.1 record with no session-log member and no session line', async () => {
    const r = await check([]);
    expect(r.record?.predicateType).toBe(PREDICATE_TYPE);
    expect(r.record?.predicate.evidence).not.toHaveProperty('sessionLogs');
    expect(r.record?.predicate).not.toHaveProperty('observedClaims');
    expect(validateRecord(r.record)).toEqual([]);
    expect(r.text).not.toContain('session');
  });

  it('records the log, one subject for it and its observed claims; the verdict and claims are unchanged', async () => {
    const off = await check([]);
    const on = await check([...logArgs('cursor-write.json'), '--session-log-root', ROOT]);
    expect(on.code).toBe(off.code);
    expect(on.verified).toBe(0);
    const p = on.record?.predicate;
    expect(on.record?.predicateType).toBe(DRAFT_PREDICATE_TYPE);
    expect(validateDraftRecord(on.record)).toEqual([]);
    expect(p?.claims).toEqual(off.record?.predicate.claims);
    expect(p?.digests.claims).toBe(off.record?.predicate.digests.claims);
    expect(p?.verdict).toBe(off.record?.predicate.verdict);
    expect(p?.block).toEqual(off.record?.predicate.block);
    expect(on.record?.subject).toEqual([
      ...(off.record?.subject ?? []),
      {
        name: 'session-log:0c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5',
        digest: { sha256: sha256Hex(readFileSync(logFile('cursor-write.json'))) },
      },
    ]);
    expect(p?.evidence.sessionLogs).toHaveLength(1);
    expect(p?.observedClaims).toEqual([
      {
        id: 'file_written:/sessionLogs/0/events/0/paths/0',
        kind: 'file_written',
        sessionId: '0c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5',
        eventId: 'e3',
        value: 'src/a.ts',
        verdict: 'pass',
      },
      {
        id: 'commit_produced:/sessionLogs/0/commits/0',
        kind: 'commit_produced',
        sessionId: '0c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5',
        eventId: null,
        value: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        verdict: 'unverifiable',
        reason: 'commit_format_differs',
      },
    ]);
    expect(p?.digests.observedClaims).toBe(
      sha256Hex(new TextEncoder().encode(canonicalize(p?.observedClaims as unknown as JsonValue))),
    );
    // A 64-hex commit asks for no read of the pull request's commits.
    expect(on.fake.graphql.some((b) => b.includes('baseRefName'))).toBe(false);
    expect(p?.evidence).not.toHaveProperty('pullRequestCommits');
  });

  it('prints one line per session after the verdict, as context', async () => {
    const on = await check([...logArgs('cursor-write.json'), '--session-log-root', ROOT]);
    const context =
      '\nsession logs (context, not part of the verdict):\n' +
      '  session 0c1d2e3f (cursor): 2 observed claims; 1 in the pull request, 1 unverifiable (commit_format_differs: 1)\n';
    expect(on.text).toContain(context);
    expect(on.text.indexOf('verdict: ')).toBeLessThan(on.text.indexOf(context));
  });

  it('names the --session-log files and --session-log-root in rerun.online, never an absolute path', async () => {
    const on = await check([
      ...logArgs('cursor-parent.json', 'cursor-child.json'),
      '--session-log-root',
      ROOT,
    ]);
    expect(on.record?.predicate.rerun.online).toBe(
      'dunstan rerun r.json --session-log cursor-parent.json --session-log cursor-child.json --session-log-root <root>',
    );
  });

  it('keeps two logs linked by parentSessionId, both, in the order given', async () => {
    const on = await check([
      ...logArgs('cursor-child.json', 'cursor-parent.json'),
      '--session-log-root',
      ROOT,
    ]);
    const logs = on.record?.predicate.evidence.sessionLogs ?? [];
    expect(logs.map((l) => [l.sessionId, l.parentSessionId])).toEqual([
      ['22222222-aaaa-4bbb-8ccc-000000000002', '11111111-aaaa-4bbb-8ccc-000000000001'],
      ['11111111-aaaa-4bbb-8ccc-000000000001', null],
    ]);
    expect(on.record?.subject.slice(2).map((s) => s.name)).toEqual([
      'session-log:22222222-aaaa-4bbb-8ccc-000000000002',
      'session-log:11111111-aaaa-4bbb-8ccc-000000000001',
    ]);
    expect(
      on.record?.predicate.observedClaims?.map((c) => [c.sessionId, c.verdict, c.reason]),
    ).toEqual([
      ['22222222-aaaa-4bbb-8ccc-000000000002', 'pass', undefined],
      ['22222222-aaaa-4bbb-8ccc-000000000002', 'unverifiable', 'write_not_completed'],
      ['11111111-aaaa-4bbb-8ccc-000000000001', 'pass', undefined],
    ]);
    expect(on.verified).toBe(0);
  });

  it('holds neither a command token nor an absolute path in its JCS bytes', async () => {
    const on = await check([...logArgs('cursor-commands.json'), '--session-log-root', ROOT]);
    expect(on.verified).toBe(0);
    const bytes = canonicalize(on.record as unknown as JsonValue);
    expect(bytes).not.toContain('abc123');
    expect(bytes).not.toContain('/home/dev');
    expect(bytes).not.toContain(LOGS);
    expect(bytes).not.toContain('notes.md');
    expect(on.record?.predicate.observedClaims?.map((c) => [c.kind, c.value, c.reason])).toEqual([
      ['command_run', 'test', 'command_local_only'],
      ['command_run', 'unclassified', 'command_unclassified'],
      ['file_written', 'src/a.ts', undefined],
      ['file_written', null, 'path_unmapped'],
    ]);
  });

  it('without --session-log-root, every file_written is unverifiable and the paths are counted as unmapped', async () => {
    const on = await check(logArgs('cursor-parent.json', 'cursor-child.json'));
    const written = on.record?.predicate.observedClaims?.filter((c) => c.kind === 'file_written');
    expect(written).toHaveLength(3);
    expect(written?.every((c) => c.verdict === 'unverifiable' && c.value === null)).toBe(true);
    expect(written?.map((c) => c.reason)).toEqual([
      'path_unmapped',
      'path_unmapped',
      'write_not_completed',
    ]);
    expect(on.record?.predicate.evidence.sessionLogs?.map((l) => l.counts.unmappedPaths)).toEqual([
      1, 2,
    ]);
    expect(on.record?.predicate.rerun.online).not.toContain('--session-log-root');
  });

  it('with no block, the verdict comes from the log (D.17.9): unverifiable here, the block missing, and the observed claims are there', async () => {
    const on = await check([...logArgs('cursor-write.json'), '--session-log-root', ROOT], {
      pr: basePullRequest({ body: 'I changed src/a.ts and all tests pass.', changed_files: 2 }),
    });
    expect(on.code).toBe(2);
    expect(on.record?.predicate.verdict).toBe('unverifiable');
    expect(on.record?.predicate.block).toMatchObject({
      status: 'missing',
      reason: 'block_missing',
    });
    expect(on.record?.predicate.claims).toEqual([]);
    // D.17.10: with logs and no block the pull request's files are read, so the write is settled.
    expect(on.record?.predicate.evidence.files).toMatchObject({ status: 'ok' });
    expect(on.record?.predicate.observedClaims?.map((c) => c.reason)).toEqual([
      undefined,
      'commit_format_differs',
    ]);
    expect(on.record?.predicate).toHaveProperty('sessionLogVerdict', {
      verdict: 'unverifiable',
      reasons: ['commit_format_differs', 'head_not_in_session_logs'],
    });
    expect(validateDraftRecord(on.record)).toEqual([]);
    expect(on.verified).toBe(0);
  });

  it('a prose-only log gives no observed claim', async () => {
    const on = await check([...logArgs('cursor-prose.json'), '--session-log-root', ROOT]);
    expect(on.record?.predicate.observedClaims).toEqual([]);
    expect(on.text).toContain(
      '  session 9a8b7c6d (cursor): 0 observed claims; 0 in the pull request, 0 unverifiable\n',
    );
  });

  it('reads the pull request commits only for a 40-hex commit that is not the head', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dunstan-d17-log-'));
    try {
      const file = join(dir, 'commits.json');
      writeFileSync(
        file,
        JSON.stringify({
          sessionId: 'session-commits',
          affectedEntities: [
            { gitCommit: HEAD },
            { gitCommit: OTHER },
            { gitCommit: 'f'.repeat(40) },
          ],
          provider: { harness: { name: 'cursor' } },
          timeline: [],
        }),
      );
      const on = await check(['--session-log', file], { prCommits: [OTHER, HEAD] });
      expect(on.fake.graphql.filter((b) => b.includes('baseRefName'))).toHaveLength(1);
      expect(on.record?.predicate.evidence.pullRequestCommits).toMatchObject({
        status: 'ok',
        commits: [HEAD, OTHER].sort(),
      });
      expect(on.record?.predicate.observedClaims?.map((c) => [c.verdict, c.reason])).toEqual([
        ['pass', undefined],
        ['pass', undefined],
        ['fail', 'commit_not_in_pull_request'],
      ]);
      // A block is found, so the fail stays a claim row's and the block's verdict is its own (D.17.9).
      expect(on.record?.predicate.verdict).toBe('pass');
      expect(on.record?.predicate).not.toHaveProperty('sessionLogVerdict');
      expect(on.verified).toBe(0);
      const failed = await check(['--session-log', file], { prCommitsStatus: 404 });
      expect(failed.record?.predicate.observedClaims?.map((c) => c.reason)).toEqual([
        undefined,
        'source_unreadable:pull_request_commits',
        'source_unreadable:pull_request_commits',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a log with timeline renamed events: a usage error naming the file, and no record', async () => {
    const r = await check(logArgs('cursor-write-events.json'));
    expect(r.code).toBe(3);
    expect(r.text).toContain(logFile('cursor-write-events.json'));
    expect(r.text).toContain('timeline');
    expect(r.written).toBeUndefined();
    expect(r.fake.requests).toEqual([]);
  });

  it('refuses a log that is not JSON: a usage error naming the file, and no record', async () => {
    const r = await check(logArgs('README.md'));
    expect(r.code).toBe(3);
    expect(r.text).toContain(logFile('README.md'));
    expect(r.text).toContain('not JSON');
    expect(r.written).toBeUndefined();
  });

  it('refuses --session-log-root that is not absolute, and one given without a log', async () => {
    const relative = await check([...logArgs('cursor-write.json'), '--session-log-root', 'repo']);
    expect(relative.code).toBe(3);
    expect(relative.text).toContain('--session-log-root');
    const alone = await check(['--session-log-root', ROOT]);
    expect(alone.code).toBe(3);
    expect(alone.written).toBeUndefined();
  });

  it('is refused for a GitLab merge request', async () => {
    const r = await check([
      ...logArgs('cursor-write.json'),
      '--gitlab-project',
      'g/p',
      '--mr',
      '1',
    ]);
    expect(r.code).toBe(3);
    expect(r.text).toMatch(/a GitLab merge request is checked without .*--session-log/);
  });

  it("takes the Claude Code converter's output, which writes timeline", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dunstan-d17-cc-'));
    try {
      const file = join(dir, 'cc.json');
      const converted = convert(readFileSync(logFile('claude-code-transcript.jsonl'), 'utf8'));
      expect(converted).toHaveProperty('timeline');
      expect(converted).not.toHaveProperty('events');
      writeFileSync(file, JSON.stringify(converted));
      const on = await check(['--session-log', file, '--session-log-root', ROOT]);
      expect(on.record?.predicate.evidence.sessionLogs?.[0]?.adapter).toEqual({
        name: 'claude-code',
        version: '0.1.0',
      });
      expect(on.record?.predicate.observedClaims).toEqual([
        {
          id: 'file_written:/sessionLogs/0/events/0/paths/0',
          kind: 'file_written',
          sessionId: 'session-cc',
          eventId: 'u3:0',
          value: 'src/a.ts',
          verdict: 'pass',
        },
      ]);
      expect(on.verified).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('offline verify', () => {
  it('catches one changed observed verdict and names the member', async () => {
    const on = await check([...logArgs('cursor-write.json'), '--session-log-root', ROOT]);
    const record = structuredClone(on.record) as DunstanRecord;
    const claims = record.predicate.observedClaims ?? [];
    claims[1] = { ...(claims[1] as (typeof claims)[number]), verdict: 'pass' };
    delete claims[1]?.reason;
    const result = verifyRecord(JSON.parse(serializeRecord(record)));
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => p.member)).toContain('/predicate/observedClaims/1');
  });

  it('catches observed claims removed, and a digest that does not match', async () => {
    const on = await check([...logArgs('cursor-write.json'), '--session-log-root', ROOT]);
    const record = structuredClone(on.record) as DunstanRecord;
    record.predicate.digests.observedClaims = 'f'.repeat(64);
    expect(verifyRecord(record).problems.map((p) => p.member)).toContain(
      '/predicate/digests/observedClaims',
    );
    const removed = structuredClone(on.record) as DunstanRecord;
    delete removed.predicate.observedClaims;
    delete removed.predicate.digests.observedClaims;
    expect(verifyRecord(removed).ok).toBe(false);
  });
});

describe('the online re-run', () => {
  async function checkKept() {
    const on = await check([...logArgs('cursor-write.json'), '--session-log-root', ROOT], {}, true);
    return on;
  }

  it('re-reads with the same log and root, and the evidence is unchanged', async () => {
    const on = await checkKept();
    try {
      const sink = { text: '' };
      const code = await main(
        [
          'rerun',
          join(on.dir, 'r.json'),
          '--session-log',
          logFile('cursor-write.json'),
          '--session-log-root',
          ROOT,
        ],
        io(fakeGitHub(scenario()), sink),
      );
      expect(sink.text).toContain('evidence unchanged');
      expect(code).toBe(on.code);
      const again = JSON.parse(readFileSync(join(on.dir, 'r.rerun.json'), 'utf8')) as DunstanRecord;
      expect(again.predicate.observedClaims).toEqual(on.record?.predicate.observedClaims);
      expect(again.predicate.rerun.online).toBe(
        'dunstan rerun r.rerun.json --session-log cursor-write.json --session-log-root <root>',
      );
    } finally {
      rmSync(on.dir, { recursive: true, force: true });
    }
  });

  it('refuses a log whose bytes differ from the recorded sha256, and names the session', async () => {
    const on = await checkKept();
    try {
      const changed = join(on.dir, 'cursor-write.json');
      writeFileSync(changed, `${readFileSync(logFile('cursor-write.json'), 'utf8')}\n`);
      const sink = { text: '' };
      const code = await main(
        ['rerun', join(on.dir, 'r.json'), '--session-log', changed, '--session-log-root', ROOT],
        io(fakeGitHub(scenario()), sink),
      );
      expect(code).toBe(3);
      expect(sink.text).toContain('0c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5');
    } finally {
      rmSync(on.dir, { recursive: true, force: true });
    }
  });

  it('refuses a re-run of a record with session logs without its logs', async () => {
    const on = await checkKept();
    try {
      const sink = { text: '' };
      const code = await main(['rerun', join(on.dir, 'r.json')], io(fakeGitHub(scenario()), sink));
      expect(code).toBe(3);
      expect(sink.text).toContain('--session-log');
    } finally {
      rmSync(on.dir, { recursive: true, force: true });
    }
  });
});
