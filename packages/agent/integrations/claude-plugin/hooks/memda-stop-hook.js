#!/usr/bin/env node
'use strict';

// JavaScript port of `memda-stop-hook.sh`, with the same contract — the hook JSON arrives on stdin
// and the result is written to stdout verbatim, and the child's exit status becomes ours.
//
// The whole point of the port: the `.sh` needed `bash` on PATH, which Windows does not have. Here
// the interpreter is `process.execPath` — the node already running this file — so no shell and no
// PATH lookup are involved.
//
// The cli is reached through this file's own location (`<agent project>/hooks/cli.js`), the same
// place `$(dirname "${BASH_SOURCE[0]}")/../../../hooks/cli.js` named. The agent project directory is
// never spelled literally — the tools -> memda-oss export renames `memda` to `packages/agent`
// (tools/repo-root-join-lint.js) — so the MEMDA_ROOT override goes through the seam's own resolver,
// which probes both layouts.
const path = require('node:path');
const { spawn } = require('node:child_process');
const { strFlag } = require('../../../lib/env-flags');
const { resolveAgentDir } = require('@memda/shared/repo-root');

const MEMDA_ROOT = strFlag('MEMDA_ROOT', '');
const CLI = MEMDA_ROOT
  ? path.join(resolveAgentDir(__dirname, { root: MEMDA_ROOT }), 'hooks', 'cli.js')
  : path.resolve(__dirname, '..', '..', '..', 'hooks', 'cli.js');

const child = spawn(
  process.execPath,
  [CLI, 'stop', '--harness', 'claude-code'],
  { stdio: ['inherit', 'inherit', 'inherit'] },
);

child.on('error', (error) => {
  process.stderr.write(`[memda-stop-hook] ${error.message}\n`);
  process.exit(1);
});

child.on('exit', (code) => {
  process.exit(code === null ? 1 : code);
});
