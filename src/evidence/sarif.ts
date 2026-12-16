// Counts the findings in a SARIF 2.1.0 file (spec/claim-format.md, DRAFT D.15). Pure: bytes in,
// counts out, and never a throw, whatever the bytes. A file this cannot read is `{ok: false}`, which
// makes the artifact read unreadable, as a JUnit file that is not well-formed does (section 7.5).
//
// A SARIF result's message, locations, region, snippet, fingerprints and property bags can quote
// the repository's files, so from each run only `tool.driver.name` and `tool.driver.version` are
// read, and from each result only `ruleId`, `level` and `suppressions[].status` (section 2,
// "Metadata, not source"). Nothing else in the file is returned.
//
// Caps, so a hostile file is refused quickly: its size, its nesting (checked before it is parsed, so
// no depth can exhaust the stack), its runs, its results, its distinct rule ids per run, and the
// length of each string returned. A string returned is also refused if it holds a control character
// or a lone surrogate, so a record and a terminal only ever receive printable, well-formed text.

import { compareCodeUnits } from '../check/rows.js';
import type { ScanLevels, ScanTool } from '../check/types.js';
import { isWellFormedUtf16 } from '../spec/json.js';

export const MAX_SARIF_BYTES = 8 * 1024 * 1024;
export const MAX_SARIF_DEPTH = 64;
export const MAX_SARIF_RUNS = 100;
export const MAX_SARIF_RESULTS = 100_000;
export const MAX_SARIF_RULE_IDS = 1_000;
export const MAX_SARIF_STRING = 256;

export type SarifCount = { ok: true; tools: ScanTool[] } | { ok: false; error: string };

const LEVELS: readonly string[] = ['error', 'warning', 'note', 'none'];
const SUPPRESSION_STATUSES: readonly string[] = ['accepted', 'underReview', 'rejected'];

class Refused extends Error {}

const refuse = (why: string): never => {
  throw new Refused(why);
};

type Obj = Record<string, unknown>;

function isObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function countSarif(bytes: Uint8Array): SarifCount {
  try {
    return { ok: true, tools: read(bytes) };
  } catch (e) {
    // Any error, a RangeError included, is an unparseable file: never a throw.
    return { ok: false, error: e instanceof Refused ? e.message : 'not a SARIF 2.1.0 file' };
  }
}

function read(bytes: Uint8Array): ScanTool[] {
  if (bytes.length > MAX_SARIF_BYTES) refuse(`larger than ${MAX_SARIF_BYTES} bytes`);
  // UTF-8, as SARIF 2.1.0 files are; an invalid sequence is refused, never replaced.
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  prescan(text);
  const log: unknown = JSON.parse(text);
  if (!isObject(log) || log.version !== '2.1.0' || !Array.isArray(log.runs)) {
    return refuse('not a JSON object with version "2.1.0" and a runs array');
  }
  if (log.runs.length > MAX_SARIF_RUNS) refuse(`more than ${MAX_SARIF_RUNS} runs`);
  let results = 0;
  return log.runs.map((run): ScanTool => {
    const counted = countRun(run, MAX_SARIF_RESULTS - results);
    results += counted.read;
    return counted.tool;
  });
}

// One pass over the text before it is parsed: nesting no deeper than the cap, and no object with
// two members of one name, which parsers resolve differently. Strings are skipped whole.
function prescan(text: string): void {
  const frames: (Set<string> | null)[] = [];
  let expectKey = false;
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 0x22) {
      const start = i++;
      while (i < n) {
        const d = text.charCodeAt(i);
        if (d === 0x5c) i += 2;
        else if (d === 0x22) break;
        else i++;
      }
      if (i >= n) refuse('an unterminated string');
      i++;
      const keys = frames.at(-1);
      if (expectKey && keys instanceof Set) {
        const key = JSON.parse(text.slice(start, i)) as string;
        if (keys.has(key)) refuse('an object with two members of one name');
        keys.add(key);
      }
      expectKey = false;
      continue;
    }
    if (c === 0x7b || c === 0x5b) {
      frames.push(c === 0x7b ? new Set() : null);
      if (frames.length > MAX_SARIF_DEPTH) refuse(`nesting deeper than ${MAX_SARIF_DEPTH}`);
      expectKey = c === 0x7b;
    } else if (c === 0x7d || c === 0x5d) {
      frames.pop();
      expectKey = false;
    } else if (c === 0x2c) {
      expectKey = frames.at(-1) instanceof Set;
    } else if (c === 0x3a) {
      expectKey = false;
    }
    i++;
  }
}

// A string a checker returns: non-empty, at most the cap, well-formed, and no control character.
function recorded(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SARIF_STRING) {
    return refuse(`${what} is not a string of 1 to ${MAX_SARIF_STRING} characters`);
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
  if (!isWellFormedUtf16(value) || /[\u0000-\u001f\u007f-\u009f]/.test(value)) {
    refuse(`${what} holds a control character or a lone surrogate`);
  }
  return value;
}

// One SARIF run: its driver, and its results that have no accepted suppression. `room` is how many
// results the file may still hold under the cap.
function countRun(run: unknown, room: number): { tool: ScanTool; read: number } {
  if (!isObject(run)) return refuse('a run that is not an object');
  const tool = run.tool;
  const driver = isObject(tool) ? tool.driver : undefined;
  if (!isObject(driver)) return refuse('a run with no tool.driver');
  const name = recorded(driver.name, 'tool.driver.name');
  const version =
    driver.version === undefined ? null : recorded(driver.version, 'tool.driver.version');
  // SARIF 2.1.0 reads an absent or null `results` as results not computed, which is no count.
  if (!Array.isArray(run.results)) return refuse('a run whose results is not an array');
  if (run.results.length > room) refuse(`more than ${MAX_SARIF_RESULTS} results`);

  const byLevel: ScanLevels = { error: 0, warning: 0, note: 0, none: 0 };
  const rules = new Map<string | null, number>();
  let findings = 0;
  for (const result of run.results) {
    if (!isObject(result)) refuse('a result that is not an object');
    const r = result as Obj;
    // An absent level is counted as warning: the level as written, with SARIF's last default; the
    // result's kind and its rule's configuration are not read. The level never filters.
    const level = r.level === undefined ? 'warning' : r.level;
    if (typeof level !== 'string' || !LEVELS.includes(level))
      refuse('a level SARIF does not define');
    const ruleId = r.ruleId === undefined ? null : recorded(r.ruleId, 'ruleId');
    if (suppressed(r.suppressions)) continue;
    findings++;
    byLevel[level as keyof ScanLevels]++;
    rules.set(ruleId, (rules.get(ruleId) ?? 0) + 1);
    if (rules.size > MAX_SARIF_RULE_IDS)
      refuse(`more than ${MAX_SARIF_RULE_IDS} rule ids in a run`);
  }
  const ruleIds = [...rules.entries()]
    .map(([ruleId, count]) => ({ ruleId, count }))
    .sort((a, b) =>
      a.ruleId === null ? -1 : b.ruleId === null ? 1 : compareCodeUnits(a.ruleId, b.ruleId),
    );
  return { tool: { name, version, findings, byLevel, ruleIds }, read: run.results.length };
}

// Whether a result is left out, as the operator ruled: it has a suppression whose status is
// `accepted`. A suppression with no status is accepted, as SARIF 2.1.0 defaults it. Absent, null and
// an empty array are no suppression.
function suppressed(suppressions: unknown): boolean {
  if (suppressions === undefined || suppressions === null) return false;
  if (!Array.isArray(suppressions)) return refuse('suppressions that are not an array');
  let accepted = false;
  for (const s of suppressions) {
    if (!isObject(s)) refuse('a suppression that is not an object');
    const given = (s as Obj).status;
    const status = given === undefined ? 'accepted' : given;
    if (typeof status !== 'string' || !SUPPRESSION_STATUSES.includes(status)) {
      refuse('a suppression status SARIF does not define');
    }
    if (status === 'accepted') accepted = true;
  }
  return accepted;
}
