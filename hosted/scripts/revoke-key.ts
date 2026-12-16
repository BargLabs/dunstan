// Revokes API keys: every key of one installation, or one key by the instant it was issued (its
// created_at, as list-keys.ts prints it). A revoked key stops working at once; the installation and
// its records are untouched. Operator-run, with the operator's Cloudflare credentials (wrangler's own
// login); never run by an agent.
//
// Usage (from the repository root):
//   node --experimental-strip-types hosted/scripts/revoke-key.ts --installation <id>
//     [--created-at <iso>] [--database <name>]
//
// Self-contained (node built-ins only) so it runs under Node's type stripping without a build.

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const DEFAULT_DATABASE = 'dunstan-hosted';
// An instant as Date.prototype.toISOString writes it, the form issue-key.ts stores.
const ISO_INSTANT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;

// --created-at: one key's issue instant, or null when it is not given (every key of the installation).
export function parseCreatedAt(value: string | undefined): string | null {
  if (value === undefined) return null;
  if (!ISO_INSTANT.test(value)) {
    throw new Error('--created-at must be an instant as list-keys.ts prints it');
  }
  return value;
}

export function revokeKeySql(installationId: number, createdAt: string | null): string {
  if (!Number.isSafeInteger(installationId) || installationId < 1) {
    throw new Error('--installation <id> is required: the GitHub App installation id');
  }
  if (createdAt !== null && !ISO_INSTANT.test(createdAt)) throw new Error('bad --created-at');
  return (
    `DELETE FROM api_keys WHERE installation_id = ${installationId}` +
    (createdAt === null ? '' : ` AND created_at = '${createdAt}'`)
  );
}

function main(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      installation: { type: 'string' },
      'created-at': { type: 'string' },
      database: { type: 'string' },
    },
  });
  const installationId = /^[1-9][0-9]{0,15}$/.test(values.installation ?? '')
    ? Number(values.installation)
    : Number.NaN;
  const createdAt = parseCreatedAt(values['created-at']);
  const sql = revokeKeySql(installationId, createdAt);
  const out = execFileSync(
    'pnpm',
    [
      'exec',
      'wrangler',
      'd1',
      'execute',
      values.database ?? DEFAULT_DATABASE,
      '--remote',
      '--json',
      '--config',
      'hosted/wrangler.toml',
      '--command',
      sql,
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const changed = (JSON.parse(out) as { meta?: { changes?: number } }[]).reduce(
    (n, r) => n + (r.meta?.changes ?? 0),
    0,
  );
  process.stdout.write(`installation ${installationId}: ${changed} key(s) revoked\n`);
}

if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`revoke-key: ${(e as Error).message}\n`);
    process.exit(1);
  }
}
