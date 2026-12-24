// Builds the record: an in-toto Statement v1 whose predicate is spec section 9. Every digest is
// SHA-256 over RFC 8785 bytes (section 10), computed with the src/spec helpers.

import {
  type AdvisorySection,
  advisoryDigest,
  advisorySection,
  type PathAnswer,
} from '../advisory/advise.js';
import type { ProposedClaim } from '../advisory/extract.js';
import type { WorkflowRunCoverage } from '../advisory/workflow-runs.js';
import {
  applyReviewChain,
  ciFailures as ciFailuresOf,
  type ReviewBlock,
  type ReviewBlockRecord,
  type ReviewChain,
  reviewChain,
  runChecks,
  verdictClaims,
} from '../check/index.js';
import type {
  Block,
  CiFailures,
  Claim,
  Evidence,
  ObservedClaim,
  SessionLogEntry,
  SessionLogVerdict,
  SourceComparison,
  Verdict,
} from '../check/types.js';
import {
  type ReaderClaim,
  type ReaderClaimInput,
  readReaderClaim,
} from '../retrieval/reader-claims.js';
import { sourceComparison, sourceComparisonDigest } from '../sessionlog/compare.js';
import { observedClaims, observedClaimsDigest } from '../sessionlog/observed.js';
import { sessionLogVerdict, sessionLogVerdictDigest } from '../sessionlog/verdict.js';
import {
  BLOCK_SUBJECT_NAME,
  DRAFT_BLOCK_VERSION,
  DRAFT_PREDICATE_TYPE,
  DRAFT_SPEC_VERSION,
  GITLAB_PREDICATE_TYPE,
  GITLAB_SPEC_VERSION,
  PREDICATE_TYPE,
  SESSION_LOG_SUBJECT_PREFIX,
  SPEC_VERSION,
  STATEMENT_TYPE,
} from '../spec/constants.js';
import type { ExtractResult, ReviewExtract } from '../spec/extract.js';
import { canonicalize, sha256Canonical } from '../spec/jcs.js';
import type { JsonValue } from '../spec/json.js';
import { type BlockStatus, claimsDigest, evidenceDigest, overallVerdict } from '../spec/record.js';

export interface CheckerIdentity {
  name: string;
  version: string;
  digest: { sha256: string };
}

export type ReportSourceKind = 'pr-body' | 'pr-comment' | 'file' | 'stdin' | 'api';

export interface ReportInfo {
  sha256: string;
  source: { kind: ReportSourceKind; locator: string };
}

export interface RecordBlockError {
  code: string;
  pointer?: string;
  keyword?: string;
}

export type RecordBlock =
  | { status: 'found'; sha256: string; value: Block }
  | { status: 'missing'; reason: 'block_missing'; sha256: null; value: null }
  | { status: 'ambiguous'; reason: 'block_ambiguous'; count: number; sha256: null; value: null }
  | {
      status: 'invalid';
      reason: 'block_invalid';
      errors: RecordBlockError[];
      sha256: null;
      value: null;
    };

export type Assurance =
  | { status: 'unsigned'; issuer: 'self-generated' }
  | { status: 'signed'; issuer: string; keyFingerprint: string };

// GitLab profile 0.1: the forge a GitLab record's evidence was read from. A record without it
// is a GitHub record, as every record written before the profile is.
export interface Forge {
  kind: 'gitlab';
  host: string;
}

export interface RecordSubject {
  repository: string;
  pullRequest: number;
  headSha: string;
  mergeSha: string | null;
  // GitLab profile 0.1 only. Never present in a GitHub record.
  forge?: Forge;
}

export interface Predicate {
  spec: string;
  checker: CheckerIdentity;
  report: ReportInfo;
  block: RecordBlock;
  subject: RecordSubject;
  evidence: Evidence;
  claims: Claim[];
  verdict: Verdict;
  // DRAFT 0.2.0 only. Reader claims do not enter `verdict`.
  readerClaims?: ReaderClaim[];
  // DRAFT 0.2.0 only. Advisories never enter `verdict` or `claims`.
  advisory?: AdvisorySection;
  // DRAFT 0.2.0 only (D.17). Claims observed in session logs never enter `claims`, and enter
  // `verdict` only through `sessionLogVerdict`.
  observedClaims?: ObservedClaim[];
  // DRAFT 0.2.0 only (D.17.9). With no block and a log an adapter read, the verdict from the logs;
  // `verdict` equals its verdict.
  sessionLogVerdict?: SessionLogVerdict;
  // DRAFT 0.2.0 only (D.17.8). Where a found block and the session logs differ: context, never a
  // verdict, and never part of `verdict`, `claims` or `observedClaims`.
  sourceComparison?: SourceComparison[];
  // DRAFT 0.2.0 only (D.18). The review blocks after a found block and whether they chain to the
  // pull request's head: the reviewer's or the operator's claims, never claim rows.
  reviewChain?: ReviewChain;
  // DRAFT 0.2.0 only (D.19). The CI failures at the head and whether the block declares them: a
  // finding beside the verdict, never part of `verdict` or `claims`.
  ciFailures?: CiFailures;
  digests: {
    claims: string;
    evidence: string;
    readerClaims?: string;
    advisory?: string;
    observedClaims?: string;
    sessionLogVerdict?: string;
    sourceComparison?: string;
    reviewChain?: string;
    ciFailures?: string;
  };
  rerun: { offline: string; online: string };
  assurance: Assurance;
}

export interface StatementSubject {
  name: string;
  digest: Record<string, string>;
}

export interface DunstanRecord {
  _type: string;
  subject: StatementSubject[];
  predicateType: string;
  predicate: Predicate;
}

// The record's block member (spec section 9.4). Error messages are diagnostics and are not recorded.
export function recordBlock(extract: ExtractResult): RecordBlock {
  switch (extract.status) {
    case 'found':
      return { status: 'found', sha256: extract.sha256, value: extract.value as unknown as Block };
    case 'missing':
      return { status: 'missing', reason: 'block_missing', sha256: null, value: null };
    case 'ambiguous':
      return {
        status: 'ambiguous',
        reason: 'block_ambiguous',
        count: extract.count,
        sha256: null,
        value: null,
      };
    case 'invalid':
      return {
        status: 'invalid',
        reason: 'block_invalid',
        errors: extract.errors.map((e) => {
          const error: RecordBlockError = { code: e.code };
          if (e.pointer !== undefined) error.pointer = e.pointer;
          if (e.keyword !== undefined) error.keyword = e.keyword;
          return error;
        }),
        sha256: null,
        value: null,
      };
  }
}

// Whether the record's block is a found DRAFT block (DRAFT 0.2.0, D.15).
export function isDraftBlock(block: RecordBlock): boolean {
  return block.status === 'found' && block.value.dunstan === DRAFT_BLOCK_VERSION;
}

// A checker that is not given a found block produces no rows (spec section 7.1). A review chain
// (DRAFT 0.2.0, D.18) changes the rows only when it holds, as applyReviewChain says.
export function claimsFor(
  block: RecordBlock,
  evidence: Evidence,
  repository: string,
  chain?: ReviewChain,
): Claim[] {
  if (block.status !== 'found') return [];
  const claims = runChecks(block.value, evidence, repository);
  return chain === undefined ? claims : applyReviewChain(claims, chain);
}

// The record's entry for one review block (D.18). Error messages are diagnostics and are not
// recorded, as for the handback block.
export function recordReviewBlock(extract: ReviewExtract): ReviewBlockRecord {
  if (extract.status === 'found') {
    return {
      status: 'found',
      sha256: extract.sha256,
      value: extract.value as unknown as ReviewBlock,
    };
  }
  return {
    status: 'invalid',
    reason: 'review_block_invalid',
    errors: extract.errors.map((e) => {
      const error: RecordBlockError = { code: e.code };
      if (e.pointer !== undefined) error.pointer = e.pointer;
      if (e.keyword !== undefined) error.keyword = e.keyword;
      return error;
    }),
    sha256: null,
    value: null,
  };
}

// D.18: the chain of a found block and at least one review block; otherwise none.
export function reviewChainFor(
  block: RecordBlock,
  reviewBlocks: readonly ReviewBlockRecord[] | undefined,
  evidence: Evidence,
): ReviewChain | undefined {
  if (block.status !== 'found' || reviewBlocks === undefined || reviewBlocks.length === 0) {
    return undefined;
  }
  return reviewChain(block.value, reviewBlocks, evidence);
}

export function reviewChainDigest(chain: ReviewChain): string {
  return sha256Canonical(chain as unknown as JsonValue);
}

// The head, the block when one is found, and (DRAFT 0.2.0, D.17) each session log, in the order
// given, by the SHA-256 of its bytes as read.
export function statementSubjects(
  block: RecordBlock,
  subject: RecordSubject,
  sessionLogs?: readonly SessionLogEntry[],
): StatementSubject[] {
  const subjects: StatementSubject[] = [
    {
      name: `git+https://${subject.forge?.host ?? 'github.com'}/${subject.repository}@${subject.headSha}`,
      digest: { gitCommit: subject.headSha },
    },
  ];
  if (block.status === 'found') {
    subjects.push({ name: BLOCK_SUBJECT_NAME, digest: { sha256: block.sha256 } });
  }
  for (const log of sessionLogs ?? []) {
    subjects.push({
      name: `${SESSION_LOG_SUBJECT_PREFIX}${log.sessionId}`,
      digest: { sha256: log.sha256 },
    });
  }
  return subjects;
}

// `online` names the re-run's further arguments, when the check had any (DRAFT 0.2.0, D.17: the
// session logs and whether a root was given).
export function rerunCommands(
  recordFile: string,
  onlineArgs: readonly string[] = [],
): { offline: string; online: string } {
  return {
    offline: `dunstan verify ${recordFile}`,
    online: ['dunstan rerun', recordFile, ...onlineArgs].join(' '),
  };
}

export interface BuildInput {
  checker: CheckerIdentity;
  report: ReportInfo;
  block: RecordBlock;
  repository: string;
  evidence: Evidence;
  rerun: { offline: string; online: string };
  assurance?: Assurance;
  // Typed claims a reader extracted from the report. Given, the record is written to DRAFT 0.2.0;
  // absent, it is a 0.1 record exactly as before.
  readerClaims?: ReaderClaimInput[];
  // Claims the advisory extractor proposed from the report (src/advisory/). Given, even empty, the
  // record is written to DRAFT 0.2.0 with an advisory section; the verdict and claims are the same.
  advisory?: readonly ProposedClaim[];
  // What the existence query answered for those claims' `pathsToRead` (comparison 0.3.0). A path
  // with no answer here is recorded unreadable. Never evidence: it is recorded in the advisory
  // section, so `digests.evidence` and `digests.claims` are the same with or without it.
  pathsAtHead?: readonly PathAnswer[];
  workflowRuns?: readonly WorkflowRunCoverage[];
  workflowRunsTruncated?: boolean;
  // GitLab profile 0.1: given, the record is of a GitLab merge request and is written to the
  // profile; absent, it is a GitHub record exactly as before.
  forge?: Forge;
  // DRAFT 0.2.0 (D.18): the review blocks found after the handback block, in report order. With a
  // found block and at least one, the record is DRAFT 0.2.0 with a reviewChain member; absent or
  // empty, the record is exactly as before.
  reviewBlocks?: readonly ReviewBlockRecord[];
  // DRAFT 0.2.0 (D.19): record the CI failures the block does not declare. With a found block the
  // record is DRAFT 0.2.0 with a ciFailures member; absent or false, the record is exactly as before.
  ciFailures?: boolean;
}

// D.19: the finding of a found block, recomputed by offline verify from the same two inputs.
export function ciFailuresFor(block: RecordBlock, evidence: Evidence): CiFailures | undefined {
  return block.status === 'found' ? ciFailuresOf(block.value, evidence) : undefined;
}

export function ciFailuresDigest(finding: CiFailures): string {
  return sha256Canonical(finding as unknown as JsonValue);
}

export function readerClaimsDigest(readerClaims: readonly ReaderClaim[]): string {
  return sha256Canonical(readerClaims as unknown as JsonValue);
}

export function buildRecord(input: BuildInput): DunstanRecord {
  const { evidence, block, repository } = input;
  const pr = evidence.pullRequest;
  // The subject is always read, never taken from the block (spec section 6).
  const subject: RecordSubject = {
    repository,
    pullRequest: pr.number,
    headSha: pr.headSha,
    mergeSha: pr.mergeSha,
  };
  if (input.forge !== undefined) subject.forge = { kind: input.forge.kind, host: input.forge.host };
  const chain = reviewChainFor(block, input.reviewBlocks, evidence);
  const ciFinding = input.ciFailures === true ? ciFailuresFor(block, evidence) : undefined;
  const claims = claimsFor(block, evidence, repository, chain);
  const readerClaims = input.readerClaims?.map((c) => readReaderClaim(c, evidence, repository));
  const advisory =
    input.advisory === undefined
      ? undefined
      : advisorySection(
          input.advisory,
          evidence,
          repository,
          input.pathsAtHead ?? [],
          input.workflowRuns ?? [],
          input.workflowRunsTruncated ?? false,
        );
  const record: DunstanRecord = {
    _type: STATEMENT_TYPE,
    subject: statementSubjects(block, subject, evidence.sessionLogs),
    predicateType: PREDICATE_TYPE,
    predicate: {
      spec: SPEC_VERSION,
      checker: input.checker,
      report: input.report,
      block,
      subject,
      evidence,
      claims,
      verdict: overallVerdict(block.status as BlockStatus, verdictClaims(claims)),
      digests: {
        claims: claimsDigest(claims as unknown as JsonValue),
        evidence: evidenceDigest(evidence as unknown as JsonValue),
      },
      rerun: input.rerun,
      assurance: input.assurance ?? { status: 'unsigned', issuer: 'self-generated' },
    },
  };
  // A DRAFT block (D.15) and the scan records it names are DRAFT 0.2.0.
  const scans = isDraftBlock(block) || evidence.scanRecords !== undefined;
  // A baseline (D.13), test paths (D.14), commit trailers (D.16) and session logs with the commits
  // their observed claims read (D.17) are DRAFT 0.2.0 evidence.
  const draftEvidence =
    evidence.baseline !== undefined ||
    evidence.testPaths !== undefined ||
    evidence.trailers !== undefined ||
    evidence.sessionLogs !== undefined ||
    evidence.pullRequestCommits !== undefined ||
    evidence.reviewCommits !== undefined ||
    evidence.agentFiles !== undefined ||
    chain !== undefined ||
    ciFinding !== undefined;
  if (input.forge !== undefined) {
    // The GitLab profile carries no reader claims, advisories, baseline or scans in this draft.
    if (readerClaims !== undefined || advisory !== undefined || draftEvidence || scans) {
      throw new Error(
        'a GitLab record carries no reader claims, advisories, baseline, test paths, trailers, session logs, review blocks, CI failures or scans in this draft',
      );
    }
    record.predicateType = GITLAB_PREDICATE_TYPE;
    record.predicate.spec = GITLAB_SPEC_VERSION;
  }
  // A record that holds DRAFT evidence is a DRAFT record; so is one whose block is a DRAFT block
  // (D.15), and one with review blocks (D.18).
  if (readerClaims !== undefined || advisory !== undefined || draftEvidence || scans) {
    record.predicateType = DRAFT_PREDICATE_TYPE;
    record.predicate.spec = DRAFT_SPEC_VERSION;
  }
  if (readerClaims !== undefined) {
    record.predicate.readerClaims = readerClaims;
    record.predicate.digests.readerClaims = readerClaimsDigest(readerClaims);
  }
  if (advisory !== undefined) {
    record.predicate.advisory = advisory;
    record.predicate.digests.advisory = advisoryDigest(advisory);
  }
  // D.17: computed from the evidence after the verdict, and read by it only as D.17.9 gives.
  if (evidence.sessionLogs !== undefined) {
    const observed = observedClaims(evidence);
    record.predicate.observedClaims = observed;
    record.predicate.digests.observedClaims = observedClaimsDigest(observed);
    // D.17.9: no block, and a log an adapter read: the verdict is the logs'. Otherwise nothing is
    // added and the verdict is the block's, as before.
    const fromLogs = sessionLogVerdict(block.status, evidence, observed);
    if (fromLogs !== undefined) {
      record.predicate.sessionLogVerdict = fromLogs;
      record.predicate.digests.sessionLogVerdict = sessionLogVerdictDigest(fromLogs);
      record.predicate.verdict = fromLogs.verdict;
    }
  }
  // D.17.8: the found block compared with the session logs, as context. Computed after the verdict,
  // and never read by it.
  const compared = sourceComparison(block.status === 'found' ? block.value : null, evidence);
  if (compared !== undefined) {
    record.predicate.sourceComparison = compared;
    record.predicate.digests.sourceComparison = sourceComparisonDigest(compared);
  }
  // D.18: the review blocks, as their writers' claims, and whether they chain.
  if (chain !== undefined) {
    record.predicate.reviewChain = chain;
    record.predicate.digests.reviewChain = reviewChainDigest(chain);
  }
  // D.19: the CI failures the block does not declare, worked out after the verdict and never read
  // by it.
  if (ciFinding !== undefined) {
    record.predicate.ciFailures = ciFinding;
    record.predicate.digests.ciFailures = ciFailuresDigest(ciFinding);
  }
  return record;
}

// An unsigned record is written pretty-printed; a signed one as exactly its JCS bytes (section 11).
export function serializeRecord(record: DunstanRecord): string {
  return record.predicate.assurance.status === 'signed'
    ? canonicalize(record as unknown as JsonValue)
    : `${JSON.stringify(record, null, 2)}\n`;
}
