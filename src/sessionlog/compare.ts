// Comparing a block with session logs (DRAFT 0.2.0, spec D.17.8): where the block and what the logs
// show differ. Context only (section 8.3): no entry carries a verdict, and none enters
// `predicate.verdict`, `predicate.claims` or `observedClaims`. A missing event is not proof that
// something did not happen: a file can change through a shell command, and a log can be partial.
//
// A pure function of the recorded block, `evidence.files` and `evidence.sessionLogs`, so offline
// verify recomputes it from the record alone. It never reads a file's content, a prompt or a command
// string: only the recorded paths, command classes and commits.

import type {
  Block,
  Evidence,
  FileEntry,
  SessionLogEntry,
  SourceComparison,
} from '../check/types.js';
import { sha256Canonical } from '../spec/jcs.js';
import type { JsonValue } from '../spec/json.js';

const SHA1 = /^[0-9a-f]{40}$/;

const codeUnitOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function byKindThenValue(a: SourceComparison, b: SourceComparison): number {
  if (a.kind !== b.kind) return codeUnitOrder(a.kind, b.kind);
  if (a.value === b.value) return 0;
  if (a.value === null) return -1;
  if (b.value === null) return 1;
  return codeUnitOrder(a.value, b.value);
}

// Each session id once, in the order given.
const distinct = (ids: readonly string[]) => [...new Set(ids)];

// The mapped repository paths each log's completed writes name.
function writtenBy(log: SessionLogEntry): Set<string> {
  const out = new Set<string>();
  for (const event of log.events) {
    if (event.paths === undefined || !event.completed) continue;
    for (const p of event.paths) if (p.repoPath !== null) out.add(p.repoPath);
  }
  return out;
}

// The pull request's file list as far as it was read, and why it was not read in full: the reasons
// D.17.4 gives an observed write for the same evidence. Null when it was read in full.
function fileList(evidence: Evidence): { entries: FileEntry[]; notRead: string | null } {
  const files = evidence.files;
  if (files === undefined) return { entries: [], notRead: 'evidence_field_unpopulated:files' };
  if (files.status === 'unreadable') {
    return { entries: [], notRead: `source_unreadable:${files.source}` };
  }
  if (files.status === 'unpopulated') {
    return { entries: [], notRead: `evidence_field_unpopulated:${files.field}` };
  }
  return { entries: files.entries, notRead: files.complete ? null : 'file_list_truncated' };
}

// Whether there is a comparison at all: a found block, given session logs, and at least one log a
// supported adapter read. Otherwise the member is absent.
export function sourceComparison(
  block: Block | null,
  evidence: Evidence,
): SourceComparison[] | undefined {
  const logs = evidence.sessionLogs;
  if (block === null || logs === undefined) return undefined;
  const read = logs.filter((log) => log.adapter !== null);
  if (read.length === 0) return undefined;
  const every = distinct(read.map((log) => log.sessionId));

  // A file list not read in full is said so, by files_not_read, rather than read as empty: the
  // comparison of written paths needs the whole list, and is not made without it. Renames are matched
  // in the entries that were read.
  const { entries: fileEntries, notRead } = fileList(evidence);
  // A path and, for a rename, its other path: either names the same file.
  const sameFile = (path: string): string[] => {
    const names = new Set([path]);
    for (const f of fileEntries) {
      if (f.previousPath === undefined) continue;
      if (f.path === path || f.previousPath === path) {
        names.add(f.path);
        names.add(f.previousPath);
      }
    }
    return [...names];
  };

  const written = read.map((log) => ({ sessionId: log.sessionId, paths: writtenBy(log) }));
  const anyWrote = (path: string) => written.some((w) => w.paths.has(path));
  const out: SourceComparison[] = [];

  // declared_not_written: a declared path that no completed, mapped write names, by either path of
  // a rename.
  const declared = new Set(block.filesChanged);
  for (const path of declared) {
    if (!sameFile(path).some(anyWrote)) {
      out.push({ kind: 'declared_not_written', value: path, sessionIds: every });
    }
  }

  if (notRead !== null) {
    out.push({ kind: 'files_not_read', value: notRead, sessionIds: every });
  }

  // written_not_declared: a written path the pull request changed (a files entry's path or previous
  // path) that the block did not declare, by either path of a rename. Only with the whole file list.
  const inPullRequest = new Set<string>();
  for (const f of fileEntries) {
    inPullRequest.add(f.path);
    if (f.previousPath !== undefined) inPullRequest.add(f.previousPath);
  }
  const writers = new Map<string, string[]>();
  for (const w of written) {
    for (const path of w.paths) writers.set(path, [...(writers.get(path) ?? []), w.sessionId]);
  }
  for (const [path, sessionIds] of writers) {
    if (notRead !== null || !inPullRequest.has(path)) continue;
    if (sameFile(path).some((name) => declared.has(name))) continue;
    out.push({ kind: 'written_not_declared', value: path, sessionIds: distinct(sessionIds) });
  }

  // tests_declared_no_test_command: the block declares a local test run (a `tests` entry whose
  // record is `local`) and no log has a command of class test. A run whose record is in CI is checked
  // against CI, not against the session (the operator's ruling, 18 Dec).
  const ranTests = read.some((log) => log.events.some((e) => e.class === 'test'));
  const declaresLocalRun = (block.tests ?? []).some((t) => t.record.kind === 'local');
  if (declaresLocalRun && !ranTests) {
    out.push({ kind: 'tests_declared_no_test_command', value: null, sessionIds: every });
  }

  // head_not_in_logs: only when at least one log names a 40-hex commit.
  const commits = read.flatMap((log) => log.commits.filter((c): c is string => c !== null));
  const sha1s = commits.filter((c) => SHA1.test(c));
  if (sha1s.length > 0 && !sha1s.includes(block.headCommit)) {
    out.push({ kind: 'head_not_in_logs', value: block.headCommit, sessionIds: every });
  }

  return out.sort(byKindThenValue);
}

export function sourceComparisonDigest(entries: readonly SourceComparison[]): string {
  return sha256Canonical(entries as unknown as JsonValue);
}

export const SOURCE_COMPARISON_PRINT_LIMIT = 20;

// The context lines, at most 20, then `and <n> more`. A declared path no write tool wrote is worded
// as just that: a shell command (a build) can have written it. A file list not read in full is worded
// as what it means for the comparison.
export function sourceComparisonLines(
  entries: readonly SourceComparison[],
  printable: (s: string) => string,
): string[] {
  const lines = entries.slice(0, SOURCE_COMPARISON_PRINT_LIMIT).map((e) => {
    const sessions = `(sessions ${e.sessionIds.map((id) => printable(id.slice(0, 8))).join(', ')})`;
    if (e.kind === 'declared_not_written') {
      return `no write tool in the session logs wrote ${printable(e.value ?? '')} ${sessions}`;
    }
    if (e.kind === 'files_not_read') {
      return `the pull request's file list was not read in full (${printable(e.value ?? '')}), so no written file was compared with it ${sessions}`;
    }
    const value = e.value === null ? '' : ` ${printable(e.value)}`;
    return `block and session logs differ: ${e.kind}${value} ${sessions}`;
  });
  const more = entries.length - SOURCE_COMPARISON_PRINT_LIMIT;
  if (more > 0) lines.push(`and ${more} more`);
  return lines;
}
