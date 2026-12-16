// A 0.1 record is byte for byte what it was before DRAFT D.15 (scanner findings): for every
// preregistered fixture, the SHA-256 of the whole serialized record equals the value pinned from
// main at 3581e16, before D.15 existed. Read with the DRAFT block reading on (`draftBlocks`), as
// `dunstan check --draft-scans` reads, a fixture's record is the same bytes again: no fixture
// declares a DRAFT block, so the option changes nothing a 0.1 block gives.
//
// Spec 0.1.14 moved the record's `spec` and nothing else a fixture's record holds: the fixtures'
// evidence is written by hand and holds no `skipped`, and no fixture declares a total that counts
// skipped test cases. So the record is compared with `spec` set back to the version it was pinned
// at; every other byte is as pinned.
//
// A release moves the record's `checker.version` and nothing else (checker 0.1.27, the first release
// after the pin), so it is set back to the checker version the digests were pinned at, as `spec` is.
const PINNED_SPEC = '0.1.13';
const PINNED_CHECKER = '0.1.26';

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { recordBlock, serializeRecord } from '../record/build.js';
import { CHECKER_VERSION } from '../record/checker.js';
import { SPEC_VERSION } from '../spec/constants.js';
import { extractHandbackBlock } from '../spec/extract.js';
import { sha256Hex } from '../spec/jcs.js';
import { type FixtureCase, loadCases, runCase } from './fixtures.js';

const PINNED = JSON.parse(
  readFileSync(new URL('./record-bytes-0.1.json', import.meta.url), 'utf8'),
) as Record<string, string>;

const cases: FixtureCase[] = [...loadCases('planted'), ...loadCases('controls')];

function digest(c: FixtureCase, draftBlocks: boolean): string {
  const block = recordBlock(extractHandbackBlock(c.report.toString('utf8'), { draftBlocks }));
  const record = runCase({ ...c }, block);
  expect(record.predicate.spec).toBe(SPEC_VERSION);
  record.predicate.spec = PINNED_SPEC;
  expect(record.predicate.checker.version).toBe(CHECKER_VERSION);
  // A copy: the fixtures share one checker identity object.
  record.predicate.checker = { ...record.predicate.checker, version: PINNED_CHECKER };
  return sha256Hex(new TextEncoder().encode(serializeRecord(record)));
}

describe('a 0.1 record is the same bytes as on main', () => {
  it('pins every fixture', () => {
    expect(Object.keys(PINNED).sort()).toEqual(cases.map((c) => `${c.set}/${c.name}`).sort());
  });

  it.each(cases.map((c) => [`${c.set}/${c.name}`, c] as const))('%s', (name, c) => {
    expect(digest(c, false)).toBe(PINNED[name]);
    expect(digest(c, true)).toBe(PINNED[name]);
  });
});
