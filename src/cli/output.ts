// Shared CLI plumbing: the I/O the commands are given, exit codes, and the claims table.

import type { Readable, Writable } from 'node:stream';
import { precisionText } from '../advisory/precision.js';
import { advisoryLine, noteText, scanLine, testCountLine } from '../advisory/present.js';
import { isScanRow } from '../check/index.js';
import type { Verdict } from '../check/types.js';
import type { GitHubClient } from '../evidence/http.js';
import type { EvidenceReaders } from '../pipeline/check-pull-request.js';
import type { DunstanRecord } from '../record/build.js';
import {
  type RemedyContext,
  remedyFor,
  scanRemedyFor,
  sessionLogRemedyFor,
} from '../remedy/remedies.js';
import {
  ciFailureContextLines,
  contextFlags,
  contextText,
  reviewChainText,
  sessionLogContextLines,
  sessionLogVerdictLine,
  sourceComparisonContextLines,
  trailerContextLines,
} from './context.js';
import { SESSION_LOG_VERDICT_LIMITS, VERDICT_LIMITS } from './limits.js';

export interface CliIo {
  out: (text: string) => void;
  err: (text: string) => void;
  env: Record<string, string | undefined>;
  // The URL of the running checker artifact, whose digest the record carries.
  artifact: string;
  fetch?: typeof fetch;
  // Tests only: stands other readers in for GitHub's (the Action parity test).
  readers?: (client: GitHubClient) => EvidenceReaders;
  readStdin: () => Uint8Array;
  // Tests only: the clock `dunstan survey` reads with, so two runs write the same bytes.
  now?: () => Date;
  // The directory `dunstan template` and `dunstan init` run git in; process.cwd() when absent.
  cwd?: string;
  // Tests only: stands in for `git ls-remote`, which `dunstan init` reads the Action's pin with.
  lsRemote?: (url: string, refs: string[]) => string;
  // The streams `dunstan mcp` speaks the protocol on; process stdin and stdout when absent.
  stdin?: Readable;
  stdout?: Writable;
  // Tests only: stands in for the GitHub CLI, which `dunstan send` asks for the pull request.
  gh?: GhRunner;
}

// What running `gh <args>` gave: its output, that it is not installed, or its exit code and stderr.
export type GhResult =
  | { status: 'ok'; stdout: string }
  | { status: 'missing' }
  | { status: 'failed'; exitCode: number; stderr: string };

export type GhRunner = (args: string[], cwd: string) => GhResult;

export const EXIT = { pass: 0, fail: 1, unverifiable: 2, error: 3 } as const;

export function exitFor(verdict: Verdict): number {
  return EXIT[verdict];
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

const WIDTH = 48;

function cell(value: unknown): string {
  if (value === undefined) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > WIDTH ? `${text.slice(0, WIDTH - 1)}…` : text;
}

function table(rows: string[][]): string {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length))) ?? [];
  return rows
    .map((r) =>
      r
        .map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i] ?? 0)))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

// The report's kind as the table prints it. A GitLab record keeps `pr-body` for a description
// report (profile G.2), and the table names it "merge request description"; every other kind, and
// every kind on a GitHub record, is printed as recorded.
function reportKindText(kind: string, gitlab: boolean): string {
  return gitlab && kind === 'pr-body' ? 'merge request description' : kind;
}

// `hasToken`: whether the record's reads were made with a token, and `caller`: who reads the table
// ('cli' here, 'mcp' for dunstan_check_handback), for the wording of a remedy line
// (src/remedy/remedies.ts). Each tests row the record could not settle for a reason a repository
// can act on is followed by one indented `remedy:` line; the record holds no remedy.
//
// A GitLab record (GitLab profile 0.1, `subject.forge.kind` `gitlab`) is printed in GitLab's
// terms: its merge request is `<project>!<iid>`, since `#N` names an issue on GitLab. The record is
// unchanged; a GitHub record's table is byte-identical to before (src/cli/output.test.ts).
export function renderRecord(record: DunstanRecord, context: RemedyContext): string {
  const p = record.predicate;
  const gitlab = p.subject.forge?.kind === 'gitlab';
  const lines = [
    `${p.checker.name} ${p.checker.version}  ${p.subject.repository}${gitlab ? '!' : '#'}${p.subject.pullRequest}  head ${p.subject.headSha}`,
    `report: ${reportKindText(p.report.source.kind, gitlab)} ${p.report.source.locator} (sha256 ${p.report.sha256})`,
  ];
  const b = p.block;
  if (b.status === 'found') lines.push(`block: found (sha256 ${b.sha256})`);
  else if (b.status === 'ambiguous')
    lines.push(`block: ambiguous, ${b.count} handback blocks (${b.reason})`);
  else if (b.status === 'invalid') {
    const errors = b.errors.map((e) => [e.code, e.pointer, e.keyword].filter((x) => x).join(' '));
    lines.push(`block: invalid (${b.reason}: ${[...new Set(errors)].join('; ')})`);
  } else lines.push(`block: missing (${b.reason})`);

  if (p.claims.length > 0) {
    const rows = table([
      ['VERDICT', 'CLAIM', 'DECLARED', 'OBSERVED', 'REASON'],
      ...p.claims.map((c) => [c.verdict, c.id, cell(c.declared), cell(c.observed), c.reason ?? '']),
    ]).split('\n');
    lines.push('', rows[0] as string);
    p.claims.forEach((c, i) => {
      lines.push(rows[i + 1] as string);
      if (isScanRow(c)) {
        // DRAFT D.15: the tool, the declared and the recorded count, and what would settle it.
        const scan = scanLine(c, b.status === 'found' ? b.value : null, p.evidence);
        if (scan !== undefined) lines.push(`  scan: ${scan}`);
        const remedy = scanRemedyFor(c, context);
        if (remedy !== undefined) lines.push(`  remedy: ${remedy}`);
        return;
      }
      // Spec 0.1.14: the declared total and the record's executed and skipped test cases.
      const tests = testCountLine(c, b.status === 'found' ? b.value : null, p.evidence);
      if (tests !== undefined) lines.push(`  tests: ${tests}`);
      const remedy = remedyFor(c, gitlab ? { ...context, forge: 'gitlab' } : context);
      if (remedy !== undefined) lines.push(`  remedy: ${remedy}`);
    });
    if (p.claims.some(isScanRow)) {
      lines.push('scan rows (/scans/…, DRAFT 0.2.0, spec D.15) are not part of the verdict');
    }
  }
  const unread = p.evidence.sources.filter((s) => s.error !== undefined);
  if (unread.length > 0) {
    lines.push(
      '',
      'unreadable sources:',
      ...unread.map((s) => `  ${s.kind}  ${s.locator}  ${s.error}`),
    );
  }
  const a = p.advisory;
  if (a !== undefined) {
    lines.push(
      '',
      `advisory (DRAFT, not part of the verdict): extractor ${a.extractor.version}, comparison ${a.comparison.version}, precision ${precisionText(a.precision)}, ${a.advisories.length} advisories`,
      advisoryLine(a),
    );
    if (a.advisories.length > 0) {
      // A `differs` note is shown as a possible disagreement (src/advisory/present.ts); the record
      // keeps the note as written.
      lines.push(
        table([
          ['NOTE', 'KIND', 'VALUE', 'OBSERVED', 'CLAUSE'],
          ...a.advisories.map((x) => [
            noteText(x.note),
            x.kind,
            cell(x.value),
            cell(x.observed),
            cell(x.clause),
          ]),
        ]),
      );
    }
    const workflowRuns = a.workflowRuns ?? [];
    if (workflowRuns.length > 0 || a.workflowRunsTruncated === true) {
      lines.push(
        '',
        'cited workflow run coverage (context only; skipped jobs mean partial evidence):',
      );
      for (const run of workflowRuns) {
        if (run.status === 'unreadable') {
          lines.push(`  run ${run.runId}: coverage unknown (${run.reason})`);
          continue;
        }
        lines.push(
          `  run ${run.runId}: ${run.coverage}; ${run.total} jobs, ${run.succeeded} succeeded, ${run.skipped} skipped, ${run.failedOrCancelled} failed/cancelled, ${run.other} other${run.incomplete > 0 ? `, ${run.incomplete} incomplete` : ''}`,
        );
        if (run.skippedJobs.length > 0)
          lines.push(`    skipped jobs: ${run.skippedJobs.join(', ')}`);
      }
      if (a.workflowRunsTruncated === true)
        lines.push('  only the lowest 20 cited run ids were inspected');
    }
  }
  const flags = contextFlags(record);
  if (flags.length > 0) {
    lines.push(
      '',
      'context (not part of the verdict):',
      ...flags.map((f) => `  ${contextText(f)}`),
    );
  }
  const fromLogs = p.sessionLogVerdict;
  if (fromLogs === undefined) {
    lines.push('', `verdict: ${p.verdict}`);
    // DRAFT D.18: one line under the verdict when review blocks were read.
    const review = reviewChainText(record);
    if (review !== undefined) lines.push(`review blocks: ${review}`);
    lines.push(VERDICT_LIMITS[p.verdict]);
  } else {
    // DRAFT D.17.9: no block, so the verdict came from the session logs; then the reasons, a remedy
    // for each a person can act on, and what such a verdict shows.
    lines.push('', `verdict: ${p.verdict}`, sessionLogVerdictLine(record));
    for (const reason of fromLogs.reasons) {
      const remedy = sessionLogRemedyFor(reason, context);
      if (remedy !== undefined) lines.push(`  remedy: ${remedy}`);
    }
    lines.push(SESSION_LOG_VERDICT_LIMITS[p.verdict]);
  }
  // DRAFT D.19: the CI failures the block does not declare, after the verdict and never part of it.
  const ci = ciFailureContextLines(record);
  if (ci.length > 0) lines.push('', ...ci);
  // DRAFT D.16: what the commits declare, after the verdict and never part of it.
  const trailers = trailerContextLines(record);
  if (trailers.length > 0) {
    lines.push(
      '',
      'commit trailers (context, not part of the verdict):',
      ...trailers.map((t) => `  ${t}`),
    );
  }
  // DRAFT D.17: what each session log shows, after the verdict and never part of it; then (D.17.8)
  // where the block and the logs differ.
  const sessions = [...sessionLogContextLines(record), ...sourceComparisonContextLines(record)];
  if (sessions.length > 0) {
    lines.push(
      '',
      fromLogs === undefined
        ? 'session logs (context, not part of the verdict):'
        : 'session logs (the verdict above came from them):',
      ...sessions.map((s) => `  ${s}`),
    );
  }
  return `${lines.join('\n')}\n`;
}
