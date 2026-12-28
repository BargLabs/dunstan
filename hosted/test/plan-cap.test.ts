// Plans in the hosted check (docs/hosted.md, "Plans"): selection on what the pull request shows, the
// claim meter ledger, the 20-change Free cap with its work leases and reconciliation, the trial that
// becomes Free at its end, and paid plans that lift the cap and let a key name several repositories.
// Installations made before these plans are `operator` and keep their old behaviour.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { issueKeySql, newApiKey } from '../scripts/issue-key.js';
import { setRetentionSql } from '../scripts/set-retention.js';
import { type Deps, handle } from '../src/app.js';
import type { Database, Env } from '../src/env.js';
import {
  acquireLease,
  FREE_MONTHLY_LIMIT,
  finalizeLedger,
  type LedgerEntry,
} from '../src/meter.js';
import { deleteInstallation } from '../src/store.js';
import {
  type Answer,
  checkRequest,
  type Emulated,
  emulators,
  fakeNetwork,
  INSTALLATION,
  installationPayload,
  PR,
  REPO,
  recorded,
  recordedGitHub,
  scenarioReport,
  webhook,
} from './support.js';

const CHECKER = { name: 'dunstan', version: '0.1.36', digest: { sha256: 'a'.repeat(64) } };
// 4 Oct 2026: the billing month is 2026-10.
const NOW = new Date('2026-10-04T12:00:00Z');
const MONTH = '2026-10';
const REPO_KEY = REPO.toLowerCase();
const HANDBACK_BODY = 'Done.\n\n```dunstan-handback\n{"dunstan":"0.1"}\n```\n';

let emulated: Emulated;

interface Pull {
  user?: { login: string; type: string };
  body?: string | null;
  labels?: { name: string }[];
  state?: string;
  merged?: boolean;
  merged_at?: string | null;
}

// The recorded GitHub, with the scenario pull request changed as `pull` says and answers for other
// pull requests (the reconciliation reads) added.
function github(pull: Pull = {}, others: Record<number, Answer> = {}): Map<string, Answer> {
  const answers = recordedGitHub();
  const base = JSON.parse(recorded('pull')) as Record<string, unknown>;
  answers.set(`GET /repos/${REPO}/pulls/${PR}`, {
    status: 200,
    body: JSON.stringify({ ...base, body: HANDBACK_BODY, ...pull }),
  });
  for (const [n, answer] of Object.entries(others))
    answers.set(`GET /repos/${REPO}/pulls/${n}`, answer);
  return answers;
}

function otherPull(
  n: number,
  state: 'open' | 'closed',
  mergedAt: string | null,
  body = 'Please pull these awesome changes in!',
): Answer {
  const base = JSON.parse(recorded('pull')) as Record<string, unknown>;
  return {
    status: 200,
    body: JSON.stringify({
      ...base,
      number: n,
      body,
      state,
      merged: mergedAt !== null,
      merged_at: mergedAt,
    }),
  };
}

function deps(answers: Map<string, Answer> = github()): Deps & { requests: { url: string }[] } {
  const network = fakeNetwork(answers);
  return {
    checker: CHECKER,
    network: network.fetch,
    now: () => NOW,
    sleep: async () => {},
    requests: network.requests,
  };
}

async function setPlan(plan: string, trialEndsAt: string | null = null): Promise<void> {
  await emulated.env.DB.prepare('UPDATE installations SET plan = ?, trial_ends_at = ? WHERE id = ?')
    .bind(plan, trialEndsAt, INSTALLATION)
    .run();
}

async function key(repository: string | null = REPO): Promise<string> {
  const { key, hash } = newApiKey();
  const sql = issueKeySql(INSTALLATION, hash, '2026-09-01T00:00:00.000Z', { repository });
  await emulated.env.DB.prepare(sql).run();
  return key;
}

// A checked pull request already in the ledger: held (no merge), or merged at `mergedAt`.
async function seed(n: number, opts: { mergedAt?: string; claim?: number } = {}): Promise<void> {
  const mergedAt = opts.mergedAt ?? null;
  await emulated.env.DB.prepare(
    'INSERT INTO claim_meter_prs (installation_id, repository, pull_number, first_record_id, ' +
      'last_record_id, has_checked_claim, merged_at, billing_month, created_at, updated_at) ' +
      "VALUES (?, ?, ?, 'r', 'r', ?, ?, ?, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')",
  )
    .bind(INSTALLATION, REPO_KEY, n, opts.claim ?? 1, mergedAt, mergedAt?.slice(0, 7) ?? null)
    .run();
}

async function ledger(n = PR) {
  return emulated.env.DB.prepare(
    'SELECT * FROM claim_meter_prs WHERE installation_id = ? AND repository = ? AND pull_number = ?',
  )
    .bind(INSTALLATION, REPO_KEY, n)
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

// What a check answers: a record, a skip, or an error. `error` is absent on success.
interface Answered {
  status?: string;
  reason?: string;
  verdict?: string;
  id?: string | null;
  error: { code: string; plan?: string; [member: string]: unknown };
}

async function check(
  k: string,
  d = deps(),
  body: Record<string, unknown> = {},
  env: Partial<Env> = {},
) {
  const response = await handle(
    checkRequest(k, { repository: REPO, pullRequest: PR, report: scenarioReport(), ...body }),
    { ...emulated.env, ...env },
    d,
  );
  return { status: response.status, body: (await response.json()) as Answered };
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

describe('selection on Free', () => {
  beforeEach(async () => setPlan('free'));

  it('makes no record for a pull request with none of A, B, C or D, and it takes no slot', async () => {
    const k = await key();
    const d = deps(github({ body: 'Please pull these awesome changes in!' }));
    const r = await check(k, d);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      status: 'skipped',
      reason: 'no_selection_signal',
      signals: [],
      signalsRead: ['agent_account', 'tool_signature_body', 'handback_block', 'customer_label'],
    });
    expect(r.body.verdict).toBeUndefined();
    expect(await stored()).toBe(0);
    expect(await ledger()).toBeNull();
    expect(await leases()).toBe(0);
    // No commit-list request: commit messages are not read yet.
    expect(d.requests.some((q) => q.url.includes('/commits'))).toBe(false);
  });

  it('makes no record for a pull request labelled "do not check", even with a handback block', async () => {
    const k = await key();
    const r = await check(
      k,
      deps(github({ labels: [{ name: 'darz:check' }, { name: 'do not check' }] })),
    );
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'skipped', reason: 'excluded' });
    expect(await stored()).toBe(0);
    expect(await ledger()).toBeNull();
  });

  it('keeps a record already made counting when "do not check" is added after it', async () => {
    const k = await key();
    expect((await check(k)).status).toBe(200);
    const labelled = await check(k, deps(github({ labels: [{ name: 'do not check' }] })));
    expect(labelled.body.status).toBe('skipped');
    const row = await ledger();
    expect(row).toMatchObject({ has_checked_claim: 1, record_count: 1 });
  });

  it('checks a pull request with a handback block in its body and writes the ledger first', async () => {
    const k = await key();
    const r = await check(k);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('checked');
    expect(r.body.verdict).toBe('pass');
    const row = await ledger();
    expect(row).toMatchObject({
      first_record_id: r.body.id,
      last_record_id: r.body.id,
      record_count: 1,
      has_checked_claim: 1,
      signals_json: '["handback_block"]',
      signals_read_json:
        '["agent_account","tool_signature_body","handback_block","customer_label"]',
      merged_at: null,
      billing_month: null,
    });
    expect(await leases()).toBe(0);
    expect(await stored()).toBe(1);
  });

  it('still answers "skipped", not 402, for an unselected pull request at the cap', async () => {
    for (let n = 1; n <= FREE_MONTHLY_LIMIT; n += 1)
      await seed(n, { mergedAt: '2026-10-02T00:00:00Z' });
    const r = await check(await key(), deps(github({ body: 'no marks' })));
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('skipped');
  });
});

// Signal A through the deployed path: the Worker reads hosted/agent-accounts.json, from its build,
// unless AGENT_ACCOUNTS is set (#207).
describe('selection signal A and the published agent-account list', () => {
  beforeEach(async () => setPlan('free'));

  const PLAIN = 'Please pull these awesome changes in!';
  const byAuthor = (login: string) =>
    deps(github({ user: { login, type: 'Bot' }, body: PLAIN, labels: [] }));

  it('selects a pull request by Copilot with no tool line, block or label, AGENT_ACCOUNTS unset', async () => {
    expect(emulated.env.AGENT_ACCOUNTS).toBeUndefined();
    const r = await check(await key(), byAuthor('Copilot'));
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('checked');
    expect(await ledger()).toMatchObject({
      signals_json: '["agent_account"]',
      signals_read_json:
        '["agent_account","tool_signature_body","handback_block","customer_label"]',
    });
  });

  it('reads the published list when AGENT_ACCOUNTS is empty', async () => {
    const r = await check(await key(), byAuthor('Copilot'), {}, { AGENT_ACCOUNTS: '' });
    expect(r.body.status).toBe('checked');
  });

  it('reads only AGENT_ACCOUNTS when it is set to another valid list', async () => {
    const env = { AGENT_ACCOUNTS: '["someone-else[bot]"]' };
    const k = await key();
    const r = await check(k, byAuthor('Copilot'), {}, env);
    expect(r.body).toEqual({
      status: 'skipped',
      reason: 'no_selection_signal',
      signals: [],
      signalsRead: ['agent_account', 'tool_signature_body', 'handback_block', 'customer_label'],
    });
    expect((await check(k, byAuthor('someone-else[bot]'), {}, env)).body.status).toBe('checked');
  });

  it('leaves A unread when AGENT_ACCOUNTS is set but invalid, without falling back to the file', async () => {
    const r = await check(await key(), byAuthor('Copilot'), {}, { AGENT_ACCOUNTS: 'not json' });
    expect(r.body).toEqual({
      status: 'skipped',
      reason: 'no_selection_signal',
      signals: [],
      signalsRead: ['tool_signature_body', 'handback_block', 'customer_label'],
    });
    expect(await stored()).toBe(0);
  });

  it('does not select a pull request by the ordinary user account copilot-swe-agent', async () => {
    const r = await check(await key(), byAuthor('copilot-swe-agent'));
    expect(r.body).toMatchObject({ status: 'skipped', reason: 'no_selection_signal', signals: [] });
    expect(await ledger()).toBeNull();
  });
});

describe('the 20-change Free cap', () => {
  beforeEach(async () => setPlan('free'));

  it('refuses a new pull request with 402 when 20 are merged this month, and makes no record', async () => {
    for (let n = 1; n <= 20; n += 1) await seed(n, { mergedAt: '2026-10-02T00:00:00Z' });
    const r = await check(await key());
    expect(r.status).toBe(402);
    expect(r.body).toEqual({
      error: {
        code: 'allowance_exhausted',
        message: 'hosted check not run: allowance exhausted',
        plan: 'free',
        limit: 20,
        used: 20,
        held: 0,
        billingMonth: MONTH,
      },
    });
    expect(await stored()).toBe(0);
    expect(await ledger()).toBeNull();
    expect(await leases()).toBe(0);
  });

  it('counts a checked pull request with no merge as held, so 19 merged and 1 held is full', async () => {
    for (let n = 1; n <= 19; n += 1) await seed(n, { mergedAt: '2026-10-02T00:00:00Z' });
    await seed(500);
    const r = await check(await key(), deps(github({}, { 500: otherPull(500, 'closed', null) })));
    expect(r.status).toBe(402);
    expect(r.body.error).toMatchObject({ used: 19, held: 1 });
    // The closed pull request was read, keeps its slot (it can reopen), and is marked closed.
    expect(await ledger(500)).toMatchObject({ closed_unmerged: 1, merged_at: null });
  });

  it('lets a pull request that already holds a slot run again without a second slot', async () => {
    for (let n = 1; n <= 19; n += 1) await seed(n, { mergedAt: '2026-10-02T00:00:00Z' });
    const k = await key();
    expect((await check(k)).status).toBe(200);
    const again = await check(k);
    expect(again.status).toBe(200);
    expect(await ledger()).toMatchObject({ record_count: 2, has_checked_claim: 1 });
  });

  it.each([
    ['with no repository id', null],
    ["with the repository's id", 1296269],
  ])(
    'frees a held slot, in a row %s, whose pull request merged in an earlier month, found by reconciliation',
    async (_, id) => {
      for (let n = 1; n <= 19; n += 1) await seed(n, { mergedAt: '2026-10-02T00:00:00Z' });
      await seed(600);
      await emulated.env.DB.prepare(
        'UPDATE claim_meter_prs SET repository_id = ? WHERE pull_number = 600',
      )
        .bind(id)
        .run();
      const d = deps(github({}, { 600: otherPull(600, 'closed', '2026-09-30T23:00:00Z') }));
      const r = await check(await key(), d);
      expect(r.status).toBe(200);
      expect(await ledger(600)).toMatchObject({
        merged_at: '2026-09-30T23:00:00Z',
        billing_month: '2026-09',
      });
    },
  );

  it("does not date a held change from another repository's pull request under the name", async () => {
    for (let n = 1; n <= 19; n += 1) await seed(n, { mergedAt: '2026-10-02T00:00:00Z' });
    await seed(50);
    await emulated.env.DB.prepare(
      'UPDATE claim_meter_prs SET repository_id = 7 WHERE pull_number = 50',
    ).run();
    const d = deps(github({}, { 50: otherPull(50, 'closed', '2026-09-30T23:59:59Z') }));
    expect((await check(await key(), d)).status).toBe(402);
    expect(d.requests.some((q) => q.url.endsWith('/pulls/50'))).toBe(true);
    expect(await ledger(50)).toMatchObject({ repository_id: 7, merged_at: null });
  });

  it('answers 503 when a held pull request cannot be read and the allowance stays full', async () => {
    for (let n = 1; n <= 19; n += 1) await seed(n, { mergedAt: '2026-10-02T00:00:00Z' });
    await seed(700);
    const r = await check(await key(), deps(github({}, { 700: { status: 500, body: '{}' } })));
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe('meter_reconciliation_unavailable');
    expect(await ledger(700)).toMatchObject({ merged_at: null });
    expect((await ledger(700))?.last_merge_read_at).toBe(NOW.toISOString());
  });

  it('answers 409 while another check of the same pull request holds its work lease', async () => {
    const k = await key();
    await emulated.env.DB.prepare(
      'INSERT INTO free_cap_leases (installation_id, repository, pull_number, attempt_token, expires_at) ' +
        "VALUES (?, ?, ?, 'other', '2026-10-04T12:01:00.000Z')",
    )
      .bind(INSTALLATION, REPO_KEY, PR)
      .run();
    const r = await check(k);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('check_in_progress');
    expect(await stored()).toBe(0);
  });

  it('answers 409, not 402, when work leases alone fill the remaining capacity', async () => {
    for (let n = 1; n <= 19; n += 1) await seed(n, { mergedAt: '2026-10-02T00:00:00Z' });
    await emulated.env.DB.prepare(
      'INSERT INTO free_cap_leases (installation_id, repository, pull_number, attempt_token, expires_at) ' +
        "VALUES (?, ?, 9000, 'other', '2026-10-04T12:01:00.000Z')",
    )
      .bind(INSTALLATION, REPO_KEY)
      .run();
    const r = await check(await key());
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('check_in_progress');
  });

  it('never takes a claim check back: a later zero-claim record leaves the pull request counted', async () => {
    const k = await key();
    expect((await check(k)).status).toBe(200);
    const again = await check(k, deps(), { report: 'No block here.' });
    expect(again.body.verdict).toBe('unverifiable');
    expect(await ledger()).toMatchObject({ has_checked_claim: 1, record_count: 2 });
  });

  it('gives a zero-claim result no slot, and releases its lease', async () => {
    for (let n = 1; n <= 19; n += 1) await seed(n, { mergedAt: '2026-10-02T00:00:00Z' });
    const k = await key();
    const r = await check(k, deps(), { report: 'No block here.' });
    expect(r.status).toBe(200);
    expect(r.body.verdict).toBe('unverifiable');
    expect(await ledger()).toMatchObject({ has_checked_claim: 0 });
    expect(await leases()).toBe(0);
    // The slot is still free for another pull request's claim check.
    expect((await check(k)).status).toBe(200);
  });

  it('allows only one of several new pull requests the last slot', async () => {
    for (let n = 1; n <= 19; n += 1) await seed(n, { mergedAt: '2026-10-02T00:00:00Z' });
    const db = emulated.env.DB;
    const results = await Promise.all(
      [801, 802, 803].map((n) => acquireLease(db, INSTALLATION, REPO_KEY, n, `t${n}`, NOW)),
    );
    expect(results.filter((r) => r).length).toBe(1);
  });

  it('lets no check that lost its lease publish a result or remove its replacement’s lease', async () => {
    const db: Database = emulated.env.DB;
    expect(await acquireLease(db, INSTALLATION, REPO_KEY, 900, 'first', NOW)).toBe(true);
    // The first lease expires; a second check takes the pull request.
    const later = new Date(NOW.getTime() + 10 * 60_000);
    expect(await acquireLease(db, INSTALLATION, REPO_KEY, 900, 'second', later)).toBe(true);
    const entry: LedgerEntry = {
      installationId: INSTALLATION,
      repository: REPO_KEY,
      repositoryId: null,
      pullNumber: 900,
      recordId: 'f'.repeat(64),
      hasCheckedClaim: true,
      signals: ['handback_block'],
      signalsRead: ['handback_block'],
      mergedAt: null,
      closedUnmerged: false,
    };
    expect(await finalizeLedger(db, entry, 'first', later)).toBe(false);
    // Uninstalled while it ran: the lease goes, and nothing is published.
    await db.prepare('UPDATE installations SET deleting = 1').run();
    expect(await acquireLease(db, INSTALLATION, REPO_KEY, 901, 'gone', later)).toBe(true);
    expect(await finalizeLedger(db, { ...entry, pullNumber: 901 }, 'gone', later)).toBe(false);
    await db.prepare('UPDATE installations SET deleting = 0').run();
    expect(await ledger(900)).toBeNull();
    expect(await leases()).toBe(1);
    expect(await finalizeLedger(db, entry, 'second', later)).toBe(true);
    expect(await leases()).toBe(0);
  });

  it('carries a held pull request into the next month, and counts a merge in its own month', async () => {
    await seed(1, { mergedAt: '2026-09-30T23:59:59Z' });
    for (let n = 2; n <= 20; n += 1) await seed(n);
    // 1 merged in September and 19 held from September: 19 of October's 20 are taken.
    const answers: Record<number, Answer> = { 1348: otherPull(1348, 'open', null, HANDBACK_BODY) };
    for (let n = 2; n <= 20; n += 1) answers[n] = otherPull(n, 'open', null);
    const k = await key();
    expect((await check(k, deps(github({}, answers)))).status).toBe(200);
    const next = await check(k, deps(github({}, answers)), { pullRequest: 1348 });
    expect(next.status).toBe(402);
    expect(next.body.error).toMatchObject({ used: 0, held: 20, billingMonth: MONTH });
  });

  it('answers 503, with no record, when the pull request itself cannot be read for selection', async () => {
    const answers = github();
    answers.set(`GET /repos/${REPO}/pulls/${PR}`, { status: 500, body: '{}' });
    const r = await check(await key(), deps(answers));
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe('selection_unavailable');
    expect(await stored()).toBe(0);
    expect(await ledger()).toBeNull();
  });

  it('refuses an unbound key on Free with 402, and leaves the key in place', async () => {
    const k = await key(null);
    const r = await check(k);
    expect(r.status).toBe(402);
    expect(r.body.error.code).toBe('repository_required_on_free');
    const keys = await emulated.env.DB.prepare('SELECT COUNT(*) AS n FROM api_keys').first<{
      n: number;
    }>();
    expect(keys?.n).toBe(1);
  });

  it('records the merge the check itself read, in its UTC month', async () => {
    const r = await check(
      await key(),
      deps(github({ state: 'closed', merged: true, merged_at: '2026-10-01T00:00:01Z' })),
    );
    expect(r.status).toBe(200);
    expect(await ledger()).toMatchObject({
      merged_at: '2026-10-01T00:00:01Z',
      billing_month: MONTH,
    });
  });
});

describe('the trial, and its end', () => {
  it('is uncapped before its end', async () => {
    await setPlan('trial', '2026-10-20T00:00:00.000Z');
    for (let n = 1; n <= 20; n += 1) await seed(n, { mergedAt: '2026-10-02T00:00:00Z' });
    const r = await check(await key());
    expect(r.status).toBe(200);
    expect(await ledger()).toMatchObject({ has_checked_claim: 1 });
  });

  it('selects on the pull request during the trial too', async () => {
    await setPlan('trial', '2026-10-20T00:00:00.000Z');
    const r = await check(await key(), deps(github({ body: 'no marks' })));
    expect(r.body.status).toBe('skipped');
  });

  it('becomes Free at its end: the same key with no expiry still works, capped at 20', async () => {
    await setPlan('trial', '2026-10-04T12:00:00.000Z');
    const k = await key();
    expect((await check(k)).status).toBe(200);
    for (let n = 1; n <= 20; n += 1) await seed(n, { mergedAt: '2026-10-02T00:00:00Z' });
    const r = await check(k, deps(), { pullRequest: PR });
    // The scenario PR holds a slot already, so it reruns; a new PR is refused.
    expect(r.status).toBe(200);
    await emulated.env.DB.prepare('DELETE FROM claim_meter_prs WHERE pull_number = ?')
      .bind(PR)
      .run();
    const refused = await check(k);
    expect(refused.status).toBe(402);
    expect(refused.body.error.plan).toBe('free');
  });

  it('is Free when a trial has no end recorded', async () => {
    await setPlan('trial', null);
    for (let n = 1; n <= 20; n += 1) await seed(n, { mergedAt: '2026-10-02T00:00:00Z' });
    expect((await check(await key())).status).toBe(402);
  });
});

describe('paid plans', () => {
  // A key as darz-hosted makes it on a paid plan: a list, and its first repository as the one for Free.
  async function planKey(repositories: string[]): Promise<string> {
    const { key, hash } = newApiKey();
    await emulated.env.DB.prepare(
      'INSERT INTO api_keys (key_hash, installation_id, created_at, repository, repositories) ' +
        "VALUES (?, ?, '2026-09-02T00:00:00.000Z', ?, ?)",
    )
      .bind(hash, INSTALLATION, repositories[0], JSON.stringify(repositories))
      .run();
    return key;
  }
  const read = async (k: string, id: string) =>
    (
      await handle(
        new Request(`https://hosted.test/v0.1/records/${id}`, {
          headers: { authorization: `Bearer ${k}` },
        }),
        emulated.env,
        deps(),
      )
    ).status;
  const OTHER = 'example-org/other-repo';

  for (const plan of ['pro', 'team', 'regulated']) {
    it(`${plan}: lifts the cap, and a key checks and reads only the repositories it was made for`, async () => {
      await setPlan(plan);
      for (let n = 1; n <= 20; n += 1) await seed(n, { mergedAt: '2026-10-02T00:00:00Z' });
      const made = [
        [await key(), true],
        [await planKey([OTHER, REPO.toUpperCase()]), true],
        [await key(null), true],
        [await key(OTHER), false],
        [await planKey([OTHER, 'example-org/third']), false],
      ] as const;
      const first = await check(made[0][0]);
      expect(first.status).toBe(200);
      expect(await ledger()).toMatchObject({ has_checked_claim: 1 });
      for (const [k, covers] of made) {
        const d = deps();
        const r = await check(k, d);
        expect(r.status).toBe(covers ? 200 : 403);
        if (!covers) {
          expect(r.body.error.code).toBe('key_not_for_repository');
          expect(d.requests).toEqual([]);
        }
        expect(await read(k, String(first.body.id))).toBe(covers ? 200 : 404);
      }
    });
  }

  it('off a paid plan, a key with a list works for its first repository alone', async () => {
    for (const plan of ['free', 'operator']) {
      await setPlan(plan);
      const r = await check(await planKey([REPO, OTHER]));
      expect(r.status, plan).toBe(200);
      const second = await planKey([OTHER, REPO]);
      expect((await check(second)).body.error.code, plan).toBe('key_not_for_repository');
      expect(await read(second, String(r.body.id)), plan).toBe(404);
      await emulated.env.DB.prepare('DELETE FROM api_keys').run();
    }
  });

  it('still selects on the pull request', async () => {
    await setPlan('pro');
    const r = await check(await key(), deps(github({ body: 'no marks' })));
    expect(r.body.status).toBe('skipped');
  });
});

describe('operator installations, made before plans', () => {
  it('are neither selected nor capped, and their checks still enter the ledger', async () => {
    for (let n = 1; n <= 25; n += 1) await seed(n, { mergedAt: '2026-10-02T00:00:00Z' });
    const k = await key();
    const r = await check(k, deps(github({ body: 'no marks' })));
    expect(r.status).toBe(200);
    expect(r.body.verdict).toBe('pass');
    expect(await ledger()).toMatchObject({ signals_json: '[]', has_checked_claim: 1 });
    const other = await check(k, deps(), { repository: 'example-org/other-repo' });
    expect(other.status).toBe(403);
  });
});

describe('the ledger and what is kept', () => {
  it('is written with retention 0, when no record is stored', async () => {
    await setPlan('free');
    await emulated.env.DB.prepare(setRetentionSql(INSTALLATION, 0)).run();
    const r = await check(await key());
    expect(r.status).toBe(200);
    expect(r.body.id).toBeNull();
    expect(await stored()).toBe(0);
    const row = await ledger();
    expect(row?.first_record_id).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.has_checked_claim).toBe(1);
  });

  it('is deleted, with the work leases, when the installation is', async () => {
    await seed(1);
    await acquireLease(emulated.env.DB, INSTALLATION, REPO_KEY, 2, 't', NOW);
    await deleteInstallation(emulated.env, INSTALLATION);
    expect(await ledger(1)).toBeNull();
    expect(await leases()).toBe(0);
  });

  it('is deleted with the keys, before the records, so an interrupted uninstall leaves none', async () => {
    await seed(1);
    await acquireLease(emulated.env.DB, INSTALLATION, REPO_KEY, 2, 't', NOW);
    const failing = {
      ...emulated.env.RECORDS,
      list: async () => {
        throw new Error('bucket unavailable');
      },
    };
    await expect(
      deleteInstallation({ ...emulated.env, RECORDS: failing }, INSTALLATION),
    ).rejects.toThrow();
    const installation = await emulated.env.DB.prepare(
      'SELECT deleting FROM installations WHERE id = ?',
    )
      .bind(INSTALLATION)
      .first<{ deleting: number }>();
    expect(installation?.deleting).toBe(1);
    expect(await ledger(1)).toBeNull();
    expect(await leases()).toBe(0);
  });
});
