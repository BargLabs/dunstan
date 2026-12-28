// dunstan send-hook (issue #256): `dunstan send`, run by the Claude Code plugin's Stop hook when the
// agent finishes a turn, so that nobody types it.
//
// Off until the person fills in both of the plugin's settings: `cejel_key`, and
// `cejel_repositories`, the repositories it may send for. A repository that is not named there is
// never sent, whatever the key is for: the check is made here, before anything is sent. Nor is a
// repository kept inside a named one: `send` leaves out its sessions and its paths.
//
// Whose a session is, is settled once: when it starts, before any of its tools runs, the plugin's
// script asks git which repository its folder belongs to, and keeps the answer
// (plugins/dunstan/hooks/start.mjs). Only a session whose answer is this repository is ever opened to
// be sent. The disk alone cannot tell this later, not even at the end of the first turn: a folder that
// held another repository may be gone, or be an ordinary one by then.
//
// It runs after every turn, so it stops early and says nothing when there is nothing to send: a
// setting is empty, the folder is not a repository on the list, HEAD is not on the remote, the branch
// has no commit of its own, or this commit was dealt with before. Otherwise it runs `dunstan send`
// as it is, once per head commit: a file per commit, in the plugin's data directory, says so. An
// answer that may change by itself (the network, a check in progress) is tried again after a later
// turn, three times at most. A key that was refused is tried again once the settings hold another. A branch with no pull request yet is asked about again after the next
// turn.
//
// It runs detached from Claude Code (plugins/dunstan/hooks/start.mjs), so it prints nothing: each
// result is added to `messages` in the plugin's data directory, which that script shows the person at
// the next turn, and to `send.log` beside it. It never exits other than 0, and never writes the key.
//
// The pull request is the one the GitHub CLI names. Without the CLI, or signed out of it, it is the
// open pull request whose head is this commit, from GitHub's API, with the plugin's GitHub token when
// there is one.

import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { defaultBase, git, headCommit, isPushed, originRepository } from '../template/template.js';
import type { CliIo, GhResult } from './output.js';
import {
  defaultGh,
  NO_PULL_REQUEST,
  PULL_FIELDS,
  type SendOutcome,
  send,
  signedOut,
} from './send.js';
import { branchCommits } from './session-log.js';

export const KEY_OPTION = 'CLAUDE_PLUGIN_OPTION_CEJEL_KEY';
export const REPOSITORIES_OPTION = 'CLAUDE_PLUGIN_OPTION_CEJEL_REPOSITORIES';
export const TOKEN_OPTION = 'CLAUDE_PLUGIN_OPTION_GITHUB_TOKEN';
export const MAX_TRIES = 3;
// A send that was cut short (the machine slept, the session ended) leaves its file at `sending`.
const STALE_MS = 10 * 60 * 1000;
// Claude Code writes the transcript a little after the turn ends: wait for it to stop growing.
const SETTLE_MS = 1000;
const SETTLE_TRIES = 10;
// The send is detached: nobody can stop a request that never ends.
const GITHUB_MS = 30 * 1000;
const SERVICE_MS = 5 * 60 * 1000;

// The outcomes that may be different later with nothing changed here.
const TRANSIENT: ReadonlySet<string> = new Set([
  'unreachable',
  'unreadable_answer',
  'internal',
  'github_error',
  'check_in_progress',
  'pull_request_moved',
  'selection_unavailable',
  'meter_reconciliation_unavailable',
  'check_lease_lost',
]);
// Nothing to say, and nothing dealt with: ask again after the next turn.
const NOT_YET: ReadonlySet<string> = new Set(['no_pull_request', 'other_head']);
// Nothing to say, and nothing to do for this commit until another session is seen: none made it.
const NOT_OURS: ReadonlySet<string> = new Set(['no_session']);

// The outcomes that another key can change.
const REFUSED: ReadonlySet<string> = new Set([
  'unauthorized',
  'key_expired',
  'key_not_for_repository',
  'repository_required_on_free',
]);
// Git's own variables: one that names a repository would make every folder look like it.
const GIT_VARIABLES = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
];

// `owner/name` or `owner/*`, separated by commas or spaces; case does not matter to GitHub.
export function isListed(repository: string, list: string): boolean {
  const name = repository.toLowerCase();
  const owner = name.split('/')[0];
  return list
    .toLowerCase()
    .split(/[\s,]+/)
    .some((entry) => entry === name || entry === `${owner}/*`);
}

interface Mark {
  state: 'sending' | 'retry' | 'done';
  tries: number;
  // The first try made with the settings of now.
  first: number;
  // For a send that was refused, or found no session: a digest of what it was made with. It is made
  // again once that is something else.
  refused?: string;
}

function readMark(file: string): Mark | null {
  try {
    const m = JSON.parse(readFileSync(file, 'utf8')) as Partial<Mark>;
    if (m.state !== 'sending' && m.state !== 'retry' && m.state !== 'done') return null;
    return {
      state: m.state,
      tries: typeof m.tries === 'number' ? m.tries : 0,
      first: typeof m.first === 'number' ? m.first : 1,
      ...(typeof m.refused === 'string' ? { refused: m.refused } : {}),
    };
  } catch {
    return null;
  }
}

const spent = (m: Mark) => m.tries - m.first + 1 >= MAX_TRIES;

// Whole or not at all: a run cut short while it writes leaves the mark that was there.
function writeMark(file: string, mark: Mark): void {
  writeFileSync(`${file}.new`, JSON.stringify(mark), { mode: 0o600 });
  renameSync(`${file}.new`, file);
}

const claimOf = (file: string, tries: number) => `${file}.${tries}`;

// Takes this commit for this run, or says that it is dealt with or another run has it. Each try has a
// file of its own, created exclusively: two runs that read the same mark cannot both win it.
function take(file: string, now: number, current: readonly string[]): Mark | null {
  const mark = readMark(file);
  if (mark !== null) {
    if (mark.state === 'sending' && now - statSync(file).mtimeMs < STALE_MS) return null;
    const changed = mark.refused !== undefined && !current.includes(mark.refused);
    if (!changed && (mark.state === 'done' || spent(mark))) return null;
    if (changed) mark.first = mark.tries + 1;
  }
  const tries = (mark?.tries ?? 0) + 1;
  const claim = claimOf(file, tries);
  try {
    writeFileSync(claim, '', { flag: 'wx', mode: 0o600 });
  } catch {
    // Left by a run that ended before it wrote its mark: free for a later turn.
    if (now - (statSync(claim, { throwIfNoEntry: false })?.mtimeMs ?? now) >= STALE_MS) {
      rmSync(claim, { force: true });
    }
    return null;
  }
  const taken: Mark = { state: 'sending', tries, first: mark?.first ?? 1 };
  writeMark(file, taken);
  return taken;
}

// The mark first: a run that reads none must still find the claims.
function giveBack(file: string, tries: number): void {
  rmSync(file, { force: true });
  for (let n = tries; n > 0; n--) rmSync(claimOf(file, n), { force: true });
}

const sizeOf = (path: string): number => {
  try {
    return statSync(path).size;
  } catch {
    return -1;
  }
};

async function settled(path: unknown, sleep: (ms: number) => Promise<void>): Promise<void> {
  if (typeof path !== 'string') return;
  let last = sizeOf(path);
  for (let i = 0; i < SETTLE_TRIES; i++) {
    await sleep(SETTLE_MS);
    const size = sizeOf(path);
    if (size === last) return;
    last = size;
  }
}

function sentence(where: string, o: SendOutcome): string {
  if (o.kind === 'verdict') {
    const record = o.record === null ? '' : ` Record: ${o.record}`;
    return `Dunstan sent this session's log to Cejel for ${where}: ${o.verdict}. ${o.sentence}${record}`;
  }
  if (o.kind === 'skipped') return `Cejel did not check ${where}: ${o.sentence}`;
  return `Dunstan could not check ${where}: ${o.sentence}`;
}

// What `gh pr view --json` would say, from GitHub's API: the one open pull request whose head is this
// commit. Null with a reason when GitHub did not answer or names more than one.
async function fromApi(
  repository: string,
  head: string,
  token: string | undefined,
  get: typeof fetch,
): Promise<GhResult | { status: 'unknown'; code: string; sentence: string }> {
  const unknown = (code: string, sentence: string) =>
    ({ status: 'unknown', code, sentence }) as const;
  let response: Response;
  let body: unknown;
  try {
    response = await get(`https://api.github.com/repos/${repository}/commits/${head}/pulls`, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'dunstan send-hook',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(GITHUB_MS),
    });
    body = response.ok ? await response.json() : null;
  } catch {
    return unknown('github_error', 'GitHub could not be reached: nothing was sent.');
  }
  if (response.status >= 500) {
    return unknown('github_error', 'GitHub did not answer: nothing was sent.');
  }
  if (!Array.isArray(body)) {
    return unknown(
      'no_access',
      `the pull request is not known, because GitHub answered ${response.status}: nothing was sent. Sign in to the GitHub CLI (gh auth login), or give the plugin a GitHub token that can read this repository's pull requests.`,
    );
  }
  const open = body.filter((p) => p?.state === 'open' && p?.head?.sha === head);
  if (open.length === 0) return unknown('no_pull_request', 'no open pull request has this head.');
  if (open.length > 1) {
    return unknown('several', 'more than one open pull request has this head: nothing was sent.');
  }
  const [p] = open;
  return {
    status: 'ok',
    stdout: JSON.stringify({
      number: p.number,
      url: p.html_url,
      headRefOid: p.head.sha,
      body: p.body ?? '',
      state: 'OPEN',
      mergeCommit: null,
    }),
  };
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

// The sessions noted as this repository's when they started (plugins/dunstan/hooks/start.mjs): one
// file per session, whose name is the session's id and whose text is `owner/name`, or nothing for a
// repository that is not on the list.
function sessionsOf(folder: string, repository: string): Set<string> {
  if (!existsSync(folder)) return new Set();
  const name = repository.toLowerCase();
  const isOf = (id: string) => {
    try {
      return readFileSync(join(folder, id), 'utf8').toLowerCase() === name;
    } catch {
      return false;
    }
  };
  return new Set(readdirSync(folder).filter(isOf).sort());
}

export async function sendHook(
  io: CliIo,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<number> {
  const key = io.env[KEY_OPTION]?.trim();
  const list = io.env[REPOSITORIES_OPTION]?.trim();
  const data = io.env.CLAUDE_PLUGIN_DATA;
  const token = io.env[TOKEN_OPTION]?.trim();
  // This process is the hook's own, and git, which it starts, is given what is here: no variable that
  // names a repository, and none of the plugin's keys.
  for (const name of Object.keys(process.env)) {
    if (GIT_VARIABLES.includes(name) || name.startsWith('CLAUDE_PLUGIN_OPTION_')) {
      delete process.env[name];
    }
  }
  if (!key || !list || !data || !isAbsolute(data)) return 0;
  try {
    const input = JSON.parse(new TextDecoder().decode(io.readStdin())) as Record<string, unknown>;
    if (typeof input.cwd !== 'string' || !isAbsolute(input.cwd)) return 0;
    const top = git(input.cwd, ['rev-parse', '--show-toplevel']);
    if (!top.ok) return 0;
    const cwd = top.stdout.trim();
    const repository = originRepository(cwd, 'cli');
    if (!isListed(repository, list)) return 0;
    const head = headCommit(cwd);
    if (!isPushed(cwd, head)) return 0;

    const dir = join(data, 'sent');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = join(dir, repository.replace('/', '__'));
    const now = (io.now?.() ?? new Date()).getTime();
    const say = (text: string) => {
      const line = [key, token]
        .reduce<string>((t, secret) => (secret ? t.replaceAll(secret, '(hidden)') : t), text)
        .replace(/\s+/g, ' ');
      appendFileSync(join(data, 'send.log'), `${new Date(now).toISOString()} ${line}\n`, {
        mode: 0o600,
      });
      appendFileSync(join(data, 'messages'), `${line}\n`, { mode: 0o600 });
    };
    // Without the remote's default branch nothing can be sent, for any commit: said once.
    const clone = digest(cwd).slice(0, 12);
    const noBase = `${name}-${clone}-no-default-branch`;
    if (!git(cwd, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']).ok) {
      writeFileSync(noBase, '', { flag: 'wx', mode: 0o600 });
      say(
        `Dunstan could not check ${repository}: git does not know the remote's default branch. Run git remote set-head origin --auto in the repository.`,
      );
      return 0;
    }
    rmSync(noBase, { force: true });
    if (branchCommits(cwd, defaultBase(cwd, 'cli')).length === 0) return 0;

    const file = `${name}-${head}.json`;
    const sessions = sessionsOf(join(data, 'sessions'), repository);
    const settings = digest(`${key}\n${token ?? ''}`);
    const known = digest([...sessions].join('\n'));
    const mark = take(file, now, [settings, known]);
    if (mark === null) return 0;
    await settled(input.transcript_path, sleep);

    let outcome: SendOutcome | null = null;
    const env: CliIo['env'] = { ...io.env, DUNSTAN_KEY: key };
    // No setting of the plugin's goes on to the GitHub CLI, the GitLab token included.
    for (const name of Object.keys(env)) {
      if (name.startsWith('CLAUDE_PLUGIN_OPTION_') || GIT_VARIABLES.includes(name))
        delete env[name];
    }
    const get = io.fetch ?? fetch;
    const quiet: CliIo = {
      ...io,
      cwd,
      env,
      out: () => {},
      err: () => {},
      fetch: (url, init) => get(url, { ...init, signal: AbortSignal.timeout(SERVICE_MS) }),
    };
    try {
      const gh = io.gh ?? defaultGh(env);
      // Once, with all `send` reads of it: it is given this answer.
      const asked = gh(['pr', 'view', '--json', PULL_FIELDS], cwd);
      let pull: GhResult = asked;
      if (asked.status === 'missing' || signedOut(asked)) {
        const answer = await fromApi(repository, head, token, get);
        if (answer.status === 'unknown') {
          outcome = { kind: 'stopped', code: answer.code, sentence: answer.sentence };
        } else {
          pull = answer;
        }
      }
      if (pull.status === 'failed' && !NO_PULL_REQUEST.test(pull.stderr)) {
        // No network, GitHub down, or it did not end: it may answer after a later turn.
        const sentence = 'the GitHub CLI could not read the pull request: nothing was sent.';
        outcome ??= { kind: 'stopped', code: 'github_error', sentence };
      }
      if (outcome === null) {
        const given = { ...quiet, gh: () => pull };
        const hear = (o: SendOutcome) => {
          outcome = o;
        };
        await send([], given, hear, sessions);
      }
    } catch (e) {
      outcome = { kind: 'stopped', code: 'stopped', sentence: (e as Error).message };
    }
    const o = outcome as SendOutcome | null;
    const code = o === null || o.kind === 'verdict' || o.kind === 'skipped' ? '' : o.code;
    // Signing in to the GitHub CLI, or a token, settles this one: asked again after every turn, said once.
    if (code === 'no_access' && o !== null) {
      giveBack(file, mark.tries);
      writeFileSync(`${file}.no-access`, '', { flag: 'wx', mode: 0o600 });
      say(sentence(`${repository} at ${head.slice(0, 7)}`, o));
      return 0;
    }
    if (NOT_YET.has(code)) {
      giveBack(file, mark.tries);
      return 0;
    }
    const again = TRANSIENT.has(code) && !spent(mark);
    writeMark(file, {
      ...mark,
      state: again ? 'retry' : 'done',
      ...(REFUSED.has(code) ? { refused: settings } : {}),
      ...(NOT_OURS.has(code) ? { refused: known } : {}),
    });
    if (o === null || NOT_OURS.has(code)) return 0;

    const where = `${repository}${o.kind === 'verdict' || o.kind === 'skipped' ? ` pull request #${o.pullRequest}` : ''} at ${head.slice(0, 7)}`;
    say(`${sentence(where, o)}${again ? ' It will be tried again after a later turn.' : ''}`);
  } catch {
    // Not a repository `dunstan send` can send for, or not the hook's input: nothing to say here, and
    // the agent's turn is not the place to say it. `dunstan send`, typed, gives the reason.
  }
  return 0;
}
