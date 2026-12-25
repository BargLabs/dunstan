// Session logs posted inline to POST /v0.1/check (DRAFT 0.2.0, spec D.17; docs/hosted.md, "The
// API"): each log's bytes, standard base64 with padding, its SHA-256 and its uri, which is the log's
// name only and is never fetched. Every refusal comes before any GitHub read and before selection,
// so a refused request gets no verdict, no record, no ledger row and no lease. The log is read by
// readSessionLog, unchanged: a log with `events` in place of `timeline` is unreadable, never an
// empty session.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DunstanRecord } from '../../src/record/build.js';
import { DRAFT_PREDICATE_TYPE } from '../../src/spec/constants.js';
import { validateDraftRecord } from '../../src/spec/schema.js';
import * as hostedBuild from '../build/build.js';
import { type Deps, handle } from '../src/app.js';
import * as check from '../src/check.js';
import { HttpError } from '../src/http.js';
import {
  type Answer,
  checkRequest,
  type Emulated,
  emulators,
  fakeNetwork,
  INSTALLATION,
  installationPayload,
  issueKey,
  PR,
  postedFixtureLog,
  postedLog,
  REPO,
  recorded,
  recordedGitHub,
  SCENARIO_BLOCK,
  SESSION_LOG_ROOT,
  SESSION_LOGS,
  webhook,
} from './support.js';

const CHECKER = { name: 'dunstan', version: '0.1.32', digest: { sha256: 'c'.repeat(64) } };
const NOW = new Date('2026-10-04T12:00:00Z');
const MiB = 1024 * 1024;
const BASE = { repository: REPO, pullRequest: PR, block: SCENARIO_BLOCK };
const PARENT = postedFixtureLog('cursor-parent.json');
const CHILD = postedFixtureLog('cursor-child.json');
// A readable log whose base64 holds both + and /: `???` at a 3-byte boundary is `Pz8/`, `>>>` `Pj4+`.
const SYMBOLS = postedLog(
  new TextEncoder().encode('{"sessionId":"x???>>>","timeline":[]}'),
  'symbols.json',
);

// The error parseCheckRequest throws for `body`, or null when it accepts it.
function refusal(body: unknown): HttpError | null {
  try {
    check.parseCheckRequest(JSON.stringify(body));
    return null;
  } catch (e) {
    if (e instanceof HttpError) return e;
    throw e;
  }
}

function expectRefused(body: unknown, status: number, code: string, message: RegExp): HttpError {
  const e = refusal(body);
  expect(e, JSON.stringify(body).slice(0, 200)).not.toBeNull();
  expect({ status: e?.status, code: e?.code }).toEqual({ status, code });
  expect(e?.message).toMatch(message);
  return e as HttpError;
}

// A readable log of exactly `size` bytes: a session with no events, padded.
function logOfSize(size: number): Uint8Array {
  const head = '{"sessionId":"pad","provider":{"harness":{"name":"cursor"}},"timeline":[],"pad":"';
  const tail = '"}';
  return new TextEncoder().encode(`${head}${'a'.repeat(size - head.length - tail.length)}${tail}`);
}

describe('the sessionLogs member: each shape refusal is 400 bad_request', () => {
  const cases: [string, unknown, RegExp][] = [
    [
      'an entry with an unknown member',
      [{ ...PARENT, extra: 1 }],
      /^sessionLogs\[0\]: unknown member extra$/,
    ],
    [
      'an entry with no bytes',
      [{ uri: PARENT.uri, sha256: PARENT.sha256 }],
      /^sessionLogs\[0\]\.bytes /,
    ],
    ['an entry that is not an object', ['cursor-parent.json'], /^sessionLogs\[0\] /],
    ['no logs', [], /^sessionLogs must be an array of 1 to 8 entries$/],
    ['nine logs', Array(9).fill(PARENT), /^sessionLogs must be an array of 1 to 8 entries$/],
    ['an object for the array', PARENT, /^sessionLogs must be an array of 1 to 8 entries$/],
    [
      'an empty uri',
      [{ ...PARENT, uri: '' }],
      /^sessionLogs\[0\]\.uri must be a string of 1 to 2000 characters$/,
    ],
    ['a uri of 2001 characters', [{ ...PARENT, uri: 'a'.repeat(2001) }], /^sessionLogs\[0\]\.uri /],
    [
      'an upper-case digest',
      [{ ...PARENT, sha256: PARENT.sha256.toUpperCase() }],
      /^sessionLogs\[0\]\.sha256 must be 64 lowercase hex digits$/,
    ],
    ['a non-hex digest', [{ ...PARENT, sha256: 'g'.repeat(64) }], /^sessionLogs\[0\]\.sha256 /],
    [
      'a short digest',
      [{ ...PARENT, sha256: PARENT.sha256.slice(1) }],
      /^sessionLogs\[0\]\.sha256 /,
    ],
    [
      'base64 of a length not a multiple of 4',
      [{ ...PARENT, bytes: 'eyJ' }],
      /^sessionLogs\[0\]\.bytes must be standard base64 with padding$/,
    ],
    ['base64 without its padding', [{ ...PARENT, bytes: 'YQ' }], /^sessionLogs\[0\]\.bytes /],
    ['base64 with padding inside', [{ ...PARENT, bytes: 'YQ==YQ==' }], /^sessionLogs\[0\]\.bytes /],
    [
      'base64 with a line break',
      [{ ...CHILD, bytes: `${CHILD.bytes.slice(0, 76)}\n${CHILD.bytes.slice(76)}` }],
      /^sessionLogs\[0\]\.bytes /,
    ],
    [
      'base64 with a space',
      [{ ...PARENT, bytes: ` ${PARENT.bytes}` }],
      /^sessionLogs\[0\]\.bytes /,
    ],
    [
      'the URL-safe alphabet',
      [{ ...SYMBOLS, bytes: SYMBOLS.bytes.replaceAll('+', '-').replaceAll('/', '_') }],
      /^sessionLogs\[0\]\.bytes /,
    ],
    [
      'base64 whose last character carries bits past the end',
      [{ ...PARENT, bytes: 'YR==' }],
      /^sessionLogs\[0\]\.bytes /,
    ],
    ['a bytes member that is not a string', [{ ...PARENT, bytes: 7 }], /^sessionLogs\[0\]\.bytes /],
  ];
  // The URL-safe case is a refusal only if the log's base64 has + and /, and is accepted with them.
  it('has a readable log whose base64 holds + and /', () => {
    expect(SYMBOLS.bytes).toMatch(/\+/);
    expect(SYMBOLS.bytes).toMatch(/\//);
    expect(refusal({ ...BASE, sessionLogs: [SYMBOLS] })).toBeNull();
  });
  for (const [name, sessionLogs, message] of cases) {
    it(name, () => {
      expectRefused({ ...BASE, sessionLogs }, 400, 'bad_request', message);
    });
  }
  it('a relative sessionLogRoot', () => {
    expectRefused(
      { ...BASE, sessionLogs: [PARENT], sessionLogRoot: 'home/dev/example-repo' },
      400,
      'bad_request',
      /^sessionLogRoot must be an absolute path$/,
    );
  });
  it('a sessionLogRoot that is not a string', () => {
    expectRefused(
      { ...BASE, sessionLogs: [PARENT], sessionLogRoot: 1 },
      400,
      'bad_request',
      /^sessionLogRoot /,
    );
  });
  it('a sessionLogRoot without sessionLogs', () => {
    expectRefused(
      { ...BASE, sessionLogRoot: SESSION_LOG_ROOT },
      400,
      'bad_request',
      /^sessionLogRoot is given only with sessionLogs$/,
    );
  });
  it('names the refused value of no member', () => {
    const e = expectRefused(
      { ...BASE, sessionLogs: [PARENT], sessionLogRoot: 'home/secret-root' },
      400,
      'bad_request',
      /./,
    );
    expect(e.message).not.toContain('secret-root');
  });
});

describe('the sessionLogs member: size, digest and the extractor, in that order', () => {
  it('refuses a log over 4 MiB decoded, before its digest is compared', () => {
    const big = postedLog(logOfSize(4 * MiB + 1), 'big.json');
    expectRefused(
      { ...BASE, sessionLogs: [PARENT, { ...big, sha256: '0'.repeat(64) }] },
      413,
      'session_log_too_large',
      /^sessionLogs\[1\]: its bytes are over 4194304 bytes decoded$/,
    );
  });

  it('reads a log of exactly 4 MiB', () => {
    const edge = postedLog(logOfSize(4 * MiB), 'edge.json');
    expect(refusal({ ...BASE, sessionLogs: [edge] })).toBeNull();
  });

  it('answers a digest mismatch with 400 session_log_digest_mismatch, naming the index only', () => {
    const e = expectRefused(
      { ...BASE, sessionLogs: [PARENT, { ...CHILD, sha256: PARENT.sha256 }] },
      400,
      'session_log_digest_mismatch',
      /^sessionLogs\[1\]: the SHA-256 of its bytes is not its sha256$/,
    );
    expect(e.message).not.toContain(PARENT.sha256);
    expect(e.message).not.toContain(CHILD.bytes.slice(0, 16));
  });

  it('compares the digest before the extractor reads the log', () => {
    const notJson = postedLog(new TextEncoder().encode('not json'), 'x.json');
    expectRefused(
      { ...BASE, sessionLogs: [{ ...notJson, sha256: PARENT.sha256 }] },
      400,
      'session_log_digest_mismatch',
      /^sessionLogs\[0\]: /,
    );
  });

  it('refuses a log with events in place of timeline as unreadable, never as an empty session', () => {
    const events = postedFixtureLog('cursor-write-events.json');
    expectRefused(
      { ...BASE, sessionLogs: [PARENT, events] },
      400,
      'session_log_unreadable',
      /^sessionLogs\[1\]: has no timeline array: a session log holds its events under timeline$/,
    );
  });

  it('refuses a log that is not JSON as unreadable', () => {
    const notJson = postedLog(new TextEncoder().encode('{"sessionId":'), 'x.json');
    expectRefused(
      { ...BASE, sessionLogs: [notJson] },
      400,
      'session_log_unreadable',
      /^sessionLogs\[0\]: is not JSON$/,
    );
  });

  it('reads the real logs’ top-level members in a hand-made fixture: one event per tool call', () => {
    // The members every public example log has (the card's facts): the fixture has the same shape.
    const parsed = JSON.parse(readFileSync(join(SESSION_LOGS, 'cursor-write.json'), 'utf8'));
    expect(Object.keys(parsed).sort()).toEqual([
      'affectedEntities',
      'provider',
      'sessionId',
      'timeline',
    ]);
    const request = check.parseCheckRequest(
      JSON.stringify({
        ...BASE,
        sessionLogs: [postedFixtureLog('cursor-write.json')],
        sessionLogRoot: SESSION_LOG_ROOT,
      }),
    );
    expect(request.sessionLogs?.entries[0]?.events.length).toBeGreaterThan(0);
  });
});

describe('a log’s local name and the re-run arguments', () => {
  it('is the last path segment of the uri, never a query, a host or a directory', () => {
    expect(
      check.sessionLogNames([
        'https://logs.example.com/runs/812/agentic-session-log.json?sig=SECRET#frag',
        'https://logs.example.com',
        'https://logs.example.com/',
        's3://bucket/dir/log one.json',
        'agentic-session-log.json',
        '..',
        'session-log-1.json',
        'C:\\Users\\dev\\log.json',
      ]),
    ).toEqual([
      'agentic-session-log.json',
      'session-log-2.json',
      'session-log-3.json',
      'session-log-4.json',
      'session-log-5.json',
      'session-log-6.json',
      'session-log-7.json',
      'session-log-8.json',
    ]);
  });

  it('keeps a plain name and its own fallback name', () => {
    expect(
      check.sessionLogNames(['cursor-parent.json', 'session-log-2.json', 'a/b/c.json']),
    ).toEqual(['cursor-parent.json', 'session-log-2.json', 'c.json']);
  });

  it('treats names that differ only in case as the same file', () => {
    // On a case-insensitive disk (macOS's default) x.json and X.json are one file.
    expect(
      check.sessionLogNames(['a/x.json', 'b/X.json', 'Session-Log-1.json', 'SESSION-LOG-4.JSON']),
    ).toEqual(['x.json', 'session-log-2.json', 'session-log-3.json', 'SESSION-LOG-4.JSON']);
  });

  it('builds the CLI’s re-run arguments, naming the root without its value', () => {
    const request = check.parseCheckRequest(
      JSON.stringify({
        ...BASE,
        sessionLogs: [
          { ...PARENT, uri: 'https://logs.example.com/a/cursor-parent.json?x=1' },
          { ...CHILD, uri: 'https://logs.example.com' },
        ],
        sessionLogRoot: SESSION_LOG_ROOT,
      }),
    );
    expect(request.sessionLogs?.names).toEqual(['cursor-parent.json', 'session-log-2.json']);
    expect(request.sessionLogs?.rerunArgs).toEqual([
      '--session-log',
      'cursor-parent.json',
      '--session-log',
      'session-log-2.json',
      '--session-log-root',
      '<root>',
    ]);
    expect(request.sessionLogs?.entries.map((e) => e.sessionId)).toEqual([
      '11111111-aaaa-4bbb-8ccc-000000000001',
      '22222222-aaaa-4bbb-8ccc-000000000002',
    ]);
  });

  it('names no root when none was given', () => {
    const request = check.parseCheckRequest(JSON.stringify({ ...BASE, sessionLogs: [PARENT] }));
    expect(request.sessionLogs?.rerunArgs).toEqual(['--session-log', 'cursor-parent.json']);
  });
});

describe('the Worker build', () => {
  it('inlines the DRAFT record schema beside the two 0.1 schemas', () => {
    expect((hostedBuild as unknown as { SCHEMA_FILES?: string[] }).SCHEMA_FILES).toEqual([
      'handback-block-0.1.schema.json',
      'record-0.1.schema.json',
      'record-0.2-draft.schema.json',
    ]);
  });
});

// ---------------------------------------------------------------- through the route

let emulated: Emulated;

function github(): Map<string, Answer> {
  // The pull request carries a handback block, so Free selects it.
  const answers = recordedGitHub();
  const base = JSON.parse(recorded('pull')) as Record<string, unknown>;
  answers.set(`GET /repos/${REPO}/pulls/${PR}`, {
    status: 200,
    body: JSON.stringify({
      ...base,
      body: 'Done.\n\n```dunstan-handback\n{"dunstan":"0.1"}\n```\n',
    }),
  });
  return answers;
}

function deps(): Deps & { requests: { url: string }[] } {
  const network = fakeNetwork(github());
  return {
    checker: CHECKER,
    network: network.fetch,
    now: () => NOW,
    sleep: async () => {},
    requests: network.requests,
  };
}

async function count(table: string): Promise<number> {
  const row = await emulated.env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{
    n: number;
  }>();
  return row?.n ?? -1;
}

async function storedObjects(): Promise<number> {
  return (await emulated.env.RECORDS.list()).objects.length;
}

beforeAll(async () => {
  emulated = await emulators();
});
afterAll(async () => {
  await emulated.mf.dispose();
});

let key: string;
beforeEach(async () => {
  const env = emulated.env;
  for (const table of ['free_cap_leases', 'claim_meter_prs', 'api_keys', 'installations']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  const listed = await env.RECORDS.list();
  if (listed.objects.length > 0) await env.RECORDS.delete(listed.objects.map((o) => o.key));
  expect(
    (await handle(await webhook('installation', installationPayload('created')), env, deps()))
      .status,
  ).toBe(202);
  // Free, with a key for the repository: the plan that takes a lease and writes the ledger.
  await env.DB.prepare('UPDATE installations SET plan = ? WHERE id = ?')
    .bind('free', INSTALLATION)
    .run();
  key = await issueKey(env.DB);
  await env.DB.prepare('UPDATE api_keys SET repository = ?').bind(REPO).run();
});

describe('POST /v0.1/check with sessionLogs', () => {
  for (const [name, sessionLogs, status, code] of [
    [
      'a digest mismatch',
      [{ ...PARENT, sha256: CHILD.sha256 }],
      400,
      'session_log_digest_mismatch',
    ],
    [
      'an unreadable log',
      [postedFixtureLog('cursor-write-events.json')],
      400,
      'session_log_unreadable',
    ],
    [
      'a log over 4 MiB',
      [postedLog(logOfSize(4 * MiB + 1), 'big.json')],
      413,
      'session_log_too_large',
    ],
    ['a shape refusal', [{ ...PARENT, extra: 1 }], 400, 'bad_request'],
  ] as const) {
    it(`answers ${name} with no GitHub read, no ledger row, no lease and no stored object`, async () => {
      const d = deps();
      const response = await handle(checkRequest(key, { ...BASE, sessionLogs }), emulated.env, d);
      expect(response.status).toBe(status);
      const body = (await response.json()) as Record<string, { code: string }>;
      expect(body.error?.code).toBe(code);
      expect(body).not.toHaveProperty('verdict');
      expect(body).not.toHaveProperty('record');
      expect(d.requests).toEqual([]);
      expect(await count('claim_meter_prs')).toBe(0);
      expect(await count('free_cap_leases')).toBe(0);
      expect(await storedObjects()).toBe(0);
    });
  }

  it('checks a pull request with two linked logs and no block, and names the files to keep', async () => {
    const response = await handle(
      checkRequest(key, {
        repository: REPO,
        pullRequest: PR,
        report: 'I changed src/a.ts and all tests pass.',
        sessionLogs: [PARENT, CHILD],
        sessionLogRoot: SESSION_LOG_ROOT,
      }),
      emulated.env,
      deps(),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      record: string;
      rerun: { file: string; online: string; sessionLogs: string[] };
      id: string;
    };
    const record = JSON.parse(body.record) as DunstanRecord;
    expect(record.predicateType).toBe(DRAFT_PREDICATE_TYPE);
    expect(validateDraftRecord(record)).toEqual([]);
    expect(record.predicate.evidence.sessionLogs?.map((s) => s.sessionId)).toEqual([
      '11111111-aaaa-4bbb-8ccc-000000000001',
      '22222222-aaaa-4bbb-8ccc-000000000002',
    ]);
    expect(record.predicate.observedClaims?.length).toBeGreaterThan(0);
    const file = `dunstan-example-org-example-repo-${PR}.json`;
    expect(record.predicate.rerun.online).toBe(
      `dunstan rerun ${file} --session-log cursor-parent.json --session-log cursor-child.json --session-log-root <root>`,
    );
    expect(body.rerun.online).toBe(record.predicate.rerun.online);
    expect(body.rerun.sessionLogs).toEqual(['cursor-parent.json', 'cursor-child.json']);
    expect(await count('claim_meter_prs')).toBe(1);

    // The stored record is served with the same re-run.
    const fetched = await handle(
      new Request(`https://hosted.test/v0.1/records/${body.id}`, {
        headers: { authorization: `Bearer ${key}` },
      }),
      emulated.env,
      deps(),
    );
    const again = (await fetched.json()) as { record: string; rerun: Record<string, unknown> };
    expect(again.record).toBe(body.record);
    expect(again.rerun).toEqual(body.rerun);
  });

  it('answers a body over 1 MiB besides its logs with 413', async () => {
    const response = await handle(
      checkRequest(key, {
        repository: REPO,
        pullRequest: PR,
        report: 'x'.repeat(MiB + 1),
        sessionLogs: [PARENT],
      }),
      emulated.env,
      deps(),
    );
    expect(response.status).toBe(413);
    expect(((await response.json()) as { error: { message: string } }).error.message).toBe(
      'the body is over 1048576 bytes besides its session logs',
    );
    expect(await count('claim_meter_prs')).toBe(0);
  });

  it('reads a body of up to 16 MiB with logs, and answers 413 past it', async () => {
    // Two 4 MiB logs are about 10.7 MiB of base64; four are about 21.3 MiB.
    const logs = [0, 1].map((i) => postedLog(logOfSize(4 * MiB), `big-${i}.json`));
    const accepted = await handle(
      checkRequest(key, { ...BASE, sessionLogs: logs }),
      emulated.env,
      deps(),
    );
    expect(accepted.status).toBe(200);
    const over = [0, 1, 2, 3].map((i) => postedLog(logOfSize(4 * MiB), `big-${i}.json`));
    const refused = await handle(
      checkRequest(key, { ...BASE, sessionLogs: over }),
      emulated.env,
      deps(),
    );
    expect(refused.status).toBe(413);
    expect(((await refused.json()) as { error: { message: string } }).error.message).toBe(
      'the body is over 16777216 bytes',
    );
  });
});

describe('the 1 MiB besides the logs, however the body writes its JSON', () => {
  // `?` repeated is `Pz8/` repeated in base64: a quarter of the characters are `/`, which JSON may
  // write as `\/`. A body is the same request either way, so it is accepted or refused the same way.
  const pad = '{"sessionId":"slashes","timeline":[],"pad":"';
  // 256 KiB of log is about 87,000 slashes, past the 64 KiB the report leaves under 1 MiB.
  const log = new TextEncoder().encode(`${pad}${'?'.repeat(256 * 1024 - pad.length - 2)}"}`);
  const request = {
    repository: REPO,
    pullRequest: PR,
    report: 'x'.repeat(MiB - 64 * 1024),
    sessionLogs: [postedLog(log, 'slashes.json')],
  };

  it('accepts a body that writes / as \\/ as it accepts the same body without the escapes', () => {
    const plain = JSON.stringify(request);
    const escaped = plain.replaceAll('/', '\\/');
    expect(escaped.length - plain.length).toBeGreaterThan(64 * 1024);
    const [a, b] = [check.parseCheckRequest(escaped), check.parseCheckRequest(plain)];
    // Picked fields, not the whole parse: a failing deep comparison of a 1 MiB report is slow.
    expect(a.sessionLogs?.names).toEqual(['slashes.json']);
    expect(a.sessionLogs?.entries[0]?.sessionId).toBe('slashes');
    expect(a.report.bytes.length).toBe(b.report.bytes.length);
    expect(a.sessionLogs?.rerunArgs).toEqual(b.sessionLogs?.rerunArgs);
  });

  it('still refuses a report over 1 MiB beside a log, written either way', () => {
    const over = { ...request, report: 'x'.repeat(MiB + 1) };
    for (const text of [JSON.stringify(over), JSON.stringify(over).replaceAll('/', '\\/')]) {
      expect(() => check.parseCheckRequest(text)).toThrow(
        'the body is over 1048576 bytes besides its session logs',
      );
    }
  });
});
