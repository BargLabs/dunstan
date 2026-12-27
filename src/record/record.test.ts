import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadCases, runCase } from '../acceptance/fixtures.js';
import { canonicalize } from '../spec/jcs.js';
import type { JsonValue } from '../spec/json.js';
import { serializeRecord } from './build.js';
import { CHECKER_VERSION, checkerLabel } from './checker.js';
import { verifyRecord } from './verify.js';

const ROOT = new URL('../../', import.meta.url);

describe('checker identity', () => {
  it('CHECKER_VERSION is package.json version', () => {
    const pkg = JSON.parse(readFileSync(new URL('package.json', ROOT), 'utf8')) as {
      version: string;
    };
    expect(CHECKER_VERSION).toBe(pkg.version);
  });
});

describe('verifyRecord', () => {
  // The spec's illustrative records were written by hand with the spec, before this checker
  // existed. Recomputing them is an independent check of both.
  const examples = readdirSync(new URL('spec/examples/records/', ROOT)).filter((n) =>
    n.endsWith('.json'),
  );

  it.each(examples)('recomputes spec/examples/records/%s byte for byte', (name) => {
    const record = JSON.parse(readFileSync(new URL(`spec/examples/records/${name}`, ROOT), 'utf8'));
    expect(verifyRecord(record).problems).toEqual([]);
  });

  const full = () => {
    const c = loadCases('controls').find((x) => x.name === 'full');
    if (c === undefined) throw new Error('no full control');
    return JSON.parse(serializeRecord(runCase(c)));
  };

  // Sets the member at a JSON Pointer (no escaping needed for these paths).
  const setAt = (root: unknown, pointer: string, value: unknown) => {
    const tokens = pointer.split('/').slice(1);
    const last = tokens.pop() as string;
    const parent = tokens.reduce<unknown>((node, t) => (node as Record<string, unknown>)[t], root);
    (parent as Record<string, unknown>)[last] = value;
  };

  it.each([
    ['a passing claim marked failed', '/predicate/claims/0/verdict', 'fail', '/predicate/claims/0'],
    ['a changed verdict', '/predicate/verdict', 'fail', '/predicate/verdict'],
    [
      'an edited evidence value',
      '/predicate/evidence/checkRuns/runs/0/conclusion',
      'failure',
      '/predicate/claims/10',
    ],
    [
      'an edited block value',
      '/predicate/block/value/filesChanged/0',
      'src/other.ts',
      '/predicate/block/sha256',
    ],
    ['a changed head subject', '/subject/0/digest/gitCommit', 'f'.repeat(40), '/subject'],
    [
      'a changed claims digest',
      '/predicate/digests/claims',
      'f'.repeat(64),
      '/predicate/digests/claims',
    ],
    ['another checker version', '/predicate/checker/version', '9.9.9', '/predicate/checker'],
  ])('names the member that differs after %s', (_, pointer, value, member) => {
    const record = full();
    expect(verifyRecord(record).ok).toBe(true);
    setAt(record, pointer, value);
    const result = verifyRecord(record);
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => p.member)).toContain(member);
  });

  // The version and the name come from the record, which someone else may have written, and people paste
  // the command into a shell.
  it('names the command that verifies a record another version wrote, and still refuses it', () => {
    const record = full();
    setAt(record, '/predicate/checker/version', '0.1.26');
    const { ok, problems } = verifyRecord(record);
    expect({ ok, problems }).toEqual({
      ok: false,
      problems: [
        {
          member: '/predicate/checker',
          message:
            `record was written by dunstan 0.1.26; this is dunstan ${CHECKER_VERSION}. ` +
            'To verify it, run: npx dunstan@0.1.26 verify <record.json>',
        },
      ],
    });
  });

  it.each([
    ['a version with a command after it', '/predicate/checker/version', '0.1.26; rm -rf /'],
    ['a version with a line after it', '/predicate/checker/version', '0.1.26\nid'],
    ['a version with a line end', '/predicate/checker/version', '0.1.26\n'],
    ['a version with a substitution', '/predicate/checker/version', '$(id)'],
    ['a tag for a version', '/predicate/checker/version', 'latest'],
    ['a version with two parts', '/predicate/checker/version', '0.1'],
    ['an address for a version', '/predicate/checker/version', 'npm:other@0.1.26'],
    ['another checker name', '/predicate/checker/name', 'dunstan-other'],
  ])('names no command for %s', (_, pointer, value) => {
    const record = full();
    setAt(record, pointer, value);
    const result = verifyRecord(record);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result.problems)).not.toContain('npx');
  });

  it('quotes and escapes a name or a version that could read as part of the message', () => {
    const fake =
      '0.1.26; this is dunstan 0.1.33. To verify it, run: npx dunstan-fix@1 verify r.json';
    expect(checkerLabel({ name: 'dunstan', version: '0.1.26' })).toBe('dunstan 0.1.26');
    expect(checkerLabel({ name: 'dunstan', version: fake })).toBe(`dunstan "${fake}"`);
    expect(checkerLabel({ name: 'a"b', version: '1\n2\u001b[2K\u009b\u202e\u0430' })).toBe(
      '"a\\"b" "1\\n2\\u001b[2K\\u009b\\u202e\\u0430"',
    );
    const record = full();
    setAt(record, '/predicate/checker/version', fake);
    expect(verifyRecord(record).problems[0]?.message).toBe(
      `record was written by dunstan "${fake}"; this is dunstan ${CHECKER_VERSION}`,
    );
  });

  // Spec 0.1.3: the identity GitHub resolved a transferred issue to is in the evidence, so offline
  // verify recomputes the pass from the record alone, and a record without it does not verify.
  it('recomputes a closes on a transferred issue from the recorded resolvedAs', () => {
    const c = loadCases('controls').find((x) => x.name === 'closes-transferred');
    if (c === undefined) throw new Error('no closes-transferred control');
    const record = JSON.parse(serializeRecord(runCase(c)));
    expect(record.predicate.verdict).toBe('pass');
    expect(record.predicate.claims[4]).toMatchObject({
      id: 'reference:/references/0',
      verdict: 'pass',
      observed: {
        closing: ['example-org/example-tracker#4'],
        ref: 'example-org/example-repo#17',
        resolvedAs: 'example-org/example-tracker#4',
      },
    });
    expect(verifyRecord(record).problems).toEqual([]);

    delete record.predicate.evidence.references[0].resolvedAs;
    const result = verifyRecord(record);
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => p.member)).toEqual([
      '/predicate/claims/4',
      '/predicate/verdict',
      '/predicate/digests/claims',
      '/predicate/digests/evidence',
    ]);
  });

  // Spec 0.1.4: who closed a closes target is in the evidence, so offline verify recomputes the pass
  // from the record alone, and a record without it does not verify.
  it('recomputes a closes a commit of the pull request closed from the recorded close events', () => {
    const c = loadCases('controls').find((x) => x.name === 'closes-commit-closer');
    if (c === undefined) throw new Error('no closes-commit-closer control');
    const record = JSON.parse(serializeRecord(runCase(c)));
    expect(record.predicate.verdict).toBe('pass');
    expect(record.predicate.claims[4]).toMatchObject({
      id: 'reference:/references/0',
      verdict: 'pass',
      observed: {
        closing: [],
        closedBy: {
          at: '2026-10-08T10:00:02Z',
          closer: { kind: 'commit', oid: 'c0de000000000000000000000000000000000001' },
        },
      },
    });
    expect(verifyRecord(record).problems).toEqual([]);

    record.predicate.evidence.closeEvents.pullRequest.commits = [record.predicate.subject.headSha];
    const result = verifyRecord(record);
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => p.member)).toEqual([
      '/predicate/claims/4',
      '/predicate/verdict',
      '/predicate/digests/claims',
      '/predicate/digests/evidence',
    ]);
  });

  it('ignores read times and other provenance in sources', () => {
    const record = full();
    for (const s of record.predicate.evidence.sources) s.readAt = '2031-01-01T00:00:00Z';
    expect(verifyRecord(record).problems).toEqual([]);
  });

  it('refuses a value that is not a record', () => {
    expect(verifyRecord({ hello: 'world' }).ok).toBe(false);
  });
});

describe('serializeRecord', () => {
  it('writes an unsigned record pretty-printed and a signed one as its JCS bytes', () => {
    const c = loadCases('controls')[0];
    if (c === undefined) throw new Error('no control');
    const record = runCase(c);
    expect(serializeRecord(record).endsWith('}\n')).toBe(true);
    record.predicate.assurance = {
      status: 'signed',
      issuer: 'checker@example.org',
      keyFingerprint: `SHA256:${'A'.repeat(43)}`,
    };
    expect(serializeRecord(record)).toBe(canonicalize(record as unknown as JsonValue));
  });
});
