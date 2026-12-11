#!/usr/bin/env node
'use strict';

// The compaction summary cap rose from
// 8,192 to 65,536 characters (with an explicit "[…truncated]" marker when it still cuts).
// Rows ingested under the old cap stay at exactly 8,192 characters until re-derived from their
// JSONL. This CLI does that, one session at a time, through the durable store's own correction
// path (commitConversationBatchV2) so content_hash / content_version / the projection outbox /
// the turn index all stay consistent. It never issues a raw UPDATE.
//
// A running CTM now does this by itself in the background (the `conversation-summary-backfill`
// scheduler job); this CLI is the same logic (lib/conversation-summary-backfill.js) for diagnosis.
// A row nothing can extend (transcript gone) gets the truncation marker so it reads as cut.
//
//   node bin/conversation-summary-backfill.js --db <path> [--session <ctmSessionId>] [--apply]
//
// Dry-run is the default: it prints what would be rewritten and writes nothing.
// --apply rewrites. --db is required. A database under ~/.memda is the live primary's and is
// refused unless --i-know-this-is-primary is passed (do not, from a coding session).
// --force runs --apply even when the database looks live (recent -wal writes).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { prepareHistoryLifetimeForOfflineWrite } = require('../lib/migrations/v44-conversation-history-lifetime');
const { COMPACT_SUMMARY_CAP } = require('../lib/structured-capture');
const { backfillSummaries, findCappedSummaries, matchDerived } = require('../lib/conversation-summary-backfill');

function arg(name, fallback = '') {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  return value != null && !value.startsWith('--') ? value : fallback;
}
const has = (name) => process.argv.includes(name);

function isUnderMemdaHome(resolvedPath) {
  const memdaHome = path.join(os.homedir(), '.memda') + path.sep;
  return resolvedPath.startsWith(memdaHome);
}

function looksLive(dbPath) {
  try {
    const wal = fs.statSync(`${dbPath}-wal`);
    return wal.size > 0 && (Date.now() - wal.mtimeMs) < 60_000;
  } catch {
    /* expected: no -wal sidecar means nobody is writing this database right now. */
    return false;
  }
}

async function main() {
  const dbPath = String(arg('--db') || '').trim();
  if (!dbPath) { console.error('ERROR: --db <path> is required'); process.exit(2); }
  const resolved = path.resolve(dbPath);
  if (!fs.existsSync(resolved)) { console.error(`ERROR: db not found: ${resolved}`); process.exit(2); }
  if (isUnderMemdaHome(fs.realpathSync(resolved)) && !has('--i-know-this-is-primary')) {
    console.error(`ERROR: ${resolved} is under ~/.memda (the live primary's data). Work on a copy.`);
    process.exit(3);
  }
  const apply = has('--apply');
  if (apply && looksLive(resolved) && !has('--force')) {
    console.error(`ERROR: ${resolved} looks like a LIVE database (recent -wal writes).`);
    console.error('       Stop CTM and re-run, work on a copy, or pass --force.');
    process.exit(3);
  }
  const Database = loadSqliteDriver({ source: 'conversation-summary-backfill' });
  const db = new Database(resolved, apply ? {} : { readonly: true });
  try {
    db.pragma('busy_timeout = 30000');
    if (apply) prepareHistoryLifetimeForOfflineWrite(db);
    console.log(`[summary-backfill] db=${resolved} mode=${apply ? 'APPLY' : 'DRY-RUN'} cap=${COMPACT_SUMMARY_CAP}`);
    const results = await backfillSummaries(db, {
      apply, sessionId: String(arg('--session') || '').trim(), log: (line) => console.log(line),
    });
    const total = results.reduce((sum, r) => sum + r.capped, 0);
    const rewritten = results.reduce((sum, r) => sum + (apply ? r.rewritten : (r.wouldRewrite || 0)), 0);
    const marked = results.reduce((sum, r) => sum + (apply ? r.marked : (r.wouldMark || 0)), 0);
    console.log(`[summary-backfill] sessions=${results.length} capped=${total} ${apply ? 'rewritten' : 'would-rewrite'}=${rewritten} ${apply ? 'marked' : 'would-mark'}=${marked}`);
    if (!apply) console.log('[summary-backfill] DRY-RUN: nothing written. Re-run with --apply to rewrite.');
  } finally {
    db.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[summary-backfill] ${error && error.message ? error.message : error}`);
    process.exit(1);
  });
}

module.exports = { backfillSummaries, findCappedSummaries, isUnderMemdaHome, matchDerived };
