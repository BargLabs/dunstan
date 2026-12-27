// POST /v0.1/check: the same checker as `dunstan check`. The pull request, the evidence and the
// record come from src/pipeline/check-pull-request.ts unchanged; what is hosted is only how the
// reader reaches GitHub (an installation token and the route allowlist) and where the record is kept.
//
// Request: {repository, pullRequest, block | report, reportSource?} with `Authorization: Bearer
// <key>`. `report` is the report text, read exactly as `dunstan check --report-file` reads a file.
// `block` is a handback block as JSON; it is embedded as the report
// "```dunstan-handback\n<its JCS bytes>\n```\n", so the same record comes from `dunstan check
// --report-file` on that text. `reportSource` is the caller's own name for where the report came
// from, recorded as the report's locator (kind `api`).
//
// `sessionLogs` (DRAFT 0.2.0, spec D.17; optional) is 1 to 8 entries {uri, sha256, bytes}: a coding
// agent's session log posted inline as its bytes (standard base64 with padding) and their SHA-256.
// The uri is the caller's name for where the log is kept and is never fetched: the Worker's network
// stays the GitHub routes of transport.ts. `sessionLogRoot` is `--session-log-root`. Each log is
// checked for its shape, its size, its digest and then read by readSessionLog, unchanged, all before
// any GitHub read, and the check runs as `dunstan check --session-log` does: the same record. The
// raw log, its base64 form, the root's value and the uri are never stored, logged or returned.
//
// Response: {status: 'checked', verdict, claimsTable, record, signature, rerun, id, expiresAt}.
// `record` is the signed record's exact bytes (JCS, spec section 11) as a string; `signature` is the
// detached SSH signature over them. A pull request the installation's plan does not select is
// answered {status: 'skipped', reason, signals, signalsRead}, with no verdict and no record
// (docs/hosted.md, "Plans"). Any failure is an HTTP error with no verdict and no record; the Free
// cap's refusal is 402 `allowance_exhausted`.

import type { SessionLogEntry } from '../../src/check/types.js';
import { renderRecord } from '../../src/cli/output.js';
import { MAX_RERUN_COMMAND, sessionLogArgs } from '../../src/cli/session-logs.js';
import {
  PullRequestMoved,
  type PullRequestRead,
  PullRequestUnreadable,
} from '../../src/evidence/github.js';
import { GitHubClient } from '../../src/evidence/http.js';
import type { Report } from '../../src/evidence/report.js';
import {
  checkPullRequest,
  type EvidenceReaders,
  githubReaders,
} from '../../src/pipeline/check-pull-request.js';
import {
  type CheckerIdentity,
  type DunstanRecord,
  rerunCommands,
  serializeRecord,
} from '../../src/record/build.js';
import { readSessionLog, SessionLogError } from '../../src/sessionlog/extract.js';
import { BLOCK_INFO_STRING, SIGNATURE_NAMESPACE } from '../../src/spec/constants.js';
import { CanonicalizationError, canonicalize, sha256Hex } from '../../src/spec/jcs.js';
import { JsonReadError, type JsonValue, parseStrictJson } from '../../src/spec/json.js';
import { fromStrictBase64, strictBase64Length, utf8 } from './encoding.js';
import type { Env } from './env.js';
import { installationToken } from './github-app.js';
import { HttpError, json, readBody, tooLarge } from './http.js';
import { hashApiKey, presentedKey } from './keys.js';
import {
  type Admission,
  acquireLease,
  admission,
  billingMonth,
  type EffectivePlan,
  effectivePlan,
  FREE_MONTHLY_LIMIT,
  finalizeLedger,
  type LedgerEntry,
  ledgerRow,
  liveLease,
  nextToReconcile,
  recordCheckedClaim,
  recordMergeState,
  releaseLease,
  settleChange,
  upsertLedger,
} from './meter.js';
import {
  agentAccountsFor,
  type PullRequestFacts,
  readPullRequest,
  type Selection,
  selectPullRequest,
} from './selection.js';
import { keyFingerprint, parseOpenSshPrivateKey, signSsh } from './sshsig.js';
import {
  expiresAt,
  type Installation,
  installationActive,
  installationForKey,
  type KeyGrant,
  keyCoversRepository,
  keyLive,
  putRecord,
} from './store.js';
import { GuardedTransport, RouteRefused } from './transport.js';

// A request body without session logs, as it always was.
export const MAX_REQUEST_BYTES = 1024 * 1024;
// Session logs (stage 3): a body is read up to 16 MiB, the Worker's entry budget below; besides its
// logs' base64 it still holds at most MAX_REQUEST_BYTES, measured as canonical JSON. At most 8 logs
// of at most 4 MiB each, decoded. While logs are read the Worker holds the body's text, the parsed
// body (up to two bytes a character, 32 MiB), the canonical JSON of the body besides its logs (up to
// 16 MiB, briefly, before it is refused), one decoded log (4 MiB) and the extractor's parse of it,
// inside the isolate's 128 MB, and they are gone before the evidence is read.
export const MAX_REQUEST_WITH_SESSION_LOGS_BYTES = 16 * 1024 * 1024;
export const MAX_SESSION_LOGS = 8;
export const MAX_SESSION_LOG_BYTES = 4 * 1024 * 1024;
const MAX_SESSION_LOG_URI = 2000;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const SESSION_LOG_MEMBERS = new Set(['uri', 'sha256', 'bytes']);
// A log's local name: the file name `dunstan rerun --session-log` is given beside the record.
const LOCAL_NAME = /^[A-Za-z0-9._-]{1,100}$/;

// The Worker's artifact budgets (docs/hosted.md, "Artifact size"). An isolate has about 128 MB, and
// the CLI's budgets (a 72 MiB archive, a 64 MiB entry) would not fit in it: while a report is
// counted, the archive, the inflated entry and the entry decoded as text (up to two bytes a
// character) are all held, and the inflate briefly holds its output twice. At 24 MiB and 16 MiB
// that is at most 24 + 16 + 32 = 72 MiB, with 16 MiB more during the inflate, which leaves the
// Worker its own memory. The entry limit is the one that matters: a report deflates well, so a
// small archive can inflate to the limit. The archive keeps the CLI's 8 MiB beside its entry.
export const WORKER_ENTRY_BYTES = 16 * 1024 * 1024;
export const WORKER_ARCHIVE_BYTES = WORKER_ENTRY_BYTES + 8 * 1024 * 1024;
// The repository shape `dunstan check --repo` accepts, less the names `.` and `..`, which GitHub
// never gives a repository and a URL would resolve as a path step.
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;
const PULL_REQUEST = /^[1-9][0-9]{0,9}$/;

export interface Deps {
  checker: CheckerIdentity;
  // The platform fetch, handed only to the guarded transport.
  network: typeof fetch;
  now: () => Date;
  // Runs work behind the answer (the Worker's waitUntil). Absent, a queued automatic check waits for
  // the cron.
  later?: (work: Promise<unknown>) => void;
  // The reader's backoff between retries; tests make it immediate.
  sleep?: (ms: number) => Promise<void>;
  // Tests stand a fixture's evidence in for GitHub, as the CLI's parity tests do. In the Worker
  // this is absent and the readers are githubReaders over the guarded transport.
  readers?: (client: GitHubClient) => EvidenceReaders;
}

// Session logs as read: the extractor's entries, in the order given, each log's local name, and the
// arguments the record's online re-run command names for them.
export interface PostedSessionLogs {
  entries: SessionLogEntry[];
  names: string[];
  rerunArgs: string[];
}

export interface CheckRequest {
  repository: string;
  pullRequest: number;
  report: Report;
  // True when the caller sent `report` text (which may carry dunstan-review blocks); false when
  // the caller sent `block` as a JSON object, which never reads review blocks (D.18).
  reviewBlocks: boolean;
  sessionLogs?: PostedSessionLogs;
}

function badRequest(message: string): HttpError {
  return new HttpError(400, 'bad_request', message);
}

// The report a posted block stands for (see the head of this file).
export function reportTextOfBlock(block: JsonValue): string {
  return `\`\`\`${BLOCK_INFO_STRING}\n${canonicalize(block)}\n\`\`\`\n`;
}

// UTF-8 length of a string read from UTF-8 (so with no lone surrogate), without encoding it.
function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

// The last path segment of a uri, when it can name a file: never a query or fragment, a host, a
// directory or `.`/`..`.
function lastSegment(uri: string): string | null {
  let rest = uri.split(/[?#]/, 1)[0] as string;
  const authority = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*/.exec(rest);
  if (authority !== null) rest = rest.slice(authority[0].length);
  const segment = rest.slice(rest.lastIndexOf('/') + 1);
  return LOCAL_NAME.test(segment) && segment !== '.' && segment !== '..' ? segment : null;
}

// Each log's local name: the uri's last path segment, or `session-log-<n>.json` (1-based) when it
// has none, repeats an earlier log's, or is another log's `session-log-<m>.json`. Names are compared
// with case ignored, as a case-insensitive disk (macOS's default) compares them.
export function sessionLogNames(uris: readonly string[]): string[] {
  const taken = new Set<string>();
  return uris.map((uri, i) => {
    const own = lastSegment(uri);
    const key = own?.toLowerCase() ?? null;
    const fallback = `session-log-${i + 1}.json`;
    const reserved = key !== null && /^session-log-[0-9]+\.json$/.test(key) && key !== fallback;
    const name = own !== null && key !== null && !reserved && !taken.has(key) ? own : fallback;
    taken.add(name.toLowerCase());
    return name;
  });
}

// `sessionLogs` and `sessionLogRoot`, in the order the API states: every entry's shape, then each
// log's decoded size, its digest, and the extractor. `body` is the whole body, parsed.
function parseSessionLogs(
  body: { readonly [key: string]: JsonValue },
  recordFile: string,
): PostedSessionLogs | undefined {
  const value = body.sessionLogs;
  const root = body.sessionLogRoot;
  if (value === undefined) {
    if (root !== undefined) throw badRequest('sessionLogRoot is given only with sessionLogs');
    return undefined;
  }
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SESSION_LOGS) {
    throw badRequest(`sessionLogs must be an array of 1 to ${MAX_SESSION_LOGS} entries`);
  }
  // 1. Shape.
  const posted = value.map((entry, i) => {
    const at = `sessionLogs[${i}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw badRequest(`${at} must be an object {uri, sha256, bytes}`);
    }
    const unknown = Object.keys(entry).filter((k) => !SESSION_LOG_MEMBERS.has(k));
    if (unknown.length > 0) throw badRequest(`${at}: unknown member ${unknown[0]}`);
    const { uri, sha256, bytes } = entry;
    if (typeof uri !== 'string' || uri.length === 0 || uri.length > MAX_SESSION_LOG_URI) {
      throw badRequest(`${at}.uri must be a string of 1 to ${MAX_SESSION_LOG_URI} characters`);
    }
    if (typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)) {
      throw badRequest(`${at}.sha256 must be 64 lowercase hex digits`);
    }
    const length = typeof bytes === 'string' ? strictBase64Length(bytes) : null;
    if (length === null) throw badRequest(`${at}.bytes must be standard base64 with padding`);
    return { uri, sha256, bytes: bytes as string, length };
  });
  if (root !== undefined && (typeof root !== 'string' || !root.startsWith('/'))) {
    throw badRequest('sessionLogRoot must be an absolute path');
  }
  // The body besides its logs' bytes, measured as canonical JSON (spec section 11) with each `bytes`
  // an empty string, so that how a client writes its JSON (`\/` for `/`, `\u` escapes, whitespace)
  // cannot decide whether a body fits.
  const besides = canonicalize({
    ...body,
    sessionLogs: posted.map(({ uri, sha256 }) => ({ uri, sha256, bytes: '' })),
  });
  if (utf8Length(besides) > MAX_REQUEST_BYTES) {
    throw new HttpError(
      413,
      'too_large',
      `the body is over ${MAX_REQUEST_BYTES} bytes besides its session logs`,
    );
  }
  const names = sessionLogNames(posted.map((p) => p.uri));
  const rerunArgs = sessionLogArgs(names, root !== undefined);
  // As `dunstan check` refuses it (src/cli/check.ts). Eight names of at most 100 characters and a
  // record file name keep the command under the limit today; the check stays in case either grows.
  if (rerunCommands(recordFile, rerunArgs).online.length > MAX_RERUN_COMMAND) {
    throw badRequest(
      `sessionLogs: the record's re-run command would pass ${MAX_RERUN_COMMAND} characters; give fewer logs or shorter names`,
    );
  }
  // 2. Size, before anything is decoded.
  posted.forEach((p, i) => {
    if (p.length > MAX_SESSION_LOG_BYTES) {
      throw new HttpError(
        413,
        'session_log_too_large',
        `sessionLogs[${i}]: its bytes are over ${MAX_SESSION_LOG_BYTES} bytes decoded`,
      );
    }
  });
  // 3. The digest, then 4. the extractor, one log at a time. A message names the entry's index and
  // never its bytes; the extractor's messages name what is missing, never what the log holds.
  const entries = posted.map((p, i) => {
    const bytes = fromStrictBase64(p.bytes);
    if (sha256Hex(bytes) !== p.sha256) {
      throw new HttpError(
        400,
        'session_log_digest_mismatch',
        `sessionLogs[${i}]: the SHA-256 of its bytes is not its sha256`,
      );
    }
    try {
      return readSessionLog(bytes, typeof root === 'string' ? { root } : {});
    } catch (e) {
      if (e instanceof SessionLogError) {
        throw new HttpError(400, 'session_log_unreadable', `sessionLogs[${i}]: ${e.message}`);
      }
      throw e;
    }
  });
  return { entries, names, rerunArgs };
}

// `bodyBytes` is the body's size in bytes. A body without `sessionLogs` over MAX_REQUEST_BYTES is
// refused as it always was, before anything else is read from it.
export function parseCheckRequest(
  requestBody: string,
  bodyBytes = utf8Length(requestBody),
): CheckRequest {
  const overLimit = bodyBytes > MAX_REQUEST_BYTES;
  let body: JsonValue;
  try {
    body = parseStrictJson(requestBody);
  } catch (e) {
    if (overLimit) throw tooLarge(MAX_REQUEST_BYTES);
    if (e instanceof JsonReadError) throw badRequest(`the body is not strict JSON: ${e.message}`);
    throw e;
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    if (overLimit) throw tooLarge(MAX_REQUEST_BYTES);
    throw badRequest('the body is not a JSON object');
  }
  if (overLimit && !Object.hasOwn(body, 'sessionLogs')) throw tooLarge(MAX_REQUEST_BYTES);
  const allowed = new Set([
    'repository',
    'pullRequest',
    'block',
    'report',
    'reportSource',
    'sessionLogs',
    'sessionLogRoot',
  ]);
  const unknown = Object.keys(body).filter((k) => !allowed.has(k));
  if (unknown.length > 0) throw badRequest(`unknown member ${unknown[0]}`);
  const { repository, pullRequest, block, report, reportSource } = body;
  if (typeof repository !== 'string' || !REPOSITORY.test(repository)) {
    throw badRequest('repository must be owner/name');
  }
  if (typeof pullRequest !== 'number' || !PULL_REQUEST.test(String(pullRequest))) {
    throw badRequest('pullRequest must be a positive integer');
  }
  if ((block === undefined) === (report === undefined)) {
    throw badRequest('send exactly one of block and report');
  }
  if (
    reportSource !== undefined &&
    (typeof reportSource !== 'string' || reportSource.length === 0 || reportSource.length > 200)
  ) {
    throw badRequest('reportSource must be a string of 1 to 200 characters');
  }
  let text: string;
  if (report !== undefined) {
    if (typeof report !== 'string') throw badRequest('report must be a string');
    text = report;
  } else {
    try {
      text = reportTextOfBlock(block as JsonValue);
    } catch (e) {
      if (e instanceof CanonicalizationError) throw badRequest(`block: ${e.message}`);
      throw e;
    }
  }
  const sessionLogs = parseSessionLogs(body, recordFileName(repository, pullRequest));
  return {
    repository,
    pullRequest,
    report: {
      bytes: utf8.encode(text),
      source: {
        kind: 'api',
        locator: reportSource ?? `POST /v0.1/check#${report !== undefined ? 'report' : 'block'}`,
      },
    },
    reviewBlocks: report !== undefined,
    ...(sessionLogs === undefined ? {} : { sessionLogs }),
  };
}

// The key a request presents, and what it grants. A key that does not exist, or whose installation
// is being deleted, gets the one answer every unknown key gets, which says nothing about whether such
// a key could have worked. A key that exists but has expired (by the Worker's clock) says so.
export async function authenticate(request: Request, env: Env, now: Date): Promise<KeyGrant> {
  const key = presentedKey(request);
  const grant = key === null ? null : await installationForKey(env.DB, hashApiKey(key));
  if (grant === null) throw new HttpError(401, 'unauthorized', 'a valid API key is required');
  if (!keyLive(grant.expiresAt, now)) {
    throw new HttpError(
      401,
      'key_expired',
      'this API key has expired; write to team@barglabs.ai for another',
    );
  }
  return grant;
}

// A key bound to one repository is refused for any other, before GitHub is asked about it. On a paid
// plan the key works for every repository in the installation; on Free and during the trial it must
// name its one repository, and an unbound key (one issued before plans, on an installation that went
// back to Free) is refused with 402 until it has one. Its key row is left as it is.
export function requireRepository(grant: KeyGrant, repository: string, plan: EffectivePlan): void {
  if (plan === 'paid') return;
  if ((plan === 'free' || plan === 'trial') && grant.repository === null) {
    throw new HttpError(
      402,
      'repository_required_on_free',
      'on the Free plan and the trial an API key works for one repository, and this key names none',
    );
  }
  if (!keyCoversRepository(grant.repository, repository)) {
    throw new HttpError(
      403,
      'key_not_for_repository',
      `this API key does not work for ${repository}`,
    );
  }
}

// The status a pull request read that failed answers with: GitHub's own 403 or 404 when the
// installation cannot read it, 502 for anything else (GitHub erred, or answered in another shape).
function unreadableStatus(client: GitHubClient, repository: string, number: number): number {
  const error = client.sources.get(`GET /repos/${repository}/pulls/${number}`)?.error;
  return error === 'http_404' || error === 'http_403' ? Number(error.slice(5)) : 502;
}

export function recordFileName(repository: string, number: number): string {
  return `dunstan-${repository.replace('/', '-')}-${number}.json`;
}

// With session logs, `online` is the record's own re-run command and `sessionLogs` names, in order,
// the files to keep beside the record under those names for `dunstan rerun`.
export function rerunOf(
  file: string,
  sessionLogs?: { names: readonly string[]; online: string },
): Record<string, string | string[]> {
  return {
    file,
    save: `jq -j .record response.json > ${file} && jq -j .signature response.json > ${file}.sig`,
    offline: `dunstan verify ${file} --sig ${file}.sig --allowed-signers record-signers`,
    online: sessionLogs?.online ?? `dunstan rerun ${file}`,
    ...(sessionLogs === undefined ? {} : { sessionLogs: [...sessionLogs.names] }),
  };
}

// The re-run of a stored record (GET /v0.1/records/:id): a record with session logs names their
// files in its own online command, each after `--session-log` (they are plain file names, never
// quoted); any other record gets the re-run it always had.
export function rerunOfStored(
  file: string,
  predicate: { rerun?: { online?: unknown }; evidence?: { sessionLogs?: unknown } },
): Record<string, string | string[]> {
  const online = predicate.rerun?.online;
  if (!Array.isArray(predicate.evidence?.sessionLogs) || typeof online !== 'string') {
    return rerunOf(file);
  }
  const words = online.split(' ');
  const names = words.flatMap((w, i) => (words[i - 1] === '--session-log' ? [w] : []));
  return rerunOf(file, { names, online });
}

// The installation's way into one repository: the guarded transport and a token for that repository.
export interface Opened {
  transport: GuardedTransport;
  token: string;
  installation: Installation;
}

async function mint(
  env: Env,
  deps: Deps,
  installation: Installation,
  target: string | number,
  called: string,
  transport: GuardedTransport,
) {
  const token = await installationToken(
    transport,
    { appId: env.GITHUB_APP_ID, privateKey: env.GITHUB_APP_PRIVATE_KEY },
    installation.id,
    target,
    deps.now(),
  );
  if (!token.ok) {
    // 404 and 422: the repository is not in the installation; 401 and 403: the App or the
    // installation cannot be used.
    if (token.status === 404 || token.status === 422) {
      throw new HttpError(404, 'not_readable', `the installation cannot read ${called}`);
    }
    if (token.status === 401 || token.status === 403) {
      throw new HttpError(403, 'installation_unavailable', 'the installation cannot be used');
    }
    throw new HttpError(502, 'github_error', `GitHub answered ${token.status} for a token`);
  }
  return token;
}

// Mints an installation token for `repository`, which must belong to the installation's account.
export async function openRepository(
  env: Env,
  deps: Deps,
  installation: Installation,
  repository: string,
  transport = new GuardedTransport(deps.network, deps.sleep),
): Promise<Opened> {
  const [owner, name] = repository.split('/') as [string, string];
  // An installation token reads the installation's own account; another owner is not readable.
  if (owner.toLowerCase() !== installation.account.toLowerCase()) {
    throw new HttpError(404, 'not_readable', `the installation cannot read ${repository}`);
  }
  const { token } = await mint(env, deps, installation, name, repository, transport);
  return { transport, token, installation };
}

// The same for a repository known by its id, and the name GitHub has for it now, or `lastName` when its
// answer gives none. The caller compares the id of what it then reads.
export async function openRepositoryById(
  env: Env,
  deps: Deps,
  installation: Installation,
  repositoryId: number,
  lastName: string,
): Promise<Opened & { repository: string }> {
  const transport = new GuardedTransport(deps.network, deps.sleep);
  const minted = await mint(env, deps, installation, repositoryId, `${repositoryId}`, transport);
  const { token, repository = lastName } = minted;
  if (!REPOSITORY.test(repository)) {
    throw new HttpError(502, 'github_error', 'GitHub gave no name for the repository');
  }
  return { transport, token, installation, repository };
}

const AUTOMATIC_WAIT_MS = 5_000;

async function runCheck(
  env: Env,
  deps: Deps,
  opened: Opened,
  request: CheckRequest,
  automatic: boolean,
): Promise<DunstanRecord> {
  const { repository, pullRequest: number } = request;
  const { transport } = opened;
  const client = new GitHubClient({
    token: opened.token,
    fetch: transport.fetch,
    now: deps.now,
    sleep: transport.sleep,
    warn: () => {},
    maxArchiveBytes: WORKER_ARCHIVE_BYTES,
    maxEntryBytes: WORKER_ENTRY_BYTES,
    ...(automatic ? { maxWaitMs: AUTOMATIC_WAIT_MS } : {}),
  });
  const readers = deps.readers?.(client) ?? githubReaders(client);
  const signing = parseOpenSshPrivateKey(env.RECORD_SIGNING_KEY);
  let record: DunstanRecord;
  try {
    record = await checkPullRequest({
      readers,
      repository,
      number,
      report: async (_: PullRequestRead) => request.report,
      checker: deps.checker,
      recordFile: recordFileName(repository, number),
      ...(request.reviewBlocks ? { reviewBlocks: true } : {}),
      ...(request.sessionLogs === undefined
        ? {}
        : {
            sessionLogs: {
              entries: request.sessionLogs.entries,
              rerunArgs: request.sessionLogs.rerunArgs,
            },
          }),
      assurance: {
        status: 'signed',
        issuer: env.RECORD_SIGNER,
        keyFingerprint: await keyFingerprint(signing.publicKey),
      },
    });
  } catch (e) {
    if (e instanceof PullRequestUnreadable) {
      const status = unreadableStatus(client, repository, number);
      throw new HttpError(
        status,
        status === 502 ? 'github_error' : 'not_readable',
        status === 502
          ? `GitHub did not answer for ${repository}#${number}`
          : `the installation cannot read ${repository}#${number}`,
      );
    }
    // Moved while it was checked, and again when checked once more: no record, never a verdict.
    if (e instanceof PullRequestMoved) throw new HttpError(409, 'pull_request_moved', e.message);
    if (e instanceof RouteRefused) throw refused(transport);
    throw e;
  }
  // A refused route the reader recorded as unreadable is still a defect, not evidence.
  if (transport.refused.length > 0) throw refused(transport);
  return record;
}

function refused(transport: GuardedTransport): HttpError {
  return new HttpError(500, 'route_refused', `refused: ${transport.refused[0]}`);
}

// ---------------------------------------------------------------- selection and the Free cap

// The pull request as selection and the meter see it. An `operator` installation (made before plans)
// is not selected, and its check reads GitHub exactly as before: no read here, every source unread.
// Signal E reads the request's session logs, already read by the extractor in parseCheckRequest.
async function selectionOf(
  env: Env,
  opened: Opened,
  request: CheckRequest,
  plan: EffectivePlan,
): Promise<{ facts: PullRequestFacts | null; selection: Selection }> {
  if (plan === 'operator') {
    return { facts: null, selection: { signals: [], signalsRead: [], excluded: false } };
  }
  const read = await readPullRequest(
    opened.transport,
    opened.token,
    request.repository,
    request.pullRequest,
  );
  if (read.ok) {
    return {
      facts: read.facts,
      selection: selectPullRequest(
        read.facts,
        agentAccountsFor(env.AGENT_ACCOUNTS),
        request.sessionLogs?.entries,
      ),
    };
  }
  const where = `${request.repository}#${request.pullRequest}`;
  if (read.status === 404 || read.status === 403) {
    throw new HttpError(read.status, 'not_readable', `the installation cannot read ${where}`);
  }
  // Selection is the service's to enforce: with no answer it neither checks nor skips.
  throw new HttpError(
    503,
    'selection_unavailable',
    `GitHub did not answer for ${where}; try again`,
  );
}

function allowanceExhausted(counts: Admission, now: Date): HttpError {
  return new HttpError(402, 'allowance_exhausted', 'hosted check not run: allowance exhausted', {
    plan: 'free',
    limit: FREE_MONTHLY_LIMIT,
    used: counts.used,
    held: counts.held,
    billingMonth: billingMonth(now),
  });
}

function checkInProgress(): HttpError {
  return new HttpError(
    409,
    'check_in_progress',
    'another check holds the last free slot or this pull request; try again shortly',
  );
}

// Reads held pull requests' merge state from GitHub. True when a read
// failed for want of an answer; a pull request GitHub says the installation cannot read (404, 403,
// or a repository no longer in the installation) keeps its slot and is not a failure.
async function reconcile(env: Env, deps: Deps, opened: Opened, now: Date): Promise<boolean> {
  const { installation } = opened;
  const held = await nextToReconcile(env.DB, installation.id, now);
  const tokens = new Map<string, string | null>();
  let failed = false;
  for (const pr of held) {
    let token = tokens.get(pr.repository);
    if (token === undefined) {
      try {
        token = (await openRepository(env, deps, installation, pr.repository, opened.transport))
          .token;
      } catch (e) {
        if (!(e instanceof HttpError) || e.status >= 500) failed = true;
        token = null;
      }
      tokens.set(pr.repository, token);
    }
    if (token === null) continue;
    const read = await readPullRequest(opened.transport, token, pr.repository, pr.pull_number);
    if (!read.ok) {
      if (read.status !== 404 && read.status !== 403) failed = true;
      continue;
    }
    const { state, mergedAt, repositoryId = null } = read.facts;
    await recordMergeState(env.DB, installation.id, pr, repositoryId, state, mergedAt, now);
  }
  return failed;
}

// Admits a Free installation's check: a pull request that has had a claim checked
// already holds, or held, its slot and runs again without another; any other takes a work lease, if
// a slot is free, and gets its token back. Otherwise 402 when the month's allowance and held slots
// account for all 20, 409 when work leases do, and 503 when held pull requests could not be read.
async function admit(
  env: Env,
  deps: Deps,
  opened: Opened,
  repository: string,
  pullNumber: number,
): Promise<string | null> {
  const db = env.DB;
  const id = opened.installation.id;
  const now = deps.now();
  const existing = await ledgerRow(db, id, repository, pullNumber);
  if (existing?.has_checked_claim === 1) return null;
  const token = crypto.randomUUID();
  const attempt = async (): Promise<boolean> => {
    if (await acquireLease(db, id, repository, pullNumber, token, now)) return true;
    if (await liveLease(db, id, repository, pullNumber, now)) throw checkInProgress();
    return false;
  };
  if (await attempt()) return token;
  let counts = await admission(db, id, now);
  let failed = false;
  if (counts.used < FREE_MONTHLY_LIMIT && counts.used + counts.held >= FREE_MONTHLY_LIMIT) {
    failed = await reconcile(env, deps, opened, now);
    if (await attempt()) return token;
    counts = await admission(db, id, now);
  }
  if (counts.used + counts.held < FREE_MONTHLY_LIMIT) throw checkInProgress();
  if (failed) {
    throw new HttpError(
      503,
      'meter_reconciliation_unavailable',
      'the allowance could not be counted because GitHub did not answer; try again',
    );
  }
  throw allowanceExhausted(counts, now);
}

function skipped(reason: 'excluded' | 'no_selection_signal', selection: Selection): Response {
  return json({
    status: 'skipped',
    reason,
    signals: selection.signals,
    signalsRead: selection.signalsRead,
  });
}

export async function handleCheck(request: Request, env: Env, deps: Deps): Promise<Response> {
  const grant = await authenticate(request, env, deps.now());
  const { installation } = grant;
  // Read up to the limit with session logs; a body without them is held to MAX_REQUEST_BYTES as it
  // is parsed. Every session log refusal comes here, before GitHub is read.
  const parsed = parseCheckRequest(await readBody(request, MAX_REQUEST_WITH_SESSION_LOGS_BYTES));
  const plan = effectivePlan(grant.plan, grant.trialEndsAt, deps.now());
  requireRepository(grant, parsed.repository, plan);
  const opened = await openRepository(env, deps, installation, parsed.repository);

  // Selection first: an excluded or unselected pull request gets no record, no ledger row and no
  // slot, at the cap as below it, with 200 and no verdict.
  const { facts, selection } = await selectionOf(env, opened, parsed, plan);
  if (plan !== 'operator') {
    if (selection.excluded) return skipped('excluded', selection);
    if (selection.signals.length === 0) return skipped('no_selection_signal', selection);
  }
  return checkSelected(env, deps, opened, parsed, facts, selection, plan);
}

// Checks a pull request the caller has selected: takes a Free slot, runs the checker, writes the
// ledger, stores the signed record and answers it. handleCheck and the automatic check
// (automatic.ts) both end here, so the two make the same record under the same limits.
//
// `automatic`: a check nobody is waiting for. It does not sit out a limit, which would hold up the jobs
// behind it and outlast a Free slot's lease. With tries left it makes no record while GitHub's fault,
// and not its answer, is why something was not read: nobody is there to see such a record and check again.
export async function checkSelected(
  env: Env,
  deps: Deps,
  opened: Opened,
  parsed: CheckRequest,
  facts: PullRequestFacts | null,
  selection: Selection,
  plan: EffectivePlan,
  automatic?: { triesLeft: boolean },
): Promise<Response> {
  const { installation } = opened;
  const meterRepository = (facts?.repository ?? parsed.repository).toLowerCase();
  const repositoryId = facts?.repositoryId ?? null;
  // Before the slot: a change checked under an earlier name has one.
  if (repositoryId !== null) {
    await settleChange(env.DB, {
      installationId: installation.id,
      repositoryId,
      repository: meterRepository,
      pullNumber: parsed.pullRequest,
      mergedAt: facts?.mergedAt ?? null,
    });
  }
  const lease =
    plan === 'free' ? await admit(env, deps, opened, meterRepository, parsed.pullRequest) : null;

  let finalized = false;
  try {
    opened.transport.forgetFaults();
    const record = await runCheck(env, deps, opened, parsed, automatic !== undefined);
    if (automatic?.triesLeft && opened.transport.faults > 0) {
      throw new HttpError(503, 'evidence_unavailable', 'GitHub did not answer every read');
    }
    const bytes = serializeRecord(record);
    const signature = await signSsh(
      utf8.encode(bytes),
      parseOpenSshPrivateKey(env.RECORD_SIGNING_KEY),
      SIGNATURE_NAMESPACE,
    );
    const id = sha256Hex(utf8.encode(bytes));

    // The ledger is written before the record is stored or returned.
    // From the record, not the read before it: a change that merges while it is checked is checked again,
    // and the notice of that merge found no row to date.
    const mergedAt = facts === null ? null : record.predicate.evidence.pullRequest.mergedAt;
    const entry: LedgerEntry = {
      installationId: installation.id,
      repository: meterRepository,
      repositoryId,
      pullNumber: parsed.pullRequest,
      recordId: id,
      hasCheckedClaim: recordCheckedClaim(record),
      signals: selection.signals,
      signalsRead: selection.signalsRead,
      mergedAt,
      closedUnmerged: facts?.state === 'closed' && mergedAt === null,
    };
    if (lease !== null) {
      finalized = true;
      if (!(await finalizeLedger(env.DB, entry, lease, deps.now()))) {
        throw new HttpError(
          503,
          'check_lease_lost',
          'the check took longer than its slot is held; try again',
        );
      }
    } else if (!(await upsertLedger(env.DB, entry, deps.now()))) {
      throw new HttpError(403, 'installation_unavailable', 'the installation cannot be used');
    }

    let expiry: string | null = null;
    if (installation.retentionDays > 0) {
      // Uninstalled while the check ran: nothing is stored, and nothing is returned.
      if (!(await installationActive(env.DB, installation.id))) {
        throw new HttpError(403, 'installation_unavailable', 'the installation cannot be used');
      }
      // The stored object's `uploaded`, not a second clock reading: the expiry GET /v0.1/records/:id
      // answers for the same id (#215).
      const uploaded = await putRecord(env.RECORDS, installation.id, {
        id,
        record: bytes,
        signature,
      });
      expiry = expiresAt(uploaded, installation.retentionDays).toISOString();
    }
    return json({
      status: 'checked',
      verdict: record.predicate.verdict,
      // Every read is made with the installation's token. The table is the CLI's, unchanged.
      claimsTable: renderRecord(record, { hasToken: true, caller: 'cli' }),
      record: bytes,
      signature,
      rerun: rerunOf(
        recordFileName(parsed.repository, parsed.pullRequest),
        parsed.sessionLogs === undefined
          ? undefined
          : { names: parsed.sessionLogs.names, online: record.predicate.rerun.online },
      ),
      id: expiry === null ? null : id,
      expiresAt: expiry,
    });
  } finally {
    // A check that failed before its result entered the ledger gives its slot back.
    if (lease !== null && !finalized) {
      await releaseLease(env.DB, installation.id, meterRepository, parsed.pullRequest, lease);
    }
  }
}
