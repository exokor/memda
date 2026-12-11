#!/usr/bin/env node
'use strict';

const path = require('path');

const Database = require('better-sqlite3');
const {
  runRetirementMigration: runLegacyRowStoreUpgrade,
  retirementStatus: legacyRowStoreUpgradeStatus,
} = require('../lib/migrations/dc-legacy-row-store-upgrade');

function usage() {
  console.error([
    'Usage: run-row-store-upgrade.js [--db PATH] [--dry-run] [--archive|--drop] [--batch-size N] [--max-batches N]',
    '',
    'Internal CTM upgrade worker. Startup invokes this automatically in bounded batches.',
    'By default this migrates rows and reports status. --drop removes the retired store',
    'after successful verification; --archive is reserved for upgrade diagnostics.',
  ].join('\n'));
}

function arg(name, fallback = '') {
  const idx = process.argv.indexOf(name);
  if (idx === -1) return fallback;
  return process.argv[idx + 1] || fallback;
}

function hasFlag(name) {
  return process.argv.includes(name);
}

function defaultDbPath() {
  return path.join(require('../lib/data-dir').getDataDir(), 'task-manager.db');
}

function main() {
  if (hasFlag('--help') || hasFlag('-h')) {
    usage();
    process.exit(0);
  }
  const dbPath = path.resolve(arg('--db', defaultDbPath()));
  const dryRun = hasFlag('--dry-run');
  const mode = hasFlag('--drop') ? 'drop' : (hasFlag('--archive') ? 'archive' : 'none');
  const batchSize = Math.max(1, Number(arg('--batch-size', '100')) || 100);
  const maxBatchesArg = arg('--max-batches', '');
  const maxBatches = maxBatchesArg ? Math.max(1, Number(maxBatchesArg) || 1) : Infinity;

  const db = new Database(dbPath);
  try {
    try { db.pragma('journal_mode = WAL'); } catch {}
    try { db.pragma('busy_timeout = 5000'); } catch {}
    const result = runLegacyRowStoreUpgrade(db, { dryRun, mode, batchSize, maxBatches });
    console.log(JSON.stringify({ ok: true, dbPath, ...result, status: legacyRowStoreUpgradeStatus(db) }, null, 2));
  } finally {
    db.close();
  }
}

try {
  main();
} catch (e) {
  console.error(JSON.stringify({ ok: false, error: e.message }, null, 2));
  process.exit(1);
}
