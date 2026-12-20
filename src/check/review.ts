// Review blocks (DRAFT 0.2.0, D.18): commits a reviewer or the operator pushed after the head the
// handback block names, declared in dunstan-review blocks after it, one per push. The chain rule is
// a pure function of the handback block, the review blocks and the recorded evidence. A review block
// is the reviewer's or the operator's claim: it never becomes a claim row of the handback block, and
// it changes the handback block's rows in exactly two ways, only when the chain holds: the head row
// passes, and no undeclared_file row names a pull request file a review block lists that the
// agent's own commits did not change, when the agent's changed files were read in full.

import { compareCodeUnits, pass } from './rows.js';
import type { Block, Claim, Evidence, ReviewCommit, TestRun } from './types.js';

export interface ReviewBlock {
  dunstanReview: string;
  fromCommit: string;
  headCommit: string;
  commits: { sha: string; pushedBy: 'reviewer' | 'operator' }[];
  filesChanged: string[];
  // Context only: no row checks it (D.18).
  tests?: TestRun[];
}

export interface ReviewBlockError {
  code: string;
  pointer?: string;
  keyword?: string;
}

export type ReviewBlockRecord =
  | { status: 'found'; sha256: string; value: ReviewBlock }
  | {
      status: 'invalid';
      reason: 'review_block_invalid';
      errors: ReviewBlockError[];
      sha256: null;
      value: null;
    };

export type ReviewMismatchKind =
  | 'review_block_invalid'
  | 'from_commit_differs'
  | 'head_not_reached'
  | 'review_commits_unread'
  | 'commit_list_truncated'
  | 'start_not_ancestor'
  | 'commit_not_in_range'
  | 'commit_listed_twice'
  | 'commit_not_declared'
  | 'commit_order_differs'
  | 'commit_files_truncated'
  | 'file_not_declared'
  | 'file_not_changed';

export interface ReviewMismatch {
  kind: ReviewMismatchKind;
  // The index of the block the mismatch is in, or null for one of no block.
  block: number | null;
  // The commit, path or reason it names, or null.
  value: string | null;
}

export interface ReviewChain {
  held: boolean;
  // Section 16: present exactly when the chain does not hold.
  reason?: 'review_chain_gap';
  blocks: ReviewBlockRecord[];
  // The commits the found blocks list, together.
  commits: number;
  // The pull request's files a found block lists and the agent's own commits did not change, in
  // code-unit order: the undeclared_file rows dropped. Empty unless the chain holds and the agent's
  // changed files were read in full.
  declaredByReview: string[];
  // When the chain holds: the handback block's head and the pull request's head it reached.
  head: { from: string; to: string } | null;
  mismatch: ReviewMismatch | null;
}

// The commits of `rc` reachable from `sha` through parents, `sha` included, within the comparison.
// A commit outside the comparison (the handback block's head, the agent's earlier commits, a base
// commit the base already had) is not followed.
function ancestorsOrSelf(sha: string, bySha: Map<string, ReviewCommit>): Set<string> {
  const seen = new Set<string>();
  const stack = [sha];
  while (stack.length > 0) {
    const at = stack.pop() as string;
    const commit = bySha.get(at);
    if (commit === undefined || seen.has(at)) continue;
    seen.add(at);
    stack.push(...commit.parents);
  }
  return seen;
}

export function reviewChain(
  handback: Block,
  blocks: readonly ReviewBlockRecord[],
  evidence: Evidence,
): ReviewChain {
  const found = blocks.flatMap((b) => (b.status === 'found' ? [b.value] : []));
  const commits = found.reduce((n, b) => n + b.commits.length, 0);
  const broken = (
    kind: ReviewMismatchKind,
    block: number | null,
    value: string | null,
  ): ReviewChain => ({
    held: false,
    reason: 'review_chain_gap',
    blocks: [...blocks],
    commits,
    declaredByReview: [],
    head: null,
    mismatch: { kind, block, value },
  });

  const invalid = blocks.findIndex((b) => b.status !== 'found');
  if (invalid !== -1) return broken('review_block_invalid', invalid, null);

  // The links: each block starts at the head the block before it names, the first at the handback
  // block's, and the last ends at the pull request's head.
  for (let i = 0; i < found.length; i++) {
    const from = i === 0 ? handback.headCommit : (found[i - 1] as ReviewBlock).headCommit;
    const block = found[i] as ReviewBlock;
    if (block.fromCommit !== from) return broken('from_commit_differs', i, block.fromCommit);
  }
  const prHead = evidence.pullRequest.headSha;
  const last = found.length - 1;
  if ((found[last] as ReviewBlock).headCommit !== prHead) {
    return broken('head_not_reached', last, prHead);
  }

  // What git gives, read in full, from the handback block's head to the pull request's head.
  const rc = evidence.reviewCommits;
  if (
    rc === undefined ||
    (rc.status === 'ok' && (rc.from !== handback.headCommit || rc.to !== prHead))
  ) {
    return broken('review_commits_unread', null, 'evidence_field_unpopulated:reviewCommits');
  }
  if (rc.status !== 'ok')
    return broken('review_commits_unread', null, `source_unreadable:${rc.source}`);
  if (!rc.complete) return broken('commit_list_truncated', null, null);
  if (rc.comparison !== 'ahead') return broken('start_not_ancestor', null, handback.headCommit);

  const inPullRequest = new Set(rc.pullRequestCommits);
  const bySha = new Map(rc.commits.map((c) => [c.sha, c]));
  // A merge of the base: two or more parents, exactly one of them a pull request commit. It brings
  // in only the base's commits, which are not pull request commits either: neither is counted.
  const counted = (c: ReviewCommit) =>
    inPullRequest.has(c.sha) &&
    !(c.parents.length >= 2 && c.parents.filter((p) => inPullRequest.has(p)).length === 1);

  for (let i = 0; i < found.length; i++) {
    const block = found[i] as ReviewBlock;
    const reached = ancestorsOrSelf(block.headCommit, bySha);
    const before = ancestorsOrSelf(block.fromCommit, bySha);
    const range = rc.commits.filter((c) => reached.has(c.sha) && !before.has(c.sha) && counted(c));
    const inRange = new Set(range.map((c) => c.sha));
    const declared = block.commits.map((c) => c.sha);

    const outside = declared.find((sha) => !inRange.has(sha));
    if (outside !== undefined) return broken('commit_not_in_range', i, outside);
    const twice = declared.find((sha, k) => declared.indexOf(sha) !== k);
    if (twice !== undefined) return broken('commit_listed_twice', i, twice);
    const listed = new Set(declared);
    const gap = range.find((c) => !listed.has(c.sha));
    if (gap !== undefined) return broken('commit_not_declared', i, gap.sha);
    // Oldest first: no commit is listed before one of its ancestors.
    const early = declared.find((sha, k) => {
      const ancestors = ancestorsOrSelf(sha, bySha);
      return declared.slice(k + 1).some((later) => ancestors.has(later));
    });
    if (early !== undefined) return broken('commit_order_differs', i, early);

    const changed = new Set<string>();
    for (const c of range) {
      if (c.files === undefined || c.filesComplete !== true) {
        return broken('commit_files_truncated', i, c.sha);
      }
      for (const path of c.files) changed.add(path);
    }
    const declaredFiles = new Set(block.filesChanged);
    const notDeclared = [...changed].filter((p) => !declaredFiles.has(p)).sort(compareCodeUnits);
    if (notDeclared.length > 0) return broken('file_not_declared', i, notDeclared[0] as string);
    const notChanged = block.filesChanged.filter((p) => !changed.has(p)).sort(compareCodeUnits);
    if (notChanged.length > 0) return broken('file_not_changed', i, notChanged[0] as string);
  }

  // A path the agent's own commits changed is never declared by review, whoever also touched it.
  // Unless the agent's changed files were read in full, at the handback block's head, no path is
  // (fail closed): the head row may still pass, and every undeclared_file row stays.
  const agent = evidence.agentFiles;
  const agentRead = agent?.status === 'ok' && agent.complete && agent.head === handback.headCommit;
  const agentChanged = new Set(agent?.status === 'ok' ? agent.listedByReview : []);
  const listed = new Set(found.flatMap((b) => b.filesChanged).filter((p) => !agentChanged.has(p)));
  const files = evidence.files;
  const declaredByReview =
    agentRead && files?.status === 'ok'
      ? [...new Set(files.entries.map((e) => e.path).filter((p) => listed.has(p)))].sort(
          compareCodeUnits,
        )
      : [];
  return {
    held: true,
    blocks: [...blocks],
    commits,
    declaredByReview,
    head: { from: handback.headCommit, to: prHead },
    mismatch: null,
  };
}

// The handback block's claim rows with the chain applied. A chain that does not hold, or none,
// leaves them exactly as they are. One that holds passes the head row, whose declared head is the
// chain's start and whose observed head is the one it reached, and drops each undeclared_file row
// of a path a review block lists. Every other row is the same row.
export function applyReviewChain(
  claims: readonly Claim[],
  chain: ReviewChain | undefined,
): Claim[] {
  if (chain === undefined || !chain.held || chain.head === null) return [...claims];
  const { from, to } = chain.head;
  const covered = new Set(chain.declaredByReview);
  return claims.flatMap((c) => {
    if (
      c.check === 'head' &&
      c.reason === 'head_mismatch' &&
      c.declared === from &&
      c.observed === to
    ) {
      return [pass('head', c.field, c.declared, c.observed)];
    }
    if (
      c.check === 'scope' &&
      c.reason === 'undeclared_file' &&
      typeof c.observed === 'string' &&
      covered.has(c.observed)
    ) {
      return [];
    }
    return [c];
  });
}
