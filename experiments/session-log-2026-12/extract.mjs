#!/usr/bin/env node
// The session-log extractor (README.md), stage 1: an experiment, outside src/. It reads a session log
// (a timeline of hook events with preToolUse and postToolUse) and proposes observed claims by the
// fixed rules in rules.json. It writes no record and checks nothing against GitHub.
//
//   node experiments/session-log-2026-12/extract.mjs <log.json> --repo-root <abs path> [--pr-files <files.json>]
//
// No model, no network and no clock: the output is a pure function of the log, the options and
// rules.json. Rules read tool events only. Prompt and response text, tool output and any other
// free text propose nothing; they are counted by event name only. A content hash in the log names
// nothing this project may compare, so a claim records only whether a hash was given.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const RULES_PATH = join(dirname(fileURLToPath(import.meta.url)), 'rules.json');

export function loadRules(path = RULES_PATH) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

// RFC 8785 canonical JSON, as src/spec/jcs.ts gives it (the test holds the two to the same digest).
// It is restated here so the CLI runs under plain node, which does not resolve src/'s .js imports.
function canonicalize(value) {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new Error(`${value} is not a JSON number`);
      return JSON.stringify(value);
    case 'string':
      if (!value.isWellFormed()) throw new Error('string contains a lone surrogate');
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
      const keys = Object.keys(value).sort();
      return `{${keys.map((k) => `${canonicalize(k)}:${canonicalize(value[k])}`).join(',')}}`;
    }
    default:
      throw new Error(`${typeof value} is not a JSON value`);
  }
}

export function rulesDigest(rules) {
  return createHash('sha256')
    .update(Buffer.from(canonicalize(rules), 'utf8'))
    .digest('hex');
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nameOf = (v) =>
  typeof v === 'string' ? v : isObject(v) && typeof v.name === 'string' ? v.name : null;

function sortedCounts(map) {
  const out = {};
  for (const key of [...map.keys()].sort()) out[key] = map.get(key);
  return out;
}

function bump(map, key) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

// A path is mapped only when it is absolute, lies under the root and holds no `.`, `..` or empty
// segment: a path that would need `..` to reach the repository is outside it.
export function mapPath(path, repoRoot) {
  if (typeof repoRoot !== 'string' || !repoRoot.startsWith('/')) return null;
  const root = repoRoot.replace(/\/+$/, '');
  if (!path.startsWith(`${root}/`)) return null;
  const rest = path.slice(root.length + 1);
  const segments = rest.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return null;
  return rest;
}

export function commitForm(id) {
  if (/^[0-9a-f]{40}$/.test(id)) return 'sha1';
  if (/^[0-9a-f]{64}$/.test(id)) return 'sha256';
  return 'unrecognised_form';
}

// The paths a write tool event names, in the order given, each once: the path_hashes keys, or else
// the first of the adapter's path fields in tool_input. Only whether a hash was given is kept.
function writtenPaths(event, adapter) {
  if (isObject(event.path_hashes) && Object.keys(event.path_hashes).length > 0) {
    return Object.entries(event.path_hashes).map(([path, hash]) => ({
      path,
      hashGiven: typeof hash === 'string' && hash.length > 0,
    }));
  }
  const input = isObject(event.tool_input) ? event.tool_input : {};
  for (const field of adapter.pathFields) {
    if (typeof input[field] === 'string') return [{ path: input[field], hashGiven: false }];
  }
  return [];
}

function exitStatus(post, rules) {
  for (const holder of [post, post.tool_response]) {
    if (!isObject(holder)) continue;
    for (const field of rules.exitStatusFields) {
      if (Number.isInteger(holder[field])) return holder[field];
    }
  }
  return undefined;
}

export function classify(command, rules) {
  for (const { class: name, patterns } of rules.commandClasses) {
    if (patterns.some((p) => new RegExp(p).test(command))) return name;
  }
  return 'unclassified';
}

export function extract(log, options = {}) {
  const rules = options.rules ?? loadRules();
  const repoRoot = options.repoRoot;
  const { pre: PRE, post: POST } = rules.toolEvents;
  const sessionId = typeof log.sessionId === 'string' ? log.sessionId : null;
  const provider = isObject(log.provider) ? log.provider : {};
  const harness = nameOf(provider.harness);
  const adapter =
    harness !== null && Object.hasOwn(rules.adapters, harness) ? rules.adapters[harness] : null;
  const events = Array.isArray(log.events) ? log.events.filter(isObject) : [];

  const eventCounts = new Map();
  const toolCounts = new Map();
  const claims = [];
  let unclassifiedCommands = 0;
  let unmappedPaths = 0;
  let notCompletedWrites = 0;

  const posts = new Map();
  for (const e of events) {
    if (e.event === POST && typeof e.tool_use_id === 'string' && !posts.has(e.tool_use_id)) {
      posts.set(e.tool_use_id, e);
    }
  }
  const postOf = (e) => (typeof e.tool_use_id === 'string' ? posts.get(e.tool_use_id) : undefined);
  const eventId = (e) => (typeof e.eventId === 'string' ? e.eventId : null);

  if (adapter !== null) {
    claims.push({
      kind: 'provider',
      sessionId,
      eventId: null,
      value: {
        harness,
        agent: nameOf(provider.agent),
        models: (Array.isArray(provider.models) ? provider.models : [])
          .map(nameOf)
          .filter((n) => n !== null),
      },
    });
  }

  for (const e of events) {
    bump(eventCounts, typeof e.event === 'string' ? e.event : '(none)');
    if (e.event !== PRE && e.event !== POST) continue;
    if (adapter === null) {
      bump(toolCounts, 'unsupported_harness');
      continue;
    }
    const tool = e.tool_name;
    if (adapter.writeTools.includes(tool)) {
      bump(toolCounts, 'write');
      const completed = e.event === POST;
      // A completed write is claimed from its postToolUse; a preToolUse only when none matches it.
      if (!completed && postOf(e) !== undefined) continue;
      const seen = new Set();
      for (const { path, hashGiven } of writtenPaths(e, adapter)) {
        if (seen.has(path)) continue;
        seen.add(path);
        const value = mapPath(path, repoRoot);
        const claim = {
          kind: 'file_written',
          sessionId,
          eventId: eventId(e),
          value,
          mapped: value !== null,
          completed,
          hashGiven,
        };
        if (value === null) unmappedPaths++;
        if (!completed) {
          notCompletedWrites++;
          claim.note = 'not_completed';
        } else if (value === null) {
          claim.note = 'unmapped';
        }
        claims.push(claim);
      }
    } else if (adapter.shellTools.includes(tool)) {
      bump(toolCounts, 'shell');
      if (e.event !== PRE) continue;
      const command = isObject(e.tool_input) ? e.tool_input.command : undefined;
      if (typeof command !== 'string') continue;
      const post = postOf(e);
      const cls = classify(command, rules);
      if (cls === 'unclassified') unclassifiedCommands++;
      const claim = {
        kind: 'command_run',
        sessionId,
        eventId: eventId(e),
        value: command,
        class: cls,
        completed: post !== undefined,
      };
      const status = post === undefined ? undefined : exitStatus(post, rules);
      if (status !== undefined) claim.exitStatus = status;
      claims.push(claim);
    } else {
      bump(toolCounts, 'other_tool');
    }
  }

  if (adapter !== null) {
    const entities = Array.isArray(log.affectedEntities)
      ? log.affectedEntities
      : isObject(log.affectedEntities)
        ? [log.affectedEntities]
        : [];
    for (const entity of entities) {
      if (!isObject(entity) || typeof entity.gitCommit !== 'string') continue;
      claims.push({
        kind: 'commit_produced',
        sessionId,
        eventId: null,
        value: entity.gitCommit,
        note: commitForm(entity.gitCommit),
      });
    }
  }

  const claimCounts = new Map();
  for (const c of claims) bump(claimCounts, c.kind);

  const out = {
    extractor: 'session-log-2026-12',
    rules: { version: rules.version, sha256: rulesDigest(rules) },
    sessionId,
    parentSessionId: typeof log.parentSessionId === 'string' ? log.parentSessionId : null,
    adapter: adapter === null ? null : harness,
    claims,
    counts: {
      events: sortedCounts(eventCounts),
      toolEvents: sortedCounts(toolCounts),
      claims: sortedCounts(claimCounts),
      unclassifiedCommands,
      unmappedPaths,
      notCompletedWrites,
    },
  };

  if (options.prFiles !== undefined) {
    if (!Array.isArray(options.prFiles) || !options.prFiles.every((p) => typeof p === 'string')) {
      throw new Error('--pr-files must be a JSON array of repository paths');
    }
    const written = new Set(
      claims.filter((c) => c.kind === 'file_written' && c.mapped).map((c) => c.value),
    );
    const inPr = new Set(options.prFiles);
    out.comparison = {
      writtenNotInPullRequest: [...written].filter((p) => !inPr.has(p)).sort(),
      inPullRequestNotWritten: [...inPr].filter((p) => !written.has(p)).sort(),
    };
  }
  return out;
}

export function parseArgs(argv) {
  const args = { log: null, repoRoot: null, prFiles: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--repo-root' || a === '--pr-files') {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      if (a === '--repo-root') args.repoRoot = v;
      else args.prFiles = v;
    } else if (a.startsWith('--') || args.log !== null) {
      throw new Error(`unknown argument: ${a}`);
    } else {
      args.log = a;
    }
  }
  if (args.log === null) throw new Error('a log file is required');
  if (args.repoRoot === null || !args.repoRoot.startsWith('/')) {
    throw new Error('--repo-root <absolute path> is required');
  }
  return args;
}

function main(argv) {
  const args = parseArgs(argv);
  const log = JSON.parse(readFileSync(args.log, 'utf8'));
  const options = { repoRoot: args.repoRoot };
  if (args.prFiles !== null) options.prFiles = JSON.parse(readFileSync(args.prFiles, 'utf8'));
  process.stdout.write(`${JSON.stringify(extract(log, options), null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`extract: ${error.message}\n`);
    process.exit(2);
  }
}
