// Responses. An error is an HTTP status and `{error: {code, message}}`; it never carries a verdict.

import { concat } from './encoding.js';

// `details` are further members of the error object, for an error a caller acts on (the Free cap's
// counts); never a verdict.
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, string | number> = {},
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export function json(body: unknown, status = 200): Response {
  return new Response(`${JSON.stringify(body)}\n`, {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export function errorResponse(e: HttpError): Response {
  return json({ error: { code: e.code, message: e.message, ...e.details } }, e.status);
}

export function tooLarge(limit: number): HttpError {
  return new HttpError(413, 'too_large', `the body is over ${limit} bytes`);
}

// The request body as text, refusing more than `limit` bytes as soon as it is past them.
export async function readBody(request: Request, limit: number): Promise<string> {
  if (Number(request.headers.get('content-length') ?? '0') > limit) throw tooLarge(limit);
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body !== null) {
    const reader = request.body.getReader();
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      size += chunk.value.length;
      if (size > limit) {
        await reader.cancel();
        throw tooLarge(limit);
      }
      chunks.push(chunk.value);
    }
  }
  const bytes = concat(...chunks);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new HttpError(400, 'invalid_body', 'the body is not UTF-8');
  }
}

// What the Worker logs (docs/hosted.md, "What is kept"). Workers Logs keeps what the Worker writes to
// the console, so it writes only these three lines. An internal error is logged by its class and the
// frames it was thrown from, never its message: a message can quote what it failed on (V8's JSON
// parse error quotes the text it was reading, which may be a record or a GitHub answer), and a key,
// a report, a record or a repository's content must never reach a log.
export function internalErrorLine(e: unknown): string {
  if (!(e instanceof Error)) return `dunstan-hosted: internal error (thrown ${typeof e})`;
  const frames = (e.stack ?? '').split('\n').filter((line) => /^\s+at /.test(line));
  return [`dunstan-hosted: internal error ${e.name}`, ...frames.slice(0, 12)].join('\n');
}
