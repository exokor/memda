#!/usr/bin/env node
'use strict';

// Build the session-artifact ledger for sessions ingested before it existed.
//
//   node bin/session-artifacts-backfill.js --session <ctmSessionId> [--db <path>] [--dry-run]
//   node bin/session-artifacts-backfill.js --all                    [--db <path>] [--dry-run]
//
// It re-parses each session's stored transcripts through the SAME adapter path the live ingest uses and
// recomputes that session's rows from scratch inside one transaction, so it is idempotent (run it
// twice and the rows are identical). --dry-run writes nothing.
//
// --db defaults to the live database, which this tool REFUSES unless you name it explicitly: the
// default path only resolves when the caller passes --db.

const fs = require('node:fs');
const path = require('node:path');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { backfillSessionArtifacts, sessionsWithTranscripts } = require('../lib/session-artifacts/backfill');
const { getDataDir } = require('../lib/data-dir');

function arg(name, fallback = '') {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  return value != null && !value.startsWith('--') ? value : fallback;
}
const has = (name) => process.argv.includes(name);

function defaultDbPath() {
  return path.join(getDataDir(), 'task-manager.db');
}

async function main() {
  const explicitDb = String(arg('--db') || '').trim();
  const all = has('--all');
  const sessionId = String(arg('--session') || '').trim();
  if (!all && !sessionId) {
    console.error('ERROR: pass --session <id> or --all');
    process.exit(2);
  }
  // A DB path under the real data dir is only opened when the caller named it explicitly.
  if (!explicitDb && all) {
    console.error('ERROR: --all requires an explicit --db <path> (refusing to sweep the default data dir)');
    process.exit(3);
  }
  const dbPath = path.resolve(explicitDb || defaultDbPath());
  if (!fs.existsSync(dbPath)) { console.error(`ERROR: db not found: ${dbPath}`); process.exit(2); }
  const dryRun = has('--dry-run');

  const Database = loadSqliteDriver({ source: 'session-artifacts-backfill' });
  const db = new Database(dbPath);
  try {
    db.pragma('busy_timeout = 30000');
    const sessionIds = all ? sessionsWithTranscripts(db) : [sessionId];
    console.log(`[session-artifacts-backfill] db=${dbPath} mode=${dryRun ? 'DRY-RUN' : 'APPLY'} sessions=${sessionIds.length}`);
    let turns = 0, refs = 0, written = 0;
    for (const id of sessionIds) {
      const row = backfillSessionArtifacts(db, { sessionId: id, dryRun });
      turns += row.turns; refs += row.refs; written += row.written;
      console.log(`[session-artifacts-backfill]   ${id}: turns=${row.turns} refs=${row.refs}`
        + `${dryRun ? ` would-write=${row.refs}` : ` written=${row.written}`}`);
    }
    console.log(`[session-artifacts-backfill] sessions=${sessionIds.length} turns=${turns} refs=${refs}`
      + `${dryRun ? ' (DRY-RUN: nothing written)' : ` written=${written}`}`);
  } finally {
    db.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[session-artifacts-backfill] ${error && error.message ? error.message : error}`);
    process.exit(1);
  });
}

module.exports = { backfillSessionArtifacts, sessionsWithTranscripts };
