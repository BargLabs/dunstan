// Made Claude Code transcripts and throwaway git repositories, for the tests of `dunstan
// session-log` (DRAFT 0.2.0, spec D.17.10). Every transcript is written here by the test: none is
// copied from, or read off, a real session. Each line has the members the converter reads
// (`type`, `sessionId`, `uuid`, `timestamp`, `message`) and the kinds of text a real one carries
// beside them (a prompt, an answer, thinking, file content, tool output) so a test can show that
// none of it is written.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
  // ISO 8601 timestamps of the tool_use and of its tool_result. No end: the call never returned.
  start: string;
  end?: string;
  output?: string;
}

export function transcript(
  sessionId: string,
  calls: readonly ToolCall[],
  // `cwd`: the working directory every line names, as Claude Code writes one on each line (`dunstan
  // send` reads it). Absent: only the first line names one, `/somewhere`.
  options: { prompt?: string; answer?: string; thinking?: string; cwd?: string } = {},
): string {
  const lines: Record<string, unknown>[] = [];
  let n = 0;
  const id = () => `${sessionId}-line-${++n}`;
  const first = calls[0]?.start ?? '2026-12-24T10:00:00Z';
  lines.push({
    type: 'user',
    sessionId,
    uuid: id(),
    timestamp: first,
    cwd: options.cwd ?? '/somewhere',
    message: { role: 'user', content: [{ type: 'text', text: options.prompt ?? 'Fix src/a.ts' }] },
  });
  calls.forEach((call, i) => {
    const toolUseId = `toolu_${sessionId}_${i + 1}`;
    const content: unknown[] = [];
    if (i === 0 && options.thinking !== undefined) {
      content.push({ type: 'thinking', thinking: options.thinking, signature: 'FAKE-signature' });
    }
    if (i === 0 && options.answer !== undefined)
      content.push({ type: 'text', text: options.answer });
    content.push({ type: 'tool_use', id: toolUseId, name: call.name, input: call.input });
    lines.push({
      type: 'assistant',
      sessionId,
      uuid: id(),
      timestamp: call.start,
      message: { role: 'assistant', model: 'example-model', content },
    });
    if (call.end !== undefined) {
      lines.push({
        type: 'user',
        sessionId,
        uuid: id(),
        timestamp: call.end,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: toolUseId, content: call.output ?? 'ok' }],
        },
      });
    }
  });
  const cwd = options.cwd;
  const written = cwd === undefined ? lines : lines.map((l) => ({ ...l, cwd }));
  return `${written.map((l) => JSON.stringify(l)).join('\n')}\n`;
}

export interface TempRepo {
  // The directory as the agent's shell would name it, and as git names it (realpath).
  dir: string;
  git: (args: string[], date?: string) => string;
  write: (path: string, content: string) => void;
  // Commits every change, with this committer (and author) time, and returns the commit.
  commit: (message: string, date: string, extra?: string[]) => string;
}

// A repository with one commit on main at 2026-12-24T09:00:00Z, and a branch `feature` checked
// out from it. Git runs with no global or system configuration, so no signing or hook interferes.
export function tempRepo(prefix = 'dunstan-session-log-'): TempRepo {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const git = (args: string[], date?: string) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Example Dev',
        GIT_AUTHOR_EMAIL: 'dev@example.com',
        GIT_COMMITTER_NAME: 'Example Dev',
        GIT_COMMITTER_EMAIL: 'dev@example.com',
        ...(date === undefined ? {} : { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
      },
    }).trim();
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  const commit = (message: string, date: string, extra: string[] = []) => {
    git(['add', '-A']);
    git(['commit', '-q', '-m', message, ...extra], date);
    return git(['rev-parse', 'HEAD']);
  };
  git(['init', '-q', '-b', 'main']);
  write('README.md', 'example\n');
  commit('initial', '2026-12-24T09:00:00Z');
  git(['checkout', '-q', '-b', 'feature']);
  return { dir, git, write, commit };
}
