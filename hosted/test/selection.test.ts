// Which pull requests the hosted check makes a record for, from what the pull request itself shows
// (docs/hosted.md, "Plans"): A an agent account as author, B a tool's signature line in the body, C a
// handback block in the body, D the customer's label, E a posted session log that shows work; and the
// customer's "do not check" label, which overrides all five. Commit messages are not read yet, so
// that source is never reported as read.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { SessionLogEntry, SessionLogEvent } from '../../src/check/types.js';
import { RULES_ID } from '../../src/sessionlog/extract.js';
import { observedClaimShapes, showsWork } from '../../src/sessionlog/observed.js';
import {
  agentAccountsFor,
  type PullRequestFacts,
  parseAgentAccounts,
  pullRequestFacts,
  selectPullRequest,
} from '../src/selection.js';
import { recorded } from './support.js';

const AGENTS = parseAgentAccounts('["copilot-swe-agent[bot]", "devin-ai-integration[bot]"]');

function facts(over: Partial<PullRequestFacts> = {}): PullRequestFacts {
  return {
    repository: 'example-org/example-repo',
    author: 'octocat',
    body: 'Please pull these awesome changes in!',
    labels: ['bug'],
    state: 'open',
    mergedAt: null,
    ...over,
  };
}

describe('selectPullRequest', () => {
  it('finds no signal on a person’s pull request, and says which sources it read', () => {
    const s = selectPullRequest(facts(), AGENTS);
    expect(s).toEqual({
      signals: [],
      signalsRead: ['agent_account', 'tool_signature_body', 'handback_block', 'customer_label'],
      excluded: false,
    });
  });

  it('admits on each of A, B in the body, C and D alone', () => {
    expect(selectPullRequest(facts({ author: 'Copilot-SWE-Agent[bot]' }), AGENTS).signals).toEqual([
      'agent_account',
    ]);
    expect(
      selectPullRequest(
        facts({
          body: 'Fix.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n',
        }),
        AGENTS,
      ).signals,
    ).toEqual(['tool_signature_body']);
    expect(
      selectPullRequest(
        facts({ body: 'Fix.\n\nCo-Authored-By: Claude <noreply@anthropic.com>' }),
        AGENTS,
      ).signals,
    ).toEqual(['tool_signature_body']);
    expect(
      selectPullRequest(
        facts({ body: 'Done.\n\n```dunstan-handback\n{"dunstan":"0.1"}\n```\n' }),
        AGENTS,
      ).signals,
    ).toEqual(['handback_block']);
    expect(selectPullRequest(facts({ labels: ['bug', 'Darz:Check'] }), AGENTS).signals).toEqual([
      'customer_label',
    ]);
  });

  it('does not count a tool named in prose, or a signature or block left in an HTML comment', () => {
    for (const body of [
      'I tried this with Claude Code first, then rewrote it by hand.',
      '<!-- 🤖 Generated with [Claude Code](https://claude.com/claude-code) -->\nFix.',
      '<!--\n```dunstan-handback\n{"dunstan":"0.1"}\n```\n-->\nFix.',
    ]) {
      expect(selectPullRequest(facts({ body }), AGENTS).signals).toEqual([]);
    }
  });

  it('excludes a pull request labelled "do not check", whatever else it shows', () => {
    for (const label of ['do not check', 'Do Not Check', 'darz:do-not-check']) {
      const s = selectPullRequest(
        facts({
          author: 'copilot-swe-agent[bot]',
          body: '```dunstan-handback\n{}\n```',
          labels: ['darz:check', label],
        }),
        AGENTS,
      );
      expect(s.excluded).toBe(true);
    }
  });

  it('leaves A unread when no agent-account list is configured, and reads an empty body', () => {
    const s = selectPullRequest(facts({ author: 'copilot-swe-agent[bot]', body: null }), null);
    expect(s.signalsRead).toEqual(['tool_signature_body', 'handback_block', 'customer_label']);
    expect(s.signals).toEqual([]);
  });
});

// Signal E (session_log): the request's session logs, as the extractor read them. A log with a
// commit or a written file matches; one with only commands does not. With no logs E is not read.
function entry(over: Partial<SessionLogEntry> = {}): SessionLogEntry {
  return {
    sessionId: 'session-1',
    parentSessionId: null,
    sha256: '0'.repeat(64),
    provider: { harness: 'cursor', agent: null, models: [] },
    adapter: { name: 'cursor', version: '0.1.0' },
    rules: RULES_ID,
    events: [],
    commits: [],
    counts: {
      events: {},
      unmappedPaths: 0,
      unclassifiedCommands: 0,
      unsupportedEvents: 0,
      notCompletedWrites: 0,
    },
    ...over,
  };
}
const COMMAND: SessionLogEvent = {
  eventId: 'c1',
  event: 'preToolUse',
  toolName: 'Shell',
  toolUseId: 's1',
  class: 'test',
  pattern: 'test.package-manager',
  completed: true,
};
const WRITE: SessionLogEvent = {
  eventId: 'w1',
  event: 'postToolUse',
  toolName: 'Write',
  toolUseId: 'w1',
  paths: [{ repoPath: 'src/a.ts', hashGiven: false }],
  completed: true,
};
const COMMITTED = entry({ commits: ['a11ce5e0c0ffee00d00dfeed0000111122223333'] });
const WROTE = entry({ events: [WRITE] });
const RAN = entry({ events: [COMMAND] });
const READ_ALL = [
  'agent_account',
  'tool_signature_body',
  'handback_block',
  'customer_label',
  'session_log',
];

describe('selectPullRequest, signal E (session_log)', () => {
  it('matches a log that gives a commit, and one that gives a written file, with no other sign', () => {
    for (const log of [COMMITTED, WROTE]) {
      expect(selectPullRequest(facts(), AGENTS, [log])).toEqual({
        signals: ['session_log'],
        signalsRead: READ_ALL,
        excluded: false,
      });
    }
  });

  it('does not match a log that gives only commands, and still lists E as read', () => {
    expect(selectPullRequest(facts(), AGENTS, [RAN])).toEqual({
      signals: [],
      signalsRead: READ_ALL,
      excluded: false,
    });
  });

  it('matches when one of two logs shows work', () => {
    expect(selectPullRequest(facts(), AGENTS, [RAN, WROTE]).signals).toEqual(['session_log']);
    expect(selectPullRequest(facts(), AGENTS, [COMMITTED, RAN]).signals).toEqual(['session_log']);
  });

  it('does not read E without session logs: the answer is the four-source one, unchanged', () => {
    const without = selectPullRequest(facts(), AGENTS);
    expect(without.signalsRead).toEqual(READ_ALL.slice(0, 4));
    expect(selectPullRequest(facts(), AGENTS, undefined)).toEqual(without);
  });

  it('lists session_log last, after the other signals that matched', () => {
    const s = selectPullRequest(
      facts({ author: 'copilot-swe-agent[bot]', labels: ['darz:check'] }),
      AGENTS,
      [COMMITTED],
    );
    expect(s.signals).toEqual(['agent_account', 'customer_label', 'session_log']);
    expect(s.signalsRead.at(-1)).toBe('session_log');
  });

  it('is overridden by the exclusion label, like the other four', () => {
    for (const label of ['do not check', 'darz:do-not-check']) {
      const s = selectPullRequest(facts({ labels: [label] }), AGENTS, [COMMITTED, WROTE]);
      expect(s.excluded).toBe(true);
      expect(s.signals).toEqual(['session_log']);
    }
  });

  it('uses the meter’s rule: it matches exactly when showsWork does over the logs’ claims', () => {
    for (const logs of [[COMMITTED], [WROTE], [RAN], [RAN, RAN], [RAN, WROTE], [entry()]]) {
      expect(selectPullRequest(facts(), AGENTS, logs).signals.includes('session_log')).toBe(
        showsWork(observedClaimShapes(logs)),
      );
    }
  });
});

describe('parseAgentAccounts', () => {
  it('reads a JSON list of logins, and refuses anything else as unconfigured', () => {
    expect(parseAgentAccounts(undefined)).toBeNull();
    expect(parseAgentAccounts('')).toBeNull();
    expect(parseAgentAccounts('{"a":1}')).toBeNull();
    expect(parseAgentAccounts('[]')).toBeNull();
    expect(parseAgentAccounts('["has space"]')).toBeNull();
    expect([...(parseAgentAccounts('["Codex[bot]"]') ?? [])]).toEqual(['codex[bot]']);
  });
});

describe('pullRequestFacts', () => {
  it('reads author, body, labels and merge state from GitHub’s pull request answer', () => {
    expect(pullRequestFacts(JSON.parse(recorded('pull')))).toEqual({
      repository: 'example-org/example-repo',
      author: 'octocat',
      body: 'Please pull these awesome changes in!',
      labels: ['bug'],
      state: 'open',
      mergedAt: null,
      repositoryId: 1296269,
      headSha: '6dcb09b5b57875f334f61aebed695e2e4193db5e',
    });
  });

  it('refuses an answer in another shape rather than guess', () => {
    expect(pullRequestFacts(null)).toBeNull();
    expect(pullRequestFacts({ state: 'open' })).toBeNull();
    const pull = JSON.parse(recorded('pull'));
    expect(pullRequestFacts({ ...pull, labels: 'bug' })).toBeNull();
    expect(pullRequestFacts({ ...pull, merged_at: 7 })).toBeNull();
  });
});

// The published agent-account list (docs/hosted.md, "Plans"): hosted/agent-accounts.json, which the
// Worker imports at build time and reads when AGENT_ACCOUNTS is unset. A plain JSON list, so another
// service's variable can be set from the same bytes.
const PUBLISHED_TEXT = readFileSync(new URL('../agent-accounts.json', import.meta.url), 'utf8');
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;

describe('hosted/agent-accounts.json', () => {
  it('is a non-empty JSON list of distinct GitHub logins, case ignored', () => {
    const list: unknown = JSON.parse(PUBLISHED_TEXT);
    expect(Array.isArray(list)).toBe(true);
    const logins = list as unknown[];
    expect(logins.length).toBeGreaterThan(0);
    for (const login of logins) {
      expect(typeof login).toBe('string');
      expect(login).toMatch(LOGIN);
      expect(parseAgentAccounts(JSON.stringify([login]))).not.toBeNull();
    }
    const lower = logins.map((l) => (l as string).toLowerCase());
    expect(new Set(lower).size).toBe(lower.length);
    expect(parseAgentAccounts(PUBLISHED_TEXT)?.size).toBe(logins.length);
  });

  it('holds the ruled list, and not the ordinary user account copilot-swe-agent', () => {
    expect(JSON.parse(PUBLISHED_TEXT)).toEqual([
      'Copilot',
      'copilot-swe-agent[bot]',
      'devin-ai-integration[bot]',
      'google-labs-jules[bot]',
      'cursor[bot]',
      'chatgpt-codex-connector[bot]',
      'claude[bot]',
      'factory-droid[bot]',
      'amazon-q-developer[bot]',
      'codegen-sh[bot]',
    ]);
    expect(agentAccountsFor(undefined)?.has('copilot-swe-agent')).toBe(false);
  });
});

describe('agentAccountsFor', () => {
  it('reads the published list when AGENT_ACCOUNTS is unset or empty', () => {
    const published = parseAgentAccounts(PUBLISHED_TEXT);
    expect(agentAccountsFor(undefined)).toEqual(published);
    expect(agentAccountsFor('')).toEqual(published);
    const s = selectPullRequest(facts({ author: 'Copilot' }), agentAccountsFor(undefined));
    expect(s.signals).toEqual(['agent_account']);
  });

  it('reads only AGENT_ACCOUNTS when it is set to a valid list', () => {
    const accounts = agentAccountsFor('["someone-else[bot]"]');
    expect([...(accounts ?? [])]).toEqual(['someone-else[bot]']);
    expect(selectPullRequest(facts({ author: 'Copilot' }), accounts).signals).toEqual([]);
  });

  it('leaves A unread when AGENT_ACCOUNTS is set but invalid, never falling back to the file', () => {
    for (const raw of ['not json', '[]', '{"a":1}', '["has space"]', ' ']) {
      expect(agentAccountsFor(raw)).toBeNull();
    }
  });
});
