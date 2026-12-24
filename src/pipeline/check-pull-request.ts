// One check of one pull request: read the subject, read the report the caller names, extract the
// block, read the evidence the block needs, build the record. `dunstan check`, the GitHub Action and
// the MCP tool all run exactly this, so the same report and the same evidence give the same record
// from any of them. The readers are injectable so a test can stand a fixture's evidence in for
// GitHub. A caller that has read the pull request or the block already passes it in, and that read
// is not repeated before the evidence; nothing after it differs.
//
// The pull request is read once more after the evidence. The files, the closing references and the
// pull request's commits are read by its number, at whatever head it has when they run; the check
// runs, the test records, the deployments and the paths are read at a commit the first read or the
// block names. If the pull request moved in between, the check runs once more from a fresh read, and
// if it moves again no record is written (PullRequestMoved).

import { type PathAnswer, pathsToRead, readingBlock } from '../advisory/advise.js';
import { extractClaims } from '../advisory/extract.js';
import {
  citedWorkflowRunIds,
  summarizeWorkflowRun,
  type WorkflowJobSummary,
  type WorkflowRunCoverage,
} from '../advisory/workflow-runs.js';
import type { Evidence, SessionLogEntry } from '../check/types.js';
import {
  PullRequestMoved,
  type PullRequestRead,
  pullRequestMoves,
  type ReadEvidenceInput,
  type ReadPathObjectsInput,
  readEvidence,
  readPathObjects,
  readPullRequest,
  readWorkflowRunJobs,
} from '../evidence/github.js';
import { readGitLabEvidence, readMergeRequest } from '../evidence/gitlab.js';
import type { GitHubClient, GitLabClient } from '../evidence/http.js';
import type { Report } from '../evidence/report.js';
import {
  type Assurance,
  buildRecord,
  type CheckerIdentity,
  type DunstanRecord,
  type Forge,
  type RecordBlock,
  recordBlock,
  recordReviewBlock,
  rerunCommands,
} from '../record/build.js';
import { sessionLogNeedsCommits } from '../sessionlog/observed.js';
import { extractHandbackBlock, extractReviewBlocks } from '../spec/extract.js';
import { sha256Hex } from '../spec/jcs.js';

export interface EvidenceReaders {
  // `record: false` is the read after the evidence, which is not a source.
  pullRequest: (
    repository: string,
    number: number,
    options?: { record?: boolean },
  ) => Promise<PullRequestRead>;
  evidence: (input: ReadEvidenceInput) => Promise<Evidence>;
  // The advisory's existence query (comparison 0.3.0). Called only with advisories on, and only
  // for paths the evidence leaves a file claim `differs:declared_not_changed`; never for the gate.
  pathObjects: (input: ReadPathObjectsInput) => Promise<PathAnswer[]>;
  // Jobs for explicitly cited workflow runs; used only by the advisory.
  workflowRunJobs?: (repository: string, runId: number) => Promise<WorkflowJobSummary[] | null>;
  // Forgets every source read so far, before the check runs once more from a fresh read.
  restart?: () => void;
}

export function githubReaders(client: GitHubClient): EvidenceReaders {
  return {
    pullRequest: (repository, number, options) =>
      readPullRequest(client, repository, number, options),
    evidence: (input) => readEvidence(client, input),
    pathObjects: (input) => readPathObjects(client, input),
    workflowRunJobs: (repository, runId) => readWorkflowRunJobs(client, repository, runId),
    restart: () => client.sources.clear(),
  };
}

// GitLab profile 0.1: a merge request read with its diffs, and the evidence the profile maps.
// The advisory's existence query is GitHub's only; `dunstan check` refuses --advisory on GitLab.
export function gitlabReaders(client: GitLabClient): EvidenceReaders {
  return {
    pullRequest: (project, iid, options) => readMergeRequest(client, project, iid, options),
    evidence: (input) => readGitLabEvidence(client, input),
    pathObjects: async () => {
      throw new Error('the advisory is not read from GitLab in this draft');
    },
    workflowRunJobs: async () => null,
    restart: () => client.sources.clear(),
  };
}

// Runs `collect` at one pull request: reads it (unless `first` is given), collects, and reads it
// again. If it moved, forgets what was read and runs once more from a fresh read; if it moves
// again, throws PullRequestMoved. `dunstan check`, the Action, the MCP tool and `dunstan rerun` all
// collect through this.
export async function atOnePullRequest<T>(
  readers: Pick<EvidenceReaders, 'pullRequest' | 'restart'>,
  repository: string,
  number: number,
  first: PullRequestRead | undefined,
  collect: (pr: PullRequestRead) => Promise<T>,
): Promise<T> {
  let pr = first ?? (await readers.pullRequest(repository, number));
  for (let run = 1; ; run++) {
    const collected = await collect(pr);
    const again = await readers.pullRequest(repository, number, { record: false });
    const moves = pullRequestMoves(pr, again);
    if (moves.length === 0) return collected;
    if (run === 2) throw new PullRequestMoved(repository, number, moves);
    readers.restart?.();
    pr = await readers.pullRequest(repository, number);
  }
}

export interface CheckPullRequestInput {
  readers: EvidenceReaders;
  repository: string;
  number: number;
  // The pull request, when the caller has read it already (the MCP tool reads it to name the record
  // file). Given, it is the first read: readers.pullRequest only reads the pull request again after
  // the evidence, and afresh if the check runs once more.
  pullRequest?: PullRequestRead;
  // Reads the report once the pull request is known. The invocation names it; it is never guessed.
  report: (pr: PullRequestRead) => Promise<Report>;
  // The block, when the caller has read it already (the MCP tool's block given as an object, read as
  // the content of a handback fence). Given, the report text is not searched for a fence.
  block?: RecordBlock;
  // Called once the pull request is read, before the report, and again after each fresh read when
  // the check runs once more; returns further check-run ids to exclude (the Action's own runs, spec
  // section 7.5).
  afterPullRequest?: (pr: PullRequestRead) => Promise<readonly number[]>;
  excludedCheckRunIds?: readonly number[];
  checker: CheckerIdentity;
  // The file name the record is written under, which the rerun commands name.
  recordFile: string;
  assurance?: Assurance;
  // Run the advisory extractor over the report (DRAFT 0.2.0, src/advisory/). Off by default. It
  // adds an advisory section and never changes the verdict or the claims.
  advisory?: boolean;
  // Also read each `junit` record's counts at the pull request's base commit (DRAFT 0.2.0, D.13).
  // Off by default. It adds a baseline evidence section and never changes the verdict or claims.
  baseTests?: boolean;
  // The consumer's test file patterns (DRAFT 0.2.0, D.14), already validated. Recorded as evidence
  // when given; they read nothing and decide no claim.
  testPaths?: readonly string[];
  // Also read the pull request's commit message bodies and record the trailers D.16 keeps (DRAFT
  // 0.2.0). Off by default; `dunstan check --trailers` only. Context: never a claim or a verdict.
  trailers?: boolean;
  // Read the check runs at the head whatever the block declares, and record the CI failures the
  // block does not declare (DRAFT 0.2.0, D.19). Off by default; `dunstan check --ci-failures` only.
  // A finding beside the verdict: never a claim row, and never part of the verdict.
  ciFailures?: boolean;
  // Session logs the consumer gave, already read by the extractor (DRAFT 0.2.0, D.17), in the order
  // given, and the arguments the record's online re-run command names for them. Recorded as
  // evidence; their observed claims never change the verdict or the claims. `dunstan check
  // --session-log` only.
  sessionLogs?: { entries: readonly SessionLogEntry[]; rerunArgs: readonly string[] };
  // Read a DRAFT block (`"dunstan": "0.2-draft"`, DRAFT 0.2.0, D.15), whose `scans` are compared
  // with the SARIF files CI published. Off by default: a DRAFT block is then invalid, as before.
  draftBlocks?: boolean;
  // GitLab profile 0.1: the subject is a GitLab merge request on this host, read with
  // gitlabReaders. Absent, it is a GitHub pull request and the record is written as before.
  forge?: Forge;
  // Read the dunstan-review blocks after a found handback block in the report text, and the commits
  // they declare (DRAFT 0.2.0, D.18). GitHub only. `dunstan check`, the Action and the MCP tool turn
  // it on. Off, nothing is read and the record is as before: the hosted Worker leaves it off, since
  // its route allowlist admits neither read and it validates with the 0.1 schemas only.
  reviewBlocks?: boolean;
}

export async function checkPullRequest(input: CheckPullRequestInput): Promise<DunstanRecord> {
  return atOnePullRequest(input.readers, input.repository, input.number, input.pullRequest, (pr) =>
    checkAt(input, pr),
  );
}

async function checkAt(input: CheckPullRequestInput, pr: PullRequestRead): Promise<DunstanRecord> {
  const repository = pr.repository;
  const ownRuns = (await input.afterPullRequest?.(pr)) ?? [];
  const report = await input.report(pr);

  // WHATWG UTF-8 decode: a leading BOM is removed and an invalid sequence becomes U+FFFD.
  const text = new TextDecoder('utf-8').decode(report.bytes);
  const block =
    input.block ??
    recordBlock(
      extractHandbackBlock(text, input.draftBlocks === true ? { draftBlocks: true } : {}),
    );
  const found = block.status === 'found' ? block.value : null;
  // DRAFT 0.2.0 (D.18): the review blocks after a found handback block in the report text, GitHub
  // only. A block the caller gave as an object has no report text around it, so none is read.
  const reviewBlocks =
    input.reviewBlocks === true &&
    input.block === undefined &&
    input.forge === undefined &&
    found !== null
      ? extractReviewBlocks(text).map(recordReviewBlock)
      : [];
  // The commits are read only when every review block is found: an invalid one breaks the chain
  // whatever git gives.
  const reviewFrom =
    found !== null && reviewBlocks.length > 0 && reviewBlocks.every((b) => b.status === 'found')
      ? found.headCommit
      : undefined;
  // The paths the review blocks list: of the agent's own changed files, only these are kept.
  const reviewPaths = [
    ...new Set(reviewBlocks.flatMap((b) => (b.status === 'found' ? b.value.filesChanged : []))),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const proposed = input.advisory === true ? extractClaims(text) : undefined;
  const citedRuns = input.advisory === true ? citedWorkflowRunIds(text, repository) : undefined;
  const evidence = await input.readers.evidence({
    repository,
    pullRequest: pr,
    block: proposed === undefined ? found : readingBlock(found, proposed, pr.evidence.headSha),
    excludedCheckRunIds: [...(input.excludedCheckRunIds ?? []), ...ownRuns],
    ...(input.baseTests === true ? { baseTests: true } : {}),
    ...(input.trailers === true ? { trailers: true } : {}),
    ...(input.ciFailures === true ? { ciFailures: true } : {}),
    ...(input.sessionLogs !== undefined &&
    sessionLogNeedsCommits(input.sessionLogs.entries, pr.evidence.headSha)
      ? { pullRequestCommits: true }
      : {}),
    ...(input.sessionLogs === undefined ? {} : { sessionLogs: true }),
    ...(reviewFrom === undefined ? {} : { reviewFrom, reviewPaths }),
  });
  if (input.testPaths !== undefined && input.testPaths.length > 0 && found !== null) {
    evidence.testPaths = { patterns: [...input.testPaths] };
  }
  if (input.sessionLogs !== undefined) {
    evidence.sessionLogs = input.sessionLogs.entries.map((e) => structuredClone(e));
  }
  // After the evidence, which decides which paths need asking. The answers go to the advisory
  // section, never into the evidence.
  const paths = proposed === undefined ? [] : pathsToRead(proposed, evidence, repository);
  const pathsAtHead =
    paths.length === 0
      ? []
      : await input.readers.pathObjects({ repository, headSha: pr.evidence.headSha, paths });
  const workflowRuns: WorkflowRunCoverage[] = [];
  for (const runId of citedRuns?.ids ?? []) {
    const jobs = await input.readers.workflowRunJobs?.(repository, runId);
    workflowRuns.push(
      jobs == null
        ? { runId, status: 'unreadable', reason: 'jobs_unreadable' }
        : summarizeWorkflowRun(runId, jobs),
    );
  }

  return buildRecord({
    checker: input.checker,
    report: { sha256: sha256Hex(report.bytes), source: report.source },
    block,
    repository,
    evidence,
    rerun: rerunCommands(input.recordFile, input.sessionLogs?.rerunArgs ?? []),
    ...(input.assurance === undefined ? {} : { assurance: input.assurance }),
    ...(proposed === undefined
      ? {}
      : {
          advisory: proposed,
          pathsAtHead,
          workflowRuns,
          workflowRunsTruncated: citedRuns?.truncated ?? false,
        }),
    ...(input.forge === undefined ? {} : { forge: input.forge }),
    ...(reviewBlocks.length === 0 ? {} : { reviewBlocks }),
    ...(input.ciFailures === true ? { ciFailures: true } : {}),
  });
}
