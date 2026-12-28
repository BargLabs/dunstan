// dunstan send [--pr <n>] [--from <transcript.jsonl>]... [--base <ref>] [--dry-run] [--save <dir>]
// (issue #232): one line sends this repository's Claude Code sessions to the hosted check and prints
// the verdict.
//
// Run in the repository, after the pull request is open. The repository is the one `origin` names;
// the pull request is --pr, or the one the GitHub CLI (`gh pr view`) names for this branch, never a
// guess; HEAD must be on the remote and, when gh can say, be the pull request's head. The sessions
// are --from's files, or the transcripts Claude Code keeps for this repository (./send-sessions.ts),
// each trimmed in memory by the converter `dunstan session-log` uses. What will be sent is printed
// first; --dry-run stops there, sends nothing and needs no key. Then one request goes to the hosted
// service over HTTPS, with the key from DUNSTAN_KEY (never a flag, which lands in shell history; never
// printed), following no redirect, and the answer is printed: the verdict first, then what it means.
//
// The report sent is the pull request's description when gh can read it (it is already on GitHub,
// and may carry a dunstan-handback block), or else one fixed sentence that claims nothing. Each log's
// `uri` is `session-<session id>.json`: no path of this machine is sent. Nothing is written to disk
// unless --save names a directory.
//
// The Claude Code plugin runs this without anyone typing it: ./send-hook.ts, which hears how it went
// through `tell`.
//
// Exit codes as `dunstan check`: 0 pass, 1 fail, 2 unverifiable, 3 a stop or an error. `skipped`
// (the service checked nothing) exits 2 and says so: it is never a pass.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { CHECKER_VERSION } from '../record/checker.js';
import type { BranchCommit } from '../sessionlog/trim.js';
import {
  defaultBase,
  git,
  headCommit,
  isPushed,
  originRepository,
  TemplateError,
} from '../template/template.js';
import { type CliIo, EXIT, type GhResult, type GhRunner, UsageError } from './output.js';
import {
  type Branch,
  chooseSessions,
  type Discovery,
  defaultTranscriptFiles,
  type FoundSession,
  findSessions,
  type LeftOut,
  projectFolderName,
  SEND_LIMITS,
  subagentsOf,
  trimmed,
  withSubagents,
} from './send-sessions.js';
import { branchCommits } from './session-log.js';

export const HOSTED_URL = 'https://dunstan.barglabs.ai/v0.1/check';
export const FIXED_REPORT =
  'Sent by dunstan send with session logs and no report of its own: this sentence claims nothing.';
const KEYS = 'https://app.cejel.ai';
const APP = 'https://github.com/apps/cejel-by-barg-labs';
// Where GitHub installs the App, or for an account that has it, changes the repositories it reads.
const REPOSITORIES = `${APP}/installations/new`;
// The line a person can run as printed, whether or not dunstan is installed.
const SEND = 'npx -y dunstan send';
const UPDATE = 'npx -y dunstan@latest send';

// One line per error code the service answers (hosted/src, docs/hosted.md "Errors"): what happened
// and what to do next. Each says that nothing was checked.
export const HOSTED_ERROR_LINES: Readonly<Record<string, string>> = {
  bad_request: `the service found the request malformed: nothing was checked. This is a fault in dunstan send: update it (${UPDATE}); if it repeats, write to team@barglabs.ai with the output of ${SEND} --dry-run.`,
  invalid_body: `the service could not read the request as UTF-8 JSON: nothing was checked. Update dunstan (${UPDATE}); if it repeats, write to team@barglabs.ai.`,
  session_log_digest_mismatch: `the service found a session log whose bytes do not match their SHA-256, so it was changed on the way: nothing was checked. Run ${SEND} again; if it repeats, look for a proxy that rewrites requests.`,
  session_log_unreadable: `the service's extractor could not read a session log: nothing was checked. Update dunstan (${UPDATE}), or leave that session out by naming the others with --from; if it repeats, write to team@barglabs.ai.`,
  unauthorized: `the service did not accept the key in DUNSTAN_KEY: nothing was checked. Check that it is the whole key, or make another at ${KEYS} (Keys).`,
  key_expired: `the key in DUNSTAN_KEY has expired: nothing was checked. Make another at ${KEYS} (Keys).`,
  allowance_exhausted: `this month's Free checks are all taken: nothing was checked, and this is not a pass. Wait for a slot to free, or change the plan at ${KEYS}.`,
  repository_required_on_free: `on Free and the trial a key works for one repository, and this key names none: nothing was checked. Make a key for this repository at ${KEYS} (Keys).`,
  key_not_for_repository: `the key in DUNSTAN_KEY is for another repository: nothing was checked. Use this repository's key, or make one at ${KEYS} (Keys).`,
  installation_unavailable: `the GitHub App installation cannot be used (suspended, or being removed): nothing was checked. Check the installation at ${APP}.`,
  not_readable: `the GitHub App cannot read this repository or pull request: nothing was checked. The usual cause is that the App is not on this repository. Open ${REPOSITORIES}, choose the account, add the repository under Repository access and save, then run ${SEND} again. If it is there already, check the pull request number.`,
  not_found: `the service has no such address: nothing was checked. Update dunstan (${UPDATE}).`,
  method_not_allowed: `the service refused the method: nothing was checked. Update dunstan (${UPDATE}).`,
  pull_request_moved: `the pull request moved while it was checked: nothing was checked. Wait for pushes to finish, then run ${SEND} again.`,
  check_in_progress: `another check holds this pull request or the last free slot: nothing was checked. Run ${SEND} again in a minute.`,
  too_large:
    'the request is over the size the service reads: nothing was checked. Send fewer sessions, naming them with --from.',
  session_log_too_large:
    'a session log is over the 4 MiB the service reads: nothing was checked. Leave that session out, naming the others with --from.',
  internal: `the service failed: nothing was checked. Run ${SEND} again; if it repeats, write to team@barglabs.ai.`,
  route_refused:
    'the service refused a GitHub read it would have needed: nothing was checked. Write to team@barglabs.ai, naming the pull request.',
  github_error: `GitHub did not answer the service: nothing was checked. Run ${SEND} again in a few minutes.`,
  selection_unavailable: `GitHub did not answer the read the plan needs to decide whether to check this pull request: nothing was checked. Run ${SEND} again shortly.`,
  meter_reconciliation_unavailable: `GitHub did not answer the read that frees the plan's slots: nothing was checked. Run ${SEND} again shortly.`,
  check_lease_lost: `the check outlasted its slot: nothing was checked. Run ${SEND} again.`,
};
const UNKNOWN_ERROR = `the service refused the request: nothing was checked. If it repeats, update dunstan (${UPDATE}) or write to team@barglabs.ai.`;

const SKIPPED: Readonly<Record<string, string>> = {
  no_selection_signal:
    "the pull request shows none of the signs the service checks for (an agent account, a coding tool's line or a dunstan-handback block in its description, or the label darz:check), and the session logs sent named no commit and no written file. Add the label darz:check to check it.",
  excluded:
    'the pull request carries the label do not check, so the service made no record and counted nothing.',
};

const WHAT_LEAVES = `what leaves this machine: the repository and pull request named above, the report, and each session log listed, with the sub-agents' work it counts: its session id, the harness and model names, each tool event's name, id and time, each written path inside the repository, each command's class and the commits git confirms it made. No prompt, answer, thinking, file content, tool output, command text or path outside the repository is in it. ${SEND} --dry-run shows this and sends nothing.`;

type Verdict = 'pass' | 'fail' | 'unverifiable';
const VERDICTS: readonly string[] = ['pass', 'fail', 'unverifiable'];

function verdictSentence(verdict: Verdict, fromLogs: boolean, sessions: number): string {
  const one = sessions === 1;
  if (fromLogs) {
    if (verdict === 'pass') {
      return one
        ? "The head commit came from this session and no commit it names is missing from the pull request; test counts and the report's prose were not checked."
        : "The head commit came from one of these sessions and no commit they name is missing from the pull request; test counts and the report's prose were not checked.";
    }
    if (verdict === 'fail') {
      return `A commit ${one ? 'this session names' : 'these sessions name'} is not in the pull request: it was amended, rebased away or not pushed. Push it, or send the session that made the head.`;
    }
    return `The pull request's head is not among the commits ${one ? 'this session names' : 'these sessions name'}, so the logs cannot settle it: a commit made by hand, outside the session, reads this way. Nothing failed, but this is not a pass.`;
  }
  if (verdict === 'pass') {
    return "Every claim of the dunstan-handback block in the pull request's description agrees with the record; the session logs were read beside it and do not change the verdict.";
  }
  if (verdict === 'fail') {
    return "The record contradicts at least one claim of the dunstan-handback block in the pull request's description; the claims below show which.";
  }
  return "The record cannot settle at least one claim of the dunstan-handback block in the pull request's description; the claims below show which. Nothing failed, but this is not a pass.";
}

// Text from the service, printed only after every character outside printable ASCII is replaced.
const printable = (text: string) => text.replace(/[^\x20-\x7e]/g, '?');
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const PLAIN_NAME = /^[A-Za-z0-9._-]{1,200}$/;
const plainName = (n: unknown): n is string =>
  typeof n === 'string' && PLAIN_NAME.test(n) && n !== '.' && n !== '..';

export function defaultGh(env: CliIo['env']): GhRunner {
  // gh is given the environment without the key: it has no use for it.
  const { DUNSTAN_KEY: _key, ...rest } = env;
  return (args, cwd) => {
    try {
      const stdout = execFileSync('gh', args, {
        cwd,
        env: rest as NodeJS.ProcessEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 16 * 1024 * 1024,
        timeout: 60_000,
      });
      return { status: 'ok', stdout };
    } catch (e) {
      const err = e as NodeJS.ErrnoException & { status?: number | null; stderr?: string };
      if (err.code === 'ENOENT') return { status: 'missing' };
      return {
        status: 'failed',
        exitCode: typeof err.status === 'number' ? err.status : -1,
        stderr: String(err.stderr ?? ''),
      };
    }
  };
}

// The address requests go to: the hosted service, or for tests a loopback address only.
function endpoint(env: CliIo['env']): string | null {
  const override = env.DUNSTAN_HOSTED_URL;
  if (override === undefined || override === '') return HOSTED_URL;
  let url: URL;
  try {
    url = new URL(override);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  const host = url.hostname;
  const loopback = host === 'localhost' || host === '[::1]' || /^127(\.[0-9]{1,3}){3}$/.test(host);
  return loopback ? url.href : null;
}

// What a send reads of the pull request with `gh pr view --json`.
export const NO_PULL_REQUEST = /no (open )?pull requests? found/i;
export const PULL_FIELDS = 'number,url,headRefOid,body,state,mergeCommit';

interface PullView {
  number: number;
  repository: string;
  head: string;
  body: string;
  // The merge commit of a merged pull request, or null.
  mergedAs: string | null;
}

function pullView(result: GhResult): PullView | null {
  if (result.status !== 'ok') return null;
  try {
    const v = JSON.parse(result.stdout) as Record<string, unknown>;
    const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([0-9]+)$/.exec(String(v.url));
    if (m === null || typeof v.number !== 'number' || String(v.number) !== m[2]) return null;
    if (typeof v.headRefOid !== 'string' || !/^[0-9a-f]{40}$/.test(v.headRefOid)) return null;
    const body = typeof v.body === 'string' ? v.body : '';
    const merge = (v.mergeCommit as { oid?: unknown } | null | undefined)?.oid;
    const mergedAs =
      v.state === 'MERGED' && typeof merge === 'string' && /^[0-9a-f]{40}$/.test(merge)
        ? merge
        : null;
    return { number: v.number, repository: m[1] as string, head: v.headRefOid, body, mergedAs };
  } catch {
    return null;
  }
}

export const signedOut = (r: GhResult) =>
  r.status === 'failed' &&
  (r.exitCode === 4 || /gh auth login|not logged in|authentication/i.test(r.stderr));

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// The folder git keeps a checkout's repository in, which all its worktrees share, or null.
function commonDir(folder: string): string | null {
  try {
    if (!statSync(folder).isDirectory()) return null;
    const r = git(folder, ['rev-parse', '--git-common-dir']);
    return r.ok ? realpathOr(resolve(folder, r.stdout.trim())) : null;
  } catch {
    // Gone, or not to be entered.
    return null;
  }
}

// The repository's top level and its worktrees, as given and as the file system resolves them,
// longest first: a path in a worktree kept inside the repository (.claude/worktrees/one) belongs to
// that worktree, and the first root that holds a path is the one it is made relative to. A folder git
// still lists as a worktree, where another repository is now, is no root. With `strict` neither is one
// that is gone: another repository can have been there since, and left nothing that shows it.
function repositoryRoots(toplevel: string, strict: boolean): string[] {
  const list = git(toplevel, ['worktree', 'list', '--porcelain']);
  const own = commonDir(toplevel);
  const worktrees = list.ok
    ? list.stdout
        .split('\n')
        .filter((l) => l.startsWith('worktree '))
        .map((l) => l.slice('worktree '.length))
        .filter((p) => (existsSync(p) ? own !== null && commonDir(p) === own : !strict))
    : [];
  return [...new Set([toplevel, ...worktrees].flatMap((p) => [resolve(p), realpathOr(p)]))].sort(
    (a, b) => b.length - a.length,
  );
}

// Where Claude Code keeps the worktrees it makes, and removes when their agent ends.
const AGENT_WORKTREE = /^\.claude\/worktrees\/[^/]+(?:\/|$)/;

const REPOSITORY_MARKS = ['.git', '.jj', '.hg', '.svn'];
// Whether anything is there, a link that leads nowhere included. What cannot be looked at counts.
const isThere = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
};
const holdsRepository = (folder: string) =>
  REPOSITORY_MARKS.some((mark) => isThere(join(folder, mark))) ||
  // A bare repository, as git knows one.
  ['HEAD', 'objects', 'refs'].every((name) => existsSync(join(folder, name)));

// Whether a path is this repository's, not one of a repository kept inside it: between it and the
// root no folder holds a repository of its own, and none is a submodule of the index or the branch,
// checked out or not. A link is followed: what it leads to must be this repository's too.
//
// A folder that is gone cannot say whether it was a repository of its own. With `strict`, for a send
// no person starts or reads first, it counts only if the branch holds it, there or in a worktree
// Claude Code made. What the disk no longer shows cannot be told: a folder that held another
// repository, and is now an ordinary folder, or is gone from where Claude Code keeps its worktrees.
function ownership(
  toplevel: string,
  roots: readonly string[],
  commits: readonly string[],
  strict: boolean,
): Branch['owns'] {
  // Letter case does not tell two folders apart on every file system.
  const submodules = new Set<string>();
  const folders = new Set<string>(['']);
  const entries = (args: string[]) => {
    const r = git(toplevel, args);
    if (!r.ok) throw new TemplateError(`git ${args[0]} does not list the repository's folders`);
    for (const line of r.stdout.split('\0')) {
      const path = line.slice(line.indexOf('\t') + 1);
      if (line.startsWith('160000 ')) submodules.add(path.toLowerCase());
      else if (line.startsWith('040000 ')) folders.add(path);
    }
  };
  for (const c of commits) entries(['ls-tree', '-r', '-d', '-z', c]);
  entries(['ls-files', '-s', '-z']);
  const sources = [
    ['-f', join(toplevel, '.gitmodules')],
    ...[...commits, ''].map((c) => ['--blob', `${c}:.gitmodules`]),
  ];
  for (const source of sources) {
    const r = git(toplevel, ['config', '-z', ...source, '--get-regexp', '^submodule\\..*\\.path$']);
    for (const entry of r.ok ? r.stdout.split('\0') : []) {
      const path = entry.slice(entry.indexOf('\n') + 1).replace(/\/+$/, '');
      if (path !== '') submodules.add(path.toLowerCase());
    }
  }
  // The path in the repository, whichever root holds it, one of Claude Code's gone worktrees included.
  const inRepository = (path: string): string | null => {
    const root = roots.find((r) => path === r || path.startsWith(`${r}${sep}`));
    if (root === undefined) return null;
    return relative(root, path).split(sep).join('/').replace(AGENT_WORKTREE, '');
  };
  const memo = <T>(answer: (path: string) => T) => {
    const known = new Map<string, T>();
    return (path: string): T => {
      if (!known.has(path)) known.set(path, answer(path));
      return known.get(path) as T;
    };
  };
  const reaches = memo((path: string): boolean => {
    if (roots.includes(path)) return true;
    if (dirname(path) === path || holdsRepository(path)) return false;
    const rel = inRepository(path);
    return rel !== null && !submodules.has(rel.toLowerCase()) && reaches(dirname(path));
  });
  // As the file system resolves it, as far as it exists; null under a link that leads nowhere.
  const real = memo((path: string): string | null => {
    if (existsSync(path) || dirname(path) === path) return realpathOr(path);
    if (isThere(path)) return null;
    const parent = real(dirname(path));
    return parent === null ? null : join(parent, basename(path));
  });
  const ownsFolder = memo((folder: string): boolean => {
    const resolved = real(folder);
    if (resolved === null || !reaches(folder) || !reaches(resolved)) return false;
    return !strict || existsSync(folder) || folders.has(inRepository(folder) ?? '..');
  });
  return (given, kind) => {
    const path = resolve(given);
    if (kind === 'folder') return ownsFolder(path);
    // A file written and since removed is judged by its folder; one that is a link, by its target.
    if (!ownsFolder(dirname(path)) || !reaches(path)) return false;
    const resolved = real(path);
    return resolved !== null && reaches(resolved);
  };
}

// What `trimmed` weighs a session against: the commits, when the branch starts and what it changes.
function branchOf(
  toplevel: string,
  base: string,
  commits: readonly BranchCommit[],
  roots: readonly string[],
  strict: boolean,
): Branch {
  const start = git(toplevel, ['merge-base', base, 'HEAD']).stdout.trim();
  const time = git(toplevel, ['show', '-s', '--no-show-signature', '--format=%ct', start]);
  const files = git(toplevel, ['diff', '--name-only', '--no-renames', '-z', start, 'HEAD']);
  if (start === '' || !time.ok || !/^[0-9]+$/.test(time.stdout.trim()) || !files.ok) {
    throw new TemplateError(`git cannot say what the branch changes since ${base}`);
  }
  return {
    commits,
    startTime: Number(time.stdout.trim()),
    files: new Set(files.stdout.split('\0').filter((p) => p !== '')),
    isGone: (dir) => {
      const rel = relative(toplevel, dir);
      const inTree = (commit: string) => git(toplevel, ['cat-file', '-e', `${commit}:${rel}`]).ok;
      return !existsSync(dir) && !inTree(start) && !inTree('HEAD');
    },
    owns: ownership(toplevel, roots, [start, 'HEAD'], strict),
  };
}

// The working directories a transcript named with --from gives.
function workingDirectories(text: string): string[] {
  const found = new Set<string>();
  for (const line of text.split('\n')) {
    try {
      const cwd = (JSON.parse(line) as { cwd?: unknown } | null)?.cwd;
      if (typeof cwd === 'string') found.add(cwd);
    } catch {
      // An empty or broken line: the converter says so.
    }
  }
  return [...found];
}

function sentBecause(s: FoundSession, viaFrom: boolean): string {
  const commits = s.result.commits.length;
  const because =
    commits > 0
      ? `git confirms it made ${plural(commits, 'commit')} on the branch`
      : s.branchWrites > 0
        ? `it wrote ${plural(s.branchWrites, 'file')} this branch changes, before the branch's last commit`
        : 'git confirms no commit it made on the branch, and it wrote no file this branch changes before its last commit';
  return viaFrom ? `named with --from; ${because}` : because;
}

function subagentLine(s: FoundSession): string[] {
  if (s.subagents === undefined) return [];
  const { sent, leftOut, tooLarge } = s.subagents;
  const parts = [`${plural(sent, 'file')} ${sent === 1 ? 'is' : 'are'} in this log`];
  if (leftOut > 0) {
    parts.push(
      `${leftOut} left out (no commit on the branch and no file it changes, or not this session's work in this repository)`,
    );
  }
  if (tooLarge > 0) {
    parts.push(`${tooLarge} left out (the log would be over ${SEND_LIMITS.logBytes} bytes)`);
  }
  return [`  sub-agents: ${parts.join('; ')}`];
}

function sessionLines(s: FoundSession, viaFrom: boolean): string[] {
  const classes = s.commandsByClass.map(([c, n]) => `${c} ${n}`).join(', ');
  const commands =
    s.result.commands === 0 ? 'commands: 0' : `commands: ${s.result.commands} (${classes})`;
  return [
    `session ${printable(s.sessionId)}`,
    `  sent because: ${sentBecause(s, viaFrom)}`,
    `  writes: ${s.repoWrites} inside the repository; ${commands}, kept by class, never by text`,
    ...(s.goneFolder === null
      ? []
      : [`  worked in ${printable(s.goneFolder)}, which is gone; its paths are read from there`]),
    ...subagentLine(s),
    `  paths outside the repository, dropped: ${s.result.droppedPaths}`,
    `  commits named: ${s.result.commits.length}`,
    ...s.result.commits.map((c) => `    ${c}`),
    `  size: ${s.log.length} bytes`,
  ];
}

function discoveryNotes(d: Discovery): string[] {
  const notes: string[] = [];
  if (d.otherProject > 0) {
    notes.push(
      d.otherProject === 1
        ? 'left out: 1 transcript under a matching folder starts in a working directory outside this repository; it was read no further'
        : `left out: ${d.otherProject} transcripts under a matching folder start in a working directory outside this repository; they were read no further`,
    );
  }
  if (d.noWorkingDirectory > 0) {
    notes.push(
      `left out: ${plural(d.noWorkingDirectory, 'transcript')} under a matching folder ${d.noWorkingDirectory === 1 ? 'names' : 'name'} no working directory, so ${d.noWorkingDirectory === 1 ? 'it is' : 'they are'} not known to be this repository's`,
    );
  }
  if (d.neither > 0) {
    notes.push(
      `left out: ${plural(d.neither, 'transcript')} of this repository made no commit on the branch and wrote no file it changes before its last commit`,
    );
  }
  if (d.unreadable > 0) {
    notes.push(
      `left out: ${plural(d.unreadable, 'transcript')} could not be read as a Claude Code transcript`,
    );
  }
  if (d.notRead > 0) {
    notes.push(
      `not read: ${plural(d.notRead, 'sub-agent file')} (agent-*.jsonl) outside a session's own folder`,
    );
  }
  return notes;
}

// One line, however many worktrees and subdirectories have a folder: the shortest name, which is the
// repository's own when it has one, and how many more.
function lookedIn(folders: readonly string[]): string {
  const first = [...folders].sort((a, b) => a.length - b.length || (a < b ? -1 : 1))[0];
  const more = folders.length - 1;
  return `  looked in: ${first}${more === 0 ? '' : `, and ${more} more for its worktrees and subdirectories`}`;
}

const leftOutLine = (l: LeftOut) => `left out: session ${printable(l.sessionId)} (${l.why})`;

function causeCode(e: unknown): string {
  const cause = (e as { cause?: { code?: unknown; errors?: { code?: unknown }[] } }).cause;
  const code = cause?.code ?? cause?.errors?.[0]?.code;
  return typeof code === 'string' && /^[A-Z_]{1,40}$/.test(code) ? code : 'NETWORK_ERROR';
}

// What a run came to, for a caller that is not a person reading the output (./send-hook.ts). `code`
// is the service's error code, or one of the reasons for stopping that such a caller treats apart:
// no_pull_request, other_head, no_session, unreachable, unreadable_answer; or `stopped`.
export type SendOutcome =
  | {
      kind: 'verdict';
      pullRequest: number;
      verdict: Verdict;
      sentence: string;
      record: string | null;
    }
  | { kind: 'skipped'; pullRequest: number; sentence: string }
  | { kind: 'stopped'; code: string; sentence: string };

export async function send(
  args: string[],
  io: CliIo,
  tell: (outcome: SendOutcome) => void = () => {},
  // For a send no person starts, or reads before it goes: the ids of the only sessions it may send.
  only?: ReadonlySet<string>,
): Promise<number> {
  const byItself = only !== undefined;
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      pr: { type: 'string' },
      from: { type: 'string', multiple: true },
      base: { type: 'string' },
      'dry-run': { type: 'boolean' },
      save: { type: 'string' },
    },
  });
  const dryRun = values['dry-run'] === true;
  const out = (lines: string[]) => io.out(`${lines.join('\n')}\n`);
  const stop = (text: string, code = 'stopped') => {
    io.err(`dunstan send: ${text}\n`);
    tell({ kind: 'stopped', code, sentence: text.split('\n')[0] as string });
    return EXIT.error;
  };
  const command = (extra: string[]) => [SEND, ...args, ...extra].join(' ');
  if (values.pr !== undefined && !/^[1-9][0-9]{0,9}$/.test(values.pr)) {
    throw new UsageError('--pr takes the pull request number');
  }
  const from = values.from ?? [];
  if (from.length > SEND_LIMITS.logs) {
    throw new UsageError(
      `--from is given at most ${SEND_LIMITS.logs} times: the service reads at most ${SEND_LIMITS.logs} session logs`,
    );
  }

  const url = endpoint(io.env);
  if (url === null) {
    return stop(
      'DUNSTAN_HOSTED_URL may name only a loopback address (tests): nothing was sent. Unset it to send to the hosted service.',
    );
  }
  const key = io.env.DUNSTAN_KEY;
  if (!dryRun && (key === undefined || key === '')) {
    return stop(
      `DUNSTAN_KEY is not set: nothing was sent. Make a key at ${KEYS} (Keys), then run:\n  DUNSTAN_KEY=<your key> ${command([])}`,
    );
  }

  // The repository, HEAD, and the pull request.
  const cwd = io.cwd ?? process.cwd();
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!top.ok) {
    return stop(`not in a git repository: run ${SEND} in the pull request's repository.`);
  }
  const toplevel = top.stdout.trim();
  const repository = originRepository(toplevel, 'cli');
  const head = headCommit(toplevel);
  if (!isPushed(toplevel, head)) {
    return stop(
      `HEAD ${head} is not on the remote: nothing was sent. Push the branch (git push), then run ${SEND} again.`,
    );
  }
  const gh = io.gh ?? defaultGh(io.env);
  const fields = ['--json', PULL_FIELDS];
  const given = values.pr === undefined ? undefined : Number(values.pr);
  const asked =
    given === undefined
      ? gh(['pr', 'view', ...fields], toplevel)
      : gh(['pr', 'view', String(given), '--repo', repository, ...fields], toplevel);
  const fill = `  ${command(['--pr', '<number>'])}`;
  let view = pullView(asked);
  if (given === undefined) {
    if (asked.status === 'missing') {
      return stop(
        `the GitHub CLI (gh) is not installed, so the pull request is not known: nothing was sent. Name it:\n${fill}`,
      );
    }
    if (signedOut(asked)) {
      return stop(
        `the GitHub CLI (gh) is not signed in, so the pull request is not known: nothing was sent. Sign in (gh auth login), or name it:\n${fill}`,
      );
    }
    if (asked.status === 'failed' && NO_PULL_REQUEST.test(asked.stderr)) {
      return stop(
        `gh finds no pull request for this branch: nothing was sent. Open one (gh pr create), or name it:\n${fill}`,
        'no_pull_request',
      );
    }
    if (view === null) {
      return stop(
        `gh could not name the pull request for this branch: nothing was sent. Name it:\n${fill}`,
      );
    }
    if (view.repository.toLowerCase() !== repository.toLowerCase()) {
      return stop(
        `gh names pull request #${view.number} of ${printable(view.repository)}, but origin is ${repository}: nothing was sent. Name the pull request of ${repository}:\n${fill}`,
      );
    }
  } else if (
    view !== null &&
    (view.number !== given || view.repository.toLowerCase() !== repository.toLowerCase())
  ) {
    view = null;
  }
  const number = given ?? (view as PullView).number;
  if (view !== null && view.head !== head) {
    return stop(
      `HEAD here is ${head}, but pull request #${number}'s head on GitHub is ${view.head}: nothing was sent. Push this branch, or check out ${view.head}, then run ${SEND} again.`,
      'other_head',
    );
  }

  // The commits of the branch, and the sessions.
  let base = values.base ?? defaultBase(toplevel, 'cli');
  let commits = branchCommits(toplevel, base);
  // Merged with a merge commit, the branch's commits are on the base already: count them from the
  // base as it was, the merge commit's first parent. A squash or a rebase leaves them off the base.
  let merged = '';
  if (
    commits.length === 0 &&
    values.base === undefined &&
    view !== null &&
    view.mergedAs !== null
  ) {
    const before = `${view.mergedAs}^1`;
    if (!git(toplevel, ['cat-file', '-e', `${before}^{commit}`]).ok) {
      return stop(
        `pull request #${number} is merged, and its merge commit ${view.mergedAs} is not here: nothing was sent. Run git fetch origin, then run ${SEND} again.`,
      );
    }
    merged = `, before pull request #${number} was merged`;
    base = before;
    commits = branchCommits(toplevel, base);
  }
  if (commits.length === 0 && view === null) {
    return stop(
      `the branch has no commit since ${base}: nothing was sent. If the pull request is merged, name the base as it was before the merge:\n  ${command(['--base', "'<merge commit>^1'"])}\nIf not, commit and push, then run ${SEND} again.`,
    );
  }
  if (commits.length === 0) {
    return stop(
      `the branch has no commit since ${base}: nothing was sent. Commit and push, then run ${SEND} again.`,
    );
  }
  const roots = repositoryRoots(toplevel, byItself);
  const branch = branchOf(toplevel, base, commits, roots, byItself);
  const header = [
    `dunstan send: ${repository} pull request #${number} (${given === undefined ? 'gh names it for this branch' : '--pr names it'})`,
    `  head: ${head}, on the remote`,
    `  base: ${base}${merged}; ${plural(commits.length, 'commit')} on the branch`,
  ];
  let candidates: FoundSession[] = [];
  let notes: string[] = [];
  const viaFrom = from.length > 0;
  if (viaFrom) {
    const seen = new Set<string>();
    for (const file of from) {
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        throw new UsageError(`--from ${file}: cannot be read`);
      }
      let s: FoundSession | null;
      try {
        s = trimmed(text, roots, branch, workingDirectories(text));
        if (s !== null) {
          const agents = subagentsOf(defaultTranscriptFiles, file, s.sessionId, roots, branch);
          s = withSubagents(s, agents.found, branch, agents.leftOut);
        }
      } catch (e) {
        throw new UsageError(`--from ${file}: ${(e as Error).message}`);
      }
      if (s === null) {
        throw new UsageError(`--from ${file}: names no sessionId; is it a Claude Code transcript?`);
      }
      if (seen.has(s.uri)) continue;
      seen.add(s.uri);
      candidates.push({ ...s, reason: s.reason === 'commits' ? 'commits' : 'from' });
    }
  } else {
    const configDir = io.env.CLAUDE_CONFIG_DIR || join(io.env.HOME || homedir(), '.claude');
    const projectsDir = join(configDir, 'projects');
    const found = findSessions({
      projectsDir,
      roots,
      branch,
      ...(only === undefined ? {} : { only }),
    });
    candidates = found.sessions;
    notes = discoveryNotes(found);
    if (found.folders.length > 0) header.push(lookedIn(found.folders));
    if (candidates.length === 0) {
      const folder = join(projectsDir, projectFolderName(toplevel));
      return stop(
        [
          'no Claude Code session of this repository made a commit on the branch, or wrote a file it changes before its last commit: nothing was sent.',
          ...(found.folders.length > 0 ? [lookedIn(found.folders)] : []),
          ...(found.folders.length > 0 && found.missing.length > 1
            ? [`  no folder for ${found.missing.length} of this repository's worktrees`]
            : found.missing.length > 1
              ? [
                  `  looked in: ${folder} (there is no such folder), and found none for its ${found.missing.length - 1} other worktrees`,
                ]
              : found.missing.map((f) => `  looked in: ${f} (there is no such folder)`)),
          ...notes.map((n) => `  ${n}`),
          '  name a transcript:',
          `  ${SEND} --from ${folder}/<session>.jsonl`,
        ].join('\n'),
        'no_session',
      );
    }
  }

  // The report, and the request.
  let report = FIXED_REPORT;
  let reportLine: string;
  if (view !== null && view.body.trim() !== '') {
    report = view.body;
    reportLine = `report: the pull request's description, read with gh (${Buffer.byteLength(report)} bytes)`;
  } else {
    const why =
      view !== null
        ? "gh read the pull request's description, and it is empty"
        : asked.status === 'missing'
          ? 'gh is not installed, so the description was not read'
          : signedOut(asked)
            ? 'gh is not signed in, so the description was not read'
            : 'gh could not read the pull request, so the description was not read';
    reportLine = `report: a fixed sentence that claims nothing (${why})`;
  }
  const requestOf = (chosen: readonly FoundSession[]) =>
    JSON.stringify({
      repository,
      pullRequest: number,
      report,
      reportSource: 'dunstan send',
      sessionLogs: chosen.map((c) => ({
        uri: c.uri,
        sha256: createHash('sha256').update(c.log).digest('hex'),
        bytes: Buffer.from(c.log).toString('base64'),
      })),
    });
  const { chosen, leftOut } = chooseSessions(candidates, (c) => Buffer.byteLength(requestOf(c)));
  if (chosen.length === 0) {
    return stop(
      [
        'no session could be sent: nothing was sent.',
        ...leftOut.map((l) => `  ${leftOutLine(l)}`),
      ].join('\n'),
    );
  }
  const request = requestOf(chosen);
  const requestBytes = Buffer.byteLength(request);
  out([
    ...header,
    ...chosen.flatMap((s) => sessionLines(s, viaFrom)),
    ...notes,
    ...leftOut.map(leftOutLine),
    reportLine,
    WHAT_LEAVES,
  ]);

  const saveDir = values.save;
  const saved: string[] = [];
  const save = (name: string, data: string | Uint8Array) => {
    if (saveDir === undefined) return;
    const path = join(saveDir, name);
    writeFileSync(path, data);
    saved.push(path);
  };
  const saveLogs = (names: readonly string[]) => {
    chosen.forEach((s, i) => {
      save(names[i] ?? s.uri, s.log);
    });
  };
  if (saveDir !== undefined) mkdirSync(saveDir, { recursive: true });

  const logs = plural(chosen.length, 'session log');
  if (dryRun) {
    saveLogs(chosen.map((s) => s.uri));
    out([
      `dry run: ${logs}, ${requestBytes} bytes, would go to ${url}; nothing was sent.`,
      ...saved.map((p) => `saved: ${p}`),
    ]);
    return 0;
  }
  out([`sending ${logs}, ${requestBytes} bytes, to ${url}`]);

  let response: Response;
  try {
    response = await (io.fetch ?? fetch)(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        'user-agent': `dunstan/${CHECKER_VERSION} send`,
      },
      body: request,
      redirect: 'manual',
    });
  } catch (e) {
    return stop(
      `the service at ${new URL(url).origin} could not be reached (${causeCode(e)}): nothing was checked. Check your connection, then run ${SEND} again.`,
      'unreachable',
    );
  }
  if (response.status >= 300 && response.status < 400) {
    return stop(
      `the service answered with a redirect (${response.status}), which dunstan send does not follow: nothing was checked. Run ${SEND} again later; if it repeats, write to team@barglabs.ai.`,
      'unreadable_answer',
    );
  }
  let answer: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await response.text()) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    answer = parsed as Record<string, unknown>;
  } catch {
    return stop(
      `the service answered HTTP ${response.status} with nothing dunstan send can read: nothing was checked. Run ${SEND} again; if it repeats, write to team@barglabs.ai.`,
      'unreadable_answer',
    );
  }

  const error = answer.error as Record<string, unknown> | undefined;
  if (!response.ok || (error !== undefined && error !== null)) {
    const raw = typeof error?.code === 'string' ? error.code : '';
    const code = /^[a-z_]{1,64}$/.test(raw) ? raw : 'unknown';
    let line = HOSTED_ERROR_LINES[code] ?? UNKNOWN_ERROR;
    const counts = ['used', 'held', 'limit'].map((k) => error?.[k]);
    const plan = error?.plan;
    const month = error?.billingMonth;
    if (
      code === 'allowance_exhausted' &&
      counts.every((n) => Number.isInteger(n)) &&
      typeof plan === 'string' &&
      /^[a-z]{1,20}$/.test(plan) &&
      typeof month === 'string' &&
      /^[0-9]{4}-[0-9]{2}$/.test(month)
    ) {
      const [used, held, limit] = counts;
      line += ` ${plan[0]?.toUpperCase()}${plan.slice(1)} plan, ${month}: ${used} merged and ${held} held of ${limit}.`;
    }
    saveLogs(chosen.map((s) => s.uri));
    io.err(`dunstan send: ${line} (HTTP ${response.status}, ${code})\n`);
    tell({ kind: 'stopped', code, sentence: line });
    if (saved.length > 0) out(saved.map((p) => `saved: ${p}`));
    return EXIT.error;
  }

  if (answer.status === 'skipped') {
    const reason = typeof answer.reason === 'string' ? answer.reason : '';
    const words = SKIPPED[reason] ?? `the service gave the reason ${printable(reason)}.`;
    saveLogs(chosen.map((s) => s.uri));
    tell({ kind: 'skipped', pullRequest: number, sentence: words });
    out(['', `skipped: nothing was checked. ${words}`, ...saved.map((p) => `saved: ${p}`)]);
    return EXIT.unverifiable;
  }

  const verdict = answer.verdict;
  if (answer.status !== 'checked' || typeof verdict !== 'string' || !VERDICTS.includes(verdict)) {
    return stop(
      `the service answered HTTP ${response.status} with nothing dunstan send can read: nothing was checked. Run ${SEND} again; if it repeats, write to team@barglabs.ai.`,
      'unreadable_answer',
    );
  }
  let fromLogs = false;
  try {
    const record = JSON.parse(String(answer.record)) as { predicate?: Record<string, unknown> };
    fromLogs = record.predicate?.sessionLogVerdict !== undefined;
  } catch {
    // Not a record dunstan send can read: the block's wording is used.
  }
  const id = typeof answer.id === 'string' && /^[0-9a-f]{64}$/.test(answer.id) ? answer.id : null;
  const expires = typeof answer.expiresAt === 'string' ? printable(answer.expiresAt) : '?';
  const recordLine =
    id === null
      ? `record: none kept by the service (your retention is 0)${saveDir === undefined ? '; run with --save <dir> to keep it' : ''}`
      : `record: ${KEYS}/records/${id} (sign in to open it), kept until ${expires}`;
  const table =
    typeof answer.claimsTable === 'string'
      ? answer.claimsTable.replace(/[^\x20-\x7e\n]/g, '?')
      : '';
  const meaning = verdictSentence(verdict as Verdict, fromLogs, chosen.length);
  tell({
    kind: 'verdict',
    pullRequest: number,
    verdict: verdict as Verdict,
    sentence: meaning,
    record: id === null ? null : `${KEYS}/records/${id}`,
  });
  const lines = ['', `verdict: ${verdict}`, meaning, recordLine];
  if (table.trim() !== '') lines.push('', table.replace(/\n$/, ''));

  const problems: string[] = [];
  if (saveDir !== undefined) {
    const rerun = (answer.rerun ?? {}) as Record<string, unknown>;
    const names = Array.isArray(rerun.sessionLogs) ? rerun.sessionLogs : [];
    const logNames =
      names.length === chosen.length && names.every(plainName)
        ? (names as string[])
        : chosen.map((s) => s.uri);
    saveLogs(logNames);
    if (plainName(rerun.file) && typeof answer.record === 'string') {
      save(rerun.file, answer.record);
      if (typeof answer.signature === 'string') save(`${rerun.file}.sig`, answer.signature);
      if (typeof rerun.offline === 'string') {
        lines.push(
          ...saved.map((p) => `saved: ${p}`),
          `offline: ${printable(rerun.offline)} (in ${saveDir})`,
        );
      } else {
        lines.push(...saved.map((p) => `saved: ${p}`));
      }
    } else {
      lines.push(...saved.map((p) => `saved: ${p}`));
      problems.push(
        `not saved: the answer names the record ${printable(String(rerun.file))}, which is not a plain file name`,
      );
    }
  }
  out(lines);
  for (const p of problems) io.err(`dunstan send: ${p}\n`);
  return EXIT[verdict as Verdict];
}
