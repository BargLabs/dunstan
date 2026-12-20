// The advisory extractor (spec/claim-format.md, "DRAFT 0.2.0", D.11; docs/advisory.md). It reads a
// prose report and proposes claims, but only where a token is bound to a clause with an asserting
// verb: a path that merely appears in a report is not a claim that the path changed. The grammar is
// written down in grammar.ts as word lists, and binding is by proximity within a clause. No model,
// no clock, no network: the same text always gives the same claims.
//
// Not read at all: fenced code blocks, quoted lines, log lines and HTML comments. Read only when a
// clause asserts them: inline code and URLs, which are kept as single tokens.
//
// A claim is about this pull request's final state (extractor 0.1.2). A clause about another pull
// request or repository, a change made and undone, a baseline head, a negated list or a failure
// staged on purpose proposes nothing for it (GRAMMAR, "Attribution").
//
// Since extractor 0.1.3 a file list or a merge time after a colon binds to the clause before it, a
// pull request's own closing keyword or commit beside another issue is kept, and a closing keyword
// in a parenthetical history or an edit staged to cause a failure is not read.

import { type AdvisoryKind, GRAMMAR } from './grammar.js';

export interface Span {
  // Code-unit offsets into the report text, end exclusive.
  start: number;
  end: number;
}

export interface ProposedClaim {
  // The clause the claim was bound in, as written, whitespace collapsed.
  clause: string;
  // The word that asserts it: a verb, a predicate such as "green", or "head".
  verb: string;
  kind: AdvisoryKind;
  value: string | number | boolean;
  span: Span;
}

const words = (list: readonly string[]) => new Set<string>(list);
const phrases = (list: readonly string[]) => list.map((phrase) => phrase.split(' '));
const V = GRAMMAR.verbs;
const FILE_VERBS = words(V.file);
const CLOSE_VERBS = words(V.close);
const COMMIT_VERBS = words(V.commit);
const MERGED_VERBS = words(V.merged);
const IMPLEMENT_VERBS = words(V.implement);
const RAN_VERBS = words(V.ran);
const PASS = words(V.pass);
const FAIL = words(V.fail);
const ALL_VERBS = words([
  ...V.file,
  ...V.close,
  ...V.commit,
  ...V.merged,
  ...V.implement,
  ...V.ran,
  ...V.pass,
  ...V.fail,
  ...V.other,
]);
const MODALS = words(GRAMMAR.modals);
const NEGATIONS = words(GRAMMAR.negations);
const DETERMINERS = words(GRAMMAR.determiners);
const SUBJECT_DETERMINERS = words(GRAMMAR.subjectDeterminers);
const SUBORDINATORS = words(GRAMMAR.subordinators);
const CONDITIONALS = words(GRAMMAR.conditionals);
const NOUN_PREPOSITIONS = words(GRAMMAR.nounPrepositions);
const CLOSE_FILLERS = words(GRAMMAR.closeFillers);
const ASIDE_CLOSE_FILLERS = words(GRAMMAR.asideCloseFillers);
const MERGED_FILLERS = words(GRAMMAR.mergedFillers);
const MERGE_TIME_LABELS = phrases(GRAMMAR.mergeTimeLabels);
const FILE_LIST_NOUNS = words(GRAMMAR.fileListNouns);
const FILE_LIST_SUBJECTS = words(GRAMMAR.fileListSubjects);
const PREDICATE_FILLERS = words(GRAMMAR.predicateFillers);
const PASSIVE_FILLERS = words(GRAMMAR.passiveFillers);
const OBJECT_FILLERS = words(GRAMMAR.objectFillers);
const COUNT_FILLERS = words(GRAMMAR.countFillers);
const EXCEPTIONS = words(GRAMMAR.exceptions);
const HEAD_FILLERS = words(GRAMMAR.headFillers);
const COMMAND_WORDS = words(GRAMMAR.commandWords);
const SHA_BLOCKERS = words(GRAMMAR.shaBlockers);
const COMMIT_NOUNS = words(GRAMMAR.commitNouns);
const CHECKS_NOUNS = words(GRAMMAR.checksNouns);
const CHECKS_QUALIFIERS = words(GRAMMAR.checksQualifiers);
const TESTS_NOUNS = words(GRAMMAR.testsNouns);
const EXTENSIONLESS = words(GRAMMAR.extensionlessFiles);
const HOST_EXTENSIONS = words(GRAMMAR.hostExtensions);
const BARE_FILE_EXTENSIONS = words(GRAMMAR.bareFileExtensions);
const LOG_LEVELS = words(GRAMMAR.logLevels);
const ANALOGUES = phrases(GRAMMAR.analogues);
const SELF_NAMES = phrases(GRAMMAR.selfNames);
const REPOSITORY_NOUNS = words(GRAMMAR.repositoryNouns);
const OWN_REPOSITORY = words(GRAMMAR.ownRepository);
const PRONOUNS = words(GRAMMAR.pronouns);
const POSSESSIVES = words(GRAMMAR.possessives);
const SUBJECT_FILLERS = words(GRAMMAR.subjectFillers);
const TRANSIENTS = phrases(GRAMMAR.transients);
const BASELINES = words(GRAMMAR.baselines);
const NARRATIONS = phrases(GRAMMAR.narrations);
const NARRATION_SCOPES = phrases(GRAMMAR.narrationScopes);
const STAGINGS = phrases(GRAMMAR.stagings);
const NARRATION_OPENERS = words(GRAMMAR.narrationOpeners);
const FINAL_STATES = phrases(GRAMMAR.finalStates);
// Each closing bracket, and the opening bracket it closes.
const CLOSERS = new Map(GRAMMAR.brackets.map((pair) => [pair[1] as string, pair[0] as string]));
const OPENERS = new Set(CLOSERS.values());
const WINDOW = GRAMMAR.window;

// ---------------------------------------------------------------- masking

interface Prepared {
  // The report with every unread region blanked to spaces (newlines kept), so offsets stay the
  // report's own.
  text: string;
  // Inline code contents and URLs, by start offset: each is one token.
  atoms: Map<number, { end: number; kind: 'code' | 'url' }>;
}

function isLogLine(line: string): boolean {
  const body = line.replace(/^\s*(?:[-*+]|\d{1,3}[.)])\s+/, '').trimStart();
  if (/^(?:\$\s|\[[^\]]*\]|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|[✓✗×✔✘❯›])/.test(body)) return true;
  if (/^(?:error|warning|Error|Warning)(?:\s+TS\d+)?:/.test(body)) return true;
  const first = /^[^\s:]+/.exec(body)?.[0] ?? '';
  return LOG_LEVELS.has(first);
}

function prepare(report: string): Prepared {
  const chars = report.split('');
  const blank = (start: number, end: number) => {
    for (let i = start; i < end; i++) if (chars[i] !== '\n') chars[i] = ' ';
  };

  let offset = 0;
  let fence: { char: string; length: number } | undefined;
  for (const line of report.split('\n')) {
    const start = offset;
    const end = offset + line.length;
    offset = end + 1;
    if (fence !== undefined) {
      blank(start, end);
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line)?.[1];
      if (close !== undefined && close[0] === fence.char && close.length >= fence.length) {
        fence = undefined;
      }
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (open !== undefined) {
      fence = { char: open[0] as string, length: open.length };
      blank(start, end);
    } else if (/^ {0,3}>/.test(line) || isLogLine(line)) {
      blank(start, end);
    }
  }

  let text = chars.join('');
  for (const m of text.matchAll(/<!--[\s\S]*?(?:-->|$)/g)) blank(m.index, m.index + m[0].length);
  text = chars.join('');

  const atoms: Prepared['atoms'] = new Map();
  const inAtom = new Uint8Array(text.length);
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    const content = m[1] as string;
    const lead = content.length - content.trimStart().length;
    const trimmed = content.trim();
    chars[m.index] = ' ';
    chars[m.index + m[0].length - 1] = ' ';
    if (trimmed === '') continue;
    const start = m.index + 1 + lead;
    atoms.set(start, { end: start + trimmed.length, kind: 'code' });
    inAtom.fill(1, start, start + trimmed.length);
  }
  text = chars.join('');
  for (const m of text.matchAll(/\bhttps?:\/\/[^\s<>()[\]`"']+/g)) {
    if (inAtom[m.index] === 1) continue;
    const url = m[0].replace(/[.,;:!?]+$/, '');
    atoms.set(m.index, { end: m.index + url.length, kind: 'url' });
  }
  return { text, atoms };
}

// ---------------------------------------------------------------- clauses and words

interface Word {
  text: string;
  // Lower-cased text; empty for inline code and URLs, which are never verbs.
  lower: string;
  start: number;
  end: number;
  // The end of the word as written, its trailing punctuation included.
  rawEnd: number;
  // The offset of the innermost bracket still open at the word, or -1.
  bracket: number;
  // A comma follows the word.
  comma: boolean;
  atom?: 'code' | 'url';
}

// Punctuation and emphasis around a word. Underscores are kept: `__snapshots__/` is a path.
const LEADING = /^[(["'*<{~]+/;
const TRAILING = /[)\]}"'*>~,.;:!?]+$/;

function makeWord(
  raw: string,
  start: number,
  atom: 'code' | 'url' | undefined,
  bracketAt: (offset: number) => number,
): Word | undefined {
  const rawEnd = start + raw.length;
  if (atom !== undefined) {
    const bracket = bracketAt(start);
    return { text: raw, lower: '', start, end: rawEnd, rawEnd, bracket, comma: false, atom };
  }
  const lead = LEADING.exec(raw)?.[0].length ?? 0;
  const text = raw.slice(lead).replace(TRAILING, '');
  if (text === '') return undefined;
  const begin = start + lead;
  return {
    text,
    lower: text.toLowerCase(),
    start: begin,
    end: begin + text.length,
    rawEnd,
    bracket: bracketAt(begin),
    comma: raw.slice(lead + text.length).includes(','),
  };
}

// The innermost bracket still open at an offset, or -1, asked for at increasing offsets. A closing
// bracket closes only its own kind. Inline code and URLs are skipped, and so are the brackets of a
// markdown link's [text](target): the text names the thing itself, it is not an aside.
function bracketCursor(prep: Prepared): (offset: number) => number {
  const { text, atoms } = prep;
  const links = new Set<number>();
  for (const m of text.matchAll(/\[[^[\]\n]*\]\(/g)) {
    links.add(m.index);
    links.add(m.index + m[0].length - 2);
  }
  const open: number[] = [];
  let p = 0;
  return (offset) => {
    while (p < offset) {
      const atom = atoms.get(p);
      if (atom !== undefined) {
        p = atom.end;
        continue;
      }
      const ch = text[p] as string;
      if (!links.has(p)) {
        if (OPENERS.has(ch)) open.push(p);
        else if (CLOSERS.has(ch) && text[open.at(-1) ?? -1] === CLOSERS.get(ch)) open.pop();
      }
      p++;
    }
    return open.at(-1) ?? -1;
  };
}

// A list item: its marker's column.
interface Item {
  column: number;
}

// A clause as split: its words, whether a colon ended it, and the list item it opens in, if any.
interface Part {
  words: Word[];
  colon: boolean;
  item: Item | undefined;
  // The clause is the first of its list item.
  itemStart: boolean;
  // The paragraph, list item, heading or table row the clause is in (0.1.5): clauses of one block
  // share the number, and a later block has a higher one.
  block: number;
  // The heading's level (1 to 6) for a clause on a heading line, else 0 (0.1.5).
  heading: number;
}

// Splits the prepared text into clauses: at . ; : ! ? ending a word, at a blank line, at a list
// item, heading or table cell, and before a subordinating word. A soft-wrapped line continues its
// clause. A colon after a closing keyword ("Fixes: #12") does not end it. A clause ending in a
// question mark asks; it asserts nothing and is dropped.
function clausesOf(prep: Prepared): Part[] {
  const { text, atoms } = prep;
  const bracketAt = bracketCursor(prep);
  const clauses: Part[] = [];
  let current: Word[] = [];
  // The list item the text is in: set at a list marker, cleared at a blank line, heading or table.
  let item: Item | undefined;
  let fresh = false;
  let block = 0;
  let heading = 0;
  let opened: Omit<Part, 'words' | 'colon'> = {
    item: undefined,
    itemStart: false,
    block,
    heading,
  };
  const flush = (question = false, colon = false) => {
    if (current.length > 0 && !question) clauses.push({ words: current, colon, ...opened });
    current = [];
  };
  let blockLine = false;
  let i = 0;
  let gapStart = 0;
  while (i < text.length) {
    const atom = atoms.get(i);
    if (atom === undefined && /\s/.test(text[i] as string)) {
      i++;
      continue;
    }
    let end = atom?.end ?? i;
    if (atom === undefined) {
      while (end < text.length && !/\s/.test(text[end] as string) && !atoms.has(end)) end++;
    }
    const gap = text.slice(gapStart, i);
    let back = i;
    while (back > 0 && /[ \t\r]/.test(text[back - 1] as string)) back--;
    const lineStart = back === 0 || text[back - 1] === '\n';
    if (/\n[ \t\r]*\n/.test(gap)) {
      flush();
      item = undefined;
      block++;
    }
    if (gap.includes('\n')) {
      if (blockLine) {
        flush();
        block++;
      }
      blockLine = false;
      heading = 0;
    }
    const raw = text.slice(i, end);
    if (atom === undefined) {
      const marker = lineStart && /^(?:[-*+]|\d{1,3}[.)]|#{1,6})$/.test(raw);
      if (marker || /^\|+$/.test(raw)) {
        flush();
        if (marker || lineStart) block++;
        if (marker && raw.startsWith('#')) heading = raw.length;
        if (lineStart && /^[#|]/.test(raw)) blockLine = true;
        if (marker && !raw.startsWith('#')) {
          item = { column: i - (text.lastIndexOf('\n', i - 1) + 1) };
          fresh = true;
        } else {
          item = undefined;
        }
        gapStart = end;
        i = end;
        continue;
      }
      if (lineStart && raw.startsWith('|')) {
        blockLine = true;
        item = undefined;
        block++;
      }
    }
    const word = makeWord(raw, i, atom?.kind, bracketAt);
    if (word !== undefined) {
      if (current.length > 0 && SUBORDINATORS.has(word.lower)) flush();
      if (current.length === 0) {
        opened = { item, itemStart: fresh, block, heading };
        fresh = false;
      }
      current.push(word);
    }
    if (atom === undefined) {
      const stop = raw.replace(/["')\]*_]+$/, '').slice(-1);
      if (
        /[.;:!?]/.test(stop) &&
        !(stop === ':' && word !== undefined && CLOSE_VERBS.has(word.lower))
      ) {
        flush(stop === '?', stop === ':');
      }
    }
    gapStart = end;
    i = end;
  }
  flush();
  return clauses;
}

// ---------------------------------------------------------------- token classes

type Token =
  | { cls: 'path'; value: string }
  | { cls: 'issue'; value: string }
  | { cls: 'sha'; value: string }
  | { cls: 'timestamp'; value: string }
  | { cls: 'int'; value: number }
  | { cls: 'word' };

const ISSUE = /^(?:[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100})?#[1-9][0-9]{0,9}$/;
const ISSUE_URL =
  /^https?:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100})\/(?:issues|pull)\/([1-9][0-9]{0,9})\/?$/;
const TIMESTAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?Z$/;

// A repository-relative file path, or undefined. A file needs an extension, or a name such as
// Makefile; a bare name (no '/') must also look like a file name, not a product or a host name. A
// hidden directory such as .github/ may lead a path.
export function repoPath(token: string, inCode: boolean): string | undefined {
  const path = token
    .replace(/^\.\//, '')
    .replace(/(?::[0-9]+){1,2}$/, '')
    .replace(/\([0-9]+(?:,[0-9]+)?\)?$/, '');
  if (!/^\.?[A-Za-z0-9_][A-Za-z0-9_.+/-]*$/.test(path)) return undefined;
  const segments = path.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return undefined;
  const last = segments[segments.length - 1] as string;
  const named = EXTENSIONLESS.has(last);
  const extension = /^\.?[A-Za-z0-9_][A-Za-z0-9_.+-]*\.([A-Za-z][A-Za-z0-9]{0,9})$/.exec(last)?.[1];
  if (!named && extension === undefined) return undefined;
  const host = /\.([a-z]+)$/.exec(segments[0] as string)?.[1];
  if (segments.length > 1 && host !== undefined && HOST_EXTENSIONS.has(host)) return undefined;
  if (segments.length === 1 && named && !inCode) return undefined;
  if (segments.length === 1 && !named) {
    const ext = extension as string;
    const extLower = ext.toLowerCase();
    if (HOST_EXTENSIONS.has(extLower)) return undefined;
    const dotIdx = last.lastIndexOf('.');
    const stem = last.slice(0, dotIdx);
    const firstDot = last.indexOf('.');
    const basePrefix = firstDot > 0 ? last.slice(0, firstDot) : '';
    const isExtensionlessVariant =
      inCode && EXTENSIONLESS.has(basePrefix) && /^[a-z][a-z0-9]{0,9}$/.test(ext);
    const isDotfile =
      inCode &&
      /^\.[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9_-]+)*$/.test(stem) &&
      /^[a-z][a-z0-9]{0,9}$/.test(ext);
    const isAllCapsStem = /^[A-Z][A-Z0-9_-]+$/.test(stem);
    const extOk =
      BARE_FILE_EXTENSIONS.has(ext) ||
      (isAllCapsStem && /^[A-Z]+$/.test(ext) && BARE_FILE_EXTENSIONS.has(extLower));
    if (!isExtensionlessVariant && !isDotfile) {
      if (!extOk) return undefined;
      const proseFileLike = /^[a-z0-9][a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/.test(stem) || isAllCapsStem;
      if (!inCode && (!proseFileLike || ext !== extLower)) return undefined;
    }
  }
  return path;
}

function classify(word: Word): Token {
  if (word.atom === 'url') {
    const m = ISSUE_URL.exec(word.text);
    return m === null ? { cls: 'word' } : { cls: 'issue', value: `${m[1]}#${m[2]}` };
  }
  // Inline code holding a phrase or a command is never a token.
  if (word.atom === 'code' && /\s/.test(word.text)) return { cls: 'word' };
  const t = word.text;
  if (ISSUE.test(t)) return { cls: 'issue', value: t };
  if (TIMESTAMP.test(t)) return { cls: 'timestamp', value: t };
  // A SHA has a digit and a letter: an all-decimal run or user id is never one.
  if (/^[0-9a-fA-F]{7,40}$/.test(t) && /[0-9]/.test(t) && /[a-fA-F]/.test(t)) {
    return { cls: 'sha', value: t.toLowerCase() };
  }
  if (/^[0-9]{1,6}$/.test(t) && word.atom === undefined) return { cls: 'int', value: Number(t) };
  const path = repoPath(t, word.atom === 'code');
  return path === undefined ? { cls: 'word' } : { cls: 'path', value: path };
}

// ---------------------------------------------------------------- binding

class Clause {
  readonly tokens: Token[];
  // The clause narrates a failure staged on purpose (GRAMMAR.narrations).
  narrated = false;
  // A narration earlier in its paragraph or list item, or in its section's heading, covers the
  // clause (GRAMMAR.narrationScopes, 0.1.5): it proposes no false tests or checks result.
  scoped = false;
  // ...by an edit made to cause it, so its paths are not this pull request's (GRAMMAR.stagings).
  staged = false;
  // The clause before ended in a colon and heads what this clause lists (0.1.3): a file list
  // (GRAMMAR.fileListNouns) or a merge time (GRAMMAR.mergeTimeLabels).
  fileList: Via | undefined;
  mergeTime: Via | undefined;
  constructor(readonly words: Word[]) {
    this.tokens = words.map(classify);
  }

  lower(i: number): string {
    return this.words[i]?.lower ?? '';
  }

  // One of the phrases starts at k.
  phraseAt(k: number, list: readonly string[][]): boolean {
    return list.some((phrase) => phrase.every((w, n) => this.lower(k + n) === w));
  }

  // One of the phrases starts at or after `from` and before `to`.
  holds(list: readonly string[][], from = 0, to = this.words.length): boolean {
    for (let k = from; k < to; k++) if (this.phraseAt(k, list)) return true;
    return false;
  }

  // A verb form after a determiner is an adjective or a noun: "the updated docs", "the fix".
  nominal(i: number): boolean {
    const before = this.lower(i - 1);
    if (!DETERMINERS.has(before)) return false;
    return !(SUBJECT_DETERMINERS.has(before) && this.lower(i).endsWith('s'));
  }

  isVerb(i: number): boolean {
    return ALL_VERBS.has(this.lower(i)) && !this.nominal(i);
  }

  isNegation(i: number): boolean {
    const l = this.lower(i);
    return NEGATIONS.has(l) || l.endsWith("n't");
  }

  isModal(i: number): boolean {
    const l = this.lower(i);
    return MODALS.has(l) || l.endsWith("'ll");
  }

  // The verb at i reports a fact: not an infinitive, an adjective, a plan or a noun.
  asserting(i: number): boolean {
    if (this.lower(i - 1) === 'to' || this.nominal(i)) return false;
    for (let k = i - 1; k >= Math.max(0, i - 3) && !this.isVerb(k); k--) {
      if (this.isModal(k) || this.isNegation(k)) return false;
    }
    const l = this.lower(i);
    if (i === 0 && l.endsWith('s') && NOUN_PREPOSITIONS.has(this.lower(1))) return false;
    return true;
  }

  // An analogue phrase starts at k and ends before j.
  analogue(k: number, j: number): boolean {
    return ANALOGUES.some(
      (phrase) => k + phrase.length <= j && phrase.every((w, n) => this.lower(k + n) === w),
    );
  }

  // The nearest verb to the left of j, if no negation, modal or infinitive stands between, and it
  // is within the window. Tokens of the same class (a list) do not count toward the window. For a
  // path, a bracket still open at it and an analogue phrase are barriers too.
  leftVerb(j: number, cls: Token['cls']): number | undefined {
    const bracket = cls === 'path' ? (this.words[j] as Word).bracket : -1;
    let distance = 0;
    for (let k = j - 1; k >= 0; k--) {
      if ((this.words[k] as Word).start < bracket) return undefined;
      if (this.isVerb(k)) return k;
      if (this.isNegation(k) || this.isModal(k)) return undefined;
      if (cls === 'path' && this.analogue(k, j)) return undefined;
      // "to" before a word is an infinitive ("to point at"); before a token, a number or a
      // determiner it is a preposition ("moved it to src/b.ts", "from 1.2 to 1.3").
      if (this.lower(k) === 'to' && k + 1 < j) {
        const next = this.lower(k + 1);
        if (/^[a-z]+$/.test(next) && !DETERMINERS.has(next)) return undefined;
      }
      if (this.tokens[k]?.cls === cls) continue;
      distance++;
      if (distance > WINDOW) return undefined;
    }
    return undefined;
  }

  // The verb at k binds: it is asserting and one of `verbs`.
  binds(k: number | undefined, verbs: ReadonlySet<string>): k is number {
    return k !== undefined && verbs.has(this.lower(k)) && this.asserting(k);
  }
}

function clauseText(report: string, words: Word[]): string {
  const first = words[0] as Word;
  const last = words[words.length - 1] as Word;
  const text = report.slice(first.start, last.rawEnd).replace(/\s+/g, ' ').trim();
  return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}

// A claim bound across a colon (0.1.3): the verb, from the clause on the other side, and the words
// the claim's clause runs from and to.
interface Via {
  verb: string;
  from: Word;
  to: Word;
}

type Emit = (
  kind: AdvisoryKind,
  value: ProposedClaim['value'],
  verb: number,
  span: Span,
  via?: Via,
) => void;

function bindPath(c: Clause, j: number, value: string, emit: Emit): void {
  // A path in a command ("node scripts/build.mjs", "--config tsconfig.json") is not a file claim.
  for (let k = j - 1; k >= Math.max(0, j - 3) && !c.isVerb(k); k--) {
    const l = c.lower(k);
    if (COMMAND_WORDS.has(l) || l.startsWith('-')) return;
  }
  const word = c.words[j] as Word;
  const span = { start: word.start, end: word.end };
  // A denied passive denies the path whatever stands before it: "and src/b.ts was not touched".
  const passive = passiveAt(c, j);
  if (passive === -1 || c.staged) return;
  const k = c.leftVerb(j, 'path');
  if (c.binds(k, FILE_VERBS)) {
    emit('file_changed', value, k, span);
    return;
  }
  // The passive: "src/a.ts was updated". A negation before the list the path ends covers every path
  // in it: "none of a.sh, b.sh were touched".
  if (passive !== undefined) {
    if (!negatedList(c, j)) emit('file_changed', value, passive, span);
    return;
  }
  // A list after a colon binds to the verb of the clause that heads it: "Files changed: a.ts".
  if (c.fileList !== undefined && listed(c, j, c.fileList)) {
    emit('file_changed', value, -1, span, c.fileList);
  }
}

// The path at j is in the list a file-list head introduces: the clause holds no verb, negation or
// modal of its own, and the scan left from the path reaches the clause's start with no bracket
// opened since the head, no analogue, and within the window.
function listed(c: Clause, j: number, head: Via): boolean {
  for (let k = 0; k < c.words.length; k++) {
    if (c.isVerb(k) || c.isNegation(k) || c.isModal(k)) return false;
  }
  if ((c.words[j] as Word).bracket >= head.from.start) return false;
  let distance = 0;
  for (let k = j - 1; k >= 0; k--) {
    if (c.analogue(k, j)) return false;
    if (c.tokens[k]?.cls !== 'path' && ++distance > WINDOW) return false;
  }
  return true;
}

// The asserting file verb of a clause that heads a file list (GRAMMAR.fileListNouns), or undefined:
// "Files changed", "the files I changed" (the verb after the noun, with only `passiveFillers` and
// `fileListSubjects` between)
// or "Changed the following files" (the noun's nearest verb to its left, within the window, with no
// negation, modal or noun preposition between). A verb after "be" is a plan: "files to be changed".
function fileListVerb(c: Clause): number | undefined {
  const head = (k: number) =>
    FILE_VERBS.has(c.lower(k)) && c.asserting(k) && c.lower(k - 1) !== 'be';
  for (let n = 0; n < c.words.length; n++) {
    if (!FILE_LIST_NOUNS.has(c.lower(n))) continue;
    for (let r = n + 1; r < c.words.length; r++) {
      if (c.isVerb(r)) {
        if (head(r)) return r;
        break;
      }
      if (!PASSIVE_FILLERS.has(c.lower(r)) && !FILE_LIST_SUBJECTS.has(c.lower(r))) break;
    }
    for (let k = n - 1; k >= 0 && n - k <= WINDOW; k--) {
      if (c.isVerb(k)) {
        if (head(k)) return k;
        break;
      }
      if (c.isNegation(k) || c.isModal(k) || NOUN_PREPOSITIONS.has(c.lower(k))) break;
    }
  }
  return undefined;
}

// The participle of a passive after the path at j, with one or more `passiveFillers` between: its
// index, or -1 if a negation stands between ("src/b.ts was not touched"), or undefined.
function passiveAt(c: Clause, j: number): number | undefined {
  let denied = false;
  for (let r = j + 1; r <= j + 4 && r < c.words.length; r++) {
    const l = c.lower(r);
    if (FILE_VERBS.has(l) && (l.endsWith('ed') || l === 'rewritten')) {
      if (r === j + 1) return undefined;
      return denied ? -1 : r;
    }
    if (c.isNegation(r)) denied = true;
    else if (!PASSIVE_FILLERS.has(l)) return undefined;
  }
  return undefined;
}

// A paths list ending at j is negated: a negation within three words before its first path, with
// no verb between.
function negatedList(c: Clause, j: number): boolean {
  let distance = 0;
  for (let k = j - 1; k >= 0; k--) {
    if (c.tokens[k]?.cls === 'path') continue;
    if (c.isNegation(k)) return true;
    if (c.isVerb(k) || ++distance > 3) return false;
  }
  return false;
}

// The closing keyword an issue at j is bound to, asserting or not, with only issues and
// `closeFillers` between them.
function closingVerb(c: Clause, j: number): number | undefined {
  for (let k = j - 1; k >= 0; k--) {
    const l = c.lower(k);
    if (CLOSE_VERBS.has(l)) return k;
    if (c.tokens[k]?.cls !== 'issue' && !CLOSE_FILLERS.has(l)) return undefined;
  }
  return undefined;
}

function bindIssue(c: Clause, j: number, value: string, emit: Emit): void {
  const k = closingVerb(c, j);
  if (k !== undefined && c.asserting(k) && !history(c, k)) {
    emit('reference_closes', value, k, c.words[j] as Word);
  }
}

// The closing keyword at k is inside a bracket still open at it, after a word that is not in
// `asideCloseFillers`: the aside narrates history, "(the earlier fix closed #12 and #13)".
function history(c: Clause, k: number): boolean {
  const bracket = (c.words[k] as Word).bracket;
  if (bracket < 0) return false;
  for (let m = k - 1; m >= 0 && (c.words[m] as Word).start > bracket; m--) {
    if (!ASIDE_CLOSE_FILLERS.has(c.lower(m))) return true;
  }
  return false;
}

// What in the clause names another pull request or repository: an issue (or its possessive,
// "#10's") that no closing keyword binds and that is not this pull request's own, or a repository
// noun with no `ownRepository` word directly before it. `at` is the first such word, or -1.
interface Elsewhere {
  at: number;
  issues: number[];
  repository: boolean;
}

const POSSESSIVE = /['’]s$/;

function elsewhereOf(c: Clause): Elsewhere {
  const found: Elsewhere = { at: -1, issues: [], repository: false };
  for (let j = 0; j < c.words.length; j++) {
    const word = c.words[j] as Word;
    const issue =
      c.tokens[j]?.cls === 'issue' ||
      (word.atom === undefined && ISSUE.test(word.text.replace(POSSESSIVE, '')));
    if (issue) {
      const own = SELF_NAMES.some((p) => p.length <= j && c.phraseAt(j - p.length, [p]));
      if (own || closingVerb(c, j) !== undefined) continue;
      found.issues.push(j);
    } else if (REPOSITORY_NOUNS.has(c.lower(j)) && j > 0 && !OWN_REPOSITORY.has(c.lower(j - 1))) {
      found.repository = true;
    } else {
      continue;
    }
    if (found.at < 0) found.at = j;
  }
  return found;
}

// The issue reference at r is the subject of the verb at k (0.1.3): a possessive before the verb
// ("#10's fix landed in commit …"), or a reference directly before it, with only `subjectFillers`
// between and no comma after either ("PR #10 closes #12", "#10 was pushed as …").
function subjectOf(c: Clause, r: number, k: number): boolean {
  if (r >= k) return false;
  if (POSSESSIVE.test((c.words[r] as Word).text)) return true;
  for (let m = r; m < k; m++) {
    const word = c.words[m] as Word;
    if (m > r && !SUBJECT_FILLERS.has(word.lower)) return false;
    if (word.comma) return false;
  }
  return true;
}

// A word before j that makes a SHA a baseline or an earlier head.
function baselineBefore(c: Clause, j: number): boolean {
  for (let k = 0; k < j; k++) {
    const text = (c.words[k] as Word).text.toLowerCase();
    if (BASELINES.has(c.lower(k))) return true;
    if (GRAMMAR.remotePrefixes.some((p) => text.startsWith(p))) return true;
  }
  return false;
}

function bindSha(c: Clause, j: number, value: string, emit: Emit): void {
  if (SHA_BLOCKERS.has(c.lower(j - 1)) || SHA_BLOCKERS.has(c.lower(j - 2))) return;
  const span = c.words[j] as Word;
  for (let k = j - 1; k >= Math.max(0, j - 3); k--) {
    const l = c.lower(k);
    if (l === 'head') {
      if (!baselineBefore(c, j)) emit('head_commit', value, k, span);
      return;
    }
    if (!HEAD_FILLERS.has(l)) break;
  }
  const k = c.leftVerb(j, 'sha');
  if (k === undefined || !c.asserting(k)) return;
  const verb = c.lower(k);
  const afterNoun =
    COMMIT_NOUNS.has(c.lower(j - 1)) &&
    (FILE_VERBS.has(verb) ||
      CLOSE_VERBS.has(verb) ||
      MERGED_VERBS.has(verb) ||
      IMPLEMENT_VERBS.has(verb));
  if (COMMIT_VERBS.has(verb) || afterNoun) emit('commit', value, k, span);
}

function bindTimestamp(c: Clause, j: number, value: string, emit: Emit): void {
  for (let k = j - 1; k >= 0; k--) {
    const l = c.lower(k);
    if (MERGED_VERBS.has(l)) {
      if (c.asserting(k)) emit('merged_at', value, k, c.words[j] as Word);
      return;
    }
    if (!MERGED_FILLERS.has(l)) return;
  }
  // The timestamp opens a clause after "Merged at:" or "Merge time:" (0.1.3).
  if (j === 0 && c.mergeTime !== undefined) {
    emit('merged_at', value, -1, c.words[j] as Word, c.mergeTime);
  }
}

// A clause that ends in a colon and states the merge time (0.1.3): `merged` asserting, with only
// `mergedFillers` after it ("Merged at:", "It was merged on main at:"), or one of `mergeTimeLabels`
// and nothing else ("Merge time:"). The verb, or undefined.
function mergeTimeHead(c: Clause): string | undefined {
  let k = c.words.length - 1;
  while (k >= 0 && MERGED_FILLERS.has(c.lower(k))) k--;
  if (MERGED_VERBS.has(c.lower(k)) && c.asserting(k) && c.lower(k - 1) !== 'be') return c.lower(k);
  const label = MERGE_TIME_LABELS.find((p) => p.length === c.words.length && c.phraseAt(0, [p]));
  return label?.[0];
}

// A clause that is a timestamp alone, after only `mergedFillers`, ending in a colon, followed on its
// line by a clause that opens with `merged`, after only `mergedFillers` (0.1.3): "At
// 2026-10-01T12:00:00Z: merged into main." The index of `merged` in that clause, or undefined.
function mergedAfter(c: Clause, next: Clause): number | undefined {
  const last = c.words.length - 1;
  if (c.tokens[last]?.cls !== 'timestamp') return undefined;
  for (let k = 0; k < last; k++) if (!MERGED_FILLERS.has(c.lower(k))) return undefined;
  for (let k = 0; k < next.words.length; k++) {
    if (MERGED_VERBS.has(next.lower(k))) return next.asserting(k) ? k : undefined;
    if (!MERGED_FILLERS.has(next.lower(k))) return undefined;
  }
  return undefined;
}

// A subject (CI, checks, tests) and the predicate after it: "all 42 tests pass", "CI is green".
// "the lint checks pass" names some checks, not all, and is not read.
function bindSubject(c: Clause, i: number, emit: Emit): void {
  const l = c.lower(i);
  const checkRuns = l === 'runs' && c.lower(i - 1) === 'check';
  const checks = CHECKS_NOUNS.has(l) || checkRuns;
  if (!checks && !TESTS_NOUNS.has(l)) return;
  let first = checkRuns ? i - 1 : i;
  let count: number | undefined;
  const before = c.tokens[first - 1];
  if (before?.cls === 'int') {
    count = before.value;
    first--;
  }
  if (checks && first > 0) {
    const q = c.lower(first - 1);
    if (!CHECKS_QUALIFIERS.has(q) && !c.isVerb(first - 1)) return;
  }
  // A negated subject is not read: "none of the tests fail", "not all checks pass".
  for (let k = first - 1; k >= Math.max(0, first - 4) && !c.isVerb(k); k--) {
    if (c.isNegation(k)) return;
  }
  const kind = checks ? 'checks_succeeded' : 'tests_passed';

  // The object form: "passed CI", "passes all tests".
  for (let k = first - 1; k >= Math.max(0, first - 3); k--) {
    if (PASS.has(c.lower(k))) {
      const narrowed = EXCEPTIONS.has(c.lower(i + 1)) || EXCEPTIONS.has(c.lower(i + 2));
      const staged = c.narrated && !c.phraseAt(i + 1, FINAL_STATES);
      if (c.asserting(k) && !narrowed && !staged) emit(kind, true, k, spanOf(c, k, i));
      return;
    }
    if (!OBJECT_FILLERS.has(c.lower(k))) break;
  }

  let negated = false;
  for (let r = i + 1; r <= i + 4 && r < c.words.length; r++) {
    const p = c.lower(r);
    if (PASS.has(p) || FAIL.has(p)) {
      if (EXCEPTIONS.has(c.lower(r + 1)) || EXCEPTIONS.has(c.lower(r + 2))) return;
      // A narrated failure proposes no false value and no count: only a pass predicate followed
      // directly by a final state, "red without the guard, green with it", and not denied or
      // planned in the two words before it ("does not pass now").
      if (c.narrated) {
        for (let s = r; s < c.words.length; s++) {
          const denied = [s - 1, s - 2].some(
            (k) => (c.isNegation(k) || c.isModal(k)) && c.lower(k) !== 'without',
          );
          if (PASS.has(c.lower(s)) && c.phraseAt(s + 1, FINAL_STATES) && !denied) {
            emit(kind, true, s, spanOf(c, first, s));
            return;
          }
        }
        return;
      }
      const value = PASS.has(p) !== negated;
      // A failure under a narration beyond the clause is the narrated run's (0.1.5).
      if (!value && c.scoped) return;
      const span = spanOf(c, first, r);
      if (checks) {
        emit('checks_succeeded', value, r, span);
        if (count !== undefined && value) emit('check_count', count, r, span);
      } else {
        emit('tests_passed', value, r, span);
        if (count !== undefined && value) emit('test_count', count, r, span);
      }
      return;
    }
    if (c.isNegation(r)) negated = !negated;
    else if (!PREDICATE_FILLERS.has(p)) return;
  }
}

// "Ran 42 tests": a count of tests executed.
function bindRan(c: Clause, k: number, emit: Emit): void {
  if (!RAN_VERBS.has(c.lower(k)) || !c.asserting(k) || c.narrated || c.scoped) return;
  for (let j = k + 1; j <= k + 3 && j + 1 < c.words.length; j++) {
    const token = c.tokens[j];
    if (token?.cls === 'int' && TESTS_NOUNS.has(c.lower(j + 1))) {
      emit('test_count', token.value, k, spanOf(c, j, j + 1));
      return;
    }
    if (!COUNT_FILLERS.has(c.lower(j))) return;
  }
}

function spanOf(c: Clause, from: number, to: number): Span {
  return { start: (c.words[from] as Word).start, end: (c.words[to] as Word).end };
}

// The clause after `words` opens with a word of `narrationOpeners` and continues the same sentence:
// "the new tests failed before the fix".
function openedByNarration(prep: Prepared, words: Word[], next: Word[] | undefined): boolean {
  const first = next?.[0];
  const last = words[words.length - 1] as Word;
  if (first === undefined || !NARRATION_OPENERS.has(first.lower)) return false;
  const stop = prep.text.slice(last.start, last.rawEnd).replace(/["')\]*_]+$/, '');
  return (
    !/[.;:!?]$/.test(stop) && /^[ \t]*\n?[ \t]*$/.test(prep.text.slice(last.rawEnd, first.start))
  );
}

// The clause after `words` starts on the same line.
function sameLine(prep: Prepared, words: Word[], next: Word[]): boolean {
  const last = words[words.length - 1] as Word;
  return !prep.text.slice(last.rawEnd, (next[0] as Word).start).includes('\n');
}

export function extractClaims(report: string): ProposedClaim[] {
  const out: ProposedClaim[] = [];
  const seen = new Set<string>();
  const prep = prepare(report);
  const parts = clausesOf(prep);
  const clauses = parts.map((part) => new Clause(part.words));
  // The clause before was about another pull request or repository.
  let elsewhereBefore = false;
  // A narration that covers the clauses after it (0.1.5): the rest of a paragraph or list item, and
  // the list items nested under it, or a heading's section.
  let narratedBlock: { block: number; column: number | undefined } | undefined;
  let narratedSection: number | undefined;
  let headingBlock = -1;
  // The last clause that headed a file list, while the clauses after it continue that list: the
  // clause on the same line after its colon, or the list items that follow it on the next lines,
  // nested under it if it is a list item itself.
  let head: { at: number; via: Via; item: Item | undefined; block: boolean } | undefined;
  parts.forEach((part, n) => {
    const { words } = part;
    const c = clauses[n] as Clause;
    const before = parts[n - 1];
    if (head !== undefined) {
      const nested =
        part.item !== undefined && (head.item === undefined || part.item.column > head.item.column);
      if (n === head.at + 1 && sameLine(prep, before?.words ?? [], words)) {
        c.fileList = { ...head.via, to: words[words.length - 1] as Word };
      } else if (nested && (head.block || (n === head.at + 1 && part.itemStart))) {
        head.block = true;
        c.fileList = { ...head.via, to: words[words.length - 1] as Word };
      } else {
        head = undefined;
      }
    }
    // From the word at `elsewhere` on, the clause is about another pull request or repository. A
    // subject pronoun or a possessive carries that over from the clause before: "Its head is …".
    const other = elsewhereOf(c);
    let elsewhere = other.at;
    const refers = PRONOUNS.has(c.lower(0)) || words.some((w) => POSSESSIVES.has(w.lower));
    const carried = elsewhere < 0 && elsewhereBefore && refers;
    if (carried) elsewhere = 0;
    elsewhereBefore = elsewhere >= 0;
    // A narration's scope (0.1.5). A heading at the narrating heading's level or a higher one ends
    // its section; a block that is neither the narrated one nor a list item nested under it ends a
    // block's.
    if (part.heading > 0 && part.block !== headingBlock) {
      headingBlock = part.block;
      if (narratedSection !== undefined && part.heading <= narratedSection) {
        narratedSection = undefined;
      }
    }
    if (narratedBlock !== undefined && part.block !== narratedBlock.block) {
      const nested =
        narratedBlock.column !== undefined &&
        part.item !== undefined &&
        part.item.column > narratedBlock.column;
      narratedBlock = nested ? { ...narratedBlock, block: part.block } : undefined;
    }
    if (c.holds(NARRATION_SCOPES)) {
      if (part.heading > 0) narratedSection ??= part.heading;
      else narratedBlock ??= { block: part.block, column: part.item?.column };
    }
    c.scoped = narratedSection !== undefined || narratedBlock !== undefined;
    // A conditional clause ("if tests pass") asserts nothing, and neither does a change made and
    // undone ("temporarily removed …").
    if (CONDITIONALS.has(c.lower(0)) || c.holds(TRANSIENTS)) return;
    const firstFail = words.findIndex((w) => FAIL.has(w.lower));
    // Since 0.1.5 a clause opened by a word in `narrationOpeners` narrates its own failure too.
    c.narrated =
      firstFail >= 0 &&
      (c.holds(NARRATIONS) ||
        NARRATION_OPENERS.has(c.lower(0)) ||
        openedByNarration(prep, words, parts[n + 1]?.words));
    c.staged = c.narrated && c.holds(STAGINGS, 0, firstFail);
    const own = elsewhere < 0;
    // A clause before a colon that heads a file list or states the merge time (0.1.3).
    const next = parts[n + 1];
    if (part.colon && own && next !== undefined) {
      const k = fileListVerb(c);
      if (k !== undefined && !c.staged) {
        head = {
          at: n,
          via: { verb: c.lower(k), from: words[0] as Word, to: words[0] as Word },
          item: part.item,
          block: false,
        };
      }
      const merged = mergeTimeHead(c);
      if (merged !== undefined && sameLine(prep, words, next.words)) {
        (clauses[n + 1] as Clause).mergeTime = {
          verb: merged,
          from: words[0] as Word,
          to: next.words[next.words.length - 1] as Word,
        };
      }
    }
    const clause = clauseText(report, words);
    const emit: Emit = (kind, value, verb, span, via) => {
      // Nothing in the clause is this pull request's, but a closing keyword before the other
      // reference ("Closes #12, a follow-up to #10"), and since 0.1.3 a closing keyword or a commit
      // whose subject is no other issue or pull request ("Builds on #10 and closes #12").
      if (elsewhere >= 0) {
        const before = kind === 'reference_closes' && verb >= 0 && verb < elsewhere;
        const ownVerb =
          (kind === 'reference_closes' || kind === 'commit') &&
          verb >= 0 &&
          !carried &&
          !other.repository &&
          !other.issues.some((r) => subjectOf(c, r, verb));
        if (!before && !ownVerb) return;
      }
      const key = `${kind}\u0000${JSON.stringify(value)}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({
        clause: via === undefined ? clause : clauseText(report, [via.from, via.to]),
        verb: via === undefined ? c.lower(verb) : via.verb,
        kind,
        value,
        span: { start: span.start, end: span.end },
      });
    };
    // A timestamp alone before a colon, and `merged` after it (0.1.3).
    if (part.colon && own && next !== undefined && sameLine(prep, words, next.words)) {
      const after = clauses[n + 1] as Clause;
      const k = mergedAfter(c, after);
      const ownNext =
        elsewhereOf(after).at < 0 && !after.holds(TRANSIENTS) && !CONDITIONALS.has(after.lower(0));
      const stamp = c.tokens[words.length - 1];
      if (k !== undefined && ownNext && stamp?.cls === 'timestamp') {
        emit('merged_at', stamp.value, -1, words[words.length - 1] as Word, {
          verb: after.lower(k),
          from: words[0] as Word,
          to: next.words[next.words.length - 1] as Word,
        });
      }
    }
    c.tokens.forEach((token, j) => {
      switch (token.cls) {
        case 'path':
          bindPath(c, j, token.value, emit);
          break;
        case 'issue':
          bindIssue(c, j, token.value, emit);
          break;
        case 'sha':
          bindSha(c, j, token.value, emit);
          break;
        case 'timestamp':
          bindTimestamp(c, j, token.value, emit);
          break;
        case 'word':
          bindSubject(c, j, emit);
          bindRan(c, j, emit);
          break;
        case 'int':
          break;
      }
    });
  });
  return out;
}
