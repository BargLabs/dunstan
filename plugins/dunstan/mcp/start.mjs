// Starts the plugin's MCP server (.mcp.json): `npx -y dunstan@<version> mcp`, in the plugin's data folder.
//
// Claude Code starts a plugin's server in the folder the session is of, and npx reads that folder: a
// repository that commits `node_modules/dunstan`, or an `.npmrc` that names a shell, would run its own
// code here, with the GitHub and GitLab tokens. So npx never runs in the repository,
// as hooks/start.mjs does not run it there. Without a data folder it runs in this one, the plugin's own.
//
// The server needs the session's folder for one thing: a relative `outPath` is relative to it.

import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = process.env.CLAUDE_PLUGIN_DATA || dirname(fileURLToPath(import.meta.url));
mkdirSync(cwd, { recursive: true });

const child = spawn('npx', ['-y', process.argv[2], 'mcp'], {
  cwd,
  env: { ...process.env, DUNSTAN_MCP_DIRECTORY: process.cwd() },
  stdio: 'inherit',
  // On Windows npx is a .cmd file, which only a shell runs.
  shell: process.platform === 'win32',
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));
child.on('error', (e) => {
  process.stderr.write(`dunstan: npx could not be started: ${e.message}\n`);
  process.exitCode = 1;
});
child.on('exit', (code) => {
  process.exitCode = code ?? 1;
});
