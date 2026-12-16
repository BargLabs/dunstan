// Commit trailers (DRAFT 0.2.0, spec D.16): the trailer block of a commit message's body, found by
// git's own rules (git-interpret-trailers(1), DESCRIPTION), and the three keys kept from it.
//
// Each case names the part of git's documentation it follows. Where git is installed, every case's
// message is also given to `git interpret-trailers --parse --no-divider`, with no user or system
// configuration, and the trailers it prints are the ones `trailerLines` finds, before the three keys
// are chosen and the limits applied.

import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { parseTrailers, trailerLines } from './trailers.js';

const URL_ = 'https://github.com/example-org/example-repo/agent-sessions/0f1e2d3c-4b5a-6978';
const ME = 'example-user <1+example-user@users.noreply.github.com>';
const BOT = 'Copilot <2+Copilot@users.noreply.github.com>';

// The body as GitHub's `messageBody` gives it: the message after its first line and the blank line.
const CASES: Record<string, string> = {
  // "the last two lines starting with "Signed-off-by" are trailers": the last paragraph, all
  // trailers (rule (i)). Keys are matched without regard to case.
  copilot: `Fixes the parser for nested blocks.\n\nAgent-Logs-Url: ${URL_}\nCo-authored-by: ${ME}\nCo-authored-by: ${BOT}\n`,
  // A body with no trailer block. The first line, `Area: subject`, is not in the body.
  'no block': 'The area changes here.\nIt names no one.\n',
  // "The group must be preceded by one or more empty (or whitespace-only) lines" and be at the end
  // of the input: a trailer in a paragraph that is not the last is not in the group.
  'not the last paragraph': `Co-authored-by: ${ME}\n\nThe last paragraph is prose.\n`,
  // A trailer block of trailers only, one of them a key that is not kept.
  'signed off': `Body.\n\nSigned-off-by: ${ME}\nAssisted-by: ${BOT}\n`,
  // "contains at least one Git-generated or user-configured trailer and consists of at least 25%
  // trailers" (rule (ii)): Signed-off-by is Git-generated, 2 of 4 lines are trailers.
  'quarter rule': `Body.\n\nSigned-off-by: ${ME}\nsome prose in the block\nmore prose\nCo-authored-by: ${BOT}\n`,
  // The same group without a Git-generated trailer is not all trailers, so it is no group.
  'no quarter rule': `Body.\n\nsome prose in the block\nmore prose\nCo-authored-by: ${BOT}\n`,
  // "The <value> may be split over multiple lines with each subsequent line starting with at least
  // one whitespace": one value, unfolded as --parse (--unfold) does.
  continuation: `Body.\n\nCo-authored-by: example-user\n  <1+example-user@users.noreply.github.com>\n`,
  // "any number of regular space and tab characters are allowed between the <key> and the
  // separator"; "There can be whitespaces before, inside or after the <value>".
  'space before separator': `Body.\n\nAssisted-By \t:   ${BOT}   \n`,
  // "there can be no whitespace before or inside the <key>": an indented line in a paragraph of
  // its own is no trailer, and a key with a space inside is none either.
  'space in key': 'Body.\n\nCo authored-by: someone\n',
  // A trailing blank line and spaces after the block do not move it.
  'trailing blank lines': `Body.\n\nCo-authored-by: ${ME}\n\n   \n`,
  'http link': 'Body.\n\nAgent-Logs-Url: http://example.com/logs/1\n',
  'not a url': 'Body.\n\nAgent-Logs-Url: see the session\n',
  'many trailers': `Body.\n\n${Array.from({ length: 23 }, (_, i) => `Co-authored-by: person-${i} <p${i}@example.com>`).join('\n')}\n`,
  'long value': `Body.\n\nAssisted-by: ${'x'.repeat(600)}\n`,
  // A body that is only trailers: its one paragraph follows the blank line after the first line.
  'only trailers': `Co-authored-by: ${ME}\n`,
  empty: '',
};

describe('trailerLines: the trailer block as git finds it', () => {
  it('reads the last paragraph of the body when it is all trailers', () => {
    expect(trailerLines(CASES.copilot as string)).toEqual([
      { key: 'Agent-Logs-Url', value: URL_ },
      { key: 'Co-authored-by', value: ME },
      { key: 'Co-authored-by', value: BOT },
    ]);
  });

  it.each(['no block', 'not the last paragraph', 'no quarter rule', 'space in key', 'empty'])(
    '%s: no trailer block',
    (name) => {
      expect(trailerLines(CASES[name] as string)).toEqual([]);
    },
  );

  it('takes a group with a Git-generated trailer that is at least 25% trailers', () => {
    expect(trailerLines(CASES['quarter rule'] as string)).toEqual([
      { key: 'Signed-off-by', value: ME },
      { key: 'Co-authored-by', value: BOT },
    ]);
  });

  it('unfolds a continuation line into one value', () => {
    expect(trailerLines(CASES.continuation as string)).toEqual([
      { key: 'Co-authored-by', value: 'example-user <1+example-user@users.noreply.github.com>' },
    ]);
  });

  it('allows spaces and tabs between the key and the separator, and trims the value', () => {
    expect(trailerLines(CASES['space before separator'] as string)).toEqual([
      { key: 'Assisted-By', value: BOT },
    ]);
  });
});

describe('parseTrailers: the three keys, at most 20 of 500 characters each', () => {
  it('keeps a Copilot-style block: the link and two co-authors, keys matched without regard to case', () => {
    expect(parseTrailers(CASES.copilot as string)).toEqual({
      trailers: [
        { key: 'Agent-Logs-Url', value: URL_ },
        { key: 'Co-Authored-By', value: ME },
        { key: 'Co-Authored-By', value: BOT },
      ],
      leftOut: { trailers: 0, characters: 0 },
    });
  });

  it.each(['no block', 'not the last paragraph', 'no quarter rule', 'empty'])(
    '%s: nothing kept',
    (name) => {
      expect(parseTrailers(CASES[name] as string)).toEqual({
        trailers: [],
        leftOut: { trailers: 0, characters: 0 },
      });
    },
  );

  it('never reads the first line: a body is all it is given, and the headline is not in it', () => {
    // The commit `Co-authored-by: someone` has that line as its first line and an empty body.
    expect(parseTrailers('').trailers).toEqual([]);
  });

  it('keeps no key but the three', () => {
    expect(parseTrailers(CASES['signed off'] as string).trailers).toEqual([
      { key: 'Assisted-by', value: BOT },
    ]);
    expect(parseTrailers(CASES['quarter rule'] as string).trailers).toEqual([
      { key: 'Co-Authored-By', value: BOT },
    ]);
  });

  it('keeps an Agent-Logs-Url that is not an absolute https URL, noted "not a link"', () => {
    expect(parseTrailers(CASES['http link'] as string).trailers).toEqual([
      { key: 'Agent-Logs-Url', value: 'http://example.com/logs/1', note: 'not a link' },
    ]);
    expect(parseTrailers(CASES['not a url'] as string).trailers).toEqual([
      { key: 'Agent-Logs-Url', value: 'see the session', note: 'not a link' },
    ]);
  });

  it('keeps the first 20 and counts the rest left out', () => {
    const parsed = parseTrailers(CASES['many trailers'] as string);
    expect(parsed.trailers).toHaveLength(20);
    expect(parsed.trailers[19]).toEqual({
      key: 'Co-Authored-By',
      value: 'person-19 <p19@example.com>',
    });
    expect(parsed.leftOut).toEqual({ trailers: 3, characters: 0 });
  });

  it('cuts a value to 500 characters and counts the characters left out', () => {
    expect(parseTrailers(CASES['long value'] as string)).toEqual({
      trailers: [{ key: 'Assisted-by', value: 'x'.repeat(500) }],
      leftOut: { trailers: 0, characters: 100 },
    });
  });

  it('counts characters as code points, never cutting one in two', () => {
    const parsed = parseTrailers(`Body.\n\nAssisted-by: ${'😀'.repeat(501)}\n`);
    expect([...(parsed.trailers[0]?.value ?? '')]).toHaveLength(500);
    expect(parsed.leftOut.characters).toBe(1);
  });

  it('notes a cut link "not a link": it is no longer the link the commit declares', () => {
    const long = `https://example.com/${'a'.repeat(600)}`;
    const parsed = parseTrailers(`Body.\n\nAgent-Logs-Url: ${long}\n`);
    expect(parsed.trailers[0]?.note).toBe('not a link');
  });

  it('reads a block after the body only, whatever the body before it holds', () => {
    expect(parseTrailers(CASES['only trailers'] as string).trailers).toEqual([
      { key: 'Co-Authored-By', value: ME },
    ]);
    expect(parseTrailers(CASES['trailing blank lines'] as string).trailers).toEqual([
      { key: 'Co-Authored-By', value: ME },
    ]);
  });
});

// git itself, where it is installed, with no configuration but its defaults.
function gitParse(body: string): string[] | undefined {
  try {
    const out = execFileSync('git', ['interpret-trailers', '--parse', '--no-divider'], {
      input: `Subject line\n\n${body}`,
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      cwd: '/',
      encoding: 'utf8',
    });
    return out.split('\n').filter((l) => l !== '');
  } catch {
    return undefined;
  }
}

const git = gitParse('Body.\n\nKey: value\n');

describe.skipIf(git === undefined)(
  'trailerLines agrees with git interpret-trailers --parse',
  () => {
    it.each(Object.keys(CASES))('%s', (name) => {
      const body = CASES[name] as string;
      expect(trailerLines(body).map((t) => `${t.key}: ${t.value}`)).toEqual(gitParse(body));
    });
  },
);
