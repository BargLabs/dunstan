// Which Claude Code sessions `dunstan send` sends (issue #232), and the limits it holds them to.
//
// Claude Code keeps one JSONL transcript per session in a folder per working directory under
// `~/.claude/projects`, or `$CLAUDE_CONFIG_DIR/projects` when that is set. The folder's name is the
// directory's absolute path with every character that is not an ASCII letter or digit replaced by
// `-` (`projectFolderName`). That is many-to-one: `/a/b-c` and `/a/b.c` give the same folder, and a
// subdirectory's folder starts with its parent's. So:
//
// - only folders whose name is a root's, or a root's followed by `-` (a subdirectory, or a sibling
//   that collides), are listed; no other folder's transcript is ever opened;
// - each transcript in them is read line by line, and the first line that names a working directory
//   (`cwd`) decides whose it is: outside this repository's roots, it is read no further and left
//   out; one that names no working directory at all is left out too. A session that started here and
//   later moved elsewhere for a command stays this repository's: its paths outside are dropped;
// - the roots are the repository's top level and each of its worktrees, as given and as the file
//   system resolves them (macOS's /var is /private/var);
// - a repository kept inside this one (a submodule, a clone) is another repository: a session or a
//   sub-agent that started in it is left out, and a path in it is dropped (`Branch.owns`).
//
// A transcript of this repository is trimmed in memory by `trimTranscript` (src/sessionlog/trim.ts),
// the converter `dunstan session-log` uses: no second converter. It is sent only when git confirms it
// made at least one commit on the branch, or when it wrote a file the branch changes after the commit
// the branch starts from and no later than the branch's last commit (by committer time, whole
// seconds, both ends included): so the session is sent when a person made the commit by hand.
//
// Claude Code keeps a sub-agent's work in files of its own, `<session>/subagents/agent-*.jsonl`,
// whose lines carry the session's id. They are read for a session of this repository, under the same
// rules (`subagentsOf`), and one that made a commit on the branch, or wrote a file it changes, is
// added to that session's log (`withSubagents`, issue #236): one log per session. No other subfolder
// is read, nor an `agent-*.jsonl` file beside the transcripts, which names no session's folder.
//
// An agent's worktree kept inside the repository may be gone by the time of the send. Git then no
// longer lists it, but the transcript still names it, so a working directory inside the repository
// that is on neither the disk nor the branch is tried as a root of its own, and used only when that
// makes more of the session's writes files the branch changes (`FoundSession.goneFolder`).
//
// Nothing here writes to disk or reads the network.

import { closeSync, openSync, readdirSync, readSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { RULES } from '../sessionlog/extract.js';
import { type BranchCommit, type TrimResult, trimTranscript } from '../sessionlog/trim.js';

// The hosted service's limits (docs/hosted.md, "Session logs"; hosted/test/send.test.ts pins them
// to the Worker's own constants).
export const SEND_LIMITS = {
  logs: 8,
  logBytes: 4 * 1024 * 1024,
  requestBytes: 16 * 1024 * 1024,
} as const;

const ADAPTER = RULES.adapters['claude-code'] as { writeTools: string[]; pathFields: string[] };
const CHUNK = 64 * 1024;

export function projectFolderName(path: string): string {
  return path.replace(/[^A-Za-z0-9]/g, '-');
}

export interface TranscriptFiles {
  // The entries of a directory, or null when it cannot be listed.
  list: (dir: string) => { name: string; file: boolean; directory: boolean }[] | null;
  // Reads the file in chunks of text until onChunk returns false or the file ends.
  readChunks: (path: string, onChunk: (chunk: string) => boolean) => void;
}

export const defaultTranscriptFiles: TranscriptFiles = {
  list: (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true }).map((e) => ({
        name: e.name,
        file: e.isFile(),
        directory: e.isDirectory(),
      }));
    } catch {
      return null;
    }
  },
  readChunks: (path, onChunk) => {
    const fd = openSync(path, 'r');
    try {
      const buffer = Buffer.alloc(CHUNK);
      const decoder = new TextDecoder('utf-8');
      for (;;) {
        const n = readSync(fd, buffer, 0, CHUNK, null);
        if (n === 0) {
          onChunk(decoder.decode());
          return;
        }
        if (!onChunk(decoder.decode(buffer.subarray(0, n), { stream: true }))) return;
      }
    } finally {
      closeSync(fd);
    }
  },
};

export interface SendCandidate {
  sessionId: string;
  // The log's name in the request: made from the session id only, never a path of this machine.
  uri: string;
  // The trimmed log's exact bytes, as they are sent.
  log: Uint8Array;
  reason: 'commits' | 'writes' | 'from';
  // The time of the session's last tool event, in milliseconds; newer is sent first.
  newest: number;
}

export interface FoundSession extends SendCandidate {
  result: TrimResult;
  // Write events whose path is inside the repository.
  repoWrites: number;
  // The files the branch changes that it wrote between the branch's start and its last commit.
  branchWrites: number;
  branchPaths: ReadonlySet<string>;
  // A folder of the agent's that is gone, which the session's paths were read relative to.
  goneFolder: string | null;
  commandsByClass: [string, number][];
  // The session's sub-agent files: in the log, left out, and left out because the log would be over
  // the limit. Absent when the session has none.
  subagents?: { sent: number; leftOut: number; tooLarge: number };
}

export interface Discovery {
  // The folders that exist and were looked in, and those a root names that do not exist.
  folders: string[];
  missing: string[];
  sessions: FoundSession[];
  otherProject: number;
  noWorkingDirectory: number;
  neither: number;
  unreadable: number;
  notRead: number;
}

const inside = (path: string, roots: readonly string[]) =>
  roots.some((root) => {
    const rel = relative(root, path);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  });

type Read =
  | { status: 'ok'; text: string; cwds: string[] }
  | { status: 'other' }
  | { status: 'no-cwd' }
  | { status: 'unreadable' };

// The transcript's text, read only when the first working directory it names is inside the roots.
export function readOwnTranscript(
  files: TranscriptFiles,
  path: string,
  roots: readonly string[],
  owns: Branch['owns'],
): Read {
  const kept: string[] = [];
  let pending = '';
  let sawCwd = false;
  const cwds = new Set<string>();
  const state: { stop: Read | null } = { stop: null };
  const line = (text: string): boolean => {
    if (text.trim() === '') return true;
    let entry: unknown;
    try {
      entry = JSON.parse(text);
    } catch {
      state.stop = { status: 'unreadable' };
      return false;
    }
    const cwd = (entry as { cwd?: unknown } | null)?.cwd;
    if (!sawCwd && typeof cwd === 'string') {
      if (!isAbsolute(cwd) || !inside(cwd, roots) || !owns(cwd, 'folder')) {
        state.stop = { status: 'other' };
        return false;
      }
      sawCwd = true;
    }
    if (typeof cwd === 'string') cwds.add(cwd);
    kept.push(text);
    return true;
  };
  try {
    files.readChunks(path, (chunk) => {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop() ?? '';
      for (const l of lines) if (!line(l)) return false;
      return true;
    });
  } catch {
    return { status: 'unreadable' };
  }
  if (state.stop !== null) return state.stop;
  if (pending !== '' && !line(pending)) return state.stop ?? { status: 'unreadable' };
  if (!sawCwd) return { status: 'no-cwd' };
  return { status: 'ok', text: `${kept.join('\n')}\n`, cwds: [...cwds] };
}

const seconds = (ts: string | null) => {
  const ms = ts === null ? Number.NaN : Date.parse(ts);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
};

export function safeId(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 80);
}

// The branch: its commits, oldest first; the committer time of the commit it starts from, in whole
// seconds; and the files it changes, relative to the repository's root.
export interface Branch {
  commits: readonly BranchCommit[];
  startTime: number;
  files: ReadonlySet<string>;
  // Whether a directory inside the repository is on neither the disk nor the branch.
  isGone: (dir: string) => boolean;
  // Whether an absolute path is this repository's, not one of a repository kept inside it.
  owns: (path: string, kind: 'folder' | 'file') => boolean;
}

// The outermost of the working directories inside the roots that are gone.
function goneFolders(cwds: readonly string[], roots: readonly string[], branch: Branch): string[] {
  const gone = cwds.filter(
    (c) => isAbsolute(c) && !roots.includes(c) && inside(c, roots) && branch.isGone(c),
  );
  return gone.filter((c) => !gone.some((o) => o !== c && c.startsWith(`${o}${sep}`)));
}

const encodeLog = (log: TrimResult['log']) =>
  new TextEncoder().encode(`${JSON.stringify(log, null, 2)}\n`);

const writtenPath = (e: TrimResult['log']['timeline'][number]): string | undefined =>
  e.event === 'preToolUse' && e.tool_name !== null && ADAPTER.writeTools.includes(e.tool_name)
    ? ADAPTER.pathFields.map((f) => e.tool_input[f]).find((p) => p !== undefined)
    : undefined;

// Trims one transcript and says why it would be sent, if it would.
export function trimmed(
  text: string,
  roots: readonly string[],
  branch: Branch,
  cwds: readonly string[] = [],
  committingOnly = false,
): FoundSession | null {
  const { commits } = branch;
  const owns = (path: string) => branch.owns(path, 'file');
  const onBranch = (r: TrimResult) =>
    r.log.timeline.filter((e) => branch.files.has(writtenPath(e) ?? '')).length;
  let result = trimTranscript(text, { roots, commits, committingOnly, owns });
  let goneFolder: string | null = null;
  for (const folder of goneFolders(cwds, roots, branch)) {
    const again = trimTranscript(text, {
      roots: [folder, ...roots],
      commits,
      committingOnly,
      owns,
    });
    if (onBranch(again) > onBranch(result)) {
      result = again;
      goneFolder = folder;
    }
  }
  const id = result.log.sessionId;
  if (id === null || id === '') return null;
  const last = Math.max(...commits.map((c) => c.committerTime));
  const branchPaths = new Set<string>();
  let repoWrites = 0;
  let newest = 0;
  const classes = new Map<string, number>();
  for (const e of result.log.timeline) {
    const ms = e.ts === null ? Number.NaN : Date.parse(e.ts);
    if (Number.isFinite(ms) && ms > newest) newest = ms;
    if (e.event !== 'preToolUse' || e.tool_name === null) continue;
    const cls = e.tool_input.commandClass;
    if (cls !== undefined) classes.set(cls, (classes.get(cls) ?? 0) + 1);
    const path = writtenPath(e);
    if (path === undefined) continue;
    repoWrites++;
    const s = seconds(e.ts);
    if (s !== null && s >= branch.startTime && s <= last && branch.files.has(path)) {
      branchPaths.add(path);
    }
  }
  return {
    sessionId: id,
    uri: `session-${safeId(id)}.json`,
    log: encodeLog(result.log),
    reason: result.commits.length > 0 ? 'commits' : 'writes',
    newest,
    result,
    repoWrites,
    branchWrites: branchPaths.size,
    branchPaths,
    goneFolder,
    commandsByClass: [...classes.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  };
}

const matters = (s: FoundSession) => s.reason === 'commits' || s.branchWrites > 0;

// The sub-agent files of the session whose transcript is at `path`, each trimmed on its own, so a
// sub-agent that worked in a worktree of its own keeps its paths. Left out, and counted: one whose
// first working directory is outside the roots, one that names no working directory or another
// session, one that is not a transcript, and one that made no commit on the branch and wrote no file
// it changes. A commit counts as a sub-agent's only inside a call whose command could have made it
// (`COMMITTING`), which is stricter than for the session itself: sub-agents run side by side.
export function subagentsOf(
  files: TranscriptFiles,
  path: string,
  sessionId: string,
  roots: readonly string[],
  branch: Branch,
): { found: FoundSession[]; leftOut: number } {
  const dir = join(dirname(path), basename(path, '.jsonl'), 'subagents');
  const names = (files.list(dir) ?? [])
    .filter((e) => e.file && e.name.startsWith('agent-') && e.name.endsWith('.jsonl'))
    .map((e) => e.name)
    .sort();
  const found: FoundSession[] = [];
  let leftOut = 0;
  for (const name of names) {
    let agent: FoundSession | null = null;
    const read = readOwnTranscript(files, join(dir, name), roots, branch.owns);
    if (read.status === 'ok') {
      try {
        agent = trimmed(read.text, roots, branch, read.cwds, true);
      } catch {
        // Not a transcript the converter reads: left out below.
      }
    }
    if (agent !== null && agent.sessionId === sessionId && matters(agent)) found.push(agent);
    else leftOut++;
  }
  return { found, leftOut };
}

// The session with its sub-agents' work in its log: their events after its own, and the commits of
// all of them in the branch's order. Those that named commits are added first, then the newest; one
// that would take the log over SEND_LIMITS.logBytes is left out, so a session that could be sent
// alone is still sent.
export function withSubagents(
  session: FoundSession,
  agents: readonly FoundSession[],
  branch: Branch,
  leftOut = 0,
): FoundSession {
  if (agents.length === 0 && leftOut === 0) return session;
  const rank = (s: FoundSession) => (s.reason === 'commits' ? 0 : 1);
  const ordered = [...agents].sort((a, b) => rank(a) - rank(b) || b.newest - a.newest);
  let merged = session;
  let sent = 0;
  let tooLarge = 0;
  for (const agent of ordered) {
    const next = joined(merged, agent, branch);
    if (next.log.length > SEND_LIMITS.logBytes) {
      tooLarge++;
      continue;
    }
    merged = next;
    sent++;
  }
  return { ...merged, subagents: { sent, leftOut, tooLarge } };
}

function joined(a: FoundSession, b: FoundSession, branch: Branch): FoundSession {
  const named = new Set([...a.result.commits, ...b.result.commits]);
  const commits = branch.commits.map((c) => c.sha).filter((sha) => named.has(sha));
  const models = [...a.result.log.provider.models];
  for (const m of b.result.log.provider.models) {
    if (!models.some((have) => have.name === m.name)) models.push(m);
  }
  const log: TrimResult['log'] = {
    ...a.result.log,
    provider: { ...a.result.log.provider, models },
    affectedEntities: commits.map((gitCommit) => ({ gitCommit })),
    timeline: [...a.result.log.timeline, ...b.result.log.timeline],
  };
  const classes = new Map(a.commandsByClass);
  for (const [cls, n] of b.commandsByClass) classes.set(cls, (classes.get(cls) ?? 0) + n);
  const paths = new Set([...a.branchPaths, ...b.branchPaths]);
  return {
    ...a,
    log: encodeLog(log),
    reason: commits.length > 0 ? 'commits' : 'writes',
    newest: Math.max(a.newest, b.newest),
    result: {
      log,
      writes: a.result.writes + b.result.writes,
      commands: a.result.commands + b.result.commands,
      commits,
      droppedPaths: a.result.droppedPaths + b.result.droppedPaths,
    },
    repoWrites: a.repoWrites + b.repoWrites,
    branchWrites: paths.size,
    branchPaths: paths,
    goneFolder: a.goneFolder ?? b.goneFolder,
    commandsByClass: [...classes.entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)),
  };
}

export function findSessions(options: {
  projectsDir: string;
  roots: readonly string[];
  branch: Branch;
  files?: TranscriptFiles;
  // The ids of the only sessions to look at: no other transcript is opened.
  only?: ReadonlySet<string>;
}): Discovery {
  const files = options.files ?? defaultTranscriptFiles;
  const names = [...new Set(options.roots.map(projectFolderName))];
  const found: Discovery = {
    folders: [],
    missing: [],
    sessions: [],
    otherProject: 0,
    noWorkingDirectory: 0,
    neither: 0,
    unreadable: 0,
    notRead: 0,
  };
  const entries = files.list(options.projectsDir) ?? [];
  const folders = entries
    .filter((e) => e.directory && names.some((n) => e.name === n || e.name.startsWith(`${n}-`)))
    .map((e) => e.name)
    .sort();
  for (const n of names) {
    if (!folders.includes(n)) found.missing.push(join(options.projectsDir, n));
  }
  const seen = new Set<string>();
  for (const folder of folders) {
    const dir = join(options.projectsDir, folder);
    found.folders.push(dir);
    for (const e of (files.list(dir) ?? []).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!e.file || !e.name.endsWith('.jsonl')) continue;
      if (e.name.startsWith('agent-')) {
        found.notRead++;
        continue;
      }
      if (options.only?.has(basename(e.name, '.jsonl')) === false) continue;
      const read = readOwnTranscript(files, join(dir, e.name), options.roots, options.branch.owns);
      if (read.status === 'other') found.otherProject++;
      else if (read.status === 'no-cwd') found.noWorkingDirectory++;
      else if (read.status === 'unreadable') found.unreadable++;
      if (read.status !== 'ok') continue;
      let session: FoundSession | null;
      try {
        session = trimmed(read.text, options.roots, options.branch, read.cwds);
        if (session !== null) {
          const path = join(dir, e.name);
          const agents = subagentsOf(files, path, session.sessionId, options.roots, options.branch);
          session = withSubagents(session, agents.found, options.branch, agents.leftOut);
        }
      } catch {
        found.unreadable++;
        continue;
      }
      if (session === null) {
        found.unreadable++;
      } else if (seen.has(session.uri)) {
        // The same session in two folders (a resumed session): sent once.
      } else if (matters(session)) {
        seen.add(session.uri);
        found.sessions.push(session);
      } else {
        found.neither++;
      }
    }
  }
  return found;
}

export interface LeftOut {
  sessionId: string;
  why: string;
}

// The sessions sent, in order: those that named commits first, then the rest, each newest first; at
// most SEND_LIMITS.logs, none over SEND_LIMITS.logBytes, and the request no larger than
// SEND_LIMITS.requestBytes (`requestBytes` measures the request with the logs given).
export function chooseSessions<T extends SendCandidate>(
  candidates: readonly T[],
  requestBytes: (chosen: readonly T[]) => number,
): { chosen: T[]; leftOut: LeftOut[] } {
  const leftOut: LeftOut[] = [];
  const fitting = candidates.filter((c) => {
    if (c.log.length <= SEND_LIMITS.logBytes) return true;
    leftOut.push({
      sessionId: c.sessionId,
      why: `its log is over ${SEND_LIMITS.logBytes} bytes, the most the service reads`,
    });
    return false;
  });
  const rank = (c: T) => (c.reason === 'commits' ? 0 : 1);
  const ordered = [...fitting].sort((a, b) => rank(a) - rank(b) || b.newest - a.newest);
  const chosen = ordered.slice(0, SEND_LIMITS.logs);
  for (const c of ordered.slice(SEND_LIMITS.logs)) {
    leftOut.push({
      sessionId: c.sessionId,
      why: `more than ${SEND_LIMITS.logs} sessions; the newest that named commits are sent`,
    });
  }
  const over: LeftOut[] = [];
  while (chosen.length > 1 && requestBytes(chosen) > SEND_LIMITS.requestBytes) {
    const dropped = chosen.pop() as T;
    over.unshift({
      sessionId: dropped.sessionId,
      why: `the request would be over ${SEND_LIMITS.requestBytes} bytes`,
    });
  }
  return { chosen, leftOut: [...leftOut, ...over] };
}
