#!/usr/bin/env node
// A converter from a Claude Code session transcript (JSONL) to the session-log timeline that
// extract.mjs reads (README.md):
//
//   node experiments/session-log-2026-12/claude-code.mjs <transcript.jsonl> > log.json
//
// - an assistant `tool_use` block becomes a preToolUse (tool_name, tool_use_id, tool_input);
// - a user `tool_result` block for that id becomes a postToolUse;
// - provider.harness.name is `claude-code`, and the models are the assistant messages' `model`;
// - sessionId is the transcript's `sessionId` field (the first line that has one).
//
// Text, thinking and every other block are dropped, so no prose passes through. tool_input keeps
// only the fields the rules read (a path or a command), so file contents and edit strings in a
// Write or Edit input never reach the log; a tool_result's content (tool output) is dropped too. No
// affectedEntities are emitted: a transcript does not state commits, and command output is not
// parsed for them. No model, no network and no clock.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const HARNESS = 'claude-code';
// The tool_input fields kept: the ones rules.json's claude-code adapter reads, and nothing else.
export const KEPT_INPUT_FIELDS = ['file_path', 'path', 'notebook_path', 'command'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function keptInput(input) {
  const out = {};
  if (!isObject(input)) return out;
  for (const field of KEPT_INPUT_FIELDS) {
    if (typeof input[field] === 'string') out[field] = input[field];
  }
  return out;
}

export function convert(jsonl) {
  let sessionId = null;
  const models = [];
  const events = [];
  const pres = new Map();
  const lines = jsonl.split('\n');
  lines.forEach((line, index) => {
    if (line.trim() === '') return;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      throw new Error(`line ${index + 1} is not JSON`);
    }
    if (!isObject(entry)) return;
    if (sessionId === null && typeof entry.sessionId === 'string') sessionId = entry.sessionId;
    const message = isObject(entry.message) ? entry.message : null;
    if (message === null || !Array.isArray(message.content)) return;
    const lineId = typeof entry.uuid === 'string' ? entry.uuid : `line-${index + 1}`;
    const ts = typeof entry.timestamp === 'string' ? entry.timestamp : null;
    if (entry.type === 'assistant' && typeof message.model === 'string') {
      if (!models.includes(message.model)) models.push(message.model);
    }
    message.content.forEach((block, b) => {
      if (!isObject(block)) return;
      if (entry.type === 'assistant' && block.type === 'tool_use' && typeof block.id === 'string') {
        const pre = {
          eventId: `${lineId}:${b}`,
          event: 'preToolUse',
          ts,
          tool_name: typeof block.name === 'string' ? block.name : null,
          tool_use_id: block.id,
          tool_input: keptInput(block.input),
        };
        pres.set(block.id, pre);
        events.push(pre);
      } else if (
        entry.type === 'user' &&
        block.type === 'tool_result' &&
        typeof block.tool_use_id === 'string'
      ) {
        const pre = pres.get(block.tool_use_id);
        const post = {
          eventId: `${lineId}:${b}`,
          event: 'postToolUse',
          ts,
          tool_name: pre === undefined ? null : pre.tool_name,
          tool_use_id: block.tool_use_id,
          tool_input: pre === undefined ? {} : { ...pre.tool_input },
        };
        if (typeof block.is_error === 'boolean') post.is_error = block.is_error;
        events.push(post);
      }
    });
  });
  return {
    sessionId,
    parentSessionId: null,
    provider: { harness: { name: HARNESS }, models: models.map((name) => ({ name })) },
    events,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [file, ...rest] = process.argv.slice(2);
    if (file === undefined || rest.length > 0) {
      throw new Error('usage: claude-code.mjs <transcript.jsonl>');
    }
    process.stdout.write(`${JSON.stringify(convert(readFileSync(file, 'utf8')), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`claude-code: ${error.message}\n`);
    process.exit(2);
  }
}
