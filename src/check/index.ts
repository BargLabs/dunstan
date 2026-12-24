// The checker core: claim rows and the overall verdict as pure functions of (block, evidence). No
// I/O, no clock, no randomness. The subject repository is the one other input: `#N` in a block names
// issue N of the repository the record is about.

import { overallVerdict } from '../spec/record.js';
import {
  checkCounts,
  checkHead,
  checkReferences,
  checkScans,
  checkScope,
  checkTime,
} from './checks.js';
import type { Block, Claim, Evidence } from './types.js';

export {
  checkScans,
  countedCheckRuns,
  isScanRow,
  qualifyIssue,
  sameIssue,
  verdictClaims,
} from './checks.js';
export { ciFailures } from './ci-failures.js';
export {
  applyReviewChain,
  type ReviewBlock,
  type ReviewBlockRecord,
  type ReviewChain,
  type ReviewMismatch,
  reviewChain,
} from './review.js';
export type * from './types.js';
export { overallVerdict };

// Rows come out in the order spec section 7.1 fixes: head; scope rows in block order, then omission
// rows in code-unit order of path; references in block order; test counts per tests[] item (count,
// then failures), then checks.total, checks.allSucceeded and checks.noneFailed; mergedAt;
// deployedAt. The order is a function of the block and the evidence only, so two machines write the
// same claims array. A DRAFT block's scan rows (D.15) come after every 0.1 count row and before
// mergedAt; a 0.1 block has none.
export function runChecks(block: Block, evidence: Evidence, repository: string): Claim[] {
  return [
    ...checkHead(block, evidence),
    ...checkScope(block, evidence),
    ...checkReferences(block, evidence, repository),
    ...checkCounts(block, evidence),
    ...checkScans(block, evidence),
    ...checkTime(block, evidence),
  ];
}
