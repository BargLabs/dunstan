// Key expiry and repository binding (migration 0002), in process against Miniflare's D1 and R2: a key
// works while it is unexpired, by the Worker's clock, on every route that takes a key; a key bound to
// one repository works for that repository only; an unknown key's answer is what it was before keys
// could expire; and the sweep deletes expired keys and leaves records alone.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newApiKey } from '../scripts/issue-key.js';
import { type Deps, handle } from '../src/app.js';
import { sweep } from '../src/store.js';
import {
  checkRequest,
  type Emulated,
  emulators,
  fakeNetwork,
  INSTALLATION,
  installationPayload,
  PR,
  REPO,
  scenarioReport,
  webhook,
} from './support.js';

const CHECKER = { name: 'dunstan', version: '0.1.36', digest: { sha256: 'a'.repeat(64) } };
const NOW = new Date('2026-10-04T12:00:00.000Z');
const SECOND = 1000;
const RECORD_ID = 'c'.repeat(64);

let emulated: Emulated;

function deps(now = NOW): Deps & { requests: { url: string }[] } {
  const network = fakeNetwork();
  return {
    checker: CHECKER,
    network: network.fetch,
    now: () => now,
    sleep: async () => {},
    requests: network.requests,
  };
}

// A key inserted with the columns migration 0002 adds.
async function keyWith(
  expiresAt: string | null,
  repository: string | null = null,
): Promise<string> {
  const { key, hash } = newApiKey();
  await emulated.env.DB.prepare(
    'INSERT INTO api_keys (key_hash, installation_id, created_at, expires_at, repository) ' +
      'VALUES (?, ?, ?, ?, ?)',
  )
    .bind(hash, INSTALLATION, '2026-10-01T00:00:00.000Z', expiresAt, repository)
    .run();
  return key;
}

function at(offsetMs: number): string {
  return new Date(NOW.getTime() + offsetMs).toISOString();
}

function check(key: string, repository = REPO): Request {
  return checkRequest(key, { repository, pullRequest: PR, report: scenarioReport() });
}

function recordRequest(key: string, id = RECORD_ID): Request {
  return new Request(`https://hosted.test/v0.1/records/${id}`, {
    headers: { authorization: `Bearer ${key}` },
  });
}

// A stored record for `repository`, as putRecord stores one.
async function storeRecord(repository: string, id = RECORD_ID): Promise<void> {
  const record = JSON.stringify({ predicate: { subject: { repository, pullRequest: PR } } });
  await emulated.env.RECORDS.put(
    `records/${INSTALLATION}/${id}.json`,
    JSON.stringify({ record, signature: 'sig' }),
  );
}

async function errorOf(response: Response): Promise<{ status: number; code: string }> {
  const body = (await response.json()) as { error: { code: string; message: string } };
  expect(body).not.toHaveProperty('verdict');
  expect(body).not.toHaveProperty('record');
  return { status: response.status, code: body.error.code };
}

beforeAll(async () => {
  emulated = await emulators();
});
afterAll(async () => {
  await emulated.mf.dispose();
});
beforeEach(async () => {
  const { DB, RECORDS } = emulated.env;
  await DB.prepare('DELETE FROM api_keys').run();
  await DB.prepare('DELETE FROM installations').run();
  const listed = await RECORDS.list({ prefix: 'records/' });
  if (listed.objects.length > 0) await RECORDS.delete(listed.objects.map((o) => o.key));
  await handle(await webhook('installation', installationPayload('created')), emulated.env, deps());
});

describe('migration 0002', () => {
  it('adds nullable expires_at and repository to api_keys, NULL for a key issued as before', async () => {
    const db = emulated.env.DB;
    const columns = (await db.prepare('PRAGMA table_info(api_keys)').all<{ name: string }>())
      .results;
    expect(columns.map((c) => c.name)).toEqual([
      'key_hash',
      'installation_id',
      'created_at',
      'expires_at',
      'repository',
      'repositories',
    ]);
    const { hash } = newApiKey();
    await db
      .prepare('INSERT INTO api_keys (key_hash, installation_id, created_at) VALUES (?, ?, ?)')
      .bind(hash, INSTALLATION, '2026-10-01T00:00:00.000Z')
      .run();
    const row = await db
      .prepare('SELECT expires_at, repository FROM api_keys WHERE key_hash = ?')
      .bind(hash)
      .first();
    expect(row).toEqual({ expires_at: null, repository: null });
  });

  it('refuses an expiry that is not an ISO 8601 UTC instant, so expiries compare as text', async () => {
    await expect(keyWith('2026-10-04 12:00:00')).rejects.toThrow();
    await expect(keyWith('tomorrow')).rejects.toThrow();
    await expect(keyWith(at(SECOND))).resolves.toMatch(/^dunstan_/);
  });
});

describe('key expiry, by the Worker clock', () => {
  it('accepts a key one second before it expires', async () => {
    const response = await handle(check(await keyWith(at(SECOND))), emulated.env, deps());
    expect(response.status).toBe(200);
  });

  it('refuses a key one second after it expired, and at the instant it expires, with key_expired', async () => {
    for (const offset of [-SECOND, 0]) {
      const d = deps();
      const response = await handle(check(await keyWith(at(offset))), emulated.env, d);
      expect(await errorOf(response)).toEqual({ status: 401, code: 'key_expired' });
      expect(d.requests).toEqual([]);
    }
  });

  it('says what to do about an expired key', async () => {
    const response = await handle(check(await keyWith(at(-SECOND))), emulated.env, deps());
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toContain('expired');
    expect(body.error.message).toContain('team@barglabs.ai');
  });

  it('accepts a key with no expiry', async () => {
    const response = await handle(check(await keyWith(null)), emulated.env, deps());
    expect(response.status).toBe(200);
  });

  it('applies the same rule on GET /v0.1/records/:id', async () => {
    await storeRecord(REPO);
    const live = await handle(recordRequest(await keyWith(at(SECOND))), emulated.env, deps());
    expect(live.status).toBe(200);
    const unbounded = await handle(recordRequest(await keyWith(null)), emulated.env, deps());
    expect(unbounded.status).toBe(200);
    const expired = await handle(recordRequest(await keyWith(at(-SECOND))), emulated.env, deps());
    expect(await errorOf(expired)).toEqual({ status: 401, code: 'key_expired' });
  });

  it('answers an unknown key exactly as before keys could expire, on both routes', async () => {
    const unknown = newApiKey().key;
    for (const request of [check(unknown), recordRequest(unknown)]) {
      const response = await handle(request, emulated.env, deps());
      expect(response.status).toBe(401);
      expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
      expect(await response.text()).toBe(
        '{"error":{"code":"unauthorized","message":"a valid API key is required"}}\n',
      );
    }
  });

  it('answers a malformed or absent key exactly as before', async () => {
    const absent = new Request('https://hosted.test/v0.1/check', { method: 'POST', body: '{}' });
    for (const request of [check('not-a-key'), absent]) {
      const response = await handle(request, emulated.env, deps());
      expect(response.status).toBe(401);
      expect(await response.text()).toBe(
        '{"error":{"code":"unauthorized","message":"a valid API key is required"}}\n',
      );
    }
  });
});

describe('a key bound to one repository', () => {
  const [owner, name] = REPO.split('/') as [string, string];
  const BOUND = `${owner.toUpperCase()}/${name[0]?.toUpperCase()}${name.slice(1)}`;
  const OTHER = `${owner}/other-repo`;

  it('works for its repository, compared without regard to case', async () => {
    const response = await handle(check(await keyWith(null, BOUND)), emulated.env, deps());
    expect(response.status).toBe(200);
  });

  it('gets 403 key_not_for_repository for another repository, before GitHub is asked', async () => {
    const d = deps();
    const response = await handle(check(await keyWith(null, BOUND), OTHER), emulated.env, d);
    expect(await errorOf(response)).toEqual({ status: 403, code: 'key_not_for_repository' });
    expect(d.requests).toEqual([]);
  });

  it('is refused as expired before its repository is considered', async () => {
    const response = await handle(
      check(await keyWith(at(-SECOND), BOUND), OTHER),
      emulated.env,
      deps(),
    );
    expect(await errorOf(response)).toEqual({ status: 401, code: 'key_expired' });
  });

  it('reads only its own repository’s records', async () => {
    await storeRecord(REPO);
    await storeRecord(OTHER, 'd'.repeat(64));
    const key = await keyWith(null, BOUND);
    expect((await handle(recordRequest(key), emulated.env, deps())).status).toBe(200);
    const other = await handle(recordRequest(key, 'd'.repeat(64)), emulated.env, deps());
    expect(await errorOf(other)).toEqual({ status: 404, code: 'not_found' });
  });

  it('leaves an unbound key working for every repository the installation covers', async () => {
    const key = await keyWith(null);
    expect((await handle(check(key), emulated.env, deps())).status).toBe(200);
    const other = await handle(check(key, OTHER), emulated.env, deps());
    expect(other.status).not.toBe(403);
    await storeRecord(OTHER, 'd'.repeat(64));
    expect((await handle(recordRequest(key, 'd'.repeat(64)), emulated.env, deps())).status).toBe(
      200,
    );
  });
});

describe('the sweep and expired keys', () => {
  it('deletes expired keys, keeps live and unexpiring ones, leaves records alone, and counts', async () => {
    const db = emulated.env.DB;
    await keyWith(at(-SECOND));
    await keyWith(at(0));
    await keyWith(at(SECOND));
    await keyWith(null);
    await storeRecord(REPO);
    const report = await sweep(emulated.env, NOW, async () => true);
    expect(report.keysExpired).toBe(2);
    expect(report.failed).toEqual([]);
    const left = (
      await db.prepare('SELECT expires_at FROM api_keys ORDER BY expires_at').all<{
        expires_at: string | null;
      }>()
    ).results.map((r) => r.expires_at);
    expect(left).toEqual([null, at(SECOND)]);
    const records = await emulated.env.RECORDS.list({ prefix: 'records/' });
    expect(records.objects.map((o) => o.key)).toEqual([
      `records/${INSTALLATION}/${RECORD_ID}.json`,
    ]);
    expect(report.expired).toBe(0);
  });
});
