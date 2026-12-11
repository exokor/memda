'use strict';

// A Node program that CTM classifies as a provider CLI (claude, codex) by its basename.
//
// The scenarios name a fixture `ctm-fake-claude-node` / `ctm-fake-codex-node` so the server treats
// the session as that agent (lib/hermetic-agent-launch-guard.js matches the alias between [-_.]
// boundaries). CTM launches every claude-classified session with its own
// version-matched plugin: lib/agent-bundle/spawn.js inserts `--plugin-dir <tree>` before the first
// option token. The real `claude` accepts that flag; a bare symlink to `node` exits at once with
// "node: bad option: --plugin-dir", so the scenario's readiness marker never appears.
//
// This fixture is therefore a small executable shim, not a symlink: it drops the `--plugin-dir`
// pair CTM adds and runs the scenario's own Node arguments in a child that shares the PTY.

const fs = require('node:fs');
const path = require('node:path');

const SHIM_SOURCE = `#!${process.execPath}
'use strict';
const { spawn } = require('node:child_process');
const argv = process.argv.slice(2);
const kept = [];
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--plugin-dir') { i += 1; continue; }
  kept.push(argv[i]);
}
const child = spawn(process.execPath, kept, { stdio: 'inherit' });
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => child.kill(signal));
}
child.on('exit', (code, signal) => process.exit(signal ? 128 : (code == null ? 1 : code)));
`;

/**
 * Write the shim as `<parentDir>/<prefix>XXXXXX/<name>` and return its absolute path.
 * @param {string} parentDir  a directory the run owns (the dev server's dataDir)
 * @param {string} prefix     mkdtemp prefix, e.g. 'wheel-claude-'
 * @param {string} name       the basename CTM classifies, e.g. 'ctm-fake-claude-node'
 * @returns {string}
 */
function fakeAgentNodePath(parentDir, prefix, name) {
  const directory = fs.mkdtempSync(path.join(parentDir, prefix));
  const command = path.join(directory, name);
  fs.writeFileSync(command, SHIM_SOURCE, { encoding: 'utf8', mode: 0o755 });
  return command;
}

module.exports = { fakeAgentNodePath };
