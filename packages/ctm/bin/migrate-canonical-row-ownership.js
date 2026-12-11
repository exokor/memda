#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const {
  runCanonicalOwnershipMigration,
} = require('../lib/migrations/v13-canonical-row-ownership');

function arg(name, fallback = '') {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : (process.argv[index + 1] || fallback);
}

const dbPath = path.resolve(arg('--db'));
if (!arg('--db')) {
  console.error(JSON.stringify({ ok: false, error: '--db is required' }));
  process.exit(2);
}

const Database = loadSqliteDriver({ source: 'canonical-row-ownership-migration' });
const db = new Database(dbPath);
try {
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  const result = runCanonicalOwnershipMigration(db, {
    limit: Math.max(1, Number(arg('--limit', '20')) || 20),
    batchSize: Math.max(1, Number(arg('--batch-size', '100')) || 100),
    maxBytesPerSource: Math.max(64 * 1024, Number(arg('--max-bytes', String(1024 * 1024))) || 1024 * 1024),
    ingestBudgetMs: Math.max(10, Number(arg('--budget-ms', '100')) || 100),
  });
  console.log(JSON.stringify({ ok: true, ...result }));
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error.message }));
  process.exitCode = 1;
} finally {
  db.close();
}
