// `dunstan session-log` (DRAFT 0.2.0, spec D.17.10) end to end: a made Claude Code transcript and a
// throwaway git repository go in; a trimmed session log comes out; `dunstan check --session-log`
// with no block decides the pull request from it. Commits are named from git, by committer time
// inside the session's completed shell calls: an amended commit is not named, a person's commit
// after the session is not named, and an unpushed commit the session made fails the check as it
// does today. Every transcript is made in the test (src/__tests__/transcript.ts).

import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { basePullRequest, fakeGitHub, REPO, type Scenario } from '../__tests__/fake-github.js';
import { secretNeedles } from '../__tests__/fake-secrets.js';
import { type TempRepo, type ToolCall, tempRepo, transcript } from '../__tests__/transcript.js';
import type { DunstanRecord } from '../record/build.js';
import { readSessionLog } from '../sessionlog/extract.js';
import { validateDraftRecord } from '../spec/schema.js';
import { main } from './main.js';

const NO_BLOCK = 'Done: src/a.ts changed and the tests pass.';
const repos: TempRepo[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) rmSync(r.dir, { recursive: true, force: true });
});

function newRepo(): TempRepo {
  const r = tempRepo();
  repos.push(r);
  return r;
}

interface Printed {
  code: number;
  out: string;
  err: string;
}

function io(sink: { out: string; err: string }, extra: Record<string, unknown> = {}) {
  return {
    out: (t: string) => {
      sink.out += t;
    },
    err: (t: string) => {
      sink.err += t;
    },
    env: { GITHUB_TOKEN: 'test-token' },
    artifact: import.meta.url,
    readStdin: () => new Uint8Array(),
    ...extra,
  };
}

// Writes the transcript into the repository's .git directory (never part of a commit) and runs
// `dunstan session-log` on it, against `main`.
async function sessionLog(
  repo: TempRepo,
  name: string,
  text: string,
  flags: string[] = [],
): Promise<Printed & { file: string; log: Record<string, unknown>; bytes: string }> {
  const from = join(repo.dir, '.git', `${name}.jsonl`);
  const file = join(repo.dir, '.git', `${name}.session-log.json`);
  writeFileSync(from, text);
  const sink = { out: '', err: '' };
  const code = await main(
    [
      'session-log',
      '--from',
      from,
      '--repo-root',
      repo.dir,
      '--base',
      'main',
      '--out',
      file,
      ...flags,
    ],
    io(sink),
  );
  const bytes = code === 0 ? readFileSync(file, 'utf8') : '';
  return { code, ...sink, file, bytes, log: code === 0 ? JSON.parse(bytes) : {} };
}

interface Checked extends Printed {
  record: DunstanRecord;
  verified: number;
}

async function check(
  repo: TempRepo,
  logs: string[],
  scenario: { head: string; commits: string[]; files: string[] } & Omit<
    Partial<Scenario>,
    'files' | 'commits'
  >,
): Promise<Checked> {
  const { head, commits, files, ...extra } = scenario;
  const fake = fakeGitHub({
    pr: basePullRequest({ body: NO_BLOCK, changed_files: files.length, head: { sha: head } }),
    files: files.map((filename) => ({ filename, status: 'modified' })),
    prCommits: commits,
    ...extra,
  });
  const out = join(repo.dir, '.git', 'record.json');
  const sink = { out: '', err: '' };
  const code = await main(
    [
      'check',
      '--repo',
      REPO,
      '--pr',
      '7',
      '--report-pr-body',
      '--out',
      out,
      ...logs.flatMap((l) => ['--session-log', l]),
    ],
    io(sink, { fetch: fake.fetch }),
  );
  const record = JSON.parse(readFileSync(out, 'utf8')) as DunstanRecord;
  const verified = await main(['verify', out], io({ out: '', err: '' }));
  return { code, ...sink, record, verified };
}

const rows = (r: Checked) =>
  (r.record.predicate.observedClaims ?? []).map((c) => [c.kind, c.value, c.verdict, c.reason]);
const member = (r: Checked) =>
  (r.record.predicate as unknown as { sessionLogVerdict?: unknown }).sessionLogVerdict;
const named = (log: Record<string, unknown>) =>
  (log.affectedEntities as { gitCommit: string }[]).map((e) => e.gitCommit);

// A session that writes src/a.ts, runs the tests, and commits inside a shell call: the commit's
// committer time, 10:00:12, is inside the call's 10:00:11.5 to 10:00:12.4.
function writeTestCommit(repo: TempRepo, id = 'session-one') {
  const calls: ToolCall[] = [
    {
      name: 'Write',
      input: { file_path: join(repo.dir, 'src/a.ts'), content: 'export const a = 1;\n' },
      start: '2026-12-24T10:00:01.100Z',
      end: '2026-12-24T10:00:01.300Z',
      output: 'File created successfully',
    },
    {
      name: 'Bash',
      input: { command: 'pnpm test', description: 'Run the tests' },
      start: '2026-12-24T10:00:03.000Z',
      end: '2026-12-24T10:00:10.000Z',
      output: 'Tests 12 passed',
    },
    {
      name: 'Bash',
      input: { command: 'git add -A && git commit -q -m "a"' },
      start: '2026-12-24T10:00:11.500Z',
      end: '2026-12-24T10:00:12.400Z',
      output: '',
    },
  ];
  repo.write('src/a.ts', 'export const a = 1;\n');
  const sha = repo.commit('a', '2026-12-24T10:00:12Z');
  return { calls, sha, text: transcript(id, calls) };
}

describe('dunstan session-log, then dunstan check with no block', () => {
  it('a session that writes, tests and commits inside a shell call: pass, the write settled', async () => {
    const repo = newRepo();
    const { sha, text } = writeTestCommit(repo);
    const s = await sessionLog(repo, 'one', text);
    expect(s.code).toBe(0);
    expect(named(s.log)).toEqual([sha]);
    expect(s.out).toBe(
      [
        `dunstan session-log: wrote ${s.file}`,
        '  session: session-one',
        '  writes: 1; commands: 2 (kept by class, never by text)',
        '  paths outside the repository, dropped: 0',
        '  commits named: 1 of 1 on the branch since main',
        `    ${sha}`,
        `  size: ${Buffer.byteLength(text)} bytes read, ${Buffer.byteLength(s.bytes)} bytes written`,
        '',
      ].join('\n'),
    );

    const r = await check(repo, [s.file], { head: sha, commits: [sha], files: ['src/a.ts'] });
    expect(rows(r)).toEqual([
      ['file_written', 'src/a.ts', 'pass', undefined],
      ['command_run', 'test', 'unverifiable', 'command_local_only'],
      ['command_run', 'unclassified', 'unverifiable', 'command_unclassified'],
      ['commit_produced', sha, 'pass', undefined],
    ]);
    expect(member(r)).toEqual({ verdict: 'pass', reasons: [] });
    expect(r.record.predicate.verdict).toBe('pass');
    expect(r.code).toBe(0);
    expect(r.out).toContain('\nverdict: pass\nno handback block: verdict from 1 session log\n');
    expect(validateDraftRecord(r.record)).toEqual([]);
    expect(r.verified).toBe(0);
  });

  it('the log reads back to the same classes the commands had, and names paths relative to the root', async () => {
    const repo = newRepo();
    const { text } = writeTestCommit(repo);
    const s = await sessionLog(repo, 'one', text);
    const entry = readSessionLog(new TextEncoder().encode(s.bytes), {});
    expect(
      entry.events.map((e) => [e.toolName, e.paths?.[0]?.repoPath ?? e.class, e.pattern]),
    ).toEqual([
      ['Write', 'src/a.ts', undefined],
      ['Bash', 'test', 'test.package-manager'],
      ['Bash', 'unclassified', undefined],
    ]);
    expect(entry.counts.unmappedPaths).toBe(0);
    expect(entry.commits).toHaveLength(1);
  });

  it('a commit amended in a later shell call: only the final commit is named, and the verdict is pass', async () => {
    const repo = newRepo();
    const { calls, sha: first } = writeTestCommit(repo);
    repo.write('src/a.ts', 'export const a = 2;\n');
    repo.git(['add', '-A']);
    repo.git(['commit', '-q', '--amend', '--no-edit'], '2026-12-24T10:00:20Z');
    const final = repo.git(['rev-parse', 'HEAD']);
    expect(final).not.toBe(first);
    const amend: ToolCall = {
      name: 'Bash',
      input: { command: 'git commit -q --amend --no-edit' },
      start: '2026-12-24T10:00:19.900Z',
      end: '2026-12-24T10:00:20.300Z',
    };
    const s = await sessionLog(repo, 'one', transcript('session-one', [...calls, amend]));
    expect(named(s.log)).toEqual([final]);
    expect(s.bytes).not.toContain(first);

    const r = await check(repo, [s.file], { head: final, commits: [final], files: ['src/a.ts'] });
    expect(member(r)).toEqual({ verdict: 'pass', reasons: [] });
    expect(r.record.predicate.verdict).toBe('pass');
  });

  it("a person's commit after the session: the head is not named, unverifiable with head_not_in_session_logs", async () => {
    const repo = newRepo();
    const { sha, text } = writeTestCommit(repo);
    repo.write('src/b.ts', 'export const b = 1;\n');
    const person = repo.commit('b, by hand', '2026-12-24T11:00:00Z');
    const s = await sessionLog(repo, 'one', text);
    expect(named(s.log)).toEqual([sha]);
    expect(s.out).toContain('  commits named: 1 of 2 on the branch since main\n');

    const r = await check(repo, [s.file], {
      head: person,
      commits: [sha, person],
      files: ['src/a.ts', 'src/b.ts'],
    });
    expect(member(r)).toEqual({ verdict: 'unverifiable', reasons: ['head_not_in_session_logs'] });
    expect(r.code).toBe(2);
  });

  it('a commit the session made that was never pushed: fail, commit_not_in_pull_request, as today', async () => {
    const repo = newRepo();
    const { calls, sha: pushed } = writeTestCommit(repo);
    repo.write('src/c.ts', 'export const c = 1;\n');
    const local = repo.commit('c', '2026-12-24T10:00:30Z');
    const more: ToolCall = {
      name: 'Bash',
      input: { command: 'git add -A && git commit -q -m c' },
      start: '2026-12-24T10:00:29.800Z',
      end: '2026-12-24T10:00:30.100Z',
    };
    const s = await sessionLog(repo, 'one', transcript('session-one', [...calls, more]));
    expect(named(s.log)).toEqual([pushed, local]);

    const r = await check(repo, [s.file], { head: pushed, commits: [pushed], files: ['src/a.ts'] });
    expect(member(r)).toEqual({ verdict: 'fail', reasons: ['commit_not_in_pull_request'] });
    expect(r.code).toBe(1);
    expect(rows(r).at(-1)).toEqual([
      'commit_produced',
      local,
      'fail',
      'commit_not_in_pull_request',
    ]);
    // What a user sees.
    expect(r.out).toContain(
      '\nverdict: fail\nno handback block: verdict from 1 session log (commit_not_in_pull_request)\n',
    );
  });

  it('two sessions, the first writes and the second commits: each names only its own commits, and both logs give pass', async () => {
    const repo = newRepo();
    const first: ToolCall[] = [
      {
        name: 'Write',
        input: { file_path: join(repo.dir, 'src/a.ts'), content: 'export const a = 1;\n' },
        start: '2026-12-24T10:00:01Z',
        end: '2026-12-24T10:00:02Z',
      },
      {
        name: 'Edit',
        input: { file_path: join(repo.dir, 'src/b.ts'), old_string: 'x', new_string: 'y' },
        start: '2026-12-24T10:00:03Z',
        end: '2026-12-24T10:00:04Z',
      },
    ];
    const second: ToolCall[] = [
      {
        name: 'Bash',
        input: { command: 'git add -A && git commit -q -m "a and b"' },
        start: '2026-12-24T10:30:04.700Z',
        end: '2026-12-24T10:30:05.200Z',
      },
    ];
    repo.write('src/a.ts', 'export const a = 1;\n');
    repo.write('src/b.ts', 'export const b = 1;\n');
    const sha = repo.commit('a and b', '2026-12-24T10:30:05Z');
    const one = await sessionLog(repo, 'one', transcript('session-one', first));
    const two = await sessionLog(repo, 'two', transcript('session-two', second));
    expect(named(one.log)).toEqual([]);
    expect(named(two.log)).toEqual([sha]);

    const files = ['src/a.ts', 'src/b.ts'];
    const both = await check(repo, [one.file, two.file], { head: sha, commits: [sha], files });
    expect(member(both)).toEqual({ verdict: 'pass', reasons: [] });
    expect(rows(both)).toEqual([
      ['file_written', 'src/a.ts', 'pass', undefined],
      ['file_written', 'src/b.ts', 'pass', undefined],
      ['command_run', 'unclassified', 'unverifiable', 'command_unclassified'],
      ['commit_produced', sha, 'pass', undefined],
    ]);
    const onlyFirst = await check(repo, [one.file], { head: sha, commits: [sha], files });
    expect(member(onlyFirst)).toEqual({
      verdict: 'unverifiable',
      reasons: ['head_not_in_session_logs'],
    });
  });
});

describe('which commits a session names', () => {
  it('a shell call that never returned has no window: its commit is not named', async () => {
    const repo = newRepo();
    const { calls, sha } = writeTestCommit(repo);
    const unfinished = calls.map((c, i): ToolCall => {
      if (i !== 2) return c;
      const { end: _end, ...open } = c;
      return open;
    });
    const s = await sessionLog(repo, 'one', transcript('session-one', unfinished));
    expect(named(s.log)).toEqual([]);
    expect(s.bytes).not.toContain(sha);
  });

  it("git's whole seconds: a commit at 10:00:12 counts for a call from 10:00:12.9 to 10:00:13.1", async () => {
    const repo = newRepo();
    repo.write('src/a.ts', 'x\n');
    const sha = repo.commit('a', '2026-12-24T10:00:12Z');
    const call: ToolCall = {
      name: 'Bash',
      input: { command: 'git commit -qam a' },
      start: '2026-12-24T10:00:12.900Z',
      end: '2026-12-24T10:00:13.100Z',
    };
    expect(named((await sessionLog(repo, 'one', transcript('s', [call]))).log)).toEqual([sha]);
    const before: ToolCall = { ...call, start: '2026-12-24T10:00:13.000Z' };
    expect(named((await sessionLog(repo, 'two', transcript('s', [before]))).log)).toEqual([]);
  });

  it('only a shell tool opens a window: a commit made during a Write is not named', async () => {
    const repo = newRepo();
    repo.write('src/a.ts', 'x\n');
    repo.commit('a', '2026-12-24T10:00:12Z');
    const call: ToolCall = {
      name: 'Write',
      input: { file_path: join(repo.dir, 'src/a.ts'), content: 'x' },
      start: '2026-12-24T10:00:11Z',
      end: '2026-12-24T10:00:13Z',
    };
    expect(named((await sessionLog(repo, 'one', transcript('s', [call]))).log)).toEqual([]);
  });

  it('what the rule cannot tell: a person who commits in the same second as a shell call is counted', async () => {
    const repo = newRepo();
    repo.write('src/a.ts', 'x\n');
    const person = repo.commit('by hand, in another terminal', '2026-12-24T10:00:05Z');
    const call: ToolCall = {
      name: 'Bash',
      input: { command: 'pnpm test' },
      start: '2026-12-24T10:00:04Z',
      end: '2026-12-24T10:00:06Z',
    };
    expect(named((await sessionLog(repo, 'one', transcript('s', [call]))).log)).toEqual([person]);
  });

  it("what the rule cannot tell: a rebase inside a shell call names every commit it rewrote, a person's too", async () => {
    const repo = newRepo();
    repo.write('src/p.ts', 'by hand\n');
    repo.commit('by hand', '2026-12-24T08:00:00Z');
    repo.git(['checkout', '-q', 'main']);
    repo.write('docs/main.md', 'main moved\n');
    repo.commit('main moves', '2026-12-24T09:30:00Z');
    repo.git(['checkout', '-q', 'feature']);
    repo.git(['rebase', '-q', 'main'], '2026-12-24T10:00:05Z');
    const rebased = repo.git(['rev-parse', 'HEAD']);
    const call: ToolCall = {
      name: 'Bash',
      input: { command: 'git rebase main' },
      start: '2026-12-24T10:00:04Z',
      end: '2026-12-24T10:00:06Z',
    };
    expect(named((await sessionLog(repo, 'one', transcript('s', [call]))).log)).toEqual([rebased]);
  });

  it('what the rule cannot tell: a commit whose clock differs from the transcript is missed', async () => {
    const repo = newRepo();
    repo.write('src/a.ts', 'x\n');
    repo.commit('a, made inside the call, on a clock one minute behind', '2026-12-24T09:59:05Z');
    const call: ToolCall = {
      name: 'Bash',
      input: { command: 'git commit -qam a' },
      start: '2026-12-24T10:00:04Z',
      end: '2026-12-24T10:00:06Z',
    };
    expect(named((await sessionLog(repo, 'one', transcript('s', [call]))).log)).toEqual([]);
  });

  it('a commit made by a script that runs for minutes inside one call is named', async () => {
    const repo = newRepo();
    repo.write('src/a.ts', 'x\n');
    const sha = repo.commit('a', '2026-12-24T10:07:42Z');
    const call: ToolCall = {
      name: 'Bash',
      input: { command: './scripts/release.sh' },
      start: '2026-12-24T10:00:00Z',
      end: '2026-12-24T10:09:00Z',
    };
    expect(named((await sessionLog(repo, 'one', transcript('s', [call]))).log)).toEqual([sha]);
  });
});

// Made for this test: each is plainly fake and fits no provider's token format.
const FAKE = {
  command: 'ghp_FAKE-dunstan232-command-not-a-token',
  content: 'FAKE-dunstan232-file-content-not-a-secret',
  prompt: 'FAKE-dunstan232-prompt-not-a-secret',
  output: 'FAKE-password-dunstan232-tool-output',
  outside: 'FAKE-dunstan232-outside-path-not-a-secret',
  thinking: 'sk-ant-FAKE-dunstan232-thinking-not-a-key',
};

describe('what the written log keeps', () => {
  it('no secret from a command, a file content, a prompt, a tool output, thinking or an outside path', async () => {
    const repo = newRepo();
    const calls: ToolCall[] = [
      {
        name: 'Bash',
        input: { command: `pnpm test -- --api-key=${FAKE.command}`, description: 'tests' },
        start: '2026-12-24T10:00:01Z',
        end: '2026-12-24T10:00:02Z',
        output: `connected with ${FAKE.output}`,
      },
      {
        name: 'Write',
        input: { file_path: join(repo.dir, 'src/a.ts'), content: FAKE.content },
        start: '2026-12-24T10:00:03Z',
        end: '2026-12-24T10:00:04Z',
      },
      {
        name: 'Write',
        input: { file_path: `/home/someone/${FAKE.outside}/creds`, content: 'x' },
        start: '2026-12-24T10:00:05Z',
        end: '2026-12-24T10:00:06Z',
      },
      {
        name: 'Read',
        input: { file_path: `/home/someone/${FAKE.outside}/other` },
        start: '2026-12-24T10:00:07Z',
        end: '2026-12-24T10:00:08Z',
        output: FAKE.output,
      },
    ];
    const text = transcript('session-secrets', calls, {
      prompt: `Use ${FAKE.prompt}`,
      answer: `I will use ${FAKE.prompt}`,
      thinking: FAKE.thinking,
    });
    for (const needle of Object.values(FAKE)) expect(text).toContain(needle);
    const s = await sessionLog(repo, 'secrets', text);
    expect(s.code).toBe(0);
    for (const needle of secretNeedles(Object.values(FAKE))) {
      expect(s.bytes).not.toContain(needle);
      expect(s.out + s.err).not.toContain(needle);
    }
    expect(s.bytes).not.toContain('pnpm');
    expect(s.bytes).not.toContain('"command"');
    expect(s.bytes).not.toContain(repo.dir);
    expect(s.bytes).not.toContain('/home/someone');
    expect(s.out).toContain('  paths outside the repository, dropped: 1\n');
    expect(s.out).toContain('  writes: 2; commands: 1 (kept by class, never by text)\n');
  });

  it('the members it writes, and nothing else', async () => {
    const repo = newRepo();
    const { text } = writeTestCommit(repo);
    const s = await sessionLog(repo, 'one', text);
    expect(Object.keys(s.log)).toEqual([
      'dunstanSessionLog',
      'sessionId',
      'parentSessionId',
      'provider',
      'affectedEntities',
      'timeline',
    ]);
    const inputs = (s.log.timeline as { tool_input: Record<string, string> }[]).map((e) =>
      Object.keys(e.tool_input).sort(),
    );
    expect(inputs).toEqual([
      ['file_path'],
      ['file_path'],
      ['commandClass', 'commandPattern'],
      ['commandClass', 'commandPattern'],
      ['commandClass'],
      ['commandClass'],
    ]);
  });
});

describe('what it refuses', () => {
  it('a missing --from or --out is a usage error, and nothing is written', async () => {
    const sink = { out: '', err: '' };
    expect(await main(['session-log', '--out', '/nonexistent/x.json'], io(sink))).toBe(3);
    expect(sink.err).toContain('dunstan: session-log needs --from <transcript.jsonl>');
  });

  it('a directory that is not a git repository: an error, exit 3', async () => {
    const repo = newRepo();
    rmSync(join(repo.dir, '.git'), { recursive: true, force: true });
    writeFileSync(join(repo.dir, 't.jsonl'), transcript('s', []));
    const sink = { out: '', err: '' };
    const code = await main(
      [
        'session-log',
        '--from',
        join(repo.dir, 't.jsonl'),
        '--repo-root',
        repo.dir,
        '--out',
        join(repo.dir, 'o.json'),
      ],
      io(sink),
    );
    expect(code).toBe(3);
    expect(sink.err).toContain('dunstan: not a git repository:');
  });

  it('a file that is not JSON Lines: a usage error naming the line', async () => {
    const repo = newRepo();
    const s = await sessionLog(repo, 'bad', '{"type":"user"}\nnot json\n');
    expect(s.code).toBe(3);
    expect(s.err).toContain('--from');
    expect(s.err).toContain('line 2 is not JSON');
  });
});

describe('dunstan check --session-log <transcript.jsonl>', () => {
  it('refuses it, names the new command and the exact line to run, and writes no record', async () => {
    const repo = newRepo();
    const { text, sha } = writeTestCommit(repo);
    const from = join(repo.dir, '.git', 'abc.jsonl');
    writeFileSync(from, text);
    const fake = fakeGitHub({ pr: basePullRequest({ body: NO_BLOCK, head: { sha } }) });
    const sink = { out: '', err: '' };
    const out = join(repo.dir, '.git', 'r.json');
    const code = await main(
      [
        'check',
        '--repo',
        REPO,
        '--pr',
        '7',
        '--report-pr-body',
        '--out',
        out,
        '--session-log',
        from,
      ],
      io(sink, { fetch: fake.fetch }),
    );
    expect(code).toBe(3);
    // Exactly the refusal and the lines to run, without the usage text below it.
    expect(sink.err).toBe(
      `dunstan: --session-log ${from}: is a transcript (JSON Lines), not a session log; check does not convert one.\n` +
        'Convert it in a checkout of the repository the session worked in, then give the log it writes:\n' +
        `  dunstan session-log --from ${from} --out abc.session-log.json\n` +
        '  dunstan check ... --session-log abc.session-log.json\n',
    );
    expect(fake.requests).toEqual([]);
  });
});
