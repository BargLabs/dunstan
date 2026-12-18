// Comparing a block with session logs (DRAFT 0.2.0, spec D.17.8), on hand-made evidence: a file list
// that was not read, and which `tests` entries ask for a test command in the logs. The CLI cases are
// in src/cli/session-log-compare.test.ts.

import { describe, expect, it } from 'vitest';
import type {
  Block,
  Evidence,
  FilesEvidence,
  SessionLogEntry,
  SessionLogEvent,
  TestRun,
} from '../check/types.js';
import { sourceComparison } from './compare.js';
import { RULES_ID } from './extract.js';

const HEAD = 'a11ce5e0c0ffee00d00dfeed0000111122223333';

const write = (repoPath: string): SessionLogEvent => ({
  eventId: `e-${repoPath}`,
  event: 'postToolUse',
  toolName: 'Write',
  toolUseId: `t-${repoPath}`,
  paths: [{ repoPath, hashGiven: false }],
  completed: true,
});

const log = (events: SessionLogEvent[]): SessionLogEntry => ({
  sessionId: 'session-1',
  parentSessionId: null,
  sha256: '0'.repeat(64),
  provider: { harness: 'cursor', agent: null, models: [] },
  adapter: { name: 'cursor', version: '0.1.0' },
  rules: RULES_ID,
  events,
  commits: [],
  counts: {
    events: {},
    unmappedPaths: 0,
    unclassifiedCommands: 0,
    unsupportedEvents: 0,
    notCompletedWrites: 0,
  },
});

const evidence = (files: FilesEvidence | undefined, events: SessionLogEvent[]): Evidence =>
  ({ files, sessionLogs: [log(events)], sources: [] }) as unknown as Evidence;

const block = (filesChanged: string[], tests?: TestRun[]): Block => ({
  dunstan: '0.1',
  headCommit: HEAD,
  filesChanged,
  ...(tests === undefined ? {} : { tests }),
});

describe('a file list not read', () => {
  const cases: [string, FilesEvidence | undefined, string][] = [
    ['absent', undefined, 'evidence_field_unpopulated:files'],
    [
      'unreadable',
      { status: 'unreadable', source: 'pull_request_files' },
      'source_unreadable:pull_request_files',
    ],
    ['unpopulated', { status: 'unpopulated', field: 'files' }, 'evidence_field_unpopulated:files'],
  ];
  for (const [name, files, reason] of cases) {
    it(`${name}: files_not_read with ${reason}, and no written_not_declared`, () => {
      // src/b.ts is written and not declared; without the file list it is not compared.
      expect(
        sourceComparison(
          block(['src/a.ts']),
          evidence(files, [write('src/a.ts'), write('src/b.ts')]),
        ),
      ).toEqual([{ kind: 'files_not_read', value: reason, sessionIds: ['session-1'] }]);
    });
  }

  it('read in full: no files_not_read, and the undeclared written file is written_not_declared', () => {
    const files: FilesEvidence = {
      status: 'ok',
      complete: true,
      entries: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }] as never,
    };
    expect(
      sourceComparison(
        block(['src/a.ts']),
        evidence(files, [write('src/a.ts'), write('src/b.ts')]),
      ),
    ).toEqual([{ kind: 'written_not_declared', value: 'src/b.ts', sessionIds: ['session-1'] }]);
  });

  it('read in part: a rename in the entries read is still matched', () => {
    const files: FilesEvidence = {
      status: 'ok',
      complete: false,
      entries: [{ path: 'src/new.ts', previousPath: 'src/old.ts' }] as never,
    };
    expect(sourceComparison(block(['src/old.ts']), evidence(files, [write('src/new.ts')]))).toEqual(
      [{ kind: 'files_not_read', value: 'file_list_truncated', sessionIds: ['session-1'] }],
    );
  });
});

describe('tests_declared_no_test_command', () => {
  const files: FilesEvidence = {
    status: 'ok',
    complete: true,
    entries: [{ path: 'src/a.ts' }] as never,
  };
  const junit: TestRun = {
    command: 'pnpm test',
    count: 3,
    failures: 0,
    record: {
      kind: 'junit',
      workflow: '.github/workflows/ci.yml',
      job: 'test',
      artifact: 'junit',
      path: 'junit.xml',
    },
  };
  const local: TestRun = { command: 'pnpm test', count: 3, record: { kind: 'local' } };
  const other: TestRun = { command: 'pnpm test', count: 3, record: { kind: 'buildkite' } };
  const kinds = (tests: TestRun[]) =>
    (sourceComparison(block(['src/a.ts'], tests), evidence(files, [write('src/a.ts')])) ?? []).map(
      (e) => e.kind,
    );

  it('a local run with no test command in the logs: the entry', () => {
    expect(kinds([local])).toEqual(['tests_declared_no_test_command']);
    expect(kinds([junit, local])).toEqual(['tests_declared_no_test_command']);
  });

  it('a run recorded in CI, or of any other record kind: no entry', () => {
    expect(kinds([junit])).toEqual([]);
    expect(kinds([other])).toEqual([]);
  });
});
