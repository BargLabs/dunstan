// What the claim meter counts as a record that checked a claim (docs/hosted.md, "What counts";
// the operator's ruling Q session-log-verdict-billable, 19 Dec 2026): a record with claim rows, and a
// record whose verdict came from session logs (DRAFT D.17.9) with at least one commit_produced or
// file_written observed claim. A record with no block and no logs, and one whose logs gave only
// command events, checked nothing and stays free. Selection signal E reads the same rule, and the
// last block below holds the two to it. Pure: no emulator, no network.

import { describe, expect, it } from 'vitest';
import type { Evidence, SessionLogEntry, SessionLogEvent } from '../../src/check/types.js';
import { buildRecord, type DunstanRecord, recordBlock } from '../../src/record/build.js';
import { RULES_ID } from '../../src/sessionlog/extract.js';
import { extractHandbackBlock } from '../../src/spec/extract.js';
import { recordCheckedClaim } from '../src/meter.js';
import { type PullRequestFacts, selectPullRequest } from '../src/selection.js';

const HEAD = 'a11ce5e0c0ffee00d00dfeed0000111122223333';
const REPO = 'example-org/example-repo';

function log(events: SessionLogEvent[], commits: string[]): SessionLogEntry {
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

const shell: SessionLogEvent = {
  eventId: 'c1',
  event: 'preToolUse',
  toolName: 'Shell',
  toolUseId: 's1',
  class: 'test',
  pattern: 'test.package-manager',
  completed: true,
};

const write: SessionLogEvent = {
  eventId: 'w1',
  event: 'postToolUse',
  toolName: 'Write',
  toolUseId: 'w1',
  paths: [{ repoPath: 'src/a.ts', hashGiven: false }],
  completed: true,
};

function record(report: string, sessionLogs?: SessionLogEntry[]): DunstanRecord {
  const evidence: Evidence = {
    pullRequest: {
      status: 'ok',
      number: 7,
      state: 'open',
      merged: false,
      mergedAt: null,
      headSha: HEAD,
      mergeSha: null,
      changedFiles: 1,
    },
    files: { status: 'ok', complete: true, entries: [{ path: 'src/a.ts', status: 'modified' }] },
    sources: [],
    ...(sessionLogs === undefined ? {} : { sessionLogs }),
  };
  return buildRecord({
    checker: { name: 'dunstan', version: '0.0.0', digest: { sha256: 'a'.repeat(64) } },
    report: { sha256: '0'.repeat(64), source: { kind: 'api', locator: 'test' } },
    block: recordBlock(extractHandbackBlock(report)),
    repository: REPO,
    evidence,
    rerun: { offline: 'dunstan verify r.json', online: 'dunstan rerun r.json' },
  });
}

const BLOCK = `Done.\n\n\`\`\`dunstan-handback\n${JSON.stringify({ dunstan: '0.1', headCommit: HEAD, filesChanged: ['src/a.ts'] })}\n\`\`\`\n`;
const NO_BLOCK = 'Done, all tests pass.';

describe('recordCheckedClaim', () => {
  it('a block with claims: checked a claim', () => {
    const r = record(BLOCK);
    expect(r.predicate.claims.length).toBeGreaterThan(0);
    expect(recordCheckedClaim(r)).toBe(true);
  });

  it('no block and no logs: checked nothing', () => {
    const r = record(NO_BLOCK);
    expect(r.predicate.claims).toEqual([]);
    expect(recordCheckedClaim(r)).toBe(false);
  });

  it('no block, the verdict from logs with a commit: checked a claim', () => {
    const r = record(NO_BLOCK, [log([], [HEAD])]);
    expect(r.predicate.verdict).toBe('pass');
    expect(recordCheckedClaim(r)).toBe(true);
  });

  it('no block, the verdict from logs with commands only: checked nothing', () => {
    const r = record(NO_BLOCK, [log([shell], [])]);
    expect(r.predicate.verdict).toBe('unverifiable');
    expect(r.predicate.observedClaims?.map((c) => c.kind)).toEqual(['command_run']);
    expect(recordCheckedClaim(r)).toBe(false);
  });

  it('no block, a log of a harness with no adapter: checked nothing', () => {
    const r = record(NO_BLOCK, [{ ...log([], []), adapter: null }]);
    expect(recordCheckedClaim(r)).toBe(false);
  });

  it('no block, the verdict from logs with a written file only: checked a claim', () => {
    const r = record(NO_BLOCK, [log([write], [])]);
    expect(r.predicate.observedClaims?.map((c) => c.kind)).toEqual(['file_written']);
    expect(recordCheckedClaim(r)).toBe(true);
  });
});

// Selection signal E and the meter read "shows work" by one function (showsWork,
// src/sessionlog/observed.ts): a pull request E selects, with no block, is a pull request whose
// record checked a claim, and one E leaves out would have checked nothing.
describe('signal E and the meter use one rule', () => {
  const pr: PullRequestFacts = {
    repository: REPO,
    author: 'octocat',
    body: null,
    labels: [],
    state: 'open',
    mergedAt: null,
  };
  const cases: [string, SessionLogEntry[]][] = [
    ['a commit', [log([], [HEAD])]],
    ['a commit not in the pull request', [log([], ['b'.repeat(40)])]],
    ['a commit in another form', [log([], ['c'.repeat(64)])]],
    ['a written file', [log([write], [])]],
    ['a write that never completed', [log([{ ...write, completed: false }], [])]],
    [
      'a write outside the repository',
      [log([{ ...write, paths: [{ repoPath: null, hashGiven: false }] }], [])],
    ],
    ['commands only', [log([shell], [])]],
    ['nothing', [log([], [])]],
    ['two logs, one with commands, one with a file', [log([shell], []), log([write], [])]],
    ['two logs, both with commands only', [log([shell], []), log([shell], [])]],
  ];
  it.each(cases)('%s: E matches exactly when the record checked a claim', (_, logs) => {
    const selected = selectPullRequest(pr, null, logs).signals.includes('session_log');
    expect(selected).toBe(recordCheckedClaim(record(NO_BLOCK, logs)));
  });
});
