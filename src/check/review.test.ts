// The chain rule of DRAFT D.18 as a pure function of the handback block, the review blocks and the
// recorded evidence: no network, no clock.

import { describe, expect, it } from 'vitest';
import { sha256Canonical } from '../spec/jcs.js';
import type { JsonValue } from '../spec/json.js';
import { runChecks } from './index.js';
import {
  applyReviewChain,
  type ReviewBlock,
  type ReviewBlockRecord,
  reviewChain,
} from './review.js';
import type { Block, Evidence, ReviewCommitsEvidence } from './types.js';

const REPO = 'example-org/example-repo';
const sha = (pair: string) => pair.repeat(20);
const A0 = sha('a0');
const A1 = sha('a1');
const B1 = sha('b1');
const B2 = sha('b2');

const handback: Block = { dunstan: '0.1', headCommit: A1, filesChanged: ['src/a.ts'] };

const found = (value: ReviewBlock): ReviewBlockRecord => ({
  status: 'found',
  sha256: sha256Canonical(value as unknown as JsonValue),
  value,
});

const block = (
  fromCommit: string,
  headCommit: string,
  commits: string[],
  filesChanged: string[],
): ReviewBlockRecord =>
  found({
    dunstanReview: '0.1',
    fromCommit,
    headCommit,
    commits: commits.map((s) => ({ sha: s, pushedBy: 'reviewer' })),
    filesChanged,
  });

const reviewCommits = (over: Partial<Extract<ReviewCommitsEvidence, { status: 'ok' }>> = {}) =>
  ({
    status: 'ok',
    from: A1,
    to: B2,
    comparison: 'ahead',
    complete: true,
    pullRequestCommits: [A0, A1, B1, B2].sort(),
    commits: [
      { sha: B1, parents: [A1], files: ['src/review.ts'], filesComplete: true },
      { sha: B2, parents: [B1], files: ['src/second.ts'], filesComplete: true },
    ],
    ...over,
  }) as ReviewCommitsEvidence;

const C0 = sha('c0');
// The agent's own comparison, base...handback head, read in full; by default it changes none of the
// paths a review block lists.
const agentFiles = (over: Record<string, unknown> = {}) =>
  ({
    status: 'ok',
    base: C0,
    head: A1,
    complete: true,
    listedByReview: [],
    ...over,
  }) as unknown as NonNullable<Evidence['agentFiles']>;

// `null` stands for evidence with no reviewCommits (or agentFiles) section at all.
const evidence = (
  review: ReviewCommitsEvidence | null = reviewCommits(),
  agent: Evidence['agentFiles'] | null = agentFiles(),
): Evidence => ({
  pullRequest: {
    status: 'ok',
    number: 7,
    state: 'open',
    merged: false,
    mergedAt: null,
    headSha: B2,
    mergeSha: null,
    changedFiles: 3,
  },
  files: {
    status: 'ok',
    complete: true,
    entries: [
      { path: 'src/a.ts', status: 'modified' },
      { path: 'src/review.ts', status: 'modified' },
      { path: 'src/second.ts', status: 'added' },
    ],
  },
  ...(review === null ? {} : { reviewCommits: review }),
  ...(agent === null || agent === undefined ? {} : { agentFiles: agent }),
  sources: [],
});

const two = [block(A1, B1, [B1], ['src/review.ts']), block(B1, B2, [B2], ['src/second.ts'])];

describe('the chain rule', () => {
  it('holds for two chained pushes, and the head row passes through it', () => {
    const chain = reviewChain(handback, two, evidence());
    expect(chain).toMatchObject({
      held: true,
      commits: 2,
      declaredByReview: ['src/review.ts', 'src/second.ts'],
      mismatch: null,
      head: { from: A1, to: B2 },
    });
    expect(chain.reason).toBeUndefined();
    const claims = applyReviewChain(runChecks(handback, evidence(), REPO), chain);
    expect(claims.map((c) => [c.id, c.verdict])).toEqual([
      ['head:/headCommit', 'pass'],
      ['scope:/filesChanged/0', 'pass'],
    ]);
    expect(claims[0]).toMatchObject({ declared: A1, observed: B2 });
  });

  it('leaves the claim rows as they are when it does not hold', () => {
    const gap = [block(A1, B2, [B2], ['src/second.ts'])];
    const chain = reviewChain(handback, gap, evidence());
    expect(chain).toMatchObject({
      held: false,
      reason: 'review_chain_gap',
      mismatch: { kind: 'commit_not_declared', block: 0, value: B1 },
      head: null,
      declaredByReview: [],
    });
    const today = runChecks(handback, evidence(), REPO);
    expect(applyReviewChain(today, chain)).toEqual(today);
    expect(applyReviewChain(today, undefined)).toEqual(today);
  });

  it('names the first mismatch, in the order the rule checks', () => {
    const cases: [ReviewBlockRecord[], Evidence, unknown][] = [
      [
        [block(A0, B1, [B1], ['src/review.ts']), two[1] as ReviewBlockRecord],
        evidence(),
        { kind: 'from_commit_differs', block: 0, value: A0 },
      ],
      [
        [two[0] as ReviewBlockRecord, block(A1, B2, [B2], ['src/second.ts'])],
        evidence(),
        { kind: 'from_commit_differs', block: 1, value: A1 },
      ],
      [
        [two[0] as ReviewBlockRecord],
        evidence(),
        { kind: 'head_not_reached', block: 0, value: B2 },
      ],
      [
        two,
        evidence(null),
        {
          kind: 'review_commits_unread',
          block: null,
          value: 'evidence_field_unpopulated:reviewCommits',
        },
      ],
      [
        two,
        evidence({ status: 'unreadable', source: 'compare' }),
        { kind: 'review_commits_unread', block: null, value: 'source_unreadable:compare' },
      ],
      [
        two,
        evidence(reviewCommits({ complete: false })),
        { kind: 'commit_list_truncated', block: null, value: null },
      ],
      [
        two,
        evidence(reviewCommits({ comparison: 'diverged' })),
        { kind: 'start_not_ancestor', block: null, value: A1 },
      ],
      [
        [block(A1, B2, [B2, B1], ['src/review.ts', 'src/second.ts'])],
        evidence(),
        { kind: 'commit_order_differs', block: 0, value: B2 },
      ],
      [
        [block(A1, B2, [B1, B1, B2], ['src/review.ts', 'src/second.ts'])],
        evidence(),
        { kind: 'commit_listed_twice', block: 0, value: B1 },
      ],
      [
        [block(A1, B1, [B1], ['src/review.ts', 'src/gone.ts']), two[1] as ReviewBlockRecord],
        evidence(),
        { kind: 'file_not_changed', block: 0, value: 'src/gone.ts' },
      ],
      [
        two,
        evidence(
          reviewCommits({
            commits: [
              { sha: B1, parents: [A1], files: ['src/review.ts'], filesComplete: false },
              { sha: B2, parents: [B1], files: ['src/second.ts'], filesComplete: true },
            ],
          }),
        ),
        { kind: 'commit_files_truncated', block: 0, value: B1 },
      ],
      [
        [
          {
            status: 'invalid',
            reason: 'review_block_invalid',
            errors: [{ code: 'invalid_json' }],
            sha256: null,
            value: null,
          },
        ],
        evidence(),
        { kind: 'review_block_invalid', block: 0, value: null },
      ],
    ];
    for (const [blocks, ev, mismatch] of cases) {
      const chain = reviewChain(handback, blocks, ev);
      expect(chain.mismatch).toEqual(mismatch);
      expect(chain.held).toBe(false);
    }
  });

  it('a renamed file is listed under its new path', () => {
    const renamed = evidence(
      reviewCommits({
        to: B1,
        commits: [{ sha: B1, parents: [A1], files: ['src/new.ts'], filesComplete: true }],
      }),
    );
    renamed.pullRequest.headSha = B1;
    renamed.files = {
      status: 'ok',
      complete: true,
      entries: [
        { path: 'src/a.ts', status: 'modified' },
        { path: 'src/new.ts', status: 'renamed', previousPath: 'src/old.ts' },
      ],
    };
    const chain = reviewChain(handback, [block(A1, B1, [B1], ['src/new.ts'])], renamed);
    expect(chain.held).toBe(true);
    expect(
      applyReviewChain(runChecks(handback, renamed, REPO), chain).map((c) => c.verdict),
    ).toEqual(['pass', 'pass']);
  });

  it('a pull request file a review block lists is not undeclared; one no block lists still is', () => {
    const extra = evidence();
    if (extra.files?.status !== 'ok') throw new Error('files');
    extra.files.entries.push({ path: 'src/agent-forgot.ts', status: 'added' });
    const chain = reviewChain(handback, two, extra);
    expect(chain.held).toBe(true);
    const claims = applyReviewChain(runChecks(handback, extra, REPO), chain);
    expect(claims.filter((c) => c.verdict !== 'pass').map((c) => [c.id, c.reason])).toEqual([
      ['scope:undeclared:src/agent-forgot.ts', 'undeclared_file'],
    ]);
  });
});

describe("the chain rule and the agent's own changed files", () => {
  const failing = (ev: Evidence) => {
    const chain = reviewChain(handback, two, ev);
    const claims = applyReviewChain(runChecks(handback, ev, REPO), chain);
    return {
      chain,
      head: claims[0]?.verdict,
      fails: claims.filter((c) => c.verdict !== 'pass').map((c) => [c.id, c.reason]),
    };
  };

  it('a file the agent changed and did not declare stays undeclared_file, whatever a review block lists', () => {
    const { chain, head, fails } = failing(
      evidence(reviewCommits(), agentFiles({ listedByReview: ['src/review.ts'] })),
    );
    expect(chain.held).toBe(true);
    expect(chain.declaredByReview).toEqual(['src/second.ts']);
    expect(head).toBe('pass');
    expect(fails).toEqual([['scope:undeclared:src/review.ts', 'undeclared_file']]);
  });

  it('a file only the reviewer changed is dropped', () => {
    const { chain, fails } = failing(evidence());
    expect(chain.declaredByReview).toEqual(['src/review.ts', 'src/second.ts']);
    expect(fails).toEqual([]);
  });

  const failClosed: [string, Evidence][] = [
    ['truncated', evidence(reviewCommits(), agentFiles({ complete: false }))],
    ['unreadable', evidence(reviewCommits(), { status: 'unreadable', source: 'compare' })],
    ['base unknown', evidence(reviewCommits(), { status: 'unpopulated', field: 'base.sha' })],
    ['absent', evidence(reviewCommits(), null)],
    ['read at another head', evidence(reviewCommits(), agentFiles({ head: A0 }))],
  ];
  for (const [what, ev] of failClosed) {
    it(`agent files ${what}: no row is dropped, and the head row still passes`, () => {
      const { chain, head, fails } = failing(ev);
      expect(chain.held).toBe(true);
      expect(chain.declaredByReview).toEqual([]);
      expect(head).toBe('pass');
      expect(fails).toEqual([
        ['scope:undeclared:src/review.ts', 'undeclared_file'],
        ['scope:undeclared:src/second.ts', 'undeclared_file'],
      ]);
    });
  }
});
