// Which pull requests the hosted check makes a record for, from what the pull request itself shows
// (docs/hosted.md, "Plans"): A an agent account as author, B a tool's signature line in the body, C a
// handback block in the body, D the customer's label; and the customer's "do not check" label, which
// overrides all four. Commit messages are not read yet, so that source is never reported as read.

import { describe, expect, it } from 'vitest';
import {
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
