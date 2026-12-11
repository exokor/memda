#!/usr/bin/env node
'use strict';

// CLI for the one-time session_message_rows dedup migration (see lib/session-rows-dedup-migration.js).
// Collapses reimport/forward-copy duplicates that bloated the row store. Run against a STOPPED CTM
// (or a copy). Always backs up first unless --no-backup.
//
//   node bin/dedup-session-message-rows.js --db <path> [--dry-run] [--session <id>] [--no-backup] [--no-vacuum]
//
// --dry-run reports the collapse without writing. Default: backup -> dedup -> rebuild FTS -> VACUUM.

const fs = require('fs');
const path = require('path');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { dedupSessionMessageRows, dedupSessionMessageRowsOnline, isDedupDone, markDedupDone } = require('../lib/session-rows-dedup-migration');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true) : def;
}
const has = (name) => process.argv.includes(name);

const dbPath = arg('--db');
if (!dbPath || dbPath === true) { console.error('ERROR: --db <path> is required'); process.exit(2); }
const resolved = path.resolve(String(dbPath));
if (!fs.existsSync(resolved)) { console.error(`ERROR: db not found: ${resolved}`); process.exit(2); }

const dryRun = has('--dry-run');
// --auto: the once-per-install boot path (spawned by CTM for npx users). Implies --online, checks a
// one-row marker to skip when already migrated, and records the marker on success. Exits 0 when
// there is nothing to do so a failed spawn never wedges boot.
const auto = has('--auto');
const online = has('--online') || auto;
// Online mode runs against a LIVE CTM: a file-copy backup of a WAL db mid-write would be torn, and
// VACUUM needs an exclusive lock CTM holds — so both are off. Online only deletes proven duplicates
// and is idempotent; still, snapshot via the app's backup first if you want a restore point.
const doBackup = !has('--no-backup') && !dryRun && !online;
const doVacuum = !has('--no-vacuum') && !dryRun && !online;
const sessionId = typeof arg('--session') === 'string' ? arg('--session') : undefined;

const mb = (n) => (n / 1024 / 1024).toFixed(1) + ' MB';
console.log(`[dedup] db=${resolved}`);
console.log(`[dedup] mode=${dryRun ? 'DRY-RUN' : (online ? 'ONLINE (live-safe, batched, no VACUUM)' : 'OFFLINE APPLY')} backup=${doBackup} vacuum=${doVacuum}${sessionId ? ` session=${sessionId}` : ''}`);
console.log(`[dedup] file size before: ${mb(fs.statSync(resolved).size)}`);
if (online && !dryRun) console.log('[dedup] ONLINE: safe alongside a running CTM; row counts drop now, file space reclaims on a later VACUUM.');

if (doBackup) {
  const stamp = fs.statSync(resolved).mtimeMs | 0; // deterministic-ish, no Date dependency
  const bak = `${resolved}.pre-dedup-${stamp}.bak`;
  fs.copyFileSync(resolved, bak);
  console.log(`[dedup] backup written: ${bak}`);
}

const Database = loadSqliteDriver({ source: 'dedup-migration' });
const db = new Database(resolved);
db.pragma('busy_timeout = 30000');

const onProgress = ({ processed, total, removed }) => console.log(`[dedup] ${processed}/${total} sessions, removed ${removed} rows so far`);

(async () => {
  if (auto && isDedupDone(db)) {
    console.log('[dedup] --auto: already migrated (marker present); nothing to do.');
    db.close();
    process.exit(0);
  }
  const t0 = process.hrtime.bigint();
  const res = online
    ? await dedupSessionMessageRowsOnline(db, { dryRun, sessionId, onProgress })
    : dedupSessionMessageRows(db, { dryRun, sessionId, onProgress });
  if (auto && res.ok && !dryRun) { try { markDedupDone(db, res); console.log('[dedup] --auto: marked migration done.'); } catch (e) { console.warn('[dedup] --auto: could not write marker:', e.message); } }
  const secs = Number(process.hrtime.bigint() - t0) / 1e9;

  if (!res.ok) { console.error(`[dedup] aborted: ${res.reason}`); process.exit(1); }

  if (dryRun) {
    console.log(`[dedup] DRY-RUN: ${res.before.total} rows -> ${res.before.distinct} distinct (${res.removed} removable) across ${res.before.sessions} sessions`);
    db.close();
    process.exit(0);
  }

  console.log(`[dedup] removed ${res.removed} rows, rewrote ${res.uuidRewritten} uuids, touched ${res.sessionsTouched}/${res.sessionsScanned} sessions in ${secs.toFixed(1)}s`);
  console.log(`[dedup] rows: ${res.before.total} -> ${res.after.total}`);

  if (doVacuum) {
    console.log('[dedup] VACUUM (reclaiming file space; needs ~2x free disk)...');
    db.exec('VACUUM');
  }
  db.close();
  console.log(`[dedup] file size after: ${mb(fs.statSync(resolved).size)}`);
  console.log('[dedup] done.');
})().catch((e) => { console.error('[dedup] FAILED:', e.message); process.exit(1); });
