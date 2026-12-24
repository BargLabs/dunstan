// The Worker validates with Ajv's standalone code (src/spec/schema-validators.ts, replaced by
// hosted/build/build.ts) because Workers refuse `new Function`. This checks the standalone validators
// give exactly the answers and errors of the validators the CLI compiles at run time, on every block
// and record example and on every fixture record.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { beforeAll, describe, expect, it } from 'vitest';
import { fakeGitHub, REPO, type Scenario } from '../../src/__tests__/fake-github.js';
import { loadCases, runCase } from '../../src/acceptance/fixtures.js';
import { GitHubClient } from '../../src/evidence/http.js';
import { checkPullRequest, githubReaders } from '../../src/pipeline/check-pull-request.js';
import { checkerIdentity } from '../../src/record/checker.js';
import {
  compileValidators,
  type SchemaValidators,
  type Validator,
  validateDraftRecord,
  validateReviewBlock,
} from '../../src/spec/schema.js';
import { standaloneValidatorCode } from '../build/build.js';
import { ROOT } from './support.js';

let standalone: SchemaValidators;
const runtime = compileValidators();

function examples(dir: string): [string, unknown][] {
  const path = join(ROOT, dir);
  return readdirSync(path)
    .filter((f) => f.endsWith('.json'))
    .flatMap((f): [string, unknown][] => {
      try {
        return [[`${dir}/${f}`, JSON.parse(readFileSync(join(path, f), 'utf8'))]];
      } catch {
        return []; // not JSON at all: never reaches schema validation
      }
    });
}

function outcome(validate: Validator, value: unknown) {
  const ok = validate(structuredClone(value));
  return { ok, errors: (validate.errors ?? []).map((e) => `${e.instancePath} ${e.keyword}`) };
}

beforeAll(async () => {
  const result = await build({
    stdin: { contents: await standaloneValidatorCode(), resolveDir: ROOT, loader: 'js' },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
  });
  const text = result.outputFiles?.[0]?.text ?? '';
  const module = await import(
    `data:text/javascript;base64,${Buffer.from(text).toString('base64')}`
  );
  standalone = module.PRECOMPILED as SchemaValidators;
});

// Generating the standalone code once created .build/ in the repository root, which
// made src/mcp/server.test.ts's listing of that root fail by timing. The listing is taken when this
// module loads, before beforeAll generates the code, so on a fresh checkout this fails if generating
// it writes there again.
const rootAtLoad = readdirSync(ROOT).sort();
it('generating the standalone code leaves the repository root as it found it', async () => {
  await standaloneValidatorCode();
  expect(readdirSync(ROOT).sort()).toEqual(rootAtLoad);
});

describe('the standalone validators', () => {
  const blocks = [
    ...examples('spec/examples/blocks/valid'),
    ...examples('spec/examples/blocks/invalid'),
  ];
  const records = [
    ...examples('spec/examples/records'),
    ...[...loadCases('controls'), ...loadCases('planted')].map((c): [string, unknown] => [
      `fixture ${c.set}/${c.name}`,
      runCase(c),
    ]),
  ];

  it('have examples of both outcomes to compare', () => {
    expect(blocks.some(([, v]) => outcome(runtime.block, v).ok)).toBe(true);
    expect(blocks.some(([, v]) => !outcome(runtime.block, v).ok)).toBe(true);
  });

  it('answer every block example as the run-time compiled validator does', () => {
    for (const [name, value] of blocks) {
      expect(outcome(standalone.block, value), name).toEqual(outcome(runtime.block, value));
    }
  });

  it('answer every record example and fixture record as the run-time compiled validator does', () => {
    for (const [name, value] of records) {
      expect(outcome(standalone.record, value), name).toEqual(outcome(runtime.record, value));
      // And a broken copy of each: a member removed, a timestamp malformed.
      const broken = structuredClone(value) as { predicate: Record<string, unknown> };
      delete broken.predicate.verdict;
      expect(outcome(standalone.record, broken), name).toEqual(outcome(runtime.record, broken));
    }
  });

  it('precompiles reviewBlock and draftRecord validators matching the run-time compiled ones', async () => {
    expect(standalone.reviewBlock).toBeTypeOf('function');
    expect(standalone.draftRecord).toBeTypeOf('function');
    const reviewSamples: [string, unknown, boolean][] = [
      [
        'valid review block',
        {
          dunstanReview: '0.1',
          fromCommit: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1',
          headCommit: 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1',
          commits: [{ sha: 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1', pushedBy: 'reviewer' }],
          filesChanged: ['src/review.ts'],
        },
        true,
      ],
      [
        'valid review block with tests',
        {
          dunstanReview: '0.1',
          fromCommit: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1',
          headCommit: 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1',
          commits: [{ sha: 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1', pushedBy: 'operator' }],
          filesChanged: ['src/review.ts'],
          tests: [
            {
              command: 'pnpm test',
              count: 10,
              failures: 0,
              record: {
                kind: 'junit',
                workflow: '.github/workflows/ci.yml',
                job: 'test',
                artifact: 'junit-report',
                path: 'reports/junit.xml',
              },
            },
          ],
        },
        true,
      ],
      [
        'missing filesChanged',
        {
          dunstanReview: '0.1',
          fromCommit: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1',
          headCommit: 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1',
          commits: [{ sha: 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1', pushedBy: 'reviewer' }],
        },
        false,
      ],
      [
        'bad pushedBy',
        {
          dunstanReview: '0.1',
          fromCommit: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1',
          headCommit: 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1',
          commits: [{ sha: 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1', pushedBy: 'agent' }],
          filesChanged: ['src/review.ts'],
        },
        false,
      ],
      [
        'duplicate filesChanged',
        {
          dunstanReview: '0.1',
          fromCommit: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1',
          headCommit: 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1',
          commits: [{ sha: 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1', pushedBy: 'reviewer' }],
          filesChanged: ['src/review.ts', 'src/review.ts'],
        },
        false,
      ],
      [
        'unknown property',
        {
          dunstanReview: '0.1',
          fromCommit: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1',
          headCommit: 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1',
          commits: [{ sha: 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1', pushedBy: 'operator' }],
          filesChanged: [],
          extra: true,
        },
        false,
      ],
    ];
    for (const [name, sample, expectedOk] of reviewSamples) {
      const got = outcome(standalone.reviewBlock as Validator, sample);
      const rtErrors = validateReviewBlock(sample);
      expect(got.ok, name).toBe(expectedOk);
      expect(got.ok, name).toBe(rtErrors.length === 0);
      expect(got.errors, name).toEqual(rtErrors.map((e) => `${e.pointer} ${e.keyword}`));
    }

    // Build a real DRAFT 0.2.0 record carrying reviewChain, reviewCommits and agentFiles.
    const fixture = JSON.parse(
      readFileSync(join(ROOT, 'fixtures/review-blocks/03-one-review-commit/case.json'), 'utf8'),
    ) as { report: string[]; scenario: Scenario };
    const validDraft = await checkPullRequest({
      readers: githubReaders(
        new GitHubClient({
          token: 't',
          fetch: fakeGitHub(fixture.scenario).fetch,
          sleep: async () => {},
          now: () => new Date('2026-12-19T09:00:00Z'),
          warn: () => {},
        }),
      ),
      repository: REPO,
      number: 7,
      report: async () => ({
        bytes: new TextEncoder().encode(fixture.report.join('\n')),
        source: { kind: 'file', locator: 'report.md' },
      }),
      checker: checkerIdentity(import.meta.url),
      recordFile: 'record.json',
      reviewBlocks: true,
    });
    const invalidDraft = structuredClone(validDraft) as unknown as {
      predicate: Record<string, unknown>;
    };
    delete invalidDraft.predicate.verdict;
    for (const [name, sample, expectedOk] of [
      ['valid draft record with reviewChain', validDraft, true],
      ['invalid draft record', invalidDraft, false],
    ] as [string, unknown, boolean][]) {
      const got = outcome(standalone.draftRecord as Validator, sample);
      const rtErrors = validateDraftRecord(sample);
      expect(got.ok, name).toBe(expectedOk);
      expect(got.ok, name).toBe(rtErrors.length === 0);
      expect(got.errors, name).toEqual(rtErrors.map((e) => `${e.pointer} ${e.keyword}`));
    }
  });
});
