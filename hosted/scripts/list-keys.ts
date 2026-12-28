// Lists API keys, one tab-separated row per key: installation, account, created_at, expires_at
// (`never` when the key does not expire), repository (`all` when the key is not bound to one) and the
// first 12 hex characters of the key's SHA-256. The full hash never leaves D1: the query selects
// only its prefix, and the printer cuts any longer value to 12. Operator-run, with the operator's
// Cloudflare credentials (wrangler's own login); never run by an agent.
//
// Usage (from the repository root):
//   node --experimental-strip-types hosted/scripts/list-keys.ts [--installation <id>] [--database <name>]
//
// Self-contained (node built-ins only) so it runs under Node's type stripping without a build.

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const DEFAULT_DATABASE = 'dunstan-hosted';
const HASH_PREFIX = 12;

export interface KeyRow {
  installation_id: number;
  account: string;
  created_at: string;
  expires_at: string | null;
  repository: string | null;
  // A JSON list, when the key works for more than one on a paid plan (migration 0007).
  repositories?: string | null;
  hash_prefix: string;
}

// Every key, or one installation's (installationId not null), oldest first within an installation.
export function listKeysSql(installationId: number | null): string {
  if (installationId !== null && (!Number.isSafeInteger(installationId) || installationId < 1)) {
    throw new Error('--installation must be a GitHub App installation id');
  }
  return (
    'SELECT k.installation_id, i.account, k.created_at, k.expires_at, k.repository, k.repositories, ' +
    `substr(k.key_hash, 1, ${HASH_PREFIX}) AS hash_prefix ` +
    'FROM api_keys k JOIN installations i ON i.id = k.installation_id' +
    (installationId === null ? '' : ` WHERE k.installation_id = ${installationId}`) +
    ' ORDER BY k.installation_id, k.created_at'
  );
}

export function formatKeyRows(rows: KeyRow[]): string {
  const lines = [
    ['installation', 'account', 'created_at', 'expires_at', 'repository', 'hash'].join('\t'),
  ];
  for (const r of rows) {
    lines.push(
      [
        String(r.installation_id),
        r.account,
        r.created_at,
        r.expires_at ?? 'never',
        r.repositories
          ? (JSON.parse(r.repositories) as string[]).join(',')
          : (r.repository ?? 'all'),
        String(r.hash_prefix).slice(0, HASH_PREFIX),
      ].join('\t'),
    );
  }
  return `${lines.join('\n')}\n`;
}

function main(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: { installation: { type: 'string' }, database: { type: 'string' } },
  });
  let installationId: number | null = null;
  if (values.installation !== undefined) {
    installationId = /^[1-9][0-9]{0,15}$/.test(values.installation)
      ? Number(values.installation)
      : Number.NaN;
  }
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
      listKeysSql(installationId),
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const rows = (JSON.parse(out) as { results?: KeyRow[] }[]).flatMap((r) => r.results ?? []);
  process.stdout.write(formatKeyRows(rows));
}

if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`list-keys: ${(e as Error).message}\n`);
    process.exit(1);
  }
}
