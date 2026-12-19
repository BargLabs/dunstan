// Comparing a block with session logs (DRAFT 0.2.0, spec D.17.8) through `dunstan check
// --session-log`: `predicate.sourceComparison`, with `digests.sourceComparison`, is written only when
// the block is found and at least one log has a supported adapter. No entry carries a verdict, and
// none changes the verdict, the claim rows or the observed claims. The entries are printed after the
// verdict and the session lines, as context. Offline verify recomputes them. Hand-made logs only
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
import { type DunstanRecord, serializeRecord } from '../record/build.js';
import { verifyRecord } from '../record/verify.js';
import { canonicalize, sha256Hex } from '../spec/jcs.js';
import type { JsonValue } from '../spec/json.js';
import { validateDraftRecord } from '../spec/schema.js';
import { main } from './main.js';

const LOGS = fileURLToPath(new URL('../../fixtures/session-logs/', import.meta.url));
const logFile = (name: string) => join(LOGS, name);
const ROOT = '/home/dev/example-repo';
const OTHER = 'b0b0b0b0c0ffee00d00dfeed0000111122223333';
const DIFFER = 'd1ffd1ff-0000-4111-8222-333344445555';
const BUILD = 'b01db01d-0000-4111-8222-333344445555';
const WRITE = '0c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5';
const RENAME = '5e5e5e5e-0000-4111-8222-333344445555';
const CHILD = '22222222-aaaa-4bbb-8ccc-000000000002';
const TESTS = [{ command: 'pnpm test', count: 3, record: { kind: 'local' } }];

interface Entry {
  kind: string;
  value: string | null;
  sessionIds: string[];
}

type FileRow = { filename: string; status: string; previous_filename?: string };

interface Setup {
  block?: Record<string, unknown> | null;
  files: FileRow[];
  // The pull request's changed_files, when it is not the number of files listed.
  changedFiles?: number;
  extra?: Partial<Scenario>;
}

const body = (block: Record<string, unknown> | null | undefined) =>
  block === null || block === undefined
    ? 'I changed src/a.ts and all tests pass.'
    : `Done.\n\n\`\`\`dunstan-handback\n${JSON.stringify(block)}\n\`\`\`\n`;

interface Run {
  code: number;
  text: string;
  record: DunstanRecord;
  verified: number;
}

async function check(setup: Setup, flags: string[]): Promise<Run> {
  const dir = mkdtempSync(join(tmpdir(), 'dunstan-d178-'));
  try {
    const out = join(dir, 'r.json');
    const sink = { text: '' };
    const fake = fakeGitHub({
      pr: basePullRequest({
        body: body(setup.block),
        changed_files: setup.changedFiles ?? setup.files.length,
      }),
      files: setup.files,
      ...setup.extra,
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
  ...names.flatMap((n) => ['--session-log', logFile(n)]),
  '--session-log-root',
  ROOT,
];

// The member as the record holds it, and its digest.
const comparison = (r: Run) =>
  (r.record.predicate as unknown as { sourceComparison?: Entry[] }).sourceComparison;
const comparisonDigest = (r: Run) =>
  (r.record.predicate.digests as unknown as { sourceComparison?: string }).sourceComparison;

const files = (...paths: string[]): FileRow[] =>
  paths.map((filename) => ({ filename, status: 'modified' }));

const DIFFER_SETUP: Setup = {
  block: { dunstan: '0.1', headCommit: HEAD, filesChanged: ['src/a.ts', 'src/c.ts'], tests: TESTS },
  files: files('src/a.ts', 'src/b.ts', 'src/c.ts'),
  extra: { prCommits: [OTHER, HEAD] },
};

describe('each kind, from one hand-made block and log', () => {
  it('declared_not_written, head_not_in_logs, tests_declared_no_test_command and written_not_declared, sorted by kind then value', async () => {
    const on = await check(DIFFER_SETUP, logArgs('compare-differ.json'));
    expect(comparison(on)).toEqual([
      { kind: 'declared_not_written', value: 'src/c.ts', sessionIds: [DIFFER] },
      { kind: 'head_not_in_logs', value: HEAD, sessionIds: [DIFFER] },
      { kind: 'tests_declared_no_test_command', value: null, sessionIds: [DIFFER] },
      { kind: 'written_not_declared', value: 'src/b.ts', sessionIds: [DIFFER] },
    ]);
    expect(comparisonDigest(on)).toBe(
      sha256Hex(new TextEncoder().encode(canonicalize(comparison(on) as unknown as JsonValue))),
    );
    expect(validateDraftRecord(on.record)).toEqual([]);
    expect(on.verified).toBe(0);
  });

  it('carries no verdict, and changes neither the verdict, the claim rows nor the observed claims', async () => {
    const off = await check(DIFFER_SETUP, []);
    const on = await check(DIFFER_SETUP, logArgs('compare-differ.json'));
    expect(on.code).toBe(off.code);
    expect(on.record.predicate.verdict).toBe(off.record.predicate.verdict);
    expect(on.record.predicate.claims).toEqual(off.record.predicate.claims);
    expect(on.record.predicate.digests.claims).toBe(off.record.predicate.digests.claims);
    for (const e of comparison(on) ?? []) {
      expect(Object.keys(e).sort()).toEqual(['kind', 'sessionIds', 'value']);
    }
    const observed = on.record.predicate.observedClaims ?? [];
    expect(observed.map((c) => c.kind)).toEqual([
      'file_written',
      'file_written',
      'file_written',
      'command_run',
      'commit_produced',
    ]);
    expect(observed.some((c) => c.id.startsWith('declared_') || c.id.startsWith('written_'))).toBe(
      false,
    );
  });

  it('prints one line each after the verdict and the session lines, as context', async () => {
    const on = await check(DIFFER_SETUP, logArgs('compare-differ.json'));
    const lines =
      '  session d1ffd1ff (cursor): 5 observed claims; 3 in the pull request, 2 unverifiable (command_local_only: 1, path_not_in_pull_request: 1)\n' +
      '  no write tool in the session logs wrote src/c.ts (sessions d1ffd1ff)\n' +
      `  block and session logs differ: head_not_in_logs ${HEAD} (sessions d1ffd1ff)\n` +
      '  block and session logs differ: tests_declared_no_test_command (sessions d1ffd1ff)\n' +
      '  block and session logs differ: written_not_declared src/b.ts (sessions d1ffd1ff)\n';
    expect(on.text).toContain(lines);
    expect(on.text.indexOf('verdict: ')).toBeLessThan(on.text.indexOf(lines));
    const title = on.text.slice(0, on.text.indexOf('verdict: '));
    expect(title).not.toContain('differ: ');
    expect(title).not.toContain('no write tool');
  });

  it('a shell command that built a declared file: declared_not_written, worded as no write tool, and nothing else', async () => {
    const setup: Setup = {
      block: {
        dunstan: '0.1',
        headCommit: HEAD,
        filesChanged: ['src/a.ts', 'action/dist/index.mjs'],
      },
      files: files('src/a.ts', 'action/dist/index.mjs'),
    };
    const off = await check(setup, []);
    const on = await check(setup, logArgs('compare-build-output.json'));
    expect(comparison(on)).toEqual([
      { kind: 'declared_not_written', value: 'action/dist/index.mjs', sessionIds: [BUILD] },
    ]);
    expect(on.text).toContain(
      '  no write tool in the session logs wrote action/dist/index.mjs (sessions b01db01d)\n',
    );
    expect(on.text).not.toContain('block and session logs differ');
    expect(on.code).toBe(off.code);
    expect(on.record.predicate.verdict).toBe(off.record.predicate.verdict);
    expect(on.record.predicate.claims).toEqual(off.record.predicate.claims);
    expect(on.record.predicate.observedClaims?.map((c) => [c.kind, c.value, c.reason])).toEqual([
      ['file_written', 'src/a.ts', undefined],
      ['command_run', 'build', 'command_local_only'],
      ['commit_produced', HEAD, undefined],
    ]);
    expect(on.verified).toBe(0);
  });
});

describe('a rename', () => {
  const renamed: FileRow[] = [
    { filename: 'src/new.ts', status: 'renamed', previous_filename: 'src/old.ts' },
  ];

  it('whose new path is written: no declared_not_written for it, whichever path the block names', async () => {
    for (const declared of [['src/old.ts'], ['src/new.ts'], ['src/old.ts', 'src/new.ts']]) {
      const on = await check(
        { block: { dunstan: '0.1', headCommit: HEAD, filesChanged: declared }, files: renamed },
        logArgs('compare-rename.json'),
      );
      expect(comparison(on)).toEqual([]);
      expect(comparisonDigest(on)).toBe(sha256Hex(new TextEncoder().encode('[]')));
      expect(on.verified).toBe(0);
    }
  });
});

describe('a write that never completed', () => {
  it('is no written path: a declared file only it names is declared_not_written, and an undeclared one is not written_not_declared', async () => {
    const declared = await check(
      {
        block: { dunstan: '0.1', headCommit: HEAD, filesChanged: ['src/b.ts', 'docs/never.md'] },
        files: files('src/b.ts', 'docs/never.md'),
      },
      logArgs('cursor-child.json'),
    );
    expect(declared.record.predicate.evidence.sessionLogs?.[0]?.counts.notCompletedWrites).toBe(1);
    expect(comparison(declared)).toEqual([
      { kind: 'declared_not_written', value: 'docs/never.md', sessionIds: [CHILD] },
    ]);
    expect(declared.verified).toBe(0);

    const undeclared = await check(
      {
        block: { dunstan: '0.1', headCommit: HEAD, filesChanged: ['src/b.ts'] },
        files: files('src/b.ts', 'docs/never.md'),
      },
      logArgs('cursor-child.json'),
    );
    expect(comparison(undeclared)).toEqual([]);
    expect(undeclared.verified).toBe(0);
  });
});

describe('a file list not read in full', () => {
  it('gives files_not_read with the reason and no written_not_declared; the other kinds stand', async () => {
    const on = await check({ ...DIFFER_SETUP, changedFiles: 5 }, logArgs('compare-differ.json'));
    expect(on.record.predicate.evidence.files).toMatchObject({ status: 'ok', complete: false });
    expect(comparison(on)).toEqual([
      { kind: 'declared_not_written', value: 'src/c.ts', sessionIds: [DIFFER] },
      { kind: 'files_not_read', value: 'file_list_truncated', sessionIds: [DIFFER] },
      { kind: 'head_not_in_logs', value: HEAD, sessionIds: [DIFFER] },
      { kind: 'tests_declared_no_test_command', value: null, sessionIds: [DIFFER] },
    ]);
    expect(on.text).toContain(
      "  the pull request's file list was not read in full (file_list_truncated), so no written file was compared with it (sessions d1ffd1ff)\n",
    );
    expect(on.text).not.toContain('written_not_declared');
    expect(validateDraftRecord(on.record)).toEqual([]);
    expect(on.verified).toBe(0);
  });
});

describe('when there is no comparison', () => {
  it('a block with tests and a log of an unknown harness: no comparison member at all', async () => {
    const on = await check(
      {
        block: { dunstan: '0.1', headCommit: HEAD, filesChanged: ['src/a.ts'], tests: TESTS },
        files: files('src/a.ts'),
      },
      logArgs('compare-unknown-harness.json'),
    );
    expect(on.record.predicate.evidence.sessionLogs?.[0]?.adapter).toBeNull();
    expect(on.record.predicate).not.toHaveProperty('sourceComparison');
    expect(on.record.predicate.digests).not.toHaveProperty('sourceComparison');
    expect(on.text).not.toContain('block and session logs differ');
    expect(on.verified).toBe(0);
  });

  it('no block, with a log: no comparison member; the verdict is the logs (D.17.9) and the block missing', async () => {
    const on = await check(
      { block: null, files: files('src/a.ts') },
      logArgs('compare-differ.json'),
    );
    expect(on.record.predicate.verdict).toBe('fail');
    expect(on.record.predicate.block).toMatchObject({ status: 'missing', reason: 'block_missing' });
    expect(on.record.predicate).not.toHaveProperty('sourceComparison');
    expect(on.record.predicate.digests).not.toHaveProperty('sourceComparison');
    expect(on.verified).toBe(0);
  });

  it('without --session-log: no comparison member', async () => {
    const off = await check(DIFFER_SETUP, []);
    expect(off.record.predicate).not.toHaveProperty('sourceComparison');
  });
});

describe('tests and commits', () => {
  it('a block with tests and a supported log with no test command: tests_declared_no_test_command; a 64-hex commit gives no head_not_in_logs', async () => {
    const on = await check(
      {
        block: { dunstan: '0.1', headCommit: HEAD, filesChanged: ['src/a.ts'], tests: TESTS },
        files: files('src/a.ts'),
      },
      logArgs('cursor-write.json'),
    );
    expect(comparison(on)).toEqual([
      { kind: 'tests_declared_no_test_command', value: null, sessionIds: [WRITE] },
    ]);
  });

  it('a log with a test command: no tests_declared_no_test_command', async () => {
    const on = await check(
      {
        block: { dunstan: '0.1', headCommit: HEAD, filesChanged: ['src/a.ts'], tests: TESTS },
        files: files('src/a.ts'),
      },
      logArgs('cursor-commands.json'),
    );
    expect(comparison(on)).toEqual([]);
  });

  it('every log is named for an absence, and only the writing log for a write', async () => {
    const on = await check(DIFFER_SETUP, logArgs('compare-differ.json', 'compare-rename.json'));
    expect(comparison(on)).toEqual([
      { kind: 'declared_not_written', value: 'src/c.ts', sessionIds: [DIFFER, RENAME] },
      { kind: 'head_not_in_logs', value: HEAD, sessionIds: [DIFFER, RENAME] },
      { kind: 'tests_declared_no_test_command', value: null, sessionIds: [DIFFER, RENAME] },
      { kind: 'written_not_declared', value: 'src/b.ts', sessionIds: [DIFFER] },
    ]);
    expect(on.text).toContain(
      '  no write tool in the session logs wrote src/c.ts (sessions d1ffd1ff, 5e5e5e5e)\n',
    );
  });
});

describe('printing at most 20 lines', () => {
  it('then says how many more', async () => {
    const many = Array.from({ length: 25 }, (_, i) => `docs/f${String(i).padStart(2, '0')}.md`);
    const on = await check(
      {
        block: { dunstan: '0.1', headCommit: HEAD, filesChanged: ['src/a.ts', ...many] },
        files: files('src/a.ts', ...many),
      },
      logArgs('cursor-write.json'),
    );
    expect(comparison(on)).toHaveLength(25);
    const printed = on.text.split('\n').filter((l) => l.startsWith('  no write tool'));
    expect(printed).toHaveLength(20);
    expect(printed[19]).toBe(
      '  no write tool in the session logs wrote docs/f19.md (sessions 0c1d2e3f)',
    );
    expect(on.text).toContain('\n  and 5 more\n');
  });
});

describe('offline verify', () => {
  it('catches one changed sourceComparison entry and names the member', async () => {
    const on = await check(DIFFER_SETUP, logArgs('compare-differ.json'));
    const record = structuredClone(on.record);
    const entries = (record.predicate as unknown as { sourceComparison: Entry[] }).sourceComparison;
    entries[1] = { ...(entries[1] as Entry), value: OTHER };
    const result = verifyRecord(JSON.parse(serializeRecord(record)));
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => p.member)).toContain('/predicate/sourceComparison/1');
  });

  it('catches a digest that does not match, and the member removed', async () => {
    const on = await check(DIFFER_SETUP, logArgs('compare-differ.json'));
    const changed = structuredClone(on.record);
    (changed.predicate.digests as unknown as { sourceComparison: string }).sourceComparison =
      'f'.repeat(64);
    expect(verifyRecord(changed).problems.map((p) => p.member)).toContain(
      '/predicate/digests/sourceComparison',
    );
    const removed = structuredClone(on.record) as unknown as {
      predicate: { sourceComparison?: unknown; digests: { sourceComparison?: unknown } };
    };
    delete removed.predicate.sourceComparison;
    delete removed.predicate.digests.sourceComparison;
    const result = verifyRecord(removed as unknown as DunstanRecord);
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => p.member)).toContain('/predicate/sourceComparison');
  });
});
