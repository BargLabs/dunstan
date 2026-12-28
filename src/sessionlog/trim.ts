// What `dunstan session-log` writes (DRAFT 0.2.0, spec D.17.10): a Claude Code transcript (JSONL),
// trimmed to the session-log shape `dunstan check --session-log` reads, with the commits git
// confirms the session made.
//
// It starts from the converter's events (./claude-code.ts), which already drop every prompt,
// answer, thinking block, file content and tool output, and keeps less:
//
// - a shell command is replaced by the class and pattern the rules give it (`commandClass`,
//   `commandPattern`), which the extractor reads back to the same class; its text is not written;
// - a written path inside the repository becomes relative to its root; a path outside it is dropped
//   and counted;
// - every other tool keeps its name and no input at all.
//
// Commits come from git, never from the transcript's text (a tool's output is not read, D.17.2):
// of the commits the caller lists (`merge-base(base, HEAD)..HEAD`, each with its committer time in
// whole seconds), each one whose committer time falls inside one of this session's completed shell
// calls is named in `affectedEntities`. A call runs from its `preToolUse` timestamp to its
// `postToolUse` timestamp; git keeps whole seconds, truncated, so the window is
// [floor(start), floor(end)] in seconds, both ends included. A commit amended or rebased away is
// not on the branch, so the caller never lists it. A commit made outside every shell call of this
// session is not named. What this does not show: a person who commits while one of the agent's
// shell calls is running, a long test run included, is counted as the session's.
//
// A pure function of the transcript's text, the roots and the commits: no git, no network and no
// clock here. src/cli/session-log.ts reads git.

import { convert } from './claude-code.js';
import { classify, mapPath, RULES, TRIMMED_FORM } from './extract.js';

const ADAPTER = RULES.adapters['claude-code'] as {
  writeTools: string[];
  shellTools: string[];
  pathFields: string[];
};

export interface BranchCommit {
  sha: string;
  // The committer time, in whole seconds since the epoch, as git's %ct prints it.
  committerTime: number;
}

export interface TrimmedEvent {
  eventId: string;
  event: 'preToolUse' | 'postToolUse';
  ts: string | null;
  tool_name: string | null;
  tool_use_id: string;
  tool_input: Record<string, string>;
  is_error?: boolean;
}

export interface TrimmedLog {
  dunstanSessionLog: typeof TRIMMED_FORM;
  sessionId: string | null;
  parentSessionId: null;
  provider: { harness: { name: string }; models: { name: string }[] };
  affectedEntities: { gitCommit: string }[];
  timeline: TrimmedEvent[];
}

export interface TrimResult {
  log: TrimmedLog;
  writes: number;
  commands: number;
  commits: string[];
  // Written paths outside the repository, dropped: one per write event and path.
  droppedPaths: number;
}

export interface ShellWindow {
  start: number;
  end: number;
}

// Whole seconds since the epoch, truncated, or null for a timestamp that does not parse.
function seconds(ts: string | null): number | null {
  if (ts === null) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

// The session's completed shell calls, each from its preToolUse to its postToolUse, in seconds.
// A call with no result, or a timestamp that does not parse, has no window.
export function shellWindows(timeline: readonly TrimmedEvent[]): ShellWindow[] {
  const starts = new Map<string, number | null>();
  const windows: ShellWindow[] = [];
  for (const e of timeline) {
    if (e.tool_name === null || !ADAPTER.shellTools.includes(e.tool_name)) continue;
    if (e.event === 'preToolUse') {
      starts.set(e.tool_use_id, seconds(e.ts));
    } else {
      const start = starts.get(e.tool_use_id);
      const end = seconds(e.ts);
      if (start === undefined || start === null || end === null || end < start) continue;
      windows.push({ start, end });
    }
  }
  return windows;
}

// The commits, in the order given, whose committer time is inside a window.
export function commitsInWindows(
  commits: readonly BranchCommit[],
  windows: readonly ShellWindow[],
): string[] {
  return commits
    .filter((c) => windows.some((w) => c.committerTime >= w.start && c.committerTime <= w.end))
    .map((c) => c.sha);
}

// The first root that maps the path, or null: the repository's root can be spelled more than one
// way (macOS's /tmp is /private/tmp), and the transcript holds whichever the agent's shell used.
function relativePath(path: string, roots: readonly string[]): string | null {
  for (const root of roots) {
    const mapped = mapPath(path, root);
    if (mapped !== null) return mapped;
  }
  return null;
}

// A shell command that could make a commit on the branch: git, then one of the subcommands that write
// commits. Read from the command's text here, on the agent's machine; the text is never written.
export const COMMITTING = /\bgit\b[\s\S]*\b(?:commit|merge|rebase|cherry-pick|revert|am|pull)\b/;

// `committingOnly`: a commit is named only when it falls inside a call whose command could have made
// it (`COMMITTING`). `dunstan send` sets it for a sub-agent's transcript: several run at once, so a
// commit one of them makes often falls inside another's long test run.
// `owns`: a written path under a root for which it says false is dropped, as one outside is: it is in
// another repository kept inside this one.
export function trimTranscript(
  jsonl: string,
  options: {
    roots: readonly string[];
    commits: readonly BranchCommit[];
    committingOnly?: boolean;
    owns?: (path: string) => boolean;
  },
): TrimResult {
  const converted = convert(jsonl);
  let droppedPaths = 0;
  let writes = 0;
  let commands = 0;
  const timeline: TrimmedEvent[] = converted.timeline.map((e) => {
    const tool = e.tool_name;
    const input: Record<string, string> = {};
    if (tool !== null && ADAPTER.writeTools.includes(tool)) {
      for (const field of ADAPTER.pathFields) {
        const value = e.tool_input[field];
        if (value === undefined) continue;
        const mapped = relativePath(value, options.roots);
        const repoPath = mapped === null || options.owns?.(value) !== false ? mapped : null;
        if (repoPath === null) {
          if (e.event === 'preToolUse') droppedPaths++;
        } else {
          input[field] = repoPath;
        }
        break;
      }
      if (e.event === 'preToolUse') writes++;
    } else if (tool !== null && ADAPTER.shellTools.includes(tool)) {
      const command = e.tool_input.command;
      if (command !== undefined) {
        const classified = classify(command);
        input.commandClass = classified.class;
        if (classified.pattern !== undefined) input.commandPattern = classified.pattern;
      }
      if (e.event === 'preToolUse') commands++;
    }
    const out: TrimmedEvent = {
      eventId: e.eventId,
      event: e.event,
      ts: e.ts,
      tool_name: tool,
      tool_use_id: e.tool_use_id,
      tool_input: input,
    };
    if (e.is_error !== undefined) out.is_error = e.is_error;
    return out;
  });
  const committing = new Set(
    converted.timeline
      .filter((e) => COMMITTING.test(e.tool_input.command ?? ''))
      .map((e) => e.tool_use_id),
  );
  const calls =
    options.committingOnly === true
      ? timeline.filter((e) => committing.has(e.tool_use_id))
      : timeline;
  const commits = commitsInWindows(options.commits, shellWindows(calls));
  return {
    log: {
      dunstanSessionLog: TRIMMED_FORM,
      sessionId: converted.sessionId,
      parentSessionId: null,
      provider: converted.provider,
      affectedEntities: commits.map((gitCommit) => ({ gitCommit })),
      timeline,
    },
    writes,
    commands,
    commits,
    droppedPaths,
  };
}
