// Commit trailers (DRAFT 0.2.0, spec D.16) through `dunstan check --trailers`: the pull request's
// commit message bodies are read with one fixed GraphQL query, only with the flag; the three kept
// keys are recorded as evidence in a DRAFT record that verifies offline and validates against the
// DRAFT schema; the claims and the verdict are those of the same check without the flag; and the
// trailers are printed after the verdict as context, never as evidence. Without the flag nothing is
// read and the record is the one main writes.
//
// DUNSTAN_TRAILERS_OUT=<file> also writes what the CLI printed for the fixture.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  basePullRequest,
  fakeGitHub,
  HEAD,
  REPO,
  type Scenario,
} from '../__tests__/fake-github.js';
import type { Evidence } from '../check/types.js';
import { COMMIT_TRAILERS_QUERY } from '../evidence/github.js';
import { GitHubClient } from '../evidence/http.js';
import { checkPullRequest, githubReaders } from '../pipeline/check-pull-request.js';
import { type DunstanRecord, serializeRecord } from '../record/build.js';
import { checkerIdentity } from '../record/checker.js';
import { DRAFT_PREDICATE_TYPE, PREDICATE_TYPE } from '../spec/constants.js';
import { validateDraftRecord, validateRecord } from '../spec/schema.js';
import { trailerContextLines } from './context.js';
import { main, USAGE } from './main.js';

const FIXTURE = JSON.parse(
  readFileSync(new URL('../../test/trailers/pull-request-commits.json', import.meta.url), 'utf8'),
) as { pages: unknown[] };

const LINK =
  'https://github.com/example-org/example-repo/agent-sessions/0f1e2d3c-4b5a-6978-8091-a2b3c4d5e6f7';
const ME = 'example-user <1+example-user@users.noreply.github.com>';
const BOT = 'Copilot <2+Copilot@users.noreply.github.com>';
const H12 = HEAD.slice(0, 12);

const FILES = [
  { filename: 'src/a.ts', status: 'modified' },
  { filename: 'src/b.ts', status: 'modified' },
];
const BLOCK = { dunstan: '0.1', headCommit: HEAD, filesChanged: FILES.map((f) => f.filename) };
const BODY = `Done.\n\n\`\`\`dunstan-handback\n${JSON.stringify(BLOCK)}\n\`\`\`\n`;

const scenario = (extra: Partial<Scenario> = {}): Scenario => ({
  pr: basePullRequest({ body: BODY, changed_files: FILES.length }),
  files: FILES,
  commitMessagePages: FIXTURE.pages,
  ...extra,
});

async function check(flags: string[], extra: Partial<Scenario> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dunstan-d16-'));
  try {
    const out = join(dir, 'r.json');
    let text = '';
    const fake = fakeGitHub(scenario(extra));
    const io = {
      out: (t: string) => {
        text += t;
      },
      err: (t: string) => {
        text += t;
      },
      env: { GITHUB_TOKEN: 'test-token' },
      artifact: import.meta.url,
      fetch: fake.fetch,
      readStdin: () => new Uint8Array(),
    };
    const code = await main(
      ['check', '--repo', REPO, '--pr', '7', '--report-pr-body', '--out', out, ...flags],
      io,
    );
    if (code === 3) return { code, text, record: undefined, verified: undefined, fake };
    const record = JSON.parse(readFileSync(out, 'utf8')) as DunstanRecord;
    const verified = await main(['verify', out], { ...io, out: () => {}, err: () => {} });
    return { code, text, record, verified, fake };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const trailersAsked = (graphql: string[]) => graphql.filter((b) => b.includes('messageBody'));

describe('the commit trailers query', () => {
  it('asks for each commit id and message body only, never the message or its headline', () => {
    expect(COMMIT_TRAILERS_QUERY).toContain('oid messageBody');
    expect(COMMIT_TRAILERS_QUERY).not.toMatch(/\bmessage\b|messageHeadline|messageHeadlineHTML/);
    expect(COMMIT_TRAILERS_QUERY).toContain('totalCount');
  });
});

describe('dunstan check --trailers', () => {
  it('is off by default: no read, no trailers member, a 0.1 record and no trailer line', async () => {
    const r = await check([]);
    expect(trailersAsked(r.fake.graphql)).toEqual([]);
    expect(r.record?.predicateType).toBe(PREDICATE_TYPE);
    expect(r.record?.predicate.evidence).not.toHaveProperty('trailers');
    expect(validateRecord(r.record)).toEqual([]);
    expect(r.text).not.toContain('trailer');
    expect(r.text).not.toContain('Agent-Logs-Url');
  });

  it("records the head commit's three trailers and nothing for the others, the verdict and claims unchanged", async () => {
    const off = await check([]);
    const on = await check(['--trailers']);
    expect(on.code).toBe(off.code);
    expect(on.verified).toBe(0);
    const p = on.record?.predicate;
    expect(on.record?.predicateType).toBe(DRAFT_PREDICATE_TYPE);
    expect(validateDraftRecord(on.record)).toEqual([]);
    expect(p?.evidence.trailers).toEqual({
      status: 'ok',
      commits: [
        {
          commit: HEAD,
          trailers: [
            { key: 'Agent-Logs-Url', value: LINK },
            { key: 'Co-Authored-By', value: ME },
            { key: 'Co-Authored-By', value: BOT },
          ],
          leftOut: { trailers: 0, characters: 0 },
        },
      ],
    });
    expect(p?.claims).toEqual(off.record?.predicate.claims);
    expect(p?.verdict).toBe(off.record?.predicate.verdict);
    expect(p?.block).toEqual(off.record?.predicate.block);
    // Two pages, one query each, the second at the cursor the first ended with.
    const asked = trailersAsked(on.fake.graphql).map((b) => JSON.parse(b).variables.after);
    expect(asked).toEqual([null, 'Mg']);
    // The read is a source of the evidence, as every read is.
    expect(p?.evidence.sources.map((s) => s.locator)).toContain(
      `POST /graphql repository(${REPO}).pullRequest(7).commits.messageBody(after:Mg)`,
    );
  });

  it('prints each trailer after the verdict as context: not fetched, not evidence', async () => {
    const on = await check(['--trailers']);
    const out = process.env.DUNSTAN_TRAILERS_OUT;
    if (out !== undefined && out !== '') writeFileSync(out, on.text);
    const context =
      '\ncommit trailers (context, not part of the verdict):\n' +
      `  Agent-Logs-Url, declared by commit ${H12} (a link the commit declares; not fetched; not evidence): ${LINK}\n` +
      `  declared authorship, commit ${H12}: Co-Authored-By: ${ME}\n` +
      `  declared authorship, commit ${H12}: Co-Authored-By: ${BOT}\n`;
    expect(on.text).toContain(context);
    expect(on.text.indexOf('verdict: ')).toBeLessThan(on.text.indexOf(context));
    expect(on.text).toContain('not fetched; not evidence');
  });

  it('is never followed: no request goes to the link a trailer declares', async () => {
    const on = await check(['--trailers']);
    expect(on.fake.requests.some((r) => r.includes('agent-sessions'))).toBe(false);
  });

  it('records a read GitHub answers with an error as unreadable, and prints it; the verdict is unchanged', async () => {
    const off = await check([]);
    const on = await check(['--trailers'], {
      commitMessagePages: [{ errors: [{ message: 'Something went wrong' }] }],
    });
    expect(on.record?.predicate.evidence.trailers).toEqual({
      status: 'unreadable',
      source: 'pull_request_commits',
      reason: 'read_failed',
    });
    expect(on.record?.predicate.claims).toEqual(off.record?.predicate.claims);
    expect(on.record?.predicate.verdict).toBe(off.record?.predicate.verdict);
    expect(on.verified).toBe(0);
    expect(validateDraftRecord(on.record)).toEqual([]);
    expect(on.text).toContain('  commit trailers: unreadable (read_failed)\n');
  });

  it('records a read that fails as unreadable', async () => {
    const on = await check(['--trailers'], { commitMessagesStatus: 404 });
    expect(on.record?.predicate.evidence.trailers).toMatchObject({
      status: 'unreadable',
      reason: 'read_failed',
    });
  });

  it('records a list short of the count GitHub gives (more than 250 commits) as unreadable', async () => {
    const short = structuredClone(FIXTURE.pages) as {
      data: { repository: { pullRequest: { commits: { totalCount: number } } } };
    }[];
    for (const page of short) page.data.repository.pullRequest.commits.totalCount = 300;
    const off = await check([]);
    const on = await check(['--trailers'], { commitMessagePages: short });
    expect(on.record?.predicate.evidence.trailers).toEqual({
      status: 'unreadable',
      source: 'pull_request_commits',
      reason: 'commits_short_of_total',
    });
    expect(on.record?.predicate.claims).toEqual(off.record?.predicate.claims);
    expect(on.record?.predicate.verdict).toBe(off.record?.predicate.verdict);
    expect(on.text).toContain('  commit trailers: unreadable (commits_short_of_total)\n');
  });

  it('reads nothing for a report with no block', async () => {
    const on = await check(['--trailers'], {
      pr: basePullRequest({ body: 'no block', changed_files: 2 }),
    });
    expect(trailersAsked(on.fake.graphql)).toEqual([]);
    expect(on.record?.predicate.evidence).not.toHaveProperty('trailers');
  });

  it('is refused for a GitLab merge request', async () => {
    const r = await check(['--trailers', '--gitlab-project', 'g/p', '--mr', '1']);
    expect(r.code).toBe(3);
    expect(r.text).toMatch(/a GitLab merge request is checked without .*--trailers/);
  });

  it('is in the usage text', () => {
    expect(USAGE).toContain('[--trailers]');
    expect(USAGE).toContain('--trailers also reads');
  });
});

describe('without --trailers, the record main writes', () => {
  const client = (fetchFn: typeof fetch) =>
    new GitHubClient({
      token: 't',
      fetch: fetchFn,
      sleep: async () => {},
      now: () => new Date('2026-12-10T09:00:00Z'),
      warn: () => {},
    });
  // `declared` false: GitHub holds no answer to the trailers query at all.
  const run = async (declared: boolean, trailers?: boolean) => {
    const s = scenario();
    if (!declared) delete s.commitMessagePages;
    const fake = fakeGitHub(s);
    const record = await checkPullRequest({
      readers: githubReaders(client(fake.fetch)),
      repository: REPO,
      number: 7,
      report: async (pr) => ({
        bytes: new TextEncoder().encode(pr.body ?? ''),
        source: { kind: 'pr-body', locator: `GET /repos/${REPO}/pulls/7#body` },
      }),
      checker: checkerIdentity(import.meta.url),
      recordFile: 'record.json',
      ...(trailers === undefined ? {} : { trailers }),
    });
    return { record, requests: fake.requests };
  };

  it('is byte-identical whatever the commits declare, with the same requests', async () => {
    const plain = await run(false);
    const declared = await run(true);
    const off = await run(true, false);
    expect(serializeRecord(declared.record)).toBe(serializeRecord(plain.record));
    expect(serializeRecord(off.record)).toBe(serializeRecord(plain.record));
    expect(declared.requests).toEqual(plain.requests);
    expect(off.requests).toEqual(plain.requests);
    expect(plain.record.predicateType).toBe(PREDICATE_TYPE);
  });

  it('with them, differs only in the trailers, their source, the DRAFT marker and the evidence digest', async () => {
    const plain = await run(true);
    const on = await run(true, true);
    const stripped = structuredClone(on.record);
    const evidence = stripped.predicate.evidence as Evidence;
    delete evidence.trailers;
    evidence.sources = evidence.sources.filter((s) => !s.locator.includes('messageBody'));
    stripped.predicateType = plain.record.predicateType;
    stripped.predicate.spec = plain.record.predicate.spec;
    stripped.predicate.digests.evidence = plain.record.predicate.digests.evidence;
    expect(stripped).toEqual(plain.record);
    expect(on.record.predicate.digests.evidence).not.toBe(plain.record.predicate.digests.evidence);
  });
});

describe('the trailer context, from the record', () => {
  const OTHER = '2222222222222222222222222222222222222222';
  const OLDEST = '1111111111111111111111111111111111111111';
  const withTrailers = async (trailers: Evidence['trailers']) => {
    const r = await check(['--trailers']);
    const record = r.record as DunstanRecord;
    if (trailers === undefined) delete record.predicate.evidence.trailers;
    else record.predicate.evidence.trailers = trailers;
    return trailerContextLines(record);
  };

  it('prints a value repeated across commits once, with every commit, head commit first', async () => {
    expect(
      await withTrailers({
        status: 'ok',
        commits: [
          {
            commit: OLDEST,
            trailers: [{ key: 'Co-Authored-By', value: ME }],
            leftOut: { trailers: 0, characters: 0 },
          },
          {
            commit: OTHER,
            trailers: [{ key: 'Assisted-by', value: BOT }],
            leftOut: { trailers: 0, characters: 0 },
          },
          {
            commit: HEAD,
            trailers: [
              { key: 'Agent-Logs-Url', value: 'http://example.com/x', note: 'not a link' },
              { key: 'Co-Authored-By', value: ME },
            ],
            leftOut: { trailers: 2, characters: 40 },
          },
        ],
      }),
    ).toEqual([
      `Agent-Logs-Url, declared by commit ${H12} (not a link; not fetched; not evidence): http://example.com/x`,
      `declared authorship, commits ${H12}, ${OLDEST.slice(0, 12)}: Co-Authored-By: ${ME}`,
      `commit ${H12}: 2 trailers left out (over 20), 40 characters cut (values over 500)`,
      `declared authorship, commit ${OTHER.slice(0, 12)}: Assisted-by: ${BOT}`,
    ]);
  });

  it('says so when no commit declares any of the three', async () => {
    expect(await withTrailers({ status: 'ok', commits: [] })).toEqual([
      'commit trailers: none of Agent-Logs-Url, Co-Authored-By or Assisted-by declared',
    ]);
  });

  it('escapes control characters a value holds, so a commit cannot write to the terminal', async () => {
    expect(
      await withTrailers({
        status: 'ok',
        commits: [
          {
            commit: HEAD,
            trailers: [{ key: 'Assisted-by', value: 'tool \u001b[31mred\u001b[0m\u0007' }],
            leftOut: { trailers: 0, characters: 0 },
          },
        ],
      }),
    ).toEqual([
      `declared authorship, commit ${H12}: Assisted-by: tool \\u001b[31mred\\u001b[0m\\u0007`,
    ]);
  });

  it('prints nothing for a record without them', async () => {
    expect(await withTrailers(undefined)).toEqual([]);
  });
});

describe('the DRAFT schema for evidence.trailers', () => {
  const recordWith = async (trailers: unknown) => {
    const r = await check(['--trailers']);
    const record = r.record as DunstanRecord;
    (record.predicate.evidence as unknown as Record<string, unknown>).trailers = trailers;
    return record;
  };
  const one = (t: Record<string, unknown>) => ({
    status: 'ok',
    commits: [{ commit: HEAD, trailers: [t], leftOut: { trailers: 0, characters: 0 } }],
  });

  it.each([
    ['a key that is not one of the three', one({ key: 'Signed-off-by', value: 'x' })],
    [
      'a note on a key other than Agent-Logs-Url',
      one({ key: 'Assisted-by', value: 'x', note: 'not a link' }),
    ],
    ['a value over 500 characters', one({ key: 'Assisted-by', value: 'x'.repeat(501) })],
    ['an empty value', one({ key: 'Assisted-by', value: '' })],
    [
      'a commit with no trailer',
      {
        status: 'ok',
        commits: [{ commit: HEAD, trailers: [], leftOut: { trailers: 0, characters: 0 } }],
      },
    ],
    ['an unreadable read with no reason', { status: 'unreadable', source: 'pull_request_commits' }],
  ])('refuses %s', async (_, trailers) => {
    expect(validateDraftRecord(await recordWith(trailers))).not.toEqual([]);
  });
});
