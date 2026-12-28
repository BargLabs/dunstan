// Automatic records (docs/hosted.md, "Automatic records"): a merge GitHub reports becomes one signed
// record, only where an administrator turned them on, under the same selection, key and Free limits as
// a request; a failure that can pass is tried again, and one that cannot keeps its code.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { issueKeySql, newApiKey } from '../scripts/issue-key.js';
import { automaticLine, type Deps, handle, scheduledChecks } from '../src/app.js';
import {
  CLAIM_MS,
  FAILED_KEPT_DAYS,
  JOBS_PER_RUN,
  MAX_ATTEMPTS,
  mergedPullRequest,
} from '../src/automatic.js';
import { FREE_MONTHLY_LIMIT, settleChange } from '../src/meter.js';
import {
  type Answer,
  checkRequest,
  type Emulated,
  emulators,
  fakeNetwork,
  HEAD,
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
const START = new Date('2026-10-04T12:00:00Z');
const REPOSITORY_ID = 1296269;
const MERGED_AT = '2026-10-04T11:59:00Z';

let emulated: Emulated;
let clock: Date;
let pending: Promise<unknown>[];

function github(pull: Record<string, unknown> = {}): Map<string, Answer> {
  const answers = recordedGitHub();
  const base = JSON.parse(recorded('pull')) as Record<string, unknown>;
  answers.set(`GET /repos/${REPO}/pulls/${PR}`, {
    status: 200,
    body: JSON.stringify({
      ...base,
      body: scenarioReport(),
      state: 'closed',
      merged: true,
      merged_at: MERGED_AT,
      merge_commit_sha: 'e5bd3914e2e596debea16f433f57875b5b90bcd6',
      ...pull,
    }),
  });
  return answers;
}

function deps(answers = github(), now = false): Deps {
  return {
    checker: CHECKER,
    network: fakeNetwork(answers).fetch,
    now: () => clock,
    sleep: async () => {},
    ...(now ? { later: (work) => pending.push(work) } : {}),
  };
}

function merge(over: Record<string, unknown> = {}, pr: Record<string, unknown> = {}) {
  return {
    action: 'closed',
    installation: { id: INSTALLATION },
    repository: { id: REPOSITORY_ID, full_name: REPO },
    pull_request: { number: PR, merged: true, head: { sha: HEAD }, ...pr },
    ...over,
  };
}

async function turnOn(mode: 'agent' | 'every', repositoryId = REPOSITORY_ID, id = INSTALLATION) {
  await emulated.env.DB.prepare(
    'INSERT OR REPLACE INTO automatic_repositories (installation_id, repository_id, repository, mode, ' +
      'enabled_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
    .bind(id, repositoryId, REPO, mode, START.toISOString(), START.toISOString())
    .run();
}

async function plan(name: string) {
  await emulated.env.DB.prepare('UPDATE installations SET plan = ? WHERE id = ?')
    .bind(name, INSTALLATION)
    .run();
}

// Delivers a merge and runs it behind the answer, as the Worker does.
async function deliver(answers = github(), payload: unknown = merge()) {
  const response = await handle(
    await webhook('pull_request', payload),
    emulated.env,
    deps(answers, true),
  );
  await Promise.all(pending);
  pending = [];
  return { status: response.status, body: await response.json() };
}

async function records(): Promise<{ id: string; predicate: Record<string, unknown> }[]> {
  const { objects } = await emulated.env.RECORDS.list({ prefix: 'records/' });
  return Promise.all(
    objects.map(async (o) => {
      const stored = await (await emulated.env.RECORDS.get(o.key))?.text();
      const { record } = JSON.parse(stored ?? '{}') as { record: string };
      return { id: o.key, predicate: JSON.parse(record).predicate };
    }),
  );
}

async function jobs() {
  const { results } = await emulated.env.DB.prepare(
    'SELECT pull_number, attempts, failed, next_attempt_at FROM automatic_checks',
  ).all<{
    pull_number: number;
    attempts: number;
    failed: string | null;
    next_attempt_at: string;
  }>();
  return results;
}

async function issueBound(repository: string | null): Promise<string> {
  const { key, hash } = newApiKey();
  await emulated.env.DB.prepare(issueKeySql(INSTALLATION, hash, START.toISOString())).run();
  await emulated.env.DB.prepare('UPDATE api_keys SET repository = ? WHERE key_hash = ?')
    .bind(repository, hash)
    .run();
  return key;
}

beforeAll(async () => {
  emulated = await emulators();
});
afterAll(async () => {
  await emulated.mf.dispose();
});
beforeEach(async () => {
  clock = START;
  pending = [];
  await handle(await webhook('installation', installationPayload('deleted')), emulated.env, deps());
  await handle(await webhook('installation', installationPayload('created')), emulated.env, deps());
  await plan('pro');
});

describe('a merge GitHub reports', () => {
  it('becomes one signed record of the merged head, read from the description, with no key', async () => {
    await turnOn('every');
    expect(await deliver()).toEqual({
      status: 202,
      body: { installation: INSTALLATION, action: 'queued' },
    });
    const [record, ...others] = await records();
    expect(others).toEqual([]);
    expect(record?.predicate).toMatchObject({
      subject: { repository: REPO, pullRequest: PR, headSha: HEAD },
      report: {
        source: { kind: 'pr-body', locator: `GET /repos/${REPO}/pulls/${PR}#body` },
      },
      verdict: 'pass',
      assurance: { status: 'signed' },
    });
    expect(await jobs()).toEqual([]);
  });

  it('counts in the month of its merge, as a requested check does', async () => {
    await turnOn('every');
    await deliver();
    const row = await emulated.env.DB.prepare(
      'SELECT has_checked_claim, merged_at, billing_month FROM claim_meter_prs',
    ).first();
    expect(row).toEqual({
      has_checked_claim: 1,
      merged_at: MERGED_AT,
      billing_month: '2026-10',
    });
  });

  it('makes nothing where automatic records are off, and reads nothing from GitHub', async () => {
    const network = fakeNetwork(github());
    const response = await handle(await webhook('pull_request', merge()), emulated.env, {
      ...deps(),
      network: network.fetch,
    });
    expect(await response.json()).toEqual({ ignored: 'pull_request' });
    expect(network.requests).toEqual([]);
    expect(await records()).toEqual([]);
    expect(await jobs()).toEqual([]);
  });

  it('is held to the repository id and installation that turned them on', async () => {
    await turnOn('every');
    for (const other of [
      merge({ repository: { id: 7, full_name: REPO } }),
      merge({ installation: { id: 2 } }),
    ]) {
      expect((await deliver(github(), other)).body).toEqual({ ignored: 'pull_request' });
    }
    expect(await records()).toEqual([]);
  });

  it('ignores a close without a merge, other actions and a malformed delivery', async () => {
    await turnOn('every');
    for (const payload of [
      merge({}, { merged: false }),
      merge({ action: 'opened' }),
      merge({}, { head: { sha: 'main' } }),
      merge({}, { number: '1' }),
      { action: 'closed' },
      [],
    ]) {
      expect(mergedPullRequest(payload)).toBeNull();
      expect((await deliver(github(), payload)).body).toEqual({ ignored: 'pull_request' });
    }
    expect(await jobs()).toEqual([]);
  });

  it('is refused with a bad signature before anything is queued', async () => {
    await turnOn('every');
    const response = await handle(
      await webhook('pull_request', merge(), 'another-secret'),
      emulated.env,
      deps(),
    );
    expect(response.status).toBe(401);
    expect(await jobs()).toEqual([]);
  });

  it('delivered twice makes one record', async () => {
    await turnOn('every');
    await deliver();
    clock = new Date(START.getTime() + 60_000);
    await deliver();
    expect(await records()).toHaveLength(1);
  });

  it('adds none to a record that checked a claim at the merged head', async () => {
    const key = await issueBound(null);
    await handle(
      checkRequest(key, { repository: REPO, pullRequest: PR, report: scenarioReport() }),
      emulated.env,
      deps(),
    );
    const before = await records();
    expect(before).toHaveLength(1);
    await turnOn('every');
    await deliver(github({ body: 'A description written later.' }));
    expect(await records()).toEqual(before);
    // It counts in the month of its merge all the same.
    expect(
      await emulated.env.DB.prepare(
        'SELECT merged_at, billing_month, has_checked_claim, record_count FROM claim_meter_prs',
      ).first(),
    ).toEqual({
      merged_at: MERGED_AT,
      billing_month: '2026-10',
      has_checked_claim: 1,
      record_count: 1,
    });
  });

  it('a change checked and then left out by its label still counts', async () => {
    const key = await issueBound(null);
    await handle(
      checkRequest(key, { repository: REPO, pullRequest: PR, report: scenarioReport() }),
      emulated.env,
      deps(github({ merged_at: null, state: 'open' })),
    );
    await turnOn('every');
    await deliver(github({ labels: [{ name: 'do not check' }] }));
    expect(await records()).toHaveLength(1);
    expect(await emulated.env.DB.prepare('SELECT merged_at FROM claim_meter_prs').first()).toEqual({
      merged_at: MERGED_AT,
    });
  });
});

describe('the merge date of a change checked before it merged', () => {
  const meter = async () =>
    (
      await emulated.env.DB.prepare(
        'SELECT installation_id AS id, repository, merged_at, billing_month, closed_unmerged ' +
          'FROM claim_meter_prs',
      ).all()
    ).results;
  const row = (over: object = {}) => ({
    id: INSTALLATION,
    repository: REPO.toLowerCase(),
    merged_at: MERGED_AT,
    billing_month: '2026-10',
    closed_unmerged: 0,
    ...over,
  });
  const HELD = [row({ merged_at: null, billing_month: null })];
  const checkOpen = async (pull: Record<string, unknown> = {}) => {
    const key = await issueBound(null);
    await handle(
      checkRequest(key, { repository: REPO, pullRequest: PR, report: scenarioReport() }),
      emulated.env,
      deps(github({ state: 'open', merged: false, merged_at: null, ...pull })),
    );
    expect(await meter()).toEqual(HELD);
    clock = new Date(START.getTime() + 60_000);
  };
  const notice = (pr: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
    merge(over, { merged_at: MERGED_AT, ...pr });

  it('comes with the notice where automatic records are off, with nothing read from GitHub', async () => {
    await checkOpen();
    const network = fakeNetwork(github());
    const response = await handle(await webhook('pull_request', notice()), emulated.env, {
      ...deps(),
      network: network.fetch,
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ ignored: 'pull_request' });
    expect(await meter()).toEqual([row()]);
    expect(network.requests).toEqual([]);
    expect(await records()).toHaveLength(1);
    expect(await jobs()).toEqual([]);
  });

  it("finds the change whatever the letter case of the repository's name", async () => {
    await checkOpen();
    const repository = { id: REPOSITORY_ID, full_name: REPO.toUpperCase() };
    await deliver(github(), notice({}, { repository }));
    expect(await meter()).toEqual([row()]);
  });

  it('counts in the month of the merge, not of the notice', async () => {
    await checkOpen();
    await deliver(github(), notice({ merged_at: '2026-09-30T23:59:59Z' }));
    expect(await meter()).toEqual([
      row({ merged_at: '2026-09-30T23:59:59Z', billing_month: '2026-09' }),
    ]);
  });

  it('stays as first written when another notice comes', async () => {
    await checkOpen();
    await deliver(github(), notice());
    await deliver(github(), notice({ merged_at: '2026-11-01T00:00:00Z' }));
    expect(await meter()).toEqual([row()]);
  });

  it('is not taken from a notice of another change, repository or installation, or one without a date', async () => {
    await checkOpen();
    for (const other of [
      notice({ number: PR + 1 }),
      notice({}, { repository: { id: 7, full_name: 'example-org/another' } }),
      notice({}, { installation: { id: 2 } }),
      notice({ merged: false }),
      notice({}, { action: 'edited' }),
      notice({ merged_at: null }),
      notice({ merged_at: 'yesterday' }),
      notice({ merged_at: '2026-10-04' }),
      notice({ merged_at: '2026-10-04T11:59:00+02:00' }),
      notice({ merged_at: 7 }),
      merge(),
    ]) {
      expect((await deliver(github(), other)).status).toBe(202);
      expect(await meter()).toEqual(HELD);
    }
  });

  it('is not taken from a notice with a bad signature', async () => {
    await checkOpen();
    const forged = await webhook('pull_request', notice(), 'another-secret');
    expect((await handle(forged, emulated.env, deps())).status).toBe(401);
    expect(await meter()).toEqual(HELD);
  });

  it('is not taken from a notice of another repository that now has the name', async () => {
    await checkOpen();
    await deliver(github(), notice({}, { repository: { id: 7, full_name: REPO } }));
    expect(await meter()).toEqual(HELD);
  });

  it('comes with the notice where automatic records are on and GitHub does not answer', async () => {
    await checkOpen();
    await turnOn('every');
    await deliver(github().set(TOKEN, { status: 502, body: '' }), notice());
    expect(await jobs()).toMatchObject([{ attempts: 1, failed: null }]);
    expect(await meter()).toEqual([row()]);
  });

  it('a write that fails is an error to GitHub, and the queued check still writes it', async () => {
    await checkOpen();
    await turnOn('every');
    const { DB } = emulated.env;
    const failing = {
      ...emulated.env,
      DB: {
        batch: DB.batch.bind(DB),
        prepare: (sql: string) => {
          if (sql.startsWith('UPDATE claim_meter_prs SET merged_at')) throw new Error('D1');
          return DB.prepare(sql);
        },
      } as typeof DB,
    };
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await handle(await webhook('pull_request', notice()), failing, deps());
    log.mockRestore();
    expect(response.status).toBe(500);
    expect(await meter()).toEqual(HELD);
    await scheduledChecks(emulated.env, deps());
    expect(await meter()).toEqual([row()]);
    expect(await jobs()).toEqual([]);
  });

  it('comes with the check when the change merges while it is first checked', async () => {
    const key = await issueBound(null);
    const open = fakeNetwork(github({ state: 'open', merged: false, merged_at: null })).fetch;
    const closed = fakeNetwork(github()).fetch;
    let merged = false;
    const network: typeof fetch = async (input, init) => {
      if (!merged && String(input instanceof Request ? input.url : input).includes('/files')) {
        merged = true;
        // The notice comes first: there is no row for it to date yet.
        expect((await deliver(github(), notice())).status).toBe(202);
        expect(await meter()).toEqual([]);
        return open(input, init);
      }
      return (merged ? closed : open)(input, init);
    };
    const response = await handle(
      checkRequest(key, { repository: REPO, pullRequest: PR, report: scenarioReport() }),
      emulated.env,
      { ...deps(), network },
    );
    expect([merged, response.status]).toEqual([true, 200]);
    expect(await meter()).toEqual([row()]);
  });

  it('stores nothing for a change the service never checked', async () => {
    await deliver(github(), notice());
    expect(await meter()).toEqual([]);
    expect(await jobs()).toEqual([]);
  });

  it('is written from GitHub when the automatic check then cannot be made', async () => {
    const { head } = JSON.parse(recorded('pull')) as { head: object };
    await checkOpen({ head: { ...head, sha: 'f'.repeat(40) } });
    await turnOn('every');
    const failing = github();
    failing.set(`GET /repos/${REPO}/pulls/${PR}/files?per_page=100&page=1`, {
      status: 502,
      body: '',
    });
    await deliver(failing);
    expect(await jobs()).toMatchObject([{ attempts: 1, failed: null }]);
    expect(await meter()).toEqual([row()]);
  });

  it('is written from GitHub for a change that no longer shows a sign of an agent', async () => {
    await checkOpen();
    await turnOn('agent');
    await deliver(github({ body: 'Fix.', user: { login: 'a-person', type: 'User' } }));
    expect(await records()).toHaveLength(1);
    expect(await meter()).toEqual([row()]);
  });
});

describe('a record made before the merged head', () => {
  it('is not the record of the merge', async () => {
    const key = await issueBound(null);
    const earlier = JSON.parse(recorded('pull')) as { head: object };
    await handle(
      checkRequest(key, { repository: REPO, pullRequest: PR, report: scenarioReport() }),
      emulated.env,
      deps(github({ merged_at: null, head: { ...earlier.head, sha: 'f'.repeat(40) } })),
    );
    expect(await records()).toHaveLength(1);
    await turnOn('every');
    clock = new Date(START.getTime() + 60_000);
    await deliver();
    expect(
      (await records()).map((r) => (r.predicate.subject as { headSha: string }).headSha).sort(),
    ).toEqual([HEAD, 'f'.repeat(40)]);
  });
});

describe('the repository is known by its id', () => {
  const NEW = 'example-org/renamed';
  // GitHub after the rename: the token names the new name, and only that name answers.
  const renamed = () => {
    const out = new Map<string, Answer>();
    for (const [at, answer] of github()) {
      const swap = (text: string) => text.split(REPO).join(NEW);
      out.set(swap(at), { ...answer, body: swap(answer.body as string) });
    }
    return out;
  };
  const names = async () =>
    (await records()).map((r) => (r.predicate.subject as { repository: string }).repository);

  it('renamed before the merge, a key made for the old name still works, off a paid plan', async () => {
    await turnOn('every');
    for (const name of ['free', 'trial', 'operator']) {
      await plan(name);
      await issueBound(REPO);
      await deliver(renamed(), merge({ repository: { id: REPOSITORY_ID, full_name: NEW } }));
      expect(await names(), name).toEqual([NEW]);
      expect(await jobs()).toEqual([]);
    }
  });

  it('so does one issued for the new name', async () => {
    await turnOn('every');
    await plan('free');
    await issueBound(NEW);
    await deliver(renamed(), merge({ repository: { id: REPOSITORY_ID, full_name: NEW } }));
    expect(await names()).toEqual([NEW]);
  });

  it('goes by the name in the notice when GitHub gives none with the token', async () => {
    await turnOn('every');
    const answers = github();
    const { repositories: _, ...token } = JSON.parse(recorded('installation-token'));
    await deliver(answers.set(TOKEN, { status: 201, body: JSON.stringify(token) }));
    expect(await names()).toEqual([REPO]);
  });

  const checkUnderOldName = async (headSha = HEAD) => {
    await checkOldNameBeside(headSha);
    expect(await names()).toEqual([REPO]);
  };
  const checkOldNameBeside = async (headSha = HEAD) => {
    const key = await issueBound(REPO);
    const open = JSON.parse(recorded('pull')) as { head: object };
    await handle(
      checkRequest(key, { repository: REPO, pullRequest: PR, report: scenarioReport() }),
      emulated.env,
      deps(github({ merged_at: null, state: 'open', head: { ...open.head, sha: headSha } })),
    );
    clock = new Date(START.getTime() + 60_000);
  };
  const meter = async () =>
    (
      await emulated.env.DB.prepare(
        'SELECT repository, has_checked_claim AS claim, merged_at FROM claim_meter_prs ORDER BY repository',
      ).all()
    ).results;

  it('checked before the rename and merged after, a change is counted once, with a record a certificate joins', async () => {
    await turnOn('every');
    await plan('free');
    await checkUnderOldName();
    await deliver(renamed(), merge({ repository: { id: REPOSITORY_ID, full_name: NEW } }));
    expect((await names()).sort()).toEqual([REPO, NEW]);
    expect(await meter()).toEqual([{ repository: NEW, claim: 1, merged_at: MERGED_AT }]);
  });

  const checkUnderNewName = async (over: Record<string, unknown> = {}) => {
    const key = await issueBound(NEW);
    const answers = renamed();
    const at = `GET /repos/${NEW}/pulls/${PR}`;
    const pull = JSON.parse(answers.get(at)?.body as string);
    answers.set(at, { status: 200, body: JSON.stringify({ ...pull, ...over }) });
    return handle(
      checkRequest(key, { repository: NEW, pullRequest: PR, report: scenarioReport() }),
      emulated.env,
      deps(answers),
    );
  };
  const OPEN = { merged_at: null, state: 'open' };
  const forgetId = () =>
    emulated.env.DB.prepare('UPDATE claim_meter_prs SET repository_id = NULL').run();
  const noticeUnder = (full_name: string, id = REPOSITORY_ID) =>
    merge({ repository: { id, full_name } }, { merged_at: MERGED_AT });
  const ONCE = [{ repository: NEW, claim: 1, merged_at: MERGED_AT }];

  it('checked under both names before the merge, a change is still counted once', async () => {
    await turnOn('every');
    await checkUnderOldName();
    await checkUnderNewName(OPEN);
    expect(await meter()).toEqual([{ repository: NEW, claim: 1, merged_at: null }]);
    await deliver(renamed(), merge({ repository: { id: REPOSITORY_ID, full_name: NEW } }));
    expect(await meter()).toEqual(ONCE);
  });

  it('so is one checked under both names before the ledger kept the id', async () => {
    await turnOn('every');
    await checkUnderOldName();
    await forgetId();
    await checkUnderNewName(OPEN);
    await forgetId();
    expect(await meter()).toHaveLength(2);
    await deliver(renamed(), merge({ repository: { id: REPOSITORY_ID, full_name: NEW } }));
    expect(await meter()).toEqual(ONCE);
  });

  it('so is one whose row under the old name alone is from before the ledger kept the id', async () => {
    await turnOn('every');
    await checkUnderOldName();
    await forgetId();
    await checkUnderNewName(OPEN);
    expect(await meter()).toHaveLength(2);
    await deliver(renamed(), merge({ repository: { id: REPOSITORY_ID, full_name: NEW } }));
    expect(await jobs()).toEqual([]);
    expect(await meter()).toEqual(ONCE);
  });

  it('merged, then renamed and checked again, a change is counted once with automatic records off', async () => {
    await checkUnderOldName();
    await deliver(github(), noticeUnder(REPO));
    expect((await checkUnderNewName()).status).toBe(200);
    expect(await meter()).toEqual(ONCE);
  });

  it.each([
    ['with the id', async () => {}],
    ['from before the ledger kept the id', forgetId],
  ])(
    'renamed between a failed first try and the next, it is counted once: a row %s',
    async (_, age) => {
      await turnOn('every');
      await checkUnderOldName();
      await age();
      await deliver(github().set(TOKEN, { status: 502, body: '' }), noticeUnder(REPO));
      await age();
      await checkUnderNewName();
      await age();
      clock = new Date(clock.getTime() + 5 * 60_000);
      await scheduledChecks(emulated.env, deps(renamed()));
      expect(await jobs()).toEqual([]);
      expect(await meter()).toEqual(ONCE);
    },
  );

  it('renamed before the merge, a change takes its date from the notice under the new name', async () => {
    await checkUnderOldName();
    await deliver(renamed(), noticeUnder(NEW));
    expect(await meter()).toEqual([{ repository: REPO, claim: 1, merged_at: MERGED_AT }]);
  });

  it('a row from before the ledger kept the id is found by name, and then keeps the id', async () => {
    await checkUnderOldName();
    await forgetId();
    await deliver(github(), noticeUnder(REPO));
    expect(
      await emulated.env.DB.prepare('SELECT repository_id, merged_at FROM claim_meter_prs').first(),
    ).toEqual({ repository_id: REPOSITORY_ID, merged_at: MERGED_AT });
  });

  const insert = (
    installation: number,
    repository: string,
    number: number,
    id: number | null,
    merged_at: string | null = null,
  ) =>
    emulated.env.DB.prepare(
      'INSERT INTO claim_meter_prs (installation_id, repository, pull_number, first_record_id, ' +
        'last_record_id, has_checked_claim, created_at, updated_at, repository_id, merged_at, ' +
        "billing_month) VALUES (?, ?, ?, 'r', 'r', 1, ?, ?, ?, ?, ?)",
    )
      .bind(
        installation,
        repository,
        number,
        MERGED_AT,
        MERGED_AT,
        id,
        merged_at,
        merged_at?.slice(0, 7) ?? null,
      )
      .run();

  it.each([
    ['the same repository under another name', 'b/old', REPOSITORY_ID],
    ['another repository under the new name', NEW, 7],
    ['a row without the id under the new name', NEW, null],
  ])(
    'checked again after a rename, a change moves no row of another change or installation: %s',
    async (_, name, id) => {
      await checkUnderOldName();
      const { DB } = emulated.env;
      await DB.prepare("INSERT INTO installations (id, account, created_at) VALUES (2, 'b', ?)")
        .bind(MERGED_AT)
        .run();
      await insert(INSTALLATION, name, PR + 1, id);
      await insert(2, name, PR, id);
      const others = () =>
        DB.prepare(
          'SELECT * FROM claim_meter_prs WHERE installation_id = 2 OR pull_number <> ? ORDER BY 1',
        )
          .bind(PR)
          .all()
          .then((r) => r.results);
      const before = await others();
      await checkUnderNewName(OPEN);
      await deliver(renamed(), noticeUnder(NEW));
      const after = await others();
      await DB.prepare('DELETE FROM installations WHERE id = 2').run();
      expect(before).toHaveLength(2);
      expect(after).toEqual(before);
    },
  );

  it('two rows of one change become one that keeps the claim and the merge date', async () => {
    await insert(INSTALLATION, REPO, PR, REPOSITORY_ID);
    await emulated.env.DB.prepare('UPDATE claim_meter_prs SET has_checked_claim = 0').run();
    await insert(INSTALLATION, NEW, PR, null, MERGED_AT);
    await settleChange(emulated.env.DB, {
      installationId: INSTALLATION,
      repositoryId: REPOSITORY_ID,
      repository: NEW,
      pullNumber: PR,
      mergedAt: MERGED_AT,
    });
    expect(await meter()).toEqual(ONCE);
    expect(
      await emulated.env.DB.prepare('SELECT billing_month FROM claim_meter_prs').first(),
    ).toEqual({ billing_month: '2026-10' });
  });

  it('at the Free limit, a change checked before the rename is checked again in its own slot', async () => {
    await checkUnderOldName();
    await emulated.env.DB.prepare(
      'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) ' +
        'INSERT INTO claim_meter_prs (installation_id, repository, pull_number, first_record_id, ' +
        'last_record_id, has_checked_claim, merged_at, billing_month, created_at, updated_at) ' +
        "SELECT ?, 'example-org/full', i, 'r', 'r', 1, ?, '2026-10', ?, ? FROM n",
    )
      .bind(FREE_MONTHLY_LIMIT - 1, INSTALLATION, MERGED_AT, MERGED_AT, MERGED_AT)
      .run();
    await plan('free');
    expect((await checkUnderNewName(OPEN)).status).toBe(200);
  });

  it('a change is not dropped for one counted earlier under the name it now has', async () => {
    await turnOn('every');
    await checkUnderOldName();
    // A repository that had the new name before: its pull request of this number merged in September.
    await emulated.env.DB.prepare(
      'INSERT INTO claim_meter_prs (installation_id, repository, pull_number, first_record_id, ' +
        'last_record_id, has_checked_claim, merged_at, billing_month, created_at, updated_at) ' +
        "VALUES (?, ?, ?, 'r', 'r', 1, '2026-09-10T00:00:00Z', '2026-09', ?, ?)",
    )
      .bind(INSTALLATION, NEW, PR, MERGED_AT, MERGED_AT)
      .run();
    const now = renamed();
    const at = `GET /repos/${NEW}/pulls/${PR}`;
    const pull = JSON.parse(now.get(at)?.body as string);
    now.set(at, {
      status: 200,
      body: JSON.stringify({ ...pull, labels: [{ name: 'do not check' }] }),
    });
    await deliver(now, merge({ repository: { id: REPOSITORY_ID, full_name: NEW } }));
    expect(await meter()).toMatchObject([
      { repository: NEW, merged_at: MERGED_AT },
      { repository: `${NEW}@0`, merged_at: '2026-09-10T00:00:00Z' },
    ]);
  });

  it.each([
    ['by its id', HEAD, 7],
    ['by its commit, in a row without the id', 'f'.repeat(40), null],
  ])(
    "another repository's change under the old name keeps its own count: known %s",
    async (_, headSha, id) => {
      await turnOn('every');
      await checkUnderOldName(headSha);
      await emulated.env.DB.prepare('UPDATE claim_meter_prs SET repository_id = ?').bind(id).run();
      await deliver(renamed(), merge({ repository: { id: REPOSITORY_ID, full_name: NEW } }));
      expect(await meter()).toMatchObject([
        { repository: REPO, merged_at: null },
        { repository: NEW },
      ]);
    },
  );

  it('checked at an earlier commit under the old name, a change is counted once', async () => {
    await turnOn('every');
    await checkUnderOldName('f'.repeat(40));
    await deliver(renamed(), merge({ repository: { id: REPOSITORY_ID, full_name: NEW } }));
    expect(await meter()).toEqual(ONCE);
  });

  // Another repository (id 7) that has, or had, the new name, checked at the same number.
  const { base: BASE } = JSON.parse(recorded('pull')) as { base: { repo: object } };
  const another = { base: { ...BASE, repo: { ...BASE.repo, id: 7, full_name: NEW } } };
  const SEPTEMBER = '2026-09-10T00:00:00Z';
  const aside = (merged_at: string | null) => ({ repository: `${NEW}@7`, claim: 1, merged_at });

  it('renamed to a name another repository had, checked and then merged, a change is counted once', async () => {
    await checkUnderNewName({ ...OPEN, ...another });
    await checkOldNameBeside();
    await checkUnderNewName(OPEN);
    await deliver(renamed(), noticeUnder(NEW));
    expect(await meter()).toEqual([...ONCE, aside(null)]);
  });

  it('merged, then renamed to that name and checked again, each change is counted once, in its month', async () => {
    await checkUnderNewName({ ...another, merged_at: SEPTEMBER });
    await checkOldNameBeside();
    await deliver(github(), noticeUnder(REPO));
    await checkUnderNewName();
    expect(await meter()).toEqual([...ONCE, aside(SEPTEMBER)]);
  });

  it('the other repository, checked again under the name it has now, takes its row back', async () => {
    await checkUnderNewName({ ...another, merged_at: SEPTEMBER });
    await checkUnderNewName();
    expect(await meter()).toEqual([...ONCE, aside(SEPTEMBER)]);
    await emulated.env.DB.prepare(
      'UPDATE claim_meter_prs SET repository_id = 8 WHERE repository = ?',
    )
      .bind(NEW)
      .run();
    await checkUnderNewName({ ...another, merged_at: SEPTEMBER });
    expect(await meter()).toEqual([
      { repository: NEW, claim: 1, merged_at: SEPTEMBER },
      { repository: `${NEW}@8`, claim: 1, merged_at: MERGED_AT },
    ]);
  });

  it('renamed while a check of it runs, and checked under the new name meanwhile, it is counted once', async () => {
    const key = await issueBound(null);
    const network = fakeNetwork(github({ ...OPEN })).fetch;
    let met = false;
    const slow: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!met && url.includes('/files')) {
        met = true;
        await checkUnderNewName(OPEN);
      }
      return network(input, init);
    };
    const response = await handle(
      checkRequest(key, { repository: REPO, pullRequest: PR, report: scenarioReport() }),
      emulated.env,
      { ...deps(), network: slow },
    );
    expect([met, response.status]).toEqual([true, 200]);
    expect(await meter()).toHaveLength(1);
    await deliver(renamed(), noticeUnder(NEW));
    expect(await meter()).toMatchObject([{ claim: 1, merged_at: MERGED_AT }]);
  });

  it.each([
    ['not merged', null],
    ['merged at the same time', MERGED_AT],
  ])('a row without the id under the name now, %s, is the same change', async (_, date) => {
    await checkUnderOldName();
    await emulated.env.DB.prepare(
      'INSERT INTO claim_meter_prs (installation_id, repository, pull_number, first_record_id, ' +
        'last_record_id, record_count, has_checked_claim, merged_at, billing_month, created_at, ' +
        "updated_at) VALUES (?, ?, ?, 'r', 'r', 3, 0, ?, ?, ?, ?)",
    )
      .bind(INSTALLATION, NEW, PR, date, date?.slice(0, 7) ?? null, MERGED_AT, MERGED_AT)
      .run();
    await deliver(github(), noticeUnder(NEW));
    // Until it is checked again there are two rows, and one of them at most is counted.
    expect((await meter()).filter((r) => (r as { claim: number }).claim === 1)).toHaveLength(1);
    await checkUnderNewName();
    expect(
      (
        await emulated.env.DB.prepare(
          'SELECT repository, has_checked_claim AS claim, merged_at, record_count FROM claim_meter_prs',
        ).all()
      ).results,
    ).toEqual([{ ...ONCE[0], record_count: 5 }]);
  });

  it('a notice dates the row with the id, not one without it under the same name as well', async () => {
    await checkUnderOldName();
    await emulated.env.DB.prepare(
      'INSERT INTO claim_meter_prs (installation_id, repository, pull_number, first_record_id, ' +
        "last_record_id, has_checked_claim, created_at, updated_at) VALUES (?, ?, ?, 'r', 'r', 1, ?, ?)",
    )
      .bind(INSTALLATION, NEW, PR, MERGED_AT, MERGED_AT)
      .run();
    await deliver(renamed(), noticeUnder(NEW));
    expect(await meter()).toEqual([
      { repository: REPO, claim: 1, merged_at: MERGED_AT },
      { repository: NEW, claim: 1, merged_at: null },
    ]);
  });

  it("a row without the id is not dropped for another repository's row under the name now", async () => {
    await turnOn('every');
    await checkUnderNewName({ ...OPEN, ...another });
    await checkOldNameBeside();
    await emulated.env.DB.prepare(
      'UPDATE claim_meter_prs SET repository_id = NULL WHERE repository = ?',
    )
      .bind(REPO)
      .run();
    const now = renamed();
    const at = `GET /repos/${NEW}/pulls/${PR}`;
    const pull = JSON.parse(now.get(at)?.body as string);
    now.set(at, {
      status: 200,
      body: JSON.stringify({ ...pull, labels: [{ name: 'do not check' }] }),
    });
    await deliver(now, noticeUnder(NEW));
    expect(await meter()).toEqual([...ONCE, aside(null)]);
  });

  it('a row without the id that merged at another time is not taken for this change', async () => {
    await turnOn('every');
    await checkUnderOldName();
    await emulated.env.DB.prepare(
      'UPDATE claim_meter_prs SET repository_id = NULL, merged_at = ?, billing_month = ?',
    )
      .bind(SEPTEMBER, '2026-09')
      .run();
    await deliver(renamed(), noticeUnder(NEW));
    expect(await meter()).toEqual([{ repository: REPO, claim: 1, merged_at: SEPTEMBER }, ...ONCE]);
  });

  it('a check that does not read the id keeps the one the row has', async () => {
    await checkUnderOldName();
    await plan('operator');
    await handle(
      checkRequest(await issueBound(null), {
        repository: REPO,
        pullRequest: PR,
        report: scenarioReport(),
      }),
      emulated.env,
      deps(),
    );
    expect(
      await emulated.env.DB.prepare(
        'SELECT repository_id, record_count FROM claim_meter_prs',
      ).first(),
    ).toEqual({ repository_id: REPOSITORY_ID, record_count: 2 });
  });

  it('a key made for another repository does not', async () => {
    await turnOn('every');
    await plan('free');
    await issueBound('example-org/another');
    await deliver(renamed(), merge({ repository: { id: REPOSITORY_ID, full_name: NEW } }));
    expect(await jobs()).toMatchObject([{ failed: 'key_not_for_repository' }]);
  });

  it('renamed while its check waits, the merge is recorded under the new name', async () => {
    await turnOn('every');
    await handle(await webhook('pull_request', merge()), emulated.env, deps());
    expect(await scheduledChecks(emulated.env, deps(renamed()))).toMatchObject({ recorded: 1 });
    expect(await names()).toEqual([NEW]);
  });

  const { base } = JSON.parse(recorded('pull')) as { base: { repo: object } };
  it.each([
    ['another repository', { base: { ...base, repo: { ...base.repo, id: 7 } } }],
    ['another commit', { head: { sha: 'e'.repeat(40) } }],
    ['a pull request that is not merged', { merged_at: null }],
  ])('signs nothing for %s under the number of the merge', async (_, other) => {
    await turnOn('every');
    await deliver(github(other));
    expect(await records()).toEqual([]);
    expect(await jobs()).toMatchObject([{ attempts: 1, failed: null }]);
    clock = new Date(START.getTime() + 5 * 60_000);
    expect(await scheduledChecks(emulated.env, deps())).toMatchObject({ recorded: 1 });
  });
});

describe('which merges get a record', () => {
  const plain = { body: 'Fix the parser.', user: { login: 'a-person', type: 'User' } };

  it("'every' records a change with no sign of an agent, with no claim checked and no charge", async () => {
    await turnOn('every');
    await deliver(github(plain));
    const [record] = await records();
    expect(record?.predicate).toMatchObject({ verdict: 'unverifiable', claims: [] });
    const row = await emulated.env.DB.prepare(
      'SELECT has_checked_claim, signals_json FROM claim_meter_prs',
    ).first();
    expect(row).toEqual({ has_checked_claim: 0, signals_json: '[]' });
  });

  it("'agent' leaves that change alone and records one with a tool's signature", async () => {
    await turnOn('agent');
    await deliver(github(plain));
    expect(await records()).toEqual([]);
    expect(await jobs()).toEqual([]);
    await deliver(github({ ...plain, body: 'Generated with [Claude Code]' }));
    expect(await records()).toHaveLength(1);
  });

  it("a 'do not check' label excludes a change from 'every' too", async () => {
    await turnOn('every');
    await deliver(github({ labels: [{ name: 'do not check' }] }));
    expect(await records()).toEqual([]);
    expect(await jobs()).toEqual([]);
  });

  it('an installation that keeps no records gets none', async () => {
    await turnOn('every');
    await emulated.env.DB.prepare('UPDATE installations SET retention_days = 0').run();
    await deliver();
    expect(await records()).toEqual([]);
    expect(await jobs()).toEqual([]);
  });
});

describe('plans', () => {
  it('off a paid plan, records only the repository a live key works for', async () => {
    await turnOn('every');
    for (const name of ['free', 'operator']) {
      await plan(name);
      await deliver();
      expect(await jobs()).toMatchObject([{ failed: 'key_not_for_repository' }]);
    }
    await issueBound('example-org/another');
    await deliver();
    expect(await records()).toEqual([]);
    await issueBound(REPO);
    await deliver();
    expect(await records()).toHaveLength(1);
    expect(await jobs()).toEqual([]);
  });

  it('the trial needs a key too, and a key that has expired is none', async () => {
    await turnOn('every');
    await plan('trial');
    await emulated.env.DB.prepare('UPDATE installations SET trial_ends_at = ?')
      .bind(new Date(START.getTime() + 86_400_000).toISOString())
      .run();
    await deliver();
    expect(await jobs()).toMatchObject([{ failed: 'key_not_for_repository' }]);
    await issueBound(REPO);
    await emulated.env.DB.prepare('UPDATE api_keys SET expires_at = ?')
      .bind(START.toISOString())
      .run();
    await deliver();
    expect(await jobs()).toMatchObject([{ failed: 'key_not_for_repository' }]);
    await emulated.env.DB.prepare('UPDATE api_keys SET expires_at = ?')
      .bind(new Date(START.getTime() + 1).toISOString())
      .run();
    await deliver();
    expect(await records()).toHaveLength(1);
  });

  it('Free and the trial need a key that names the repository, as a request does', async () => {
    await turnOn('every');
    await issueBound(null);
    await emulated.env.DB.prepare('UPDATE installations SET trial_ends_at = ?')
      .bind(new Date(START.getTime() + 86_400_000).toISOString())
      .run();
    for (const name of ['free', 'trial']) {
      await plan(name);
      await deliver();
      expect(await jobs(), name).toMatchObject([{ failed: 'key_not_for_repository' }]);
    }
    await plan('operator');
    await deliver();
    expect(await records()).toHaveLength(1);
  });

  it('stops at the Free limit and says why', async () => {
    await turnOn('every');
    await plan('free');
    await issueBound(REPO);
    for (let n = 1; n <= FREE_MONTHLY_LIMIT; n++) {
      await emulated.env.DB.prepare(
        'INSERT INTO claim_meter_prs (installation_id, repository, pull_number, first_record_id, ' +
          'last_record_id, has_checked_claim, merged_at, billing_month, created_at, updated_at) ' +
          "VALUES (?, ?, ?, 'r', 'r', 1, ?, '2026-10', ?, ?)",
      )
        .bind(INSTALLATION, REPO.toLowerCase(), n, MERGED_AT, MERGED_AT, MERGED_AT)
        .run();
    }
    await deliver();
    expect(await records()).toEqual([]);
    expect(await jobs()).toMatchObject([{ failed: 'allowance_exhausted' }]);
  });
});

// GitHub up for the pull request itself, and failing for one of the reads a claim needs.
const FILES = `GET /repos/${REPO}/pulls/${PR}/files?per_page=100&page=1`;
const TOKEN = `POST /app/installations/${INSTALLATION}/access_tokens`;
const PULL = `GET /repos/${REPO}/pulls/${PR}`;

describe('GitHub failing while a merge is checked', () => {
  const limited = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1' };
  const says = (at: string, status: number, headers: Record<string, string> = {}) => {
    const answers = github();
    // The read under test has to be one the recorded GitHub answers, or the test shows nothing.
    if (!answers.has(at)) throw new Error(`nothing is recorded for ${at}`);
    return answers.set(at, { status, body: '{"message":"no"}', headers });
  };
  const nextTry = () => {
    clock = new Date(START.getTime() + 5 * 60_000);
    return scheduledChecks(emulated.env, deps());
  };

  it.each([
    ['a rate limit on the pull request', PULL, 403, limited],
    ['a rate limit on the token', TOKEN, 403, limited],
    ['a 401 for the App', TOKEN, 401, {}],
    ['a 404 for the pull request', PULL, 404, {}],
  ] as const)('%s does not lose the merge', async (_, at, status, headers) => {
    await turnOn('every');
    await deliver(says(at, status, headers));
    expect(await records()).toEqual([]);
    expect(await jobs()).toMatchObject([{ attempts: 1, failed: null }]);
    expect(await nextTry()).toMatchObject({ recorded: 1 });
    expect((await records())[0]?.predicate.verdict).toBe('pass');
  });

  it.each([
    ['an error', 503, {}],
    ['a rate limit', 429, {}],
    ['a rate limit answered 403', 403, limited],
    ['a 403 with only a time to wait', 403, { 'retry-after': '60' }],
    ['a token no longer taken', 401, {}],
  ] as const)(
    '%s on the evidence signs nothing, takes no slot, and is tried again',
    async (_, status, headers) => {
      await turnOn('every');
      await plan('free');
      await issueBound(REPO);
      await deliver(says(FILES, status, headers));
      expect(await records()).toEqual([]);
      expect(await jobs()).toMatchObject([{ attempts: 1, failed: null }]);
      for (const table of ['claim_meter_prs', 'free_cap_leases']) {
        const row = await emulated.env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first();
        expect(row, table).toEqual({ n: 0 });
      }
      expect(await nextTry()).toMatchObject({ recorded: 1 });
      expect((await records())[0]?.predicate.verdict).toBe('pass');
    },
  );

  // Every request to `at` answered by `answer`, and the rest as the recorded GitHub does.
  const answering = (at: string, answer: () => Promise<Response>) => {
    const healthy = fakeNetwork(github()).fetch;
    return (async (input: string, init?: RequestInit) =>
      String(input).includes(at) ? answer() : healthy(input, init)) as typeof fetch;
  };
  const graphql = (body: unknown) => async () => new Response(JSON.stringify(body));

  it.each([
    ['no answer at all', '/graphql', () => Promise.reject(new TypeError('network'))],
    ['a spent GraphQL limit', '/graphql', graphql({ errors: [{ type: 'RATE_LIMITED' }] })],
    [
      'a GraphQL timeout',
      '/graphql',
      graphql({ data: null, errors: [{ message: 'Something went wrong while executing' }] }),
    ],
    ['a GraphQL limit told only by a message', '/graphql', graphql({ message: 'rate limit' })],
    ['a GraphQL answer that is not JSON', '/graphql', async () => new Response('<html>')],
    [
      'a secondary limit told only by its message',
      '/files?',
      async () =>
        new Response('{"message":"You have exceeded a secondary rate limit."}', { status: 403 }),
    ],
  ] as const)('%s signs nothing', async (_, at, answer) => {
    await turnOn('every');
    await handle(await webhook('pull_request', merge()), emulated.env, deps());
    const network = answering(at, answer);
    expect(await scheduledChecks(emulated.env, { ...deps(), network })).toMatchObject({ retry: 1 });
    expect(await records()).toEqual([]);
  });

  it.each(['NOT_FOUND', 'FORBIDDEN'])(
    'a GraphQL error that answers the question is evidence: %s',
    async (type) => {
      await turnOn('every');
      await handle(await webhook('pull_request', merge()), emulated.env, deps());
      const network = answering('/graphql', graphql({ data: null, errors: [{ type }] }));
      expect(await scheduledChecks(emulated.env, { ...deps(), network })).toMatchObject({
        recorded: 1,
      });
    },
  );

  it('a check that will be tried again waits seconds for a limit, not a minute', async () => {
    await turnOn('every');
    await handle(await webhook('pull_request', merge()), emulated.env, deps());
    const waits: number[] = [];
    const sleep = async (ms: number) => {
      waits.push(ms);
    };
    const network = fakeNetwork(says(FILES, 403, { 'retry-after': '60' })).fetch;
    expect(await scheduledChecks(emulated.env, { ...deps(), network, sleep })).toMatchObject({
      retry: 1,
    });
    expect(Math.max(0, ...waits)).toBeLessThanOrEqual(5_000);
  });

  it('a check someone asks for still waits out a limit that ends within a minute', async () => {
    const key = await issueBound(null);
    const waits: number[] = [];
    const sleep = async (ms: number) => {
      waits.push(ms);
    };
    const network = fakeNetwork(says(FILES, 403, { 'retry-after': '60' })).fetch;
    await handle(
      checkRequest(key, { repository: REPO, pullRequest: PR, report: scenarioReport() }),
      emulated.env,
      { ...deps(), network, sleep },
    );
    expect(waits).toContain(60_000);
  });

  it('the last try, too, is over before a Free slot is given up', async () => {
    await turnOn('every');
    await plan('free');
    await issueBound(REPO);
    await handle(await webhook('pull_request', merge()), emulated.env, deps());
    await emulated.env.DB.prepare('UPDATE automatic_checks SET attempts = ?')
      .bind(MAX_ATTEMPTS - 1)
      .run();
    // Time passes while the reader waits.
    const sleep = async (ms: number) => {
      clock = new Date(clock.getTime() + ms);
    };
    const network = fakeNetwork(says(FILES, 403, { 'retry-after': '60' })).fetch;
    expect(await scheduledChecks(emulated.env, { ...deps(), network, sleep })).toMatchObject({
      recorded: 1,
    });
    expect((await records()).map((r) => r.predicate.verdict)).toEqual(['unverifiable']);
    expect(clock.getTime() - START.getTime()).toBeLessThan(60_000);
  });

  it('a failed read of another pull request, to count the allowance, does not hold up this one', async () => {
    await turnOn('every');
    await plan('free');
    await issueBound(REPO);
    // Held slots fill the month, one of them merged earlier: reading them frees a slot, and one read fails.
    for (let n = 1; n <= FREE_MONTHLY_LIMIT; n++) {
      await emulated.env.DB.prepare(
        'INSERT INTO claim_meter_prs (installation_id, repository, pull_number, first_record_id, ' +
          'last_record_id, has_checked_claim, created_at, updated_at) ' +
          "VALUES (?, ?, ?, 'r', 'r', 1, ?, ?)",
      )
        .bind(INSTALLATION, REPO.toLowerCase(), 9000 + n, MERGED_AT, MERGED_AT)
        .run();
    }
    const answers = github();
    const pull = JSON.parse(answers.get(PULL)?.body ?? '{}');
    for (let n = 1; n <= FREE_MONTHLY_LIMIT; n++) {
      answers.set(`GET /repos/${REPO}/pulls/${9000 + n}`, {
        status: n % 2 === 0 ? 503 : 200,
        body: JSON.stringify({ ...pull, merged_at: '2026-08-04T11:59:00Z' }),
      });
    }
    await deliver(answers);
    expect((await records()).map((r) => r.predicate.verdict)).toEqual(['pass']);
  });

  it('a fault that passes within the check changes nothing', async () => {
    await turnOn('every');
    const healthy = fakeNetwork(github()).fetch;
    let asked = 0;
    const network = (async (input: string, init?: RequestInit) => {
      if (String(input).includes('/files?') && asked++ === 0) {
        return new Response('{}', { status: 502 });
      }
      return healthy(input, init);
    }) as typeof fetch;
    await handle(await webhook('pull_request', merge()), emulated.env, deps());
    await scheduledChecks(emulated.env, { ...deps(), network });
    expect(asked).toBeGreaterThan(1);
    expect((await records()).map((r) => r.predicate.verdict)).toEqual(['pass']);
  });

  it("GitHub's own refusal of one read is evidence, and is recorded at once", async () => {
    await turnOn('every');
    await deliver(says(FILES, 403));
    expect((await records()).map((r) => r.predicate.verdict)).toEqual(['unverifiable']);
    expect(await jobs()).toEqual([]);
  });

  it('a check someone asks for still answers at once, with what could not be read', async () => {
    const key = await issueBound(null);
    const response = await handle(
      checkRequest(key, { repository: REPO, pullRequest: PR, report: scenarioReport() }),
      emulated.env,
      deps(says(FILES, 503)),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'checked', verdict: 'unverifiable' });
  });

  it('the last try records what could not be read, and a later notice of the merge makes a whole one', async () => {
    await turnOn('every');
    const failing = says(FILES, 503);
    await deliver(failing);
    for (let n = 2; n < MAX_ATTEMPTS; n++) {
      clock = new Date(clock.getTime() + 60 * 60_000);
      await scheduledChecks(emulated.env, deps(failing));
    }
    expect(await records()).toEqual([]);
    clock = new Date(clock.getTime() + 60 * 60_000);
    expect(await scheduledChecks(emulated.env, deps(failing))).toMatchObject({ recorded: 1 });
    expect((await records()).map((r) => r.predicate.verdict)).toEqual(['unverifiable']);
    await deliver();
    expect((await records()).map((r) => r.predicate.verdict).sort()).toEqual([
      'pass',
      'unverifiable',
    ]);
  });

  it('logs an internal failure by its class, and tries again', async () => {
    await turnOn('every');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await handle(await webhook('pull_request', merge()), emulated.env, deps());
    const readers = () => {
      throw new TypeError('a secret');
    };
    await scheduledChecks(emulated.env, { ...deps(), readers });
    const lines = error.mock.calls.map((c) => String(c[0]));
    error.mockRestore();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('internal error TypeError');
    expect(lines[0]).not.toContain('a secret');
    expect(await jobs()).toMatchObject([{ attempts: 1, failed: null }]);
  });
});

describe('a check that fails', () => {
  const down = () =>
    github().set(`GET /repos/${REPO}/pulls/${PR}`, { status: 503, body: '{"message":"no"}' });

  it('is tried again by the cron and then recorded', async () => {
    await turnOn('every');
    await deliver(down());
    expect(await jobs()).toMatchObject([{ attempts: 1, failed: null }]);
    expect(await scheduledChecks(emulated.env, deps())).toMatchObject({ recorded: 0, retry: 0 });
    clock = new Date(START.getTime() + 5 * 60_000);
    expect(await scheduledChecks(emulated.env, deps())).toEqual({
      recorded: 1,
      nothingToDo: 0,
      retry: 0,
      failed: 0,
    });
    expect(await records()).toHaveLength(1);
    expect(await jobs()).toEqual([]);
  });

  it('stops after its last try, keeps its code, and is swept later', async () => {
    await turnOn('every');
    await deliver(down());
    for (let n = 2; n <= MAX_ATTEMPTS; n++) {
      clock = new Date(clock.getTime() + 60 * 60_000);
      await scheduledChecks(emulated.env, deps(down()));
    }
    expect(await jobs()).toMatchObject([
      { attempts: MAX_ATTEMPTS, failed: 'selection_unavailable' },
    ]);
    clock = new Date(clock.getTime() + 60 * 60_000);
    await scheduledChecks(emulated.env, deps());
    expect(await records()).toEqual([]);
    clock = new Date(START.getTime() + FAILED_KEPT_DAYS * 86_400_000);
    await scheduledChecks(emulated.env, deps());
    expect(await jobs()).toEqual([]);
  });

  it('one customer with a backlog does not hold up another', async () => {
    await turnOn('every');
    const at = START.toISOString();
    await emulated.env.DB.prepare(
      "INSERT INTO installations (id, account, created_at) VALUES (2, 'other', ?)",
    )
      .bind(at)
      .run();
    const queue = (id: number, n: number, due: string) =>
      emulated.env.DB.prepare(
        'INSERT INTO automatic_checks (installation_id, repository_id, repository, pull_number, ' +
          "head_sha, next_attempt_at, created_at) VALUES (?, 1, 'other/repo', ?, ?, ?, ?)",
      )
        .bind(id, n, HEAD, due, due)
        .run();
    for (let n = 1; n <= JOBS_PER_RUN + 5; n++) await queue(INSTALLATION, n, MERGED_AT);
    await queue(2, 1, at);
    await scheduledChecks(emulated.env, deps());
    const left = await emulated.env.DB.prepare(
      'SELECT installation_id AS id, COUNT(*) AS n FROM automatic_checks GROUP BY installation_id',
    ).all();
    await emulated.env.DB.prepare('DELETE FROM installations WHERE id = 2').run();
    expect(left.results).toEqual([{ id: INSTALLATION, n: 6 }]);
  });

  it('one pass takes up to its limit of jobs', async () => {
    await turnOn('every');
    for (let n = 1; n <= JOBS_PER_RUN + 1; n++) {
      await handle(
        await webhook('pull_request', merge({}, { number: 5000 + n })),
        emulated.env,
        deps(),
      );
    }
    expect(JOBS_PER_RUN).toBe(20);
    expect((await scheduledChecks(emulated.env, deps())).retry).toBe(JOBS_PER_RUN);
    expect((await jobs()).filter((j) => j.attempts === 0)).toHaveLength(1);
  });

  it('that never ran behind the answer is run by the cron, once', async () => {
    await turnOn('every');
    // No `later`: the Worker stopped after it answered GitHub.
    await handle(await webhook('pull_request', merge()), emulated.env, deps());
    expect(await records()).toEqual([]);
    const both = await Promise.all([
      scheduledChecks(emulated.env, deps()),
      scheduledChecks(emulated.env, deps()),
    ]);
    expect(both.map((r) => r.recorded).sort()).toEqual([0, 1]);
    expect(await records()).toHaveLength(1);
  });

  it('a database error on one job does not stop the others of that pass', async () => {
    await turnOn('every');
    await handle(await webhook('pull_request', merge({}, { number: 1 })), emulated.env, deps());
    await handle(await webhook('pull_request', merge()), emulated.env, deps());
    const { DB } = emulated.env;
    let thrown = 0;
    const failing = {
      ...emulated.env,
      DB: {
        batch: DB.batch.bind(DB),
        prepare: (sql: string) => {
          if (thrown === 0 && sql.startsWith('UPDATE automatic_checks SET attempts')) {
            thrown += 1;
            throw new Error('D1');
          }
          return DB.prepare(sql);
        },
      } as typeof DB,
    };
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const report = await scheduledChecks(failing, deps());
    const lines = log.mock.calls.length;
    log.mockRestore();
    expect([thrown, lines]).toEqual([1, 1]);
    expect(report).toMatchObject({ recorded: 1, failed: 0 });
    expect(await jobs()).toMatchObject([{ pull_number: 1, attempts: 0, failed: null }]);
  });

  it('a job whose runs all died is failed, not tried for ever', async () => {
    await turnOn('every');
    await handle(await webhook('pull_request', merge()), emulated.env, deps());
    await emulated.env.DB.prepare('UPDATE automatic_checks SET attempts = ?')
      .bind(MAX_ATTEMPTS)
      .run();
    const network = fakeNetwork(github());
    const report = await scheduledChecks(emulated.env, { ...deps(), network: network.fetch });
    expect(report).toMatchObject({ recorded: 0, failed: 1 });
    expect(network.requests).toEqual([]);
    expect(await jobs()).toMatchObject([{ failed: 'internal' }]);
  });

  it.each([
    ['of the merge, is done', {}, { nothingToDo: 1, failed: 0 }, []],
    [
      'made before the merge, is failed',
      { state: 'open', merged: false, merged_at: null },
      { nothingToDo: 0, failed: 1 },
      ['internal'],
    ],
    [
      'of an earlier commit, is failed',
      { head: 'f'.repeat(40) },
      { nothingToDo: 0, failed: 1 },
      ['internal'],
    ],
  ])('a job left over by its last try, with a record %s', async (_, change, report, failed) => {
    const { head } = JSON.parse(recorded('pull')) as { head: object };
    const pull = 'head' in change ? { head: { ...head, sha: change.head } } : change;
    await handle(
      checkRequest(await issueBound(null), {
        repository: REPO,
        pullRequest: PR,
        report: scenarioReport(),
      }),
      emulated.env,
      deps(github(pull)),
    );
    expect(await records()).toHaveLength(1);
    await turnOn('every');
    await handle(await webhook('pull_request', merge()), emulated.env, deps());
    await emulated.env.DB.prepare('UPDATE automatic_checks SET attempts = ?')
      .bind(MAX_ATTEMPTS)
      .run();
    const network = fakeNetwork(github());
    expect(
      await scheduledChecks(emulated.env, { ...deps(), network: network.fetch }),
    ).toMatchObject(report);
    expect(network.requests).toEqual([]);
    expect((await jobs()).map((j) => j.failed)).toEqual(failed);
    expect(await records()).toHaveLength(1);
  });

  it('a run that died gives its job back after the claim ends', async () => {
    await turnOn('every');
    await handle(await webhook('pull_request', merge()), emulated.env, deps());
    await emulated.env.DB.prepare('UPDATE automatic_checks SET attempts = 1, next_attempt_at = ?')
      .bind(new Date(START.getTime() + CLAIM_MS).toISOString())
      .run();
    expect((await scheduledChecks(emulated.env, deps())).recorded).toBe(0);
    clock = new Date(START.getTime() + CLAIM_MS);
    expect((await scheduledChecks(emulated.env, deps())).recorded).toBe(1);
  });
});

describe('turning off and uninstalling', () => {
  it('a job queued before it was turned off makes nothing', async () => {
    await turnOn('every');
    await handle(await webhook('pull_request', merge()), emulated.env, deps());
    await emulated.env.DB.prepare('DELETE FROM automatic_repositories').run();
    await scheduledChecks(emulated.env, deps());
    expect(await records()).toEqual([]);
    expect(await jobs()).toEqual([]);
  });

  it('uninstalling deletes the setting and the jobs', async () => {
    await turnOn('every');
    await handle(await webhook('pull_request', merge()), emulated.env, deps());
    await handle(
      await webhook('installation', installationPayload('deleted')),
      emulated.env,
      deps(),
    );
    for (const table of ['automatic_repositories', 'automatic_checks']) {
      const row = await emulated.env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first();
      expect(row).toEqual({ n: 0 });
    }
  });

  it('logs counts only', () => {
    expect(automaticLine({ recorded: 1, nothingToDo: 2, retry: 3, failed: 4 })).toBe(
      'dunstan-hosted: automatic recorded=1 nothing_to_do=2 retry=3 failed=4',
    );
  });
});
