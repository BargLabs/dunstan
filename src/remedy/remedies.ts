// What would let the record settle a claim it could not: one line per reason code, keyed by the
// reason as a record writes it. Every reason in spec section 16 has an entry, and a reason that
// decides a claim (a `fail` reason) or is a block status says so in its own words: the record
// decided, and there is nothing to fix in the record. src/remedy/remedies.test.ts reads section 16
// and fails when a reason has no entry. The survey's own reasons for a pull request it has no record
// of have an entry too.
//
// Each entry is a function of the reader's context; most ignore it. GitHub answers an artifact
// download only with a token (401 "Requires authentication" anonymously, observed 2026-11-02), so
// the artifact remedy is worded for each. The three lines that name `dunstan template`
// (block_missing, record_not_found, local_run_not_in_record) take that phrase from
// src/template/wording.ts for the context's caller, so an MCP caller is pointed at
// dunstan_template_handback and its inputs, never at a flag.
//
// Presentation only: no 0.1 record holds a remedy and no verdict reads one. Two kinds of caller:
//
// - the claims table of the CLI, the Action's summary and the MCP tool's text print a line under
//   each tests row the record could not settle for one of TESTS_REMEDY_REASONS (remedyFor), and
//   `dunstan template --tests-ci` prints one for the reason it declared no count (remedyForReason);
// - the survey's aggregate carries the line for each reason a claim could not be settled, computed
//   with the context its record names (`selection.reader`, and the caller 'cli'), so `dunstan
//   verify` recomputes it. A change to a line is a change to the survey mapping
//   (src/survey/mapping.ts) and bumps its version.
//
// A reason with a variable part (`source_unreadable:<kind>`, `evidence_field_unpopulated:<field>`)
// is looked up whole first, then by its prefix with `*`.

import type { Claim } from '../check/types.js';
import { type Caller, type PhraseKey, phrase } from '../template/wording.js';

export interface RemedyContext {
  // Whether the reads were made with a token.
  hasToken: boolean;
  // Who reads the line: a line that names `dunstan template` names it for the command line, and
  // dunstan_template_handback and its inputs for an MCP caller (src/template/wording.ts). Only
  // dunstan_check_handback's text passes 'mcp'; the CLI, the Action and the survey pass 'cli'.
  caller: Caller;
  // 'gitlab' for a GitLab record (GitLab profile 0.1): a tests row's line is then
  // GITLAB_TESTS_REMEDIES', in GitLab's terms. Absent for a GitHub record, whose lines are REMEDIES'.
  // Only renderRecord sets it, from the record's `subject.forge`.
  forge?: 'gitlab';
}

export type Remedy = (context: RemedyContext) => string;

export const NO_REMEDY = 'no remedy: the record decides';

const RECIPE = 'docs/ci-test-records.md';

// A line that reads the same for every reader.
function line(text: string): Remedy {
  return () => text;
}
const decided: Remedy = line(NO_REMEDY);

// A line that names the template for its caller: `text` with the phrase `key` in it.
function worded(key: PhraseKey, text: (named: string) => string): Remedy {
  return ({ caller }) => text(phrase(caller, key));
}

export const REMEDIES: Readonly<Record<string, Remedy>> = {
  // The block (spec section 5). No claim row carries these; the survey counts them per pull request.
  block_missing: worded(
    'templateWrites',
    (writes) => `The report has no dunstan-handback block: declare the claims in one (${writes}).`,
  ),
  block_ambiguous: line('The report has more than one dunstan-handback block: keep exactly one.'),
  block_invalid: line(
    'The block failed validation: check it against spec/schema/handback-block-0.1.schema.json before handing back.',
  ),

  // Unverifiable, a tests row: the record holds no count to compare, or could not read it. These are
  // TESTS_REMEDY_REASONS, the lines the claims table prints under a tests row.
  record_not_found: worded(
    'templateCiFills',
    (fills) =>
      `no run of the named workflow at the head uploaded that artifact from that job. Publish the JUnit record from CI (${RECIPE}), then check that the record's workflow, job, artifact and path are the ones the run used: ${fills}.`,
  ),
  no_comparable_record_field: line(
    `this record's kind has nothing Dunstan can compare. Name a junit record a CI run uploaded (${RECIPE}); for a run that left no record in CI, declare {"kind": "local"}.`,
  ),
  local_run_not_in_record: worded(
    'templateCiAfter',
    (after) =>
      `these counts are from a local run. Publish the JUnit record from CI (${RECIPE}), and ${after}.`,
  ),
  // Spec 0.1.10: the pull request changed the workflow that wrote the record.
  record_producer_changed_by_pr: line(
    'This pull request changes the workflow that produced the test record, so the record is its own evidence. Land the workflow change separately, then declare the counts.',
  ),
  'source_unreadable:artifact': ({ hasToken }) =>
    hasToken
      ? 'the run uploaded the record, but it could not be read: it expired, was uploaded outside the latest attempt of the named job, the job had not completed, or the file is not well-formed JUnit. Re-run the job to upload it again, or check again once the job completes.'
      : 'GitHub answers an artifact download only with a token (401 without one, even on a public repository). Check again with GITHUB_TOKEN set to a token that can read the repository, with actions: read.',

  // Unverifiable, any other row: the record could not settle the claim.
  record_ambiguous: line('Several runs at the head disagree on the count.'),
  checks_incomplete: line('CI had not finished when the record was read: check again once it has.'),
  no_check_runs: line('There were no check runs at the head: declare checks only where CI runs.'),
  no_succeeded_check_runs: line(
    'No check run at the head succeeded and none failed: nothing ran to settle the claim.',
  ),
  check_runs_not_at_head: line(
    'The check runs were read at another commit: declare the pull request head as headCommit.',
  ),
  file_list_truncated: line(
    'GitHub lists at most 3,000 changed files: split the change, or declare no more than it lists.',
  ),
  closing_link_unsettled: line(
    'GitHub had not yet linked the issue to the open pull request: check again once it has.',
  ),
  closing_base_not_default: line(
    'The pull request merged into a branch other than the default: the issue may close on a later merge.',
  ),
  closing_event_unsettled: line(
    'The issue is closed but its timeline does not yet show who closed it: check again later.',
  ),
  'source_unreadable:*': line('The source did not answer: rerun later or with a token.'),
  'evidence_field_unpopulated:*': line('GitHub answered without the field the claim needs.'),

  // Fail: the record decided the claim; nothing in the record is missing.
  head_mismatch: decided,
  declared_not_changed: decided,
  undeclared_file: decided,
  not_closing: decided,
  not_found: decided,
  not_reachable: decided,
  count_mismatch: decided,
  all_succeeded_mismatch: decided,
  none_failed_mismatch: decided,
  not_merged: decided,
  premature: decided,
  no_deployment: decided,

  // The survey's own reasons for a pull request it has no record of (docs/survey.md).
  pull_request_unreadable: line('The pull request could not be read: rerun later or with a token.'),
  pull_request_moved: line(
    'The pull request moved twice while it was checked: rerun once it holds still.',
  ),
  rate_limited: line(
    'GitHub rate-limited the reads: rerun later, or with a token for a higher limit.',
  ),
  report_unavailable: line(
    'The named report could not be read: the author has no comment on the pull request, or the comments could not be listed.',
  ),
};

// The reasons a tests row prints a remedy for in the claims table, the Action's summary and the MCP
// text. Any other reason prints none there, though it has a line here for the survey.
export const TESTS_REMEDY_REASONS: readonly string[] = [
  'record_not_found',
  'no_comparable_record_field',
  'local_run_not_in_record',
  'record_producer_changed_by_pr',
  'source_unreadable:artifact',
];

const GITLAB_PROFILE = 'spec/claim-format.md, G.3';
const ARCHIVE_UNREADABLE =
  "the job's artifacts archive could not be read: it expired, its download failed, or the archive or the JUnit file in it does not parse.";

// The same reasons on a GitLab record, in GitLab's terms (GitLab profile 0.1, G.3): a junit
// record names the CI configuration file, a job of the head pipeline, its artifacts archive and the
// file's path inside it. docs/ci-test-records.md reads GitHub only, so no line names it, nor the
// template; no line depends on the caller. Printed by the claims table, and by `dunstan template
// --tests-ci --gitlab-project` (and its MCP tool) for the reason it declared no count: the survey
// and the Action read GitHub and never see these.
export const GITLAB_TESTS_REMEDIES: Readonly<Record<string, Remedy>> = {
  record_not_found: line(
    `no job of that name in the head pipeline uploaded an artifacts archive holding that path. Publish the JUnit report from CI in the job's artifacts archive (artifacts:paths), then check that the record names the project's CI configuration file, the job's name, archive, and the file's path inside the archive (${GITLAB_PROFILE}).`,
  ),
  no_comparable_record_field: line(
    `this record's kind has nothing Dunstan can compare. Name a junit record that a job of the head pipeline uploaded in its artifacts archive (${GITLAB_PROFILE}); for a run that left no record in CI, declare {"kind": "local"}.`,
  ),
  local_run_not_in_record: line(
    `these counts are from a local run. Publish the JUnit report from CI in a job's artifacts archive, and declare it as a junit record once the head pipeline has finished (${GITLAB_PROFILE}).`,
  ),
  record_producer_changed_by_pr: line(
    'This merge request changes the CI configuration file that produced the test record, so the record is its own evidence. Land the CI configuration change separately, then declare the counts.',
  ),
  'source_unreadable:artifact': ({ hasToken }) =>
    hasToken
      ? `${ARCHIVE_UNREADABLE} Re-run the job to upload it again.`
      : `${ARCHIVE_UNREADABLE} Without a token GitLab serves the archive only where the project's pipelines are public: check again with GITLAB_TOKEN set to a token that can read the project, or re-run the job to upload it again.`,
};

// The remedy line for a reason in a context, or undefined when there is none.
export function remedyForReason(reason: string, context: RemedyContext): string | undefined {
  if (context.forge === 'gitlab') {
    const gitlab = GITLAB_TESTS_REMEDIES[reason];
    if (gitlab !== undefined) return gitlab(context);
  }
  const exact = REMEDIES[reason];
  if (exact !== undefined) return exact(context);
  const colon = reason.indexOf(':');
  return colon === -1 ? undefined : REMEDIES[`${reason.slice(0, colon)}:*`]?.(context);
}

// The remedy for one claim row, or undefined: only a tests row (`/tests/<i>/count` or `/failures`)
// that is unverifiable with one of TESTS_REMEDY_REASONS has one. A row that passes or fails gets
// none: a fail is a fact about the work, not a missing record.
export function remedyFor(claim: Claim, context: RemedyContext): string | undefined {
  if (claim.verdict !== 'unverifiable' || claim.reason === undefined) return undefined;
  if (!TESTS_REMEDY_REASONS.includes(claim.reason)) return undefined;
  if (!/^\/tests\/[0-9]+\/(?:count|failures)$/.test(claim.field)) return undefined;
  return remedyForReason(claim.reason, context);
}

// DRAFT 0.2.0 (D.15): the line under a scan row, `/scans/<i>/findings`, for each reason it can
// carry. Kept apart from REMEDIES, whose lines the survey mapping's digest covers, so no survey
// changes. Unlike a tests row, a scan row that fails gets a line too: the agent either declares
// the record's count or fixes the findings. A reason with no entry here takes REMEDIES' line.
const SARIF_UPLOAD =
  "Upload the scanner's SARIF file (--format sarif) as an artifact in CI, and name it in the block: its workflow, job, artifact and path";

export const SCAN_REMEDIES: Readonly<Record<string, Remedy>> = {
  count_mismatch: line(
    'the record holds another count: declare the count the record holds, or fix the findings and let CI scan the head again.',
  ),
  record_not_found: line(
    `no run of the named workflow at the head uploaded that artifact from that job. ${SARIF_UPLOAD}.`,
  ),
  local_run_not_in_record: line(`this count is from a local scan. ${SARIF_UPLOAD}.`),
  scan_tool_not_in_record: line(
    'the SARIF file holds no run of that tool: name the tool exactly as its SARIF names it (tool.driver.name), or name the artifact that holds its SARIF file.',
  ),
  no_comparable_record_field: line(
    `this record's kind has nothing Dunstan can compare. ${SARIF_UPLOAD}, as a sarif record; for a scan that left no file in CI, declare {"kind": "local"}.`,
  ),
  record_producer_changed_by_pr: line(
    'This pull request changes the workflow that produced the SARIF file, so the record is its own evidence. Land the workflow change separately, then declare the count.',
  ),
  record_ambiguous: line('Several runs at the head disagree on the count.'),
  'source_unreadable:artifact': ({ hasToken }) =>
    hasToken
      ? "the run uploaded the SARIF file, but it could not be read: it expired, was uploaded outside the latest attempt of the named job, the job had not completed, or the file is not SARIF 2.1.0 within the checker's limits. Re-run the job to upload it again, or check again once the job completes."
      : 'GitHub answers an artifact download only with a token (401 without one, even on a public repository). Check again with GITHUB_TOKEN set to a token that can read the repository, with actions: read.',
};

// The remedy for a scan row (DRAFT D.15) that does not pass, or undefined for any other row.
export function scanRemedyFor(claim: Claim, context: RemedyContext): string | undefined {
  if (claim.verdict === 'pass' || claim.reason === undefined) return undefined;
  if (!/^\/scans\/[0-9]+\/findings$/.test(claim.field)) return undefined;
  return SCAN_REMEDIES[claim.reason]?.(context) ?? remedyForReason(claim.reason, context);
}

// DRAFT 0.2.0 (D.17.9): the line under a verdict that came from session logs, for each reason it
// can carry that a person can act on. Kept apart from REMEDIES, whose lines the survey mapping's
// digest covers, so no survey changes. A `fail` (commit_not_in_pull_request) is decided, and the read
// reasons a session-log verdict reuses take no line here.
export const SESSION_LOG_REMEDIES: Readonly<Record<string, Remedy>> = {
  head_not_in_session_logs: line(
    'Give the log of the session that made the head commit, or add a dunstan-handback block to the report.',
  ),
};

// The remedy for one reason of a session-log verdict (D.17.9), or undefined.
export function sessionLogRemedyFor(reason: string, context: RemedyContext): string | undefined {
  return SESSION_LOG_REMEDIES[reason]?.(context);
}

// Every line in one context, keyed by reason: what the survey mapping's digest covers.
export function remedyTable(context: RemedyContext): Record<string, string> {
  return Object.fromEntries(Object.entries(REMEDIES).map(([reason, r]) => [reason, r(context)]));
}
