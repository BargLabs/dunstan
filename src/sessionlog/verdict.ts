// A pull request with session logs and no block (DRAFT 0.2.0, spec D.17.9, the operator's ruling of
// 2026-12-19): the verdict comes from the logs. A block and a log are both the agent's own claims,
// checked against the repository, so a report with logs and no block is decided by what the logs
// say the session committed.
//
// Only when the block is missing and at least one log was read by an adapter. Otherwise there is no
// member, and the record is as it was: a record with a block keeps the block's verdict, a record
// whose logs no adapter read stays `block_missing`.
//
// The rule, in this order, over the `commit_produced` and `file_written` claims of the logs an
// adapter read:
//   1. any `commit_produced` is `fail`: `fail`, reasons `commit_not_in_pull_request`;
//   2. the head is among the logs' 40-hex commits, and at least one such claim is `pass`: `pass`;
//   3. otherwise `unverifiable`, with `head_not_in_session_logs` when the head is not among the
//      logs' 40-hex commits, and each reason of an `unverifiable` `commit_produced` claim.
// `command_run` claims never enter it, and a `file_written` claim never adds a reason.
//
// A pure function of the recorded block status, evidence and observed claims, so offline verify
// recomputes it from the record alone.

import type { Evidence, ObservedClaim, SessionLogVerdict } from '../check/types.js';
import { sha256Canonical } from '../spec/jcs.js';
import type { JsonValue } from '../spec/json.js';

const SHA1 = /^[0-9a-f]{40}$/;

export const HEAD_NOT_IN_SESSION_LOGS = 'head_not_in_session_logs';

const codeUnitOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// The log index an observed claim's id points into: `<kind>:/sessionLogs/<i>/...`.
function logIndex(claim: ObservedClaim): number {
  const match = /:\/sessionLogs\/([0-9]+)\//.exec(claim.id);
  return match === null ? -1 : Number(match[1]);
}

// The logs an adapter read, by index.
function readLogs(evidence: Evidence): Set<number> {
  const read = new Set<number>();
  (evidence.sessionLogs ?? []).forEach((log, i) => {
    if (log.adapter !== null) read.add(i);
  });
  return read;
}

// Whether the record is in D.17.9's scope: no block, and at least one log an adapter read.
export function inSessionLogVerdictScope(blockStatus: string, evidence: Evidence): boolean {
  return blockStatus === 'missing' && readLogs(evidence).size > 0;
}

export function sessionLogVerdict(
  blockStatus: string,
  evidence: Evidence,
  observed: readonly ObservedClaim[],
): SessionLogVerdict | undefined {
  if (!inSessionLogVerdictScope(blockStatus, evidence)) return undefined;
  const read = readLogs(evidence);
  const deciding = observed.filter(
    (c) => (c.kind === 'commit_produced' || c.kind === 'file_written') && read.has(logIndex(c)),
  );
  const commitClaims = deciding.filter((c) => c.kind === 'commit_produced');

  if (commitClaims.some((c) => c.verdict === 'fail')) {
    return { verdict: 'fail', reasons: ['commit_not_in_pull_request'] };
  }

  const head = evidence.pullRequest.headSha;
  const logCommits = (evidence.sessionLogs ?? [])
    .filter((_, i) => read.has(i))
    .flatMap((log) => log.commits.filter((c): c is string => c !== null && SHA1.test(c)));
  const headNamed = logCommits.includes(head);
  if (headNamed && deciding.some((c) => c.verdict === 'pass')) {
    return { verdict: 'pass', reasons: [] };
  }

  const reasons = new Set<string>();
  if (!headNamed) reasons.add(HEAD_NOT_IN_SESSION_LOGS);
  for (const c of commitClaims) {
    if (c.verdict === 'unverifiable' && c.reason !== undefined) reasons.add(c.reason);
  }
  return { verdict: 'unverifiable', reasons: [...reasons].sort(codeUnitOrder) };
}

export function sessionLogVerdictDigest(value: SessionLogVerdict): string {
  return sha256Canonical(value as unknown as JsonValue);
}

// How many logs an adapter read: the logs a session-log verdict came from.
export function sessionLogsRead(evidence: Evidence): number {
  return readLogs(evidence).size;
}
