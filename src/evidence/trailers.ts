// Commit trailers (DRAFT 0.2.0, spec D.16): the trailer block of a commit message's body, found by
// git's own rules, and the three keys a record keeps from it. Pure: nothing here reads the network,
// and nothing a trailer names is fetched, followed or resolved.
//
// git-interpret-trailers(1), DESCRIPTION: "Existing trailers are extracted from the input by looking
// for a group of one or more lines that (i) is all trailers, or (ii) contains at least one
// Git-generated or user-configured trailer and consists of at least 25% trailers. The group must be
// preceded by one or more empty (or whitespace-only) lines. The group must either be at the end of
// the input or be the last non-whitespace lines before a line that starts with ---". A commit
// message is not a patch, so `---` ends nothing (--no-divider, as `git log --format=%(trailers)`
// reads a message). No configuration is read: the Git-generated trailers are git's two built-in
// prefixes, and `:` is the only separator. The steps follow git's trailer.c (find_separator,
// find_trailer_block_start, unfold_value).
//
// The body is the message after its first line, as GitHub's `messageBody` gives it; the first line,
// which git never reads as a trailer, is never read here. The body is read as preceded by the blank
// line that ends the first paragraph.

import type { Trailer, TrailerKey } from '../check/types.js';

export const TRAILER_KEYS: readonly TrailerKey[] = [
  'Agent-Logs-Url',
  'Co-Authored-By',
  'Assisted-by',
];
export const MAX_TRAILERS = 20;
export const MAX_VALUE_CHARACTERS = 500;

// git's git_generated_prefixes, matched as git matches them: case and all.
const GIT_GENERATED = ['Signed-off-by: ', '(cherry picked from commit '];
const COMMENT = '#';

// C's isspace in the C locale.
const isSpace = (c: string | undefined) =>
  c === ' ' || c === '\t' || c === '\n' || c === '\v' || c === '\f' || c === '\r';
const isAlnum = (c: string) => /^[A-Za-z0-9]$/.test(c);
const isBlank = (line: string) => [...line].every(isSpace);

// The index of the separator after a key, or -1 (trailer.c, find_separator): a key of letters,
// digits and `-`, then any spaces or tabs, then `:`.
function findSeparator(line: string): number {
  let whitespace = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (c === ':') return i;
    if (!whitespace && (isAlnum(c) || c === '-')) continue;
    if (i !== 0 && (c === ' ' || c === '\t')) {
      whitespace = true;
      continue;
    }
    break;
  }
  return -1;
}

const trimSpace = (s: string) => {
  let a = 0;
  let b = s.length;
  while (a < b && isSpace(s[a])) a++;
  while (b > a && isSpace(s[b - 1])) b--;
  return s.slice(a, b);
};

// trailer.c, unfold_value: a newline and the whitespace after it become one space.
function unfold(value: string): string {
  let out = '';
  let i = 0;
  while (i < value.length) {
    const c = value[i++] as string;
    if (c === '\n') {
      while (i < value.length && isSpace(value[i])) i++;
      out += ' ';
    } else out += c;
  }
  return trimSpace(out);
}

// The lines of the trailer block, or none (trailer.c, find_trailer_block_start).
function blockLines(body: string): string[] {
  const lines = body.split('\n');
  if (lines.at(-1) === '') lines.pop();
  // The end of the message: trailing blank and comment lines are not in it.
  let end = lines.length;
  while (end > 0) {
    const line = lines[end - 1] as string;
    if (!isBlank(line) && !line.startsWith(COMMENT)) break;
    end--;
  }
  let trailerLines = 0;
  let nonTrailerLines = 0;
  let possibleContinuations = 0;
  let recognizedPrefix = false;
  // Index -1 is the blank line that ends the first paragraph.
  for (let l = end - 1; l >= -1; l--) {
    const line = l < 0 ? '' : (lines[l] as string);
    if (line.startsWith(COMMENT)) {
      nonTrailerLines += possibleContinuations;
      possibleContinuations = 0;
      continue;
    }
    if (isBlank(line)) {
      nonTrailerLines += possibleContinuations;
      const all = trailerLines > 0 && nonTrailerLines === 0;
      const quarter = recognizedPrefix && trailerLines * 3 >= nonTrailerLines;
      return all || quarter ? lines.slice(l + 1, end) : [];
    }
    if (GIT_GENERATED.some((p) => line.startsWith(p))) {
      trailerLines++;
      possibleContinuations = 0;
      recognizedPrefix = true;
      continue;
    }
    if (findSeparator(line) >= 1 && !isSpace(line[0])) {
      trailerLines++;
      possibleContinuations = 0;
    } else if (isSpace(line[0])) {
      possibleContinuations++;
    } else {
      nonTrailerLines += 1 + possibleContinuations;
      possibleContinuations = 0;
    }
  }
  return [];
}

// Every trailer of the body's trailer block, key and value as written (the value unfolded and
// trimmed), in message order: what `git interpret-trailers --parse --no-divider` prints for the
// message, with no configuration.
export function trailerLines(body: string): { key: string; value: string }[] {
  // trailer.c, trailer_info_get: a line that starts with whitespace continues the trailer before.
  const items: { text: string; trailer: boolean }[] = [];
  let last: { text: string; trailer: boolean } | undefined;
  for (const line of blockLines(body)) {
    if (last?.trailer === true && isSpace(line[0])) {
      last.text += `\n${line}`;
      continue;
    }
    last = { text: line, trailer: findSeparator(line) >= 1 };
    items.push(last);
  }
  return items
    .filter((item) => !item.text.startsWith(COMMENT) && item.trailer)
    .map((item) => {
      const at = findSeparator(item.text);
      return { key: trimSpace(item.text.slice(0, at)), value: unfold(item.text.slice(at + 1)) };
    });
}

// An absolute https URL, as the value is written: no whitespace, and a host.
function isLink(value: string): boolean {
  if (!/^https:\/\/\S+$/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname !== '';
  } catch {
    return false;
  }
}

export interface ParsedTrailers {
  trailers: Trailer[];
  leftOut: { trailers: number; characters: number };
}

// The kept trailers of a commit message's body (spec D.16): Agent-Logs-Url, Co-Authored-By and
// Assisted-by, matched without regard to case and recorded under those names; a trailer with an
// empty value is not kept. At most 20, in message order, each value cut to 500 characters (code
// points), with counts of the trailers and characters left out. An Agent-Logs-Url that is not an
// absolute https URL, or that was cut, is kept with the note "not a link".
export function parseTrailers(body: string): ParsedTrailers {
  const kept: Trailer[] = [];
  const leftOut = { trailers: 0, characters: 0 };
  for (const { key: written, value: full } of trailerLines(body)) {
    const key = TRAILER_KEYS.find((k) => k.toLowerCase() === written.toLowerCase());
    if (key === undefined || full === '') continue;
    if (kept.length === MAX_TRAILERS) {
      leftOut.trailers++;
      continue;
    }
    const points = [...full];
    const cut = Math.max(0, points.length - MAX_VALUE_CHARACTERS);
    leftOut.characters += cut;
    const value = cut === 0 ? full : points.slice(0, MAX_VALUE_CHARACTERS).join('');
    const trailer: Trailer = { key, value };
    if (key === 'Agent-Logs-Url' && (cut > 0 || !isLink(full))) trailer.note = 'not a link';
    kept.push(trailer);
  }
  return { trailers: kept, leftOut };
}
