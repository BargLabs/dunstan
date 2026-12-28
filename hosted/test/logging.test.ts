// What the Worker writes to its logs (Workers Logs keeps it): an internal error's class and frames and
// the counts of the sweep and of the automatic checks, never a key, a report, a record or a repository's content. Held three ways: the
// error line is tested with secrets in the error; the other two hold counts; every console call under hosted/src is one of
// them; and wrangler.toml keeps invocation logs and traces off.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { newApiKey } from '../scripts/issue-key.js';
import { handle, sweepLine } from '../src/app.js';
import type { Database } from '../src/env.js';
import { internalErrorLine } from '../src/http.js';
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
  SESSION_LOG_ROOT,
  webhook,
} from './support.js';

const CHECKER = { name: 'dunstan', version: '0.1.36', digest: { sha256: 'a'.repeat(64) } };

let emulated: Emulated;
beforeAll(async () => {
  emulated = await emulators();
});
afterAll(async () => {
  await emulated.mf.dispose();
});

describe('the Worker’s log lines', () => {
  it('log an internal error by its class and frames, never its message', async () => {
    const { key } = newApiKey();
    const secret = `${key} {"record":"repository content"} report text`;
    const failing: Database = {
      prepare: () => {
        throw new TypeError(secret);
      },
      batch: () => Promise.reject(new Error(secret)),
    };
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await handle(
        checkRequest(key, { repository: REPO, pullRequest: PR, report: 'report text' }),
        { ...emulated.env, DB: failing },
        { checker: CHECKER, network: fakeNetwork().fetch, now: () => new Date() },
      );
      expect(response.status).toBe(500);
      expect(spy).toHaveBeenCalledTimes(1);
      const logged = spy.mock.calls[0] ?? [];
      expect(logged).toHaveLength(1);
      const line = String(logged[0]);
      expect(line).toMatch(/^dunstan-hosted: internal error TypeError\n\s+at /);
      for (const s of [key, 'repository content', 'report text', secret]) {
        expect(line).not.toContain(s);
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('log nothing of a session log when a request that carries one fails inside the Worker', async () => {
    const env = emulated.env;
    const deps = { checker: CHECKER, network: fakeNetwork().fetch, now: () => new Date() };
    await handle(await webhook('installation', installationPayload('created')), env, deps);
    const key = await issueKey(env.DB);
    const commands = postedFixtureLog(
      'cursor-commands.json',
      'https://logs.example.com/cursor-commands.json?sig=QUERYSECRET',
    );
    const prose = postedFixtureLog('cursor-prose.json');
    // The key is read and the logs are read and checked; the ledger write, after the check, fails
    // with an error whose message quotes the log.
    const failing: Database = {
      prepare: (sql: string) => {
        if (sql.includes('claim_meter_prs')) {
          throw new TypeError(`${commands.bytes} abc123 ${SESSION_LOG_ROOT}`);
        }
        return env.DB.prepare(sql);
      },
      batch: (statements) => env.DB.batch(statements),
    };
    const logged: string[] = [];
    const spies = (['log', 'error', 'warn', 'info', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '));
      }),
    );
    let response: Response;
    try {
      response = await handle(
        checkRequest(key, {
          repository: REPO,
          pullRequest: PR,
          report: 'report text',
          sessionLogs: [commands, prose],
          sessionLogRoot: SESSION_LOG_ROOT,
        }),
        { ...env, DB: failing },
        deps,
      );
    } finally {
      for (const s of spies) s.mockRestore();
    }
    expect(response.status).toBe(500);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/^dunstan-hosted: internal error TypeError\n\s+at /);
    const text = `${logged.join('\n')}\n${await response.text()}`;
    for (const s of [
      'abc123',
      'I changed src/a.ts',
      '/home/dev',
      'QUERYSECRET',
      'logs.example.com',
      commands.bytes.slice(0, 40),
      prose.bytes.slice(0, 40),
    ]) {
      expect(text).not.toContain(s);
    }
  });

  it('quote nothing a JSON parse error quotes', () => {
    let error: unknown;
    try {
      JSON.parse('{"record": secret-repository-content}');
    } catch (e) {
      error = e;
    }
    expect(String((error as Error).message)).toContain('secret');
    expect(internalErrorLine(error)).not.toContain('secret');
    expect(internalErrorLine('a thrown string with a secret')).not.toContain('secret');
  });

  it('give the sweep as counts only', () => {
    const line = sweepLine({
      uninstalled: [123456],
      expired: 4,
      keysExpired: 2,
      failed: ['retention 123456: example-org/example-repo'],
    });
    expect(line).toBe(
      'dunstan-hosted: sweep uninstalled=1 records_expired=4 keys_expired=2 steps_failed=1',
    );
  });

  it('are the only console calls under hosted/src', () => {
    const dir = join(ROOT, 'hosted/src');
    const calls: string[] = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      for (const m of readFileSync(join(dir, file), 'utf8').matchAll(/console\.\w+\(([^)]*\)?)/g)) {
        calls.push(`${file}: ${m[0]}`);
      }
    }
    expect(calls.sort()).toEqual([
      'app.ts: console.error(internalErrorLine(e)',
      'app.ts: console.log(automaticLine(report)',
      'app.ts: console.log(sweepLine(report)',
      'automatic.ts: console.error(internalErrorLine(e)',
      'automatic.ts: console.error(internalErrorLine(e)',
    ]);
  });
});

describe('wrangler.toml observability', () => {
  const toml = readFileSync(join(ROOT, 'hosted/wrangler.toml'), 'utf8');
  const settings = toml
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');

  it('turns on Workers Logs with invocation logs off and no traces', () => {
    expect(settings).toMatch(/^\[observability\]\nenabled = true$/m);
    expect(settings).toMatch(/^\[observability\.logs\]\ninvocation_logs = false$/m);
    expect(settings).not.toMatch(/^\[observability\.traces\]/m);
    expect(settings).not.toMatch(/head_sampling_rate|logpush|tail_consumers/);
  });
});
