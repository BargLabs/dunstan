// Acceptance (i): the hosted tier is the same checker. For every checker fixture, with the evidence
// reader stubbed to the fixture's evidence, the hosted handler's claims, verdict and digests equal
// those of `dunstan check` on the same report, and both equal the acceptance run's (the line CI
// compares across machines). The hosted record also verifies offline and carries a good signature.

import { copyFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeGitHub, type Scenario } from '../../src/__tests__/fake-github.js';
import {
  determinismLine,
  FIXTURE_REPOSITORY,
  type FixtureCase,
  loadCases,
  runCase,
} from '../../src/acceptance/fixtures.js';
import { main } from '../../src/cli/main.js';
import type { EvidenceReaders } from '../../src/pipeline/check-pull-request.js';
import type { DunstanRecord } from '../../src/record/build.js';
import { verifyRecord } from '../../src/record/verify.js';
import { canonicalize } from '../../src/spec/jcs.js';
import type { JsonValue } from '../../src/spec/json.js';
import { validateDraftRecord } from '../../src/spec/schema.js';
import { handle } from '../src/app.js';
import { recordFileName } from '../src/check.js';
import { utf8 } from '../src/encoding.js';
import { verifySsh } from '../src/sshsig.js';
import {
  checkRequest,
  type Emulated,
  emulators,
  fakeNetwork,
  HEAD,
  installationPayload,
  issueKey,
  PR,
  postedFixtureLog,
  postedLog,
  REPO,
  SESSION_LOG_ROOT,
  SESSION_LOGS,
  scenarioReport,
  webhook,
} from './support.js';

const cases = [...loadCases('controls'), ...loadCases('planted')];
const CHECKER = { name: 'dunstan', version: '0.1.32', digest: { sha256: '0'.repeat(64) } };

function stubbedReaders(c: FixtureCase): EvidenceReaders {
  return {
    pullRequest: async () => ({
      evidence: structuredClone(c.evidence.pullRequest),
      repository: FIXTURE_REPOSITORY,
      baseRef: 'main',
      body: null,
    }),
    evidence: async () => structuredClone(c.evidence),
    // The hosted check asks for no advisories, so the existence query is never asked.
    pathObjects: async () => {
      throw new Error('the path query is asked only for advisories');
    },
  };
}

async function viaCli(c: FixtureCase, dir: string): Promise<DunstanRecord> {
  const out = join(dir, `${c.set}-${c.name}.json`);
  const report = join(dir, `${c.set}-${c.name}.md`);
  writeFileSync(report, c.report);
  await main(
    [
      'check',
      '--repo',
      FIXTURE_REPOSITORY,
      '--pr',
      String(c.evidence.pullRequest.number),
      '--report-file',
      report,
      '--out',
      out,
    ],
    {
      out: () => {},
      err: () => {},
      env: {},
      artifact: import.meta.url,
      readers: () => stubbedReaders(c),
      readStdin: () => new Uint8Array(),
    },
  );
  return JSON.parse(readFileSync(out, 'utf8')) as DunstanRecord;
}

let emulated: Emulated;
let key: string;
let dir: string;

beforeAll(async () => {
  emulated = await emulators();
  dir = mkdtempSync(join(tmpdir(), 'dunstan-hosted-parity-'));
  const network = fakeNetwork();
  const deps = { checker: CHECKER, network: network.fetch, now: () => new Date() };
  await handle(await webhook('installation', installationPayload('created')), emulated.env, deps);
  key = await issueKey(emulated.env.DB);
});
afterAll(async () => {
  await emulated.mf.dispose();
});

describe('hosted parity with dunstan check', () => {
  it('has fixtures to compare', () => {
    expect(cases.length).toBeGreaterThan(0);
  });

  for (const c of cases) {
    it(`${c.set}/${c.name}: same claims, verdict and digests`, async () => {
      const network = fakeNetwork();
      const response = await handle(
        checkRequest(key, {
          repository: FIXTURE_REPOSITORY,
          pullRequest: c.evidence.pullRequest.number,
          report: c.report.toString('utf8'),
        }),
        emulated.env,
        {
          checker: CHECKER,
          network: network.fetch,
          now: () => new Date(),
          readers: () => stubbedReaders(c),
        },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        verdict: string;
        record: string;
        signature: string;
      };
      const hosted = JSON.parse(body.record) as DunstanRecord;
      const local = await viaCli(c, dir);

      expect(determinismLine(c, hosted)).toBe(determinismLine(c, local));
      expect(determinismLine(c, hosted)).toBe(determinismLine(c, runCase(c)));
      expect(body.verdict).toBe(local.predicate.verdict);
      expect(verifyRecord(hosted).problems).toEqual([]);
      expect((await verifySsh(utf8.encode(body.record), body.signature, 'dunstan-record')).ok).toBe(
        true,
      );
      // The hosted path reached GitHub only for its installation token.
      expect(network.requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
        'POST /app/installations/1/access_tokens',
      ]);
    });
  }
});

// ---------------------------------------------------------------- session logs (DRAFT D.17)

// Stage 3: a hosted check with session logs posted inline writes the record `dunstan check
// --session-log` writes. For every corpus fixture, with the readers stubbed as above and the log
// src/acceptance/session-log-corpus.test.ts adapts to it, the hosted predicate equals the CLI's byte
// for byte after JCS, less what differs by construction: the checker (the CLI's identity is its own
// artifact), the assurance (hosted records are signed) and the report's source (kind `api`). The
// verdict, the claim rows and `digests.claims` are those of the same check without the log.

const LOG_NAME = 'agentic-session-log.json';
const LOG_URI = `https://logs.example.com/runs/812/${LOG_NAME}?sig=abc`;
const TEMPLATE = readFileSync(join(SESSION_LOGS, 'corpus.json'), 'utf8');

function corpusLog(c: FixtureCase): Uint8Array {
  const files = c.evidence.files;
  const first =
    files?.status === 'ok' && files.entries[0] !== undefined ? files.entries[0].path : 'src/a.ts';
  return new TextEncoder().encode(
    TEMPLATE.replaceAll('FIRST_FILE', first).replaceAll('HEAD_SHA', c.evidence.pullRequest.headSha),
  );
}

// The predicate less the checker, the assurance and the report's source; `rerun` too when asked.
// With `readAt: false`, each source's read time too: two checks that read the recorded GitHub
// read it at two times (the corpus cases read stubbed evidence, whose sources carry fixed times).
function comparable(
  record: DunstanRecord,
  options: { rerun?: boolean; readAt?: boolean } = {},
): string {
  const p = structuredClone(record.predicate) as unknown as Record<string, unknown> & {
    report: Record<string, unknown>;
    evidence: { sources?: Record<string, unknown>[] };
  };
  delete p.checker;
  delete p.assurance;
  delete p.report.source;
  if (options.rerun === false) delete p.rerun;
  if (options.readAt === false) for (const s of p.evidence.sources ?? []) delete s.readAt;
  return canonicalize(p as unknown as JsonValue);
}

const cliIo = (extra: Record<string, unknown> = {}) => ({
  out: () => {},
  err: () => {},
  env: {},
  artifact: import.meta.url,
  readStdin: () => new Uint8Array(),
  ...extra,
});

async function cliWithLogs(
  args: string[],
  recordPath: string,
  io: Record<string, unknown>,
): Promise<DunstanRecord> {
  await main(['check', ...args, '--out', recordPath], cliIo(io) as never);
  return JSON.parse(readFileSync(recordPath, 'utf8')) as DunstanRecord;
}

interface Checked {
  verdict: string;
  record: string;
  signature: string;
  rerun: { file: string; online: string; sessionLogs: string[] };
}

describe('hosted parity with dunstan check --session-log', () => {
  it('has corpus cases with a block and without one', () => {
    const statuses = new Set(cases.map((c) => runCase(c).predicate.block.status));
    expect(statuses.has('found')).toBe(true);
    expect([...statuses].some((s) => s !== 'found')).toBe(true);
  });

  for (const c of cases) {
    it(`${c.set}/${c.name}: the predicate dunstan check --session-log writes`, async () => {
      const bytes = corpusLog(c);
      const number = c.evidence.pullRequest.number;
      const response = await handle(
        checkRequest(key, {
          repository: FIXTURE_REPOSITORY,
          pullRequest: number,
          report: c.report.toString('utf8'),
          sessionLogs: [postedLog(bytes, LOG_URI)],
          sessionLogRoot: SESSION_LOG_ROOT,
        }),
        emulated.env,
        {
          checker: CHECKER,
          network: fakeNetwork().fetch,
          now: () => new Date(),
          readers: () => stubbedReaders(c),
        },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as Checked;
      const hosted = JSON.parse(body.record) as DunstanRecord;

      const caseDir = mkdtempSync(join(dir, 'logs-'));
      const report = join(caseDir, 'report.md');
      writeFileSync(report, c.report);
      const log = join(caseDir, LOG_NAME);
      writeFileSync(log, bytes);
      const local = await cliWithLogs(
        [
          '--repo',
          FIXTURE_REPOSITORY,
          '--pr',
          String(number),
          '--report-file',
          report,
          '--session-log',
          log,
          '--session-log-root',
          SESSION_LOG_ROOT,
        ],
        join(caseDir, recordFileName(FIXTURE_REPOSITORY, number)),
        { readers: () => stubbedReaders(c) },
      );

      expect(comparable(hosted)).toBe(comparable(local));
      expect(body.verdict).toBe(local.predicate.verdict);
      expect(hosted.predicate.observedClaims?.length).toBeGreaterThan(0);
      if (hosted.predicate.block.status === 'found') {
        expect(hosted.predicate.sourceComparison).toBeDefined();
      } else {
        expect(hosted.predicate.sourceComparison).toBeUndefined();
      }
      // The same claim rows and claims digest as the check without the log. The same verdict too,
      // except with no block, where the verdict is the logs' (DRAFT D.17.9): then it is the
      // sessionLogVerdict's, which the CLI's record above already matched byte for byte.
      const off = runCase(c);
      if (hosted.predicate.block.status === 'missing') {
        expect(hosted.predicate.sessionLogVerdict).toBeDefined();
        expect(hosted.predicate.verdict).toBe(hosted.predicate.sessionLogVerdict?.verdict);
      } else {
        expect(hosted.predicate.sessionLogVerdict).toBeUndefined();
        expect(hosted.predicate.verdict).toBe(off.predicate.verdict);
      }
      expect(hosted.predicate.claims).toEqual(off.predicate.claims);
      expect(hosted.predicate.digests.claims).toBe(off.predicate.digests.claims);

      expect(validateDraftRecord(hosted)).toEqual([]);
      expect(verifyRecord(hosted).problems).toEqual([]);
      expect((await verifySsh(utf8.encode(body.record), body.signature, 'dunstan-record')).ok).toBe(
        true,
      );
      expect(body.rerun.sessionLogs).toEqual([LOG_NAME]);
    });
  }
});

describe('two logs linked by parentSessionId, through the recorded GitHub', () => {
  const files = ['cursor-parent.json', 'cursor-child.json'];
  let body: Checked;
  let hosted: DunstanRecord;
  let caseDir: string;
  const gitHubIo = () => ({ fetch: fakeNetwork().fetch, env: { GITHUB_TOKEN: 'ghs_test' } });

  beforeAll(async () => {
    caseDir = mkdtempSync(join(tmpdir(), 'dunstan-hosted-linked-'));
    const response = await handle(
      checkRequest(key, {
        repository: REPO,
        pullRequest: PR,
        report: scenarioReport(),
        sessionLogs: files.map((f) => postedFixtureLog(f, `runs/812/${f}`)),
        sessionLogRoot: SESSION_LOG_ROOT,
      }),
      emulated.env,
      { checker: CHECKER, network: fakeNetwork().fetch, now: () => new Date() },
    );
    expect(response.status).toBe(200);
    body = (await response.json()) as Checked;
    hosted = JSON.parse(body.record) as DunstanRecord;
    // What a caller keeps beside the record: the record, its signature and the named logs.
    writeFileSync(join(caseDir, body.rerun.file), body.record);
    writeFileSync(join(caseDir, `${body.rerun.file}.sig`), body.signature);
    copyFileSync(emulated.signing.allowedSigners, join(caseDir, 'record-signers'));
    body.rerun.sessionLogs.forEach((name, i) => {
      copyFileSync(join(SESSION_LOGS, files[i] as string), join(caseDir, name));
    });
  });

  it('writes the predicate dunstan check --session-log writes for both', async () => {
    expect(body.rerun.sessionLogs).toEqual(files);
    expect(hosted.predicate.evidence.sessionLogs?.map((s) => s.parentSessionId)).toEqual([
      null,
      '11111111-aaaa-4bbb-8ccc-000000000001',
    ]);
    const localDir = mkdtempSync(join(tmpdir(), 'dunstan-hosted-linked-cli-'));
    const report = join(localDir, 'report.md');
    writeFileSync(report, scenarioReport());
    const local = await cliWithLogs(
      [
        '--repo',
        REPO,
        '--pr',
        String(PR),
        '--report-file',
        report,
        ...files.flatMap((f) => ['--session-log', join(SESSION_LOGS, f)]),
        '--session-log-root',
        SESSION_LOG_ROOT,
      ],
      join(localDir, recordFileName(REPO, PR)),
      gitHubIo(),
    );
    expect(comparable(hosted, { readAt: false })).toBe(comparable(local, { readAt: false }));
    expect(hosted.predicate.sourceComparison).toBeDefined();
    expect(hosted.predicate.observedClaims?.map((o) => o.sessionId)).toEqual(
      expect.arrayContaining([
        '11111111-aaaa-4bbb-8ccc-000000000001',
        '22222222-aaaa-4bbb-8ccc-000000000002',
      ]),
    );
  });

  it('verifies offline with dunstan verify --sig', async () => {
    const file = join(caseDir, body.rerun.file);
    const out: string[] = [];
    const code = await main(
      [
        'verify',
        file,
        '--sig',
        `${file}.sig`,
        '--allowed-signers',
        join(caseDir, 'record-signers'),
      ],
      cliIo({ out: (t: string) => out.push(t), err: (t: string) => out.push(t) }) as never,
    );
    expect(out.join('')).toContain('Good "dunstan-record" signature');
    expect(code).toBe(0);
  });

  it('is reproduced by dunstan rerun with the named files', async () => {
    const out: string[] = [];
    const rerunPath = join(caseDir, 'rerun.json');
    const code = await main(
      [
        'rerun',
        join(caseDir, body.rerun.file),
        ...body.rerun.sessionLogs.flatMap((name) => ['--session-log', join(caseDir, name)]),
        '--session-log-root',
        SESSION_LOG_ROOT,
        '--out',
        rerunPath,
      ],
      cliIo({ ...gitHubIo(), out: (t: string) => out.push(t) }) as never,
    );
    expect(out.join('')).toContain('evidence unchanged');
    expect(code).toBe(0);
    const again = JSON.parse(readFileSync(rerunPath, 'utf8')) as DunstanRecord;
    // The re-run names its own output file; everything else is the hosted record's.
    const same = { rerun: false, readAt: false };
    expect(comparable(again, same)).toBe(comparable(hosted, same));
    expect(again.predicate.digests).toEqual(hosted.predicate.digests);
  });
});

// ---------------------------------------------------------------- no block, a file list (D.17.10)

// A report with no block and a log in the form `dunstan session-log` writes, through the recorded
// GitHub over the real GuardedTransport: the hosted check reads the pull request's files, once, by
// the shared reader and the route its allowlist already admits, and writes the predicate `dunstan
// check --session-log` writes. The log is made here: it writes file1.txt, the recorded pull
// request's one file, runs the tests and names the recorded head.
describe('no block and a file list, through the recorded GitHub (D.17.10)', () => {
  const trimmed = new TextEncoder().encode(
    `${JSON.stringify({
      dunstanSessionLog: '0.1',
      sessionId: 'session-hosted-no-block',
      parentSessionId: null,
      provider: { harness: { name: 'claude-code' }, models: [{ name: 'example-model' }] },
      affectedEntities: [{ gitCommit: HEAD }],
      timeline: [
        ['preToolUse', 'Write', 't1', { file_path: 'file1.txt' }],
        ['postToolUse', 'Write', 't1', { file_path: 'file1.txt' }],
        [
          'preToolUse',
          'Bash',
          't2',
          { commandClass: 'test', commandPattern: 'test.package-manager' },
        ],
        [
          'postToolUse',
          'Bash',
          't2',
          { commandClass: 'test', commandPattern: 'test.package-manager' },
        ],
      ].map(([event, tool_name, tool_use_id, tool_input], i) => ({
        eventId: `e${i + 1}`,
        event,
        ts: `2026-12-24T10:00:0${i}Z`,
        tool_name,
        tool_use_id,
        tool_input,
      })),
    })}\n`,
  );
  const NO_BLOCK_REPORT = 'Done: file1.txt changed and the tests pass.\n';

  it('reads the file list once and writes the predicate dunstan check --session-log writes', async () => {
    const network = fakeNetwork();
    const response = await handle(
      checkRequest(key, {
        repository: REPO,
        pullRequest: PR,
        report: NO_BLOCK_REPORT,
        sessionLogs: [postedLog(trimmed, 'runs/900/session.json')],
      }),
      emulated.env,
      { checker: CHECKER, network: network.fetch, now: () => new Date() },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Checked;
    const hosted = JSON.parse(body.record) as DunstanRecord;
    const paths = network.requests.map((r) => `${r.method} ${new URL(r.url).pathname}`);
    expect(paths.filter((p) => p === `GET /repos/${REPO}/pulls/${PR}/files`)).toHaveLength(1);
    expect(paths.filter((p) => p === 'POST /graphql')).toEqual([]);

    expect(hosted.predicate.block.status).toBe('missing');
    expect(hosted.predicate.evidence.files).toMatchObject({ status: 'ok', complete: true });
    expect(
      hosted.predicate.observedClaims?.map((c) => [c.kind, c.value, c.verdict, c.reason]),
    ).toEqual([
      ['file_written', 'file1.txt', 'pass', undefined],
      ['command_run', 'test', 'unverifiable', 'command_local_only'],
      ['commit_produced', HEAD, 'pass', undefined],
    ]);
    expect(hosted.predicate.sessionLogVerdict).toEqual({ verdict: 'pass', reasons: [] });

    const localDir = mkdtempSync(join(tmpdir(), 'dunstan-hosted-no-block-'));
    const report = join(localDir, 'report.md');
    writeFileSync(report, NO_BLOCK_REPORT);
    const log = join(localDir, 'session.json');
    writeFileSync(log, trimmed);
    const local = await cliWithLogs(
      ['--repo', REPO, '--pr', String(PR), '--report-file', report, '--session-log', log],
      join(localDir, recordFileName(REPO, PR)),
      { fetch: fakeNetwork().fetch, env: { GITHUB_TOKEN: 'ghs_test' } },
    );
    expect(comparable(hosted, { readAt: false })).toBe(comparable(local, { readAt: false }));
    expect(body.verdict).toBe('pass');
    expect(validateDraftRecord(hosted)).toEqual([]);
    expect(verifyRecord(hosted).problems).toEqual([]);
  });
});

// ---------------------------------------------------------------- review blocks (DRAFT D.18)

// Every case in fixtures/review-blocks/ runs through POST /v0.1/check over the real GuardedTransport
// and githubReaders against the fixture's recorded GitHub scenario, and must match `dunstan check`
// on verdict, claim rows, digests and reviewChain.
interface ReviewFixtureCase {
  description: string;
  report?: string[];
  reportFrom?: string;
  scenario?: Scenario;
  scenarioFrom?: string;
  scenarioPatch?: Partial<Scenario>;
}

const REVIEW_FIXTURES = new URL('../../fixtures/review-blocks/', import.meta.url);
const REVIEW_NAMES = readdirSync(REVIEW_FIXTURES, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

function readReviewCase(name: string): ReviewFixtureCase {
  return JSON.parse(
    readFileSync(new URL(`${name}/case.json`, REVIEW_FIXTURES), 'utf8'),
  ) as ReviewFixtureCase;
}

function reviewReportOf(name: string): string {
  const c = readReviewCase(name);
  if (c.reportFrom !== undefined) return reviewReportOf(c.reportFrom);
  return (c.report ?? []).join('\n');
}

function reviewScenarioOf(name: string): Scenario {
  const c = readReviewCase(name);
  const base =
    c.scenarioFrom === undefined ? (c.scenario as Scenario) : reviewScenarioOf(c.scenarioFrom);
  return { ...structuredClone(base), ...structuredClone(c.scenarioPatch ?? {}) };
}

function reviewNetwork(scenario: Scenario): typeof fetch {
  const app = fakeNetwork();
  const gh = fakeGitHub(scenario);
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (new URL(url).pathname.startsWith('/app/')) return app.fetch(input, init);
    return gh.fetch(input, init);
  }) as typeof fetch;
}

describe('hosted parity with dunstan check on review blocks (DRAFT D.18)', () => {
  it('covers all fourteen fixtures/review-blocks cases', () => {
    expect(REVIEW_NAMES).toHaveLength(14);
  });

  for (const name of REVIEW_NAMES) {
    it(`${name}: same verdict, claim rows, digests and reviewChain as dunstan check`, async () => {
      const scenario = reviewScenarioOf(name);
      const reportText = reviewReportOf(name);
      const response = await handle(
        checkRequest(key, {
          repository: FIXTURE_REPOSITORY,
          pullRequest: 7,
          report: reportText,
        }),
        emulated.env,
        {
          checker: CHECKER,
          network: reviewNetwork(scenario),
          now: () => new Date('2026-12-19T09:00:00Z'),
        },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        verdict: string;
        record: string;
        signature: string;
      };
      const hosted = JSON.parse(body.record) as DunstanRecord;

      const caseDir = mkdtempSync(join(dir, `review-${name}-`));
      const reportPath = join(caseDir, 'report.md');
      writeFileSync(reportPath, reportText);
      const local = await cliWithLogs(
        ['--repo', FIXTURE_REPOSITORY, '--pr', '7', '--report-file', reportPath],
        join(caseDir, recordFileName(FIXTURE_REPOSITORY, 7)),
        { fetch: fakeGitHub(scenario).fetch, env: { GITHUB_TOKEN: 'ghs_test' } },
      );

      expect(body.verdict).toBe(local.predicate.verdict);
      expect(hosted.predicateType).toBe(local.predicateType);
      expect(hosted.predicate.claims).toEqual(local.predicate.claims);
      expect(hosted.predicate.digests).toEqual(local.predicate.digests);
      expect(hosted.predicate.reviewChain).toEqual(local.predicate.reviewChain);
      expect(comparable(hosted, { readAt: false })).toBe(comparable(local, { readAt: false }));
      expect(verifyRecord(hosted).problems).toEqual([]);
      expect((await verifySsh(utf8.encode(body.record), body.signature, 'dunstan-record')).ok).toBe(
        true,
      );
    });
  }

  it('never reads review blocks when the request sends block as an object', async () => {
    const scenario = reviewScenarioOf('03-one-review-commit');
    // Even if the PR description holds a review block, a `block` object request never reads it or
    // makes any review-block GitHub read.
    scenario.pr = { ...scenario.pr, body: reviewReportOf('03-one-review-commit') };
    const seenUrls: string[] = [];
    const inner = reviewNetwork(scenario);
    const spy = (async (input: string | URL | Request, init?: RequestInit) => {
      seenUrls.push(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      return inner(input, init);
    }) as typeof fetch;
    const response = await handle(
      checkRequest(key, {
        repository: FIXTURE_REPOSITORY,
        pullRequest: 7,
        block: {
          dunstan: '0.1',
          headCommit: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1',
          filesChanged: ['src/a.ts'],
        },
      }),
      emulated.env,
      {
        checker: CHECKER,
        network: spy,
        now: () => new Date('2026-12-19T09:00:00Z'),
      },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { verdict: string; record: string };
    const hosted = JSON.parse(body.record) as DunstanRecord;
    expect(hosted.predicateType).toBe('https://barglabs.ai/dunstan/record/v0.1');
    expect(hosted.predicate.reviewChain).toBeUndefined();
    expect(hosted.predicate.verdict).toBe('fail');
    expect(seenUrls.some((u) => u.includes('/commits/') || u.includes('/compare/'))).toBe(false);
  });

  it('matches dunstan check --session-log when review blocks and session logs are posted together', async () => {
    const scenario = reviewScenarioOf('03-one-review-commit');
    const reportText = reviewReportOf('03-one-review-commit');
    const logBytes = new TextEncoder().encode(
      TEMPLATE.replaceAll('FIRST_FILE', 'src/a.ts').replaceAll(
        'HEAD_SHA',
        'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1',
      ),
    );
    const response = await handle(
      checkRequest(key, {
        repository: FIXTURE_REPOSITORY,
        pullRequest: 7,
        report: reportText,
        sessionLogs: [postedLog(logBytes, LOG_URI)],
        sessionLogRoot: SESSION_LOG_ROOT,
      }),
      emulated.env,
      {
        checker: CHECKER,
        network: reviewNetwork(scenario),
        now: () => new Date('2026-12-19T09:00:00Z'),
      },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Checked;
    const hosted = JSON.parse(body.record) as DunstanRecord;

    const caseDir = mkdtempSync(join(dir, 'review-and-logs-'));
    const reportPath = join(caseDir, 'report.md');
    writeFileSync(reportPath, reportText);
    const logPath = join(caseDir, LOG_NAME);
    writeFileSync(logPath, logBytes);
    const local = await cliWithLogs(
      [
        '--repo',
        FIXTURE_REPOSITORY,
        '--pr',
        '7',
        '--report-file',
        reportPath,
        '--session-log',
        logPath,
        '--session-log-root',
        SESSION_LOG_ROOT,
      ],
      join(caseDir, recordFileName(FIXTURE_REPOSITORY, 7)),
      { fetch: fakeGitHub(scenario).fetch, env: { GITHUB_TOKEN: 'ghs_test' } },
    );

    expect(body.verdict).toBe('pass');
    expect(hosted.predicate.reviewChain?.held).toBe(true);
    expect(hosted.predicate.evidence.sessionLogs).toHaveLength(1);
    expect(comparable(hosted, { readAt: false })).toBe(comparable(local, { readAt: false }));
    expect(validateDraftRecord(hosted)).toEqual([]);
    expect(verifyRecord(hosted).problems).toEqual([]);
  });
});
