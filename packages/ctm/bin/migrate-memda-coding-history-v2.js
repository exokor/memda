#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { runMemdaHistoryMigrationCommand } = require('../lib/memda-history-migration-command');

function value(name, fallback = '') {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : String(process.argv[index + 1] || fallback);
}

function has(name) {
  return process.argv.includes(name);
}

function defaultDbPath() {
  return path.join(require('../lib/data-dir').getDataDir(), 'task-manager.db');
}

async function main() {
  const modes = ['--dry-run', '--status', '--verify', '--resume'].filter(has);
  if (modes.length !== 1) {
    throw new TypeError('choose exactly one of --dry-run, --status, --verify, or --resume');
  }
  const mode = modes[0].slice(2);
  if (mode === 'resume' && !has('--all') && !value('--session')) {
    throw new TypeError('--resume requires --all or --session <ctm-session-id>');
  }
  const result = await runMemdaHistoryMigrationCommand({
    dbPath: path.resolve(value('--db', defaultDbPath())),
    mode,
    sessionId: value('--session'),
    maxSteps: value('--max-steps', '10000'),
    maxBytes: value('--max-bytes', String(2 * 1024 * 1024)),
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.exitCode;
}

main().catch((error) => {
  process.stderr.write(`${JSON.stringify({
    ok: false,
    exitCode: 4,
    errorCode: String(error?.code || 'invalid_command').slice(0, 128),
  })}\n`);
  process.exitCode = 4;
});
