// Finds the declared block in a completion report (spec/claim-format.md section 2). The scanner is
// the spec's line algorithm, not a general Markdown parser, so every checker finds the same blocks.

import {
  BLOCK_INFO_STRING,
  DRAFT_BLOCK_VERSION,
  REVIEW_BLOCK_INFO_STRING,
  REVIEW_BLOCK_VERSION,
  SUPPORTED_BLOCK_VERSIONS,
} from './constants.js';
import { sha256Canonical } from './jcs.js';
import { JsonReadError, type JsonValue, parseStrictJson } from './json.js';
import { validateBlock, validateDraftBlock, validateReviewBlock } from './schema.js';

export type BlockErrorCode =
  | 'unterminated_fence'
  | 'invalid_json'
  | 'duplicate_member'
  | 'unsupported_version'
  | 'schema_violation';

export interface BlockError {
  code: BlockErrorCode;
  message: string;
  pointer?: string;
  keyword?: string;
}

export type ExtractResult =
  | { status: 'found'; value: JsonValue; sha256: string }
  | { status: 'missing' }
  | { status: 'ambiguous'; count: number }
  | { status: 'invalid'; errors: BlockError[] };

const OPENING_FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

type FenceKind = 'handback' | 'review';

interface Fence {
  char: string;
  length: number;
  kind: FenceKind | null;
  lines: string[];
}

interface ScannedBlock {
  content: string;
  terminated: boolean;
}

interface ScannedFence extends ScannedBlock {
  kind: FenceKind;
}

function isClosingFence(line: string, fence: Fence): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  const run = match?.[1];
  return run !== undefined && run[0] === fence.char && run.length >= fence.length;
}

function fenceKind(info: string): FenceKind | null {
  if (info === BLOCK_INFO_STRING) return 'handback';
  if (info === REVIEW_BLOCK_INFO_STRING) return 'review';
  return null;
}

// Every handback and review fence, in report order. The line algorithm is the one the handback
// fence has always been found by; a review fence (D.18) is found by the same algorithm, so a review
// fence inside another fence is not one, as a handback fence there is not.
function scanFences(reportText: string): ScannedFence[] {
  const text = reportText.startsWith('﻿') ? reportText.slice(1) : reportText;
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const fences: ScannedFence[] = [];
  let open: Fence | undefined;

  for (const line of lines) {
    if (open !== undefined) {
      if (isClosingFence(line, open)) {
        if (open.kind !== null) {
          fences.push({ kind: open.kind, content: open.lines.join('\n'), terminated: true });
        }
        open = undefined;
      } else if (open.kind !== null) {
        open.lines.push(line);
      }
      continue;
    }
    const match = OPENING_FENCE.exec(line);
    const run = match?.[1];
    if (run === undefined) continue;
    const info = (match?.[2] ?? '').replace(/^[ \t]+|[ \t]+$/g, '');
    // CommonMark: a backtick fence's info string may not contain a backtick.
    if (run[0] === '`' && info.includes('`')) continue;
    open = { char: run[0] as string, length: run.length, kind: fenceKind(info), lines: [] };
  }
  if (open !== undefined && open.kind !== null) {
    fences.push({ kind: open.kind, content: open.lines.join('\n'), terminated: false });
  }
  return fences;
}

export function scanHandbackBlocks(reportText: string): ScannedBlock[] {
  return scanFences(reportText)
    .filter((f) => f.kind === 'handback')
    .map(({ content, terminated }) => ({ content, terminated }));
}

const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

function versionSupported(version: string): boolean {
  const [major, minor] = version.split('.');
  return SUPPORTED_BLOCK_VERSIONS.some((supported) => {
    const [sMajor, sMinor] = supported.split('.');
    // While the major is 0 each minor is its own major (semver item 4).
    return major === '0' ? major === sMajor && minor === sMinor : major === sMajor;
  });
}

export interface ReadOptions {
  // Read a DRAFT block (`"dunstan": "0.2-draft"`, DRAFT 0.2.0, D.15) against the DRAFT block shape.
  // Off by default: a DRAFT block is then read as any other block is, and is invalid.
  draftBlocks?: boolean;
}

export function readBlockContent(content: string, options: ReadOptions = {}): ExtractResult {
  let value: JsonValue;
  try {
    value = parseStrictJson(content);
  } catch (e) {
    if (e instanceof JsonReadError) {
      const error: BlockError = { code: e.code, message: e.message };
      if (e.pointer !== undefined) error.pointer = e.pointer;
      return { status: 'invalid', errors: [error] };
    }
    throw e;
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const declared = value.dunstan;
    if (typeof declared === 'string' && VERSION.test(declared) && !versionSupported(declared)) {
      return {
        status: 'invalid',
        errors: [
          {
            code: 'unsupported_version',
            message: `block declares dunstan ${declared}; this checker implements ${SUPPORTED_BLOCK_VERSIONS.join(', ')}`,
            pointer: '/dunstan',
          },
        ],
      };
    }
  }

  const draft =
    options.draftBlocks === true &&
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    value.dunstan === DRAFT_BLOCK_VERSION;
  const schemaErrors = draft ? validateDraftBlock(value) : validateBlock(value);
  if (schemaErrors.length > 0) return { status: 'invalid', errors: schemaErrors };
  return { status: 'found', value, sha256: sha256Canonical(value) };
}

export function extractHandbackBlock(reportText: string, options: ReadOptions = {}): ExtractResult {
  const blocks = scanHandbackBlocks(reportText);
  if (blocks.length === 0) return { status: 'missing' };
  if (blocks.length > 1) return { status: 'ambiguous', count: blocks.length };
  const block = blocks[0] as ScannedBlock;
  if (!block.terminated) {
    return {
      status: 'invalid',
      errors: [
        { code: 'unterminated_fence', message: 'the dunstan-handback fence is never closed' },
      ],
    };
  }
  return readBlockContent(block.content, options);
}

// DRAFT 0.2.0 (D.18): a review block, found or invalid. A review block is never missing or
// ambiguous: there may be any number of them, one per push.
export type ReviewExtract =
  | { status: 'found'; value: JsonValue; sha256: string }
  | { status: 'invalid'; errors: BlockError[] };

function readReviewContent(content: string): ReviewExtract {
  let value: JsonValue;
  try {
    value = parseStrictJson(content);
  } catch (e) {
    if (e instanceof JsonReadError) {
      const error: BlockError = { code: e.code, message: e.message };
      if (e.pointer !== undefined) error.pointer = e.pointer;
      return { status: 'invalid', errors: [error] };
    }
    throw e;
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const declared = value.dunstanReview;
    if (
      typeof declared === 'string' &&
      VERSION.test(declared) &&
      declared !== REVIEW_BLOCK_VERSION
    ) {
      return {
        status: 'invalid',
        errors: [
          {
            code: 'unsupported_version',
            message: `review block declares dunstanReview ${declared}; this checker implements ${REVIEW_BLOCK_VERSION}`,
            pointer: '/dunstanReview',
          },
        ],
      };
    }
  }
  const schemaErrors = validateReviewBlock(value);
  if (schemaErrors.length > 0) return { status: 'invalid', errors: schemaErrors };
  return { status: 'found', value, sha256: sha256Canonical(value) };
}

// The review blocks after the one handback fence, in report order (D.18). With no handback fence, or
// more than one, none is read: the chain has no start. A review fence before the handback fence is
// not read.
export function extractReviewBlocks(reportText: string): ReviewExtract[] {
  const fences = scanFences(reportText);
  const handbacks = fences.filter((f) => f.kind === 'handback');
  if (handbacks.length !== 1) return [];
  const at = fences.indexOf(handbacks[0] as ScannedFence);
  return fences
    .slice(at + 1)
    .filter((f) => f.kind === 'review')
    .map((f) =>
      f.terminated
        ? readReviewContent(f.content)
        : {
            status: 'invalid',
            errors: [
              { code: 'unterminated_fence', message: 'a dunstan-review fence is never closed' },
            ],
          },
    );
}
