// A converter from a session transcript (JSONL) of the harness the `claude-code` adapter names to the
// session-log shape `dunstan check --session-log` reads (DRAFT 0.2.0, spec D.17), ported from stage 1
// (experiments/session-log-2026-12/claude-code.mjs). It writes the events under `timeline`, the
// member the extractor reads; stage 1's converter wrote `events`.
//
// - an assistant `tool_use` block becomes a preToolUse (tool_name, tool_use_id, tool_input);
// - a user `tool_result` block for that id becomes a postToolUse;
// - provider.harness.name is `claude-code`, and the models are the assistant messages' `model`;
// - sessionId is the transcript's `sessionId` field (the first line that has one).
//
// Text, thinking and every other block are dropped, so no prose passes through. tool_input keeps
// only the fields the rules read (a path or a command), so file contents and edit strings never
// reach the log; a tool_result's content (tool output) is dropped too. No affectedEntities are
// written: a transcript does not state commits. No model, no network and no clock.

export const HARNESS = 'claude-code';
// The tool_input fields kept: the ones the claude-code adapter reads, and nothing else.
export const KEPT_INPUT_FIELDS = ['file_path', 'path', 'notebook_path', 'command'] as const;

type Obj = Record<string, unknown>;
const isObject = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);

export interface ConvertedEvent {
  eventId: string;
  event: 'preToolUse' | 'postToolUse';
  ts: string | null;
  tool_name: string | null;
  tool_use_id: string;
  tool_input: Record<string, string>;
  is_error?: boolean;
}

export interface ConvertedLog {
  sessionId: string | null;
  parentSessionId: null;
  provider: { harness: { name: string }; models: { name: string }[] };
  timeline: ConvertedEvent[];
}

function keptInput(input: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isObject(input)) return out;
  for (const field of KEPT_INPUT_FIELDS) {
    const value = input[field];
    if (typeof value === 'string') out[field] = value;
  }
  return out;
}

export function convert(jsonl: string): ConvertedLog {
  let sessionId: string | null = null;
  const models: string[] = [];
  const timeline: ConvertedEvent[] = [];
  const pres = new Map<string, ConvertedEvent>();
  jsonl.split('\n').forEach((line, index) => {
    if (line.trim() === '') return;
    let entry: unknown;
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
    message.content.forEach((block: unknown, b: number) => {
      if (!isObject(block)) return;
      if (entry.type === 'assistant' && block.type === 'tool_use' && typeof block.id === 'string') {
        const pre: ConvertedEvent = {
          eventId: `${lineId}:${b}`,
          event: 'preToolUse',
          ts,
          tool_name: typeof block.name === 'string' ? block.name : null,
          tool_use_id: block.id,
          tool_input: keptInput(block.input),
        };
        pres.set(block.id, pre);
        timeline.push(pre);
      } else if (
        entry.type === 'user' &&
        block.type === 'tool_result' &&
        typeof block.tool_use_id === 'string'
      ) {
        const pre = pres.get(block.tool_use_id);
        const post: ConvertedEvent = {
          eventId: `${lineId}:${b}`,
          event: 'postToolUse',
          ts,
          tool_name: pre === undefined ? null : pre.tool_name,
          tool_use_id: block.tool_use_id,
          tool_input: pre === undefined ? {} : { ...pre.tool_input },
        };
        if (typeof block.is_error === 'boolean') post.is_error = block.is_error;
        timeline.push(post);
      }
    });
  });
  return {
    sessionId,
    parentSessionId: null,
    provider: { harness: { name: HARNESS }, models: models.map((name) => ({ name })) },
    timeline,
  };
}
