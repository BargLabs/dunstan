// Offline verification of a record (spec section 12): recompute the claims and the verdict from
// block.value and evidence, recompute the three digests, check the subject digests, and compare every
// recomputed value with the recorded one byte for byte. Uses only the record; no network.

import { advisoryDigest, COMPARISON, compareAdvisory, pathsToRead } from '../advisory/advise.js';
import { EXTRACTOR } from '../advisory/grammar.js';
import { differsAccuracyFor, precisionFor } from '../advisory/precision.js';
import { verdictClaims } from '../check/index.js';
import type { Evidence } from '../check/types.js';
import { checkReaderClaim } from '../retrieval/reader-claims.js';
import { sourceComparison, sourceComparisonDigest } from '../sessionlog/compare.js';
import { RULES_ID } from '../sessionlog/extract.js';
import { observedClaims, observedClaimsDigest } from '../sessionlog/observed.js';
import { sessionLogVerdict, sessionLogVerdictDigest } from '../sessionlog/verdict.js';
import {
  DRAFT_PREDICATE_TYPE,
  GITLAB_DRAFT_PREDICATE_TYPE,
  GITLAB_PREDICATE_TYPE,
} from '../spec/constants.js';
import { canonicalize, sha256Canonical } from '../spec/jcs.js';
import type { JsonValue } from '../spec/json.js';
import { type BlockStatus, claimsDigest, evidenceDigest, overallVerdict } from '../spec/record.js';
import {
  type SchemaError,
  validateDraftRecord,
  validateGitlabRecord,
  validateRecord,
} from '../spec/schema.js';
import {
  ciFailuresDigest,
  ciFailuresFor,
  claimsFor,
  type DunstanRecord,
  readerClaimsDigest,
  reviewChainDigest,
  reviewChainFor,
  statementSubjects,
} from './build.js';
import { CHECKER_NAME, CHECKER_VERSION, checkerLabel } from './checker.js';

export interface VerifyProblem {
  // A JSON Pointer to the record member that differs or is invalid.
  member: string;
  message: string;
}

export interface VerifyResult {
  ok: boolean;
  problems: VerifyProblem[];
  record?: DunstanRecord;
}

function same(a: unknown, b: unknown): boolean {
  return canonicalize(a as JsonValue) === canonicalize(b as JsonValue);
}

function predicateTypeOf(value: unknown): unknown {
  return value !== null && typeof value === 'object'
    ? (value as { predicateType?: unknown }).predicateType
    : undefined;
}

function isDraft(value: unknown): boolean {
  return predicateTypeOf(value) === DRAFT_PREDICATE_TYPE;
}

// GitLab profile 0.1: a record of a GitLab merge request, or one written while the profile was a
// DRAFT. Its claims and digests are recomputed exactly as a GitHub record's are; only its schema and
// its subject entry's host differ.
export function isGitlabRecord(value: unknown): boolean {
  const type = predicateTypeOf(value);
  return type === GITLAB_PREDICATE_TYPE || type === GITLAB_DRAFT_PREDICATE_TYPE;
}

export function validateAnyRecord(value: unknown): SchemaError[] {
  if (isDraft(value)) return validateDraftRecord(value);
  if (isGitlabRecord(value)) return validateGitlabRecord(value);
  return validateRecord(value);
}

export function verifyRecord(value: unknown): VerifyResult {
  const draft = isDraft(value);
  const schemaErrors = validateAnyRecord(value);
  if (schemaErrors.length > 0) {
    return {
      ok: false,
      problems: schemaErrors.map((e) => ({
        member: e.pointer,
        message: `schema_violation (${e.keyword}): ${e.message}`,
      })),
    };
  }
  const record = value as DunstanRecord;
  const p = record.predicate;
  const problems: VerifyProblem[] = [];
  const differ = (member: string, recorded: unknown, recomputed: unknown) => {
    if (!same(recorded, recomputed)) {
      problems.push({
        member,
        message: `recorded ${canonicalize(recorded as JsonValue)}, recomputed ${canonicalize(recomputed as JsonValue)}`,
      });
    }
  };

  // The recomputation is this checker's; a record written by another checker version is re-run with
  // that version (its rerun.offline command), not with this one.
  if (p.checker.name !== CHECKER_NAME || p.checker.version !== CHECKER_VERSION) {
    // Both come from the record, and people paste the command into a shell: a plain version only.
    const hint =
      p.checker.name === CHECKER_NAME && /^\d+\.\d+\.\d+$/.test(p.checker.version)
        ? `. To verify it, run: npx ${CHECKER_NAME}@${p.checker.version} verify <record.json>`
        : '';
    problems.push({
      member: '/predicate/checker',
      message: `record was written by ${checkerLabel(p.checker)}; this is ${CHECKER_NAME} ${CHECKER_VERSION}${hint}`,
    });
    return { ok: false, problems, record };
  }

  if (p.block.status === 'found') {
    differ(
      '/predicate/block/sha256',
      p.block.sha256,
      sha256Canonical(p.block.value as unknown as JsonValue),
    );
  }

  const evidence: Evidence = p.evidence;
  const pr = evidence.pullRequest;
  differ('/predicate/subject/pullRequest', p.subject.pullRequest, pr.number);
  differ('/predicate/subject/headSha', p.subject.headSha, pr.headSha);
  differ('/predicate/subject/mergeSha', p.subject.mergeSha, pr.mergeSha);
  differ(
    '/subject',
    record.subject,
    statementSubjects(p.block, p.subject, draft ? evidence.sessionLogs : undefined),
  );

  // DRAFT 0.2.0 (D.18): the chain is recomputed from the recorded review blocks, the recorded block
  // and the recorded evidence; each found block's SHA-256 from its recorded value. The claims are
  // then recomputed with the recomputed chain, never the recorded one.
  const chain =
    draft && p.reviewChain !== undefined
      ? reviewChainFor(p.block, p.reviewChain.blocks, evidence)
      : undefined;
  if (draft && p.reviewChain !== undefined) {
    p.reviewChain.blocks.forEach((entry, i) => {
      if (entry.status !== 'found') return;
      differ(
        `/predicate/reviewChain/blocks/${i}/sha256`,
        entry.sha256,
        sha256Canonical(entry.value as unknown as JsonValue),
      );
    });
    differ('/predicate/reviewChain', p.reviewChain, chain ?? null);
    differ(
      '/predicate/digests/reviewChain',
      p.digests.reviewChain ?? null,
      reviewChainDigest(p.reviewChain),
    );
  }

  const claims = claimsFor(p.block, evidence, p.subject.repository, chain);
  if (!same(p.claims, claims)) {
    // A recomputed row past the recorded ones differs from no row (null), and is named, not thrown.
    const index = claims.findIndex((c, i) => !same(c, p.claims[i] ?? null));
    const at = index === -1 ? claims.length : index;
    problems.push({
      member: `/predicate/claims/${at}`,
      message: `recorded ${canonicalize((p.claims[at] ?? null) as JsonValue)}, recomputed ${canonicalize((claims[at] ?? null) as JsonValue)}`,
    });
  }
  // DRAFT 0.2.0 (D.17.9): with no block and a log an adapter read, the verdict is the one the logs
  // give, recomputed from the recorded evidence and the observed claims recomputed from it.
  const fromLogs =
    draft && evidence.sessionLogs !== undefined
      ? sessionLogVerdict(p.block.status, evidence, observedClaims(evidence))
      : undefined;
  if (draft && (fromLogs !== undefined || p.sessionLogVerdict !== undefined)) {
    differ('/predicate/sessionLogVerdict', p.sessionLogVerdict ?? null, fromLogs ?? null);
    if (p.sessionLogVerdict !== undefined) {
      differ(
        '/predicate/digests/sessionLogVerdict',
        p.digests.sessionLogVerdict ?? null,
        sessionLogVerdictDigest(p.sessionLogVerdict),
      );
    }
  }
  // A DRAFT block's scan rows (D.15) are recomputed above and left out of the verdict.
  differ(
    '/predicate/verdict',
    p.verdict,
    fromLogs?.verdict ?? overallVerdict(p.block.status as BlockStatus, verdictClaims(claims)),
  );
  differ(
    '/predicate/digests/claims',
    p.digests.claims,
    claimsDigest(claims as unknown as JsonValue),
  );
  differ(
    '/predicate/digests/evidence',
    p.digests.evidence,
    evidenceDigest(evidence as unknown as JsonValue),
  );

  // DRAFT 0.2.0: each reader claim's check is recomputed from its recorded candidates, never from a
  // fresh retrieval, so the verdict reproduces even where retrieval would now rank differently.
  if (draft && p.readerClaims !== undefined) {
    p.readerClaims.forEach((claim, i) => {
      const { observed, verdict, reason } = claim;
      differ(
        `/predicate/readerClaims/${i}`,
        reason === undefined ? { observed, verdict } : { observed, verdict, reason },
        checkReaderClaim(claim, evidence, p.subject.repository),
      );
    });
    differ(
      '/predicate/digests/readerClaims',
      p.digests.readerClaims,
      readerClaimsDigest(p.readerClaims),
    );
  }

  // DRAFT 0.2.0: each advisory's note is recomputed from its recorded kind and value. The report
  // text is not in the record, so extraction is not re-run; the extractor's version and digest name
  // the grammar that ran, the comparison's version names the rules the notes came from, the
  // precision must be the one published for that grammar, and the accuracy of `differs` notes the
  // one published for that grammar and that comparison. Under comparison 0.3.0 a file claim's note
  // is recomputed from the recorded answers of the existence query, never from a fresh read, and
  // the record must answer exactly the paths its claims need.
  if (draft && p.advisory !== undefined) {
    const a = p.advisory;
    const pathsAtHead = a.pathsAtHead;
    differ('/predicate/advisory/extractor', a.extractor, EXTRACTOR);
    differ('/predicate/advisory/comparison', a.comparison, COMPARISON);
    differ('/predicate/advisory/precision', a.precision, precisionFor(EXTRACTOR.digest.sha256));
    differ(
      '/predicate/advisory/differsAccuracy',
      a.differsAccuracy,
      differsAccuracyFor(EXTRACTOR.digest.sha256, COMPARISON.version),
    );
    differ(
      '/predicate/advisory/pathsAtHead',
      pathsAtHead.map((answer) => answer.path),
      pathsToRead(a.advisories, evidence, p.subject.repository),
    );
    a.advisories.forEach((advisory, i) => {
      differ(
        `/predicate/advisory/advisories/${i}`,
        { observed: advisory.observed, note: advisory.note },
        compareAdvisory(advisory, evidence, p.subject.repository, pathsAtHead),
      );
    });
    if (a.workflowRuns !== undefined) {
      const ids = a.workflowRuns.map((run) => run.runId);
      differ(
        '/predicate/advisory/workflowRuns/runIds',
        ids,
        [...new Set(ids)].sort((x, y) => x - y),
      );
      a.workflowRuns.forEach((run, i) => {
        if (run.status !== 'ok') return;
        const consistent =
          run.total ===
            run.succeeded + run.skipped + run.failedOrCancelled + run.other + run.incomplete &&
          run.skippedJobs.length === run.skipped;
        const coverage = run.skipped > 0 ? 'partial' : run.incomplete > 0 ? 'incomplete' : 'full';
        differ(`/predicate/advisory/workflowRuns/${i}/counts`, consistent, true);
        differ(`/predicate/advisory/workflowRuns/${i}/coverage`, run.coverage, coverage);
      });
    }
    differ('/predicate/digests/advisory', p.digests.advisory, advisoryDigest(a));
  }

  // DRAFT 0.2.0 (D.17.5): the observed claims are recomputed from the recorded session-log events
  // and the recorded evidence, never from the log, which the record does not hold. Each log must
  // have been read by the rules this checker runs.
  if (draft && (evidence.sessionLogs !== undefined || p.observedClaims !== undefined)) {
    (evidence.sessionLogs ?? []).forEach((log, i) => {
      differ(`/predicate/evidence/sessionLogs/${i}/rules`, log.rules, RULES_ID);
    });
    const recomputed = evidence.sessionLogs === undefined ? undefined : observedClaims(evidence);
    const recorded = p.observedClaims;
    if (recorded === undefined || recomputed === undefined) {
      differ('/predicate/observedClaims', recorded ?? null, recomputed ?? null);
    } else {
      for (let i = 0; i < Math.max(recorded.length, recomputed.length); i++) {
        differ(`/predicate/observedClaims/${i}`, recorded[i] ?? null, recomputed[i] ?? null);
      }
      differ(
        '/predicate/digests/observedClaims',
        p.digests.observedClaims ?? null,
        observedClaimsDigest(recorded),
      );
    }
  }

  // DRAFT 0.2.0 (D.17.8): the comparison of the block with the session logs is recomputed from the
  // recorded block, `evidence.files` and `evidence.sessionLogs`. Present exactly when the block is
  // found and a log was read by a supported adapter.
  if (draft && (evidence.sessionLogs !== undefined || p.sourceComparison !== undefined)) {
    const recomputed = sourceComparison(
      p.block.status === 'found' ? p.block.value : null,
      evidence,
    );
    const recorded = p.sourceComparison;
    if (recorded === undefined || recomputed === undefined) {
      differ('/predicate/sourceComparison', recorded ?? null, recomputed ?? null);
    } else {
      for (let i = 0; i < Math.max(recorded.length, recomputed.length); i++) {
        differ(`/predicate/sourceComparison/${i}`, recorded[i] ?? null, recomputed[i] ?? null);
      }
      differ(
        '/predicate/digests/sourceComparison',
        p.digests.sourceComparison ?? null,
        sourceComparisonDigest(recorded),
      );
    }
  }

  // DRAFT 0.2.0 (D.19): the CI-failures finding is recomputed from the recorded block and the
  // recorded evidence, and refused where it differs, as a digest that differs is. It is never read
  // by the claims or the verdict, which are recomputed above without it.
  if (draft && p.ciFailures !== undefined) {
    differ('/predicate/ciFailures', p.ciFailures, ciFailuresFor(p.block, evidence) ?? null);
    differ(
      '/predicate/digests/ciFailures',
      p.digests.ciFailures ?? null,
      ciFailuresDigest(p.ciFailures),
    );
  }

  return { ok: problems.length === 0, problems, record };
}
