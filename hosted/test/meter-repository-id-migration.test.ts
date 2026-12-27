// Migration 0006: the repository's id on a ledger that already holds rows. They keep what they count,
// and the insert of the Worker deployed before it still works.

import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';

const DIR = new URL('../migrations/', import.meta.url);

it('migration 0006 leaves existing rows as they were, with no id', () => {
  const db = new DatabaseSync(':memory:');
  const apply = (names: string[]) => {
    for (const name of names) db.exec(readFileSync(new URL(name, DIR), 'utf8'));
  };
  const insert = (n: number) =>
    db.exec(
      'INSERT INTO claim_meter_prs (installation_id, repository, pull_number, first_record_id, ' +
        'last_record_id, has_checked_claim, merged_at, billing_month, created_at, updated_at) ' +
        `VALUES (1, 'a/b', ${n}, 'r', 'r', 1, '2026-10-04T11:59:00Z', '2026-10', 'now', 'now')`,
    );
  const rows = () => db.prepare('SELECT * FROM claim_meter_prs ORDER BY pull_number').all();
  const names = readdirSync(DIR).sort();
  const at = names.indexOf('0006_meter_repository_id.sql');
  apply(names.slice(0, at));
  db.exec("INSERT INTO installations (id, account, created_at) VALUES (1, 'a', '2026-01-01')");
  insert(1);
  const [before] = rows();
  apply(names.slice(at));
  insert(2);
  expect(rows()).toEqual([
    { ...before, repository_id: null },
    { ...before, pull_number: 2, repository_id: null },
  ]);
  // Any number of rows without an id, and one row for each change with it.
  db.exec('UPDATE claim_meter_prs SET repository_id = 7');
  expect(() =>
    db.exec(
      'INSERT INTO claim_meter_prs (installation_id, repository, pull_number, first_record_id, ' +
        'last_record_id, has_checked_claim, created_at, updated_at, repository_id) ' +
        "VALUES (1, 'a/c', 1, 'r', 'r', 1, 'now', 'now', 7)",
    ),
  ).toThrow(/UNIQUE/);
  db.close();
});
