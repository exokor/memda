#!/usr/bin/env node
'use strict';

// CLI for lib/memda-row-attachment-backfill.js — restores lost image attachment refs on Memda user
// rows in session_message_rows (the render store), reading them back from each row's source JSONL
// record. Rows keep text like "[Image #1]" but no attachments, which renders a bare token and makes
// Up-arrow prompt recall drop the image.
//
//   node bin/backfill-memda-row-attachments.js --db <firehose-db-path> [--session <ctm-id>] [--limit N] [--write]
//
// Default is a dry run. --write updates only the planned rows (meta column only). session_message_rows
// lives in the 'firehose' domain db once domains have flipped (see lib/db-domains.js), so point --db
// at the file that actually holds the table. Reload the CTM tab afterwards to re-read the rows.

const fs = require('fs');
const path = require('path');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const {
  planMemdaRowAttachmentBackfill,
  applyMemdaRowAttachmentBackfill,
} = require('../lib/memda-row-attachment-backfill');

function arg(name) {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  const value = process.argv[index + 1];
  return value && !value.startsWith('--') ? value : true;
}

const dbPath = arg('--db');
if (!dbPath || dbPath === true) {
  console.error('ERROR: --db <path> is required');
  process.exit(2);
}
const resolved = path.resolve(String(dbPath));
if (!fs.existsSync(resolved)) {
  console.error(`ERROR: db not found: ${resolved}`);
  process.exit(2);
}

const write = process.argv.includes('--write');
const sessionId = typeof arg('--session') === 'string' ? arg('--session') : '';
const limit = Number(arg('--limit')) || undefined;

const Database = loadSqliteDriver({ source: 'memda-row-attachment-backfill' });
const db = new Database(resolved, write ? {} : { readonly: true });
db.pragma('busy_timeout = 30000');

const hasTable = db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_message_rows'"
).get();
if (!hasTable) {
  console.error(`ERROR: session_message_rows not present in ${resolved} (point --db at the firehose db)`);
  process.exit(2);
}

const plan = planMemdaRowAttachmentBackfill(db, { sessionId, limit });
console.log(`[memda-attachment-backfill] db=${resolved} mode=${write ? 'WRITE' : 'DRY-RUN'}${sessionId ? ` session=${sessionId}` : ''}`);
console.log(`[memda-attachment-backfill] scanned=${plan.scanned} repairable=${plan.candidates.length} skipped=${plan.skipped.length}`);
for (const candidate of plan.candidates) {
  const labels = candidate.attachments.map((a) => a.label).join(' ');
  console.log(`  repair ${candidate.sessionId} #${candidate.messageIndex} -> ${candidate.attachments.length} ref(s) ${labels}`);
}
const reasons = plan.skipped.reduce((acc, item) => {
  acc[item.reason] = (acc[item.reason] || 0) + 1;
  return acc;
}, {});
for (const [reason, count] of Object.entries(reasons)) {
  console.log(`  skip ${reason}: ${count}`);
}

if (!write) {
  console.log('[memda-attachment-backfill] dry run — re-run with --write to apply');
  process.exit(0);
}

const result = applyMemdaRowAttachmentBackfill(db, plan);
console.log(`[memda-attachment-backfill] updated ${result.updated}/${result.requested} rows`);
console.log('[memda-attachment-backfill] reload the session tab to pick up the repaired rows');
