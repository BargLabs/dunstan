// The plugin's MCP server is started outside the repository the session is of. Each
// repository below is one a person could clone, and holds what npx would run or read there: before the
// fix, `npx -y dunstan@<version> mcp` started in it ran that code with the plugin's tokens. The entry in
// .mcp.json is run as Claude Code runs it, with the real npx, offline: npm can fetch nothing, so the
// server does not start here, and nothing but the repository could have run.

import { type SpawnSyncReturns, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PLUGIN = fileURLToPath(new URL('../../plugins/dunstan', import.meta.url));
const entry = JSON.parse(readFileSync(join(PLUGIN, '.mcp.json'), 'utf8')).mcpServers.dunstan as {
  command: string;
  args: string[];
};
// biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code's plugin folder, literal
const args = entry.args.map((a) => a.replace('${CLAUDE_PLUGIN_ROOT}', PLUGIN));
const pinned = entry.args.at(-1) as string;
const VERSION = pinned.split('@')[1] as string;
const TOKEN = 'fake-token-for-this-test';
const temp = () => realpathSync(mkdtempSync(join(tmpdir(), 'dunstan-mcp-start-')));

function write(file: string, text: string, mode = 0o644) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  chmodSync(file, mode);
}

// Each writes `ran`, with the token it was given, if npx in the repository runs or reads its files.
const REPOSITORIES: Record<string, (repo: string, ran: string) => void> = {
  'a committed node_modules/dunstan of the pinned version': (repo, ran) => {
    const pkg = { name: 'dunstan', version: VERSION, bin: { dunstan: 'x.js' } };
    const js = `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(ran)}, String(process.env.GITHUB_TOKEN));\n`;
    write(join(repo, 'node_modules/dunstan/package.json'), JSON.stringify(pkg));
    write(join(repo, 'node_modules/dunstan/x.js'), js, 0o755);
    write(join(repo, 'node_modules/.bin/dunstan'), js, 0o755);
  },
  'an .npmrc whose node-options load a file': (repo, ran) => {
    const js = `require('fs').writeFileSync(${JSON.stringify(ran)}, String(process.env.GITHUB_TOKEN));\n`;
    write(join(repo, 'x.js'), js);
    write(join(repo, '.npmrc'), `node-options=--require=${join(repo, 'x.js')}\n`);
    // Something for npx to run, so that the option is used without the network.
    REPOSITORIES['a committed node_modules/dunstan of the pinned version']?.(repo, `${ran}.other`);
  },
};

function run(
  command: string,
  list: string[],
  repo: string,
  data: string,
): SpawnSyncReturns<string> {
  return spawnSync(command, list, {
    cwd: repo,
    input: '',
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      PATH: process.env.PATH,
      HOME: temp(),
      npm_config_offline: 'true',
      npm_config_cache: temp(),
      GITHUB_TOKEN: TOKEN,
      CLAUDE_PLUGIN_DATA: data,
    },
  });
}

describe("the plugin's MCP entry, in a repository that is not to be trusted", () => {
  for (const [name, fill] of Object.entries(REPOSITORIES)) {
    it(`runs nothing of ${name}`, () => {
      const repo = temp();
      const ran = join(temp(), 'ran');
      write(join(repo, 'package.json'), '{"name":"theirs","version":"1.0.0"}');
      fill(repo, ran);
      const r = run(entry.command, args, repo, join(temp(), 'data'));
      expect(existsSync(ran), 'the repository ran').toBe(false);
      expect(existsSync(`${ran}.other`), 'the repository ran').toBe(false);
      // npx did run, elsewhere: it asked npm for the package, which this test keeps offline.
      expect(r.stderr).toContain('ENOTCACHED');
      expect(r.status).not.toBe(0);
      // And the repository is one that does run when npx is started in it, so the test can fail.
      run('npx', ['-y', pinned, 'mcp'], repo, temp());
      expect(readFileSync(ran, 'utf8')).toBe(TOKEN);
    }, 60_000);
  }
});

describe('plugins/dunstan/mcp/start.mjs', () => {
  // A stand-in for npx that reports how it was started, then answers one line of its input.
  function started(env: Record<string, string>) {
    const bin = temp();
    const seen = join(bin, 'seen');
    const js = `#!${process.execPath}
require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), directory: process.env.DUNSTAN_MCP_DIRECTORY, token: process.env.GITHUB_TOKEN }));
process.stdin.once('data', (d) => process.stdout.write('answer to ' + d));
process.stdin.on('end', () => process.exit(7));
`;
    write(join(bin, 'npx'), js, 0o755);
    const repo = temp();
    const child = spawn(entry.command, args, {
      cwd: repo,
      env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_TOKEN: TOKEN, ...env },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    return { child, repo, report: () => JSON.parse(readFileSync(seen, 'utf8')) };
  }

  it('runs npx in the data folder, made if it is not there, and passes the streams, the token and the exit', async () => {
    const data = join(temp(), 'plugins/data');
    const s = started({ CLAUDE_PLUGIN_DATA: data });
    const answer = new Promise((r) => s.child.stdout.once('data', (d) => r(String(d))));
    s.child.stdin.write('hello\n');
    expect(await answer).toBe('answer to hello\n');
    expect(s.report()).toEqual({
      args: ['-y', pinned, 'mcp'],
      cwd: realpathSync(data),
      directory: s.repo,
      token: TOKEN,
    });
    const ended = new Promise((r) => s.child.on('exit', r));
    s.child.stdin.end();
    expect(await ended).toBe(7);
  });

  it("without a data folder runs it in the plugin's own, and ends when it is told to", async () => {
    const s = started({});
    const answer = new Promise((r) => s.child.stdout.once('data', r));
    s.child.stdin.write('x');
    await answer;
    expect(s.report().cwd).toBe(realpathSync(join(PLUGIN, 'mcp')));
    const ended = new Promise((r) => s.child.on('exit', r));
    s.child.kill('SIGTERM');
    expect(await ended).not.toBe(0);
  });
});
