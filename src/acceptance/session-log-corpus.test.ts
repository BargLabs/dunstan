// No verdict change on the corpus (DRAFT 0.2.0, spec D.17): every preregistered fixture, planted and
// control, is built once as `dunstan check` builds it and once with a session log in its evidence.
// The log is the hand-made fixtures/session-logs/corpus.json, adapted to the fixture: it writes the
// fixture's first changed file (src/a.ts where the fixture lists none) and a file outside the pull
// request, runs `pnpm test`, and names the fixture's head as the commit it produced. The verdict, the
// block, the subject entries the record had, every claim row and `digests.claims` are the same; the
// records differ only in `evidence.sessionLogs`, the session log's subject entry, `observedClaims`
// and its digest, `sourceComparison` and its digest (D.17.8, for a found block only), the DRAFT marker (predicateType and spec) and the evidence digest. With a log the
// record validates against the DRAFT schema and verifies offline.
//
// Without a log nothing here changes: the golden digests (acceptance.test.ts), the pinned record
// bytes (record-bytes.test.ts) and the records under cases/ (src/__tests__/cases.test.ts) are
// recomputed by their own tests.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Evidence } from '../check/types.js';
import { verifyRecord } from '../record/verify.js';
import { readSessionLog } from '../sessionlog/extract.js';
import { DRAFT_PREDICATE_TYPE, DRAFT_SPEC_VERSION } from '../spec/constants.js';
import { validateDraftRecord } from '../spec/schema.js';
import { type FixtureCase, loadCases, runCase } from './fixtures.js';

const cases: FixtureCase[] = [...loadCases('planted'), ...loadCases('controls')];
const ROOT = '/home/dev/example-repo';
const TEMPLATE = readFileSync(
  new URL('../../fixtures/session-logs/corpus.json', import.meta.url),
  'utf8',
);

function firstFile(evidence: Evidence): string {
  const files = evidence.files;
  return files?.status === 'ok' && files.entries[0] !== undefined
    ? files.entries[0].path
    : 'src/a.ts';
}

function withSessionLog(c: FixtureCase): FixtureCase {
  const evidence = structuredClone(c.evidence);
  const text = TEMPLATE.replaceAll('FIRST_FILE', firstFile(evidence)).replaceAll(
    'HEAD_SHA',
    evidence.pullRequest.headSha,
  );
  evidence.sessionLogs = [readSessionLog(new TextEncoder().encode(text), { root: ROOT })];
  return { ...c, evidence };
}

describe('a session log changes no verdict and no claim row on the corpus', () => {
  it.each(cases.map((c) => [`${c.set}/${c.name}`, c] as const))('%s', (_, c) => {
    const off = runCase(c);
    const on = runCase(withSessionLog(c));

    expect(on.predicate.verdict).toBe(off.predicate.verdict);
    expect(on.predicate.claims).toEqual(off.predicate.claims);
    expect(on.predicate.digests.claims).toBe(off.predicate.digests.claims);
    expect(on.predicate.block).toEqual(off.predicate.block);
    expect(on.predicate.subject).toEqual(off.predicate.subject);
    expect(on.subject.slice(0, off.subject.length)).toEqual(off.subject);
    expect(on.subject.slice(off.subject.length).map((s) => s.name)).toEqual([
      'session-log:c0c0c0c0-1111-4222-8333-444455556666',
    ]);

    expect(on.predicateType).toBe(DRAFT_PREDICATE_TYPE);
    expect(on.predicate.spec).toBe(DRAFT_SPEC_VERSION);
    const observed = on.predicate.observedClaims ?? [];
    expect(observed.map((o) => o.kind)).toEqual([
      'file_written',
      'file_written',
      'command_run',
      'commit_produced',
    ]);
    // The head is what the log names, so its commit claim passes on every fixture.
    expect(observed[3]?.verdict).toBe('pass');
    expect(observed[2]).toMatchObject({ verdict: 'unverifiable', reason: 'command_local_only' });
    expect(observed.every((o) => o.verdict === 'pass' || o.verdict === 'unverifiable')).toBe(true);

    // D.17.8: a found block is compared with the log, and only a found block. The log runs a
    // test command and names the pull request's head, so no tests_declared_no_test_command is
    // written, and head_not_in_logs only where the block declares another head; the comparison
    // carries no verdict.
    const compared = on.predicate.sourceComparison;
    if (on.predicate.block.status === 'found') {
      expect(compared).toBeDefined();
      const declaredHead = on.predicate.block.value.headCommit;
      expect(compared?.filter((e) => e.kind === 'tests_declared_no_test_command')).toEqual([]);
      expect(compared?.filter((e) => e.kind === 'head_not_in_logs')).toEqual(
        declaredHead === on.predicate.evidence.pullRequest.headSha
          ? []
          : [
              {
                kind: 'head_not_in_logs',
                value: declaredHead,
                sessionIds: ['c0c0c0c0-1111-4222-8333-444455556666'],
              },
            ],
      );
      for (const e of compared ?? []) expect(e).not.toHaveProperty('verdict');
    } else {
      expect(compared).toBeUndefined();
    }

    // Everything else is the record without it.
    const stripped = structuredClone(on);
    delete stripped.predicate.sourceComparison;
    delete stripped.predicate.digests.sourceComparison;
    delete stripped.predicate.evidence.sessionLogs;
    delete stripped.predicate.observedClaims;
    delete stripped.predicate.digests.observedClaims;
    stripped.subject = stripped.subject.slice(0, off.subject.length);
    stripped.predicateType = off.predicateType;
    stripped.predicate.spec = off.predicate.spec;
    stripped.predicate.digests.evidence = off.predicate.digests.evidence;
    expect(stripped).toEqual(off);
    expect(on.predicate.digests.evidence).not.toBe(off.predicate.digests.evidence);

    const written = JSON.parse(JSON.stringify(on));
    expect(validateDraftRecord(written)).toEqual([]);
    expect(verifyRecord(written).problems).toEqual([]);
  });
});
