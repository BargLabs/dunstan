// dunstan session-log --from <transcript.jsonl> [--repo-root <dir>] [--base <ref>] --out <log.json>
// (DRAFT 0.2.0, spec D.17.10): a Claude Code transcript, trimmed to the session log `dunstan check
// --session-log` reads, with the commits git confirms the session made (src/sessionlog/trim.ts).
//
// One transcript per run, one log per session: for several sessions, run it once per transcript and
// give every log to `dunstan check`. It reads the transcript and the local git repository and
// nothing else: no network, no model. `--repo-root` defaults to the root of the repository the
// command runs in, and `--base` to the remote's default branch, found as `dunstan template` finds it.
// The commits it may name are `merge-base(base, HEAD)..HEAD`.

import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { type BranchCommit, trimTranscript } from '../sessionlog/trim.js';
import { commitOf, defaultBase, git, TemplateError } from '../template/template.js';
import { type CliIo, UsageError } from './output.js';

const SHA = /^[0-9a-f]{40}$/;

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// The commits merge-base(base, HEAD)..HEAD, oldest first, each with its committer time.
export function branchCommits(cwd: string, base: string): BranchCommit[] {
  if (base.startsWith('-')) throw new TemplateError(`--base ${base} is not a ref`);
  const head = commitOf(cwd, 'HEAD');
  if (head === undefined) throw new TemplateError('HEAD cannot be read: the branch has no commit');
  const baseCommit = commitOf(cwd, base);
  if (baseCommit === undefined) throw new TemplateError(`the base ${base} cannot be resolved`);
  const mb = git(cwd, ['merge-base', baseCommit, head]);
  const mergeBase = mb.stdout.trim();
  if (!mb.ok || !SHA.test(mergeBase)) {
    throw new TemplateError(`HEAD and the base ${base} have no merge base`);
  }
  const log = git(cwd, [
    'log',
    '--no-show-signature',
    '--reverse',
    '--format=%H %ct',
    `${mergeBase}..${head}`,
  ]);
  if (!log.ok) throw new TemplateError(`git log cannot list the commits: ${log.stderr}`);
  return log.stdout
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const [sha, time] = line.split(' ');
      if (sha === undefined || !SHA.test(sha) || !/^[0-9]+$/.test(time ?? '')) {
        throw new TemplateError(`git log printed a line it should not: ${line}`);
      }
      return { sha, committerTime: Number(time) };
    });
}

export async function sessionLog(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      from: { type: 'string' },
      out: { type: 'string' },
      'repo-root': { type: 'string' },
      base: { type: 'string' },
    },
  });
  const from = values.from;
  const out = values.out;
  if (from === undefined) throw new UsageError('session-log needs --from <transcript.jsonl>');
  if (out === undefined) throw new UsageError('session-log needs --out <log.json>');

  const cwd = values['repo-root'] ?? io.cwd ?? process.cwd();
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!top.ok) throw new TemplateError(`not a git repository: ${cwd}`);
  const toplevel = top.stdout.trim();
  // The root as given and as git and the file system spell it: a transcript holds the agent's.
  const roots = [
    ...new Set([
      ...(values['repo-root'] === undefined ? [] : [resolve(values['repo-root'])]),
      toplevel,
      realpathOr(toplevel),
    ]),
  ];
  const base = values.base ?? defaultBase(toplevel, 'cli');
  const commits = branchCommits(toplevel, base);

  let bytes: Buffer;
  try {
    bytes = readFileSync(from);
  } catch {
    throw new UsageError(`--from ${from}: cannot be read`);
  }
  let result: ReturnType<typeof trimTranscript>;
  try {
    result = trimTranscript(bytes.toString('utf8'), { roots, commits });
  } catch (e) {
    throw new UsageError(`--from ${from}: ${(e as Error).message}`);
  }
  if (result.log.sessionId === null || result.log.sessionId === '') {
    throw new UsageError(`--from ${from}: names no sessionId; is it a Claude Code transcript?`);
  }
  const written = `${JSON.stringify(result.log, null, 2)}\n`;
  writeFileSync(out, written);

  const lines = [
    `dunstan session-log: wrote ${out}`,
    `  session: ${result.log.sessionId}`,
    `  writes: ${result.writes}; commands: ${result.commands} (kept by class, never by text)`,
    `  paths outside the repository, dropped: ${result.droppedPaths}`,
    `  commits named: ${result.commits.length} of ${commits.length} on the branch since ${base}`,
    ...result.commits.map((c) => `    ${c}`),
    `  size: ${bytes.length} bytes read, ${Buffer.byteLength(written)} bytes written`,
  ];
  io.out(`${lines.join('\n')}\n`);
  return 0;
}
