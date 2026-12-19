// Observed claims (DRAFT 0.2.0, spec D.17.4): each kind's check, with each of its reasons. The
// verdict is `pass` or `unverifiable`, and `fail` only for a 40-hex commit a log names that a fully
// read commit list lacks (D.17.9): a log is a statement about the session, not about the pull
// request, but a commit it says the session produced is one the pull request must hold.

import { describe, expect, it } from 'vitest';
import type { Evidence, ObservedClaim, SessionLogEntry, SessionLogEvent } from '../check/types.js';
import { RULES_ID } from './extract.js';
import { observedClaims, sessionLogNeedsCommits } from './observed.js';

const HEAD = 'a11ce5e0c0ffee00d00dfeed0000111122223333';
const OTHER = 'b0b0b0b0c0ffee00d00dfeed0000111122223333';

function entry(events: SessionLogEvent[], commits: (string | null)[] = []): SessionLogEntry {
  return {
    sessionId: 'session-1',
    parentSessionId: null,
    sha256: '0'.repeat(64),
    provider: { harness: 'cursor', agent: null, models: [] },
    adapter: { name: 'cursor', version: '0.1.0' },
    rules: RULES_ID,
    events,
    commits,
    counts: {
      events: {},
      unmappedPaths: 0,
      unclassifiedCommands: 0,
      unsupportedEvents: 0,
      notCompletedWrites: 0,
    },
  };
}

const write = (eventId: string, repoPath: string | null, completed = true): SessionLogEvent => ({
  eventId,
  event: completed ? 'postToolUse' : 'preToolUse',
  toolName: 'Write',
  toolUseId: `t-${eventId}`,
  paths: [{ repoPath, hashGiven: false }],
  completed,
});

const shell = (eventId: string, cls: 'test' | 'unclassified'): SessionLogEvent => ({
  eventId,
  event: 'preToolUse',
  toolName: 'Shell',
  toolUseId: `s-${eventId}`,
  class: cls,
  ...(cls === 'test' ? { pattern: 'test.package-manager' } : {}),
  completed: true,
});

function evidence(extra: Partial<Evidence> = {}): Evidence {
  return {
    pullRequest: {
      status: 'ok',
      number: 7,
      state: 'open',
      merged: false,
      mergedAt: null,
      headSha: HEAD,
      mergeSha: null,
      changedFiles: 2,
    },
    files: {
      status: 'ok',
      complete: true,
      entries: [
        { path: 'src/a.ts', status: 'modified' },
        { path: 'src/new.ts', status: 'renamed', previousPath: 'src/old.ts' },
      ],
    },
    sources: [],
    ...extra,
  };
}

const one = (e: Evidence): ObservedClaim => {
  const claims = observedClaims(e);
  expect(claims).toHaveLength(1);
  return claims[0] as ObservedClaim;
};

describe('commit_produced', () => {
  const withCommit = (commit: string | null, extra: Partial<Evidence> = {}) =>
    evidence({ sessionLogs: [entry([], [commit])], ...extra });

  it('passes on the head', () => {
    expect(one(withCommit(HEAD))).toEqual({
      id: 'commit_produced:/sessionLogs/0/commits/0',
      kind: 'commit_produced',
      sessionId: 'session-1',
      eventId: null,
      value: HEAD,
      verdict: 'pass',
    });
  });

  it("passes on one of the pull request's commits", () => {
    const commits = {
      status: 'ok' as const,
      baseRef: 'main',
      defaultBranch: 'main',
      commits: [OTHER, HEAD],
    };
    expect(one(withCommit(OTHER, { pullRequestCommits: commits })).verdict).toBe('pass');
  });

  it("fails, commit_not_in_pull_request, when it is not one of the pull request's commits, read in full", () => {
    const commits = {
      status: 'ok' as const,
      baseRef: 'main',
      defaultBranch: 'main',
      commits: [HEAD],
    };
    expect(one(withCommit(OTHER, { pullRequestCommits: commits }))).toMatchObject({
      verdict: 'fail',
      reason: 'commit_not_in_pull_request',
    });
  });

  it('is unverifiable with the unreadable reason when the commit read failed', () => {
    expect(
      one(
        withCommit(OTHER, {
          pullRequestCommits: { status: 'unreadable', source: 'pull_request_commits' },
        }),
      ),
    ).toMatchObject({ verdict: 'unverifiable', reason: 'source_unreadable:pull_request_commits' });
  });

  it('is unverifiable, evidence_field_unpopulated:pullRequestCommits, when the commits were not read', () => {
    expect(one(withCommit(OTHER))).toMatchObject({
      verdict: 'unverifiable',
      reason: 'evidence_field_unpopulated:pullRequestCommits',
    });
  });

  it('is unverifiable, commit_format_differs, for 64 hex and for any other form', () => {
    expect(one(withCommit('c'.repeat(64)))).toMatchObject({
      verdict: 'unverifiable',
      reason: 'commit_format_differs',
      value: 'c'.repeat(64),
    });
    expect(one(withCommit(null))).toMatchObject({
      verdict: 'unverifiable',
      reason: 'commit_format_differs',
      value: null,
    });
  });

  it('a read of the commits is needed only for a 40-hex commit that is not the head', () => {
    expect(sessionLogNeedsCommits([entry([], [HEAD, 'c'.repeat(64), null])], HEAD)).toBe(false);
    expect(sessionLogNeedsCommits([entry([], [OTHER])], HEAD)).toBe(true);
    expect(sessionLogNeedsCommits([], HEAD)).toBe(false);
  });
});

describe('file_written', () => {
  const withWrite = (event: SessionLogEvent, extra: Partial<Evidence> = {}) =>
    evidence({ sessionLogs: [entry([event])], ...extra });

  it('passes when the mapped path is a changed file', () => {
    expect(one(withWrite(write('e1', 'src/a.ts')))).toEqual({
      id: 'file_written:/sessionLogs/0/events/0/paths/0',
      kind: 'file_written',
      sessionId: 'session-1',
      eventId: 'e1',
      value: 'src/a.ts',
      verdict: 'pass',
    });
  });

  it('passes on either path of a rename', () => {
    expect(one(withWrite(write('e1', 'src/new.ts'))).verdict).toBe('pass');
    expect(one(withWrite(write('e1', 'src/old.ts'))).verdict).toBe('pass');
  });

  it('is unverifiable, path_not_in_pull_request, when it is not', () => {
    expect(one(withWrite(write('e1', 'docs/notes.md')))).toMatchObject({
      verdict: 'unverifiable',
      reason: 'path_not_in_pull_request',
    });
  });

  it('is unverifiable, write_not_completed, when the write never completed, in the pull request or not', () => {
    expect(one(withWrite(write('e1', 'src/a.ts', false)))).toMatchObject({
      verdict: 'unverifiable',
      reason: 'write_not_completed',
    });
  });

  it('is unverifiable, path_unmapped, for a path the root does not map', () => {
    expect(one(withWrite(write('e1', null)))).toMatchObject({
      verdict: 'unverifiable',
      reason: 'path_unmapped',
      value: null,
    });
  });

  it('is unverifiable, file_list_truncated, for a path missing from an incomplete list', () => {
    const files = { status: 'ok' as const, complete: false, entries: [] };
    expect(one(withWrite(write('e1', 'src/z.ts'), { files }))).toMatchObject({
      verdict: 'unverifiable',
      reason: 'file_list_truncated',
    });
  });

  it('is unverifiable with the read status when the file list is unread or absent', () => {
    expect(
      one(
        withWrite(write('e1', 'src/a.ts'), {
          files: { status: 'unreadable', source: 'pull_request_files' },
        }),
      ),
    ).toMatchObject({ verdict: 'unverifiable', reason: 'source_unreadable:pull_request_files' });
    const absent = withWrite(write('e1', 'src/a.ts'));
    delete absent.files;
    expect(one(absent)).toMatchObject({
      verdict: 'unverifiable',
      reason: 'evidence_field_unpopulated:files',
    });
  });

  it('gives one claim per path of an event', () => {
    const event: SessionLogEvent = {
      ...write('e1', 'src/a.ts'),
      paths: [
        { repoPath: 'src/a.ts', hashGiven: true },
        { repoPath: 'docs/x.md', hashGiven: false },
      ],
    };
    expect(observedClaims(withWrite(event)).map((c) => [c.id, c.verdict])).toEqual([
      ['file_written:/sessionLogs/0/events/0/paths/0', 'pass'],
      ['file_written:/sessionLogs/0/events/0/paths/1', 'unverifiable'],
    ]);
  });
});

describe('command_run', () => {
  it('is always unverifiable: command_local_only when classified, command_unclassified otherwise', () => {
    const claims = observedClaims(
      evidence({ sessionLogs: [entry([shell('c1', 'test'), shell('c2', 'unclassified')])] }),
    );
    expect(claims).toEqual([
      {
        id: 'command_run:/sessionLogs/0/events/0',
        kind: 'command_run',
        sessionId: 'session-1',
        eventId: 'c1',
        value: 'test',
        verdict: 'unverifiable',
        reason: 'command_local_only',
      },
      {
        id: 'command_run:/sessionLogs/0/events/1',
        kind: 'command_run',
        sessionId: 'session-1',
        eventId: 'c2',
        value: 'unclassified',
        verdict: 'unverifiable',
        reason: 'command_unclassified',
      },
    ]);
  });
});

describe('the order, and no fail where every commit is in the pull request', () => {
  it('in log order, then timeline order, each log its commits after its events', () => {
    const second = { ...entry([write('x1', 'src/a.ts')], [HEAD]), sessionId: 'session-2' };
    const claims = observedClaims(
      evidence({
        sessionLogs: [entry([shell('c1', 'test'), write('e2', 'nope.md')], [HEAD]), second],
      }),
    );
    expect(claims.map((c) => c.id)).toEqual([
      'command_run:/sessionLogs/0/events/0',
      'file_written:/sessionLogs/0/events/1/paths/0',
      'commit_produced:/sessionLogs/0/commits/0',
      'file_written:/sessionLogs/1/events/0/paths/0',
      'commit_produced:/sessionLogs/1/commits/0',
    ]);
    expect(claims.map((c) => c.sessionId)).toEqual([
      'session-1',
      'session-1',
      'session-1',
      'session-2',
      'session-2',
    ]);
    expect(claims.some((c) => (c.verdict as string) === 'fail')).toBe(false);
  });

  it('no session logs, no observed claims', () => {
    expect(observedClaims(evidence())).toEqual([]);
  });
});
