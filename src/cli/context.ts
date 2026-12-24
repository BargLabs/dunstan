// Context printed beside a verdict and never part of it (spec section 8.3, informative). It is worked
// out from the record's own evidence each time the record is printed; the record holds none of it.
//
// A pull request that changes a GitHub Actions workflow file. On `pull_request`,
// GitHub runs the workflows as the pull request has them, so such a pull request can change what
// its own check runs and test records show. Only the path is read, under `.github/workflows/`; no
// path is guessed to be a test (section 14). A GitLab record gets no flag: no rule names its CI
// configuration yet.
//
// With a baseline (DRAFT 0.2.0, D.13), each declared junit record's counts at the base commit and at
// the head, and a rise in skipped test cases or a fall in executed ones between them.
//
// With test paths (DRAFT 0.2.0, D.14), the patterns the consumer gave, each changed file one of them
// matches, by its path or its previous path: the consumer's statement of what a test is, never a
// guess of the checker's.
//
// With commit trailers (DRAFT 0.2.0, D.16), what the commits declare: a session log's link and
// who they say helped. Printed after the verdict, by trailerContextLines.
//
// With the CI-failures finding (DRAFT 0.2.0, D.19), a CI failure at the head the block does not
// declare, or that every one is declared, none was found, or the reads cannot say. Printed after the
// verdict, by ciFailureContextLines.
//
// With session logs (DRAFT 0.2.0, D.17), how many observed claims each session has and how many the
// pull request holds. Printed after the verdict, by sessionLogContextLines. And where the block and
// the logs differ (D.17.8), printed after those lines, by sourceComparisonContextLines. With no block,
// the verdict comes from the logs (D.17.9), and sessionLogVerdictLine says so under the verdict.

import { isTestPath } from '../check/test-paths.js';
import type { CountedRuns, FileEntry, JunitRecord } from '../check/types.js';
import type { DunstanRecord } from '../record/build.js';
import { sourceComparisonLines } from '../sessionlog/compare.js';
import { sessionLogsRead } from '../sessionlog/verdict.js';

export const WORKFLOW_DIR = '.github/workflows/';

export type ContextFlag =
  // A changed-file entry whose path, or previous path, is under WORKFLOW_DIR.
  | { kind: 'workflow_changed'; entry: FileEntry }
  // The file list cannot show that no workflow changed: its reason, as the scope rows give it.
  | { kind: 'workflow_changes_unknown'; reason: string }
  // A changed-file entry a test path matches (D.14).
  | { kind: 'test_changed'; entry: FileEntry }
  // With test paths, the file list cannot show every changed test file: its reason.
  | { kind: 'test_changes_unknown'; reason: string }
  // A baseline entry: each side's counts, or why it settles none.
  | { kind: 'baseline'; record: JunitRecord; baseSha: string | null; base: Side; head: Side }
  // Between a baseline entry's settled sides: more skipped, or fewer executed, at the head.
  | { kind: 'skipped_rose'; record: JunitRecord; base: number; head: number }
  | { kind: 'executed_fell'; record: JunitRecord; base: number; head: number };

type Counts = { executed: number; skipped: number; failed: number };
// A side's counts where its candidate runs agree, else the reason section 7.5 would give.
type Side = Counts | { reason: string };

function side(runs: CountedRuns): Side {
  if (runs.status === 'unreadable') return { reason: `source_unreadable:${runs.source}` };
  if (runs.status === 'unpopulated') return { reason: `evidence_field_unpopulated:${runs.field}` };
  const [first, ...rest] = runs.runs;
  if (first === undefined) return { reason: 'record_not_found' };
  const same = (r: Counts) =>
    r.executed === first.executed && r.skipped === first.skipped && r.failed === first.failed;
  if (!rest.every(same)) return { reason: 'record_ambiguous' };
  return { executed: first.executed, skipped: first.skipped, failed: first.failed };
}

function baselineFlags(record: DunstanRecord): ContextFlag[] {
  const baseline = record.predicate.evidence.baseline;
  if (baseline === undefined) return [];
  return baseline.testRecords.flatMap((t): ContextFlag[] => {
    const base = side(t.base);
    const head = side(t.head);
    const flags: ContextFlag[] = [
      { kind: 'baseline', record: t.record, baseSha: baseline.baseSha, base, head },
    ];
    if ('reason' in base || 'reason' in head) return flags;
    if (head.skipped > base.skipped) {
      flags.push({
        kind: 'skipped_rose',
        record: t.record,
        base: base.skipped,
        head: head.skipped,
      });
    }
    if (head.executed < base.executed) {
      flags.push({
        kind: 'executed_fell',
        record: t.record,
        base: base.executed,
        head: head.executed,
      });
    }
    return flags;
  });
}

const underWorkflows = (path: string | undefined) => path?.startsWith(WORKFLOW_DIR) === true;

export function contextFlags(record: DunstanRecord): ContextFlag[] {
  const p = record.predicate;
  if (p.subject.forge?.kind === 'gitlab' || p.block.status !== 'found') return [];
  return [...fileFlags(record), ...baselineFlags(record)];
}

function fileFlags(record: DunstanRecord): ContextFlag[] {
  const files = record.predicate.evidence.files;
  const patterns = record.predicate.evidence.testPaths?.patterns;
  const unknown = (reason: string): ContextFlag[] => [
    { kind: 'workflow_changes_unknown', reason },
    ...(patterns === undefined ? [] : [{ kind: 'test_changes_unknown', reason } as const]),
  ];
  if (files === undefined) return unknown('evidence_field_unpopulated:files');
  if (files.status === 'unreadable') return unknown(`source_unreadable:${files.source}`);
  if (files.status === 'unpopulated') return unknown(`evidence_field_unpopulated:${files.field}`);
  const flags: ContextFlag[] = files.entries
    .filter((e) => underWorkflows(e.path) || underWorkflows(e.previousPath))
    .map((entry) => ({ kind: 'workflow_changed', entry }));
  if (!files.complete && flags.length === 0) {
    flags.push({ kind: 'workflow_changes_unknown', reason: 'file_list_truncated' });
  }
  if (patterns !== undefined) {
    const test = (path: string | undefined) => path !== undefined && isTestPath(patterns, path);
    for (const entry of files.entries) {
      if (test(entry.path) || test(entry.previousPath)) flags.push({ kind: 'test_changed', entry });
    }
    // An incomplete list may leave out more test files, whatever it lists.
    if (!files.complete)
      flags.push({ kind: 'test_changes_unknown', reason: 'file_list_truncated' });
  }
  return flags;
}

// With commit trailers (DRAFT 0.2.0, D.16): what the commits declare, one line per distinct value,
// head commit first and then the others from the newest, printed after the verdict. A trailer is
// what a commit says of itself: a link is not fetched, a name is not checked, and neither is
// evidence for any row. Control characters a value holds are printed escaped.
const TRAILER_KEYS_TEXT = 'Agent-Logs-Url, Co-Authored-By or Assisted-by';

const printable = (text: string) =>
  text.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the characters it escapes
    /[\u0000-\u001f\u007f-\u009f]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

export function trailerContextLines(record: DunstanRecord): string[] {
  const t = record.predicate.evidence.trailers;
  if (t === undefined) return [];
  if (t.status === 'unreadable') return [`commit trailers: unreadable (${t.reason})`];
  if (t.commits.length === 0) return [`commit trailers: none of ${TRAILER_KEYS_TEXT} declared`];
  const head = record.predicate.subject.headSha;
  const ordered = [
    ...t.commits.filter((c) => c.commit === head),
    ...t.commits.filter((c) => c.commit !== head).reverse(),
  ];
  type Entry =
    | { kind: 'trailer'; key: string; value: string; note?: string; commits: string[] }
    | { kind: 'left_out'; commit: string; trailers: number; characters: number };
  const entries: Entry[] = [];
  const byValue = new Map<string, Entry & { kind: 'trailer' }>();
  for (const c of ordered) {
    for (const tr of c.trailers) {
      const id = JSON.stringify([tr.key, tr.value, tr.note ?? null]);
      const seen = byValue.get(id);
      if (seen !== undefined) {
        if (!seen.commits.includes(c.commit)) seen.commits.push(c.commit);
        continue;
      }
      const entry = {
        kind: 'trailer' as const,
        key: tr.key,
        value: tr.value,
        ...(tr.note === undefined ? {} : { note: tr.note }),
        commits: [c.commit],
      };
      byValue.set(id, entry);
      entries.push(entry);
    }
    if (c.leftOut.trailers > 0 || c.leftOut.characters > 0) {
      entries.push({ kind: 'left_out', commit: c.commit, ...c.leftOut });
    }
  }
  return entries.map((e) => {
    if (e.kind === 'left_out') {
      return `commit ${e.commit.slice(0, 12)}: ${e.trailers} trailers left out (over 20), ${e.characters} characters cut (values over 500)`;
    }
    const shas = e.commits.map((c) => c.slice(0, 12)).join(', ');
    const by = `${e.commits.length === 1 ? 'commit' : 'commits'} ${shas}`;
    if (e.key === 'Agent-Logs-Url') {
      const what = e.note === undefined ? 'a link the commit declares' : e.note;
      return `Agent-Logs-Url, declared by ${by} (${what}; not fetched; not evidence): ${printable(e.value)}`;
    }
    return `declared authorship, ${by}: ${e.key}: ${printable(e.value)}`;
  });
}

// With session logs (DRAFT 0.2.0, D.17): one line per session, in the order given, printed after the
// verdict. "In the pull request" is an observed claim that passed; the others are unverifiable, by
// reason, in code-unit order of reason. Never part of the title, the conclusion or the exit status.
export function sessionLogContextLines(record: DunstanRecord): string[] {
  const logs = record.predicate.evidence.sessionLogs;
  if (logs === undefined) return [];
  const observed = record.predicate.observedClaims ?? [];
  return logs.map((log, i) => {
    const prefix = `/sessionLogs/${i}/`;
    const mine = observed.filter((c) => c.id.slice(c.id.indexOf(':') + 1).startsWith(prefix));
    const passed = mine.filter((c) => c.verdict === 'pass').length;
    // D.17.9: a commit a fully read commit list lacks is a fail, counted apart.
    const failed = mine.filter((c) => c.verdict === 'fail').length;
    const reasons = new Map<string, number>();
    for (const c of mine) {
      if (c.verdict === 'unverifiable') {
        reasons.set(c.reason ?? '', (reasons.get(c.reason ?? '') ?? 0) + 1);
      }
    }
    const unverifiable = mine.length - passed - failed;
    const byReason = [...reasons.keys()]
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((r) => `${r}: ${reasons.get(r)}`)
      .join(', ');
    const harness =
      log.provider.harness === null ? 'no harness named' : printable(log.provider.harness);
    return (
      `session ${printable(log.sessionId.slice(0, 8))} (${harness}): ${mine.length} observed claims; ` +
      `${passed} in the pull request, ` +
      (failed === 0 ? '' : `${failed} not in the pull request (commit_not_in_pull_request), `) +
      `${unverifiable} unverifiable` +
      (unverifiable === 0 ? '' : ` (${byReason})`)
    );
  });
}

// DRAFT D.17.9: the line under the verdict of a record with no block whose verdict came from the
// session logs: how many logs an adapter read, and the reasons when it is not a pass.
export function sessionLogVerdictLine(record: DunstanRecord): string {
  const fromLogs = record.predicate.sessionLogVerdict;
  const n = sessionLogsRead(record.predicate.evidence);
  const logs = `${n} session ${n === 1 ? 'log' : 'logs'}`;
  const reasons =
    fromLogs === undefined || fromLogs.reasons.length === 0
      ? ''
      : ` (${fromLogs.reasons.map(printable).join(', ')})`;
  return `no handback block: verdict from ${logs}${reasons}`;
}

// DRAFT 0.2.0 (D.18): with review blocks, how many were read, how many commits they declare, and
// whether the chain held, with the first mismatch when it did not. Undefined for a record without
// them. Printed under the verdict by the CLI, and as a row under the verdict by the Action.
export function reviewChainText(record: DunstanRecord): string | undefined {
  const chain = record.predicate.reviewChain;
  if (chain === undefined) return undefined;
  const n = chain.blocks.length;
  const read = `${n} read, ${chain.commits} ${chain.commits === 1 ? 'commit' : 'commits'} declared`;
  if (chain.held && chain.head !== null) {
    const held = `${read}, the chain held: the head ${chain.head.to.slice(0, 12)} was reached from the handback block's ${chain.head.from.slice(0, 12)} through them`;
    // D.18: a path the agent's own commits changed is never declared by review; unless those files
    // were read in full, none is.
    const agent = record.predicate.evidence.agentFiles;
    if (agent?.status !== 'ok' || !agent.complete || agent.head !== chain.head.from) {
      return `${held}; the agent's own changed files were not read in full, so no file is declared by review`;
    }
    const n = agent.listedByReview.length;
    return n === 0
      ? held
      : `${held}; ${n} ${n === 1 ? 'file' : 'files'} a review block lists the agent's own commits also changed, still checked as the agent's`;
  }
  const m = chain.mismatch;
  const what =
    m === null
      ? ''
      : `: ${m.kind}${m.value === null ? '' : ` ${printable(m.value)}`}${m.block === null ? '' : `, block ${m.block + 1}`}`;
  return `${read}, the chain did not hold (${chain.reason ?? 'review_chain_gap'}${what}): the verdict is the one without them`;
}

// With the CI-failures finding (DRAFT 0.2.0, D.19): the lines printed after the verdict. A failure
// the block does not declare is always named "not mentioned in the handback block", never "in the
// report": the report's prose is not read. Names a check run gives are printed escaped.
export function ciFailureContextLines(record: DunstanRecord): string[] {
  const p = record.predicate;
  const finding = p.ciFailures;
  if (finding === undefined || p.block.status !== 'found') return [];
  const at = p.block.value.headCommit.slice(0, 12);
  switch (finding.state) {
    case 'unverifiable':
      return [`CI failures: unverifiable (${finding.reason ?? 'unknown'}).`];
    case 'declared':
      return [
        'CI failures: declared in the handback block (the checks and tests rows settle them).',
      ];
    case 'none':
      return [
        `CI failures: none at ${at} (${finding.countedCheckRuns ?? 0} counted check runs, all completed).`,
      ];
  }
  const lines: string[] = [];
  const runs = finding.failures.filter((f) => f.kind === 'check_run' && !f.declared);
  if (runs.length > 0) {
    const named = runs
      .map((f) =>
        f.kind === 'check_run'
          ? `${printable(f.name)} (${f.conclusion === null ? 'no conclusion' : printable(f.conclusion)})`
          : '',
      )
      .join(', ');
    lines.push(
      `CI failure not mentioned in the handback block: ${runs.length} failing check run(s) at ${at}: ${named}; the block declares no checks. Not part of the verdict; the report's prose is not read.`,
    );
  }
  for (const f of finding.failures) {
    if (f.kind !== 'test_record' || f.declared) continue;
    const r = f.record;
    const name = [r.workflow, r.job, r.artifact, r.path].map(printable).join(' / ');
    lines.push(
      `CI failure not mentioned in the handback block: record ${name}, run ${f.runId}: ${f.failed} failed; its tests entry declares no failures. Not part of the verdict.`,
    );
  }
  return lines;
}

// With a block compared with session logs (DRAFT 0.2.0, D.17.8): one line per entry, at most 20, then
// how many more, printed after the session lines. Never part of the title, the conclusion or the
// exit status.
export function sourceComparisonContextLines(record: DunstanRecord): string[] {
  const entries = record.predicate.sourceComparison;
  return entries === undefined ? [] : sourceComparisonLines(entries, printable);
}

const sideText = (s: Side) =>
  'reason' in s
    ? `none settled (${s.reason})`
    : `${s.executed} executed, ${s.skipped} skipped, ${s.failed} failed`;

const recordName = (r: JunitRecord) => `${r.workflow} / ${r.job}`;

export function contextText(flag: ContextFlag): string {
  if (flag.kind === 'baseline') {
    const at = flag.baseSha === null ? 'base' : `base ${flag.baseSha.slice(0, 12)}`;
    return `tests in ${recordName(flag.record)}: at ${at}, ${sideText(flag.base)}; at head, ${sideText(flag.head)}`;
  }
  if (flag.kind === 'skipped_rose') {
    return `skipped tests rose from ${flag.base} at base to ${flag.head} at head in ${recordName(flag.record)}`;
  }
  if (flag.kind === 'executed_fell') {
    return `executed tests fell from ${flag.base} at base to ${flag.head} at head in ${recordName(flag.record)}`;
  }
  if (flag.kind === 'test_changed') {
    const e = flag.entry;
    const from = e.previousPath === undefined ? '' : ` from ${e.previousPath}`;
    return `test file changed by this pull request: ${e.path} (${e.status}${from})`;
  }
  if (flag.kind === 'test_changes_unknown') {
    return `test file changes unknown: the file list cannot show every changed test file (${flag.reason})`;
  }
  if (flag.kind === 'workflow_changes_unknown') {
    return `workflow changes unknown: the file list cannot show that no workflow changed (${flag.reason})`;
  }
  const e = flag.entry;
  const from = e.previousPath === undefined ? '' : ` from ${e.previousPath}`;
  return `workflow changed by this pull request: ${e.path} (${e.status}${from})`;
}
