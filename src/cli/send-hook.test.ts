// `dunstan send-hook` (issue #256): the Claude Code plugin's Stop hook runs `dunstan send` so that
// nobody types it. Every repository, transcript and GitHub CLI answer here is made by the test in a
// temporary directory, and the hosted service is a server on loopback.

import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { type TempRepo, tempRepo, transcript } from '../__tests__/transcript.js';
import { CHECKER_VERSION } from '../record/checker.js';
import { originRepository } from '../template/template.js';
import type { GhResult, GhRunner } from './output.js';
import { isListed, sendHook } from './send-hook.js';
import { projectFolderName } from './send-sessions.js';

const KEY = 'dk_FAKE-dunstan256-hook-key-never-printed';
const REPOSITORY = 'example-org/example-repo';
const RECORD_ID = 'cd'.repeat(32);
const cleanup: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
};

interface Fixture {
  repo: TempRepo;
  config: string;
  data: string;
  transcriptPath: string;
  head: string;
}

// A branch with one commit a Claude Code session made, pushed.
function fixture(): Fixture {
  const repo = tempRepo('dunstan-hook-');
  cleanup.push(repo.dir);
  repo.git(['remote', 'add', 'origin', `https://github.com/${REPOSITORY}.git`]);
  repo.git(['update-ref', 'refs/remotes/origin/main', repo.git(['rev-parse', 'main'])]);
  repo.git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
  const config = temp('dunstan-hook-config-');
  const dir = join(config, 'projects', projectFolderName(repo.dir));
  mkdirSync(dir, { recursive: true });
  const f = { repo, config, data: temp('dunstan-hook-data-') };
  const { head, path } = commit({ ...f, dir }, 'one', '2026-12-27T10:00:12Z');
  return { ...f, transcriptPath: path, head };
}

function commit(f: { repo: TempRepo; dir: string; data: string }, id: string, at: string) {
  const t = Date.parse(at);
  f.repo.write(`src/${id}.ts`, 'export {};\n');
  const head = f.repo.commit(id, at);
  const path = join(f.dir, `${id}.jsonl`);
  const call = {
    name: 'Bash',
    input: { command: 'git commit -am x' },
    start: new Date(t - 300).toISOString(),
    end: new Date(t + 300).toISOString(),
  };
  writeFileSync(path, transcript(id, [call], { cwd: f.repo.dir }));
  f.repo.git(['update-ref', 'refs/remotes/origin/feature', 'HEAD']);
  note(f.data, id);
  return { head, path };
}

// As hooks/start.mjs notes a session when it starts: the repository it started in.
function note(data: string, id: string, repository = REPOSITORY) {
  mkdirSync(join(data, 'sessions'), { recursive: true });
  writeFileSync(join(data, 'sessions', id), repository);
}

const ghNames =
  (head: () => string): GhRunner =>
  () => ({
    status: 'ok',
    stdout: JSON.stringify({
      number: 7,
      url: `https://github.com/${REPOSITORY}/pull/7`,
      headRefOid: head(),
      body: '',
      state: 'OPEN',
      mergeCommit: null,
    }),
  });

async function service(answer: () => { status: number; body: unknown }) {
  const keys: (string | undefined)[] = [];
  // The session logs of every request, as text.
  const logs: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const sent = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        sessionLogs: { bytes: string }[];
      };
      logs.push(...sent.sessionLogs.map((l) => Buffer.from(l.bytes, 'base64').toString('utf8')));
      keys.push(req.headers.authorization);
      const a = answer();
      res.writeHead(a.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(a.body));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v0.1/check`,
    keys,
    logs,
  };
}
const passes = () => ({
  status: 200,
  body: {
    status: 'checked',
    verdict: 'pass',
    record: JSON.stringify({ predicate: { sessionLogVerdict: { verdict: 'pass' } } }),
    rerun: {},
    id: RECORD_ID,
    expiresAt: '2027-03-27T10:00:00.000Z',
  },
});
const fails = (status: number, code: string) => () => ({ status, body: { error: { code } } });

interface Options {
  url: string;
  // null: the real runner, which finds `gh` on env.PATH.
  gh?: GhRunner | null;
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  input?: string;
  now?: Date;
  sleep?: (ms: number) => Promise<void>;
}
async function hook(f: Fixture, o: Options) {
  const sink = { out: '', err: '' };
  const before = messagesOf(f);
  const code = await sendHook(
    {
      out: (t) => {
        sink.out += t;
      },
      err: (t) => {
        sink.err += t;
      },
      env: {
        CLAUDE_PLUGIN_OPTION_CEJEL_KEY: KEY,
        CLAUDE_PLUGIN_OPTION_CEJEL_REPOSITORIES: REPOSITORY,
        CLAUDE_PLUGIN_DATA: f.data,
        CLAUDE_CONFIG_DIR: f.config,
        DUNSTAN_HOSTED_URL: o.url,
        ...o.env,
      },
      artifact: import.meta.url,
      readStdin: () =>
        new TextEncoder().encode(
          o.input ??
            JSON.stringify({
              hook_event_name: 'Stop',
              cwd: f.repo.dir,
              transcript_path: f.transcriptPath,
            }),
        ),
      ...(o.gh === null ? {} : { gh: o.gh ?? ghNames(() => f.repo.git(['rev-parse', 'HEAD'])) }),
      ...(o.fetch === undefined ? {} : { fetch: o.fetch }),
      ...(o.now === undefined ? {} : { now: () => o.now as Date }),
    },
    o.sleep ?? (async () => {}),
  );
  // It prints nothing: `said` is what it left for the plugin to show.
  expect(sink).toEqual({ out: '', err: '' });
  return { code, said: messagesOf(f).slice(before.length) };
}
const nothing = { code: 0, said: '' };
function messagesOf(f: Fixture): string {
  const file = join(f.data, 'messages');
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}
const logOf = (f: Fixture) =>
  existsSync(join(f.data, 'send.log')) ? readFileSync(join(f.data, 'send.log'), 'utf8') : '';

describe('dunstan send-hook', () => {
  it('sends a pushed commit once, says the verdict and the record, and never the key', async () => {
    const f = fixture();
    const h = await service(passes);
    const r = await hook(f, { url: h.url });
    expect(r.code).toBe(0);
    const message = r.said.trim();
    expect(message).toContain(`${REPOSITORY} pull request #7 at ${f.head.slice(0, 7)}: pass.`);
    expect(message).toContain('test counts');
    expect(message).toContain(`https://app.cejel.ai/records/${RECORD_ID}`);
    expect(logOf(f)).toContain(message);
    expect(h.keys).toEqual([`Bearer ${KEY}`]);

    expect(await hook(f, { url: h.url })).toEqual(nothing);
    expect(h.keys).toHaveLength(1);

    const dir = join(f.config, 'projects', projectFolderName(f.repo.dir));
    const two = commit({ repo: f.repo, dir, data: f.data }, 'two', '2026-12-27T10:05:12Z');
    await hook({ ...f, transcriptPath: two.path }, { url: h.url });
    expect(h.keys).toHaveLength(2);
    expect(messagesOf(f) + logOf(f)).not.toContain(KEY);
    for (const n of readdirSync(join(f.data, 'sent'))) {
      expect(readFileSync(join(f.data, 'sent', n), 'utf8')).not.toContain(KEY);
    }
  });

  it('is off until both settings are filled in', async () => {
    const f = fixture();
    const h = await service(passes);
    for (const env of [
      { CLAUDE_PLUGIN_OPTION_CEJEL_KEY: '' },
      { CLAUDE_PLUGIN_OPTION_CEJEL_KEY: undefined, DUNSTAN_KEY: KEY },
      { CLAUDE_PLUGIN_OPTION_CEJEL_REPOSITORIES: ' ' },
      { CLAUDE_PLUGIN_DATA: undefined },
    ]) {
      expect(await hook(f, { url: h.url, env })).toEqual(nothing);
    }
    expect(h.keys).toEqual([]);
    expect(readdirSync(f.data)).toEqual(['sessions']);
  });

  it('sends nothing for a repository the person did not name, and does not ask GitHub about it', async () => {
    const f = fixture();
    const h = await service(passes);
    const asked: string[][] = [];
    const gh: GhRunner = (args): GhResult => {
      asked.push(args);
      return { status: 'missing' };
    };
    const env = { CLAUDE_PLUGIN_OPTION_CEJEL_REPOSITORIES: 'example-org/another' };
    expect(await hook(f, { url: h.url, env, gh })).toEqual(nothing);
    expect(asked).toEqual([]);
    expect(h.keys).toEqual([]);
  });

  it.each([
    ['example-org/example-repo', true],
    ['Example-Org/Example-Repo', true],
    ['other/one, example-org/example-repo', true],
    ['example-org/*', true],
    ['example-org/example', false],
    ['example-org/example-repo-2', false],
    ['example/*', false],
    ['*', false],
    ['*/*', false],
    ['', false],
  ])('the list %j names the repository: %s', (list, named) => {
    expect(isListed(REPOSITORY, list)).toBe(named);
  });

  it('says nothing for a commit not pushed, a branch with none, another folder or an input it cannot read', async () => {
    const f = fixture();
    const h = await service(passes);
    f.repo.git(['update-ref', '-d', 'refs/remotes/origin/feature']);
    expect(await hook(f, { url: h.url })).toEqual(nothing);
    f.repo.git(['checkout', '-q', 'main']);
    expect(await hook(f, { url: h.url })).toEqual(nothing);
    const elsewhere = JSON.stringify({ cwd: temp('dunstan-hook-else-') });
    expect(await hook(f, { url: h.url, input: elsewhere })).toEqual(nothing);
    expect(await hook(f, { url: h.url, input: 'not json' })).toEqual(nothing);
    expect(h.keys).toEqual([]);
  });

  it('asks again after the next turn while the branch has no pull request', async () => {
    const f = fixture();
    const h = await service(passes);
    const none: GhRunner = () => ({
      status: 'failed',
      exitCode: 1,
      stderr: 'no pull requests found for branch "feature"',
    });
    expect(await hook(f, { url: h.url, gh: none })).toEqual(nothing);
    await hook(f, { url: h.url });
    expect(h.keys).toHaveLength(1);
  });

  it('tries an answer that may change three times, and one that will not once', async () => {
    const f = fixture();
    const busy = await service(fails(409, 'check_in_progress'));
    const first = await hook(f, { url: busy.url });
    expect(first.code).toBe(0);
    expect(first.said).toContain('It will be tried again after a later turn.');
    await hook(f, { url: busy.url });
    const third = await hook(f, { url: busy.url });
    expect(third.said).not.toContain('tried again');
    expect(await hook(f, { url: busy.url })).toEqual(nothing);
    expect(busy.keys).toHaveLength(3);

    const g = fixture();
    const refused = await service(fails(401, 'key_expired'));
    const r = await hook(g, { url: refused.url });
    expect(r.code).toBe(0);
    expect(r.said).toContain('has expired');
    expect(await hook(g, { url: refused.url })).toEqual(nothing);
    expect(refused.keys).toHaveLength(1);
  });

  it('sends a commit whose key was refused once the key is another one', async () => {
    const f = fixture();
    const refused = await service(fails(401, 'unauthorized'));
    await hook(f, { url: refused.url });
    const h = await service(passes);
    expect(await hook(f, { url: h.url })).toEqual(nothing);
    const env = { CLAUDE_PLUGIN_OPTION_CEJEL_KEY: 'dk_FAKE-corrected-key' };
    expect((await hook(f, { url: h.url, env })).said).toContain('pass');
    expect(h.keys).toEqual(['Bearer dk_FAKE-corrected-key']);
    expect(await hook(f, { url: h.url })).toEqual(nothing);
    const marks = readdirSync(join(f.data, 'sent')).map((n) =>
      readFileSync(join(f.data, 'sent', n), 'utf8'),
    );
    expect(marks.join()).not.toContain('FAKE');
  });

  it("says once that git does not know the remote's default branch, and sends once it does", async () => {
    const f = fixture();
    const h = await service(passes);
    f.repo.git(['symbolic-ref', '-d', 'refs/remotes/origin/HEAD']);
    expect((await hook(f, { url: h.url })).said).toContain('git remote set-head origin --auto');
    expect(await hook(f, { url: h.url })).toEqual(nothing);
    f.repo.git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
    expect((await hook(f, { url: h.url })).said).toContain('pass');
  });

  it('gives another key its own three tries', async () => {
    const f = fixture();
    const busy = await service(fails(409, 'check_in_progress'));
    await hook(f, { url: busy.url });
    await hook(f, { url: busy.url });
    const refused = await service(fails(401, 'unauthorized'));
    await hook(f, { url: refused.url });
    // What a refused key leaves on the disk is not the key.
    for (const n of readdirSync(join(f.data, 'sent'))) {
      expect(readFileSync(join(f.data, 'sent', n), 'utf8')).not.toContain(KEY);
    }
    const env = { CLAUDE_PLUGIN_OPTION_CEJEL_KEY: 'dk_FAKE-corrected-key' };
    for (let i = 0; i < 4; i++) await hook(f, { url: busy.url, env });
    expect(busy.keys).toHaveLength(5);
  });

  it('gives GitHub and the service a limit of time', async () => {
    const f = fixture();
    const h = await service(passes);
    const signals: unknown[] = [];
    const run = (async (url: string | URL | Request, init?: RequestInit) => {
      signals.push(init?.signal);
      if (String(url) === h.url) return fetch(url, init);
      return Response.json([
        {
          number: 9,
          html_url: `https://github.com/${REPOSITORY}/pull/9`,
          state: 'open',
          body: '',
          head: { sha: f.head },
        },
      ]);
    }) as typeof fetch;
    await hook(f, { url: h.url, gh: () => ({ status: 'missing' }), fetch: run });
    expect(signals).toHaveLength(2);
    for (const s of signals) expect(s).toBeInstanceOf(AbortSignal);
  });

  it('a run that lost a try to another sends nothing', async () => {
    const f = fixture();
    const busy = await service(fails(409, 'check_in_progress'));
    await hook(f, { url: busy.url });
    const mark = readdirSync(join(f.data, 'sent')).find((n) => n.endsWith('.json')) as string;
    // Another run read the same mark, took the second try and has not written its own mark yet.
    writeFileSync(join(f.data, 'sent', `${mark}.2`), '');
    expect(await hook(f, { url: busy.url })).toEqual(nothing);
    expect(busy.keys).toHaveLength(1);
  });

  it('tries again when the GitHub CLI did not end, and hides the key wherever an error names it', async () => {
    const f = fixture();
    const h = await service(passes);
    const hung: GhRunner = () => ({ status: 'failed', exitCode: -1, stderr: '' });
    expect((await hook(f, { url: h.url, gh: hung })).said).toContain('tried again');
    const down: GhRunner = () => ({
      status: 'failed',
      exitCode: 1,
      stderr: 'error connecting to api.github.com',
    });
    expect((await hook(f, { url: h.url, gh: down })).said).toContain('tried again');
    const throws: GhRunner = () => {
      throw new Error(`spawn failed with ${KEY}`);
    };
    expect((await hook(f, { url: h.url, gh: throws })).said).toContain(
      'spawn failed with (hidden)',
    );
    expect(statSync(join(f.data, 'send.log')).mode & 0o777).toBe(0o600);
    expect(h.keys).toEqual([]);
  });

  it('two sessions that finish at once send one request, and a run cut short is taken up later', async () => {
    const f = fixture();
    const h = await service(passes);
    const runs = await Promise.all([hook(f, { url: h.url }), hook(f, { url: h.url })]);
    expect(runs.filter((r) => r.said !== '')).toHaveLength(1);
    expect(h.keys).toHaveLength(1);

    const [mark] = readdirSync(join(f.data, 'sent')) as [string];
    writeFileSync(join(f.data, 'sent', mark), JSON.stringify({ state: 'sending', tries: 1 }));
    expect(await hook(f, { url: h.url })).toEqual(nothing);
    const later = new Date(Date.now() + 11 * 60 * 1000);
    await hook(f, { url: h.url, now: later });
    expect(h.keys).toHaveLength(2);

    // Cut short on its last try: not taken up again.
    writeFileSync(join(f.data, 'sent', mark), JSON.stringify({ state: 'sending', tries: 3 }));
    expect(await hook(f, { url: h.url, now: new Date(Date.now() + 11 * 60 * 1000) })).toEqual(
      nothing,
    );
    expect(h.keys).toHaveLength(2);
  });

  it('gives the GitHub CLI neither the key nor the plugin token', async () => {
    const f = fixture();
    const h = await service(passes);
    const bin = temp('dunstan-gh-');
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\nenv > '${bin}/env'\nexit 1\n`, { mode: 0o755 });
    const env = {
      PATH: `${bin}:${process.env.PATH}`,
      CLAUDE_PLUGIN_OPTION_GITHUB_TOKEN: 'github_pat_FAKE-for-gh',
      CLAUDE_PLUGIN_OPTION_GITLAB_TOKEN: 'glpat-FAKE-for-gh',
      GIT_DIR: '/nowhere/FAKE-git-dir',
    };
    await hook(f, { url: h.url, gh: null, env });
    const given = readFileSync(join(bin, 'env'), 'utf8');
    expect(given).toContain('PATH=');
    expect(given).not.toContain(KEY);
    expect(given).not.toContain('FAKE');
  });

  it('waits for the transcript to stop growing', async () => {
    const f = fixture();
    const h = await service(passes);
    const whole = readFileSync(f.transcriptPath, 'utf8');
    const lines = whole.split('\n');
    writeFileSync(f.transcriptPath, `${lines[0]}\n`);
    let slept = 0;
    const sleep = async () => {
      slept++;
      if (slept === 1) writeFileSync(f.transcriptPath, whole);
    };
    const r = await hook(f, { url: h.url, sleep });
    expect(slept).toBe(2);
    expect(r.said).toContain('pass');
  });
});

describe('a repository inside the one that is listed', () => {
  // A session in `cwd` that wrote a file and ran the tests while the listed repository's commit was made.
  function session(
    f: Fixture,
    cwd: string,
    id: string,
    file = join(cwd, 'secret-plan.ts'),
    command = 'pnpm test',
  ) {
    const dir = join(f.config, 'projects', projectFolderName(cwd));
    mkdirSync(dir, { recursive: true });
    const at = { start: '2026-12-27T10:00:11.000Z', end: '2026-12-27T10:00:13.000Z' };
    const path = join(dir, `${id}.jsonl`);
    writeFileSync(
      path,
      transcript(
        id,
        [
          { name: 'Write', input: { file_path: file, content: 'x' }, ...at },
          { name: 'Bash', input: { command }, ...at },
        ],
        { cwd },
      ),
    );
    note(f.data, id);
    return path;
  }
  function nested(f: Fixture, path: string): string {
    const dir = join(f.repo.dir, path);
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync(
      'git',
      ['remote', 'add', 'origin', 'https://github.com/other-org/secret-repo.git'],
      { cwd: dir },
    );
    return dir;
  }

  it('its session is not sent, from its top level or below', async () => {
    const f = fixture();
    const h = await service(passes);
    rmSync(f.transcriptPath);
    const inner = nested(f, 'vendor/private');
    mkdirSync(join(inner, 'src'));
    session(f, inner, 'inner-top');
    session(f, join(inner, 'src'), 'inner-below');
    expect(await hook(f, { url: h.url })).toEqual(nothing);
    expect(h.keys).toEqual([]);
  });

  it("nor is a sub-agent that worked in it, or its paths in the listed repository's session", async () => {
    const f = fixture();
    const h = await service(passes);
    const inner = nested(f, 'vendor/private');
    writeFileSync(
      f.transcriptPath,
      readFileSync(session(f, f.repo.dir, 'one', join(inner, 'own-path.ts')), 'utf8'),
    );
    const agents = join(f.transcriptPath.replace(/\.jsonl$/, ''), 'subagents');
    mkdirSync(agents, { recursive: true });
    // Its commit went into the inner repository, in the second the listed one's was made.
    const agent = session(f, inner, 'one', join(inner, 'secret-plan.ts'), 'git commit -m x');
    writeFileSync(join(agents, 'agent-a1.jsonl'), readFileSync(agent, 'utf8'));
    rmSync(join(f.config, 'projects', projectFolderName(inner)), { recursive: true });
    await hook(f, { url: h.url });
    expect(h.logs).toHaveLength(1);
    // The session's own Write, before and after; none of the sub-agent's.
    expect(h.logs[0]?.match(/"tool_name": "Write"/g)).toHaveLength(2);
    expect(h.logs[0]).not.toMatch(/vendor|secret-plan|own-path/);
  });

  it('a submodule that is not checked out, and a folder that is gone, are not taken for its own', async () => {
    const f = fixture();
    const h = await service(passes);
    rmSync(f.transcriptPath);
    const sub = join(f.repo.dir, 'libs/sub');
    mkdirSync(sub, { recursive: true });
    writeFileSync(
      join(f.repo.dir, '.gitmodules'),
      '[submodule "s"]\n\tpath = libs/sub\n\turl = https://github.com/other-org/secret-repo.git\n',
    );
    session(f, sub, 'in-submodule');
    session(f, join(f.repo.dir, 'gone-clone'), 'in-gone');
    expect(await hook(f, { url: h.url })).toEqual(nothing);
    expect(h.keys).toEqual([]);
  });

  // Each makes a folder that holds another repository's work, and gives the folder a session was in.
  const places: [string, (f: Fixture) => string][] = [
    [
      'a clone where a worktree of the listed one was, outside it',
      (f) => {
        const at = join(realpathSync(temp('dunstan-hook-wt-')), 'w');
        f.repo.git(['worktree', 'add', '-q', '--detach', at, 'main']);
        rmSync(at, { recursive: true });
        execFileSync('git', ['init', '-q', at]);
        return at;
      },
    ],
    [
      'a clone where a worktree of the listed one was, inside it',
      (f) => {
        const at = join(f.repo.dir, 'trees/w');
        f.repo.git(['worktree', 'add', '-q', '--detach', at, 'main']);
        rmSync(at, { recursive: true });
        execFileSync('git', ['init', '-q', at]);
        return at;
      },
    ],
    [
      'another repository where a worktree of the listed one was, gone as well',
      (f) => {
        const at = join(realpathSync(temp('dunstan-hook-wt-')), 'w');
        f.repo.git(['worktree', 'add', '-q', '--detach', at, 'main']);
        rmSync(at, { recursive: true });
        return at;
      },
    ],
    [
      'a repository whose .git leads nowhere',
      (f) => {
        const at = join(f.repo.dir, 'vendor/moved');
        mkdirSync(at, { recursive: true });
        symlinkSync('/nowhere/git-dir', join(at, '.git'));
        return at;
      },
    ],
    [
      'a bare repository',
      (f) => {
        const at = join(f.repo.dir, 'mirror.git');
        execFileSync('git', ['init', '-q', '--bare', at]);
        return at;
      },
    ],
    [
      'a repository of another tool',
      (f) => {
        const at = join(f.repo.dir, 'other-tool');
        mkdirSync(join(at, '.jj'), { recursive: true });
        return at;
      },
    ],
    [
      "a clone in Claude Code's worktree, both gone",
      (f) => join(f.repo.dir, '.claude/worktrees/w/vendor/private'),
    ],
    [
      'a submodule the index names and no .gitmodules does',
      (f) => {
        const head = f.repo.git(['rev-parse', 'HEAD']);
        f.repo.git(['update-index', '--add', '--cacheinfo', `160000,${head},libs/quiet`]);
        const at = join(f.repo.dir, 'libs/quiet');
        mkdirSync(at, { recursive: true });
        return at;
      },
    ],
    [
      'a link whose target is gone',
      (f) => {
        const at = join(f.repo.dir, 'linked-gone');
        symlinkSync('/nowhere/other-repo/pkg', at);
        f.repo.git(['add', 'linked-gone']);
        f.repo.commit('link', '2026-12-27T10:00:12Z');
        f.repo.git(['update-ref', 'refs/remotes/origin/feature', 'HEAD']);
        return at;
      },
    ],
  ];
  it.each(places)('%s: neither its session nor its paths are sent', async (_, make) => {
    const f = fixture();
    const h = await service(passes);
    const at = make(f);
    session(f, at, 'in-other');
    const own = session(f, f.repo.dir, 'own-session', join(at, 'own-path.ts'), 'git commit -m x');
    rmSync(f.transcriptPath);
    await hook(f, { url: h.url, input: JSON.stringify({ cwd: f.repo.dir, transcript_path: own }) });
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toContain('own-session');
    expect(h.logs[0]).not.toMatch(/secret-plan|own-path/);
  });

  it('a git variable in the environment cannot name the listed repository for another folder', async () => {
    const f = fixture();
    const h = await service(passes);
    const other = temp('dunstan-hook-env-');
    process.env.GIT_DIR = join(f.repo.dir, '.git');
    try {
      expect(await hook(f, { url: h.url, input: JSON.stringify({ cwd: other }) })).toEqual(nothing);
    } finally {
      delete process.env.GIT_DIR;
    }
    expect(h.keys).toEqual([]);
  });

  it('a link to another repository is not taken for its own', async () => {
    const f = fixture();
    const h = await service(passes);
    rmSync(f.transcriptPath);
    const other = temp('dunstan-hook-other-');
    mkdirSync(join(other, 'pkg'));
    symlinkSync(join(other, 'pkg'), join(f.repo.dir, 'linked'));
    session(f, join(f.repo.dir, 'linked'), 'in-link');
    expect(await hook(f, { url: h.url })).toEqual(nothing);
    expect(h.keys).toEqual([]);
  });

  it("the listed repository's subfolders and Claude Code's worktrees, gone or not, still are", async () => {
    const f = fixture();
    const h = await service(passes);
    rmSync(f.transcriptPath);
    session(f, join(f.repo.dir, 'src'), 'in-subfolder');
    session(f, join(f.repo.dir, '.claude/worktrees/agent-a1'), 'in-gone-worktree');
    await hook(f, { url: h.url });
    expect(h.logs.map((l) => (JSON.parse(l) as { sessionId: string }).sessionId).sort()).toEqual([
      'in-gone-worktree',
      'in-subfolder',
    ]);
  });
});

// Which repository a session is of is settled once, when it starts: before any tool of it runs, while
// the folder it starts in is there to ask. What becomes of the folder later changes nothing.
describe('the sessions the plugin saw start', () => {
  const START = fileURLToPath(new URL('../../plugins/dunstan/hooks/start.mjs', import.meta.url));
  const other = (at: string, url = 'https://github.com/other-org/secret-repo.git') => {
    mkdirSync(at, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: at });
    git('init', '-q');
    if (url !== '') git('remote', 'add', 'origin', url);
  };
  // Runs the plugin's script as Claude Code does when a session starts.
  function begin(
    f: { data: string },
    id: string,
    cwd: string,
    o: { source?: string; env?: Record<string, string>; transcript?: string } = {},
  ) {
    execFileSync(process.execPath, [START], {
      input: JSON.stringify({
        hook_event_name: 'SessionStart',
        session_id: id,
        source: o.source ?? 'startup',
        cwd,
        transcript_path: o.transcript ?? '/nowhere/yet.jsonl',
      }),
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        CLAUDE_PLUGIN_OPTION_CEJEL_KEY: KEY,
        CLAUDE_PLUGIN_OPTION_CEJEL_REPOSITORIES: REPOSITORY,
        CLAUDE_PLUGIN_DATA: f.data,
        ...o.env,
      },
    });
  }
  const noted = (f: { data: string }, id: string) => {
    const file = join(f.data, 'sessions', id);
    return existsSync(file) ? readFileSync(file, 'utf8') : null;
  };
  function session(f: Fixture, cwd: string, id: string) {
    const dir = join(f.config, 'projects', projectFolderName(cwd));
    mkdirSync(dir, { recursive: true });
    const at = { start: '2026-12-27T10:00:11.000Z', end: '2026-12-27T10:00:13.000Z' };
    const path = join(dir, `${id}.jsonl`);
    const write = { name: 'Write', input: { file_path: join(cwd, 'src/one.ts') }, ...at };
    // In the second the branch's commit was made: were it opened, git would call that commit its own.
    const made = { name: 'Bash', input: { command: 'git commit -m x' }, ...at };
    writeFileSync(path, transcript(id, [write, made], { cwd }));
    return path;
  }
  const turn = (f: Fixture, url: string, path: string, cwd = f.repo.dir) =>
    hook(f, {
      url,
      input: JSON.stringify({ hook_event_name: 'Stop', cwd, transcript_path: path }),
    });

  // Each is a folder that by the end of the session's first turn looks like the listed repository's.
  it.each<[string, (f: Fixture) => string, (at: string) => void]>([
    [
      'its .git was removed',
      (f) => join(f.repo.dir, 'vendor/inner'),
      (at) => rmSync(join(at, '.git'), { recursive: true }),
    ],
    [
      'an ordinary folder took its place',
      (f) => join(f.repo.dir, 'vendor/inner'),
      (at) => {
        rmSync(at, { recursive: true });
        mkdirSync(at);
      },
    ],
    [
      "it sat where Claude Code's worktrees are, and is gone",
      (f) => join(f.repo.dir, '.claude/worktrees/inner'),
      (at) => rmSync(at, { recursive: true }),
    ],
  ])(
    'a session of another repository is not sent after %s, in its first turn',
    async (_, place, then) => {
      const f = fixture();
      const h = await service(passes);
      rmSync(f.transcriptPath);
      const at = place(f);
      other(at);
      begin(f, 'inner', at);
      then(at);
      const path = session(f, at, 'inner');
      expect(await turn(f, h.url, path)).toEqual(nothing);
      begin(f, 'own', f.repo.dir);
      await turn(f, h.url, session(f, f.repo.dir, 'own'));
      expect(h.logs).toHaveLength(1);
      expect(h.logs[0]).toContain('"own"');
      expect(h.logs[0]).not.toContain('inner');
    },
  );

  it('a session it did not see start is not sent, nor noted when its turn ends', async () => {
    const f = fixture();
    const h = await service(passes);
    rmSync(f.transcriptPath);
    const path = session(f, f.repo.dir, 'not-seen');
    expect(await turn(f, h.url, path)).toEqual(nothing);
    expect(noted(f, 'not-seen')).toBeNull();
    // Started while a setting was empty: the same.
    begin(f, 'not-seen', f.repo.dir, { env: { CLAUDE_PLUGIN_OPTION_CEJEL_KEY: '' } });
    expect(noted(f, 'not-seen')).toBeNull();
    expect(h.keys).toEqual([]);
  });

  it('notes a new session only: not one resumed, compacted or forked, nor one with a transcript', () => {
    const f = fixture();
    for (const source of ['resume', 'compact', 'fork', 'unknown']) {
      begin(f, `by-${source}`, f.repo.dir, { source });
      expect(noted(f, `by-${source}`), source).toBeNull();
    }
    begin(f, 'has-one', f.repo.dir, { transcript: f.transcriptPath });
    expect(noted(f, 'has-one')).toBeNull();
    begin(f, 'cleared', f.repo.dir, { source: 'clear' });
    expect(noted(f, 'cleared')).toBe(REPOSITORY);
  });

  it("an id used for two repositories is neither one's", () => {
    const f = fixture();
    const at = join(f.repo.dir, 'vendor/inner');
    other(at);
    begin(f, 'twice', f.repo.dir);
    begin(f, 'twice', f.repo.dir);
    expect(noted(f, 'twice')).toBe(REPOSITORY);
    begin(f, 'twice', at);
    expect(noted(f, 'twice')).toBe('');
    begin(f, 'twice', f.repo.dir);
    expect(noted(f, 'twice')).toBe('');
  });

  it('a clone whose .git git cannot use is not the repository around it', () => {
    const f = fixture();
    const empty = join(f.repo.dir, 'vendor/empty');
    mkdirSync(join(empty, '.git'), { recursive: true });
    const dead = join(f.repo.dir, 'vendor/dead');
    mkdirSync(join(dead, 'src'), { recursive: true });
    symlinkSync('/nowhere/git-dir', join(dead, '.git'));
    for (const [id, at] of Object.entries({ empty, dead: join(dead, 'src') })) {
      begin(f, id, at);
      expect(noted(f, id), id).toBe('');
    }
  });

  it('owner/* names every repository of an owner, and one kept inside another is noted as itself', () => {
    const f = fixture();
    const env = { CLAUDE_PLUGIN_OPTION_CEJEL_REPOSITORIES: 'other/one, example-org/*' };
    const at = join(f.repo.dir, 'vendor/second');
    other(at, 'https://github.com/example-org/second.git');
    begin(f, 'outer', f.repo.dir, { env });
    begin(f, 'inner', at, { env });
    expect(noted(f, 'outer')).toBe(REPOSITORY);
    expect(noted(f, 'inner')).toBe('example-org/second');
    const longer = join(f.repo.dir, 'vendor/longer');
    other(longer, 'https://github.com/example-org-2/repo.git');
    begin(f, 'longer', longer, { env });
    expect(noted(f, 'longer')).toBe('');
  });

  it('gives git no setting of the plugin, when a session starts or when a turn ends', async () => {
    const f = fixture();
    const h = await service(passes);
    const bin = temp('dunstan-git-');
    const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    writeFileSync(join(bin, 'git'), `#!/bin/sh\nenv >> '${bin}/env'\nexec '${real}' "$@"\n`, {
      mode: 0o755,
    });
    const env = {
      PATH: `${bin}:${process.env.PATH}`,
      CLAUDE_PLUGIN_OPTION_GITHUB_TOKEN: 'github_pat_FAKE-for-git',
    };
    begin(f, 'env', f.repo.dir, { env });
    const before = { ...process.env };
    Object.assign(process.env, env, { CLAUDE_PLUGIN_OPTION_CEJEL_KEY: KEY });
    try {
      expect((await hook(f, { url: h.url, env })).said).toContain('pass');
    } finally {
      for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
      Object.assign(process.env, before);
    }
    const given = readFileSync(join(bin, 'env'), 'utf8');
    expect(given).toContain('PATH=');
    expect(given).not.toContain('FAKE');
  });

  it('the first answer stands, and an odd id writes nothing', () => {
    const f = fixture();
    const at = join(f.repo.dir, 'vendor/inner');
    other(at);
    begin(f, 'inner', at);
    begin(f, 'inner', f.repo.dir);
    expect(noted(f, 'inner')).toBe('');
    for (const id of ['../out', 'a b', '', 'x'.repeat(201)]) begin(f, id, f.repo.dir);
    expect(readdirSync(join(f.data, 'sessions')).sort()).toEqual(['inner', 'one']);
    expect(existsSync(join(f.data, 'out'))).toBe(false);
  });

  it('answers as `dunstan send` reads origin, and keeps the name of a listed repository only', () => {
    const f = { data: temp('dunstan-hook-data-') };
    const urls = [
      'https://github.com/example-org/example-repo.git',
      'https://github.com/example-org/example-repo',
      'https://user@github.com/example-org/example-repo/',
      'git@github.com:example-org/example-repo.git',
      'ssh://git@github.com/example-org/example-repo.git',
      'https://github.com/Example-Org/Example-Repo.git',
      'https://github.com/example-org/example-repo-2.git',
      'https://github.com/other-org/example-repo.git',
      'https://github.com.example.org/example-org/example-repo.git',
      'https://gitlab.com/example-org/example-repo.git',
      'http://github.com/example-org/example-repo.git',
      '',
    ];
    const listed = urls.map((url, i) => {
      const at = temp('dunstan-hook-origin-');
      other(at, url);
      begin(f, `s${i}`, at);
      let repository = '';
      try {
        repository = originRepository(at, 'cli');
      } catch {}
      const expected = isListed(repository, REPOSITORY) ? repository : '';
      expect(noted(f, `s${i}`), url).toBe(expected);
      return expected !== '';
    });
    expect(listed.filter(Boolean)).toHaveLength(6);
  });

  it('a folder of no repository, of a bare one, or of another tool is not the listed one', () => {
    const f = fixture();
    const bare = join(f.repo.dir, 'mirror.git');
    execFileSync('git', ['init', '-q', '--bare', bare]);
    const jj = join(f.repo.dir, 'tool');
    mkdirSync(join(jj, '.jj'), { recursive: true });
    mkdirSync(join(jj, 'src'));
    const places = { outside: temp('dunstan-hook-out-'), bare, jj, 'jj-below': join(jj, 'src') };
    for (const [id, at] of Object.entries(places)) {
      begin(f, id, at);
      expect(noted(f, id), id).toBe('');
    }
    begin(f, 'subfolder', join(f.repo.dir, 'src'));
    expect(noted(f, 'subfolder')).toBe(REPOSITORY);
    begin(f, 'gone', join(f.repo.dir, 'nowhere'));
    expect(noted(f, 'gone')).toBe('');
  });

  it('a git variable in the environment does not name the repository for it', () => {
    const f = fixture();
    const at = temp('dunstan-hook-env-');
    other(at);
    begin(f, 'env', at, { env: { GIT_DIR: join(f.repo.dir, '.git') } });
    expect(noted(f, 'env')).toBe('');
  });

  it('a worktree that is gone is still its own when its session was seen there', async () => {
    const f = fixture();
    const h = await service(passes);
    rmSync(f.transcriptPath);
    const at = join(f.repo.dir, '.claude/worktrees/agent-b2');
    f.repo.git(['worktree', 'add', '-q', '--detach', at, 'main']);
    begin(f, 'in-worktree', at);
    const path = session(f, at, 'in-worktree');
    f.repo.git(['worktree', 'remove', '--force', at]);
    await turn(f, h.url, path);
    expect(h.logs).toHaveLength(1);
  });

  it('a commit with no session yet is sent once another session is seen', async () => {
    const f = fixture();
    const h = await service(passes);
    rmSync(join(f.data, 'sessions/one'));
    begin(f, 'idle', f.repo.dir);
    const idle = session(f, f.repo.dir, 'idle');
    writeFileSync(idle, transcript('idle', [], { cwd: f.repo.dir }));
    expect(await turn(f, h.url, idle)).toEqual(nothing);
    expect(await turn(f, h.url, idle)).toEqual(nothing);
    expect(h.keys).toEqual([]);
    note(f.data, 'one');
    expect((await turn(f, h.url, f.transcriptPath)).said).toContain('pass');
    expect(h.logs).toHaveLength(1);
  });

  it('reads past what is no note', async () => {
    const f = fixture();
    const h = await service(passes);
    mkdirSync(join(f.data, 'sessions/a-folder'));
    expect((await turn(f, h.url, f.transcriptPath)).said).toContain('pass');
  });
});

describe('dunstan send-hook without the GitHub CLI', () => {
  const missing: GhRunner = () => ({ status: 'missing' });
  const signedOutGh: GhRunner = () => ({
    status: 'failed',
    exitCode: 4,
    stderr: 'To get started with GitHub CLI, please run:  gh auth login',
  });
  const TOKEN = 'github_pat_FAKE-dunstan256';
  // GitHub's API answers `pulls`; every other address is really fetched (the loopback service).
  function github(answer: () => Response) {
    const asked: { url: string; authorization: string | null }[] = [];
    const run = (async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).startsWith('https://api.github.com/')) return fetch(url, init);
      asked.push({
        url: String(url),
        authorization: new Headers(init?.headers).get('authorization'),
      });
      return answer();
    }) as typeof fetch;
    return { run, asked };
  }
  const pull = (f: Fixture, number: number, over: Record<string, unknown> = {}) => ({
    number,
    html_url: `https://github.com/${REPOSITORY}/pull/${number}`,
    state: 'open',
    body: 'the description',
    head: { sha: f.head },
    ...over,
  });

  it.each([
    ['not installed', missing],
    ['signed out', signedOutGh],
  ])('%s: asks GitHub for the open pull request at this commit', async (_, gh) => {
    const f = fixture();
    const h = await service(passes);
    const api = github(() =>
      Response.json([
        pull(f, 5, { state: 'closed' }),
        pull(f, 6, { head: { sha: 'a'.repeat(40) } }),
        pull(f, 9),
      ]),
    );
    const env = { CLAUDE_PLUGIN_OPTION_GITHUB_TOKEN: TOKEN };
    const r = await hook(f, { url: h.url, gh, fetch: api.run, env });
    expect(r.said).toContain('pull request #9');
    expect(r.said).not.toContain(TOKEN);
    expect(api.asked).toEqual([
      {
        url: `https://api.github.com/repos/${REPOSITORY}/commits/${f.head}/pulls`,
        authorization: `Bearer ${TOKEN}`,
      },
    ]);
    // The GitHub token goes to GitHub only.
    expect(h.keys).toEqual([`Bearer ${KEY}`]);
  });

  it('asks without a token when the plugin has none, and says what to do when GitHub refuses', async () => {
    const f = fixture();
    const h = await service(passes);
    const api = github(() => Response.json({ message: 'Not Found' }, { status: 404 }));
    const r = await hook(f, { url: h.url, gh: missing, fetch: api.run });
    expect(api.asked[0]?.authorization).toBeNull();
    expect(r.said).toContain('GitHub answered 404');
    expect(r.said).toContain('gh auth login');
    expect(h.keys).toEqual([]);
    // Said once, and sent once the person has signed in.
    expect(await hook(f, { url: h.url, gh: missing, fetch: api.run })).toEqual(nothing);
    expect((await hook(f, { url: h.url })).said).toContain('pass');
  });

  it('says nothing yet with no open pull request, stops at two, and tries again when GitHub is down', async () => {
    const f = fixture();
    const h = await service(passes);
    const none = github(() => Response.json([]));
    expect(await hook(f, { url: h.url, gh: missing, fetch: none.run })).toEqual(nothing);
    const down = github(() => new Response('', { status: 502 }));
    const r = await hook(f, { url: h.url, gh: missing, fetch: down.run });
    expect(r.said).toContain('tried again');
    const two = github(() => Response.json([pull(f, 9), pull(f, 10)]));
    const last = await hook(f, { url: h.url, gh: missing, fetch: two.run });
    expect(last.said).toContain('more than one open pull request');
    expect(h.keys).toEqual([]);
  });
});

describe("the plugin's hook", () => {
  const PLUGIN = fileURLToPath(new URL('../../plugins/dunstan/', import.meta.url));
  const read = (path: string) => JSON.parse(readFileSync(join(PLUGIN, path), 'utf8'));

  it('starts send-hook at this version when a turn ends, and shows messages at three events', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code's placeholder, literal
    const script = '${CLAUDE_PLUGIN_ROOT}/hooks/start.mjs';
    const at = (...args: string[]) => [
      { hooks: [{ type: 'command', command: 'node', args: [script, ...args], timeout: 10 }] },
    ];
    expect(read('hooks/hooks.json').hooks).toEqual({
      Stop: at(`dunstan@${CHECKER_VERSION}`),
      UserPromptSubmit: at(),
      SessionStart: at(),
    });
  });

  it('asks for the key and the repositories, both empty by default, and says what is sent', () => {
    const { cejel_key: key, cejel_repositories: repositories } = read(
      '.claude-plugin/plugin.json',
    ).userConfig;
    expect(key).toMatchObject({ type: 'string', sensitive: true, required: false, default: '' });
    expect(repositories).toMatchObject({ type: 'string', required: false, default: '' });
    expect(repositories.description).toContain('No prompt, answer, file content');
    for (const sent of ["pull request's description", "session's id", 'model names']) {
      expect(repositories.description).toContain(sent);
    }
  });

  // Runs the script as Claude Code does, with an `npx` of the test's own first on the PATH. That npx
  // writes what it was given a moment after it starts, so a file shows that it outlived the hook.
  function start(event: string, env: Record<string, string> = {}, data = temp('dunstan-start-')) {
    const bin = temp('dunstan-bin-');
    const seen = join(bin, 'seen');
    writeFileSync(
      join(bin, 'npx'),
      `#!/bin/sh\ninput=$(cat)\nsleep 1\nprintf '%s\\n%s\\n%s\\n' "$*" "$PWD" "$input" > '${seen}.part'\nmv '${seen}.part' '${seen}'\n`,
      { mode: 0o755 },
    );
    const input = {
      hook_event_name: event,
      cwd: '/work/repo',
      transcript_path: '/t.jsonl',
      last_assistant_message: 'PROSE',
    };
    const began = Date.now();
    const out = execFileSync(process.execPath, [join(PLUGIN, 'hooks/start.mjs'), 'dunstan@1.2.3'], {
      input: JSON.stringify(input),
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        CLAUDE_PLUGIN_OPTION_CEJEL_KEY: KEY,
        CLAUDE_PLUGIN_OPTION_CEJEL_REPOSITORIES: REPOSITORY,
        CLAUDE_PLUGIN_DATA: data,
        ...env,
      },
    });
    return { out, seen, data, took: Date.now() - began };
  }
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function appears(file: string) {
    for (let i = 0; i < 100 && !existsSync(file); i++) await wait(50);
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : null;
  }

  it('returns before the send ends, which outlives it, runs in the data folder and gets no prose', async () => {
    const r = start('Stop');
    expect(r.took).toBeLessThan(1000);
    expect(existsSync(r.seen)).toBe(false);
    expect(r.out).toBe('');
    const [args, cwd, input] = (await appears(r.seen)) ?? [];
    expect(args).toBe('-y dunstan@1.2.3 send-hook');
    expect(cwd).toBe(realpathSync(r.data));
    expect(JSON.parse(input ?? '')).toEqual({ cwd: '/work/repo', transcript_path: '/t.jsonl' });
  });

  it('the send is in a process group of its own: ending the group of the hook does not end it', async () => {
    const bin = temp('dunstan-bin-');
    const seen = join(bin, 'seen');
    writeFileSync(join(bin, 'npx'), `#!/bin/sh\nsleep 1\necho ran > '${seen}'\n`, { mode: 0o755 });
    const hookRun = spawn(process.execPath, [join(PLUGIN, 'hooks/start.mjs'), 'dunstan@1.2.3'], {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        CLAUDE_PLUGIN_OPTION_CEJEL_KEY: KEY,
        CLAUDE_PLUGIN_OPTION_CEJEL_REPOSITORIES: REPOSITORY,
        CLAUDE_PLUGIN_DATA: temp('dunstan-start-'),
      },
    });
    hookRun.stdin?.end(JSON.stringify({ hook_event_name: 'Stop', cwd: '/r' }));
    await new Promise((r) => hookRun.on('exit', r));
    try {
      process.kill(-(hookRun.pid as number), 'SIGKILL');
    } catch {
      // The group is empty: nothing of the hook's is left in it.
    }
    expect(await appears(seen)).toEqual(['ran']);
  });

  it('starts nothing at the other events, nor while a setting is empty', async () => {
    const runs = [
      start('UserPromptSubmit'),
      start('SessionStart'),
      start('Stop', { CLAUDE_PLUGIN_OPTION_CEJEL_KEY: '' }),
      start('Stop', { CLAUDE_PLUGIN_OPTION_CEJEL_REPOSITORIES: ' ' }),
    ];
    await wait(1500);
    for (const r of runs) {
      expect(r.out).toBe('');
      expect(existsSync(r.seen)).toBe(false);
    }
  });

  it('shows a waiting message once', () => {
    const data = temp('dunstan-messages-');
    writeFileSync(join(data, 'messages'), 'first result\nsecond result\n');
    const r = start('UserPromptSubmit', {}, data);
    expect(JSON.parse(r.out)).toEqual({ systemMessage: 'first result\nsecond result' });
    expect(start('UserPromptSubmit', {}, data).out).toBe('');
    expect(readdirSync(data)).toEqual([]);
  });
});
