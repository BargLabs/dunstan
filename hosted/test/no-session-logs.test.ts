// No verdict change without session logs (stage 3, item E): for every request that carries no
// `sessionLogs`, the record bytes, the stored object, the response and the ledger rows are those the
// hosted check wrote before session logs were accepted. golden/no-session-logs.json holds, for each
// request, the SHA-256 of all four, written by this test (DUNSTAN_WRITE_HOSTED_GOLDEN=1) at
// origin/main 625b7fd, before any hosted code changed, and rewritten for checkers 0.1.29 (#213),
// 0.1.30, 0.1.31, 0.1.32, 0.1.33, 0.1.34, 0.1.35 and 0.1.36, each after verifying the prior version matched every golden digest: the version is the only change.
// Since #215 the answer's expiresAt runs from the stored object's
// `uploaded`, which the R2 emulator stamps by the wall clock: each trace pins it to that object and
// writes it as EXPIRES_AT. The digests were rewritten once for that, after main's code (625b7fd's
// successor 96447ed) and #215's code gave the same 62 digests with it written so, so the expiry's
// value is the only change. Since #207 selection signal A is read by default from
// hosted/agent-accounts.json, so a skipped answer's signalsRead lists agent_account: the
// scenario/free digest was rewritten once for that, after a trace of main and #207's code showed its
// response's signalsRead was the only difference (status, stored objects, ledger and leases the
// same), and every other digest unchanged. The ledger's repository_id (migration 0006) is left out of
// the trace, so no digest changed for it: automatic.test.ts covers it. The signing key is made afresh for each run,
// so its fingerprint, the record id that follows from it and the signature are written in a fixed
// form before hashing; the clock is fixed.

import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE_REPOSITORY, type FixtureCase, loadCases } from '../../src/acceptance/fixtures.js';
import type { EvidenceReaders } from '../../src/pipeline/check-pull-request.js';
import { canonicalize, sha256Hex } from '../../src/spec/jcs.js';
import type { JsonValue } from '../../src/spec/json.js';
import { type Deps, handle } from '../src/app.js';
import { utf8 } from '../src/encoding.js';
import {
  checkRequest,
  type Emulated,
  emulators,
  fakeNetwork,
  INSTALLATION,
  installationPayload,
  issueKey,
  PR,
  REPO,
  SCENARIO_BLOCK,
  scenarioReport,
  webhook,
} from './support.js';

const GOLDEN = new URL('golden/no-session-logs.json', import.meta.url);
const CHECKER = { name: 'dunstan', version: '0.1.36', digest: { sha256: 'd'.repeat(64) } };
const NOW = new Date('2026-10-04T12:00:00Z');
const cases = [...loadCases('controls'), ...loadCases('planted')];

function stubbedReaders(c: FixtureCase): EvidenceReaders {
  return {
    pullRequest: async () => ({
      evidence: structuredClone(c.evidence.pullRequest),
      repository: FIXTURE_REPOSITORY,
      baseRef: 'main',
      body: null,
    }),
    evidence: async () => structuredClone(c.evidence),
    pathObjects: async () => {
      throw new Error('the path query is asked only for advisories');
    },
  };
}

let emulated: Emulated;
let key: string;
const seen: Record<string, string> = {};

async function rows(table: string): Promise<unknown[]> {
  const all = await emulated.env.DB.prepare(`SELECT * FROM ${table} ORDER BY 1, 2, 3`).all();
  return (all.results as Record<string, unknown>[]).map(({ repository_id: _, ...row }) => row);
}

async function clear(): Promise<void> {
  for (const table of ['free_cap_leases', 'claim_meter_prs']) {
    await emulated.env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  const listed = await emulated.env.RECORDS.list();
  if (listed.objects.length > 0)
    await emulated.env.RECORDS.delete(listed.objects.map((o) => o.key));
}

// The SHA-256 of what one request left: its status and response, every stored object and every
// ledger and lease row, with the key's fingerprint, the record id and the signature fixed.
async function traceOf(body: unknown, deps: Deps): Promise<string> {
  await clear();
  const response = await handle(checkRequest(key, body), emulated.env, deps);
  const text = await response.text();
  const listed = await emulated.env.RECORDS.list();
  const objects = await Promise.all(
    listed.objects.map(async (o) => [
      o.key,
      (await (await emulated.env.RECORDS.get(o.key))?.text()) ?? '',
    ]),
  );
  const parsed = (response.status === 200 ? JSON.parse(text) : {}) as {
    record?: string;
    signature: string;
    expiresAt?: string | null;
  };
  const fixed: [string, string][] = [];
  // The expiry runs from the stored object's `uploaded`, which R2 stamps by its own clock (#215),
  // not the fixed NOW: pin it to that object, then write it in a fixed form before hashing.
  if (typeof parsed.expiresAt === 'string') {
    expect(listed.objects).toHaveLength(1);
    const uploaded = listed.objects[0]?.uploaded as Date;
    expect(parsed.expiresAt).toBe(new Date(uploaded.getTime() + 90 * 86_400_000).toISOString());
    fixed.push([parsed.expiresAt, 'EXPIRES_AT']);
  }
  if (parsed.record !== undefined) {
    const record = JSON.parse(parsed.record) as {
      predicate: { assurance: { keyFingerprint: string } };
    };
    fixed.push(
      [JSON.stringify(parsed.signature).slice(1, -1), 'SIGNATURE'],
      [parsed.signature, 'SIGNATURE'],
      [sha256Hex(utf8.encode(parsed.record)), 'RECORD_ID'],
      [record.predicate.assurance.keyFingerprint, 'KEY_FINGERPRINT'],
    );
  }
  const normal = (s: string) => fixed.reduce((t, [from, to]) => t.replaceAll(from, to), s);
  const trace = {
    status: response.status,
    response: normal(text),
    objects: objects.map(([k, v]) => [normal(k as string), normal(v as string)]),
    ledger: normal(JSON.stringify(await rows('claim_meter_prs'))),
    leases: normal(JSON.stringify(await rows('free_cap_leases'))),
  };
  return sha256Hex(utf8.encode(canonicalize(trace as unknown as JsonValue)));
}

function deps(readers?: Deps['readers']): Deps {
  return {
    checker: CHECKER,
    network: fakeNetwork().fetch,
    now: () => NOW,
    sleep: async () => {},
    ...(readers === undefined ? {} : { readers }),
  };
}

beforeAll(async () => {
  emulated = await emulators();
  await handle(await webhook('installation', installationPayload('created')), emulated.env, deps());
  key = await issueKey(emulated.env.DB);
});
afterAll(async () => {
  if (process.env.DUNSTAN_WRITE_HOSTED_GOLDEN === '1') {
    writeFileSync(GOLDEN, `${JSON.stringify(seen, Object.keys(seen).sort(), 2)}\n`);
  }
  await emulated.mf.dispose();
});

function expectGolden(name: string, digest: string): void {
  seen[name] = digest;
  if (process.env.DUNSTAN_WRITE_HOSTED_GOLDEN === '1') return;
  const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')) as Record<string, string>;
  expect(digest, name).toBe(golden[name]);
}

describe('a request without session logs is answered, stored and metered as before', () => {
  it('has a golden digest for every request below', () => {
    const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')) as Record<string, string>;
    expect(Object.keys(golden).length).toBe(cases.length + 6);
  });

  for (const c of cases) {
    it(`${c.set}/${c.name}`, async () => {
      const digest = await traceOf(
        {
          repository: FIXTURE_REPOSITORY,
          pullRequest: c.evidence.pullRequest.number,
          report: c.report.toString('utf8'),
        },
        deps(() => stubbedReaders(c)),
      );
      expectGolden(`${c.set}/${c.name}`, digest);
    });
  }

  it('scenario: a report', async () => {
    const body = { repository: REPO, pullRequest: PR, report: scenarioReport() };
    expectGolden('scenario/report', await traceOf(body, deps()));
  });

  it('scenario: a block, with a reportSource', async () => {
    const body = {
      repository: REPO,
      pullRequest: PR,
      block: SCENARIO_BLOCK,
      reportSource: 'job 1',
    };
    expectGolden('scenario/block', await traceOf(body, deps()));
  });

  it('scenario: on Free, with a lease', async () => {
    await emulated.env.DB.prepare('UPDATE installations SET plan = ? WHERE id = ?')
      .bind('free', INSTALLATION)
      .run();
    await emulated.env.DB.prepare('UPDATE api_keys SET repository = ?').bind(REPO).run();
    try {
      const body = { repository: REPO, pullRequest: PR, report: scenarioReport() };
      expectGolden('scenario/free', await traceOf(body, deps()));
    } finally {
      await emulated.env.DB.prepare('UPDATE installations SET plan = ? WHERE id = ?')
        .bind('operator', INSTALLATION)
        .run();
      await emulated.env.DB.prepare('UPDATE api_keys SET repository = NULL').run();
    }
  });

  it('error: an unknown member', async () => {
    const body = { repository: REPO, pullRequest: PR, report: '', extra: 1 };
    expectGolden('error/unknown-member', await traceOf(body, deps()));
  });

  it('error: a 1.5 MiB body', async () => {
    const body = { repository: REPO, pullRequest: PR, report: 'x'.repeat(1.5 * 1024 * 1024) };
    expectGolden('error/too-large', await traceOf(body, deps()));
  });

  it('error: neither block nor report', async () => {
    const body = { repository: REPO, pullRequest: PR };
    expectGolden('error/no-report', await traceOf(body, deps()));
  });
});
