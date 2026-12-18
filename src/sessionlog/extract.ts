// The session-log extractor (DRAFT 0.2.0, spec D.17.2), ported from stage 1
// (experiments/session-log-2026-12/extract.mjs). It reads a session log's `timeline` (never
// `events`) by the fixed rules in rules.json and returns the entry a record keeps in
// `evidence.sessionLogs`.
//
// No model, no network and no clock: the entry is a pure function of the log's bytes, the root and
// the rules. Rules read tool events only; prompts, responses, tool output and every other text
// propose nothing and are counted by event name only. The entry never holds a command string (a
// command line can carry a token), an absolute path (an unmapped path is counted, not recorded) or
// a hash value (section 2: a content hash names nothing a checker may compare).

import type {
  CommandClass,
  SessionLogEntry,
  SessionLogEvent,
  SessionLogPath,
} from '../check/types.js';
import { sha256Canonical, sha256Hex } from '../spec/jcs.js';
import type { JsonValue } from '../spec/json.js';
import RULES_JSON from './rules.json' with { type: 'json' };

export interface SessionLogRules {
  version: string;
  toolEvents: { pre: string; post: string };
  adapters: Record<
    string,
    { version: string; writeTools: string[]; shellTools: string[]; pathFields: string[] }
  >;
  commandClasses: {
    class: Exclude<CommandClass, 'unclassified'>;
    patterns: { id: string; pattern: string }[];
  }[];
}

export const RULES: SessionLogRules = RULES_JSON as SessionLogRules;

// The rules are named by their version and the SHA-256 over their JCS bytes (D.11.3's way of naming
// an extractor), so any change to a word list or a pattern changes the name.
export const RULES_ID: { version: string; sha256: string } = {
  version: RULES.version,
  sha256: sha256Canonical(RULES as unknown as JsonValue),
};

// A log the extractor cannot read: the CLI reports it as a usage error naming the file.
export class SessionLogError extends Error {}

type Obj = Record<string, unknown>;
const isObject = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const nameOf = (v: unknown): string | null =>
  typeof v === 'string' ? v : isObject(v) && typeof v.name === 'string' ? v.name : null;
const stringOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);

// A path is mapped only when it is absolute, lies under the root and holds no `.`, `..` or empty
// segment: a path that would need `..` to reach the repository is outside it. Without a root nothing
// is mapped; the checker never guesses one.
export function mapPath(path: string, root: string | undefined): string | null {
  if (typeof root !== 'string' || !root.startsWith('/')) return null;
  const base = root.replace(/\/+$/, '');
  if (!path.startsWith(`${base}/`)) return null;
  const rest = path.slice(base.length + 1);
  if (rest.split('/').some((s) => s === '' || s === '.' || s === '..')) return null;
  // A repository path, as the block's schema defines one, holds no NUL.
  if (rest.includes('\u0000')) return null;
  return rest;
}

const COMPILED = RULES.commandClasses.map((c) => ({
  class: c.class,
  patterns: c.patterns.map((p) => ({ id: p.id, re: new RegExp(p.pattern) })),
}));

// The first class whose pattern matches, and that pattern's id; patterns are anchored at the start,
// so a compound line (`cd x && pnpm test`) is unclassified.
export function classify(command: string): { class: CommandClass; pattern?: string } {
  for (const c of COMPILED) {
    const hit = c.patterns.find((p) => p.re.test(command));
    if (hit !== undefined) return { class: c.class, pattern: hit.id };
  }
  return { class: 'unclassified' };
}

// The commit forms a record keeps: 40 or 64 lowercase hex, as given. Any other form is recorded as
// null, so a value that is not a commit id never reaches the record.
function commitValue(id: string): string | null {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id) ? id : null;
}

function parse(bytes: Uint8Array): Obj {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new SessionLogError('is not JSON');
  }
  if (!isObject(value)) throw new SessionLogError('is not a JSON object');
  if (!Array.isArray(value.timeline)) {
    throw new SessionLogError(
      'has no timeline array: a session log holds its events under timeline',
    );
  }
  if (typeof value.sessionId !== 'string' || value.sessionId === '') {
    throw new SessionLogError('has no sessionId string');
  }
  return value;
}

// The paths a write tool event names, in the order given, each once: the path_hashes keys, or else
// the first of the adapter's path fields in tool_input. Only whether a hash was given is kept.
function writtenPaths(event: Obj, pathFields: string[]): { path: string; hashGiven: boolean }[] {
  const hashes = event.path_hashes;
  if (isObject(hashes) && Object.keys(hashes).length > 0) {
    return Object.entries(hashes).map(([path, hash]) => ({
      path,
      hashGiven: typeof hash === 'string' && hash.length > 0,
    }));
  }
  const input = isObject(event.tool_input) ? event.tool_input : {};
  for (const field of pathFields) {
    const value = input[field];
    if (typeof value === 'string') return [{ path: value, hashGiven: false }];
  }
  return [];
}

function sortedCounts(map: Map<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of [...map.keys()].sort()) out[key] = map.get(key) as number;
  return out;
}

export function readSessionLog(bytes: Uint8Array, options: { root?: string }): SessionLogEntry {
  const log = parse(bytes);
  const { pre: PRE, post: POST } = RULES.toolEvents;
  const provider = isObject(log.provider) ? log.provider : {};
  const harness = nameOf(provider.harness);
  const adapter =
    harness !== null && Object.hasOwn(RULES.adapters, harness)
      ? RULES.adapters[harness]
      : undefined;
  const timeline = (log.timeline as unknown[]).filter(isObject);

  const eventCounts = new Map<string, number>();
  const events: SessionLogEvent[] = [];
  let unmappedPaths = 0;
  let unclassifiedCommands = 0;
  let unsupportedEvents = 0;
  let notCompletedWrites = 0;

  const posts = new Set<string>();
  for (const e of timeline) {
    if (e.event === POST && typeof e.tool_use_id === 'string') posts.add(e.tool_use_id);
  }
  const hasPost = (e: Obj) => typeof e.tool_use_id === 'string' && posts.has(e.tool_use_id);

  for (const e of timeline) {
    const name = typeof e.event === 'string' ? e.event : '(none)';
    eventCounts.set(name, (eventCounts.get(name) ?? 0) + 1);
    if (e.event !== PRE && e.event !== POST) continue;
    if (adapter === undefined) {
      unsupportedEvents++;
      continue;
    }
    const tool = typeof e.tool_name === 'string' ? e.tool_name : null;
    const base = {
      eventId: stringOrNull(e.eventId),
      event: e.event as 'preToolUse' | 'postToolUse',
      toolName: tool,
      toolUseId: stringOrNull(e.tool_use_id),
    };
    if (tool !== null && adapter.writeTools.includes(tool)) {
      const completed = e.event === POST;
      // A completed write is read from its postToolUse; a preToolUse only when none matches it.
      if (!completed && hasPost(e)) continue;
      const seen = new Set<string>();
      const paths: SessionLogPath[] = [];
      for (const { path, hashGiven } of writtenPaths(e, adapter.pathFields)) {
        if (seen.has(path)) continue;
        seen.add(path);
        const repoPath = mapPath(path, options.root);
        if (repoPath === null) unmappedPaths++;
        paths.push({ repoPath, hashGiven });
      }
      if (paths.length === 0) continue;
      if (!completed) notCompletedWrites++;
      events.push({ ...base, paths, completed });
    } else if (tool !== null && adapter.shellTools.includes(tool)) {
      if (e.event !== PRE) continue;
      const command = isObject(e.tool_input) ? e.tool_input.command : undefined;
      if (typeof command !== 'string') continue;
      const classified = classify(command);
      if (classified.class === 'unclassified') unclassifiedCommands++;
      events.push({ ...base, ...classified, completed: hasPost(e) });
    }
  }

  const commits: (string | null)[] = [];
  if (adapter !== undefined) {
    const entities = Array.isArray(log.affectedEntities)
      ? log.affectedEntities
      : isObject(log.affectedEntities)
        ? [log.affectedEntities]
        : [];
    for (const entity of entities) {
      if (isObject(entity) && typeof entity.gitCommit === 'string') {
        commits.push(commitValue(entity.gitCommit));
      }
    }
  }

  return {
    sessionId: log.sessionId as string,
    parentSessionId: stringOrNull(log.parentSessionId),
    sha256: sha256Hex(bytes),
    provider: {
      harness,
      agent: nameOf(provider.agent),
      models: (Array.isArray(provider.models) ? provider.models : [])
        .map(nameOf)
        .filter((n): n is string => n !== null),
    },
    adapter: adapter === undefined ? null : { name: harness as string, version: adapter.version },
    rules: { ...RULES_ID },
    events,
    commits,
    counts: {
      events: sortedCounts(eventCounts),
      unmappedPaths,
      unclassifiedCommands,
      unsupportedEvents,
      notCompletedWrites,
    },
  };
}
