// A session log can carry secrets the person sharing it cannot see (#222; Panfilov et al.,
// arXiv:2608.09867, found keys inside encrypted reasoning blocks of published agent logs). This test
// gives `dunstan check --session-log` a log with three fake secrets, one in a reasoning block, one
// in a shell command a rule reads and one in tool output, and proves that none of them, and none of
// their base64 forms, reaches the record, the printed output, the re-run's record and output, or the
// usage error of a log the extractor refuses. It also feeds the Claude Code converter a transcript
// whose `thinking` and `redacted_thinking` blocks hold a fake secret and proves the converted log
// drops it. hosted/test/session-log-secrets.test.ts holds the same for POST /v0.1/check.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { basePullRequest, fakeGitHub, HEAD, REPO } from '../__tests__/fake-github.js';
import { FAKE_SECRETS, secretNeedles } from '../__tests__/fake-secrets.js';
import { convert } from '../sessionlog/claude-code.js';
import { main } from './main.js';

const LOGS = fileURLToPath(new URL('../../fixtures/session-logs/', import.meta.url));
const ROOT = '/home/dev/example-repo';
const FILES = [{ filename: 'src/a.ts', status: 'modified' }];
const BLOCK = { dunstan: '0.1', headCommit: HEAD, filesChanged: ['src/a.ts'] };
const BODY = `Done.\n\n\`\`\`dunstan-handback\n${JSON.stringify(BLOCK)}\n\`\`\`\n`;
const NEEDLES = secretNeedles();

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workdir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dunstan-222-'));
  dirs.push(dir);
  return dir;
}

async function run(args: string[]): Promise<{ code: number; text: string }> {
  const fake = fakeGitHub({
    pr: basePullRequest({ body: BODY, changed_files: FILES.length }),
    files: FILES,
  });
  const sink = { text: '' };
  const write = (t: string) => {
    sink.text += t;
  };
  const code = await main(args, {
    out: write,
    err: write,
    env: { GITHUB_TOKEN: 'test-token' },
    artifact: import.meta.url,
    fetch: fake.fetch,
    readStdin: () => new Uint8Array(),
  });
  return { code, text: sink.text };
}

const checkArgs = (out: string, log: string) => [
  'check',
  '--repo',
  REPO,
  '--pr',
  '7',
  '--report-pr-body',
  '--out',
  out,
  '--session-log',
  log,
  '--session-log-root',
  ROOT,
];

function expectNoSecret(text: string, where: string) {
  for (const needle of NEEDLES) expect(text, `${where} holds ${needle}`).not.toContain(needle);
}

describe('the fake secrets', () => {
  it('sit where the test says: a reasoning block, a shell command a rule reads, tool output', () => {
    const log = JSON.parse(readFileSync(join(LOGS, 'fake-secrets.json'), 'utf8'));
    const [thought, pre, post] = log.timeline;
    expect(JSON.stringify(thought.thinking)).toContain(FAKE_SECRETS.reasoning);
    expect(thought.thinking.map((b: { type: string }) => b.type)).toContain('redacted_thinking');
    expect(thought.thinking[1].encrypted_content).toBe(FAKE_SECRETS.reasoning);
    expect(pre.tool_input.command).toContain(FAKE_SECRETS.command);
    expect(post.tool_output).toContain(FAKE_SECRETS.toolOutput);
  });
});

describe('dunstan check --session-log with a log that holds secrets', () => {
  it('writes none of them, or their base64 forms, into the record or the printed output', async () => {
    const dir = workdir();
    const out = join(dir, 'r.json');
    const r = await run(checkArgs(out, join(LOGS, 'fake-secrets.json')));
    expect(r.code).toBe(0);
    const written = readFileSync(out, 'utf8');
    const entry = JSON.parse(written).predicate.evidence.sessionLogs[0];
    // The shell command was read by a rule, and is kept as its class only.
    expect(entry.events[0]).toMatchObject({ toolName: 'Shell', class: 'test' });
    expect(entry.events[1]).toMatchObject({ toolName: 'Write', paths: [{ repoPath: 'src/a.ts' }] });
    expectNoSecret(written, 'the record');
    expectNoSecret(r.text, 'the printed output');
  });

  it('writes none of them on dunstan rerun with the same log', async () => {
    const dir = workdir();
    const out = join(dir, 'r.json');
    const log = join(LOGS, 'fake-secrets.json');
    expect((await run(checkArgs(out, log))).code).toBe(0);
    const again = join(dir, 'r2.json');
    const r = await run([
      'rerun',
      out,
      '--out',
      again,
      '--session-log',
      log,
      '--session-log-root',
      ROOT,
    ]);
    expect(r.code).toBe(0);
    expectNoSecret(readFileSync(again, 'utf8'), 'the re-run record');
    expectNoSecret(r.text, 'the re-run output');
  });

  it('quotes none of them when the extractor refuses the log', async () => {
    const dir = workdir();
    const notJson = join(dir, 'not-json.json');
    // Cut inside the command, so a parser that quotes the text near its error would quote a secret.
    const bytes = readFileSync(join(LOGS, 'fake-secrets.json'), 'utf8');
    writeFileSync(notJson, bytes.slice(0, bytes.indexOf(FAKE_SECRETS.command) + 20));
    for (const log of [join(LOGS, 'fake-secrets-events.json'), notJson]) {
      const out = join(dir, 'refused.json');
      const r = await run(checkArgs(out, log));
      expect(r.code).toBe(3);
      expect(r.text).toContain(log);
      expectNoSecret(r.text, `the refusal of ${log}`);
      expect(() => readFileSync(out)).toThrow();
    }
  });
});

describe('the Claude Code converter and reasoning blocks', () => {
  const transcript = readFileSync(join(LOGS, 'claude-code-fake-secrets.jsonl'), 'utf8');

  it('drops a thinking and a redacted_thinking block that hold a secret, and tool output', () => {
    expect(transcript).toContain('"type":"thinking"');
    expect(transcript).toContain('"type":"redacted_thinking"');
    const converted = JSON.stringify(convert(transcript));
    for (const needle of secretNeedles([FAKE_SECRETS.reasoning, FAKE_SECRETS.toolOutput])) {
      expect(converted).not.toContain(needle);
    }
    expect(converted).not.toContain('thinking');
    expect(converted).not.toContain('FAKE-signature');
  });

  it('keeps a shell command, secret and all: a converted log is not safe to publish', () => {
    const converted = convert(transcript);
    expect(converted.timeline[0]?.tool_input.command).toContain(FAKE_SECRETS.command);
  });

  it('gives a log whose record and output hold none of the secrets', async () => {
    const dir = workdir();
    const log = join(dir, 'converted.json');
    writeFileSync(log, JSON.stringify(convert(transcript)));
    const out = join(dir, 'r.json');
    const r = await run(checkArgs(out, log));
    expect(r.code).toBe(0);
    expectNoSecret(readFileSync(out, 'utf8'), 'the record');
    expectNoSecret(r.text, 'the printed output');
  });
});
