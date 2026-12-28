// `dunstan send` (issue #232): one line sends this repository's Claude Code sessions to the hosted
// check. Every repository, transcript, `~/.claude` and GitHub CLI answer here is made by the test in
// a temporary directory: none is read off this machine. The hosted service is a server on loopback
// that records the raw bytes of each request; hosted/test/send.test.ts posts to the hosted Worker's
// own handler instead.

import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { base64Forms, secretNeedles } from '../__tests__/fake-secrets.js';
import { type TempRepo, type ToolCall, tempRepo, transcript } from '../__tests__/transcript.js';
import { COMMITTING } from '../sessionlog/trim.js';
import { main } from './main.js';
import type { GhResult, GhRunner } from './output.js';
import { HOSTED_ERROR_LINES } from './send.js';
import {
  type Branch,
  chooseSessions,
  defaultTranscriptFiles,
  type FoundSession,
  findSessions,
  projectFolderName,
  SEND_LIMITS,
  type SendCandidate,
  type TranscriptFiles,
  trimmed,
  withSubagents,
} from './send-sessions.js';

const KEY = 'dk_FAKE-dunstan232-send-key-never-printed';
const REPOSITORY = 'example-org/example-repo';
const cleanup: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

// ------------------------------------------------------------------ a repository and its sessions

interface Fixture {
  repo: TempRepo;
  config: string;
  projects: string;
  home: string;
}

// A repository on `feature` with origin on github.com, origin/HEAD at origin/main, and a Claude
// Code configuration directory of its own.
function fixture(): Fixture {
  const repo = tempRepo('dunstan-send-');
  cleanup.push(repo.dir);
  repo.git(['remote', 'add', 'origin', `https://github.com/${REPOSITORY}.git`]);
  repo.git(['update-ref', 'refs/remotes/origin/main', repo.git(['rev-parse', 'main'])]);
  repo.git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
  const config = temp('dunstan-send-config-');
  const projects = join(config, 'projects');
  mkdirSync(projects);
  return { repo, config, projects, home: temp('dunstan-send-home-') };
}

const pushed = (f: Fixture) => f.repo.git(['update-ref', 'refs/remotes/origin/feature', 'HEAD']);

// Writes a transcript where Claude Code keeps one for a session run in `cwd`.
function place(f: Fixture, cwd: string, id: string, text: string): string {
  const dir = join(f.projects, projectFolderName(cwd));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(file, text);
  return file;
}

// A session that writes src/a.ts, runs the tests and commits inside a shell call (10:00:12).
function writeTestCommit(f: Fixture, id = 'session-one', cwd = f.repo.dir) {
  const calls: ToolCall[] = [
    {
      name: 'Write',
      input: { file_path: join(f.repo.dir, 'src/a.ts'), content: 'export const a = 1;\n' },
      start: '2026-12-24T10:00:01.100Z',
      end: '2026-12-24T10:00:01.300Z',
      output: 'File created successfully',
    },
    {
      name: 'Bash',
      input: { command: 'pnpm test' },
      start: '2026-12-24T10:00:03.000Z',
      end: '2026-12-24T10:00:10.000Z',
      output: 'Tests 12 passed',
    },
    {
      name: 'Bash',
      input: { command: 'git add -A && git commit -q -m "a"' },
      start: '2026-12-24T10:00:11.500Z',
      end: '2026-12-24T10:00:12.400Z',
    },
  ];
  f.repo.write('src/a.ts', 'export const a = 1;\n');
  const sha = f.repo.commit('a', '2026-12-24T10:00:12Z');
  const file = place(f, cwd, id, transcript(id, calls, { cwd }));
  return { sha, file };
}

// A session that commits once at `at` (an ISO second), inside one shell call around it.
function committingSession(f: Fixture, id: string, at: string, cwd = f.repo.dir) {
  const t = Date.parse(at);
  const iso = (ms: number) => new Date(ms).toISOString();
  f.repo.write(`src/${id}.ts`, `export const x = '${id}';\n`);
  const sha = f.repo.commit(id, at);
  const calls: ToolCall[] = [
    {
      name: 'Bash',
      input: { command: 'git commit -am x' },
      start: iso(t - 300),
      end: iso(t + 300),
    },
  ];
  place(f, cwd, id, transcript(id, calls, { cwd }));
  return sha;
}

// ------------------------------------------------------------------ the GitHub CLI and the service

function gh(pr: {
  number?: number;
  head: string;
  body?: string;
  repo?: string;
  mergedAs?: string;
}): {
  run: GhRunner;
  calls: string[][];
} {
  const calls: string[][] = [];
  const number = pr.number ?? 7;
  const run: GhRunner = (args) => {
    calls.push(args);
    return {
      status: 'ok',
      stdout: JSON.stringify({
        number,
        url: `https://github.com/${pr.repo ?? REPOSITORY}/pull/${number}`,
        headRefOid: pr.head,
        body: pr.body ?? '',
        state: pr.mergedAs === undefined ? 'OPEN' : 'MERGED',
        mergeCommit: pr.mergedAs === undefined ? null : { oid: pr.mergedAs },
      }),
    };
  };
  return { run, calls };
}

const ghSays =
  (result: GhResult): GhRunner =>
  () =>
    result;

interface Received {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

interface Hosted {
  url: string;
  requests: Received[];
}

type Answer = { status: number; body: string; headers?: Record<string, string> };

async function service(answer: (r: Received) => Answer): Promise<Hosted> {
  const requests: Received[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const r = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      requests.push(r);
      const a = answer(r);
      res.writeHead(a.status, { 'content-type': 'application/json', ...a.headers });
      res.end(a.body);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/v0.1/check`, requests };
}

const RECORD_ID = 'ab'.repeat(32);
const SIGNATURE = '-----BEGIN SSH SIGNATURE-----\nRkFLRQ==\n-----END SSH SIGNATURE-----\n';

function checked(r: Received, verdict = 'pass', fromLogs = true): Answer {
  const sent = JSON.parse(r.body.toString('utf8')) as { sessionLogs: { uri: string }[] };
  const file = 'dunstan-example-org-example-repo-7.json';
  return {
    status: 200,
    body: JSON.stringify({
      status: 'checked',
      verdict,
      claimsTable: 'claims: none (no handback block)\n',
      record: JSON.stringify({
        predicate: fromLogs
          ? { block: { status: 'missing' }, sessionLogVerdict: { verdict, reasons: [] } }
          : { block: { status: 'found' } },
      }),
      signature: SIGNATURE,
      rerun: {
        file,
        save: `jq -j .record response.json > ${file} && jq -j .signature response.json > ${file}.sig`,
        offline: `dunstan verify ${file} --sig ${file}.sig --allowed-signers record-signers`,
        online: `dunstan rerun ${file}`,
        sessionLogs: sent.sessionLogs.map((l) => l.uri),
      },
      id: RECORD_ID,
      expiresAt: '2027-03-24T10:00:00.000Z',
    }),
  };
}

const errorAnswer = (
  status: number,
  code: string,
  extra: Record<string, unknown> = {},
): Answer => ({
  status,
  body: JSON.stringify({
    error: { code, message: `the service's own words for ${code}`, ...extra },
  }),
});

interface Run {
  code: number;
  out: string;
  err: string;
}

async function send(
  f: Fixture,
  args: string[],
  options: { gh?: GhRunner; url?: string; env?: Record<string, string | undefined> } = {},
): Promise<Run> {
  const sink = { out: '', err: '' };
  const code = await main(['send', ...args], {
    out: (t) => {
      sink.out += t;
    },
    err: (t) => {
      sink.err += t;
    },
    env: {
      DUNSTAN_KEY: KEY,
      CLAUDE_CONFIG_DIR: f.config,
      HOME: f.home,
      ...(options.url === undefined ? {} : { DUNSTAN_HOSTED_URL: options.url }),
      ...options.env,
    },
    artifact: import.meta.url,
    readStdin: () => new Uint8Array(),
    cwd: f.repo.dir,
    ...(options.gh === undefined ? {} : { gh: options.gh }),
  });
  return { code, ...sink };
}

interface SentBody {
  repository: string;
  pullRequest: number;
  report: string;
  reportSource: string;
  sessionLogs: { uri: string; sha256: string; bytes: string }[];
}
const sentBody = (h: Hosted, i = 0) =>
  JSON.parse(h.requests[i]?.body.toString('utf8') ?? 'null') as SentBody;
const decoded = (b: SentBody) =>
  b.sessionLogs.map((l) => JSON.parse(Buffer.from(l.bytes, 'base64').toString('utf8')));
const sentIds = (h: Hosted) => decoded(sentBody(h)).map((l) => l.sessionId as string);

// ------------------------------------------------------------------ the tests

describe('dunstan send: one session, end to end against a server on loopback', () => {
  it('finds the session, shows what goes, posts one request and prints the verdict first', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    pushed(f);
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });

    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(h.requests).toHaveLength(1);
    const req = h.requests[0] as Received;
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/v0.1/check');
    expect(req.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(req.headers['content-type']).toBe('application/json');

    const body = sentBody(h);
    expect(Object.keys(body)).toEqual([
      'repository',
      'pullRequest',
      'report',
      'reportSource',
      'sessionLogs',
    ]);
    expect(body.repository).toBe(REPOSITORY);
    expect(body.pullRequest).toBe(7);
    expect(body.sessionLogs.map((l) => l.uri)).toEqual(['session-session-one.json']);
    const [log] = decoded(body);
    expect(log.affectedEntities).toEqual([{ gitCommit: sha }]);
    const logBytes = Buffer.from(body.sessionLogs[0]?.bytes ?? '', 'base64');

    const folder = join(f.projects, projectFolderName(f.repo.dir));
    expect(r.out).toBe(
      [
        `dunstan send: ${REPOSITORY} pull request #7 (gh names it for this branch)`,
        `  head: ${sha}, on the remote`,
        '  base: origin/main; 1 commit on the branch',
        `  looked in: ${folder}`,
        'session session-one',
        '  sent because: git confirms it made 1 commit on the branch',
        '  writes: 1 inside the repository; commands: 2 (test 1, unclassified 1), kept by class, never by text',
        '  paths outside the repository, dropped: 0',
        '  commits named: 1',
        `    ${sha}`,
        `  size: ${logBytes.length} bytes`,
        `report: a fixed sentence that claims nothing (gh read the pull request's description, and it is empty)`,
        "what leaves this machine: the repository and pull request named above, the report, and each session log listed, with the sub-agents' work it counts: its session id, the harness and model names, each tool event's name, id and time, each written path inside the repository, each command's class and the commits git confirms it made. No prompt, answer, thinking, file content, tool output, command text or path outside the repository is in it. npx -y dunstan send --dry-run shows this and sends nothing.",
        `sending 1 session log, ${req.body.length} bytes, to ${h.url}`,
        '',
        'verdict: pass',
        "The head commit came from this session and no commit it names is missing from the pull request; test counts and the report's prose were not checked.",
        `record: https://app.cejel.ai/records/${RECORD_ID} (sign in to open it), kept until 2027-03-24T10:00:00.000Z`,
        '',
        'claims: none (no handback block)',
        '',
      ].join('\n'),
    );
  });

  it('sends the pull request description as the report when gh can read it', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    pushed(f);
    const description =
      'Fixes src/a.ts.\n\nGenerated with [Claude Code](https://claude.com/claude-code)\n';
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head: sha, body: description }).run, url: h.url });
    expect(r.code).toBe(0);
    expect(sentBody(h).report).toBe(description);
    expect(r.out).toContain(
      `report: the pull request's description, read with gh (${Buffer.byteLength(description)} bytes)\n`,
    );
  });

  it('sends the fixed sentence, and says so, when gh cannot read the description', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    pushed(f);
    const h = await service((r) => checked(r));
    const r = await send(f, ['--pr', '7'], { gh: ghSays({ status: 'missing' }), url: h.url });
    expect(r.code).toBe(0);
    expect(sentBody(h).report).toBe(
      'Sent by dunstan send with session logs and no report of its own: this sentence claims nothing.',
    );
    expect(r.out).toContain(
      `dunstan send: ${REPOSITORY} pull request #7 (--pr names it)\n  head: ${sha}, on the remote\n`,
    );
    expect(r.out).toContain(
      'report: a fixed sentence that claims nothing (gh is not installed, so the description was not read)\n',
    );
  });

  it('--dry-run shows the same, makes no request, needs no key and writes nothing', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    pushed(f);
    const h = await service((r) => checked(r));
    const before = listing(f);
    const r = await send(f, ['--dry-run'], {
      gh: gh({ head: sha }).run,
      url: h.url,
      env: { DUNSTAN_KEY: undefined },
    });
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(h.requests).toEqual([]);
    expect(r.out).toContain('session session-one\n');
    expect(r.out).toContain('npx -y dunstan send --dry-run shows this and sends nothing.\n');
    expect(r.out).toMatch(
      /\ndry run: 1 session log, \d+ bytes, would go to http:\/\/127\.0\.0\.1:\d+\/v0\.1\/check; nothing was sent\.\n$/,
    );
    expect(listing(f)).toEqual(before);
  });
});

// Every file under the repository (ignored ones too), the configuration directory and the home.
function listing(f: Fixture): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? walk(join(dir, e.name)).concat(`${join(dir, e.name)}/`)
        : [join(dir, e.name)],
    );
  return [...walk(f.repo.dir), ...walk(f.config), ...walk(f.home)].sort();
}

describe('dunstan send: no secret, no prose and no outside path leaves the machine', () => {
  it('none is in the raw request, the printed text or a saved file', async () => {
    const f = fixture();
    const secrets = {
      prompt: 'FAKE-dunstan232-prompt-secret',
      answer: 'FAKE-dunstan232-answer-secret',
      thinking: 'FAKE-dunstan232-thinking-secret',
      command: 'ghp_FAKE-dunstan232-command-not-a-token',
      content: 'FAKE-dunstan232-file-content-secret',
      output: 'FAKE-dunstan232-tool-output-secret',
      outside: 'FAKE-dunstan232-outside-path',
      environment: 'FAKE-dunstan232-environment-secret',
    };
    const outsidePath = `/home/someone-else/${secrets.outside}/notes.txt`;
    const calls: ToolCall[] = [
      {
        name: 'Write',
        input: { file_path: join(f.repo.dir, 'src/a.ts'), content: secrets.content },
        start: '2026-12-24T10:00:01.000Z',
        end: '2026-12-24T10:00:01.200Z',
        output: secrets.output,
      },
      {
        name: 'Write',
        input: { file_path: outsidePath, content: 'x' },
        start: '2026-12-24T10:00:02.000Z',
        end: '2026-12-24T10:00:02.200Z',
      },
      {
        name: 'Bash',
        input: { command: `GH_TOKEN=${secrets.command} git commit -qam a` },
        start: '2026-12-24T10:00:11.500Z',
        end: '2026-12-24T10:00:12.400Z',
        output: secrets.output,
      },
    ];
    f.repo.write('src/a.ts', 'a\n');
    const sha = f.repo.commit('a', '2026-12-24T10:00:12Z');
    pushed(f);
    place(
      f,
      f.repo.dir,
      'secret-session',
      transcript('secret-session', calls, {
        cwd: f.repo.dir,
        prompt: secrets.prompt,
        answer: secrets.answer,
        thinking: secrets.thinking,
      }),
    );
    const saved = temp('dunstan-send-saved-');
    const h = await service((r) => checked(r));
    const r = await send(f, ['--save', saved], {
      gh: gh({ head: sha }).run,
      url: h.url,
      env: { AWS_SECRET_ACCESS_KEY: secrets.environment },
    });
    expect(r.code).toBe(0);
    expect(sentIds(h)).toEqual(['secret-session']);
    expect(r.out).toContain('  paths outside the repository, dropped: 1\n');

    const raw = h.requests[0]?.body.toString('latin1') ?? '';
    const printed = r.out + r.err;
    const files = readdirSync(saved).map((n) => readFileSync(join(saved, n), 'latin1'));
    expect(files.length).toBe(3);
    const needles = [
      ...secretNeedles(Object.values(secrets)),
      ...base64Forms('/home/someone-else'),
      '/home/someone-else',
    ];
    for (const needle of needles) {
      expect(raw).not.toContain(needle);
      expect(printed).not.toContain(needle);
      for (const file of files) expect(file).not.toContain(needle);
    }
    // No absolute path of this machine is sent, the log's uri included.
    // A short path such as Linux's /tmp has base64 forms that come out empty; an empty
    // needle is in every string, so those are left out and the decoded logs are read too.
    const decoded = (JSON.parse(raw) as { sessionLogs: { bytes: string }[] }).sessionLogs.map((l) =>
      Buffer.from(l.bytes, 'base64').toString('latin1'),
    );
    expect(decoded.length).toBe(1);
    for (const path of [f.repo.dir, f.config, f.home, tmpdir()]) {
      expect(raw).not.toContain(path);
      for (const form of base64Forms(path).filter((s) => s !== '')) {
        expect(raw).not.toContain(form);
      }
      for (const log of decoded) expect(log).not.toContain(path);
    }
    expect(printed).not.toContain(KEY);
  });

  it('--save writes the exact logs sent, the record and the signature, under the names rerun gives', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    pushed(f);
    const saved = temp('dunstan-send-saved-');
    const h = await service((r) => checked(r));
    const r = await send(f, ['--save', saved], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.code).toBe(0);
    expect(readdirSync(saved).sort()).toEqual([
      'dunstan-example-org-example-repo-7.json',
      'dunstan-example-org-example-repo-7.json.sig',
      'session-session-one.json',
    ]);
    const answer = JSON.parse(checked(h.requests[0] as Received).body);
    expect(readFileSync(join(saved, 'dunstan-example-org-example-repo-7.json'), 'utf8')).toBe(
      answer.record,
    );
    expect(readFileSync(join(saved, 'dunstan-example-org-example-repo-7.json.sig'), 'utf8')).toBe(
      SIGNATURE,
    );
    expect(readFileSync(join(saved, 'session-session-one.json'))).toEqual(
      Buffer.from(sentBody(h).sessionLogs[0]?.bytes ?? '', 'base64'),
    );
    expect(r.out).toContain(`saved: ${join(saved, 'session-session-one.json')}\n`);
    expect(r.out).toContain(
      `offline: dunstan verify dunstan-example-org-example-repo-7.json --sig dunstan-example-org-example-repo-7.json.sig --allowed-signers record-signers (in ${saved})\n`,
    );
  });

  it('--save refuses a name from the answer that is not a plain file name', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    pushed(f);
    const saved = join(temp('dunstan-send-saved-'), 'inner');
    const h = await service((r) => {
      const a = JSON.parse(checked(r).body);
      a.rerun.file = '../escaped.json';
      return { status: 200, body: JSON.stringify(a) };
    });
    const r = await send(f, ['--save', saved], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.out).toContain('verdict: pass\n');
    expect(r.err).toContain('not saved: the answer names the record ../escaped.json');
    expect(readdirSync(join(saved, '..'))).toEqual(['inner']);
  });
});

describe('dunstan send: which sessions', () => {
  it('a project whose folder name collides is stopped at its working directory; an unrelated one is not sent', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    pushed(f);
    // A directory whose name differs from the repository's by "." for "-" gives the same folder.
    const parent = join(f.repo.dir, '..');
    const twin = join(parent, f.repo.dir.slice(parent.length + 1).replaceAll('-', '.'));
    expect(projectFolderName(twin)).toBe(projectFolderName(f.repo.dir));
    const around: ToolCall[] = [
      {
        name: 'Bash',
        input: { command: 'make' },
        start: '2026-12-24T10:00:00Z',
        end: '2026-12-24T10:00:30Z',
      },
    ];
    place(f, twin, 'twin-session', transcript('twin-session', around, { cwd: twin }));
    place(
      f,
      '/elsewhere/unrelated',
      'unrelated-session',
      transcript('unrelated-session', around, { cwd: '/elsewhere/unrelated' }),
    );
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.code).toBe(0);
    expect(sentIds(h)).toEqual(['session-one']);
    expect(r.out).toContain(
      'left out: 1 transcript under a matching folder starts in a working directory outside this repository; it was read no further\n',
    );
    expect(r.out).not.toContain('twin-session');
    expect(r.out).not.toContain('unrelated');
  });

  it('never opens an unrelated project, and stops reading a colliding one at its first foreign line', () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    const parent = join(f.repo.dir, '..');
    const twin = join(parent, f.repo.dir.slice(parent.length + 1).replaceAll('-', '.'));
    const tail = `${JSON.stringify({ type: 'user', cwd: twin, message: { content: 'x'.repeat(1000) } })}\n`;
    const twinFile = place(
      f,
      twin,
      'twin-session',
      `${JSON.stringify({ type: 'user', sessionId: 'twin-session', cwd: twin })}\n${tail.repeat(2000)}`,
    );
    const unrelated = place(
      f,
      '/elsewhere/unrelated',
      'u',
      transcript('u', [], { cwd: '/elsewhere/unrelated' }),
    );
    const opened: string[] = [];
    let twinBytes = 0;
    const files: TranscriptFiles = {
      list: (dir) => defaultTranscriptFiles.list(dir),
      readChunks: (path, onChunk) => {
        opened.push(path);
        defaultTranscriptFiles.readChunks(path, (chunk) => {
          if (path === twinFile) twinBytes += chunk.length;
          return onChunk(chunk);
        });
      },
    };
    const found = findSessions({
      projectsDir: f.projects,
      roots: [f.repo.dir],
      branch: {
        commits: [{ sha, committerTime: Date.parse('2026-12-24T10:00:12Z') / 1000 }],
        startTime: Date.parse('2026-12-24T09:00:00Z') / 1000,
        files: new Set(['src/a.ts']),
        isGone: () => false,
        owns: () => true,
      },
      files,
    });
    expect(found.sessions.map((s) => s.sessionId)).toEqual(['session-one']);
    expect(found.otherProject).toBe(1);
    expect(opened).not.toContain(unrelated);
    expect(opened).toContain(twinFile);
    expect(twinBytes).toBeLessThanOrEqual(64 * 1024);
  });

  it('finds a session run in a subdirectory', async () => {
    const f = fixture();
    const sub = join(f.repo.dir, 'src');
    mkdirSync(sub, { recursive: true });
    const { sha } = writeTestCommit(f, 'sub-session', sub);
    pushed(f);
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.code).toBe(0);
    expect(sentIds(h)).toEqual(['sub-session']);
    expect(r.out).toContain(`  looked in: ${join(f.projects, projectFolderName(sub))}\n`);
  });

  it("finds a session run in one of the repository's worktrees", async () => {
    const f = fixture();
    // Outside the repository's directory, so only the worktree list finds its folder.
    const wt = join(realpathSync(temp('dunstan-send-wt-')), 'wt');
    f.repo.git(['worktree', 'add', '-q', '-b', 'agent', wt, 'feature']);
    const wtGit = (args: string[], date: string) => f.repo.git(['-C', wt, ...args], date);
    writeFileSync(join(wt, 'w.ts'), 'w\n');
    wtGit(['add', '-A'], '2026-12-24T10:05:00Z');
    wtGit(['commit', '-q', '-m', 'w'], '2026-12-24T10:05:00Z');
    f.repo.git(['merge', '-q', '--ff-only', 'agent']);
    // One git still lists, where a file is now: it is no worktree, and stops nothing.
    const filed = join(realpathSync(temp('dunstan-send-wt-')), 'filed');
    f.repo.git(['worktree', 'add', '-q', '--detach', filed, 'main']);
    rmSync(filed, { recursive: true });
    writeFileSync(filed, 'a file');
    const sha = f.repo.git(['rev-parse', 'HEAD']);
    const calls: ToolCall[] = [
      {
        name: 'Write',
        input: { file_path: join(wt, 'w.ts'), content: 'w' },
        start: '2026-12-24T10:04:00Z',
        end: '2026-12-24T10:04:01Z',
      },
      {
        name: 'Bash',
        input: { command: 'git commit -am w' },
        start: '2026-12-24T10:04:59Z',
        end: '2026-12-24T10:05:01Z',
      },
    ];
    place(f, wt, 'worktree-session', transcript('worktree-session', calls, { cwd: wt }));
    pushed(f);
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(sentIds(h)).toEqual(['worktree-session']);
    expect(decoded(sentBody(h))[0].timeline[0].tool_input).toEqual({ file_path: 'w.ts' });
  });

  it('sends a session with no commit that wrote a file the branch changes, and says why', async () => {
    const f = fixture();
    f.repo.write('b.ts', 'b\n');
    f.repo.commit('b, by a person', '2026-12-24T10:00:00Z');
    const head = committingSession(f, 'committer', '2026-12-24T10:30:00Z');
    const writes: ToolCall[] = [
      {
        name: 'Edit',
        input: { file_path: join(f.repo.dir, 'b.ts') },
        start: '2026-12-24T10:15:00Z',
        end: '2026-12-24T10:15:01Z',
      },
    ];
    place(f, f.repo.dir, 'writer', transcript('writer', writes, { cwd: f.repo.dir }));
    const idle: ToolCall[] = [
      {
        name: 'Read',
        input: { file_path: join(f.repo.dir, 'b.ts') },
        start: '2026-12-24T10:16:00Z',
        end: '2026-12-24T10:16:01Z',
      },
    ];
    place(f, f.repo.dir, 'reader', transcript('reader', idle, { cwd: f.repo.dir }));
    pushed(f);
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head }).run, url: h.url });
    expect(r.code).toBe(0);
    expect(sentIds(h)).toEqual(['committer', 'writer']);
    expect(r.out).toContain(
      'session committer\n  sent because: git confirms it made 1 commit on the branch\n',
    );
    expect(r.out).toContain(
      "session writer\n  sent because: it wrote 1 file this branch changes, before the branch's last commit\n",
    );
    expect(r.out).toContain(
      'left out: 1 transcript of this repository made no commit on the branch and wrote no file it changes before its last commit\n',
    );
  });

  // The session's writes, and one commit a person made by hand after it.
  function wroteThenPersonCommitted(f: Fixture, path: string, start: string, cwd = f.repo.dir) {
    f.repo.write('src/a.ts', 'export const a = 1;\n');
    const sha = f.repo.commit('by hand', '2026-12-24T10:30:00Z');
    const end = new Date(Date.parse(start) + 1000).toISOString();
    const calls = [{ name: 'Write', input: { file_path: join(cwd, path) }, start, end }];
    place(f, cwd, 'writer', transcript('writer', calls, { cwd }));
    pushed(f);
    return sha;
  }

  it('sends a session whose work a person committed by hand, in a branch of one commit', async () => {
    const f = fixture();
    const sha = wroteThenPersonCommitted(f, 'src/a.ts', '2026-12-24T10:00:00Z');
    const h = await service((r) => checked(r, 'unverifiable'));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.err).toBe('');
    expect(r.code).toBe(2);
    expect(sentIds(h)).toEqual(['writer']);
    expect(decoded(sentBody(h))[0].affectedEntities).toEqual([]);
    expect(r.out).toContain(
      "sent because: it wrote 1 file this branch changes, before the branch's last commit\n",
    );
  });

  it.each([
    ['a file the branch does not change', 'src/other.ts', '2026-12-24T10:00:00Z'],
    ['before the commit the branch starts from', 'src/a.ts', '2026-12-24T08:59:59Z'],
    ["after the branch's last commit", 'src/a.ts', '2026-12-24T10:30:01Z'],
  ])('leaves out a session with no commit that wrote only %s', async (_, path, start) => {
    const f = fixture();
    const sha = wroteThenPersonCommitted(f, path, start);
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.code).toBe(3);
    expect(h.requests).toEqual([]);
    expect(r.err).toContain(
      'left out: 1 transcript of this repository made no commit on the branch and wrote no file it changes before its last commit\n',
    );
  });

  it("counts a write in a worktree kept inside the repository's own directory", async () => {
    const f = fixture();
    f.repo.write('.gitignore', '.claude/\n');
    f.repo.commit('ignore', '2026-12-24T09:30:00Z');
    const wt = join(f.repo.dir, '.claude/worktrees/one');
    f.repo.git(['worktree', 'add', '-q', '-b', 'agent', wt, 'feature']);
    const sha = wroteThenPersonCommitted(f, 'src/a.ts', '2026-12-24T10:00:00Z', wt);
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.err).toBe('');
    expect(sentIds(h)).toEqual(['writer']);
    expect(decoded(sentBody(h))[0].timeline[0].tool_input).toEqual({ file_path: 'src/a.ts' });
  });

  it('keeps a session that started here and later ran a command elsewhere, without the outside path', async () => {
    const f = fixture();
    const { sha, file } = writeTestCommit(f);
    const outside = '/FAKE-outside-place';
    const away: ToolCall[] = [
      {
        name: 'Write',
        input: { file_path: `${outside}/note.txt` },
        start: '2026-12-24T10:01:00Z',
        end: '2026-12-24T10:01:01Z',
      },
    ];
    const more = transcript('session-one', away, { cwd: outside });
    writeFileSync(file, readFileSync(file, 'utf8') + more);
    pushed(f);
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(sentIds(h)).toEqual(['session-one']);
    expect(r.out).toContain('  paths outside the repository, dropped: 1\n');
    expect(r.out + JSON.stringify(decoded(sentBody(h)))).not.toContain('FAKE-outside-place');
  });

  // Merges `feature` into main with a merge commit, and leaves `feature` checked out.
  function merge(f: Fixture): string {
    f.repo.git(['checkout', '-q', 'main']);
    f.repo.git(['merge', '-q', '--no-ff', '-m', 'merge', 'feature'], '2026-12-24T11:00:00Z');
    const oid = f.repo.git(['rev-parse', 'HEAD']);
    f.repo.git(['checkout', '-q', 'feature']);
    return oid;
  }

  it('a merged pull request is counted from the base before its merge', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    const mergedAs = merge(f);
    f.repo.git(['update-ref', 'refs/remotes/origin/main', mergedAs]);
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head: sha, mergedAs }).run, url: h.url });
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(sentIds(h)).toEqual(['session-one']);
    expect(decoded(sentBody(h))[0].affectedEntities).toEqual([{ gitCommit: sha }]);
    expect(r.out).toContain(
      `  base: ${mergedAs}^1, before pull request #7 was merged; 1 commit on the branch\n`,
    );
  });

  it('a merged pull request whose merge commit is not here: says to fetch', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    f.repo.git(['update-ref', 'refs/remotes/origin/main', sha]);
    const h = await service((r) => checked(r));
    const mergedAs = 'c'.repeat(40);
    const r = await send(f, [], { gh: gh({ head: sha, mergedAs }).run, url: h.url });
    expect(r.code).toBe(3);
    expect(h.requests).toEqual([]);
    expect(r.err).toBe(
      `dunstan send: pull request #7 is merged, and its merge commit ${mergedAs} is not here: nothing was sent. Run git fetch origin, then run npx -y dunstan send again.\n`,
    );
  });

  it('no commit on the branch: an open pull request says commit, and without gh both ways are named', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    f.repo.git(['update-ref', 'refs/remotes/origin/main', sha]);
    const h = await service((r) => checked(r));
    const open = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(open.code).toBe(3);
    expect(open.err).toBe(
      'dunstan send: the branch has no commit since origin/main: nothing was sent. Commit and push, then run npx -y dunstan send again.\n',
    );
    const none = await send(f, ['--pr', '7'], { gh: ghSays({ status: 'missing' }), url: h.url });
    expect(none.code).toBe(3);
    expect(none.err).toContain("\n  npx -y dunstan send --pr 7 --base '<merge commit>^1'\n");
    expect(h.requests).toEqual([]);
  });

  // A session in a worktree inside the repository that was removed before the send.
  function removedWorktree(f: Fixture, wt: string, file: string, first = wt) {
    f.repo.write('src/a.ts', 'export const a = 1;\n');
    const sha = f.repo.commit('by hand', '2026-12-24T10:30:00Z');
    const start = '2026-12-24T10:00:00Z';
    const calls = [{ name: 'Write', input: { file_path: file }, start, end: start }];
    const text = `${JSON.stringify({ type: 'user', sessionId: 'gone', cwd: first })}\n`;
    const path = place(f, wt, 'gone', text + transcript('gone', calls, { cwd: wt }));
    pushed(f);
    return { sha, path };
  }

  it.each([['its own folder'], ['the repository, then its worktree'], ['--from']])(
    'reads the paths of a removed worktree from there: %s',
    async (how) => {
      const f = fixture();
      const wt = join(f.repo.dir, '.claude/worktrees/one');
      const first = how === 'its own folder' ? wt : f.repo.dir;
      const { sha, path } = removedWorktree(f, wt, join(wt, 'src/a.ts'), first);
      const h = await service((r) => checked(r));
      const args = how === '--from' ? ['--from', path] : [];
      const r = await send(f, args, { gh: gh({ head: sha }).run, url: h.url });
      expect(r.err).toBe('');
      expect(sentIds(h)).toEqual(['gone']);
      expect(decoded(sentBody(h))[0].timeline[0].tool_input).toEqual({ file_path: 'src/a.ts' });
      expect(r.out).toContain(`  worked in ${wt}, which is gone; its paths are read from there\n`);
      expect(h.requests[0]?.body.toString('utf8')).not.toContain('worktrees');
    },
  );

  it.each([
    ['is still on the disk', true, 'a.ts'],
    ['gives no file the branch changes', false, 'other.ts'],
  ])('does not read paths from a folder that %s', async (_, onDisk, name) => {
    const f = fixture();
    const dir = join(f.repo.dir, 'scratch');
    if (onDisk) mkdirSync(dir);
    const { sha } = removedWorktree(f, dir, join(dir, 'src', name));
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.code).toBe(3);
    expect(h.requests).toEqual([]);
    expect(r.err).toContain('left out: 1 transcript of this repository made no commit');
  });

  it('leaves the paths of a gone folder as they are when none is a file the branch changes', async () => {
    const f = fixture();
    const dir = join(f.repo.dir, 'scratch');
    const { sha, path } = removedWorktree(f, dir, join(dir, 'src/other.ts'));
    const h = await service((r) => checked(r));
    const r = await send(f, ['--from', path], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.err).toBe('');
    expect(decoded(sentBody(h))[0].timeline[0].tool_input).toEqual({
      file_path: 'scratch/src/other.ts',
    });
    expect(r.out).not.toContain('worked in');
  });

  it('does not read paths from a folder the branch holds, though it is not on the disk', async () => {
    const f = fixture();
    f.repo.git(['checkout', '-q', 'main']);
    f.repo.write('scratch/src/a.ts', 'old\n');
    f.repo.commit('scratch', '2026-12-24T09:10:00Z');
    f.repo.git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    f.repo.git(['checkout', '-q', '-B', 'feature']);
    const dir = join(f.repo.dir, 'scratch');
    const { sha } = removedWorktree(f, dir, join(dir, 'src/a.ts'));
    rmSync(dir, { recursive: true });
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.code).toBe(3);
    expect(h.requests).toEqual([]);
  });

  it('names one folder and counts the others, when a session is found and when none is', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    pushed(f);
    const own = join(f.projects, projectFolderName(f.repo.dir));
    // A worktree outside the repository whose folder sorts before the repository's own.
    const away = join(realpathSync(temp('0-sorts-before-the-repository-')), 'wt');
    f.repo.git(['worktree', 'add', '-q', '-b', 'away', away, 'feature']);
    for (const d of [away, join(f.repo.dir, 'src'), join(f.repo.dir, 'web')]) {
      mkdirSync(join(f.projects, projectFolderName(d)));
    }
    const line = `  looked in: ${own}, and 3 more for its worktrees and subdirectories\n`;
    const h = await service((r) => checked(r));
    const found = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(found.code).toBe(0);
    expect(found.out).toContain(line);
    expect(found.out.match(/looked in/g)).toHaveLength(1);

    rmSync(join(own, 'session-one.jsonl'));
    const none = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(none.code).toBe(3);
    expect(none.err).toContain(line);
    expect(none.err.match(/looked in/g)).toHaveLength(1);
  });

  it('a repository the App does not cover: says how to add it', () => {
    const line = HOSTED_ERROR_LINES.not_readable ?? '';
    expect(line).toContain('https://github.com/apps/cejel-by-barg-labs/installations/new');
    expect(line).toContain('add the repository under Repository access and save');
    expect(line).toContain('then run npx -y dunstan send again');
    expect(Object.values(HOSTED_ERROR_LINES).join('\n')).not.toMatch(/darz-by-barg-labs|darz\.dev/);
  });

  it('does not list a folder for each worktree when none is found', async () => {
    const f = fixture();
    f.repo.write('x.ts', 'x\n');
    const sha = f.repo.commit('x', '2026-12-24T10:00:00Z');
    pushed(f);
    const away = realpathSync(temp('dunstan-send-many-'));
    for (const n of ['one', 'two', 'three']) {
      f.repo.git(['worktree', 'add', '-q', '-b', n, join(away, n), 'feature']);
    }
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.code).toBe(3);
    const folder = join(f.projects, projectFolderName(f.repo.dir));
    expect(r.err.match(/looked in/g)).toHaveLength(1);
    expect(r.err).toContain(
      `  looked in: ${folder} (there is no such folder), and found none for its 3 other worktrees\n`,
    );
  });

  it('nine sessions: the eight newest that named commits are sent, and the one left out is named', async () => {
    const f = fixture();
    const ids = Array.from({ length: 9 }, (_, i) => `s${i + 1}`);
    let head = '';
    ids.forEach((id, i) => {
      head = committingSession(f, id, `2026-12-24T1${i}:00:00Z`);
    });
    pushed(f);
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head }).run, url: h.url });
    expect(r.code).toBe(0);
    expect(sentIds(h)).toEqual(['s9', 's8', 's7', 's6', 's5', 's4', 's3', 's2']);
    expect(r.out).toContain(
      'left out: session s1 (more than 8 sessions; the newest that named commits are sent)\n',
    );
  });

  it('two sessions are both sent', async () => {
    const f = fixture();
    committingSession(f, 'first', '2026-12-24T10:00:00Z');
    const head = committingSession(f, 'second', '2026-12-24T11:00:00Z');
    pushed(f);
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head }).run, url: h.url });
    expect(r.code).toBe(0);
    expect(sentIds(h)).toEqual(['second', 'first']);
    expect(r.out).toContain('sending 2 session logs, ');
  });

  it('--from sends the named transcript and reads no folder', async () => {
    const f = fixture();
    const { sha, file } = writeTestCommit(f);
    const elsewhere = join(temp('dunstan-send-from-'), 'copy.jsonl');
    writeFileSync(elsewhere, readFileSync(file));
    rmSync(join(f.projects), { recursive: true });
    pushed(f);
    const h = await service((r) => checked(r));
    const r = await send(f, ['--from', elsewhere], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.code).toBe(0);
    expect(sentIds(h)).toEqual(['session-one']);
    expect(r.out).toContain(
      '  sent because: named with --from; git confirms it made 1 commit on the branch\n',
    );
    expect(r.out).not.toContain('looked in');
  });
});

// Writes a sub-agent's transcript where Claude Code keeps one: `<session>/subagents/`, beside the
// session's own file. Its lines carry the session's id.
function placeSubagent(f: Fixture, session: string, agent: string, text: string, cwd = f.repo.dir) {
  const dir = join(f.projects, projectFolderName(cwd), session, 'subagents');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `agent-${agent}.jsonl`), text);
}
const shell = (at: string): ToolCall => {
  const t = Date.parse(at);
  return {
    name: 'Bash',
    input: { command: 'git commit -am x' },
    start: new Date(t - 300).toISOString(),
    end: new Date(t + 300).toISOString(),
  };
};
// The calls of a session that only started a sub-agent.
const STARTS_AGENT: ToolCall[] = [
  {
    name: 'Agent',
    input: { prompt: 'do it' },
    start: '2026-12-24T10:00:00Z',
    end: '2026-12-24T10:00:01Z',
  },
];

describe("dunstan send: a sub-agent's work (issue #236)", () => {
  it('names the head commit a sub-agent made, in the log of the session it belongs to', async () => {
    const f = fixture();
    const cwd = f.repo.dir;
    place(f, cwd, 'session-one', transcript('session-one', STARTS_AGENT, { cwd }));
    f.repo.write('src/a.ts', 'export const a = 1;\n');
    const sha = f.repo.commit('a', '2026-12-24T10:00:12Z');
    const write: ToolCall = {
      name: 'Write',
      input: { file_path: join(cwd, 'src/a.ts'), content: 'SECRET-IN-A-SUB-AGENT' },
      start: '2026-12-24T10:00:02Z',
      end: '2026-12-24T10:00:03Z',
    };
    placeSubagent(
      f,
      'session-one',
      'a1',
      transcript('session-one', [write, shell('2026-12-24T10:00:12Z')], { cwd }),
    );
    pushed(f);
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });

    expect(r.err).toBe('');
    const logs = decoded(sentBody(h));
    expect(logs).toHaveLength(1);
    expect(logs[0].sessionId).toBe('session-one');
    expect(logs[0].affectedEntities).toEqual([{ gitCommit: sha }]);
    expect(JSON.stringify(logs)).toContain('src/a.ts');
    expect(JSON.stringify(logs)).not.toContain('SECRET-IN-A-SUB-AGENT');
    expect(r.out).toContain('sub-agents: 1 file is in this log');
    expect(r.out).toContain('git confirms it made 1 commit on the branch');
  });

  it('does not count a commit made while a sub-agent only ran its tests', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    const cwd = f.repo.dir;
    const tests: ToolCall = {
      name: 'Bash',
      input: { command: 'pnpm test' },
      start: '2026-12-24T10:00:02Z',
      end: '2026-12-24T10:09:00Z',
    };
    placeSubagent(f, 'session-one', 'tester', transcript('session-one', [tests], { cwd }));
    pushed(f);
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.out).toContain('sub-agents: 0 files are in this log; 1 left out');
  });

  it.each([
    ['git commit -m "x"', true],
    ['cd src && git -C .. commit --amend --no-edit', true],
    ['git rebase origin/main', true],
    ['git cherry-pick abc', true],
    ['git status', false],
    ['pnpm test', false],
    ['echo commit', false],
    ['git push origin feature', false],
  ])('the command %j could make a commit: %s', (command, could) => {
    expect(COMMITTING.test(command)).toBe(could);
  });

  it('sends only the sub-agent files that made a commit or wrote a file the branch changes', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    const cwd = f.repo.dir;
    const read: ToolCall = {
      name: 'NotebookRead',
      input: {},
      start: '2026-12-24T10:00:02Z',
      end: '2026-12-24T10:00:03Z',
    };
    placeSubagent(f, 'session-one', 'reader', transcript('session-one', [read], { cwd }));
    pushed(f);
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(JSON.stringify(decoded(sentBody(h)))).not.toContain('NotebookRead');
    expect(r.out).toContain('sub-agents: 0 files are in this log; 1 left out');
  });

  it('leaves out a sub-agent file of another directory, of another session, or that is not JSON', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    const at = shell('2026-12-24T10:00:12Z');
    placeSubagent(
      f,
      'session-one',
      'elsewhere',
      transcript('session-one', [{ ...at, name: 'Bash' }], { cwd: temp('dunstan-other-') }),
    );
    placeSubagent(
      f,
      'session-one',
      'stranger',
      transcript('session-two', [at], { cwd: f.repo.dir }),
    );
    placeSubagent(f, 'session-one', 'broken', 'not json\n');
    pushed(f);
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    const [log] = decoded(sentBody(h));
    // The session's own events only: three calls, each with its result.
    expect(log.timeline).toHaveLength(6);
    expect(r.out).toContain('sub-agents: 0 files are in this log; 3 left out');
  });

  it('reads the paths of a sub-agent whose own worktree is gone relative to that worktree', async () => {
    const f = fixture();
    const cwd = f.repo.dir;
    const gone = join(cwd, '.claude/worktrees/agent-a1');
    place(f, cwd, 'session-one', transcript('session-one', STARTS_AGENT, { cwd }));
    f.repo.write('src/a.ts', 'export const a = 1;\n');
    const sha = f.repo.commit('a', '2026-12-24T10:00:12Z');
    const write: ToolCall = {
      name: 'Write',
      input: { file_path: join(gone, 'src/a.ts'), content: 'x' },
      start: '2026-12-24T10:00:02Z',
      end: '2026-12-24T10:00:03Z',
    };
    placeSubagent(
      f,
      'session-one',
      'a1',
      transcript('session-one', [write, shell('2026-12-24T10:00:12Z')], { cwd: gone }),
    );
    pushed(f);
    const h = await service((r) => checked(r));
    await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    const sent = JSON.stringify(decoded(sentBody(h)));
    expect(sent).toContain('"file_path":"src/a.ts"');
    expect(sent).not.toContain('worktrees');
  });

  it('--from reads the sub-agent files beside the transcript it names', async () => {
    const f = fixture();
    const cwd = f.repo.dir;
    const file = place(f, cwd, 'session-one', transcript('session-one', STARTS_AGENT, { cwd }));
    f.repo.write('src/a.ts', 'export const a = 1;\n');
    const sha = f.repo.commit('a', '2026-12-24T10:00:12Z');
    placeSubagent(
      f,
      'session-one',
      'a1',
      transcript('session-one', [shell('2026-12-24T10:00:12Z')], { cwd }),
    );
    pushed(f);
    const h = await service((r) => checked(r));
    await send(f, ['--from', file], { gh: gh({ head: sha }).run, url: h.url });
    expect(decoded(sentBody(h))[0].affectedEntities).toEqual([{ gitCommit: sha }]);
  });

  it('a sub-agent file that would take the log over the limit is left out, and the session still goes', () => {
    const at = '2026-12-24T10:00:12Z';
    const branch: Branch = {
      commits: [{ sha: 'a'.repeat(40), committerTime: Date.parse(at) / 1000 }],
      startTime: Date.parse('2026-12-24T09:00:00Z') / 1000,
      files: new Set(['src/a.ts']),
      isGone: () => false,
      owns: () => true,
    };
    const session = (calls: ToolCall[]) =>
      trimmed(transcript('session-one', calls, { cwd: '/r' }), ['/r'], branch) as FoundSession;
    const big = session([
      shell(at),
      ...Array.from({ length: 12000 }, () => ({ ...shell(at), start: at, end: at })),
    ]);
    expect(big.log.length).toBeLessThan(SEND_LIMITS.logBytes * 2);
    const main = session([shell(at), ...Array.from({ length: 4000 }, () => shell(at))]);
    expect(main.log.length).toBeLessThan(SEND_LIMITS.logBytes);
    const merged = withSubagents(main, [big, session([shell(at)])], branch);
    expect(merged.log.length).toBeLessThanOrEqual(SEND_LIMITS.logBytes);
    expect(merged.subagents).toEqual({ sent: 1, leftOut: 0, tooLarge: 1 });
  });
});

describe('dunstan send: the request limits', () => {
  const candidate = (
    id: string,
    bytes: number,
    reason: SendCandidate['reason'],
    newest: number,
  ): SendCandidate => ({
    sessionId: id,
    uri: `session-${id}.json`,
    log: new Uint8Array(bytes),
    reason,
    newest,
  });
  const size = (chosen: readonly SendCandidate[]) =>
    chosen.reduce((n, c) => n + Math.ceil(c.log.length / 3) * 4, 1000);

  it("the limits are the hosted service's", () => {
    expect(SEND_LIMITS).toEqual({
      logs: 8,
      logBytes: 4 * 1024 * 1024,
      requestBytes: 16 * 1024 * 1024,
    });
  });

  it('a log over 4 MiB is left out, and so is what would take the request over 16 MiB', () => {
    const MiB = 1024 * 1024;
    const { chosen, leftOut } = chooseSessions(
      [
        candidate('big', 4 * MiB + 1, 'commits', 9),
        candidate('a', 3.5 * MiB, 'commits', 8),
        candidate('b', 3.5 * MiB, 'commits', 7),
        candidate('c', 3.5 * MiB, 'writes', 6),
        candidate('d', 3.5 * MiB, 'writes', 5),
      ],
      size,
    );
    expect(chosen.map((c) => c.sessionId)).toEqual(['a', 'b', 'c']);
    expect(leftOut).toEqual([
      { sessionId: 'big', why: 'its log is over 4194304 bytes, the most the service reads' },
      { sessionId: 'd', why: 'the request would be over 16777216 bytes' },
    ]);
  });

  it('more than eight: those that named commits first, newest first', () => {
    const many = [
      ...Array.from({ length: 6 }, (_, i) => candidate(`c${i}`, 10, 'commits', i)),
      ...Array.from({ length: 4 }, (_, i) => candidate(`w${i}`, 10, 'writes', 100 + i)),
    ];
    const { chosen, leftOut } = chooseSessions(many, size);
    expect(chosen.map((c) => c.sessionId)).toEqual([
      'c5',
      'c4',
      'c3',
      'c2',
      'c1',
      'c0',
      'w3',
      'w2',
    ]);
    expect(leftOut.map((l) => l.sessionId)).toEqual(['w1', 'w0']);
  });
});

describe('dunstan send: it stops, sends nothing and says the next step', () => {
  it('HEAD not pushed', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.code).toBe(3);
    expect(h.requests).toEqual([]);
    expect(r.err).toBe(
      `dunstan send: HEAD ${sha} is not on the remote: nothing was sent. Push the branch (git push), then run npx -y dunstan send again.\n`,
    );
  });

  it('the pull request at another commit', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    pushed(f);
    const other = 'c'.repeat(40);
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head: other }).run, url: h.url });
    expect(r.code).toBe(3);
    expect(h.requests).toEqual([]);
    expect(r.err).toBe(
      `dunstan send: HEAD here is ${sha}, but pull request #7's head on GitHub is ${other}: nothing was sent. Push this branch, or check out ${other}, then run npx -y dunstan send again.\n`,
    );
  });

  it('a pull request gh finds in another repository', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    pushed(f);
    const h = await service((r) => checked(r));
    const r = await send(f, [], {
      gh: gh({ head: sha, repo: 'upstream-org/example-repo' }).run,
      url: h.url,
    });
    expect(r.code).toBe(3);
    expect(h.requests).toEqual([]);
    expect(r.err).toContain(
      `dunstan send: gh names pull request #7 of upstream-org/example-repo, but origin is ${REPOSITORY}: nothing was sent.`,
    );
  });

  it('no gh', async () => {
    const f = fixture();
    writeTestCommit(f);
    pushed(f);
    const h = await service((r) => checked(r));
    const r = await send(f, ['--dry-run'], { gh: ghSays({ status: 'missing' }), url: h.url });
    expect(r.code).toBe(3);
    expect(h.requests).toEqual([]);
    expect(r.err).toBe(
      'dunstan send: the GitHub CLI (gh) is not installed, so the pull request is not known: nothing was sent. Name it:\n  npx -y dunstan send --dry-run --pr <number>\n',
    );
  });

  it('gh signed out', async () => {
    const f = fixture();
    writeTestCommit(f);
    pushed(f);
    const h = await service((r) => checked(r));
    const r = await send(f, [], {
      gh: ghSays({
        status: 'failed',
        exitCode: 4,
        stderr: 'To get started with GitHub CLI, please run:  gh auth login',
      }),
      url: h.url,
    });
    expect(r.code).toBe(3);
    expect(h.requests).toEqual([]);
    expect(r.err).toBe(
      'dunstan send: the GitHub CLI (gh) is not signed in, so the pull request is not known: nothing was sent. Sign in (gh auth login), or name it:\n  npx -y dunstan send --pr <number>\n',
    );
  });

  it('gh finds no pull request for the branch', async () => {
    const f = fixture();
    writeTestCommit(f);
    pushed(f);
    const h = await service((r) => checked(r));
    const r = await send(f, [], {
      gh: ghSays({
        status: 'failed',
        exitCode: 1,
        stderr: 'no pull requests found for branch "feature"',
      }),
      url: h.url,
    });
    expect(r.code).toBe(3);
    expect(h.requests).toEqual([]);
    expect(r.err).toBe(
      'dunstan send: gh finds no pull request for this branch: nothing was sent. Open one (gh pr create), or name it:\n  npx -y dunstan send --pr <number>\n',
    );
  });

  it('no session', async () => {
    const f = fixture();
    f.repo.write('x.ts', 'x\n');
    const sha = f.repo.commit('x', '2026-12-24T10:00:00Z');
    pushed(f);
    const h = await service((r) => checked(r));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.code).toBe(3);
    expect(h.requests).toEqual([]);
    const folder = join(f.projects, projectFolderName(f.repo.dir));
    expect(r.err).toBe(
      [
        'dunstan send: no Claude Code session of this repository made a commit on the branch, or wrote a file it changes before its last commit: nothing was sent.',
        `  looked in: ${folder} (there is no such folder)`,
        '  name a transcript:',
        `  npx -y dunstan send --from ${folder}/<session>.jsonl`,
        '',
      ].join('\n'),
    );
  });

  it('no key: says where to make one', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    pushed(f);
    const h = await service((r) => checked(r));
    const r = await send(f, [], {
      gh: gh({ head: sha }).run,
      url: h.url,
      env: { DUNSTAN_KEY: undefined },
    });
    expect(r.code).toBe(3);
    expect(h.requests).toEqual([]);
    expect(r.err).toBe(
      'dunstan send: DUNSTAN_KEY is not set: nothing was sent. Make a key at https://app.cejel.ai (Keys), then run:\n  DUNSTAN_KEY=<your key> npx -y dunstan send\n',
    );
  });

  it('refuses an address override that is not loopback, and names no flag for the key', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    pushed(f);
    for (const url of [
      'https://dunstan.example.com/v0.1/check',
      'http://10.0.0.1/v0.1/check',
      'file:///etc/passwd',
    ]) {
      const r = await send(f, [], { gh: gh({ head: sha }).run, url });
      expect(r.code).toBe(3);
      expect(r.err).toBe(
        'dunstan send: DUNSTAN_HOSTED_URL may name only a loopback address (tests): nothing was sent. Unset it to send to the hosted service.\n',
      );
    }
    const flag = await send(f, ['--key', KEY], { gh: gh({ head: sha }).run });
    expect(flag.code).toBe(3);
    expect(flag.err).not.toContain(KEY);
  });
});

describe('dunstan send: the key is never printed', () => {
  it('not on a 401', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    pushed(f);
    const h = await service(() => errorAnswer(401, 'unauthorized'));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.code).toBe(3);
    expect(r.out + r.err).not.toContain(KEY);
    expect(r.out + r.err).not.toContain(KEY.slice(0, 12));
    expect(r.out + r.err).not.toContain(KEY.slice(-12));
    expect(r.err).toContain(HOSTED_ERROR_LINES.unauthorized);
  });

  it('not when the service cannot be reached', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    pushed(f);
    const h = await service((r) => checked(r));
    const closed = h.url;
    await new Promise((r) => servers.pop()?.close(r));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: closed });
    expect(r.code).toBe(3);
    expect(r.err).toMatch(
      /^dunstan send: the service at http:\/\/127\.0\.0\.1:\d+ could not be reached \([A-Z_]+\): nothing was checked\. Check your connection, then run npx -y dunstan send again\.\n$/,
    );
    expect(r.out + r.err).not.toContain(KEY);
    expect(r.out + r.err).not.toContain(KEY.slice(0, 12));
  });

  it('a redirect is not followed, with or without the key', async () => {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    pushed(f);
    const target = await service((r) => checked(r));
    const h = await service(() => ({ status: 307, body: '', headers: { location: target.url } }));
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.code).toBe(3);
    expect(h.requests).toHaveLength(1);
    expect(target.requests).toEqual([]);
    expect(r.err).toBe(
      'dunstan send: the service answered with a redirect (307), which dunstan send does not follow: nothing was checked. Run npx -y dunstan send again later; if it repeats, write to team@barglabs.ai.\n',
    );
    expect(r.out + r.err).not.toContain(KEY);
  });
});

describe('dunstan send: each answer gives its line and its exit code', () => {
  async function answered(answer: Answer | ((r: Received) => Answer)) {
    const f = fixture();
    const { sha } = writeTestCommit(f);
    pushed(f);
    const h = await service(typeof answer === 'function' ? answer : () => answer);
    const r = await send(f, [], { gh: gh({ head: sha }).run, url: h.url });
    expect(r.out + r.err).not.toContain(KEY);
    return r;
  }
  const result = (r: Run) => r.out.slice(r.out.indexOf('\nverdict:') + 1);

  it('fail from logs exits 1', async () => {
    const r = await answered((req) => checked(req, 'fail'));
    expect(r.code).toBe(1);
    expect(result(r)).toMatch(
      /^verdict: fail\nA commit this session names is not in the pull request: it was amended, rebased away or not pushed\. Push it, or send the session that made the head\.\n/,
    );
  });

  it('unverifiable from logs exits 2', async () => {
    const r = await answered((req) => checked(req, 'unverifiable'));
    expect(r.code).toBe(2);
    expect(result(r)).toMatch(
      /^verdict: unverifiable\nThe pull request's head is not among the commits this session names, so the logs cannot settle it: a commit made by hand, outside the session, reads this way\. Nothing failed, but this is not a pass\.\n/,
    );
  });

  it('pass from a handback block in the description exits 0 and says the block was checked', async () => {
    const r = await answered((req) => checked(req, 'pass', false));
    expect(r.code).toBe(0);
    expect(result(r)).toMatch(
      /^verdict: pass\nEvery claim of the dunstan-handback block in the pull request's description agrees with the record; the session logs were read beside it and do not change the verdict\.\n/,
    );
  });

  it.each([
    [
      'no_selection_signal',
      "the pull request shows none of the signs the service checks for (an agent account, a coding tool's line or a dunstan-handback block in its description, or the label darz:check), and the session logs sent named no commit and no written file. Add the label darz:check to check it.",
    ],
    [
      'excluded',
      'the pull request carries the label do not check, so the service made no record and counted nothing.',
    ],
  ])(
    'skipped (%s) is its own outcome: exit 2, and it says nothing was checked',
    async (reason, words) => {
      const r = await answered({
        status: 200,
        body: JSON.stringify({ status: 'skipped', reason, signals: [], signalsRead: [] }),
      });
      expect(r.code).toBe(2);
      expect(r.out.endsWith(`\nskipped: nothing was checked. ${words}\n`)).toBe(true);
      expect(r.out).not.toContain('verdict:');
    },
  );

  const codes: [number, string][] = [
    [400, 'bad_request'],
    [400, 'invalid_body'],
    [400, 'session_log_digest_mismatch'],
    [400, 'session_log_unreadable'],
    [401, 'unauthorized'],
    [401, 'key_expired'],
    [402, 'allowance_exhausted'],
    [402, 'repository_required_on_free'],
    [403, 'installation_unavailable'],
    [403, 'key_not_for_repository'],
    [404, 'not_readable'],
    [404, 'not_found'],
    [405, 'method_not_allowed'],
    [409, 'pull_request_moved'],
    [409, 'check_in_progress'],
    [413, 'too_large'],
    [413, 'session_log_too_large'],
    [500, 'internal'],
    [500, 'route_refused'],
    [502, 'github_error'],
    [503, 'selection_unavailable'],
    [503, 'meter_reconciliation_unavailable'],
    [503, 'check_lease_lost'],
  ];

  it.each(codes)('%i %s: its own line, exit 3', async (status, code) => {
    const r = await answered(errorAnswer(status, code));
    expect(r.code).toBe(3);
    const line = HOSTED_ERROR_LINES[code];
    expect(line).toBeDefined();
    expect(r.err).toBe(`dunstan send: ${line} (HTTP ${status}, ${code})\n`);
  });

  it('every code is a line of its own', () => {
    const lines = codes.map(([, c]) => HOSTED_ERROR_LINES[c]);
    expect(new Set(lines).size).toBe(lines.length);
  });

  it('every error code docs/hosted.md lists has a line', () => {
    const doc = readFileSync(new URL('../../docs/hosted.md', import.meta.url), 'utf8');
    // The Errors paragraph's codes, and each "`413` `code`" pair anywhere in the document.
    const errors = doc.slice(
      doc.indexOf('Errors are HTTP errors'),
      doc.indexOf('At the Free limit'),
    );
    const listed = [
      ...[...errors.matchAll(/`([a-z]+(?:_[a-z]+)*)`/g)].map((m) => m[1] as string),
      ...[...doc.matchAll(/`[1-5][0-9]{2}`\s+`([a-z]+(?:_[a-z]+)*)`/g)].map((m) => m[1] as string),
    ];
    expect(new Set(listed).size).toBeGreaterThanOrEqual(14);
    for (const code of listed) expect(Object.keys(HOSTED_ERROR_LINES)).toContain(code);
    for (const code of listed) expect(codes.map(([, c]) => c)).toContain(code);
  });

  it('allowance_exhausted gives the counts', async () => {
    const r = await answered(
      errorAnswer(402, 'allowance_exhausted', {
        plan: 'free',
        limit: 20,
        used: 19,
        held: 1,
        billingMonth: '2026-12',
      }),
    );
    expect(r.code).toBe(3);
    expect(r.err).toBe(
      `dunstan send: ${HOSTED_ERROR_LINES.allowance_exhausted} Free plan, 2026-12: 19 merged and 1 held of 20. (HTTP 402, allowance_exhausted)\n`,
    );
  });

  it('a code it does not know, and an answer that is not JSON', async () => {
    const unknown = await answered(errorAnswer(418, 'teapot'));
    expect(unknown.code).toBe(3);
    expect(unknown.err).toBe(
      'dunstan send: the service refused the request: nothing was checked. If it repeats, update dunstan (npx -y dunstan@latest send) or write to team@barglabs.ai. (HTTP 418, teapot)\n',
    );
    const garbled = await answered({ status: 200, body: '<html>' });
    expect(garbled.code).toBe(3);
    expect(garbled.err).toBe(
      'dunstan send: the service answered HTTP 200 with nothing dunstan send can read: nothing was checked. Run npx -y dunstan send again; if it repeats, write to team@barglabs.ai.\n',
    );
  });
});
