#!/usr/bin/env node
'use strict';

// Manual repair CLI for the wedge this fixes -- a Memda history cutover ledger
// row frozen on a legacy stub while the real transcript grew under a different root.
//
// This file used to open
// its own `new Database(...)` handle directly, which stabilization-lint flags as a raw,
// unregistered sqlite writer. Rather than registering a new one, this is now a thin wrapper --
// same shape as bin/migrate-memda-coding-history-v2.js -- around
// lib/memda-history-migration-command.js's `runMemdaHistoryMigrationCommand({ mode: 'repoint' })`,
// which reuses that module's EXISTING, already-registered open path (readonly on a dry-run;
// `resume`'s lock + WAL/busy_timeout/foreign_keys pragmas + ensure* calls on --apply -- this also
// protects the real repair from racing the live importer).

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
  if (!has('--repoint')) {
    throw new TypeError('usage: memda-history-cutover-repair.js --repoint [--apply] [--session <id>] [--db <path>]');
  }
  const apply = has('--apply');
  const result = await runMemdaHistoryMigrationCommand({
    dbPath: path.resolve(value('--db', defaultDbPath())),
    mode: 'repoint',
    apply,
    sessionId: value('--session'),
    log: (line) => process.stderr.write(`${line}\n`),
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
