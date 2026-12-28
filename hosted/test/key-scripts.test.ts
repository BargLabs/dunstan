// The operator's key scripts after migration 0002: issue-key.ts takes an expiry and a repository and
// still prints the key alone on its line; revoke-key.ts and list-keys.ts build their SQL from
// validated input only, and the list never shows a full hash. Each statement runs against the
// emulated D1 the other tests use.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  issuedText,
  issueKeySql,
  newApiKey,
  parseExpiresInDays,
  parseRepository,
  trialExpiry,
} from '../scripts/issue-key.js';
import { formatKeyRows, type KeyRow, listKeysSql } from '../scripts/list-keys.js';
import { parseCreatedAt, revokeKeySql } from '../scripts/revoke-key.js';
import { type Emulated, emulators, INSTALLATION, ROOT } from './support.js';

const CREATED = '2026-10-04T00:00:00.000Z';
const RUNBOOK = readFileSync(join(ROOT, 'docs/runbooks/hosted-provisioning.md'), 'utf8');

let emulated: Emulated;

async function rows(): Promise<Record<string, unknown>[]> {
  return (
    await emulated.env.DB.prepare(
      'SELECT installation_id, created_at, expires_at, repository FROM api_keys ORDER BY created_at',
    ).all()
  ).results;
}

beforeAll(async () => {
  emulated = await emulators();
});
afterAll(async () => {
  await emulated.mf.dispose();
});
beforeEach(async () => {
  const db = emulated.env.DB;
  await db.prepare('DELETE FROM api_keys').run();
  await db.prepare('DELETE FROM installations').run();
  for (const [id, account] of [
    [INSTALLATION, 'example-org'],
    [2, 'other-org'],
  ] as const) {
    await db
      .prepare('INSERT INTO installations (id, account, created_at) VALUES (?, ?, ?)')
      .bind(id, account, CREATED)
      .run();
  }
});

describe('issue-key.ts', () => {
  it('stores expires_at and repository when given, and NULL when not', async () => {
    const db = emulated.env.DB;
    const expiresAt = trialExpiry(new Date(CREATED), 30);
    expect(expiresAt).toBe('2026-11-03T00:00:00.000Z');
    const bound = issueKeySql(INSTALLATION, newApiKey().hash, CREATED, {
      expiresAt,
      repository: 'Example-Org/Example-Repo',
    });
    expect((await db.prepare(bound).run()).meta.changes).toBe(1);
    const plain = issueKeySql(INSTALLATION, newApiKey().hash, '2026-10-05T00:00:00.000Z');
    expect((await db.prepare(plain).run()).meta.changes).toBe(1);
    expect(await rows()).toEqual([
      {
        installation_id: INSTALLATION,
        created_at: CREATED,
        expires_at: expiresAt,
        repository: 'Example-Org/Example-Repo',
      },
      {
        installation_id: INSTALLATION,
        created_at: '2026-10-05T00:00:00.000Z',
        expires_at: null,
        repository: null,
      },
    ]);
  });

  it('refuses an expiry outside 1 to 90 days and a malformed repository', () => {
    for (const bad of ['0', '91', '-1', '1.5', '30d', '', ' 30', '030']) {
      expect(() => parseExpiresInDays(bad)).toThrow();
    }
    expect(parseExpiresInDays('1')).toBe(1);
    expect(parseExpiresInDays('90')).toBe(90);
    expect(parseExpiresInDays(undefined)).toBeNull();
    for (const bad of [
      'example-org',
      'example-org/',
      '/example-repo',
      'a/b/c',
      "example-org/x' OR 1=1 --",
      'example-org/..',
      '-org/repo',
      `${'a'.repeat(40)}/repo`,
    ]) {
      expect(() => parseRepository(bad)).toThrow();
    }
    expect(parseRepository('Example-Org/example.repo_1')).toBe('Example-Org/example.repo_1');
    expect(parseRepository(undefined)).toBeNull();
    expect(() =>
      issueKeySql(INSTALLATION, newApiKey().hash, CREATED, { repository: "a/b'" }),
    ).toThrow();
    expect(() =>
      issueKeySql(INSTALLATION, newApiKey().hash, CREATED, { expiresAt: "x'); DROP" }),
    ).toThrow();
  });

  it('prints the key alone on its line, so the runbook’s capture still takes it', () => {
    const m = RUNBOOK.match(/issue-key\.ts --installation <id>[^|]*\| grep -xE '([^']+)'/);
    expect(m).not.toBeNull();
    const pattern = new RegExp(`^(?:${m?.[1]})$`);
    const { key } = newApiKey();
    for (const text of [
      issuedText(INSTALLATION, key, null, null),
      issuedText(INSTALLATION, key, '2026-11-03T00:00:00.000Z', 'example-org/example-repo'),
    ]) {
      const matching = text.split('\n').filter((line) => pattern.test(line));
      expect(matching).toEqual([key]);
    }
    const bound = issuedText(
      INSTALLATION,
      key,
      '2026-11-03T00:00:00.000Z',
      'example-org/example-repo',
    );
    expect(bound).toMatch(/^Expires: 2026-11-03T00:00:00\.000Z$/m);
    expect(bound).toMatch(/^Repository: example-org\/example-repo$/m);
    const plain = issuedText(INSTALLATION, key, null, null);
    expect(plain).toMatch(/^Expires: never$/m);
    expect(plain).toMatch(/^Repository: every repository in the installation$/m);
  });
});

describe('revoke-key.ts', () => {
  async function issue(installationId: number, createdAt: string): Promise<void> {
    await emulated.env.DB.prepare(issueKeySql(installationId, newApiKey().hash, createdAt)).run();
  }

  it('deletes an installation’s keys, or one key by its created_at, and no other', async () => {
    const db = emulated.env.DB;
    await issue(INSTALLATION, '2026-10-04T00:00:00.000Z');
    await issue(INSTALLATION, '2026-10-05T00:00:00.000Z');
    await issue(INSTALLATION, '2026-10-06T00:00:00.000Z');
    await issue(2, '2026-10-05T00:00:00.000Z');
    const one = revokeKeySql(INSTALLATION, '2026-10-06T00:00:00.000Z');
    expect((await db.prepare(one).run()).meta.changes).toBe(1);
    expect((await db.prepare(revokeKeySql(INSTALLATION, null)).run()).meta.changes).toBe(2);
    expect(await rows()).toEqual([
      {
        installation_id: 2,
        created_at: '2026-10-05T00:00:00.000Z',
        expires_at: null,
        repository: null,
      },
    ]);
  });

  it('builds no SQL from unvalidated input', () => {
    expect(() => revokeKeySql(0, null)).toThrow();
    expect(() => revokeKeySql(Number.NaN, null)).toThrow();
    expect(() => revokeKeySql(1.5, null)).toThrow();
    expect(() => revokeKeySql(1, "2026-10-04T00:00:00.000Z' OR 1=1 --")).toThrow();
    for (const bad of ['2026-10-04', '2026-10-04 00:00:00', "x' OR '1'='1", '']) {
      expect(() => parseCreatedAt(bad)).toThrow();
    }
    expect(parseCreatedAt('2026-10-04T00:00:00.000Z')).toBe('2026-10-04T00:00:00.000Z');
    expect(parseCreatedAt(undefined)).toBeNull();
  });
});

describe('list-keys.ts', () => {
  it('lists each key with its installation, account, dates, repository and a 12-character hash prefix', async () => {
    const db = emulated.env.DB;
    const first = newApiKey();
    const second = newApiKey();
    await db
      .prepare(
        issueKeySql(INSTALLATION, first.hash, CREATED, {
          expiresAt: '2026-11-03T00:00:00.000Z',
          repository: 'example-org/example-repo',
        }),
      )
      .run();
    await db.prepare(issueKeySql(2, second.hash, '2026-10-05T00:00:00.000Z')).run();

    const all = (await db.prepare(listKeysSql(null)).all<KeyRow>()).results;
    const text = formatKeyRows(all);
    expect(text).not.toContain(first.hash);
    expect(text).not.toContain(second.hash);
    expect(text).not.toMatch(/[0-9a-f]{13,}/);
    expect(JSON.stringify(all)).not.toContain(first.hash);
    const lines = text.trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]?.split('\t')).toEqual([
      String(INSTALLATION),
      'example-org',
      CREATED,
      '2026-11-03T00:00:00.000Z',
      'example-org/example-repo',
      first.hash.slice(0, 12),
    ]);
    expect(lines[2]?.split('\t')).toEqual([
      '2',
      'other-org',
      '2026-10-05T00:00:00.000Z',
      'never',
      'all',
      second.hash.slice(0, 12),
    ]);

    await db
      .prepare('UPDATE api_keys SET repositories = ? WHERE installation_id = ?')
      .bind('["example-org/example-repo","example-org/b"]', INSTALLATION)
      .run();
    const listed = formatKeyRows((await db.prepare(listKeysSql(null)).all<KeyRow>()).results);
    expect(listed.split('\n')[1]?.split('\t')[4]).toBe('example-org/example-repo,example-org/b');

    const one = (await db.prepare(listKeysSql(2)).all<KeyRow>()).results;
    expect(one.map((r) => r.installation_id)).toEqual([2]);
  });

  it('never prints a full hash, even if a row carries one', () => {
    const hash = 'e'.repeat(64);
    const text = formatKeyRows([
      {
        installation_id: 1,
        account: 'example-org',
        created_at: CREATED,
        expires_at: null,
        repository: null,
        hash_prefix: hash,
      },
    ]);
    expect(text).not.toContain(hash);
    expect(text).toContain('e'.repeat(12));
  });

  it('builds no SQL from unvalidated input', () => {
    expect(() => listKeysSql(0)).toThrow();
    expect(() => listKeysSql(Number.NaN)).toThrow();
    expect(listKeysSql(null)).not.toMatch(/\bk\.key_hash\b(?!, 1, 12\))/);
  });
});
