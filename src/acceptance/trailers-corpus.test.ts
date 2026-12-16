// No verdict change on the corpus (DRAFT 0.2.0, spec D.16): every preregistered fixture, planted and
// control, is built once as `dunstan check` builds it and once with commit trailers in its evidence,
// each of its commits given a trailer block with an Agent-Logs-Url, a Co-authored-by and an
// Assisted-by, and the read's source beside the others. The verdict, the block, the subject and
// every claim row are the same; the records differ only in `evidence.trailers`, that source, the
// DRAFT marker (predicateType and spec) and the evidence digest. With trailers the record
// validates against the DRAFT schema and verifies offline.
//
// Without trailers nothing here changes: the golden digests (acceptance.test.ts), the pinned record
// bytes (record-bytes.test.ts) and the records under cases/ (src/__tests__/cases.test.ts) are
// recomputed by their own tests.

import { describe, expect, it } from 'vitest';
import type { Evidence } from '../check/types.js';
import { parseTrailers } from '../evidence/trailers.js';
import { verifyRecord } from '../record/verify.js';
import { DRAFT_PREDICATE_TYPE, DRAFT_SPEC_VERSION } from '../spec/constants.js';
import { validateDraftRecord } from '../spec/schema.js';
import { FIXTURE_REPOSITORY, type FixtureCase, loadCases, runCase } from './fixtures.js';

const cases: FixtureCase[] = [...loadCases('planted'), ...loadCases('controls')];

// The commits the fixture's evidence names: the pull request's commits where the close rows read
// them, else its head.
function commitsOf(evidence: Evidence): string[] {
  const base = evidence.closeEvents?.pullRequest;
  return base?.status === 'ok' && base.commits.length > 0
    ? base.commits
    : [evidence.pullRequest.headSha];
}

const LOCATOR = (n: number) =>
  `POST /graphql repository(${FIXTURE_REPOSITORY}).pullRequest(${n}).commits.messageBody`;

function withTrailers(c: FixtureCase): FixtureCase {
  const evidence = structuredClone(c.evidence);
  evidence.trailers = {
    status: 'ok',
    commits: commitsOf(evidence).map((commit) => ({
      commit,
      ...parseTrailers(
        `The change.\n\nAgent-Logs-Url: https://github.com/${FIXTURE_REPOSITORY}/agent-sessions/${commit}\nCo-authored-by: example-user <1+example-user@users.noreply.github.com>\nAssisted-by: example-agent 1.0\n`,
      ),
    })),
  };
  evidence.sources = [
    ...evidence.sources,
    {
      kind: 'pull_request_commits',
      locator: LOCATOR(evidence.pullRequest.number),
      sha256: 'f'.repeat(64),
      readAt: '2026-12-10T09:00:00Z',
    },
  ];
  return { ...c, evidence };
}

describe('commit trailers change no verdict and no claim row on the corpus', () => {
  it.each(cases.map((c) => [`${c.set}/${c.name}`, c] as const))('%s', (_, c) => {
    const off = runCase(c);
    const on = runCase(withTrailers(c));

    expect(on.predicate.verdict).toBe(off.predicate.verdict);
    expect(on.predicate.claims).toEqual(off.predicate.claims);
    expect(on.predicate.digests.claims).toBe(off.predicate.digests.claims);
    expect(on.predicate.block).toEqual(off.predicate.block);
    expect(on.subject).toEqual(off.subject);

    expect(on.predicateType).toBe(DRAFT_PREDICATE_TYPE);
    expect(on.predicate.spec).toBe(DRAFT_SPEC_VERSION);
    expect(on.predicate.evidence.trailers?.status).toBe('ok');

    // Everything else is the record without them.
    const stripped = structuredClone(on);
    delete stripped.predicate.evidence.trailers;
    stripped.predicate.evidence.sources = stripped.predicate.evidence.sources.filter(
      (s) => !s.locator.endsWith('.commits.messageBody'),
    );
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
