// The shapes the checks read and write: a found block (spec section 4), the evidence snapshot (section
// 6, record-0.1.schema.json#/$defs/evidence) and a claim row (section 7.1). The schemas are what
// validate these values; the types here only name them for the compiler.

export type Verdict = 'pass' | 'fail' | 'unverifiable';

export type SourceKind =
  | 'pull_request'
  | 'pull_request_files'
  | 'pull_request_commits'
  | 'closing_references'
  | 'repository'
  | 'issue'
  | 'commit'
  | 'compare'
  | 'check_runs'
  | 'workflow_runs'
  | 'artifact'
  | 'deployments';

export interface JunitRecord {
  kind: 'junit';
  workflow: string;
  job: string;
  artifact: string;
  path: string;
}

// A run that left no record in CI (spec 0.1.9): exactly this member. Its rows are unverifiable with
// local_run_not_in_record.
export interface LocalRecord {
  kind: 'local';
}

export interface OtherRecord {
  kind: string;
  [member: string]: unknown;
}

export interface TestRun {
  command: string;
  count: number;
  failures?: number;
  record: JunitRecord | LocalRecord | OtherRecord;
}

export type Reference =
  | { issue: string; relation: 'closes' | 'cites' }
  | { commit: string; relation: 'cites' };

// DRAFT 0.2.0 only (D.15): a SARIF 2.1.0 file a CI run published, named as a `junit` record is.
export interface SarifRecord {
  kind: 'sarif';
  workflow: string;
  job: string;
  artifact: string;
  path: string;
}

// DRAFT 0.2.0 only (D.15): the number of findings the agent says `tool` reports at the head.
export interface ScanClaim {
  tool: string;
  findings: number;
  record: SarifRecord | LocalRecord | OtherRecord;
}

export interface Block {
  // "0.1", or "0.2-draft" for a DRAFT block (D.15), which a checker reads only when asked to.
  dunstan: string;
  headCommit: string;
  filesChanged: string[];
  tests?: TestRun[];
  checks?: { total?: number; allSucceeded?: boolean; noneFailed?: boolean };
  references?: Reference[];
  mergedAt?: string;
  deployedAt?: { at: string; environment: string };
  // DRAFT 0.2.0 only (D.15). A 0.1 block with it is invalid.
  scans?: ScanClaim[];
}

// A section the checker could not use (spec section 6, "Read status").
export type Unread =
  | { status: 'unreadable'; source: SourceKind }
  | { status: 'unpopulated'; field: string };

export interface PullRequestEvidence {
  status: 'ok';
  number: number;
  state: 'open' | 'closed';
  merged: boolean;
  mergedAt: string | null;
  headSha: string;
  mergeSha: string | null;
  changedFiles: number;
}

export interface FileEntry {
  path: string;
  status: 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged';
  previousPath?: string;
}

export type FilesEvidence = { status: 'ok'; complete: boolean; entries: FileEntry[] } | Unread;

export type ClosingReferencesEvidence = { status: 'ok'; issues: string[] } | Unread;

export type ReferenceEvidence =
  // `resolvedAs`: the owner/repo#N GitHub answered the read with, when it is not `ref` (an issue
  // transferred to another repository; spec 0.1.3).
  | { kind: 'issue'; ref: string; status: 'ok'; exists: boolean; resolvedAs?: string }
  | { kind: 'commit'; ref: string; status: 'ok'; exists: boolean; reachableFromHead: boolean }
  | ({ kind: 'issue' | 'commit'; ref: string } & Unread);

// Spec 0.1.4: who closed a `closes` target, as GitHub records it on a ClosedEvent: a pull request
// (owner/repo#N), a commit, or anything else (a project). Null when the event records no closer.
export type Closer =
  | { kind: 'pull_request'; ref: string }
  | { kind: 'commit'; oid: string }
  | { kind: 'other' };

export interface CloseEvent {
  at: string;
  closer: Closer | null;
}

// One `closes` target's close events, read under the identity it resolves to (`resolvedAs`, or
// `ref` itself): what it is, its state, and every ClosedEvent in the order GitHub lists them.
export type CloseTargetEvidence =
  | {
      ref: string;
      status: 'ok';
      type: 'issue' | 'pull_request';
      state: 'open' | 'closed' | 'merged';
      events: CloseEvent[];
    }
  | ({ ref: string } & Unread);

// The pull request's side of a close: its base branch, its repository's default branch (null when
// it has none) and every commit it holds. The merge commit is `pullRequest.mergeSha`.
export type CloseBaseEvidence =
  | { status: 'ok'; baseRef: string; defaultBranch: string | null; commits: string[] }
  | Unread;

export interface CloseEventsEvidence {
  pullRequest: CloseBaseEvidence;
  targets: CloseTargetEvidence[];
}

// `checkSuiteId` and `appSlug` (spec 0.1.4, amended 2026-10-12) are the run's check suite and the
// app that created it, as the API names them; a record written before then has neither.
// `workflowPath`, `workflowRunId` and `runAttempt` (amended 2026-10-13) are the workflow run whose
// check suite it is, as the workflow runs at the head list it; a run of no workflow, or one in a
// record written before then, has none of the three. `workflowName` (spec 0.1.5) is that workflow
// run's `name`, as the same listing gives it; a run whose listing gives none, or one in a record
// written before 0.1.5, has none. No 0.1 check reads it.
export interface CheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  checkSuiteId?: number;
  appSlug?: string;
  workflowPath?: string;
  workflowName?: string;
  workflowRunId?: number;
  runAttempt?: number;
}

export type CheckRunsEvidence =
  | { status: 'ok'; commit: string; excludedIds: number[]; runs: CheckRun[] }
  | Unread;

// `skipped` (spec 0.1.14) is the run's test cases with a `skipped` child. A record written before
// 0.1.14 has none, and its count rows are decided on `executed` alone, as they were.
export interface TestRecordRun {
  runId: number;
  runAttempt: number;
  executed: number;
  skipped?: number;
  failed: number;
}

export type TestRecordEvidence =
  | { record: JunitRecord; status: 'ok'; runs: TestRecordRun[] }
  | ({ record: JunitRecord } & Unread);

// A candidate run's counts with its skipped test cases always read: the 0.1 reader's, and a
// baseline's (DRAFT 0.2.0, D.13).
export interface CountedRun extends TestRecordRun {
  skipped: number;
}

export type CountedRuns = { status: 'ok'; runs: CountedRun[] } | Unread;

// DRAFT 0.2.0 only (D.13): each declared `junit` record's counts at the head and at the pull
// request's base commit, read as section 7.5 reads candidate runs. Context only: no claim row
// reads it, and a 0.1 record never carries it.
export interface BaselineEvidence {
  // The pull request's `base.sha` as the first read of it gave, or null if it gave none.
  baseSha: string | null;
  testRecords: { record: JunitRecord; head: CountedRuns; base: CountedRuns }[];
}

// DRAFT 0.2.0 only (D.15): one SARIF `run` in a file, as a checker reads it: the driver's name and
// version, and the results that have no accepted suppression, counted in total, per level and per
// rule id. Nothing else in the file is read.
export interface ScanLevels {
  error: number;
  warning: number;
  note: number;
  none: number;
}

export interface ScanTool {
  name: string;
  version: string | null;
  findings: number;
  byLevel: ScanLevels;
  // In code-unit order of ruleId, a result with no ruleId first as null.
  ruleIds: { ruleId: string | null; count: number }[];
}

// One candidate run's SARIF file: one entry per SARIF `run`, in file order.
export interface ScanRun {
  runId: number;
  runAttempt: number;
  tools: ScanTool[];
}

export type ScanRecordEvidence =
  | { record: SarifRecord; status: 'ok'; runs: ScanRun[] }
  | ({ record: SarifRecord } & Unread);

export type DeploymentRelation = 'head' | 'merge' | 'descendant' | 'unrelated' | 'unknown';

export interface Deployment {
  id: number;
  sha: string;
  relation: DeploymentRelation;
  successAt: string | null;
}

export type DeploymentsEvidence =
  | { environment: string; status: 'ok'; deployments: Deployment[] }
  | ({ environment: string } & Unread);

export interface Source {
  kind: SourceKind;
  locator: string;
  sha256: string;
  etag?: string;
  readAt: string;
  error?: string;
}

// DRAFT 0.2.0 only (spec/claim-format.md, "DRAFT 0.2.0", and record-0.2-draft.schema.json): the
// record items a reader claim can be about that 0.1 evidence does not already list. Changed files
// and check runs come from the 0.1 sections. A 0.1 record never carries this section.
export type ItemsSourceKind = 'pull_request_commits' | 'timeline' | 'artifact';

export type ItemsUnread =
  | { status: 'unreadable'; source: ItemsSourceKind }
  | { status: 'unpopulated'; field: string };

export interface CommitItem {
  sha: string;
  // The first line of the commit message: metadata, like a file path, never file contents.
  headline: string;
}

export interface TimelineItem {
  id: string;
  event: string;
  // The issue (owner/repo#N) or commit (40 hex) the event points to, if any.
  ref?: string;
  // One short metadata value the event carries: a label name, a review state.
  detail?: string;
}

export type TestOutcome = 'passed' | 'failed' | 'skipped';

export interface TestItem {
  name: string;
  classname?: string;
  outcome: TestOutcome;
}

export interface ItemsEvidence {
  commits: { status: 'ok'; entries: CommitItem[] } | ItemsUnread;
  timeline: { status: 'ok'; entries: TimelineItem[] } | ItemsUnread;
  tests: { status: 'ok'; entries: TestItem[] } | ItemsUnread;
}

// DRAFT 0.2.0 only (D.16): the trailers a commit message's body declares, three keys only, as the
// commit wrote them. Context: no claim row reads them, and nothing a trailer names is fetched.
export type TrailerKey = 'Agent-Logs-Url' | 'Co-Authored-By' | 'Assisted-by';

export interface Trailer {
  key: TrailerKey;
  // As written, unfolded and trimmed; at most 500 characters (code points).
  value: string;
  // An Agent-Logs-Url whose value is not an absolute https URL, or was cut.
  note?: 'not a link';
}

export interface CommitTrailers {
  commit: string;
  // The kept trailers, in message order: at least one, at most 20.
  trailers: Trailer[];
  // What the limits left out: trailers of the three keys past the 20th, and characters cut.
  leftOut: { trailers: number; characters: number };
}

export type TrailersEvidence =
  // Each commit of the pull request that has a kept trailer, in the order GitHub lists them.
  | { status: 'ok'; commits: CommitTrailers[] }
  | {
      status: 'unreadable';
      source: 'pull_request_commits';
      // A page that failed or answered in another shape, or a list short of GitHub's count.
      reason: 'read_failed' | 'commits_short_of_total';
    };

export interface Evidence {
  pullRequest: PullRequestEvidence;
  files?: FilesEvidence;
  closingReferences?: ClosingReferencesEvidence;
  references?: ReferenceEvidence[];
  closeEvents?: CloseEventsEvidence;
  checkRuns?: CheckRunsEvidence;
  testRecords?: TestRecordEvidence[];
  deployments?: DeploymentsEvidence[];
  items?: ItemsEvidence;
  baseline?: BaselineEvidence;
  // DRAFT 0.2.0 only (D.14): the test file patterns the consumer gave the checker. Never read from
  // the repository; no claim row reads them.
  testPaths?: { patterns: string[] };
  // DRAFT 0.2.0 only (D.15): per distinct `sarif` record a DRAFT block's `scans` names, its
  // candidate runs at the head. Read only for a DRAFT block.
  scanRecords?: ScanRecordEvidence[];
  // DRAFT 0.2.0 only (D.16): the commits' declared trailers, read only when the consumer asks.
  // Never evidence for a claim row: no row reads them.
  trailers?: TrailersEvidence;
  // DRAFT 0.2.0 only (D.17): one entry per session log the consumer gave, in the order given. Only
  // the tool events a rule read, never a prompt, a response, a command string, an absolute path or
  // a hash value. No claim row reads it; observed claims are recomputed from it.
  sessionLogs?: SessionLogEntry[];
  // DRAFT 0.2.0 only (D.17): the pull request's commits, read as the close rows read them, only
  // when a session log names a 40-hex commit that is not the head.
  pullRequestCommits?: CloseBaseEvidence;
  // DRAFT 0.2.0 only (D.18): the commits from the handback block's head to the pull request's head,
  // read only when a review block is found. No claim row reads it except as D.18's chain gives.
  reviewCommits?: ReviewCommitsEvidence;
  // DRAFT 0.2.0 only (D.18): the agent's own changed files, from the comparison of the pull
  // request's base with the handback block's head, read beside `reviewCommits`. Only the chain rule
  // reads it: a path the agent changed is never declared by review.
  agentFiles?: AgentFilesEvidence;
  sources: Source[];
}

// DRAFT 0.2.0 only (D.18): the agent's own comparison, `base...head`, where `base` is the pull
// request's `base.sha` and `head` the handback block's head. The record keeps the smallest part of
// it the chain rule needs: whether the file list was read in full (`complete`: false when GitHub
// gives no `files` list, or lists 300, its limit), and which of the paths the found review blocks
// list are among the agent's changed files (a renamed file under both its names), in code-unit
// order. Never the other paths, a patch or a message.
export type AgentFilesEvidence =
  | {
      status: 'ok';
      base: string;
      head: string;
      complete: boolean;
      listedByReview: string[];
    }
  | { status: 'unreadable'; source: 'compare' }
  | { status: 'unpopulated'; field: 'base.sha' };

// DRAFT 0.2.0 only (D.18): one commit of the comparison from the handback block's head to the pull
// request's head: its parents, and for a pull request commit that is not a merge of the base, the
// paths it changes as GitHub's commit API lists them (a renamed file under its new path), in
// code-unit order, and whether that list was read in full.
export interface ReviewCommit {
  sha: string;
  parents: string[];
  files?: string[];
  filesComplete?: boolean;
}

export type ReviewCommitsEvidence =
  | {
      status: 'ok';
      from: string;
      to: string;
      // GitHub's status of the comparison from...to: `ahead` when `from` is an ancestor of `to`.
      comparison: 'ahead' | 'behind' | 'identical' | 'diverged';
      // false when the comparison lists fewer commits than the total GitHub gives for it.
      complete: boolean;
      // The pull request's commits, read in full (section 7.4), in code-unit order.
      pullRequestCommits: string[];
      // The comparison's commits in the order GitHub lists them, oldest first.
      commits: ReviewCommit[];
    }
  | { status: 'unreadable'; source: 'compare' | 'pull_request_commits' | 'commit' };

// DRAFT 0.2.0 only (D.17): a session log, as the record keeps it.
export type CommandClass = 'test' | 'build' | 'lint' | 'unclassified';

export interface SessionLogPath {
  // The path relative to the repository root, or null for a path the root does not map.
  repoPath: string | null;
  // Whether the log gave a hash for the path. The hash itself is never recorded.
  hashGiven: boolean;
}

export interface SessionLogEvent {
  eventId: string | null;
  event: 'preToolUse' | 'postToolUse';
  toolName: string | null;
  toolUseId: string | null;
  // A shell event: the command's class and the id of the pattern that matched it, never the command.
  class?: CommandClass;
  pattern?: string;
  // A write event: the paths it wrote.
  paths?: SessionLogPath[];
  // A write: the event is its postToolUse. A shell command: a postToolUse of its id exists.
  completed: boolean;
}

export interface SessionLogEntry {
  sessionId: string;
  parentSessionId: string | null;
  // SHA-256 over the log file's bytes as read.
  sha256: string;
  // Harness, agent and model names, as the log gives them.
  provider: { harness: string | null; agent: string | null; models: string[] };
  adapter: { name: string; version: string } | null;
  rules: { version: string; sha256: string };
  events: SessionLogEvent[];
  // Each affectedEntities gitCommit: 40 or 64 lowercase hex as given, null for any other form.
  commits: (string | null)[];
  counts: {
    events: Record<string, number>;
    unmappedPaths: number;
    unclassifiedCommands: number;
    unsupportedEvents: number;
    notCompletedWrites: number;
  };
}

export type ObservedKind = 'file_written' | 'command_run' | 'commit_produced';

// DRAFT 0.2.0 only (D.17): a claim observed in a session log. `fail` only for a commit_produced a
// fully read commit list lacks (D.17.9). Never a claim row; part of the record's verdict only through
// `sessionLogVerdict`, when the block is missing.
export interface ObservedClaim {
  id: string;
  kind: ObservedKind;
  sessionId: string;
  eventId: string | null;
  value: string | null;
  verdict: 'pass' | 'fail' | 'unverifiable';
  reason?: string;
}

// DRAFT 0.2.0 only (D.17.9): the verdict of a pull request with session logs and no block, from the
// logs an adapter read. `reasons` is sorted and de-duplicated, and empty on `pass`.
export interface SessionLogVerdict {
  verdict: 'pass' | 'fail' | 'unverifiable';
  reasons: string[];
}

export type SourceComparisonKind =
  | 'declared_not_written'
  | 'written_not_declared'
  | 'files_not_read'
  | 'tests_declared_no_test_command'
  | 'head_not_in_logs';

// DRAFT 0.2.0 only (D.17.8): where a found block and the session logs differ. Context, never a
// verdict: no entry enters the record's verdict, its claim rows or its observed claims.
export interface SourceComparison {
  kind: SourceComparisonKind;
  // The path, the reason for files_not_read, the block's head commit, or null for
  // tests_declared_no_test_command.
  value: string | null;
  sessionIds: string[];
}

// DRAFT 0.2.0 only (D.19): a CI failure at the declared head, and whether the block declares it. A
// counted check run (section 7.5) that completed with a conclusion outside the closed list of
// conclusions that do not fail, or a candidate run of a declared `junit` record with failed test
// cases. `declared`: the block declares `checks` (a check run), or the record's `tests` entry
// declares `failures` (a record); the claim rows settle those.
export type CiFailure =
  | { kind: 'check_run'; id: number; name: string; conclusion: string | null; declared: boolean }
  | { kind: 'test_record'; record: JunitRecord; runId: number; failed: number; declared: boolean };

// DRAFT 0.2.0 only (D.19): the finding `dunstan check --ci-failures` records beside the verdict and
// never in it. `reason` only on `unverifiable`. `countedCheckRuns` is null when the check runs could
// not be counted (unread or absent).
export interface CiFailures {
  state: 'not_declared' | 'unverifiable' | 'declared' | 'none';
  reason?: string;
  countedCheckRuns: number | null;
  failures: CiFailure[];
}

export type CheckName = 'head' | 'scope' | 'reference' | 'count' | 'time';

export interface Claim {
  id: string;
  check: CheckName;
  field: string;
  declared: unknown;
  observed: unknown;
  verdict: Verdict;
  reason?: string;
}
