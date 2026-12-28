// The plugin's hook (hooks.json). It shows the result of the last send, if one is waiting; when a
// session starts it notes which repository the session is of; and when a turn ends it starts
// `dunstan send-hook` and returns at once.
//
// Whose a session is has to be asked before any of its tools runs. Later the folder it started in may
// be gone, or have lost the `.git` that made it another repository, and git would name the one around
// it. Claude Code waits for this script when a session starts, so nothing has changed yet.
//
// The send runs in a process of its own, detached: Claude Code stops a background hook when
// `claude -p` exits, and shows a person only what a hook that is not in the background prints. It
// runs in the plugin's data folder, not the repository, so npx reads no .npmrc or package.json there.
//
// Nothing happens until both settings are filled in. The hook's input can hold the agent's last
// message: only the two fields send-hook needs are passed on.

import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

const {
  CLAUDE_PLUGIN_OPTION_CEJEL_KEY: key,
  CLAUDE_PLUGIN_OPTION_CEJEL_REPOSITORIES: repositories,
  CLAUDE_PLUGIN_DATA: data,
} = process.env;

if (key?.trim() && repositories?.trim() && data) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    const { hook_event_name: event, cwd, transcript_path } = input;
    if (event === 'SessionStart') note(input);
    if (event === 'Stop') start({ cwd, transcript_path });
    show();
  } catch {
    // Never in the way of the agent's turn.
  }
}

// Renamed before it is read, so that two sessions do not both show it.
function show() {
  const taken = join(data, `messages.${process.pid}`);
  try {
    renameSync(join(data, 'messages'), taken);
  } catch {
    return;
  }
  const systemMessage = readFileSync(taken, 'utf8').trim();
  rmSync(taken, { force: true });
  if (systemMessage !== '') process.stdout.write(`${JSON.stringify({ systemMessage })}\n`);
}

// Keeps which repository a new session is of, for send-hook: a file named by the session's id, which
// holds `owner/name`, or nothing for a repository that is not on the list. The answer is not given
// twice: an id used again for another repository is neither one's. A
// session resumed, compacted or forked is not new: its folder may have changed since it started.
function note({ session_id: id, source, cwd, transcript_path: transcript }) {
  if (source !== 'startup' && source !== 'clear') return;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(id) || existsSync(transcript))
    return;
  let repository = '';
  try {
    repository = repositoryOf(cwd);
  } catch {
    // In no repository, or git does not say: not the listed one.
  }
  const folder = join(data, 'sessions');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, id);
  const text = isListed(repository) ? repository : '';
  try {
    writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
  } catch {
    if (readFileSync(file, 'utf8') !== text) writeFileSync(file, '');
  }
}

// The GitHub repository a folder belongs to, read from `origin` as src/template/template.ts
// (`originRepository`) reads it; send-hook.test.ts holds the two together.
function repositoryOf(cwd) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    // A variable that names a repository would answer for every folder; and git, and what it starts,
    // has no use for the plugin's keys.
    if (
      name.startsWith('CLAUDE_PLUGIN_OPTION_') ||
      /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|NAMESPACE|PREFIX)$/.test(name)
    ) {
      delete env[name];
    }
  }
  const git = (...args) =>
    execFileSync('git', args, {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
  const top = realpathSync(git('rev-parse', '--show-toplevel'));
  // A repository kept inside this one that git does not see: another tool's, or one whose `.git` is
  // empty or broken.
  for (let at = realpathSync(cwd); at !== top && at !== dirname(at); at = dirname(at)) {
    if (['.git', '.jj', '.hg', '.svn'].some((mark) => isThere(join(at, mark)))) return '';
  }
  const origin =
    /^(?:https:\/\/(?:[^@/]+@)?|ssh:\/\/git@|git@)github\.com[:/]([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(
      git('remote', 'get-url', 'origin'),
    );
  return origin === null ? '' : `${origin[1]}/${origin[2]}`;
}

// Whether anything is there, a link that leads nowhere included. What cannot be looked at counts.
function isThere(path) {
  try {
    lstatSync(path);
    return true;
  } catch (e) {
    return e.code !== 'ENOENT';
  }
}

function isListed(repository) {
  const name = repository.toLowerCase();
  const owner = `${name.split('/')[0]}/*`;
  const entries = repositories.toLowerCase().split(/[\s,]+/);
  return name !== '' && entries.some((entry) => entry === name || entry === owner);
}

function start(input) {
  mkdirSync(data, { recursive: true });
  const child = spawn('npx', ['-y', process.argv[2], 'send-hook'], {
    cwd: data,
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify(input), () => child.unref());
}
