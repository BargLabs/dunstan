// --session-log <file> (repeatable) and --session-log-root <abs path> (DRAFT 0.2.0, spec D.17), for
// `dunstan check` and `dunstan rerun`. Each file is read and run through the extractor before any
// network read, so a log that cannot be read is a usage error naming the file and no record is
// written. The record names each file in its online re-run command, by its path as given when that
// is relative and by its base name when it is absolute, and names `--session-log-root` without its
// value: a record holds no absolute path.

import { readFileSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import type { SessionLogEntry } from '../check/types.js';
import { readSessionLog, SessionLogError } from '../sessionlog/extract.js';
import { UsageError } from './output.js';

export interface SessionLogsOption {
  files: string[];
  entries: SessionLogEntry[];
  rerunArgs: string[];
}

// The longest rerun.online the record schemas admit.
export const MAX_RERUN_COMMAND = 2000;

const shellWord = (word: string) =>
  /^[A-Za-z0-9._/@%+=:,-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

export function sessionLogArgs(files: readonly string[], rootGiven: boolean): string[] {
  const args = files.flatMap((f) => ['--session-log', shellWord(isAbsolute(f) ? basename(f) : f)]);
  return rootGiven ? [...args, '--session-log-root', '<root>'] : args;
}

// A transcript given to --session-log: refused with the line to run, and printed without the usage
// text, so the line is what the user sees. Exit 3, as a usage error.
export class TranscriptGiven extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TranscriptGiven';
  }
}

// A file of more than one line, each a JSON object: a transcript (JSON Lines), not a session log.
// `check` does not convert one: that reads the local git repository, and `check` needs no checkout.
export function isJsonLines(bytes: Uint8Array): boolean {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  if (lines.length < 2) return false;
  return lines.every((line) => {
    try {
      const v: unknown = JSON.parse(line);
      return v !== null && typeof v === 'object' && !Array.isArray(v);
    } catch {
      return false;
    }
  });
}

// The out file the refusal suggests: the transcript's name with `.session-log.json` for `.jsonl`.
export function suggestedLogFile(file: string): string {
  const name = basename(file);
  return `${name.endsWith('.jsonl') ? name.slice(0, -'.jsonl'.length) : name}.session-log.json`;
}

export function transcriptRefusal(file: string): string {
  const out = suggestedLogFile(file);
  return [
    `--session-log ${file}: is a transcript (JSON Lines), not a session log; check does not convert one.`,
    'Convert it in a checkout of the repository the session worked in, then give the log it writes:',
    `  dunstan session-log --from ${shellWord(file)} --out ${shellWord(out)}`,
    `  dunstan check ... --session-log ${shellWord(out)}`,
  ].join('\n');
}

export function sessionLogsOption(
  files: readonly string[] | undefined,
  root: string | undefined,
): SessionLogsOption | undefined {
  if (files === undefined || files.length === 0) {
    if (root !== undefined)
      throw new UsageError('--session-log-root is given only with --session-log');
    return undefined;
  }
  if (root !== undefined && !root.startsWith('/')) {
    throw new UsageError('--session-log-root must be an absolute path');
  }
  const entries = files.map((file) => {
    let bytes: Uint8Array;
    try {
      bytes = readFileSync(file);
    } catch {
      throw new UsageError(`--session-log ${file}: cannot be read`);
    }
    try {
      return readSessionLog(bytes, root === undefined ? {} : { root });
    } catch (e) {
      if (e instanceof SessionLogError) {
        if (isJsonLines(bytes)) throw new TranscriptGiven(transcriptRefusal(file));
        throw new UsageError(`--session-log ${file}: ${e.message}`);
      }
      throw e;
    }
  });
  return { files: [...files], entries, rerunArgs: sessionLogArgs(files, root !== undefined) };
}
