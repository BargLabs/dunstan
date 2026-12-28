// Migration 0007: the repositories a key works for on a paid plan. Keys already made keep what they are,
// the inserts of the Workers deployed before it still work, and a list never leaves a key naming none.

import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';

const DIR = new URL('../migrations/', import.meta.url);

it('migration 0007 leaves existing keys as they were, and holds a list to its form', () => {
  const db = new DatabaseSync(':memory:');
  const names = readdirSync(DIR).sort();
  const at = names.indexOf('0007_key_repositories.sql');
  expect(at).toBeGreaterThan(0);
  const apply = (list: string[]) => {
    for (const name of list) db.exec(readFileSync(new URL(name, DIR), 'utf8'));
  };
  const insert = (hash: string, repository: string) =>
    db.exec(
      'INSERT INTO api_keys (key_hash, installation_id, created_at, expires_at, repository) ' +
        `VALUES ('${hash.repeat(64)}', 1, 'now', NULL, ${repository})`,
    );
  const rows = () => db.prepare('SELECT * FROM api_keys ORDER BY key_hash').all();
  apply(names.slice(0, at));
  db.exec("INSERT INTO installations (id, account, created_at) VALUES (1, 'a', '2026-01-01')");
  insert('a', "'a/b'");
  insert('b', 'NULL');
  const before = rows();
  apply(names.slice(at));
  insert('c', "'a/b'");
  expect(rows().slice(0, 2)).toEqual(before.map((r) => ({ ...r, repositories: null })));
  const set = (value: string, hash: string) => () =>
    db.exec(`UPDATE api_keys SET repositories = ${value} WHERE key_hash = '${hash.repeat(64)}'`);
  expect(set(`'["a/b","a/c"]'`, 'c')).not.toThrow();
  for (const bad of ["'[]'", "'a/b'", `'{"a":1}'`, "''"]) expect(set(bad, 'a')).toThrow(/CHECK/);
  expect(set(`'["a/b"]'`, 'b')).toThrow(/CHECK/);
  db.close();
});
