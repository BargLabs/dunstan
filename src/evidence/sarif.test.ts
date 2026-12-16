// The SARIF counter (DRAFT D.15): pure, bytes in, counts out, never a throw. It reads from each run
// only tool.driver.name and tool.driver.version, and from each result only ruleId, level and
// suppressions[].status.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  countSarif,
  MAX_SARIF_BYTES,
  MAX_SARIF_DEPTH,
  MAX_SARIF_RESULTS,
  type SarifCount,
} from './sarif.js';

const CANARY = 'DUNSTAN-CANARY-7f3a9c';
const text = (name: string) =>
  readFileSync(new URL(`../../test/sarif/${name}`, import.meta.url), 'utf8');
const bytes = (value: string) => new TextEncoder().encode(value);
// biome-ignore lint/suspicious/noExplicitAny: a parsed SARIF file each test edits
const zizmor = (): any => JSON.parse(text('zizmor.sarif'));
// biome-ignore lint/suspicious/noExplicitAny: a parsed SARIF file each test edits
const osv = (): any => JSON.parse(text('osv-scanner.sarif'));
const count = (value: unknown) => countSarif(bytes(JSON.stringify(value)));

function ok(result: SarifCount) {
  if (!result.ok) throw new Error(`unparseable: ${result.error}`);
  return result.tools;
}

describe('counting', () => {
  it('counts every result: 3, of which 2 warning and 1 error', () => {
    expect(ok(countSarif(bytes(text('zizmor.sarif'))))).toEqual([
      {
        name: 'zizmor',
        version: '0.0.0-handwritten',
        findings: 3,
        byLevel: { error: 1, warning: 2, note: 0, none: 0 },
        ruleIds: [
          { ruleId: 'template-injection', count: 1 },
          { ruleId: 'unpinned-uses', count: 2 },
        ],
      },
    ]);
  });

  it('leaves out a result with an accepted suppression', () => {
    const log = zizmor();
    log.runs[0].results[0].suppressions = [{ kind: 'inSource', status: 'accepted' }];
    const [tool] = ok(count(log));
    expect(tool?.findings).toBe(2);
    expect(tool?.byLevel).toEqual({ error: 1, warning: 1, note: 0, none: 0 });
  });

  it('counts a result whose only suppression is under review, or rejected', () => {
    for (const status of ['underReview', 'rejected']) {
      const log = zizmor();
      log.runs[0].results[0].suppressions = [{ kind: 'external', status }];
      expect(ok(count(log))[0]?.findings).toBe(3);
    }
  });

  it('reads a suppression with no status as accepted, as SARIF 2.1.0 defaults it', () => {
    const log = zizmor();
    log.runs[0].results[0].suppressions = [{ kind: 'inSource' }];
    expect(ok(count(log))[0]?.findings).toBe(2);
  });

  it('leaves out a result with any accepted suppression beside others', () => {
    const log = zizmor();
    log.runs[0].results[2].suppressions = [
      { kind: 'external', status: 'rejected' },
      { kind: 'inSource', status: 'accepted' },
    ];
    expect(ok(count(log))[0]?.byLevel).toEqual({ error: 0, warning: 2, note: 0, none: 0 });
  });

  it('counts an empty suppressions array as no suppression', () => {
    const log = zizmor();
    log.runs[0].results[0].suppressions = [];
    expect(ok(count(log))[0]?.findings).toBe(3);
  });

  it('counts every level, an absent level as warning, and a result with no ruleId', () => {
    const log = zizmor();
    log.runs[0].results[0].level = 'note';
    log.runs[0].results[1].level = 'none';
    delete log.runs[0].results[2].level;
    delete log.runs[0].results[2].ruleId;
    const [tool] = ok(count(log));
    expect(tool?.findings).toBe(3);
    expect(tool?.byLevel).toEqual({ error: 0, warning: 1, note: 1, none: 1 });
    expect(tool?.ruleIds).toEqual([
      { ruleId: null, count: 1 },
      { ruleId: 'unpinned-uses', count: 2 },
    ]);
  });

  it('gives one entry per run, in file order, each with its own count', () => {
    const log = zizmor();
    log.runs.push(osv().runs[0]);
    const tools = ok(count(log));
    expect(tools.map((t) => [t.name, t.findings])).toEqual([
      ['zizmor', 3],
      ['osv-scanner', 1],
    ]);
  });

  it('records a driver with no version as null, and an empty results array as 0', () => {
    const log = osv();
    delete log.runs[0].tool.driver.version;
    log.runs[0].results = [];
    expect(ok(count(log))).toEqual([
      {
        name: 'osv-scanner',
        version: null,
        findings: 0,
        byLevel: { error: 0, warning: 0, note: 0, none: 0 },
        ruleIds: [],
      },
    ]);
  });

  it('reads none of the message, locations, snippets, fingerprints, properties or rules', () => {
    const result = countSarif(bytes(text('zizmor.sarif')));
    expect(JSON.stringify(result)).not.toContain(CANARY);
  });
});

describe('unparseable, never a throw', () => {
  const cases: [string, Uint8Array][] = [
    [
      'a JUnit XML file',
      bytes('<testsuites><testsuite><testcase name="a"/></testsuite></testsuites>'),
    ],
    ['an empty file', new Uint8Array()],
    ['invalid JSON', bytes('{"version": "2.1.0", "runs": [')],
    ['version 2.0.0', bytes(JSON.stringify({ ...zizmor(), version: '2.0.0' }))],
    ['no version', bytes(JSON.stringify({ runs: [] }))],
    ['runs not an array', bytes(JSON.stringify({ version: '2.1.0', runs: {} }))],
    ['a top-level array', bytes('[]')],
    [
      'a run with no tool.driver.name',
      bytes(JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: {} }, results: [] }] })),
    ],
    [
      'a run with no results array',
      bytes(JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 'zizmor' } } }] })),
    ],
    [
      'a run whose results are null',
      bytes(
        JSON.stringify({
          version: '2.1.0',
          runs: [{ tool: { driver: { name: 'zizmor' } }, results: null }],
        }),
      ),
    ],
    [
      'a result that is not an object',
      bytes(
        JSON.stringify({
          version: '2.1.0',
          runs: [{ tool: { driver: { name: 'zizmor' } }, results: [1] }],
        }),
      ),
    ],
    [
      'a level SARIF does not define',
      bytes(
        JSON.stringify({
          version: '2.1.0',
          runs: [{ tool: { driver: { name: 'zizmor' } }, results: [{ level: 'critical' }] }],
        }),
      ),
    ],
    [
      'a suppression status SARIF does not define',
      bytes(
        JSON.stringify({
          version: '2.1.0',
          runs: [
            {
              tool: { driver: { name: 'zizmor' } },
              results: [{ suppressions: [{ status: 'maybe' }] }],
            },
          ],
        }),
      ),
    ],
    ['a member named twice', bytes('{"version": "2.1.0", "runs": [], "runs": []}')],
    [
      'a tool name with a control character',
      bytes(
        JSON.stringify({
          version: '2.1.0',
          runs: [{ tool: { driver: { name: 'zi\u001b[2Jzmor' } }, results: [] }],
        }),
      ),
    ],
    [
      'a rule id with a lone surrogate',
      bytes(
        '{"version":"2.1.0","runs":[{"tool":{"driver":{"name":"z"}},"results":[{"ruleId":"\\ud800"}]}]}',
      ),
    ],
    ['invalid UTF-8', new Uint8Array([0x7b, 0xff, 0xfe, 0x7d])],
  ];

  it.each(cases)('%s', (_, input) => {
    let result: SarifCount | undefined;
    expect(() => {
      result = countSarif(input);
    }).not.toThrow();
    expect(result?.ok).toBe(false);
  });
});

describe('a hostile file is refused by the caps, quickly', () => {
  const quickly = (input: Uint8Array) => {
    const started = performance.now();
    const result = countSarif(input);
    return { result, ms: performance.now() - started };
  };

  it('refuses 10 MB without parsing it', () => {
    const padding = ' '.repeat(10 * 1024 * 1024);
    const input = bytes(`{"version":"2.1.0","runs":[]}${padding}`);
    expect(input.length).toBeGreaterThan(MAX_SARIF_BYTES);
    const { result, ms } = quickly(input);
    expect(result.ok).toBe(false);
    expect(ms).toBeLessThan(1000);
  });

  it('refuses nesting deeper than the cap, and a million levels without a stack overflow', () => {
    for (const depth of [MAX_SARIF_DEPTH + 1, 1_000_000]) {
      const deep = `{"version":"2.1.0","runs":[{"tool":{"driver":{"name":"z"}},"results":[{"properties":{"x":${'['.repeat(depth)}${']'.repeat(depth)}}}]}]}`;
      const { result, ms } = quickly(bytes(deep));
      expect(result.ok).toBe(false);
      expect(ms).toBeLessThan(1000);
    }
  });

  it('refuses more results than the cap', () => {
    const results = `[${Array.from({ length: MAX_SARIF_RESULTS + 1 }, () => '{}').join(',')}]`;
    const input = bytes(
      `{"version":"2.1.0","runs":[{"tool":{"driver":{"name":"z"}},"results":${results}}]}`,
    );
    expect(input.length).toBeLessThan(MAX_SARIF_BYTES);
    const { result, ms } = quickly(input);
    expect(result.ok).toBe(false);
    expect(ms).toBeLessThan(1000);
  });

  it('counts the cap itself', () => {
    const results = `[${Array.from({ length: MAX_SARIF_RESULTS }, () => '{}').join(',')}]`;
    const input = bytes(
      `{"version":"2.1.0","runs":[{"tool":{"driver":{"name":"z"}},"results":${results}}]}`,
    );
    expect(ok(countSarif(input))[0]?.findings).toBe(MAX_SARIF_RESULTS);
  });
});
