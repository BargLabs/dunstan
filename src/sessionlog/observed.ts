// Observed claims (DRAFT 0.2.0, spec D.17.4): what a session log says the session did, each checked
// against the record. The verdict is `pass` or `unverifiable`: a log is a statement about the
// session, not about the pull request, so a path's absence from the pull request does not contradict
// it. The one `fail` is a 40-hex commit the log says the session produced that the pull request's
// commit list, read in full, lacks (D.17.9, the operator's ruling of 2026-12-19). Observed claims
// never enter `predicate.claims`, and enter `predicate.verdict` only through `sessionLogVerdict`
// (src/sessionlog/verdict.ts), when the block is missing.
//
// A pure function of `evidence.sessionLogs` and the rest of the evidence, so offline verify
// recomputes them from the record alone, without the log.

import type {
  Evidence,
  ObservedClaim,
  ObservedKind,
  SessionLogEntry,
  SessionLogEvent,
} from '../check/types.js';
import { sha256Canonical } from '../spec/jcs.js';
import type { JsonValue } from '../spec/json.js';

const SHA1 = /^[0-9a-f]{40}$/;

type Decided = { verdict: 'pass' } | { verdict: 'fail' | 'unverifiable'; reason: string };
const pass: Decided = { verdict: 'pass' };
const unverifiable = (reason: string): Decided => ({ verdict: 'unverifiable', reason });
const fail = (reason: string): Decided => ({ verdict: 'fail', reason });

// Whether a 40-hex commit a log names needs the pull request's commits read: one that is the head
// passes on the head alone.
export function sessionLogNeedsCommits(
  entries: readonly SessionLogEntry[],
  headSha: string,
): boolean {
  return entries.some((e) => e.commits.some((c) => c !== null && SHA1.test(c) && c !== headSha));
}

function commitProduced(value: string | null, evidence: Evidence): Decided {
  if (value === null || !SHA1.test(value)) return unverifiable('commit_format_differs');
  if (value === evidence.pullRequest.headSha) return pass;
  const commits = evidence.pullRequestCommits;
  if (commits === undefined) return unverifiable('evidence_field_unpopulated:pullRequestCommits');
  if (commits.status === 'unreadable') return unverifiable(`source_unreadable:${commits.source}`);
  if (commits.status === 'unpopulated') {
    return unverifiable(`evidence_field_unpopulated:${commits.field}`);
  }
  // Read, and read in full: a list shorter than the count GitHub gives is recorded unreadable
  // (section 7.4), so a commit missing from it is missing from the pull request.
  return commits.commits.includes(value) ? pass : fail('commit_not_in_pull_request');
}

function fileWritten(event: SessionLogEvent, repoPath: string | null, evidence: Evidence): Decided {
  if (!event.completed) return unverifiable('write_not_completed');
  if (repoPath === null) return unverifiable('path_unmapped');
  const files = evidence.files;
  if (files === undefined) return unverifiable('evidence_field_unpopulated:files');
  if (files.status === 'unreadable') return unverifiable(`source_unreadable:${files.source}`);
  if (files.status === 'unpopulated')
    return unverifiable(`evidence_field_unpopulated:${files.field}`);
  if (files.entries.some((f) => f.path === repoPath || f.previousPath === repoPath)) return pass;
  return files.complete
    ? unverifiable('path_not_in_pull_request')
    : unverifiable('file_list_truncated');
}

// A command run on the agent's machine has no counterpart in the record; CI's check runs are
// section 7.5's.
function commandRun(event: SessionLogEvent): Decided {
  return unverifiable(
    event.class === 'unclassified' ? 'command_unclassified' : 'command_local_only',
  );
}

// An observed claim before the record decides it: what the log says, which needs no evidence.
export type ObservedClaimShape = Omit<ObservedClaim, 'verdict' | 'reason'>;

type Pending = { claim: ObservedClaimShape; decide: (evidence: Evidence) => Decided };

// In log order, then timeline order; each log's commits after its events.
function pendingClaims(entries: readonly SessionLogEntry[]): Pending[] {
  const out: Pending[] = [];
  entries.forEach((log, i) => {
    const { sessionId } = log;
    log.events.forEach((event, j) => {
      const at = `/sessionLogs/${i}/events/${j}`;
      if (event.paths !== undefined) {
        event.paths.forEach((p, k) => {
          out.push({
            claim: {
              id: `file_written:${at}/paths/${k}`,
              kind: 'file_written',
              sessionId,
              eventId: event.eventId,
              value: p.repoPath,
            },
            decide: (evidence) => fileWritten(event, p.repoPath, evidence),
          });
        });
      } else if (event.class !== undefined) {
        out.push({
          claim: {
            id: `command_run:${at}`,
            kind: 'command_run',
            sessionId,
            eventId: event.eventId,
            value: event.class,
          },
          decide: () => commandRun(event),
        });
      }
    });
    log.commits.forEach((commit, k) => {
      out.push({
        claim: {
          id: `commit_produced:/sessionLogs/${i}/commits/${k}`,
          kind: 'commit_produced',
          sessionId,
          eventId: null,
          value: commit,
        },
        decide: (evidence) => commitProduced(commit, evidence),
      });
    });
  });
  return out;
}

// The observed claims the logs give, undecided: the same claims, in the same order, as
// observedClaims gives for evidence holding these logs.
export function observedClaimShapes(entries: readonly SessionLogEntry[]): ObservedClaimShape[] {
  return pendingClaims(entries).map((p) => p.claim);
}

export function observedClaims(evidence: Evidence): ObservedClaim[] {
  return pendingClaims(evidence.sessionLogs ?? []).map(({ claim, decide }): ObservedClaim => {
    const decided = decide(evidence);
    return decided.verdict === 'pass'
      ? { ...claim, verdict: 'pass' }
      : { ...claim, verdict: decided.verdict, reason: decided.reason };
  });
}

// Whether session logs show work: at least one `commit_produced` or `file_written` observed claim,
// whatever its verdict; `command_run` claims never do. The one rule for both readers of it in the
// hosted tier: the claim meter's "checked a claim" for a verdict from logs (hosted/src/meter.ts) and
// selection signal E, `session_log` (hosted/src/selection.ts).
export function showsWork(claims: readonly { readonly kind: ObservedKind }[]): boolean {
  return claims.some((c) => c.kind === 'commit_produced' || c.kind === 'file_written');
}

export function observedClaimsDigest(claims: readonly ObservedClaim[]): string {
  return sha256Canonical(claims as unknown as JsonValue);
}
