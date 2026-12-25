// A session log can carry secrets the person sharing it cannot see (#222; docs/hosted.md, "What is
// kept, and for how long"). POST /v0.1/check is given a log with three fake secrets, one in a
// reasoning block, one in a shell command a rule reads and one in tool output, and none of them,
// nor any of their base64 forms, reaches the record, the HTTP answer, a stored object, a D1 row or
// a console line: on a check that succeeds, on a log the extractor refuses, and on a request that
// fails inside the Worker with an error quoting the secrets. src/cli/session-log-secrets.test.ts
// holds the same for `dunstan check --session-log`.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FAKE_SECRETS, secretNeedles } from '../../src/__tests__/fake-secrets.js';
import { handle } from '../src/app.js';
import type { Database } from '../src/env.js';
import {
  checkRequest,
  type Emulated,
  emulators,
  fakeNetwork,
  installationPayload,
  issueKey,
  PR,
  postedFixtureLog,
  postedLog,
  REPO,
  SCENARIO_BLOCK,
  SESSION_LOG_ROOT,
  SESSION_LOGS,
  webhook,
} from './support.js';

const CHECKER = { name: 'dunstan', version: '0.1.33', digest: { sha256: 'e'.repeat(64) } };
const secrets = postedFixtureLog('fake-secrets.json');
const refused = postedFixtureLog('fake-secrets-events.json');
const NEEDLES = [...secretNeedles(), secrets.bytes, refused.bytes];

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

// Everything a request left: the answer, every stored object, every D1 row and every console line.
async function traces(
  body: unknown,
  db?: Database,
): Promise<{ status: number; response: string; logged: string[]; kept: string[] }> {
  const logged: string[] = [];
  const spies = (['log', 'error', 'warn', 'info', 'debug'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    }),
  );
  let answer: Response;
  try {
    const deps = { checker: CHECKER, network: fakeNetwork().fetch, now: () => new Date() };
    answer = await handle(
      checkRequest(key, body),
      db === undefined ? env.env : { ...env.env, DB: db },
      deps,
    );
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
  return {
    status: answer.status,
    response: await answer.text(),
    logged,
    kept: [...objects, ...rows],
  };
}

function expectNoSecret(texts: string[], where: string) {
  for (const text of texts)
    for (const needle of NEEDLES) expect(text, `${where} holds ${needle}`).not.toContain(needle);
}

describe('POST /v0.1/check with a session log that holds secrets', () => {
  it('posts a log whose secrets sit in a reasoning block, a shell command and tool output', () => {
    const log = readFileSync(join(SESSION_LOGS, 'fake-secrets.json'), 'utf8');
    for (const secret of Object.values(FAKE_SECRETS)) expect(log).toContain(secret);
    expect(log).toContain('redacted_thinking');
    expect(log).toContain('encrypted_content');
  });

  it('keeps none of them in the record, the answer, a stored object, a D1 row or a log line', async () => {
    const { status, response, logged, kept } = await traces({
      repository: REPO,
      pullRequest: PR,
      block: SCENARIO_BLOCK,
      sessionLogs: [secrets],
      sessionLogRoot: SESSION_LOG_ROOT,
    });
    expect(status).toBe(200);
    const record = JSON.parse(JSON.parse(response).record);
    const entry = record.predicate.evidence.sessionLogs[0];
    expect(entry.sha256).toBe(secrets.sha256);
    // The shell command was read by a rule, and is kept as its class only.
    expect(entry.events[0]).toMatchObject({ toolName: 'Shell', class: 'test' });
    expect(kept.some((k) => k.startsWith('records/'))).toBe(true);
    expectNoSecret([response], 'the answer');
    expectNoSecret([JSON.stringify(record)], 'the record');
    expectNoSecret(kept, 'a stored object or a D1 row');
    expectNoSecret(logged, 'a log line');
  });

  it('quotes none of them when the extractor refuses the log', async () => {
    const bytes = readFileSync(join(SESSION_LOGS, 'fake-secrets.json'), 'utf8');
    // Cut inside the command, so a parser that quotes the text near its error would quote a secret.
    const notJson = postedLog(
      new TextEncoder().encode(bytes.slice(0, bytes.indexOf(FAKE_SECRETS.command) + 20)),
      'not-json.json',
    );
    for (const log of [refused, notJson]) {
      const { status, response, logged, kept } = await traces({
        repository: REPO,
        pullRequest: PR + 1,
        block: SCENARIO_BLOCK,
        sessionLogs: [log],
        sessionLogRoot: SESSION_LOG_ROOT,
      });
      expect(status).toBe(400);
      expect(JSON.parse(response).error.code).toBe('session_log_unreadable');
      expectNoSecret([response], 'the error answer');
      expectNoSecret(kept, 'a stored object or a D1 row');
      expectNoSecret(logged, 'a log line');
    }
  });

  it('logs one line and quotes none of them when the request fails inside the Worker', async () => {
    // The log is read and checked; the ledger write, after the check, fails with an error whose
    // message quotes every secret.
    const failing: Database = {
      prepare: (sql: string) => {
        if (sql.includes('claim_meter_prs')) {
          throw new TypeError(`${Object.values(FAKE_SECRETS).join(' ')} ${secrets.bytes}`);
        }
        return env.env.DB.prepare(sql);
      },
      batch: (statements) => env.env.DB.batch(statements),
    };
    const { status, response, logged } = await traces(
      {
        repository: REPO,
        pullRequest: PR,
        block: SCENARIO_BLOCK,
        sessionLogs: [secrets],
        sessionLogRoot: SESSION_LOG_ROOT,
      },
      failing,
    );
    expect(status).toBe(500);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/^dunstan-hosted: internal error TypeError\n\s+at /);
    expectNoSecret([response], 'the error answer');
    expectNoSecret(logged, 'the log line');
  });
});
