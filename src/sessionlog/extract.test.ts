// The session-log extractor (DRAFT 0.2.0, spec D.17.2), ported from stage 1
// (experiments/session-log-2026-12/) to read the log's `timeline`. Hand-made logs only, under
// fixtures/session-logs/; no test reads a real session log or transcript, and none reaches the
// network.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalize, sha256Canonical, sha256Hex } from '../spec/jcs.js';
import type { JsonValue } from '../spec/json.js';
import { convert } from './claude-code.js';
import { classify, mapPath, RULES, RULES_ID, readSessionLog, SessionLogError } from './extract.js';

const LOGS = new URL('../../fixtures/session-logs/', import.meta.url);
const ROOT = '/home/dev/example-repo';
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const bytes = (name: string) => readFileSync(new URL(name, LOGS));
const read = (name: string) => readSessionLog(bytes(name), { root: ROOT });
const utf8 = (text: string) => new TextEncoder().encode(text);
const log = (value: unknown) => utf8(JSON.stringify(value));

describe('a log with exactly sessionId, affectedEntities, provider and timeline', () => {
  it('has those four top-level members and no other', () => {
    expect(Object.keys(JSON.parse(bytes('cursor-write.json').toString('utf8'))).sort()).toEqual([
      'affectedEntities',
      'provider',
      'sessionId',
      'timeline',
    ]);
  });

  it('gives one write: the postToolUse of a Cursor Write, mapped, hash given, no hash value', () => {
    const entry = read('cursor-write.json');
    expect(entry).toEqual({
      sessionId: '0c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5',
      parentSessionId: null,
      sha256: sha256Hex(bytes('cursor-write.json')),
      provider: { harness: 'cursor', agent: 'example-agent', models: ['example-model'] },
      adapter: { name: 'cursor', version: '0.1.0' },
      rules: RULES_ID,
      events: [
        {
          eventId: 'e3',
          event: 'postToolUse',
          toolName: 'Write',
          toolUseId: 't1',
          paths: [{ repoPath: 'src/a.ts', hashGiven: true }],
          completed: true,
        },
      ],
      commits: ['0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'],
      counts: {
        events: {
          afterAgentResponse: 1,
          beforeSubmitPrompt: 1,
          postToolUse: 1,
          preToolUse: 1,
          sessionEnd: 1,
        },
        unmappedPaths: 0,
        unclassifiedCommands: 0,
        unsupportedEvents: 0,
        notCompletedWrites: 0,
      },
    });
    const text = canonicalize(entry as unknown as JsonValue);
    expect(text).not.toContain(EMPTY_SHA256);
    expect(text).not.toContain('/home/dev');
    expect(text).not.toContain('Write src/a.ts');
    expect(text).not.toContain('I wrote');
  });

  it('with timeline renamed events, is refused: the events are under timeline', () => {
    expect(() => read('cursor-write-events.json')).toThrow(SessionLogError);
    expect(() => read('cursor-write-events.json')).toThrow(/timeline/);
  });
});

describe('a log the extractor refuses', () => {
  it('is not JSON', () => {
    expect(() => readSessionLog(utf8('{"sessionId": '), { root: ROOT })).toThrow(/not JSON/);
  });

  it('is JSON but not an object, or has a timeline that is not an array', () => {
    expect(() => readSessionLog(log([1, 2]), {})).toThrow(SessionLogError);
    expect(() => readSessionLog(log({ sessionId: 's', timeline: {} }), {})).toThrow(/timeline/);
  });

  it('has no sessionId string', () => {
    expect(() => readSessionLog(log({ timeline: [] }), {})).toThrow(/sessionId/);
  });
});

describe('prose', () => {
  it('a prompt and a response that say "I changed src/a.ts and all tests pass" give no event', () => {
    const entry = read('cursor-prose.json');
    expect(entry.events).toEqual([]);
    expect(entry.commits).toEqual([]);
    expect(entry.counts.events).toEqual({ afterAgentResponse: 1, beforeSubmitPrompt: 1 });
    const text = canonicalize(entry as unknown as JsonValue);
    expect(text).not.toContain('src/a.ts');
    expect(text).not.toContain('tests pass');
  });
});

describe('shell commands', () => {
  const entry = read('cursor-commands.json');
  const shells = entry.events.filter((e) => e.class !== undefined);

  it('records the class and the pattern id, never the command', () => {
    expect(shells).toEqual([
      {
        eventId: 'c1',
        event: 'preToolUse',
        toolName: 'Shell',
        toolUseId: 's1',
        class: 'test',
        pattern: 'test.package-manager',
        completed: true,
      },
      {
        eventId: 'c3',
        event: 'preToolUse',
        toolName: 'Shell',
        toolUseId: 's2',
        class: 'unclassified',
        completed: false,
      },
    ]);
    expect(entry.counts.unclassifiedCommands).toBe(1);
    const text = canonicalize(entry as unknown as JsonValue);
    expect(text).not.toContain('abc123');
    expect(text).not.toContain('pnpm');
    expect(text).not.toContain('curl');
    expect(text).not.toContain('/home/dev');
  });

  it('classifies by the first matching pattern, anchored at the start', () => {
    expect(classify('pnpm test')).toEqual({ class: 'test', pattern: 'test.package-manager' });
    expect(classify('go vet ./...')).toEqual({ class: 'lint', pattern: 'lint.go-vet' });
    expect(classify('pnpm build')).toEqual({ class: 'build', pattern: 'build.package-manager' });
    expect(classify('cd x && pnpm test')).toEqual({ class: 'unclassified' });
    expect(classify('echo tests pass')).toEqual({ class: 'unclassified' });
  });
});

describe('paths', () => {
  it('a path outside the root is unmapped: counted, recorded as null, never as written', () => {
    const entry = read('cursor-commands.json');
    const writes = entry.events.filter((e) => e.paths !== undefined);
    expect(writes.map((e) => e.paths)).toEqual([
      [{ repoPath: 'src/a.ts', hashGiven: false }],
      [{ repoPath: null, hashGiven: false }],
    ]);
    expect(entry.counts.unmappedPaths).toBe(1);
    expect(canonicalize(entry as unknown as JsonValue)).not.toContain('notes.md');
  });

  it('without a root every path is unmapped, and the counts show it', () => {
    const entry = readSessionLog(bytes('cursor-commands.json'), {});
    const paths = entry.events.flatMap((e) => e.paths ?? []);
    expect(paths).toHaveLength(2);
    expect(paths.every((p) => p.repoPath === null)).toBe(true);
    expect(entry.counts.unmappedPaths).toBe(2);
  });

  it('maps only an absolute path under the root, with no ., .. or empty segment', () => {
    expect(mapPath('/home/dev/example-repo/src/a.ts', ROOT)).toBe('src/a.ts');
    expect(mapPath('/home/dev/example-repo/src/a.ts', `${ROOT}/`)).toBe('src/a.ts');
    expect(mapPath('/home/dev/example-repo/../x.ts', ROOT)).toBeNull();
    expect(mapPath('/home/dev/example-repo//x.ts', ROOT)).toBeNull();
    expect(mapPath('/home/dev/example-repository/x.ts', ROOT)).toBeNull();
    expect(mapPath('src/a.ts', ROOT)).toBeNull();
    expect(mapPath('/home/dev/example-repo/src/a.ts', undefined)).toBeNull();
  });
});

describe('a write that never completed', () => {
  it('is its preToolUse, completed false, and counted', () => {
    const entry = read('cursor-child.json');
    expect(entry.events.map((e) => [e.eventId, e.completed, e.paths])).toEqual([
      ['b2', true, [{ repoPath: 'src/b.ts', hashGiven: false }]],
      ['b3', false, [{ repoPath: 'docs/never.md', hashGiven: false }]],
    ]);
    expect(entry.counts.notCompletedWrites).toBe(1);
    expect(entry.parentSessionId).toBe('11111111-aaaa-4bbb-8ccc-000000000001');
  });
});

describe('commits', () => {
  it('keeps 40 and 64 lowercase hex as given, and any other form as null', () => {
    const entry = readSessionLog(
      log({
        sessionId: 's',
        provider: { harness: { name: 'cursor' } },
        affectedEntities: [
          { gitCommit: 'a'.repeat(40) },
          { gitCommit: 'b'.repeat(64) },
          { gitCommit: 'ABC123 --token=abc123' },
          { other: 1 },
        ],
        timeline: [],
      }),
      {},
    );
    expect(entry.commits).toEqual(['a'.repeat(40), 'b'.repeat(64), null]);
    expect(canonicalize(entry as unknown as JsonValue)).not.toContain('abc123');
  });
});

describe('a harness with no adapter', () => {
  it('reads no event and no commit, and counts its tool events as unsupported', () => {
    const entry = readSessionLog(
      log({
        sessionId: 's',
        provider: { harness: { name: 'support-desk' } },
        affectedEntities: [{ gitCommit: 'a'.repeat(40) }],
        timeline: [
          { eventId: '1', event: 'preToolUse', tool_name: 'Write', tool_use_id: 't' },
          { eventId: '2', event: 'postToolUse', tool_name: 'Write', tool_use_id: 't' },
          { eventId: '3', event: 'sessionEnd' },
        ],
      }),
      { root: ROOT },
    );
    expect(entry.adapter).toBeNull();
    expect(entry.provider.harness).toBe('support-desk');
    expect(entry.events).toEqual([]);
    expect(entry.commits).toEqual([]);
    expect(entry.counts.unsupportedEvents).toBe(2);
  });
});

describe('the rules', () => {
  it('are named by their version and the SHA-256 over their JCS bytes', () => {
    const json = JSON.parse(
      readFileSync(new URL('./rules.json', import.meta.url), 'utf8'),
    ) as JsonValue;
    expect(RULES_ID).toEqual({
      version: (json as { version: string }).version,
      sha256: sha256Canonical(json),
    });
    expect(RULES as unknown).toEqual(json);
  });

  it('every pattern id is unique', () => {
    const ids = RULES.commandClasses.flatMap((c) => c.patterns.map((p) => p.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('spec D.17.2 states the digest of rules.json as committed', () => {
    const spec = readFileSync(new URL('../../spec/claim-format.md', import.meta.url), 'utf8');
    const start = spec.indexOf('#### D.17.2');
    const section = spec.slice(start, spec.indexOf('#### D.17.3', start));
    expect(section, `D.17.2 states ${RULES_ID.sha256}`).toContain(
      `\n\`\`\`\n${RULES_ID.sha256}\n\`\`\`\n`,
    );
    expect(section, `D.17.2 states ${RULES_ID.version}`).toContain(`\`${RULES_ID.version}\``);
  });

  it("section 16's DRAFT reasons are the DRAFT schema's observed reasons that no 0.1 row gives", () => {
    const spec = readFileSync(new URL('../../spec/claim-format.md', import.meta.url), 'utf8');
    const start = spec.indexOf('\n**DRAFT reasons.**');
    const table = spec.slice(start, spec.indexOf('\n## ', start));
    // commit_not_in_pull_request is a fail (D.17.9); head_not_in_session_logs is a session-log
    // verdict's reason only, never an observed claim's.
    const rows = [...table.matchAll(/^\| `([^`]+)` \| (unverifiable|fail) \|/gm)].map((m) => m[1]);
    const listed = rows.filter((r) => r !== 'head_not_in_session_logs');
    const schema = JSON.parse(
      readFileSync(
        new URL('../../spec/schema/record-0.2-draft.schema.json', import.meta.url),
        'utf8',
      ),
    ) as {
      $defs: {
        observedReason: { pattern: string };
        sessionLogVerdict: { properties: { reasons: { items: { pattern: string } } } };
      };
    };
    const pattern = schema.$defs.observedReason.pattern;
    const own = pattern.slice('^(?:'.length, pattern.indexOf('|file_list_truncated')).split('|');
    expect(listed).toEqual(own);
    expect(own).toHaveLength(7);
    expect(rows).toContain('head_not_in_session_logs');
    expect(schema.$defs.sessionLogVerdict.properties.reasons.items.pattern).toContain(
      'head_not_in_session_logs',
    );
  });
});

describe('determinism, and no model, network or clock', () => {
  it('the same bytes and root give the same entry, byte for byte', () => {
    const a = canonicalize(read('cursor-commands.json') as unknown as JsonValue);
    const b = canonicalize(read('cursor-commands.json') as unknown as JsonValue);
    expect(a).toBe(b);
  });

  it('no source in src/sessionlog names a network or model client, a clock or randomness', () => {
    const dir = new URL('./', import.meta.url);
    const sources = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    expect(sources.length).toBeGreaterThan(0);
    for (const file of sources) {
      const source = readFileSync(new URL(file, dir), 'utf8');
      for (const banned of ['node:http', 'node:net', 'fetch(', 'openai', 'anthropic', 'ollama']) {
        expect(source.toLowerCase(), `${file}: ${banned}`).not.toContain(banned);
      }
      for (const banned of ['Date(', 'Date.now', 'performance.now', 'hrtime', 'Math.random']) {
        expect(source, `${file}: ${banned}`).not.toContain(banned);
      }
      expect(source, `${file}: randomness`).not.toMatch(/random(UUID|Bytes|Int)/);
      const imports = [...source.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
      for (const name of imports) {
        expect(
          [
            './rules.json',
            './extract.js',
            './claude-code.js',
            '../check/types.js',
            '../spec/jcs.js',
            '../spec/json.js',
          ],
          `${file}: ${name}`,
        ).toContain(name);
      }
    }
  });
});

describe('the Claude Code converter', () => {
  const jsonl = readFileSync(join(LOGS.pathname, 'claude-code-transcript.jsonl'), 'utf8');

  it('writes timeline, not events, and drops the text', () => {
    const converted = convert(jsonl);
    expect(Object.keys(converted).sort()).toEqual([
      'parentSessionId',
      'provider',
      'sessionId',
      'timeline',
    ]);
    expect(converted.timeline.map((e) => [e.event, e.tool_name, e.tool_use_id])).toEqual([
      ['preToolUse', 'Write', 'toolu_1'],
      ['postToolUse', 'Write', 'toolu_1'],
    ]);
    const text = JSON.stringify(converted);
    expect(text).not.toContain('tests pass');
    expect(text).not.toContain('export const a');
    expect(text).not.toContain('File created successfully');
  });

  it('its output reads as one completed write', () => {
    const entry = readSessionLog(log(convert(jsonl)), { root: ROOT });
    expect(entry.adapter).toEqual({ name: 'claude-code', version: '0.1.0' });
    expect(entry.events).toEqual([
      {
        eventId: 'u3:0',
        event: 'postToolUse',
        toolName: 'Write',
        toolUseId: 'toolu_1',
        paths: [{ repoPath: 'src/a.ts', hashGiven: false }],
        completed: true,
      },
    ]);
  });

  it('refuses a line that is not JSON', () => {
    expect(() => convert('{"type":')).toThrow(/line 1/);
  });
});

// DRAFT 0.2.0 (D.17.10): the form `dunstan session-log` writes. Paths are relative to the
// repository's root and commands are named by class and pattern; a log without the marker is read
// exactly as before.
describe('a trimmed log (dunstanSessionLog "0.1")', () => {
  const event = (tool: string, id: string, input: Record<string, string>) => [
    { eventId: `${id}a`, event: 'preToolUse', tool_name: tool, tool_use_id: id, tool_input: input },
    {
      eventId: `${id}b`,
      event: 'postToolUse',
      tool_name: tool,
      tool_use_id: id,
      tool_input: input,
    },
  ];
  const trimmedLog = (marker: boolean, timeline: unknown[]) =>
    log({
      ...(marker ? { dunstanSessionLog: '0.1' } : {}),
      sessionId: 's',
      provider: { harness: { name: 'claude-code' } },
      timeline,
    });
  const timeline = [
    ...event('Write', 'w1', { file_path: 'src/a.ts' }),
    ...event('Write', 'w2', { file_path: '../outside.md' }),
    ...event('Write', 'w3', { file_path: '/abs/src/a.ts' }),
    ...event('Bash', 'b1', { commandClass: 'test', commandPattern: 'test.package-manager' }),
    ...event('Bash', 'b2', { commandClass: 'build', commandPattern: 'test.package-manager' }),
    ...event('Bash', 'b3', { commandClass: 'unclassified' }),
    ...event('Bash', 'b4', { commandClass: 'lint' }),
  ];

  it('maps a relative path as it is, never one with .. or an absolute one', () => {
    const entry = readSessionLog(trimmedLog(true, timeline), { root: ROOT });
    expect(entry.events.filter((e) => e.paths).map((e) => e.paths?.[0]?.repoPath)).toEqual([
      'src/a.ts',
      null,
      null,
    ]);
    expect(entry.counts.unmappedPaths).toBe(2);
  });

  it('reads a class back only with a pattern of that class; anything else is unclassified', () => {
    const entry = readSessionLog(trimmedLog(true, timeline), {});
    expect(entry.events.filter((e) => e.class).map((e) => [e.class, e.pattern])).toEqual([
      ['test', 'test.package-manager'],
      ['unclassified', undefined],
      ['unclassified', undefined],
      ['unclassified', undefined],
    ]);
    expect(entry.counts.unclassifiedCommands).toBe(3);
  });

  it('without the marker, a log is read as before: relative paths unmapped, no class read', () => {
    const entry = readSessionLog(trimmedLog(false, timeline), { root: ROOT });
    expect(entry.events.filter((e) => e.paths).map((e) => e.paths?.[0]?.repoPath)).toEqual([
      null,
      null,
      null,
    ]);
    expect(entry.events.filter((e) => e.class)).toEqual([]);
  });

  it('no hand-written fixture carries the marker, so each reads as on main', () => {
    for (const name of readdirSync(LOGS).filter((f) => f.endsWith('.json'))) {
      expect(JSON.parse(bytes(name).toString('utf8')), name).not.toHaveProperty(
        'dunstanSessionLog',
      );
    }
  });

  it('the rules, and so their digest, are unchanged', () => {
    expect(RULES_ID.version).toBe('session-log-rules-0.1.0');
  });
});
