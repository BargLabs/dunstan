// Plans, the claim meter ledger and the Free cap (docs/hosted.md, "Plans").
//
// A billable change is a merged pull request with at least one record that checked a claim, counted
// once, in the UTC month of its merge. On Free, 20 slots a month: a slot is taken by a pull request
// checked with at least one claim that merged this month, or that has no merge read yet (it holds
// its slot, across months, until a merge is read: closed pull requests can reopen); and, while a new
// check runs, by its work lease. Reconciliation reads held pull requests' merge state from GitHub, so
// one that merged in an earlier month gives its slot back.

import type { DunstanRecord } from '../../src/record/build.js';
import { showsWork } from '../../src/sessionlog/observed.js';
import type { Database } from './env.js';
import { SIGNAL_ORDER, type SignalSource } from './selection.js';

export const FREE_MONTHLY_LIMIT = 20;
// How long a work lease holds a slot for a check that has not finished. A check that takes longer
// cannot publish its result and answers 503; the caller tries again.
export const LEASE_MS = 300_000;
// How many held pull requests one request may read from GitHub to reconcile their merge state.
export const RECONCILE_READS = 5;

export type Plan = 'operator' | 'trial' | 'free' | 'pro' | 'team' | 'regulated';
// What a plan means for one request at one instant: `operator` installations (made before plans)
// keep their old behaviour; a trial is uncapped until it ends and Free from then on; paid plans lift
// the cap, and a key works for each repository it was made for, not one.
export type EffectivePlan = 'operator' | 'trial' | 'free' | 'paid';

export function effectivePlan(plan: string, trialEndsAt: string | null, now: Date): EffectivePlan {
  switch (plan) {
    case 'operator':
      return 'operator';
    case 'pro':
    case 'team':
    case 'regulated':
      return 'paid';
    case 'trial':
      // A trial with no end recorded, or one that does not parse, is Free: never more than asked.
      return trialEndsAt !== null && Date.parse(trialEndsAt) > now.getTime() ? 'trial' : 'free';
    default:
      return 'free';
  }
}

export function billingMonth(instant: Date | string): string {
  return (typeof instant === 'string' ? new Date(instant) : instant).toISOString().slice(0, 7);
}

// ---------------------------------------------------------------- the ledger

export interface LedgerEntry {
  installationId: number;
  // owner/name in lower case.
  repository: string;
  // GitHub's id for it, or null when the check did not read it.
  repositoryId: number | null;
  pullNumber: number;
  recordId: string;
  hasCheckedClaim: boolean;
  signals: readonly SignalSource[];
  signalsRead: readonly SignalSource[];
  mergedAt: string | null;
  closedUnmerged: boolean;
}

export interface LedgerRow {
  has_checked_claim: number;
  merged_at: string | null;
  billing_month: string | null;
  signals_json: string;
  signals_read_json: string;
}

const KEY = 'installation_id = ?1 AND repository = ?2 AND pull_number = ?3';

export async function ledgerRow(
  db: Database,
  installationId: number,
  repository: string,
  pullNumber: number,
): Promise<LedgerRow | null> {
  return db
    .prepare(
      'SELECT has_checked_claim, merged_at, billing_month, signals_json, signals_read_json ' +
        `FROM claim_meter_prs WHERE ${KEY}`,
    )
    .bind(installationId, repository, pullNumber)
    .first<LedgerRow>();
}

// Whether a record checked a claim, which the ledger's has_checked_claim and the Free limit count: a
// claim row, or a verdict from session logs (DRAFT D.17.9) with at least one commit_produced or
// file_written observed claim (the operator's ruling Q session-log-verdict-billable, 19 Dec 2026). A
// record whose logs gave only command events checked nothing, as one with no block and no logs.
// "Shows work" is showsWork, the function selection signal E reads too.
export function recordCheckedClaim(record: DunstanRecord): boolean {
  const p = record.predicate;
  if (p.claims.length > 0) return true;
  if (p.sessionLogVerdict === undefined) return false;
  return showsWork(p.observedClaims ?? []);
}

// The sources this observation read take its values; a source it did not read keeps what an earlier
// observation found.
export function mergeSignals(
  previous: LedgerRow | null,
  signals: readonly SignalSource[],
  read: readonly SignalSource[],
): { signals: SignalSource[]; read: SignalSource[] } {
  const parse = (raw: string | undefined): SignalSource[] => {
    try {
      const v: unknown = JSON.parse(raw ?? '[]');
      return Array.isArray(v) ? (v.filter((s) => typeof s === 'string') as SignalSource[]) : [];
    } catch {
      return [];
    }
  };
  const order = SIGNAL_ORDER;
  const prevRead = new Set(parse(previous?.signals_read_json));
  const prevMatch = new Set(parse(previous?.signals_json));
  const nowRead = new Set(read);
  const nowMatch = new Set(signals);
  const outRead = order.filter((s) => nowRead.has(s) || prevRead.has(s));
  const outMatch = order.filter((s) => (nowRead.has(s) ? nowMatch.has(s) : prevMatch.has(s)));
  return { signals: outMatch, read: outRead };
}

// The upsert both ledger writes share. ?12 is the clock, and the guard (`WHERE`) is the caller's:
// the installation must be active, and for a leased check the lease must still be the caller's.
function upsertSql(guard: string): string {
  return (
    'INSERT INTO claim_meter_prs (installation_id, repository, pull_number, first_record_id, ' +
    'last_record_id, record_count, has_checked_claim, signals_json, signals_read_json, merged_at, ' +
    'closed_unmerged, billing_month, created_at, updated_at, last_merge_read_at, repository_id) ' +
    'SELECT ?1, ?2, ?3, ?4, ?4, 1, ?5, ?6, ?7, ?8, ?9, ?10, ?12, ?12, ?12, ?13 ' +
    `WHERE EXISTS (SELECT 1 FROM installations WHERE id = ?1 AND deleting = 0)${guard} ` +
    'ON CONFLICT (installation_id, repository, pull_number) DO UPDATE SET ' +
    'last_record_id = excluded.last_record_id, record_count = record_count + 1, ' +
    'has_checked_claim = MAX(has_checked_claim, excluded.has_checked_claim), ' +
    'signals_json = excluded.signals_json, signals_read_json = excluded.signals_read_json, ' +
    'merged_at = COALESCE(excluded.merged_at, merged_at), ' +
    'billing_month = COALESCE(excluded.billing_month, billing_month), ' +
    'closed_unmerged = CASE WHEN COALESCE(excluded.merged_at, merged_at) IS NULL ' +
    'THEN excluded.closed_unmerged ELSE 0 END, ' +
    'updated_at = excluded.updated_at, last_merge_read_at = excluded.last_merge_read_at, ' +
    'repository_id = COALESCE(excluded.repository_id, repository_id)'
  );
}

const LEASE_GUARD =
  ' AND EXISTS (SELECT 1 FROM free_cap_leases WHERE installation_id = ?1 AND repository = ?2 ' +
  'AND pull_number = ?3 AND attempt_token = ?11 AND expires_at > ?12)';

async function upsertStatement(
  db: Database,
  entry: LedgerEntry,
  guard: string,
  token: string,
  now: Date,
) {
  const previous = await ledgerRow(db, entry.installationId, entry.repository, entry.pullNumber);
  const merged = mergeSignals(previous, entry.signals, entry.signalsRead);
  return db
    .prepare(upsertSql(guard))
    .bind(
      entry.installationId,
      entry.repository,
      entry.pullNumber,
      entry.recordId,
      entry.hasCheckedClaim ? 1 : 0,
      JSON.stringify(merged.signals),
      JSON.stringify(merged.read),
      entry.mergedAt,
      entry.closedUnmerged ? 1 : 0,
      entry.mergedAt === null ? null : billingMonth(entry.mergedAt),
      token,
      now.toISOString(),
      entry.repositoryId,
    );
}

// A change as GitHub gives it: whose it is, whatever name its row is under, and when it merged.
export interface Change {
  installationId: number;
  repositoryId: number;
  // The name the repository has now, in lower case.
  repository: string;
  pullNumber: number;
  mergedAt: string | null;
}

const OWN = 'installation_id = ?1 AND pull_number = ?2 AND repository_id = ?3';
const NAMED = 'installation_id = ?1 AND pull_number = ?2 AND repository = ?4';

// Puts a row without the repository's id into the change's own row, if it has one, and removes it.
function foldStatements(db: Database, change: Change, name: string) {
  const { installationId, pullNumber, repositoryId } = change;
  const sql = (text: string) =>
    db.prepare(text).bind(installationId, pullNumber, repositoryId, name);
  return [
    sql(
      'UPDATE claim_meter_prs SET ' +
        'has_checked_claim = MAX(claim_meter_prs.has_checked_claim, spare.has_checked_claim), ' +
        'record_count = claim_meter_prs.record_count + spare.record_count, ' +
        'merged_at = COALESCE(claim_meter_prs.merged_at, spare.merged_at), ' +
        'billing_month = COALESCE(claim_meter_prs.billing_month, spare.billing_month) ' +
        `FROM (SELECT * FROM claim_meter_prs WHERE ${NAMED} AND repository_id IS NULL) AS spare ` +
        'WHERE claim_meter_prs.installation_id = ?1 AND claim_meter_prs.pull_number = ?2 ' +
        'AND claim_meter_prs.repository_id = ?3',
    ),
    sql(
      `DELETE FROM claim_meter_prs WHERE ${NAMED} AND repository_id IS NULL ` +
        `AND EXISTS (SELECT 1 FROM claim_meter_prs WHERE ${OWN})`,
    ),
  ];
}

// Leaves a change one row, under the name its repository has now: counted once, holding one Free slot.
// First a row under that name that is another change's is moved aside: another repository's by its id,
// or one without an id that merged at another time. One without an id that can be this change's is.
function settleStatements(db: Database, change: Change) {
  const { installationId, pullNumber, repositoryId, repository, mergedAt } = change;
  return [
    db
      .prepare(
        "UPDATE OR REPLACE claim_meter_prs SET repository = ?4 || '@' || COALESCE(repository_id, 0) " +
          `WHERE ${NAMED} AND (repository_id <> ?3 ` +
          'OR (repository_id IS NULL AND merged_at IS NOT NULL AND merged_at IS NOT ?5))',
      )
      .bind(installationId, pullNumber, repositoryId, repository, mergedAt),
    ...foldStatements(db, change, repository),
    db
      .prepare(`UPDATE claim_meter_prs SET repository = ?4 WHERE ${OWN} AND repository <> ?4`)
      .bind(installationId, pullNumber, repositoryId, repository),
  ];
}

export async function settleChange(db: Database, change: Change): Promise<void> {
  await db.batch(settleStatements(db, change));
}

// The row under `name`, which has no repository id, is known to be this change's.
export async function adoptRow(db: Database, change: Change, name: string): Promise<void> {
  await db.batch([
    ...foldStatements(db, change, name),
    db
      .prepare(
        `UPDATE claim_meter_prs SET repository_id = ?3 WHERE ${NAMED} AND repository_id IS NULL`,
      )
      .bind(change.installationId, change.pullNumber, change.repositoryId, name),
  ]);
}

// Settled again with the write itself: the repository can be renamed, and checked under its new name,
// while a check runs.
function settledFor(db: Database, entry: LedgerEntry) {
  const { repositoryId } = entry;
  return repositoryId === null ? [] : settleStatements(db, { ...entry, repositoryId });
}

// Writes a check's result into the ledger, unless the installation is being deleted (false).
export async function upsertLedger(db: Database, entry: LedgerEntry, now: Date): Promise<boolean> {
  const upsert = await upsertStatement(db, entry, '', '', now);
  const done = (await db.batch([...settledFor(db, entry), upsert])) as {
    meta: { changes: number };
  }[];
  return done.at(-1)?.meta.changes === 1;
}

// For a Free check that holds a work lease: in one transaction, writes the result into the ledger if
// the lease is still the caller's and unexpired, and removes that lease. False, with no result written
// and no lease removed, when the lease was lost: a check that lost its lease cannot publish a result
// or remove its replacement's lease. The change's row can have been settled under its name all the same.
export async function finalizeLedger(
  db: Database,
  entry: LedgerEntry,
  attemptToken: string,
  now: Date,
): Promise<boolean> {
  const upsert = await upsertStatement(db, entry, LEASE_GUARD, attemptToken, now);
  const done = (await db.batch([
    ...settledFor(db, entry),
    upsert,
    db
      .prepare(
        `DELETE FROM free_cap_leases WHERE ${KEY} AND attempt_token = ?4 AND expires_at > ?5`,
      )
      .bind(
        entry.installationId,
        entry.repository,
        entry.pullNumber,
        attemptToken,
        now.toISOString(),
      ),
  ])) as { meta: { changes: number } }[];
  return done.at(-2)?.meta.changes === 1;
}

// ---------------------------------------------------------------- the Free cap

// A ledger row that takes a slot: checked with a claim, and merged this month or not merged.
const COUNTED_PR = 'has_checked_claim = 1 AND (merged_at IS NULL OR billing_month = ?2)';

const ADMIT_SQL =
  'INSERT OR IGNORE INTO free_cap_leases (installation_id, repository, pull_number, attempt_token, ' +
  'expires_at) SELECT ?1, ?4, ?5, ?6, ?7 WHERE (' +
  `SELECT COUNT(*) FROM claim_meter_prs WHERE installation_id = ?1 AND ${COUNTED_PR}) + (` +
  'SELECT COUNT(*) FROM free_cap_leases AS work WHERE work.installation_id = ?1 ' +
  'AND work.expires_at > ?3 AND NOT EXISTS (SELECT 1 FROM claim_meter_prs AS pr ' +
  'WHERE pr.installation_id = work.installation_id AND pr.repository = work.repository ' +
  'AND pr.pull_number = work.pull_number AND pr.has_checked_claim = 1 ' +
  'AND (pr.merged_at IS NULL OR pr.billing_month = ?2))) < ?8';

// Takes a work lease for a new check if the installation has a free slot, in one conditional insert
// after expired leases are removed. False when the slots are full or the pull request already has a
// live lease.
export async function acquireLease(
  db: Database,
  installationId: number,
  repository: string,
  pullNumber: number,
  attemptToken: string,
  now: Date,
): Promise<boolean> {
  const at = now.toISOString();
  const [, inserted] = (await db.batch([
    db
      .prepare('DELETE FROM free_cap_leases WHERE installation_id = ? AND expires_at <= ?')
      .bind(installationId, at),
    db
      .prepare(ADMIT_SQL)
      .bind(
        installationId,
        billingMonth(now),
        at,
        repository,
        pullNumber,
        attemptToken,
        new Date(now.getTime() + LEASE_MS).toISOString(),
        FREE_MONTHLY_LIMIT,
      ),
  ])) as { meta: { changes: number } }[];
  return inserted?.meta.changes === 1;
}

export async function releaseLease(
  db: Database,
  installationId: number,
  repository: string,
  pullNumber: number,
  attemptToken: string,
): Promise<void> {
  await db
    .prepare(`DELETE FROM free_cap_leases WHERE ${KEY} AND attempt_token = ?4`)
    .bind(installationId, repository, pullNumber, attemptToken)
    .run();
}

export async function liveLease(
  db: Database,
  installationId: number,
  repository: string,
  pullNumber: number,
  now: Date,
): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS live FROM free_cap_leases WHERE ${KEY} AND expires_at > ?4`)
    .bind(installationId, repository, pullNumber, now.toISOString())
    .first();
  return row !== null;
}

export interface Admission {
  // Pull requests with a claim check merged this month.
  used: number;
  // Pull requests with a claim check and no merge read.
  held: number;
  // Live work leases for pull requests in neither group.
  leased: number;
}

export async function admission(
  db: Database,
  installationId: number,
  now: Date,
): Promise<Admission> {
  const row = await db
    .prepare(
      'SELECT ' +
        '(SELECT COUNT(*) FROM claim_meter_prs WHERE installation_id = ?1 AND has_checked_claim = 1 ' +
        'AND merged_at IS NOT NULL AND billing_month = ?2) AS used, ' +
        '(SELECT COUNT(*) FROM claim_meter_prs WHERE installation_id = ?1 AND has_checked_claim = 1 ' +
        'AND merged_at IS NULL) AS held, ' +
        '(SELECT COUNT(*) FROM free_cap_leases AS work WHERE work.installation_id = ?1 ' +
        'AND work.expires_at > ?3 AND NOT EXISTS (SELECT 1 FROM claim_meter_prs AS pr ' +
        'WHERE pr.installation_id = work.installation_id AND pr.repository = work.repository ' +
        'AND pr.pull_number = work.pull_number AND pr.has_checked_claim = 1 ' +
        'AND (pr.merged_at IS NULL OR pr.billing_month = ?2))) AS leased',
    )
    .bind(installationId, billingMonth(now), now.toISOString())
    .first<Admission>();
  return row ?? { used: 0, held: 0, leased: 0 };
}

export interface HeldPullRequest {
  repository: string;
  pull_number: number;
}

// The held pull requests to read next: never read first, then the longest since a read. Each one's
// read time is advanced before it is read, so a busy or unreadable pull request cannot starve the rest.
export async function nextToReconcile(
  db: Database,
  installationId: number,
  now: Date,
): Promise<HeldPullRequest[]> {
  const { results } = await db
    .prepare(
      'SELECT repository, pull_number FROM claim_meter_prs WHERE installation_id = ? ' +
        'AND has_checked_claim = 1 AND merged_at IS NULL ' +
        'ORDER BY last_merge_read_at IS NOT NULL, last_merge_read_at, repository, pull_number LIMIT ?',
    )
    .bind(installationId, RECONCILE_READS)
    .all<HeldPullRequest>();
  if (results.length > 0) {
    await db.batch(
      results.map((r) =>
        db
          .prepare(`UPDATE claim_meter_prs SET last_merge_read_at = ?4 WHERE ${KEY}`)
          .bind(installationId, r.repository, r.pull_number, now.toISOString()),
      ),
    );
  }
  return results;
}

// What a read of a held pull request found: merged (with its instant), closed without a merge, or open.
// `repositoryId` is whose pull request was read: its row is dated, whatever name it is under. With none,
// a row under the name that has no id is this change's; one known to be another repository's never is.
export async function recordMergeState(
  db: Database,
  installationId: number,
  held: HeldPullRequest,
  repositoryId: number | null,
  state: 'open' | 'closed',
  mergedAt: string | null,
  now: Date,
): Promise<void> {
  await db
    .prepare(
      'UPDATE claim_meter_prs SET merged_at = ?4, billing_month = ?5, closed_unmerged = ?6, ' +
        'updated_at = ?7, repository_id = COALESCE(repository_id, ?8) ' +
        'WHERE installation_id = ?1 AND pull_number = ?3 AND merged_at IS NULL AND (repository_id = ?8 ' +
        'OR (repository = ?2 AND repository_id IS NULL AND NOT EXISTS (SELECT 1 FROM claim_meter_prs ' +
        'WHERE installation_id = ?1 AND pull_number = ?3 AND repository_id = ?8)))',
    )
    .bind(
      installationId,
      held.repository,
      held.pull_number,
      mergedAt,
      mergedAt === null ? null : billingMonth(mergedAt),
      mergedAt === null && state === 'closed' ? 1 : 0,
      now.toISOString(),
      repositoryId,
    )
    .run();
}
