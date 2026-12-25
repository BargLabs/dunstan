// `dunstan send` end to end (issue #232): a throwaway repository and a made Claude Code session go
// in; `dunstan send` posts them, over loopback HTTP, to the hosted Worker's own handler with
// Miniflare's D1 and R2 and GitHub answering from recorded responses; the verdict comes back and is
// printed. Nothing is read off this machine and no request reaches the live service.
//
// The signing key is an OpenSSH ed25519 key made here with node:crypto, in the format ssh-keygen
// writes, so the test needs no ssh-keygen.

import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type TempRepo,
  type ToolCall,
  tempRepo,
  transcript,
} from '../../src/__tests__/transcript.js';
import { main } from '../../src/cli/main.js';
import { projectFolderName, SEND_LIMITS } from '../../src/cli/send-sessions.js';
import { type Deps, handle } from '../src/app.js';
import {
  MAX_REQUEST_WITH_SESSION_LOGS_BYTES,
  MAX_SESSION_LOG_BYTES,
  MAX_SESSION_LOGS,
} from '../src/check.js';
import type { Database, Env, RecordBucket } from '../src/env.js';
import {
  type Answer,
  appKey,
  fakeNetwork,
  installationPayload,
  issueKey,
  migrate,
  PR,
  REPO,
  recorded,
  recordedGitHub,
  SIGNER,
  WEBHOOK_SECRET,
  webhook,
} from './support.js';

const CHECKER = { name: 'dunstan', version: '0.1.33', digest: { sha256: '0'.repeat(64) } };

function sshString(value: Buffer | string): Buffer {
  const bytes = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function uint32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

// An unencrypted "openssh-key-v1" private key holding one ed25519 key, as ssh-keygen writes it.
function openSshEd25519(): string {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = Buffer.from(privateKey.export({ format: 'jwk' }).d as string, 'base64url');
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url');
  const blob = Buffer.concat([sshString('ssh-ed25519'), sshString(pub)]);
  const check = randomBytes(4).readUInt32BE(0);
  let inner = Buffer.concat([
    uint32(check),
    uint32(check),
    sshString('ssh-ed25519'),
    sshString(pub),
    sshString(Buffer.concat([seed, pub])),
    sshString('dunstan-send-test'),
  ]);
  for (let i = 1; inner.length % 8 !== 0; i++) inner = Buffer.concat([inner, Buffer.from([i])]);
  const body = Buffer.concat([
    Buffer.from('openssh-key-v1\0', 'latin1'),
    sshString('none'),
    sshString('none'),
    sshString(''),
    uint32(1),
    sshString(blob),
    sshString(inner),
  ]);
  const lines = body.toString('base64').match(/.{1,70}/g) ?? [];
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines.join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`;
}

let mf: Miniflare;
let env: Env;
let key: string;
const cleanup: string[] = [];
const servers: Server[] = [];

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response(null, { status: 404 }); } }',
    d1Databases: ['DB'],
    r2Buckets: ['RECORDS'],
  });
  const DB = (await mf.getD1Database('DB')) as unknown as Database;
  const RECORDS = (await mf.getR2Bucket('RECORDS')) as unknown as RecordBucket;
  await migrate(DB);
  env = {
    DB,
    RECORDS,
    GITHUB_APP_ID: '1',
    GITHUB_APP_PRIVATE_KEY: appKey().privateKey,
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    RECORD_SIGNING_KEY: openSshEd25519(),
    RECORD_SIGNER: SIGNER,
  };
  const deps: Deps = { checker: CHECKER, network: fakeNetwork().fetch, now: () => new Date() };
  await handle(await webhook('installation', installationPayload('created')), env, deps);
  key = await issueKey(env.DB);
});

afterAll(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
  for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true });
  await mf.dispose();
});

// The hosted handler behind a server on loopback; each request's raw body is kept.
async function hostedOnLoopback(answers: Map<string, Answer>): Promise<{
  url: string;
  bodies: Buffer[];
  github: { method: string; url: string }[];
}> {
  const bodies: Buffer[] = [];
  const network = fakeNetwork(answers);
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      bodies.push(body);
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(name, value);
      }
      const response = await handle(
        new Request(`https://hosted.test${req.url}`, {
          method: req.method ?? 'GET',
          headers,
          body,
        }),
        env,
        { checker: CHECKER, network: network.fetch, now: () => new Date() },
      );
      res.writeHead(response.status, { 'content-type': 'application/json' });
      res.end(Buffer.from(await response.arrayBuffer()));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/v0.1/check`, bodies, github: network.requests };
}

function repository(): { repo: TempRepo; config: string } {
  const repo = tempRepo('dunstan-send-hosted-');
  cleanup.push(repo.dir);
  repo.git(['remote', 'add', 'origin', `https://github.com/${REPO}.git`]);
  repo.git(['update-ref', 'refs/remotes/origin/main', repo.git(['rev-parse', 'main'])]);
  repo.git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
  const config = mkdtempSync(join(tmpdir(), 'dunstan-send-hosted-config-'));
  cleanup.push(config);
  return { repo, config };
}

describe('dunstan send, posted to the hosted handler under the emulator', () => {
  it('sends the limits the hosted service enforces', () => {
    expect(SEND_LIMITS).toEqual({
      logs: MAX_SESSION_LOGS,
      logBytes: MAX_SESSION_LOG_BYTES,
      requestBytes: MAX_REQUEST_WITH_SESSION_LOGS_BYTES,
    });
  });

  it('a session that writes and commits: pass, and the printed text', async () => {
    const { repo, config } = repository();
    const calls: ToolCall[] = [
      {
        name: 'Write',
        input: { file_path: join(repo.dir, 'src/a.ts'), content: 'export const a = 1;\n' },
        start: '2026-12-24T10:00:01.100Z',
        end: '2026-12-24T10:00:01.300Z',
      },
      {
        name: 'Bash',
        input: { command: 'pnpm test' },
        start: '2026-12-24T10:00:03.000Z',
        end: '2026-12-24T10:00:10.000Z',
      },
      {
        name: 'Bash',
        input: { command: 'git add -A && git commit -q -m "a"' },
        start: '2026-12-24T10:00:11.500Z',
        end: '2026-12-24T10:00:12.400Z',
      },
    ];
    repo.write('src/a.ts', 'export const a = 1;\n');
    const sha = repo.commit('a', '2026-12-24T10:00:12Z');
    repo.git(['update-ref', 'refs/remotes/origin/feature', 'HEAD']);
    const folder = join(config, 'projects', projectFolderName(repo.dir));
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, 'hosted-session.jsonl'),
      transcript('hosted-session', calls, { cwd: repo.dir }),
    );

    const pull = JSON.parse(recorded('pull'));
    pull.head.sha = sha;
    pull.body = 'Generated with [Claude Code](https://claude.com/claude-code)';
    const files = JSON.parse(recorded('pull-files'));
    files[0].filename = 'src/a.ts';
    const answers = recordedGitHub();
    answers.set(`GET /repos/${REPO}/pulls/${PR}`, { status: 200, body: JSON.stringify(pull) });
    answers.set(`GET /repos/${REPO}/pulls/${PR}/files?per_page=100&page=1`, {
      status: 200,
      body: JSON.stringify(files),
    });
    const hosted = await hostedOnLoopback(answers);

    const sink = { out: '', err: '' };
    const code = await main(['send'], {
      out: (t) => {
        sink.out += t;
      },
      err: (t) => {
        sink.err += t;
      },
      env: { DUNSTAN_KEY: key, DUNSTAN_HOSTED_URL: hosted.url, CLAUDE_CONFIG_DIR: config },
      artifact: import.meta.url,
      readStdin: () => new Uint8Array(),
      cwd: repo.dir,
      gh: () => ({
        status: 'ok',
        stdout: JSON.stringify({
          number: PR,
          url: `https://github.com/${REPO}/pull/${PR}`,
          headRefOid: sha,
          body: pull.body,
        }),
      }),
    });

    expect(sink.err).toBe('');
    expect(hosted.bodies).toHaveLength(1);
    const sent = JSON.parse(hosted.bodies[0]?.toString('utf8') ?? '{}');
    expect(sent.sessionLogs.map((l: { uri: string }) => l.uri)).toEqual([
      'session-hosted-session.json',
    ]);
    const result = sink.out.slice(sink.out.indexOf('\nverdict:') + 1);
    expect(result).toMatch(
      new RegExp(
        [
          '^verdict: pass',
          "The head commit came from this session and no commit it names is missing from the pull request; test counts and the report's prose were not checked\\.",
          'record: https://app\\.cejel\\.ai/records/[0-9a-f]{64} \\(sign in to open it\\), kept until \\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z',
          '',
        ].join('\n'),
      ),
    );
    expect(code).toBe(0);
    expect(sink.out).not.toContain(key);
    expect(sink.out).not.toContain(repo.dir);
  });
});
