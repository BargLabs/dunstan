// Migration 0004: the trial end on an installation, the claim meter ledger and the Free-cap work
// leases, applied after 0003 to a database
// that already holds an installation and a key.

import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = [
  '0001_init.sql',
  '0002_key_expiry.sql',
  '0003_billing_plan.sql',
  '0004_trial_free_cap.sql',
];

function apply(db: DatabaseSync, names: string[]): void {
  for (const name of names) {
    db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
}

describe('migration 0004_trial_free_cap', () => {
  it('keeps existing installations as they were and adds no trial end to them', () => {
    const db = new DatabaseSync(':memory:');
    apply(db, MIGRATIONS.slice(0, 3));
    db.exec(
      "INSERT INTO installations (id, account, created_at) VALUES (1, 'existing', '2026-01-01')",
    );
    apply(db, MIGRATIONS.slice(3));
    expect(db.prepare('SELECT plan, trial_ends_at FROM installations WHERE id = 1').get()).toEqual({
      plan: 'operator',
      trial_ends_at: null,
    });
    db.close();
  });

  it('holds trial_ends_at to the instant form keys use, and the ledger to its checks', () => {
    const db = new DatabaseSync(':memory:');
    apply(db, MIGRATIONS);
    db.exec("INSERT INTO installations (id, account, created_at) VALUES (1, 'a', '2026-01-01')");
    db.exec("UPDATE installations SET plan = 'trial', trial_ends_at = '2026-11-03T00:00:00.000Z'");
    expect(() =>
      db.exec("UPDATE installations SET trial_ends_at = '2026-11-03' WHERE id = 1"),
    ).toThrow();
    const insert = (claim: number, closed = 0) =>
      db.exec(
        'INSERT INTO claim_meter_prs (installation_id, repository, pull_number, first_record_id, ' +
          'last_record_id, has_checked_claim, closed_unmerged, created_at, updated_at) VALUES ' +
          `(1, 'a/b', ${claim + 10 * closed + 1}, 'r', 'r', ${claim}, ${closed}, 'now', 'now')`,
      );
    insert(1);
    insert(0);
    expect(() => insert(2)).toThrow();
    expect(() => insert(1, 2)).toThrow();
    const row = db
      .prepare('SELECT record_count, signals_json, signals_read_json FROM claim_meter_prs LIMIT 1')
      .get();
    expect(row).toEqual({ record_count: 1, signals_json: '[]', signals_read_json: '[]' });
    db.exec(
      'INSERT INTO free_cap_leases (installation_id, repository, pull_number, attempt_token, ' +
        "expires_at) VALUES (1, 'a/b', 7, 't', '2026-11-03T00:05:00.000Z')",
    );
    expect(() =>
      db.exec(
        'INSERT INTO free_cap_leases (installation_id, repository, pull_number, attempt_token, ' +
          "expires_at) VALUES (1, 'a/b', 7, 'u', '2026-11-03T00:05:00.000Z')",
      ),
    ).toThrow();
    db.close();
  });
});
