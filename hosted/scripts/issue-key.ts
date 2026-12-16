// Issues an API key for one installation of the hosted tier. Operator-run, with the operator's
// Cloudflare credentials (wrangler's own login); never run by an agent. The key is printed once and
// never stored: D1 keeps only its SHA-256. The installation must already be known (the App's
// installation.created webhook records it).
//
// Usage (from the repository root):
//   node --experimental-strip-types hosted/scripts/issue-key.ts --installation <id>
//     [--expires-in-days <1-90>] [--repository <owner/name>] [--database <name>]
//
// A key with --expires-in-days stops working that many days after it is issued, and the daily sweep
// deletes it; one with --repository works for that repository only. A trial key under the free first
// offer takes both: --expires-in-days 30 --repository <owner/name>. Without them a key works on every
// repository the installation covers until it is revoked (revoke-key.ts) or the App is uninstalled.
//
// Self-contained (node built-ins only) so it runs under Node's type stripping without a build. The
// Worker's own hash (hosted/src/keys.ts) is checked against this one by hosted/test/keys.test.ts.

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFAULT_DATABASE = 'dunstan-hosted';

export function newApiKey(random: Uint8Array = randomBytes(32)): { key: string; hash: string } {
  const key = `dunstan_${Buffer.from(random).toString('base64url')}`;
  return { key, hash: createHash('sha256').update(key, 'utf8').digest('hex') };
}

export function parseInstallation(value: string | undefined): number {
  if (value === undefined || !/^[1-9][0-9]{0,15}$/.test(value)) {
    throw new Error('--installation <id> is required: the GitHub App installation id');
  }
  return Number(value);
}

export const MAX_EXPIRY_DAYS = 90;
const DAY_MS = 86_400_000;
// An instant as Date.prototype.toISOString writes it, the only form migration 0002 stores.
export const ISO_INSTANT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;
// The repository shape the Worker accepts (hosted/src/check.ts), less `.` and `..` as names.
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;

// --expires-in-days: a whole number of days from 1 to 90, or null when it is not given.
export function parseExpiresInDays(value: string | undefined): number | null {
  if (value === undefined) return null;
  const days = /^[1-9][0-9]?$/.test(value) ? Number(value) : Number.NaN;
  if (!(days >= 1 && days <= MAX_EXPIRY_DAYS)) {
    throw new Error(`--expires-in-days must be a whole number from 1 to ${MAX_EXPIRY_DAYS}`);
  }
  return days;
}

// --repository: owner/name, or null when it is not given.
export function parseRepository(value: string | undefined): string | null {
  if (value === undefined) return null;
  if (!REPOSITORY.test(value)) throw new Error('--repository must be owner/name');
  return value;
}

// When a key issued at `issued` for `days` days stops working.
export function trialExpiry(issued: Date, days: number): string {
  return new Date(issued.getTime() + days * DAY_MS).toISOString();
}

export interface KeyLimits {
  // When the key stops working (ISO_INSTANT); absent or null: never.
  expiresAt?: string | null;
  // The one repository it works for; absent or null: every repository in the installation.
  repository?: string | null;
}

// Inserts the key's hash only if the installation is known and not being deleted, so a key can never
// outlive, or precede, its installation. Every value in the statement is validated first.
export function issueKeySql(
  installationId: number,
  hash: string,
  createdAt: string,
  limits: KeyLimits = {},
): string {
  if (!/^[0-9a-f]{64}$/.test(hash) || !Number.isSafeInteger(installationId)) {
    throw new Error('bad key hash or installation id');
  }
  if (!/^[0-9TZ:.-]+$/.test(createdAt)) throw new Error('bad timestamp');
  const expiresAt = limits.expiresAt ?? null;
  const repository = limits.repository ?? null;
  if (expiresAt !== null && !ISO_INSTANT.test(expiresAt)) throw new Error('bad expiry');
  if (repository !== null && !REPOSITORY.test(repository)) throw new Error('bad repository');
  const literal = (v: string | null) => (v === null ? 'NULL' : `'${v}'`);
  return (
    'INSERT INTO api_keys (key_hash, installation_id, created_at, expires_at, repository) ' +
    `SELECT '${hash}', ${installationId}, '${createdAt}', ${literal(expiresAt)}, ${literal(repository)} ` +
    `WHERE EXISTS (SELECT 1 FROM installations WHERE id = ${installationId} AND deleting = 0)`
  );
}

// What the script prints: a label line, the key alone on its own line (the runbook captures it with
// `grep -xE`), and the key's expiry and repository on label lines of their own.
export function issuedText(
  installationId: number,
  key: string,
  expiresAt: string | null,
  repository: string | null,
): string {
  return (
    `API key for installation ${installationId} (shown once; Dunstan keeps only its SHA-256):\n\n` +
    `${key}\n\n` +
    `Expires: ${expiresAt ?? 'never'}\n` +
    `Repository: ${repository ?? 'every repository in the installation'}\n`
  );
}

// Runs one statement on the remote D1 database and returns the number of rows it changed.
export function d1Execute(database: string, sql: string): number {
  const out = execFileSync(
    'pnpm',
    [
      'exec',
      'wrangler',
      'd1',
      'execute',
      database,
      '--remote',
      '--json',
      '--config',
      'hosted/wrangler.toml',
      '--command',
      sql,
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const results = JSON.parse(out) as { meta?: { changes?: number } }[];
  return results.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
}

function main(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      installation: { type: 'string' },
      'expires-in-days': { type: 'string' },
      repository: { type: 'string' },
      database: { type: 'string' },
    },
  });
  const installationId = parseInstallation(values.installation);
  const days = parseExpiresInDays(values['expires-in-days']);
  const repository = parseRepository(values.repository);
  const now = new Date();
  const expiresAt = days === null ? null : trialExpiry(now, days);
  const { key, hash } = newApiKey();
  const changed = d1Execute(
    values.database ?? DEFAULT_DATABASE,
    issueKeySql(installationId, hash, now.toISOString(), { expiresAt, repository }),
  );
  if (changed !== 1) {
    throw new Error(
      `installation ${installationId} is not known (or is being deleted); no key was issued`,
    );
  }
  process.stdout.write(issuedText(installationId, key, expiresAt, repository));
}

if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`issue-key: ${(e as Error).message}\n`);
    process.exit(1);
  }
}
