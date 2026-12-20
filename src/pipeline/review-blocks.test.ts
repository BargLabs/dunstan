// Review blocks (DRAFT D.18): commits a reviewer or the operator pushed after the agent's head,
// declared in dunstan-review blocks after the handback block. Each recorded case in
// fixtures/review-blocks/ runs through checkPullRequest with no network, and the record is checked
// against the case's expected verdict, claim rows and chain, then verified offline.

import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fakeGitHub, REPO, type Scenario } from '../__tests__/fake-github.js';
import { renderSummary } from '../action/outcome.js';
import { renderRecord } from '../cli/output.js';
import { GitHubClient } from '../evidence/http.js';
import { buildRecord, type DunstanRecord, recordBlock, serializeRecord } from '../record/build.js';
import { checkerIdentity } from '../record/checker.js';
import { verifyRecord } from '../record/verify.js';
import { extractHandbackBlock, extractReviewBlocks } from '../spec/extract.js';
import { checkPullRequest, githubReaders } from './check-pull-request.js';

const DIR = new URL('../../fixtures/review-blocks/', import.meta.url);

interface ExpectedChain {
  held: boolean;
  commits: number;
  declaredByReview: string[];
  mismatch: { kind: string; block: number | null; value: string | null } | null;
}

interface Case {
  description: string;
  report?: string[];
  reportFrom?: string;
  scenario?: Scenario;
  scenarioFrom?: string;
  scenarioPatch?: Partial<Scenario>;
  expected: {
    predicateType: string;
    verdict: string;
    claims: { id: string; verdict: string; reason?: string }[];
    reviewChain: ExpectedChain | null;
    notRead?: string[];
  };
}

const NAMES = readdirSync(DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

function readCase(name: string): Case {
  return JSON.parse(readFileSync(new URL(`${name}/case.json`, DIR), 'utf8')) as Case;
}

function reportOf(name: string): string {
  const c = readCase(name);
  if (c.reportFrom !== undefined) return reportOf(c.reportFrom);
  return (c.report ?? []).join('\n');
}

function scenarioOf(name: string): Scenario {
  const c = readCase(name);
  const base = c.scenarioFrom === undefined ? (c.scenario as Scenario) : scenarioOf(c.scenarioFrom);
  return { ...structuredClone(base), ...structuredClone(c.scenarioPatch ?? {}) };
}

const client = (fetchFn: typeof fetch) =>
  new GitHubClient({
    token: 't',
    fetch: fetchFn,
    sleep: async () => {},
    now: () => new Date('2026-12-19T09:00:00Z'),
    warn: () => {},
  });

// `reviewBlocks` as `dunstan check`, the Action and the MCP tool pass it; false as the hosted
// Worker leaves it.
async function run(
  name: string,
  reviewBlocks = true,
): Promise<{ record: DunstanRecord; requests: string[] }> {
  const fake = fakeGitHub(scenarioOf(name));
  const text = reportOf(name);
  const record = await checkPullRequest({
    readers: githubReaders(client(fake.fetch)),
    repository: REPO,
    number: 7,
    report: async () => ({
      bytes: new TextEncoder().encode(text),
      source: { kind: 'file', locator: `fixtures/review-blocks/${name}/report.md` },
    }),
    checker: checkerIdentity(import.meta.url),
    recordFile: 'record.json',
    reviewBlocks,
  });
  return { record, requests: fake.requests };
}

const rows = (record: DunstanRecord) =>
  record.predicate.claims.map((c) =>
    c.reason === undefined
      ? { id: c.id, verdict: c.verdict }
      : { id: c.id, verdict: c.verdict, reason: c.reason },
  );

function chainOf(record: DunstanRecord): ExpectedChain | null {
  const chain = record.predicate.reviewChain;
  if (chain === undefined) return null;
  return {
    held: chain.held,
    commits: chain.commits,
    declaredByReview: chain.declaredByReview,
    mismatch: chain.mismatch,
  };
}

describe('review blocks (DRAFT D.18): the recorded cases', () => {
  it('holds the fourteen cases the README lists', () => {
    const readme = readFileSync(new URL('README.md', DIR), 'utf8');
    expect(NAMES).toHaveLength(14);
    for (const name of NAMES) expect(readme).toContain(`\`${name}\``);
  });

  for (const name of NAMES) {
    it(`${name}: ${readCase(name).description}`, async () => {
      const expected = readCase(name).expected;
      const { record, requests } = await run(name);
      expect(record.predicateType).toBe(expected.predicateType);
      expect(record.predicate.verdict).toBe(expected.verdict);
      expect(rows(record)).toEqual(expected.claims);
      expect(chainOf(record)).toEqual(expected.reviewChain);
      for (const request of expected.notRead ?? []) expect(requests).not.toContain(request);
      expect(verifyRecord(JSON.parse(serializeRecord(record))).problems).toEqual([]);
    });
  }
});

describe('review blocks: what the record keeps', () => {
  it('the chain of 04-two-pushes keeps each block, its SHA-256 and its digest, and the commits git gave', async () => {
    const { record } = await run('04-two-pushes');
    const chain = record.predicate.reviewChain;
    const found = extractReviewBlocks(reportOf('04-two-pushes'));
    expect(found.map((b) => b.status)).toEqual(['found', 'found']);
    expect(chain?.blocks).toEqual(
      found.map((b) =>
        b.status === 'found' ? { status: 'found', sha256: b.sha256, value: b.value } : b,
      ),
    );
    expect(chain?.head).toEqual({
      from: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1',
      to: 'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2',
    });
    expect(record.predicate.digests.reviewChain).toMatch(/^[0-9a-f]{64}$/);
    const evidence = record.predicate.evidence.reviewCommits;
    expect(evidence?.status).toBe('ok');
    if (evidence?.status !== 'ok') return;
    expect(evidence.from).toBe('a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1');
    expect(evidence.commits.map((c) => c.sha)).toEqual([
      'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1',
      'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2',
    ]);
  });

  it('a review block is never one of the handback block claim rows', async () => {
    const { record } = await run('04-two-pushes');
    expect(record.predicate.claims.map((c) => c.field)).toEqual(['/headCommit', '/filesChanged/0']);
    expect(record.predicate.block.value?.filesChanged).toEqual(['src/a.ts']);
  });

  it('dunstan verify recomputes a record with review blocks; a one-byte change to a stored block digest fails it', async () => {
    const { record } = await run('03-one-review-commit');
    expect(verifyRecord(JSON.parse(serializeRecord(record))).ok).toBe(true);

    const blockDigest = JSON.parse(serializeRecord(record)) as DunstanRecord;
    const stored = blockDigest.predicate.reviewChain?.blocks[0];
    if (stored?.status !== 'found') throw new Error('expected a found review block');
    stored.sha256 = `${stored.sha256.slice(0, -1)}${stored.sha256.endsWith('0') ? '1' : '0'}`;
    const once = verifyRecord(blockDigest);
    expect(once.ok).toBe(false);
    expect(once.problems.map((p) => p.member)).toContain('/predicate/reviewChain/blocks/0/sha256');

    const chainDigest = JSON.parse(serializeRecord(record)) as DunstanRecord;
    const digest = chainDigest.predicate.digests.reviewChain as string;
    chainDigest.predicate.digests.reviewChain = `${digest.slice(0, -1)}${digest.endsWith('0') ? '1' : '0'}`;
    const twice = verifyRecord(chainDigest);
    expect(twice.ok).toBe(false);
    expect(twice.problems.map((p) => p.member)).toContain('/predicate/digests/reviewChain');

    // A chain recorded as held where its blocks and the evidence say it does not hold.
    const flipped = JSON.parse(serializeRecord(record)) as DunstanRecord;
    const block = flipped.predicate.reviewChain?.blocks[0];
    if (block?.status !== 'found') throw new Error('expected a found review block');
    block.value.filesChanged = ['src/elsewhere.ts'];
    const thrice = verifyRecord(flipped);
    expect(thrice.ok).toBe(false);
  });

  it('a record whose report has no review block is byte-identical to one built without reading them', async () => {
    for (const name of ['01-no-review-block', '02-handback-names-head']) {
      const { record } = await run(name);
      expect(record.predicate.reviewChain).toBeUndefined();
      expect(record.predicate.digests.reviewChain).toBeUndefined();
      expect(record.predicate.evidence.reviewCommits).toBeUndefined();
      expect(record.predicate.evidence.agentFiles).toBeUndefined();
      const rebuilt = buildRecord({
        checker: record.predicate.checker,
        report: record.predicate.report,
        block: recordBlock(extractHandbackBlock(reportOf(name))),
        repository: REPO,
        evidence: record.predicate.evidence,
        rerun: record.predicate.rerun,
        reviewBlocks: [],
      });
      expect(serializeRecord(rebuilt)).toBe(serializeRecord(record));
    }
  });

  it('with review blocks not asked for (the hosted Worker), the record of a report with them is the one without them', async () => {
    const asked = await run('03-one-review-commit', false);
    expect(asked.record.predicateType).toBe('https://barglabs.ai/dunstan/record/v0.1');
    expect(asked.record.predicate.reviewChain).toBeUndefined();
    expect(asked.record.predicate.claims.map((c) => c.reason)).toEqual([
      'head_mismatch',
      undefined,
      'undeclared_file',
    ]);
    expect(asked.requests.some((r) => r.includes('/compare/') || r.includes('/commits/'))).toBe(
      false,
    );
  });
});

describe("review blocks: the agent's own changed files", () => {
  const A1 = 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1';
  const C0 = 'c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0';
  const agentKey = `${C0}...${A1}`;

  it("reads the agent's comparison from the pull request's base to the handback block's head", async () => {
    const { requests } = await run('03-one-review-commit');
    expect(requests).toContain(
      `GET /repos/example-org/example-repo/compare/${agentKey}?per_page=1&page=1`,
    );
  });

  it('records only whether the read was complete and which review-listed paths the agent changed', async () => {
    const kept = (record: DunstanRecord) => record.predicate.evidence.agentFiles;
    expect(kept((await run('03-one-review-commit')).record)).toEqual({
      status: 'ok',
      base: C0,
      head: A1,
      complete: true,
      listedByReview: [],
    });
    expect(kept((await run('12-agent-changed-review-file')).record)).toEqual({
      status: 'ok',
      base: C0,
      head: A1,
      complete: true,
      listedByReview: ['src/review.ts'],
    });
    expect(kept((await run('13-agent-compare-truncated')).record)).toEqual({
      status: 'ok',
      base: C0,
      head: A1,
      complete: false,
      listedByReview: [],
    });
    expect(kept((await run('14-agent-compare-unreadable')).record)).toEqual({
      status: 'unreadable',
      source: 'compare',
    });
  });

  it('a comparison that lists 300 files is truncated: no row is dropped, and the head row still passes', async () => {
    const scenario = scenarioOf('03-one-review-commit');
    const agent = scenario.compareCommits?.[agentKey];
    if (agent === undefined) throw new Error('expected the agent comparison');
    agent.files = Array.from({ length: 300 }, (_, i) => ({
      filename: `src/f${String(i).padStart(3, '0')}.ts`,
      status: 'modified',
    }));
    const fake = fakeGitHub(scenario);
    const text = reportOf('03-one-review-commit');
    const record = await checkPullRequest({
      readers: githubReaders(client(fake.fetch)),
      repository: REPO,
      number: 7,
      report: async () => ({
        bytes: new TextEncoder().encode(text),
        source: { kind: 'file', locator: 'report.md' },
      }),
      checker: checkerIdentity(import.meta.url),
      recordFile: 'record.json',
      reviewBlocks: true,
    });
    expect(record.predicate.evidence.agentFiles).toMatchObject({ status: 'ok', complete: false });
    expect(record.predicate.reviewChain?.held).toBe(true);
    expect(record.predicate.reviewChain?.declaredByReview).toEqual([]);
    expect(rows(record)).toEqual([
      { id: 'head:/headCommit', verdict: 'pass' },
      { id: 'scope:/filesChanged/0', verdict: 'pass' },
      { id: 'scope:undeclared:src/review.ts', verdict: 'fail', reason: 'undeclared_file' },
    ]);
    expect(verifyRecord(JSON.parse(serializeRecord(record))).problems).toEqual([]);
  });

  it('a renamed file the agent moved counts under both its names', async () => {
    const scenario = scenarioOf('03-one-review-commit');
    const agent = scenario.compareCommits?.[agentKey];
    if (agent === undefined) throw new Error('expected the agent comparison');
    agent.files = [
      { filename: 'src/a.ts', status: 'modified' },
      { filename: 'src/moved.ts', previous_filename: 'src/review.ts', status: 'renamed' },
    ];
    const fake = fakeGitHub(scenario);
    const text = reportOf('03-one-review-commit');
    const record = await checkPullRequest({
      readers: githubReaders(client(fake.fetch)),
      repository: REPO,
      number: 7,
      report: async () => ({
        bytes: new TextEncoder().encode(text),
        source: { kind: 'file', locator: 'report.md' },
      }),
      checker: checkerIdentity(import.meta.url),
      recordFile: 'record.json',
      reviewBlocks: true,
    });
    expect(record.predicate.evidence.agentFiles).toMatchObject({
      listedByReview: ['src/review.ts'],
    });
    expect(record.predicate.reviewChain?.declaredByReview).toEqual([]);
  });

  for (const name of [
    '03-one-review-commit',
    '12-agent-changed-review-file',
    '13-agent-compare-truncated',
    '14-agent-compare-unreadable',
  ]) {
    it(`dunstan verify recomputes ${name}; a one-byte change to the recorded agent files fails it`, async () => {
      const { record } = await run(name);
      expect(verifyRecord(JSON.parse(serializeRecord(record))).problems).toEqual([]);
      const changed = JSON.parse(serializeRecord(record)) as DunstanRecord;
      const agent = changed.predicate.evidence.agentFiles;
      if (agent === undefined) throw new Error('expected agentFiles');
      if (agent.status === 'ok') {
        agent.head = `${agent.head.slice(0, -1)}${agent.head.endsWith('0') ? '1' : '0'}`;
      } else {
        (agent as { source: string }).source = 'comparf';
      }
      expect(verifyRecord(changed).ok).toBe(false);
    });
  }

  it('dunstan verify fails a record whose agent files are changed to hide the agent change', async () => {
    const { record } = await run('12-agent-changed-review-file');
    const changed = JSON.parse(serializeRecord(record)) as DunstanRecord;
    const agent = changed.predicate.evidence.agentFiles;
    if (agent?.status !== 'ok') throw new Error('expected agentFiles');
    agent.listedByReview = [];
    const result = verifyRecord(changed);
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => p.member)).toContain('/predicate/reviewChain');
  });
});

describe('review blocks: reading them from the report', () => {
  const handback =
    '```dunstan-handback\n{"dunstan":"0.1","headCommit":"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1","filesChanged":["src/a.ts"]}\n```';
  const review = (extra = '') =>
    `\`\`\`dunstan-review\n{"dunstanReview":"0.1","fromCommit":"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1","headCommit":"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1","commits":[{"sha":"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1","pushedBy":"reviewer"}],"filesChanged":["src/review.ts"]${extra}}\n\`\`\``;

  it('reads only the review fences after the handback fence, in report order', () => {
    expect(extractReviewBlocks(`${review()}\n\n${handback}\n`)).toEqual([]);
    const found = extractReviewBlocks(`${handback}\n\n${review()}\n\n${review()}\n`);
    expect(found.map((b) => b.status)).toEqual(['found', 'found']);
  });

  it('with no handback fence, or two, no review block is read', () => {
    expect(extractReviewBlocks(`${review()}\n`)).toEqual([]);
    expect(extractReviewBlocks(`${handback}\n${handback}\n${review()}\n`)).toEqual([]);
  });

  it('a block with a member the format does not have, a short sha or an unknown pusher is invalid', () => {
    const invalid = (text: string) => extractReviewBlocks(`${handback}\n\n${text}\n`)[0]?.status;
    expect(invalid(review(',"extra":1'))).toBe('invalid');
    expect(invalid(review().replace('"headCommit":"b1b1', '"headCommit":"b1'))).toBe('invalid');
    expect(invalid(review().replace('"pushedBy":"reviewer"', '"pushedBy":"agent"'))).toBe(
      'invalid',
    );
    expect(invalid(review().replace('"dunstanReview":"0.1"', '"dunstanReview":"0.2"'))).toBe(
      'invalid',
    );
    expect(invalid('```dunstan-review\n{"dunstanReview":')).toBe('invalid');
    expect(
      invalid(review(',"tests":[{"command":"pnpm test","count":3,"record":{"kind":"local"}}]')),
    ).toBe('found');
  });

  it('an invalid review block fails the chain, and the verdict is the one without it', async () => {
    const fake = fakeGitHub(scenarioOf('03-one-review-commit'));
    const text = `${handback}\n\n${review(',"extra":1')}\n`;
    const record = await checkPullRequest({
      readers: githubReaders(client(fake.fetch)),
      repository: REPO,
      number: 7,
      report: async () => ({
        bytes: new TextEncoder().encode(text),
        source: { kind: 'file', locator: 'report.md' },
      }),
      checker: checkerIdentity(import.meta.url),
      recordFile: 'record.json',
      reviewBlocks: true,
    });
    expect(record.predicate.reviewChain?.held).toBe(false);
    expect(record.predicate.reviewChain?.mismatch).toEqual({
      kind: 'review_block_invalid',
      block: 0,
      value: null,
    });
    expect(record.predicate.claims[0]?.reason).toBe('head_mismatch');
    expect(verifyRecord(JSON.parse(serializeRecord(record))).problems).toEqual([]);
  });
});

describe('review blocks: what the CLI and the Action print', () => {
  it('one line under the verdict: how many blocks, how many commits, whether the chain held', async () => {
    const held = (await run('04-two-pushes')).record;
    const broken = (await run('05-gap')).record;
    const none = (await run('02-handback-names-head')).record;
    const cli = (r: DunstanRecord) => renderRecord(r, { hasToken: true, caller: 'cli' });

    const heldLines = cli(held).split('\n');
    const at = heldLines.findIndex((l) => l.startsWith('verdict: '));
    expect(heldLines.slice(at, at + 3).join('\n')).toContain(
      'review blocks: 2 read, 2 commits declared, the chain held',
    );
    expect(cli(broken)).toContain(
      'review blocks: 1 read, 1 commit declared, the chain did not hold (review_chain_gap: commit_not_declared b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1, block 1)',
    );
    expect(cli(none)).not.toContain('review blocks:');
    expect(cli(held)).not.toContain("the agent's own");
    expect(cli((await run('12-agent-changed-review-file')).record)).toContain(
      "the chain held: the head b1b1b1b1b1b1 was reached from the handback block's a1a1a1a1a1a1 through them; 1 file a review block lists the agent's own commits also changed, still checked as the agent's",
    );
    for (const name of ['13-agent-compare-truncated', '14-agent-compare-unreadable']) {
      expect(cli((await run(name)).record)).toContain(
        "through them; the agent's own changed files were not read in full, so no file is declared by review",
      );
    }

    const summary = (r: DunstanRecord) =>
      renderSummary({
        conclusion: r.predicate.verdict === 'pass' ? 'success' : 'failure',
        title: 't',
        record: r,
        notes: [],
      } as unknown as Parameters<typeof renderSummary>[0]);
    expect(summary(held)).toContain('| Review blocks | 2 read, 2 commits declared, the chain held');
    expect(summary(broken)).toContain(
      '| Review blocks | 1 read, 1 commit declared, the chain did not hold',
    );
    expect(summary(none)).not.toContain('Review blocks');
  });
});
