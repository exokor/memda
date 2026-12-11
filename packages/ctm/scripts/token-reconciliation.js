#!/usr/bin/env node
'use strict';

const db = require('../db');
const {
  maybeBackfillExactSessionTokens,
  runRecentSessionReconciliation,
} = require('../lib/token-reconciliation');

function argValue(name, fallback) {
  const idx = process.argv.indexOf(name);
  if (idx === -1 || idx + 1 >= process.argv.length) return fallback;
  return process.argv[idx + 1];
}

const limit = Math.max(1, Math.min(Number(argValue('--limit', 20)) || 20, 200));
const strict = process.argv.includes('--strict');
const backfill = process.argv.includes('--backfill');

const report = backfill
  ? maybeBackfillExactSessionTokens({ dbModule: db, limit })
  : runRecentSessionReconciliation({ dbModule: db, limit });

console.log(JSON.stringify(report, null, 2));
if (strict && report && Number(report.drift_count || 0) > 0) process.exit(1);
