#!/usr/bin/env node
'use strict';

// The JavaScript port of `memda-precompact-hook.sh` — see memda-stop-hook.js for the
// contract and the reason `process.execPath` replaces `bash`. The only difference from the stop
// hook is the cli sub-command.

const path = require('node:path');
const { spawn } = require('node:child_process');
const { strFlag } = require('../../../lib/env-flags');
const { resolveAgentDir } = require('@memda/shared/repo-root');

// See memda-stop-hook.js: the cli is resolved from this file's own project directory, never from a
// literal `memda` segment (tools/repo-root-join-lint.js); MEMDA_ROOT keeps overriding the root.
const MEMDA_ROOT = strFlag('MEMDA_ROOT', '');
const CLI = MEMDA_ROOT
  ? path.join(resolveAgentDir(__dirname, { root: MEMDA_ROOT }), 'hooks', 'cli.js')
  : path.resolve(__dirname, '..', '..', '..', 'hooks', 'cli.js');

const child = spawn(
  process.execPath,
  [CLI, 'precompact', '--harness', 'claude-code'],
  { stdio: ['inherit', 'inherit', 'inherit'] },
);

child.on('error', (error) => {
  process.stderr.write(`[memda-precompact-hook] ${error.message}\n`);
  process.exit(1);
});

child.on('exit', (code) => {
  process.exit(code === null ? 1 : code);
});
