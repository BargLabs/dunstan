import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

describe('billing plan migration', () => {
  it('preserves existing installations and enforces versioned plan constraints', () => {
    const db = new DatabaseSync(':memory:');
    for (const name of ['0001_init.sql', '0002_key_expiry.sql']) {
      db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
    }
    db.exec(
      "INSERT INTO installations (id, account, created_at) VALUES (1, 'existing', '2026-01-01')",
    );
    db.exec(readFileSync(new URL('../migrations/0003_billing_plan.sql', import.meta.url), 'utf8'));
    expect(
      db.prepare('SELECT plan, billing_revision FROM installations WHERE id = 1').get(),
    ).toMatchObject({
      plan: 'operator',
      billing_revision: 0,
    });
    db.exec("UPDATE installations SET plan = 'pro', billing_revision = 1 WHERE id = 1");
    expect(() => db.exec("UPDATE installations SET plan = 'invalid' WHERE id = 1")).toThrow();
    expect(() => db.exec('UPDATE installations SET billing_revision = -1 WHERE id = 1')).toThrow();
    db.close();
  });
});
