// Selection signal E, `session_log` (docs/hosted.md, "Plans"; #232): a request whose session logs
// give at least one commit or written file asks for the check, and the pull request is then checked
// and counted as any other. A log with only commands is no sign. The exclusion label still wins. A
// request with no session logs does not read E, so its answer and ledger row are as before.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { issueKeySql, newApiKey } from '../scripts/issue-key.js';
import { type Deps, handle } from '../src/app.js';
import { FREE_MONTHLY_LIMIT } from '../src/meter.js';
import {
  type Answer,
  checkRequest,
  type Emulated,
  emulators,
  fakeNetwork,
  HEAD,
  INSTALLATION,
  installationPayload,
  type PostedSessionLog,
  PR,
  postedLog,
  REPO,
  recorded,
  recordedGitHub,
  SESSION_LOG_ROOT,
  scenarioReport,
  webhook,
} from './support.js';

const CHECKER = { name: 'dunstan', version: '0.1.33', digest: { sha256: 'a'.repeat(64) } };
const NOW = new Date('2026-10-04T12:00:00Z');
const REPO_KEY = REPO.toLowerCase();
const PLAIN = 'Please pull these awesome changes in!';
// The one fixed sentence `dunstan send` sends when it cannot read the description: no block.
const NO_BLOCK = 'No report was written for this pull request.';
const FOUR = ['agent_account', 'tool_signature_body', 'handback_block', 'customer_label'];
const FIVE = [...FOUR, 'session_log'];

let emulated: Emulated;

// A hand-made Cursor log (none is a real log) under SESSION_LOG_ROOT: a commit it produced, files it
// wrote, and commands it ran, as asked.
function cursorLog(
  id: string,
  work: { commit?: string; writes?: string[]; commands?: string[] },
): PostedSessionLog {
  const timeline: unknown[] = [
    { eventId: `${id}-p`, event: 'beforeSubmitPrompt', ts: '2026-10-04T10:00:00Z', prompt: 'Go' },
  ];
  (work.writes ?? []).forEach((path, i) => {
    timeline.push({
      eventId: `${id}-w${i}`,
      event: 'postToolUse',
      ts: '2026-10-04T10:00:01Z',
      tool_name: 'Write',
      tool_use_id: `${id}-w${i}`,
      tool_input: { file_path: `${SESSION_LOG_ROOT}/${path}` },
    });
  });
  (work.commands ?? []).forEach((command, i) => {
    timeline.push(
      {
        eventId: `${id}-s${i}`,
        event: 'preToolUse',
        ts: '2026-10-04T10:00:02Z',
        tool_name: 'Shell',
        tool_use_id: `${id}-s${i}`,
        tool_input: { command },
      },
      {
        eventId: `${id}-t${i}`,
        event: 'postToolUse',
        ts: '2026-10-04T10:00:03Z',
        tool_name: 'Shell',
        tool_use_id: `${id}-s${i}`,
        exit_code: 0,
      },
    );
  });
  const log = {
    sessionId: id,
    affectedEntities: work.commit === undefined ? [] : [{ gitCommit: work.commit }],
    provider: {
      harness: { name: 'cursor' },
      agent: { name: 'example-agent' },
      models: [{ name: 'example-model' }],
    },
    timeline,
  };
  return postedLog(new TextEncoder().encode(JSON.stringify(log)), `session-${id}.json`);
}

const COMMITTED = cursorLog('commit', { commit: HEAD });
const WROTE = cursorLog('write', { writes: ['file1.txt'] });
const RAN = cursorLog('commands', { commands: ['pnpm test', 'make tidy'] });

interface Pull {
  body?: string | null;
  labels?: { name: string }[];
}

// The recorded GitHub, with the scenario pull request showing no sign unless `pull` gives one.
function github(pull: Pull = {}): Map<string, Answer> {
  const answers = recordedGitHub();
  const base = JSON.parse(recorded('pull')) as Record<string, unknown>;
  answers.set(`GET /repos/${REPO}/pulls/${PR}`, {
    status: 200,
    body: JSON.stringify({ ...base, body: PLAIN, labels: [], ...pull }),
  });
  return answers;
}

function deps(answers: Map<string, Answer> = github()): Deps {
  return {
    checker: CHECKER,
    network: fakeNetwork(answers).fetch,
    now: () => NOW,
    sleep: async () => {},
  };
}

async function setPlan(plan: string): Promise<void> {
  await emulated.env.DB.prepare('UPDATE installations SET plan = ? WHERE id = ?')
    .bind(plan, INSTALLATION)
    .run();
}

async function key(): Promise<string> {
  const { key, hash } = newApiKey();
  const sql = issueKeySql(INSTALLATION, hash, '2026-09-01T00:00:00.000Z', { repository: REPO });
  await emulated.env.DB.prepare(sql).run();
  return key;
}

async function seedMerged(n: number): Promise<void> {
  await emulated.env.DB.prepare(
    'INSERT INTO claim_meter_prs (installation_id, repository, pull_number, first_record_id, ' +
      'last_record_id, has_checked_claim, merged_at, billing_month, created_at, updated_at) ' +
      "VALUES (?, ?, ?, 'r', 'r', 1, '2026-10-02T00:00:00Z', '2026-10', " +
      "'2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')",
  )
    .bind(INSTALLATION, REPO_KEY, n)
    .run();
}

async function ledger() {
  return emulated.env.DB.prepare(
    'SELECT * FROM claim_meter_prs WHERE installation_id = ? AND repository = ? AND pull_number = ?',
  )
    .bind(INSTALLATION, REPO_KEY, PR)
    .first<Record<string, unknown>>();
}

async function leases(): Promise<number> {
  const row = await emulated.env.DB.prepare('SELECT COUNT(*) AS n FROM free_cap_leases').first<{
    n: number;
  }>();
  return row?.n ?? 0;
}

async function stored(): Promise<number> {
  return (await emulated.env.RECORDS.list({ prefix: 'records/' })).objects.length;
}

// A check with `logs` posted (none when empty) and the report `report`.
async function check(
  k: string,
  logs: PostedSessionLog[],
  d = deps(),
  report = NO_BLOCK,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await handle(
    checkRequest(k, {
      repository: REPO,
      pullRequest: PR,
      report,
      ...(logs.length === 0 ? {} : { sessionLogs: logs, sessionLogRoot: SESSION_LOG_ROOT }),
    }),
    emulated.env,
    d,
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

beforeAll(async () => {
  emulated = await emulators();
});
afterAll(async () => {
  await emulated.mf.dispose();
});
beforeEach(async () => {
  const env = emulated.env;
  for (const table of ['free_cap_leases', 'claim_meter_prs', 'api_keys', 'installations']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  const listed = await env.RECORDS.list({ prefix: 'records/' });
  if (listed.objects.length > 0) await env.RECORDS.delete(listed.objects.map((o) => o.key));
  const created = await handle(
    await webhook('installation', installationPayload('created')),
    env,
    deps(),
  );
  expect(created.status).toBe(202);
});

describe('signal E on Free, a pull request with no other sign', () => {
  beforeEach(async () => setPlan('free'));

  it('checks it when a log gives a commit, and counts it', async () => {
    const r = await check(await key(), [COMMITTED]);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('checked');
    expect(r.body.verdict).toBe('pass');
    expect(await ledger()).toMatchObject({
      has_checked_claim: 1,
      record_count: 1,
      signals_json: '["session_log"]',
      signals_read_json: JSON.stringify(FIVE),
    });
    expect(await leases()).toBe(0);
    expect(await stored()).toBe(1);
  });

  it('checks it when a log gives a written file only, and counts it', async () => {
    const r = await check(await key(), [WROTE]);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('checked');
    expect(await ledger()).toMatchObject({
      has_checked_claim: 1,
      signals_json: '["session_log"]',
      signals_read_json: JSON.stringify(FIVE),
    });
  });

  it('skips it when the log gives only commands: nothing counted, held or stored', async () => {
    const r = await check(await key(), [RAN]);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      status: 'skipped',
      reason: 'no_selection_signal',
      signals: [],
      signalsRead: FIVE,
    });
    expect(await ledger()).toBeNull();
    expect(await leases()).toBe(0);
    expect(await stored()).toBe(0);
  });

  it('checks it when one of two logs shows work', async () => {
    const r = await check(await key(), [RAN, WROTE]);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('checked');
    expect(await ledger()).toMatchObject({ has_checked_claim: 1, signals_json: '["session_log"]' });
  });

  it('answers "excluded" for a pull request labelled "do not check", and counts nothing', async () => {
    for (const label of ['do not check', 'darz:do-not-check']) {
      const r = await check(
        await key(),
        [COMMITTED, WROTE],
        deps(github({ labels: [{ name: label }] })),
      );
      expect(r.status).toBe(200);
      expect(r.body).toEqual({
        status: 'skipped',
        reason: 'excluded',
        signals: ['session_log'],
        signalsRead: FIVE,
      });
    }
    expect(await ledger()).toBeNull();
    expect(await leases()).toBe(0);
    expect(await stored()).toBe(0);
  });

  it('names session_log in both of the ledger row’s lists beside another signal that matched', async () => {
    const body = 'Done.\n\n```dunstan-handback\n{"dunstan":"0.1"}\n```\n';
    const r = await check(await key(), [COMMITTED], deps(github({ body })), scenarioReport());
    expect(r.body.status).toBe('checked');
    expect(await ledger()).toMatchObject({
      signals_json: '["handback_block","session_log"]',
      signals_read_json: JSON.stringify(FIVE),
    });
  });
});

describe('signal E and the 20-change Free cap', () => {
  beforeEach(async () => setPlan('free'));

  it('takes a slot for a pull request selected by E alone, and a second check takes no other', async () => {
    for (let n = 1; n < FREE_MONTHLY_LIMIT; n += 1) await seedMerged(n);
    const k = await key();
    expect((await check(k, [COMMITTED])).status).toBe(200);
    // 19 merged and this one held: the twentieth slot is this pull request's.
    expect(await ledger()).toMatchObject({ has_checked_claim: 1, merged_at: null });
    const again = await check(k, [WROTE]);
    expect(again.status).toBe(200);
    expect(again.body.status).toBe('checked');
    expect(await ledger()).toMatchObject({ has_checked_claim: 1, record_count: 2 });
    expect(await leases()).toBe(0);
  });

  it('refuses it at the limit like any other, with 402 and no record', async () => {
    for (let n = 1; n <= FREE_MONTHLY_LIMIT; n += 1) await seedMerged(n);
    const r = await check(await key(), [COMMITTED]);
    expect(r.status).toBe(402);
    expect((r.body.error as { code: string }).code).toBe('allowance_exhausted');
    expect(await ledger()).toBeNull();
    expect(await leases()).toBe(0);
    expect(await stored()).toBe(0);
  });
});

describe('a request with no session logs does not read E', () => {
  beforeEach(async () => setPlan('free'));

  it('answers a pull request with no sign exactly as before, signalsRead included', async () => {
    const r = await check(await key(), []);
    expect(r.body).toEqual({
      status: 'skipped',
      reason: 'no_selection_signal',
      signals: [],
      signalsRead: FOUR,
    });
  });

  it('writes the ledger row of a selected pull request exactly as before', async () => {
    const body = 'Done.\n\n```dunstan-handback\n{"dunstan":"0.1"}\n```\n';
    const r = await check(await key(), [], deps(github({ body })), scenarioReport());
    expect(r.body.status).toBe('checked');
    expect(await ledger()).toMatchObject({
      has_checked_claim: 1,
      signals_json: '["handback_block"]',
      signals_read_json: JSON.stringify(FOUR),
    });
  });
});

describe('an installation set up before plans', () => {
  it('is still not selected: its check with session logs reads no signal', async () => {
    const r = await check(await key(), [RAN]);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('checked');
    expect(await ledger()).toMatchObject({ signals_json: '[]', signals_read_json: '[]' });
  });
});
