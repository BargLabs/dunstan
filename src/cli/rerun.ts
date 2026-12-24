// dunstan rerun: online. Re-reads the sources for the same subject and the recorded block (the report
// is not re-read: the recorded block is the claim), writes the new record to a new file, and reports
// evidence_changed with the evidence fields that moved (spec section 12).

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { SessionLogEntry } from '../check/types.js';
import { GitHubClient, GitLabClient } from '../evidence/http.js';
import {
  atOnePullRequest,
  type EvidenceReaders,
  githubReaders,
  gitlabReaders,
} from '../pipeline/check-pull-request.js';
import {
  buildRecord,
  type DunstanRecord,
  rerunCommands,
  serializeRecord,
} from '../record/build.js';
import { checkerIdentity } from '../record/checker.js';
import { isGitlabRecord } from '../record/verify.js';
import { sessionLogNeedsCommits } from '../sessionlog/observed.js';
import { DRAFT_PREDICATE_TYPE } from '../spec/constants.js';
import { escapePointerToken, type JsonValue, parseStrictJson } from '../spec/json.js';
import { withoutSources } from '../spec/record.js';
import { validateDraftRecord, validateGitlabRecord, validateRecord } from '../spec/schema.js';
import { parseCheckRunIds } from './check.js';
import { type CliIo, exitFor, renderRecord, UsageError } from './output.js';
import { type SessionLogsOption, sessionLogsOption } from './session-logs.js';

// JSON Pointers to every leaf at which `a` and `b` differ.
export function diffPointers(a: unknown, b: unknown, pointer = ''): string[] {
  const isObject = (v: unknown) => v !== null && typeof v === 'object';
  if (Array.isArray(a) && Array.isArray(b)) {
    const out: string[] = [];
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      out.push(...diffPointers(a[i], b[i], `${pointer}/${i}`));
    }
    return out;
  }
  if (isObject(a) && isObject(b) && !Array.isArray(a) && !Array.isArray(b)) {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(ao), ...Object.keys(bo)])].sort();
    return keys.flatMap((k) => diffPointers(ao[k], bo[k], `${pointer}/${escapePointerToken(k)}`));
  }
  return JSON.stringify(a) === JSON.stringify(b) ? [] : [pointer === '' ? '/' : pointer];
}

// A DRAFT record that holds session logs (D.17.5): the one DRAFT record this command re-runs. Any
// other DRAFT record is refused, as before, by the 0.1 schema.
function sessionLogRecord(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  const record = value as { predicateType?: unknown; predicate?: { evidence?: unknown } };
  const evidence = record.predicate?.evidence;
  return (
    record.predicateType === DRAFT_PREDICATE_TYPE &&
    evidence !== null &&
    typeof evidence === 'object' &&
    Array.isArray((evidence as { sessionLogs?: unknown }).sessionLogs)
  );
}

// D.17.5: the re-run needs the same log files, in the order the record holds them, each with the
// bytes the record's sha256 names; a log whose bytes differ is refused, naming its session. A record
// without session logs takes none. Reader claims and advisories are read from a report or a reader
// the record does not hold, so a record with them is not re-run.
function rerunSessionLogs(
  old: DunstanRecord['predicate'],
  files: string[] | undefined,
  root: string | undefined,
): SessionLogsOption | undefined {
  const recorded = old.evidence.sessionLogs;
  if (recorded === undefined) {
    if (files !== undefined || root !== undefined) {
      throw new UsageError('the record holds no session logs: rerun it without --session-log');
    }
    return undefined;
  }
  if (old.readerClaims !== undefined || old.advisory !== undefined) {
    throw new UsageError(
      'a DRAFT record with reader claims or advisories is not re-run online (spec D.8)',
    );
  }
  const given = sessionLogsOption(files, root);
  if (given === undefined || given.entries.length !== recorded.length) {
    throw new UsageError(
      `the record holds ${recorded.length} session log(s): give each with --session-log, in the order its rerun.online names them`,
    );
  }
  given.entries.forEach((entry, i) => {
    const want = recorded[i] as SessionLogEntry;
    if (entry.sha256 !== want.sha256) {
      throw new UsageError(
        `--session-log ${given.files[i]}: its bytes differ from those the record holds for session ${want.sessionId} (sha256 ${want.sha256})`,
      );
    }
  });
  return given;
}

function defaultOut(path: string): string {
  return path.endsWith('.json') ? `${path.slice(0, -5)}.rerun.json` : `${path}.rerun.json`;
}

export async function rerun(args: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      'exclude-check-run': { type: 'string', multiple: true },
      'session-log': { type: 'string', multiple: true },
      'session-log-root': { type: 'string' },
    },
  });
  if (positionals.length !== 1) throw new UsageError('dunstan rerun <record.json> [--out <path>]');
  const path = positionals[0] as string;
  const out = values.out ?? defaultOut(path);
  if (resolve(out) === resolve(path))
    throw new UsageError('rerun never overwrites the record it re-runs');

  const value = parseStrictJson(readFileSync(path, 'utf8'));
  // A GitLab record (GitLab profile 0.1) validates against its own schema; a DRAFT record with
  // session logs (D.17.5) against the DRAFT schema; every other record against 0.1's, as before.
  const gitlab = isGitlabRecord(value);
  const withLogs = sessionLogRecord(value);
  const errors = gitlab
    ? validateGitlabRecord(value)
    : withLogs
      ? validateDraftRecord(value)
      : validateRecord(value);
  if (errors.length > 0) {
    throw new UsageError(
      `${path} is not a valid record: ${errors[0]?.pointer} ${errors[0]?.message}`,
    );
  }
  const old = (value as unknown as DunstanRecord).predicate;
  const forge = old.subject.forge;
  if (gitlab && values['exclude-check-run'] !== undefined) {
    throw new UsageError('a GitLab record is re-run without --exclude-check-run');
  }
  const sessionLogs = rerunSessionLogs(old, values['session-log'], values['session-log-root']);

  const warn = (message: string) => io.err(`dunstan: ${message}\n`);
  const fetchOption = io.fetch === undefined ? {} : { fetch: io.fetch };
  let client: GitHubClient | GitLabClient;
  let readers: EvidenceReaders;
  if (forge === undefined) {
    const github = new GitHubClient({ token: io.env.GITHUB_TOKEN, ...fetchOption, warn });
    client = github;
    readers = githubReaders(github);
  } else {
    const gitlabClient = new GitLabClient({
      host: forge.host,
      token: io.env.GITLAB_TOKEN,
      ...fetchOption,
      warn,
    });
    client = gitlabClient;
    readers = gitlabReaders(gitlabClient);
  }
  // The run the original checker executed in is still its own run; it stays excluded.
  const oldExcluded =
    old.evidence.checkRuns?.status === 'ok' ? old.evidence.checkRuns.excludedIds : [];
  const excluded = [...oldExcluded, ...parseCheckRunIds(values['exclude-check-run'])];
  // Read at one pull request, as `dunstan check` reads: once more if it moved, never across a move.
  const evidence = await atOnePullRequest(
    readers,
    old.subject.repository,
    old.subject.pullRequest,
    undefined,
    (pr) =>
      readers.evidence({
        repository: old.subject.repository,
        pullRequest: pr,
        block: old.block.status === 'found' ? old.block.value : null,
        excludedCheckRunIds: excluded,
        // A DRAFT record with session logs re-reads the DRAFT evidence it holds, as it was asked for.
        ...(old.evidence.baseline === undefined ? {} : { baseTests: true }),
        ...(old.evidence.trailers === undefined ? {} : { trailers: true }),
        ...(sessionLogs !== undefined &&
        sessionLogNeedsCommits(sessionLogs.entries, pr.evidence.headSha)
          ? { pullRequestCommits: true }
          : {}),
        ...(sessionLogs === undefined ? {} : { sessionLogs: true }),
      }),
  );
  if (old.evidence.testPaths !== undefined) {
    evidence.testPaths = { patterns: [...old.evidence.testPaths.patterns] };
  }
  if (sessionLogs !== undefined) evidence.sessionLogs = sessionLogs.entries;
  const record = buildRecord({
    checker: checkerIdentity(io.artifact),
    report: old.report,
    block: old.block,
    repository: old.subject.repository,
    evidence,
    rerun: rerunCommands(basename(out), sessionLogs?.rerunArgs ?? []),
    ...(forge === undefined ? {} : { forge }),
  });

  if (existsSync(out)) io.err(`dunstan: replacing ${out}\n`);
  writeFileSync(out, serializeRecord(record));

  const p = record.predicate;
  if (p.digests.evidence !== old.digests.evidence) {
    const fields = diffPointers(
      withoutSources(old.evidence as unknown as JsonValue),
      withoutSources(evidence as unknown as JsonValue),
    );
    io.out(`evidence_changed: ${fields.length} field(s)\n`);
    for (const field of fields) io.out(`  /evidence${field}\n`);
    io.out(`verdict: ${old.verdict} -> ${p.verdict}\n\n`);
  } else {
    io.out(`evidence unchanged (digest ${p.digests.evidence})\n\n`);
  }
  io.out(renderRecord(record, { hasToken: client.hasToken, caller: 'cli' }));
  io.out(`record: ${out} (the original ${path} is unchanged)\n`);
  return exitFor(p.verdict);
}
