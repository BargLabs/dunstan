// The session-log extractor and the transcript converter, on hand-made fixtures only. No test reads
// a real session log or transcript, and none reaches the network.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { sha256Canonical } from '../../src/spec/jcs.ts';
import { convert } from './claude-code.mjs';
import { extract, loadRules, rulesDigest } from './extract.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, 'fixtures');
const ROOT = '/home/dev/example-repo';
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const fixture = (name) => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));
const run = (name, options = {}) => extract(fixture(name), { repoRoot: ROOT, ...options });
const ofKind = (out, kind) => out.claims.filter((c) => c.kind === kind);

describe('file_written', () => {
  it('a Write with a null pre hash and the empty-input post hash is one mapped claim, hash given, no hash value', () => {
    const out = run('cursor-write.json');
    const written = ofKind(out, 'file_written');
    expect(written).toEqual([
      {
        kind: 'file_written',
        sessionId: 'session-write',
        eventId: 'e2',
        value: 'src/a.ts',
        mapped: true,
        completed: true,
        hashGiven: true,
      },
    ]);
    expect(JSON.stringify(out)).not.toContain(EMPTY_SHA256);
    expect(out.counts.unmappedPaths).toBe(0);
    expect(out.counts.notCompletedWrites).toBe(0);
  });

  it('a Write with a preToolUse and no postToolUse is not_completed', () => {
    const out = run('cursor-not-completed.json');
    expect(ofKind(out, 'file_written')).toEqual([
      {
        kind: 'file_written',
        sessionId: 'session-not-completed',
        eventId: 'e1',
        value: 'src/b.ts',
        mapped: true,
        completed: false,
        hashGiven: false,
        note: 'not_completed',
      },
    ]);
    expect(out.counts.notCompletedWrites).toBe(1);
  });

  it('a path outside the root, and one that would need .., are both unmapped, with no repository path', () => {
    const out = run('cursor-unmapped.json');
    const written = ofKind(out, 'file_written');
    expect(written).toHaveLength(2);
    for (const c of written) {
      expect(c.mapped).toBe(false);
      expect(c.value).toBeNull();
      expect(c.note).toBe('unmapped');
    }
    expect(out.counts.unmappedPaths).toBe(2);
    expect(JSON.stringify(out)).not.toContain('other/x.ts');
  });

  it('without --repo-root no path is mapped', () => {
    const out = extract(fixture('cursor-write.json'), {});
    expect(ofKind(out, 'file_written')[0]).toMatchObject({ mapped: false, value: null });
  });
});

describe('commit_produced', () => {
  it('a 40-hex and a 64-hex gitCommit are sha1 and sha256', () => {
    const out = run('cursor-write.json');
    expect(ofKind(out, 'commit_produced')).toEqual([
      {
        kind: 'commit_produced',
        sessionId: 'session-write',
        eventId: null,
        value: '0123456789abcdef0123456789abcdef01234567',
        note: 'sha1',
      },
      {
        kind: 'commit_produced',
        sessionId: 'session-write',
        eventId: null,
        value: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        note: 'sha256',
      },
    ]);
  });

  it('any other form is unrecognised_form', () => {
    const log = { ...fixture('cursor-write.json'), affectedEntities: [{ gitCommit: 'ABC123' }] };
    expect(ofKind(extract(log, { repoRoot: ROOT }), 'commit_produced')[0].note).toBe(
      'unrecognised_form',
    );
  });
});

describe('command_run', () => {
  const out = run('cursor-commands.json');
  const byCommand = Object.fromEntries(ofKind(out, 'command_run').map((c) => [c.value, c]));

  it('npm test, pnpm test, pytest -q and go test ./... are test commands', () => {
    for (const command of ['npm test', 'pnpm test', 'pytest -q', 'go test ./...']) {
      expect(byCommand[command].class).toBe('test');
    }
  });

  it('echo tests pass is unclassified', () => {
    expect(byCommand['echo tests pass'].class).toBe('unclassified');
    expect(out.counts.unclassifiedCommands).toBe(1);
  });

  it('completed comes from a matching postToolUse, and an exit status only from a numeric field', () => {
    expect(byCommand['npm test']).toEqual({
      kind: 'command_run',
      sessionId: 'session-commands',
      eventId: 'e1',
      value: 'npm test',
      class: 'test',
      completed: true,
      exitStatus: 0,
    });
    // Its output says "exit code 1"; nothing is read from output text.
    expect(byCommand['pnpm test'].completed).toBe(true);
    expect(byCommand['pnpm test']).not.toHaveProperty('exitStatus');
    expect(byCommand['pytest -q'].completed).toBe(false);
    // A string "0" is not a numeric field.
    expect(byCommand['go test ./...']).not.toHaveProperty('exitStatus');
  });

  it('a command that is not a string proposes nothing', () => {
    expect(ofKind(out, 'command_run')).toHaveLength(5);
  });
});

describe('prose', () => {
  it('a prompt and a response that say "I changed src/a.ts and all tests pass" propose nothing', () => {
    const out = run('cursor-prose.json');
    expect(out.claims.filter((c) => c.kind !== 'provider')).toEqual([]);
    expect(out.claims.every((c) => c.eventId === null)).toBe(true);
    const text = JSON.stringify(out);
    expect(text).not.toContain('src/a.ts');
    expect(text).not.toContain('tests pass');
    expect(out.counts.events).toEqual({ afterAgentResponse: 1, beforeSubmitPrompt: 1 });
  });
});

describe('provider', () => {
  it('records harness, agent and model names as given', () => {
    expect(ofKind(run('cursor-write.json'), 'provider')).toEqual([
      {
        kind: 'provider',
        sessionId: 'session-write',
        eventId: null,
        value: { harness: 'cursor', agent: 'example-agent', models: ['example-model'] },
      },
    ]);
  });
});

describe('an unknown harness', () => {
  it('proposes nothing and counts every tool event as unsupported_harness', () => {
    const out = run('unknown-harness.json');
    expect(out.adapter).toBeNull();
    expect(out.claims).toEqual([]);
    expect(out.counts.toolEvents).toEqual({ unsupported_harness: 3 });
    expect(out.counts.events).toEqual({ postToolUse: 1, preToolUse: 2, sessionEnd: 1 });
  });
});

describe('--pr-files', () => {
  it('lists the path written and not in the pull request, and the one in it and not written', () => {
    const out = run('cursor-two-files.json', { prFiles: fixture('pr-files.json') });
    expect(out.comparison).toEqual({
      writtenNotInPullRequest: ['docs/c.md'],
      inPullRequestNotWritten: ['src/b.ts'],
    });
  });

  it('is absent without --pr-files', () => {
    expect(run('cursor-two-files.json')).not.toHaveProperty('comparison');
  });
});

describe('counts', () => {
  it('counts events, tool events by outcome and claims by kind', () => {
    const out = run('cursor-write.json');
    expect(out.counts).toEqual({
      events: { postToolUse: 1, preToolUse: 1, sessionEnd: 1 },
      toolEvents: { write: 2 },
      claims: { commit_produced: 2, file_written: 1, provider: 1 },
      unclassifiedCommands: 0,
      unmappedPaths: 0,
      notCompletedWrites: 0,
    });
    expect(run('cursor-commands.json').counts.toolEvents).toEqual({ shell: 10 });
  });
});

describe('determinism and the rules digest', () => {
  const cli = (...args) =>
    spawnSync(process.execPath, [join(HERE, 'extract.mjs'), ...args], { encoding: 'utf8' });

  it('the same input gives identical bytes, from the function and from the CLI', () => {
    const a = JSON.stringify(run('cursor-commands.json'));
    const b = JSON.stringify(run('cursor-commands.json'));
    expect(a).toBe(b);
    const args = [
      join(FIXTURES, 'cursor-two-files.json'),
      '--repo-root',
      ROOT,
      '--pr-files',
      join(FIXTURES, 'pr-files.json'),
    ];
    const first = cli(...args);
    const second = cli(...args);
    expect(first.status).toBe(0);
    expect(first.stdout).toBe(second.stdout);
    expect(JSON.parse(first.stdout).comparison.inPullRequestNotWritten).toEqual(['src/b.ts']);
  });

  it('the CLI refuses a missing --repo-root and an unknown argument', () => {
    expect(cli(join(FIXTURES, 'cursor-write.json')).status).not.toBe(0);
    expect(cli(join(FIXTURES, 'cursor-write.json'), '--repo-root', ROOT, '--x').status).not.toBe(0);
  });

  it('the digest is sha256Canonical over rules.json, the one src/spec/jcs.ts computes', () => {
    const rules = loadRules();
    const out = run('cursor-write.json');
    expect(out.rules).toEqual({ version: rules.version, sha256: sha256Canonical(rules) });
    expect(rulesDigest(rules)).toBe(sha256Canonical(rules));
  });

  it('one change to rules.json changes the digest', () => {
    const rules = loadRules();
    const changed = structuredClone(rules);
    changed.adapters['claude-code'].writeTools.push('Rename');
    expect(rulesDigest(changed)).not.toBe(rulesDigest(rules));
    expect(
      extract(fixture('cursor-write.json'), { repoRoot: ROOT, rules: changed }).rules.sha256,
    ).toBe(sha256Canonical(changed));
  });

  it('README.md states the digest of rules.json as committed', () => {
    const readme = readFileSync(join(HERE, 'README.md'), 'utf8');
    const stated = readme.match(/\n```\n([0-9a-f]{64})\n```\n/);
    expect(stated?.[1]).toBe(sha256Canonical(loadRules()));
  });
});

describe('the output on each fixture', () => {
  const expected = fixture('expected.json');
  const without = ({ extractor, rules, ...rest }) => {
    expect(extractor).toBe('session-log-2026-12');
    expect(rules.sha256).toBe(sha256Canonical(loadRules()));
    return rest;
  };

  it('is fixtures/expected.json, apart from the rules digest', () => {
    for (const name of Object.keys(expected)) {
      let out;
      if (name === 'claude-code-transcript.jsonl') {
        out = extract(convert(readFileSync(join(FIXTURES, name), 'utf8')), { repoRoot: ROOT });
      } else if (name.endsWith(' --pr-files pr-files.json')) {
        out = run(name.split(' ')[0], { prFiles: fixture('pr-files.json') });
      } else {
        out = run(name);
      }
      expect(without(out), name).toEqual(expected[name]);
    }
  });
});

describe('the Claude Code converter', () => {
  const jsonl = readFileSync(join(FIXTURES, 'claude-code-transcript.jsonl'), 'utf8');

  it('gives one preToolUse and one postToolUse and drops the text', () => {
    const log = convert(jsonl);
    expect(log.sessionId).toBe('session-cc');
    expect(log.provider.harness.name).toBe('claude-code');
    expect(log).not.toHaveProperty('affectedEntities');
    expect(log.events.map((e) => [e.event, e.tool_name, e.tool_use_id])).toEqual([
      ['preToolUse', 'Write', 'toolu_1'],
      ['postToolUse', 'Write', 'toolu_1'],
    ]);
    const text = JSON.stringify(log);
    expect(text).not.toContain('tests pass');
    expect(text).not.toContain('export const a');
    expect(text).not.toContain('File created successfully');
  });

  it('its output goes through the extractor as one written file', () => {
    const out = extract(convert(jsonl), { repoRoot: ROOT });
    expect(ofKind(out, 'file_written')).toEqual([
      {
        kind: 'file_written',
        sessionId: 'session-cc',
        eventId: 'u3:0',
        value: 'src/a.ts',
        mapped: true,
        completed: true,
        hashGiven: false,
      },
    ]);
  });
});

describe('no model, network or clock', () => {
  it('neither source names a network or model client, a clock or randomness', () => {
    for (const file of ['extract.mjs', 'claude-code.mjs']) {
      const source = readFileSync(join(HERE, file), 'utf8');
      for (const banned of [
        'node:http',
        'node:https',
        'node:net',
        'fetch(',
        'openai',
        'anthropic',
        'ollama',
      ]) {
        expect(source.toLowerCase(), `${file}: ${banned}`).not.toContain(banned);
      }
      for (const banned of ['Date(', 'Date.now', 'performance.now', 'hrtime', 'Math.random']) {
        expect(source, `${file}: ${banned}`).not.toContain(banned);
      }
      expect(source, `${file}: randomness`).not.toMatch(/random(UUID|Bytes|Int)/);
      const imports = [...source.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
      for (const name of imports)
        expect(['node:crypto', 'node:fs', 'node:url', 'node:path', './extract.mjs']).toContain(
          name,
        );
    }
  });
});
