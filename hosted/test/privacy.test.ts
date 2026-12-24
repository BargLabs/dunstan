// What the hosted tier keeps (docs/hosted.md, "What is kept, and for how long"): commit author
// names and emails never enter the snapshot, and report text is never stored. GitHub answers from
// recorded responses that carry author and committer names and emails, diff patches and file URLs;
// none of them reaches the record, the stored object or the response.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fakeGitHub, type Scenario } from '../../src/__tests__/fake-github.js';
import { GitHubClient } from '../../src/evidence/http.js';
import { checkPullRequest, githubReaders } from '../../src/pipeline/check-pull-request.js';
import { serializeRecord } from '../../src/record/build.js';
import { handle } from '../src/app.js';
import { GuardedTransport } from '../src/transport.js';
import {
  checkRequest,
  type Emulated,
  emulators,
  fakeNetwork,
  installationPayload,
  issueKey,
  PR,
  postedFixtureLog,
  REPO,
  ROOT,
  recorded,
  SCENARIO_BLOCK,
  SESSION_LOG_ROOT,
  webhook,
} from './support.js';

const CHECKER = { name: 'dunstan', version: '0.1.0', digest: { sha256: 'e'.repeat(64) } };
const REPORT_SENTENCE = 'The quarterly migration for the Lisbon office finished at 14:02.';

// Every author or committer name and email in the recorded responses, and the content they carry.
function personalAndContent(): string[] {
  const found = new Set<string>();
  const walk = (value: unknown, key = ''): void => {
    if (Array.isArray(value)) {
      for (const v of value) walk(v);
    } else if (value !== null && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) walk(v, k);
    } else if (typeof value === 'string' && ['name', 'email', 'patch', 'message'].includes(key)) {
      found.add(value);
    }
  };
  for (const name of ['git-commit', 'compare', 'pull-files']) walk(JSON.parse(recorded(name)));
  // Keep only values that are personal data or content, not ordinary words the record also holds.
  return [...found].filter((v) => v.includes('@') || v.includes(' '));
}

let emulated: Emulated;
let response: string;
let storedObjects: string[];

beforeAll(async () => {
  emulated = await emulators();
  const deps = { checker: CHECKER, network: fakeNetwork().fetch, now: () => new Date() };
  await handle(await webhook('installation', installationPayload('created')), emulated.env, deps);
  const key = await issueKey(emulated.env.DB);
  const report = `${REPORT_SENTENCE}\n\n\`\`\`dunstan-handback\n${JSON.stringify(SCENARIO_BLOCK)}\n\`\`\`\n`;
  const answer = await handle(
    checkRequest(key, { repository: REPO, pullRequest: PR, report }),
    emulated.env,
    deps,
  );
  expect(answer.status).toBe(200);
  response = await answer.text();
  const listed = await emulated.env.RECORDS.list({ prefix: 'records/' });
  storedObjects = await Promise.all(
    listed.objects.map(async (o) => (await emulated.env.RECORDS.get(o.key))?.text() ?? ''),
  );
});
afterAll(async () => {
  await emulated.mf.dispose();
});

describe('what the hosted tier keeps', () => {
  const needles = personalAndContent();

  it('has author names, emails and patches in the recorded responses to look for', () => {
    expect(needles).toEqual(
      expect.arrayContaining(['Monalisa Octocat', 'octocat@github.com', 'support@github.com']),
    );
    expect(needles.some((n) => n.startsWith('@@'))).toBe(true);
  });

  it('stores exactly one object, and it holds no author name, email, patch or commit message', () => {
    expect(storedObjects).toHaveLength(1);
    for (const needle of needles) expect(storedObjects[0]).not.toContain(needle);
  });

  it('returns no author name, email, patch or commit message', () => {
    for (const needle of needles) expect(response).not.toContain(needle);
  });

  it('never stores the report text, only its SHA-256', () => {
    expect(storedObjects[0]).not.toContain(REPORT_SENTENCE);
    expect(storedObjects[0]).not.toContain('quarterly migration');
    const record = JSON.parse(JSON.parse(storedObjects[0] as string).record);
    expect(record.predicate.report.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('stores the record bytes and the signature and nothing else', () => {
    expect(Object.keys(JSON.parse(storedObjects[0] as string)).sort()).toEqual([
      'record',
      'signature',
    ]);
  });
});

// Session logs posted inline (DRAFT 0.2.0, D.17): the raw log, its base64 form, the
// sessionLogRoot value and the uri's query string reach no stored object, no D1 row, no response
// (but for the record's own members) and no console line, on success and on every refusal. The
// record keeps each log's sha256, session ids, tool event classes, written paths and counts.
describe('what the hosted tier keeps of a session log', () => {
  const ROOT_VALUE = SESSION_LOG_ROOT;
  const QUERY = 'sig=QUERYSECRET-7f3a';
  const commands = postedFixtureLog(
    'cursor-commands.json',
    `https://logs.example.com/runs/812/cursor-commands.json?${QUERY}`,
  );
  const prose = postedFixtureLog('cursor-prose.json', `cursor-prose.json?${QUERY}`);
  const events = postedFixtureLog('cursor-write-events.json', `events.json?${QUERY}`);
  const PROMPT = 'I changed src/a.ts and all tests pass';
  const needles = [
    'abc123',
    PROMPT,
    'all tests pass in',
    '/home/dev',
    ROOT_VALUE,
    'QUERYSECRET',
    'logs.example.com',
    commands.bytes,
    prose.bytes,
    events.bytes,
    // A stretch of each base64 form, in case a part of one is written.
    commands.bytes.slice(40, 80),
    prose.bytes.slice(40, 80),
    events.bytes.slice(40, 80),
  ];

  let env: Emulated;
  let key: string;
  beforeAll(async () => {
    env = await emulators();
    const deps = { checker: CHECKER, network: fakeNetwork().fetch, now: () => new Date() };
    await handle(await webhook('installation', installationPayload('created')), env.env, deps);
    key = await issueKey(env.env.DB);
  });
  afterAll(async () => {
    await env.mf.dispose();
  });

  // Everything the request left: the response text, every stored object, every D1 row and every
  // console call made while it ran.
  async function traces(
    body: unknown,
  ): Promise<{ status: number; response: string; kept: string[] }> {
    const logged: unknown[][] = [];
    const spies = (['log', 'error', 'warn', 'info', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
        logged.push(args);
      }),
    );
    let answer: Response;
    try {
      const deps = { checker: CHECKER, network: fakeNetwork().fetch, now: () => new Date() };
      answer = await handle(checkRequest(key, body), env.env, deps);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    const listed = await env.env.RECORDS.list();
    const objects = await Promise.all(
      listed.objects.map(
        async (o) => `${o.key} ${(await (await env.env.RECORDS.get(o.key))?.text()) ?? ''}`,
      ),
    );
    const tables = await env.env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
    ).all<{ name: string }>();
    const rows: string[] = [];
    for (const { name } of tables.results) {
      const all = await env.env.DB.prepare(`SELECT * FROM ${name}`).all();
      rows.push(`${name} ${JSON.stringify(all.results)}`);
    }
    expect(tables.results.map((t) => t.name)).toEqual(
      expect.arrayContaining(['installations', 'api_keys', 'claim_meter_prs', 'free_cap_leases']),
    );
    return {
      status: answer.status,
      response: await answer.text(),
      kept: [...objects, ...rows, ...logged.map((args) => args.map(String).join(' '))],
    };
  }

  function expectNone(where: string[], label: string) {
    for (const text of where)
      for (const needle of needles) expect(text, label).not.toContain(needle);
  }

  it('keeps none of it from a check that succeeds, and keeps the extracted fields', async () => {
    const { status, response, kept } = await traces({
      repository: REPO,
      pullRequest: PR,
      block: SCENARIO_BLOCK,
      sessionLogs: [commands, prose],
      sessionLogRoot: ROOT_VALUE,
    });
    expect(status).toBe(200);
    expect(kept.some((k) => k.startsWith('records/'))).toBe(true);
    expectNone(kept, 'stored, a D1 row or logged');
    expectNone([response], 'the response');
    const record = JSON.parse(JSON.parse(response).record);
    const logs = record.predicate.evidence.sessionLogs;
    expect(logs.map((l: { sha256: string }) => l.sha256)).toEqual([commands.sha256, prose.sha256]);
    // The shell command is kept as its class, never its text; the write as its repository path.
    const kinds = logs[0].events.map((e: Record<string, unknown>) =>
      Object.keys(e).sort().join(','),
    );
    expect(kinds.length).toBeGreaterThan(0);
    expect(JSON.stringify(logs)).toContain('src/a.ts');
    expect(JSON.stringify(logs)).not.toContain('pnpm test');
    expect(JSON.stringify(logs)).not.toContain('curl');
  });

  for (const [name, sessionLogs, status] of [
    ['a digest mismatch', [commands, { ...prose, sha256: commands.sha256 }], 400],
    ['an unreadable log', [commands, events], 400],
    ['a shape refusal', [commands, { ...prose, extra: 1 }], 400],
  ] as const) {
    it(`keeps none of it from ${name}`, async () => {
      const {
        status: got,
        response,
        kept,
      } = await traces({
        repository: REPO,
        pullRequest: PR + 1,
        block: SCENARIO_BLOCK,
        sessionLogs,
        sessionLogRoot: ROOT_VALUE,
      });
      expect(got).toBe(status);
      expectNone(kept, 'stored, a D1 row or logged');
      expectNone([response], 'the response');
    });
  }

  it('keeps none of it from a 413', async () => {
    const padded = {
      repository: REPO,
      pullRequest: PR + 1,
      report: 'x'.repeat(17 * 1024 * 1024),
      sessionLogs: [commands, prose],
      sessionLogRoot: ROOT_VALUE,
    };
    const { status, response, kept } = await traces(padded);
    expect(status).toBe(413);
    expectNone(kept, 'stored, a D1 row or logged');
    expectNone([response], 'the response');
    const besides = await traces({ ...padded, report: 'x'.repeat(1024 * 1024 + 1) });
    expect(besides.status).toBe(413);
    expectNone(besides.kept, 'stored, a D1 row or logged');
    expectNone([besides.response], 'the response');
  });
});

// Comparison 0.3.0: the advisory's path query, sent through the guarded transport, brings back the
// type of the object at the head and nothing else. Here GitHub answers it with a blob's content
// beside its type; none of it reaches the record.
describe('the path query keeps only the type', () => {
  const CONTENT = 'const PRIVATE_LINE = "never in a record";';
  const OID = '0123abcd'.repeat(5);

  it('records Blob, Tree or null for each path, and no content, size or object id', async () => {
    const base = fakeNetwork();
    const network = (async (input: string | URL | Request, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      if (body.includes('object(expression')) {
        const object = {
          __typename: 'Blob',
          text: CONTENT,
          byteSize: CONTENT.length,
          isBinary: false,
          oid: OID,
        };
        return new Response(JSON.stringify({ data: { repository: { object } } }), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      }
      return base.fetch(input, init);
    }) as typeof fetch;
    const transport = new GuardedTransport(network, async () => {});
    const client = new GitHubClient({
      token: 'ghs_x',
      fetch: transport.fetch,
      sleep: transport.sleep,
      warn: () => {},
    });
    const report = `I changed file1.txt and updated docs/notes.md.\n\n\`\`\`dunstan-handback\n${JSON.stringify(SCENARIO_BLOCK)}\n\`\`\`\n`;
    const record = await checkPullRequest({
      readers: githubReaders(client),
      repository: REPO,
      number: PR,
      report: async () => ({
        bytes: new TextEncoder().encode(report),
        source: { kind: 'api', locator: 'POST /v0.1/check#report' },
      }),
      checker: CHECKER,
      recordFile: 'r.json',
      advisory: true,
    });
    // The query was on the allowlist, and was asked once, for the path not among the changed files.
    expect(transport.refused).toEqual([]);
    expect(record.predicate.advisory?.pathsAtHead).toEqual([
      { path: 'docs/notes.md', status: 'ok', object: 'Blob' },
    ]);
    const bytes = serializeRecord(record);
    for (const needle of [CONTENT, 'PRIVATE_LINE', 'byteSize', 'isBinary', OID]) {
      expect(bytes).not.toContain(needle);
    }
  });
});

// DRAFT D.18: REST commit and compare answers used for review blocks carry author/committer names,
// emails, commit messages and diff patches; none of them reaches the record, stored object or
// response.
describe('what the hosted tier keeps of review-block reads', () => {
  const AUTHOR_NAME = 'Ada Lovelace';
  const AUTHOR_EMAIL = 'ada@example.org';
  const AUTHOR_LOGIN = 'ada-reviewer';
  const COMMITTER_NAME = 'Charles Babbage';
  const COMMITTER_EMAIL = 'charles@example.org';
  const COMMITTER_LOGIN = 'charles-committer';
  const COMMIT_MSG = 'Fix secret review note for Lisbon deployment';
  const DIFF_PATCH = '@@ -1,2 +1,3 @@\n+const REVIEW_SECRET = "never-stored";';
  const REPORT_PROSE = 'Private reviewer rationale for the Lisbon roll-forward.';

  let env: Emulated;
  let key: string;
  beforeAll(async () => {
    env = await emulators();
    const app = fakeNetwork();
    const depsInit = { checker: CHECKER, network: app.fetch, now: () => new Date() };
    await handle(await webhook('installation', installationPayload('created')), env.env, depsInit);
    key = await issueKey(env.env.DB);
  });
  afterAll(async () => {
    await env.mf.dispose();
  });

  it('keeps no author or committer name, email, login, commit message, patch or report prose', async () => {
    const app = fakeNetwork();
    const fixture = JSON.parse(
      readFileSync(join(ROOT, 'fixtures/review-blocks/03-one-review-commit/case.json'), 'utf8'),
    ) as { report: string[]; scenario: Scenario };
    const gh = fakeGitHub(fixture.scenario);
    const network = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(url).pathname;
      if (path.startsWith('/app/')) return app.fetch(input, init);
      const res = await gh.fetch(input, init);
      if (!res.ok) return res;
      const body = (await res.json()) as Record<string, unknown>;
      if (path.includes('/commits/') || path.includes('/compare/')) {
        body.author = { login: AUTHOR_LOGIN };
        body.committer = { login: COMMITTER_LOGIN };
        body.commit = {
          author: { name: AUTHOR_NAME, email: AUTHOR_EMAIL },
          committer: { name: COMMITTER_NAME, email: COMMITTER_EMAIL },
          message: COMMIT_MSG,
        };
        if (Array.isArray(body.files)) {
          for (const f of body.files as Record<string, unknown>[]) f.patch = DIFF_PATCH;
        }
        if (Array.isArray(body.commits)) {
          for (const c of body.commits as Record<string, unknown>[]) {
            c.author = { login: AUTHOR_LOGIN };
            c.committer = { login: COMMITTER_LOGIN };
            c.commit = {
              author: { name: AUTHOR_NAME, email: AUTHOR_EMAIL },
              committer: { name: COMMITTER_NAME, email: COMMITTER_EMAIL },
              message: COMMIT_MSG,
            };
          }
        }
      }
      return new Response(JSON.stringify(body), {
        status: res.status,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }) as typeof fetch;

    const logged: unknown[][] = [];
    const spies = (['log', 'error', 'warn', 'info', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
        logged.push(args);
      }),
    );
    let answer: Response;
    try {
      answer = await handle(
        checkRequest(key, {
          repository: REPO,
          pullRequest: 7,
          report: `${REPORT_PROSE}\n\n${fixture.report.join('\n')}`,
        }),
        env.env,
        { checker: CHECKER, network, now: () => new Date('2026-12-19T09:00:00Z') },
      );
    } finally {
      for (const s of spies) s.mockRestore();
    }
    expect(answer.status).toBe(200);
    const text = await answer.text();
    const listed = await env.env.RECORDS.list({ prefix: 'records/' });
    expect(listed.objects).toHaveLength(1);
    const storedObj =
      (await (await env.env.RECORDS.get(listed.objects[0]?.key as string))?.text()) ?? '';
    const tables = await env.env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
    ).all<{ name: string }>();
    const rows: string[] = [];
    for (const { name } of tables.results) {
      const all = await env.env.DB.prepare(`SELECT * FROM ${name}`).all();
      rows.push(`${name} ${JSON.stringify(all.results)}`);
    }
    const logText = logged.map((args) => args.map(String).join(' ')).join('\n');
    const record = JSON.parse(JSON.parse(storedObj).record);
    expect(record.predicate.reviewChain?.held).toBe(true);
    const needles = [
      AUTHOR_NAME,
      AUTHOR_EMAIL,
      AUTHOR_LOGIN,
      COMMITTER_NAME,
      COMMITTER_EMAIL,
      COMMITTER_LOGIN,
      COMMIT_MSG,
      DIFF_PATCH,
      'REVIEW_SECRET',
      REPORT_PROSE,
      'Reviewer push:',
    ];
    for (const needle of needles) {
      expect(text, `response: ${needle}`).not.toContain(needle);
      expect(storedObj, `stored: ${needle}`).not.toContain(needle);
      expect(rows.join('\n'), `D1: ${needle}`).not.toContain(needle);
      expect(logText, `console: ${needle}`).not.toContain(needle);
    }
  });
});
