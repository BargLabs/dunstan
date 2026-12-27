// Automatic records (docs/hosted.md, "Automatic records"): when a pull request merges in a repository
// whose administrator turned them on, the service checks it and keeps the signed record, with no
// request from the customer. The report is the pull request's description, read from GitHub.
//
// GitHub's pull_request delivery is written to D1 as a job before it is acknowledged, then run at once
// behind the answer. A job that fails for a reason that can pass is tried again by the five-minute
// cron; one that cannot pass, or is out of tries, keeps its row with a code. GitHub does not redeliver
// a delivery the Worker never took, so a merge during an outage has no record: a release certificate
// lists it as having none.
//
// The record is made at merge, once per change, and not on every push: it is the merged commit a
// release certificate joins, and a pull request that never merges takes no slot and stores nothing.

import { sha256Hex } from '../../src/spec/jcs.js';
import { type CheckRequest, checkSelected, type Deps, openRepositoryById } from './check.js';
import { utf8 } from './encoding.js';
import type { Database, Env } from './env.js';
import { HttpError, internalErrorLine } from './http.js';
import {
  adoptRow,
  type EffectivePlan,
  effectivePlan,
  recordMergeState,
  settleChange,
} from './meter.js';
import {
  agentAccountsFor,
  type PullRequestFacts,
  readPullRequest,
  selectPullRequest,
} from './selection.js';
import { getRecord, type Installation, keyCoversRepository } from './store.js';

export type AutomaticMode = 'agent' | 'every';

export const JOBS_PER_RUN = 20;
export const MAX_ATTEMPTS = 8;
// How long a job is another run's to finish; longer than the Worker lets either run last.
export const CLAIM_MS = 15 * 60_000;
export const FAILED_KEPT_DAYS = 90;
const MINUTE = 60_000;

export interface AutomaticJob {
  installation_id: number;
  repository_id: number;
  repository: string;
  pull_number: number;
  head_sha: string;
  attempts: number;
}

const JOB = 'installation_id = ?1 AND repository_id = ?2 AND pull_number = ?3';
const COLUMNS = 'installation_id, repository_id, repository, pull_number, head_sha, attempts';

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function positive(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

export type MergedPullRequest = Omit<AutomaticJob, 'attempts'>;

// The merge a pull_request delivery reports, or null for any other action and any other shape.
export function mergedPullRequest(payload: unknown): MergedPullRequest | null {
  if (!isObject(payload) || payload.action !== 'closed') return null;
  const { installation, repository, pull_request: pr } = payload;
  if (!isObject(installation) || !isObject(repository) || !isObject(pr)) return null;
  if (pr.merged !== true || !isObject(pr.head)) return null;
  const head = pr.head.sha;
  if (!positive(installation.id) || !positive(repository.id) || !positive(pr.number)) return null;
  if (typeof repository.full_name !== 'string') return null;
  if (typeof head !== 'string' || !/^[0-9a-f]{40}$/.test(head)) return null;
  return {
    installation_id: installation.id,
    repository_id: repository.id,
    repository: repository.full_name,
    pull_number: pr.number,
    head_sha: head,
  };
}

// The instant of the merge, as the delivery gives it, or null when it gives none in GitHub's form.
export function mergedAtOf(payload: unknown): string | null {
  const pr = isObject(payload) ? payload.pull_request : undefined;
  const at = isObject(pr) ? pr.merged_at : undefined;
  if (typeof at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(at)) return null;
  return Number.isNaN(Date.parse(at)) ? null : at;
}

// Queues the check, if the repository has automatic records on and its installation is active. A
// second delivery of the same merge leaves a job that is waiting or running as it is.
export async function queueCheck(db: Database, pr: MergedPullRequest, now: Date): Promise<boolean> {
  const at = now.toISOString();
  const { meta } = await db
    .prepare(
      'INSERT INTO automatic_checks (installation_id, repository_id, repository, pull_number, ' +
        'head_sha, next_attempt_at, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?6 ' +
        'WHERE EXISTS (SELECT 1 FROM automatic_repositories a JOIN installations i ' +
        'ON i.id = a.installation_id WHERE a.installation_id = ?1 AND a.repository_id = ?2 ' +
        'AND i.deleting = 0) ' +
        'ON CONFLICT (installation_id, repository_id, pull_number) DO UPDATE SET ' +
        'attempts = 0, failed = NULL, next_attempt_at = excluded.next_attempt_at, ' +
        'head_sha = excluded.head_sha, repository = excluded.repository ' +
        'WHERE automatic_checks.failed IS NOT NULL',
    )
    .bind(pr.installation_id, pr.repository_id, pr.repository, pr.pull_number, pr.head_sha, at)
    .run();
  return meta.changes === 1;
}

// Takes a due job for this run, or null when it is not due, done, or another run's.
async function claim(
  db: Database,
  job: Pick<AutomaticJob, 'installation_id' | 'repository_id' | 'pull_number'>,
  now: Date,
): Promise<AutomaticJob | null> {
  return db
    .prepare(
      'UPDATE automatic_checks SET attempts = attempts + 1, next_attempt_at = ?4 ' +
        `WHERE ${JOB} AND failed IS NULL AND next_attempt_at <= ?5 RETURNING ${COLUMNS}`,
    )
    .bind(
      job.installation_id,
      job.repository_id,
      job.pull_number,
      new Date(now.getTime() + CLAIM_MS).toISOString(),
      now.toISOString(),
    )
    .first<AutomaticJob>();
}

interface Setting {
  mode: AutomaticMode;
  // owner/name when an administrator turned it on.
  repository: string;
  installation: Installation;
  plan: string;
  trialEndsAt: string | null;
}

async function settingOf(db: Database, job: AutomaticJob): Promise<Setting | null> {
  const row = await db
    .prepare(
      'SELECT a.mode, a.repository, i.account, i.retention_days, i.plan, i.trial_ends_at ' +
        'FROM automatic_repositories a JOIN installations i ON i.id = a.installation_id ' +
        'WHERE a.installation_id = ? AND a.repository_id = ? AND i.deleting = 0',
    )
    .bind(job.installation_id, job.repository_id)
    .first<{
      mode: AutomaticMode;
      repository: string;
      account: string;
      retention_days: number;
      plan: string;
      trial_ends_at: string | null;
    }>();
  if (row === null) return null;
  return {
    mode: row.mode,
    repository: row.repository,
    installation: {
      id: job.installation_id,
      account: row.account,
      retentionDays: row.retention_days,
    },
    plan: row.plan,
    trialEndsAt: row.trial_ends_at,
  };
}

// Off a paid plan a check works for the repository a live key names, and no other: turning automatic
// records on gives an installation nothing its key does not. `names`: the repository's name at the merge
// and the one it had when automatic records were turned on. A key keeps the name it was made for, so
// after a rename it is the second that shows the key is this repository's. On Free and the trial a key
// that names none does not work, here as in requireRepository.
async function keyAllows(
  db: Database,
  installationId: number,
  names: readonly string[],
  plan: EffectivePlan,
  now: Date,
): Promise<boolean> {
  const { results } = await db
    .prepare(
      'SELECT repository FROM api_keys WHERE installation_id = ? ' +
        'AND (expires_at IS NULL OR expires_at > ?)',
    )
    .bind(installationId, now.toISOString())
    .all<{ repository: string | null }>();
  return results.some(
    (k) =>
      (k.repository !== null || plan === 'operator') &&
      names.some((name) => keyCoversRepository(k.repository, name)),
  );
}

// A source the reader could not read because GitHub erred or limited the rate, not because of what
// GitHub answered. A 403 is left out: the record does not say whether it was a limit.
const PASSING = /^(?:network|http_429|http_5[0-9]{2})$/;

// Whether the change already has the record this check would make: one at the merged head that checked
// a claim (a session log's too, which this check does not have), or one of the same description. A
// record made while GitHub was failing is not it.
async function alreadyRecorded(
  env: Env,
  installation: Installation,
  job: AutomaticJob,
  facts: PullRequestFacts,
  now: Date,
): Promise<boolean> {
  const row = await env.DB.prepare(
    'SELECT last_record_id FROM claim_meter_prs ' +
      'WHERE installation_id = ? AND repository = ? AND pull_number = ?',
  )
    .bind(installation.id, facts.repository.toLowerCase(), job.pull_number)
    .first<{ last_record_id: string }>();
  if (row === null) return false;
  const held = await getRecord(env.RECORDS, installation, row.last_record_id, now);
  if (held === null) return false;
  const { predicate } = JSON.parse(held.stored.record) as {
    predicate: {
      subject: { repository: string; headSha: string };
      report: { sha256: string };
      claims: unknown[];
      sessionLogVerdict?: unknown;
      evidence: { sources: { error?: string }[] };
    };
  };
  if (predicate.subject.headSha !== job.head_sha) return false;
  // A release certificate joins records by the repository's name: one under an old name is not joined.
  if (predicate.subject.repository.toLowerCase() !== facts.repository.toLowerCase()) return false;
  if (predicate.evidence.sources.some((s) => PASSING.test(s.error ?? ''))) return false;
  if (predicate.claims.length > 0 || predicate.sessionLogVerdict !== undefined) return true;
  return predicate.report.sha256 === sha256Hex(utf8.encode(facts.body ?? ''));
}

// A row from before the ledger kept the repository's id, checked before a rename and merged after it, is
// this change's if its last record is of the merged head; the old name can be another repository's by
// now, and one that merged at another time is another change. Then the change has one row, under the name
// it has now: counted once, holding one Free slot.
async function followRename(
  env: Env,
  installation: Installation,
  job: AutomaticJob,
  oldNames: readonly string[],
  facts: PullRequestFacts,
  now: Date,
): Promise<void> {
  const change = {
    installationId: installation.id,
    repositoryId: job.repository_id,
    repository: facts.repository.toLowerCase(),
    pullNumber: job.pull_number,
    mergedAt: facts.mergedAt,
  };
  for (const old of new Set(oldNames.map((n) => n.toLowerCase()))) {
    if (old === change.repository) continue;
    const row = await env.DB.prepare(
      'SELECT last_record_id FROM claim_meter_prs ' +
        'WHERE installation_id = ? AND repository = ? AND pull_number = ? AND repository_id IS NULL ' +
        'AND (merged_at IS NULL OR merged_at = ?)',
    )
      .bind(installation.id, old, job.pull_number, facts.mergedAt)
      .first<{ last_record_id: string }>();
    if (row === null) continue;
    const held = await getRecord(env.RECORDS, installation, row.last_record_id, now);
    if (held === null) continue;
    const { predicate } = JSON.parse(held.stored.record) as {
      predicate: { subject: { headSha: string } };
    };
    if (predicate.subject.headSha === job.head_sha) await adoptRow(env.DB, change, old);
  }
  await settleChange(env.DB, change);
}

export type Outcome = 'recorded' | 'nothing_to_do' | 'retry' | 'failed';

async function check(env: Env, deps: Deps, job: AutomaticJob): Promise<Outcome> {
  const setting = await settingOf(env.DB, job);
  // Turned off, or uninstalled, since the merge; or an installation that keeps no records.
  if (setting === null || setting.installation.retentionDays === 0) return 'nothing_to_do';
  const { installation } = setting;
  const plan = effectivePlan(setting.plan, setting.trialEndsAt, deps.now());
  const names = [job.repository, setting.repository];
  if (plan !== 'paid' && !(await keyAllows(env.DB, installation.id, names, plan, deps.now()))) {
    throw new HttpError(403, 'key_not_for_repository', 'no live key works for the repository');
  }
  // By its id: renamed since the merge, it is read and recorded under the name it has now.
  const { repository_id: id } = job;
  const opened = await openRepositoryById(env, deps, installation, id, job.repository);
  const { repository } = opened;
  const read = await readPullRequest(opened.transport, opened.token, repository, job.pull_number);
  if (!read.ok) {
    if (read.status === 404 || read.status === 403) {
      throw new HttpError(read.status, 'not_readable', 'the pull request cannot be read');
    }
    throw new HttpError(503, 'selection_unavailable', 'GitHub did not answer');
  }
  const { facts } = read;
  // The record is of the merge GitHub reported, or there is none.
  if (
    facts.repositoryId !== job.repository_id ||
    facts.headSha !== job.head_sha ||
    facts.mergedAt === null
  ) {
    throw new HttpError(409, 'not_the_merge', 'the pull request is not the one that was merged');
  }
  await followRename(env, installation, job, names, facts, deps.now());
  // A change checked before its merge may need no other record, or be left out by its label now: what was
  // checked still counts, in the month of this merge.
  const counted = { repository: facts.repository.toLowerCase(), pull_number: job.pull_number };
  await recordMergeState(
    env.DB,
    installation.id,
    counted,
    id,
    'closed',
    facts.mergedAt,
    deps.now(),
  );
  const selection = selectPullRequest(facts, agentAccountsFor(env.AGENT_ACCOUNTS));
  if (selection.excluded) return 'nothing_to_do';
  if (setting.mode === 'agent' && selection.signals.length === 0) return 'nothing_to_do';
  if (await alreadyRecorded(env, installation, job, facts, deps.now())) return 'nothing_to_do';

  const request: CheckRequest = {
    repository,
    pullRequest: job.pull_number,
    // As reportFromPullRequestBody (src/evidence/report.ts), so `dunstan rerun` reads the same text.
    report: {
      bytes: utf8.encode(facts.body ?? ''),
      source: {
        kind: 'pr-body',
        locator: `GET /repos/${repository}/pulls/${job.pull_number}#body`,
      },
    },
    reviewBlocks: true,
  };
  // On the last try a record that says what could not be read is better than none.
  const automatic = { triesLeft: job.attempts < MAX_ATTEMPTS };
  await checkSelected(env, deps, opened, request, facts, selection, plan, automatic);
  return 'recorded';
}

// Failures that asking again cannot change. `not_readable` and `installation_unavailable` are not
// among them: GitHub answers a rate limit, and an App key that is being replaced, with the same 401
// and 403 as a repository it will not show. An uninstall ends the job in settingOf.
const FINAL: ReadonlySet<string> = new Set([
  'key_not_for_repository',
  'allowance_exhausted',
  'route_refused',
]);

// How a job ended whose last run died: done if the change has a record of its merge, which that run may
// have made; one made before the merge says nothing of the job. Asks GitHub nothing, so that it cannot die the same way.
async function afterLastTry(env: Env, job: AutomaticJob, now: Date): Promise<Outcome> {
  const setting = await settingOf(env.DB, job);
  if (setting === null || setting.installation.retentionDays === 0) return 'nothing_to_do';
  const row = await env.DB.prepare(
    'SELECT last_record_id FROM claim_meter_prs ' +
      'WHERE installation_id = ? AND repository_id = ? AND pull_number = ?',
  )
    .bind(job.installation_id, job.repository_id, job.pull_number)
    .first<{ last_record_id: string }>();
  if (row === null) return 'failed';
  const held = await getRecord(env.RECORDS, setting.installation, row.last_record_id, now);
  if (held === null) return 'failed';
  const { predicate } = JSON.parse(held.stored.record) as {
    predicate: {
      subject: { headSha: string };
      evidence: { pullRequest: { mergedAt: string | null } | null };
    };
  };
  const { subject, evidence } = predicate;
  const ofTheMerge =
    subject.headSha === job.head_sha && typeof evidence.pullRequest?.mergedAt === 'string';
  return ofTheMerge ? 'nothing_to_do' : 'failed';
}

// Runs one job if it is due. A failed check is the job's, kept in its row; a database error is thrown.
export async function runCheckJob(
  env: Env,
  deps: Deps,
  which: Pick<AutomaticJob, 'installation_id' | 'repository_id' | 'pull_number'>,
): Promise<Outcome | null> {
  const job = await claim(env.DB, which, deps.now());
  if (job === null) return null;
  let outcome: Outcome;
  let code = 'internal';
  try {
    // More tries than there are: the last run died before it could say how it ended.
    const over = job.attempts > MAX_ATTEMPTS;
    outcome = over ? await afterLastTry(env, job, deps.now()) : await check(env, deps, job);
  } catch (e) {
    if (e instanceof HttpError) code = e.code;
    else console.error(internalErrorLine(e));
    outcome = FINAL.has(code) || job.attempts >= MAX_ATTEMPTS ? 'failed' : 'retry';
  }
  const key = [job.installation_id, job.repository_id, job.pull_number] as const;
  if (outcome === 'recorded' || outcome === 'nothing_to_do') {
    await env.DB.prepare(`DELETE FROM automatic_checks WHERE ${JOB}`)
      .bind(...key)
      .run();
  } else if (outcome === 'failed') {
    await env.DB.prepare(`UPDATE automatic_checks SET failed = ?4 WHERE ${JOB}`)
      .bind(...key, code)
      .run();
  } else {
    // 5, 10, 20, 40 minutes, then every hour: about five hours of tries.
    const wait = Math.min(5 * 2 ** (job.attempts - 1), 60) * MINUTE;
    await env.DB.prepare(`UPDATE automatic_checks SET next_attempt_at = ?4 WHERE ${JOB}`)
      .bind(...key, new Date(deps.now().getTime() + wait).toISOString())
      .run();
  }
  return outcome;
}

export interface AutomaticReport {
  recorded: number;
  nothingToDo: number;
  retry: number;
  failed: number;
}

// The five-minute cron: jobs that are due, by turns, and failed rows past their keeping.
export async function runDueChecks(env: Env, deps: Deps): Promise<AutomaticReport> {
  const now = deps.now();
  await env.DB.prepare('DELETE FROM automatic_checks WHERE failed IS NOT NULL AND created_at <= ?')
    .bind(new Date(now.getTime() - FAILED_KEPT_DAYS * 24 * 60 * MINUTE).toISOString())
    .run();
  const { results } = await env.DB.prepare(
    // By turns: each installation's oldest job before any installation's second.
    `SELECT ${COLUMNS} FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY installation_id ` +
      'ORDER BY next_attempt_at, repository_id, pull_number) AS turn FROM automatic_checks ' +
      'WHERE failed IS NULL AND next_attempt_at <= ?) ' +
      'ORDER BY turn, next_attempt_at, installation_id LIMIT ?',
  )
    .bind(now.toISOString(), JOBS_PER_RUN)
    .all<AutomaticJob>();
  const report: AutomaticReport = { recorded: 0, nothingToDo: 0, retry: 0, failed: 0 };
  for (const job of results) {
    let outcome: Outcome | null = null;
    try {
      outcome = await runCheckJob(env, deps, job);
    } catch (e) {
      // The others still get their turn. This one is due again now, or when its claim ends.
      console.error(internalErrorLine(e));
    }
    if (outcome === 'recorded') report.recorded += 1;
    else if (outcome === 'nothing_to_do') report.nothingToDo += 1;
    else if (outcome === 'retry') report.retry += 1;
    else if (outcome === 'failed') report.failed += 1;
  }
  return report;
}
