// How a reader is shown an advisory note. The rule preregistered before `differs` notes were
// measured fired: a `differs` note is shown as a possible disagreement, unverified, never as an
// accusation. This is presentation only. The record's `note` stays `differs:<reason>`, so
// `dunstan verify` recomputes every record as before; only the words a person reads change
// (docs/advisory.md, "How a differs note is shown"). The fixed line states the measured figures when the record carries them
// (docs/advisory.md, "Measured figures").

import { compareCodeUnits } from '../check/rows.js';
import type { Block, Claim, Evidence, JunitRecord, SarifRecord } from '../check/types.js';
import { countOf, type DiffersAccuracy, type Precision } from './precision.js';

export const POSSIBLE_DISAGREEMENT = 'possible disagreement, unverified';

// The fixed line each surface prints near its advisories when the record carries no figure: a later
// extractor or comparison, not yet measured.
export const ADVISORY_LINE =
  'Advisories never affect the verdict. A possible disagreement is unverified: on the reports measured so far it usually reflected a misread of the report, not a false claim.';

const two = (x: number) => x.toFixed(2);

// The fixed line for a record's advisory section (published 2026-10-05). With the figures published
// for its extractor and comparison it states them, filled from the record; without either, it is
// ADVISORY_LINE. The wording "none was a false claim" holds only for a base rate of zero, so any
// other base rate also gives ADVISORY_LINE.
export function advisoryLine(section: {
  precision: Precision | null;
  differsAccuracy: DiffersAccuracy | null;
}): string {
  const p = section.precision;
  const d = section.differsAccuracy;
  if (p === null || d === null || countOf(d.baseRate) !== 0) return ADVISORY_LINE;
  return [
    'Advisories never affect the verdict.',
    `Extraction precision ${two(p.value)} (${countOf(p)}/${p.n}, 95% CI ${two(p.interval.low)}–${two(p.interval.high)}).`,
    `A possible disagreement is unverified: on ${d.pullRequests} of our own agent PRs, ${countOf(d)} of ${d.n} marked a false claim, and of the ${d.baseRate.n} advisories the record could check there, none was a false claim (${countOf(d.baseRate)} of ${d.baseRate.n}).`,
  ].join(' ');
}

// What the record holds, for each reason a `differs` note can carry (spec section 16). Each says
// what the record shows, not what the agent did, and none repeats a reason code: three of them hold
// "mismatch".
export const RECORD_SHOWS: Readonly<Record<string, string>> = {
  declared_not_changed: 'not among the changed files',
  // Spec 0.1.4: the closing references, and every ClosedEvent of the target, were read.
  not_closing: 'not closed by this pull request or its commits',
  not_found: 'not found in the record',
  not_reachable: 'not reachable from the head',
  head_mismatch: 'the head is another commit',
  all_succeeded_mismatch: 'the check runs read otherwise',
  count_mismatch: 'the record holds another count',
  not_merged: 'the pull request is not merged',
  premature: 'the recorded merge time is later',
};

// A note in the words a reader is shown: a `differs` note becomes the possible disagreement and what
// the record shows; every other note is shown as written.
export function noteText(note: string): string {
  if (!note.startsWith('differs:')) return note;
  const shows = RECORD_SHOWS[note.slice('differs:'.length)] ?? 'see the record';
  return `${POSSIBLE_DISAGREEMENT}: ${shows}`;
}

export function isPossibleDisagreement(note: string): boolean {
  return note.startsWith('differs:');
}

// ---------------------------------------------------------------- 7.5 JUnit count rows

const TEST_COUNT_FIELD = /^\/tests\/([0-9]+)\/count$/;

// The line a person reads under a settled `count:/tests/<i>/count` row of a `junit` record (spec
// 0.1.14, section 7.5): the declared total, and the executed and skipped test cases the record
// holds. A total that passed as their sum says so as arithmetic. Undefined for any other row, for
// an unsettled one, and for a record whose runs skipped no test case or hold no skipped count (one
// written before 0.1.14): there the row's own two numbers are all there is, and what such a record
// prints is unchanged. The row, its reason and its remedy are as before.
export function testCountLine(
  claim: Claim,
  block: Block | null,
  evidence: Evidence,
): string | undefined {
  const index = TEST_COUNT_FIELD.exec(claim.field)?.[1];
  const test = index === undefined ? undefined : block?.tests?.[Number(index)];
  if (test === undefined || test.record.kind !== 'junit' || claim.verdict === 'unverifiable') {
    return undefined;
  }
  const observed = claim.observed;
  if (typeof observed === 'object' && observed !== null) {
    const { executed, skipped } = observed as { executed: number; skipped: number };
    return `declared ${test.count} = ${executed} executed + ${skipped} skipped in the record`;
  }
  const record = test.record as JunitRecord;
  const entry = evidence.testRecords?.find(
    (r) =>
      r.record.workflow === record.workflow &&
      r.record.job === record.job &&
      r.record.artifact === record.artifact &&
      r.record.path === record.path,
  );
  const runs = entry?.status === 'ok' ? entry.runs : [];
  // A settled row's runs agree on the executed count; the skipped count is named only where they
  // agree on it too.
  const skipped = new Set(runs.map((r) => r.skipped));
  const only = [...skipped][0];
  if (runs.length === 0 || skipped.size !== 1 || only === undefined || only === 0) {
    return undefined;
  }
  return `declared ${test.count}; the record holds ${String(observed)} executed and ${only} skipped test cases`;
}

// ---------------------------------------------------------------- DRAFT D.15 scan rows

const SCAN_FIELD = /^\/scans\/([0-9]+)\/findings$/;
const SHOWN_RULES = 10;

// The line a person reads under a scan row (DRAFT 0.2.0, D.15), worked out from the record: the
// tool, the declared count, and what the record holds, with its levels and rule ids. It names
// nothing else from the SARIF file, which the record does not hold: no path, no message. Undefined
// for a row that is not a scan row.
export function scanLine(
  claim: Claim,
  block: Block | null,
  evidence: Evidence,
): string | undefined {
  const index = SCAN_FIELD.exec(claim.field)?.[1];
  const scan = index === undefined ? undefined : block?.scans?.[Number(index)];
  if (scan === undefined) return undefined;
  const head = `${scan.tool}: declared ${scan.findings} findings`;
  const record = scan.record as SarifRecord;
  const entry = evidence.scanRecords?.find(
    (r) =>
      r.record.workflow === record.workflow &&
      r.record.job === record.job &&
      r.record.artifact === record.artifact &&
      r.record.path === record.path,
  );
  const runs = entry?.status === 'ok' ? entry.runs : [];
  if (claim.reason === 'scan_tool_not_in_record') {
    const names = [...new Set(runs.flatMap((r) => r.tools.map((t) => t.name)))].sort(
      compareCodeUnits,
    );
    const others = names.length === 0 ? 'and no other run' : `only ${names.join(', ')}`;
    return `${head}; the file holds no run of ${scan.tool}, ${others}`;
  }
  if (claim.verdict === 'unverifiable' || runs[0] === undefined) {
    return `${head}; the record holds no count (${claim.reason ?? 'unverifiable'})`;
  }
  // Settled rows only: the candidate runs agree, so the first run's tools stand for all of them.
  const tools = runs[0].tools.filter((t) => t.name === scan.tool);
  const levels = { error: 0, warning: 0, note: 0, none: 0 };
  const rules = new Map<string, number>();
  for (const t of tools) {
    for (const level of Object.keys(levels) as (keyof typeof levels)[]) {
      levels[level] += t.byLevel[level];
    }
    for (const r of t.ruleIds) {
      const id = r.ruleId ?? '(no rule id)';
      rules.set(id, (rules.get(id) ?? 0) + r.count);
    }
  }
  const byLevel = Object.entries(levels)
    .filter(([, n]) => n > 0)
    .map(([level, n]) => `${n} ${level}`);
  const named = [...rules.entries()].sort(([a], [b]) => compareCodeUnits(a, b));
  const shown = named.slice(0, SHOWN_RULES).map(([id, n]) => `${id} (${n})`);
  if (named.length > SHOWN_RULES) shown.push(`and ${named.length - SHOWN_RULES} more`);
  return [
    `${head}; the record holds ${String(claim.observed)}${byLevel.length > 0 ? ` (${byLevel.join(', ')})` : ''}`,
    ...(shown.length > 0 ? [`rules: ${shown.join(', ')}`] : []),
  ].join('; ');
}
