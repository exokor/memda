#!/usr/bin/env node
'use strict';

// The one-off BACKFILL of the
// lane OUTCOME LEDGER — `lib/program/lane-outcome.js#recordLaneOutcome` run over every lane that already
// carries an `ended_json`, so the ~130 lanes ended before this landed get the same strict label the
// live end writers now write.
//
//   node bin/lane-outcomes-backfill.js --db <path>                 # DRY RUN (default) — prints, writes nothing
//   node bin/lane-outcomes-backfill.js --db <path> --write         # writes the rows
//   node bin/lane-outcomes-backfill.js --db <path> --write --allow-live-db
//
// DRY RUN IS THE DEFAULT and opens the database read-only; `--write` is the ONLY way a row is written.
// The resolved --db path is REFUSED (exit 2) when `--write` names a file inside the live data dir
// (lib/data-dir.js#getDataDir()) unless `--allow-live-db` is also passed — that flag exists only for an
// owner who has stopped CTM and accepts writing to the live store. Both halves call the SAME
// `recordLaneOutcome`, so the dry run's numbers are the write's numbers (the fixture's counts).
//
// A test passes its own fixture: `--db <tmp>/fixture.db` (never the live store) plus `--landing-dir`
// pointing at a fixture landing JOBS directory. Nothing here reads `~/.memda/data` unless the caller
// leaves `--db` at its default AND passes --allow-live-db; the default is printed either way.
//
// NEVER requires server.js and never calls db.initDb().

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const { getDataDir } = require('../lib/data-dir');
const { buildLaneOutcomeRow, recordLaneOutcome, refreshUnsettledLaneOutcomes } = require('../lib/program/lane-outcome');

const USAGE = [
  'usage: node bin/lane-outcomes-backfill.js [--db <path>] [--dry-run|--write] [--json]',
  '                                          [--landing-dir <dir>] [--limit <n>] [--allow-live-db]',
  '',
  '  --db <path>          core.db to read (default: <data dir>/core.db)',
  '  --dry-run            compute + print only; writes NOTHING (the default)',
  '  --write              write one program_lane_outcomes row per ended lane (alias: --apply)',
  '  --json               print the report as JSON',
  '  --landing-dir <dir>  landing JOBS directory (default: <git-common-dir>/landing/jobs per lane)',
  '  --limit <n>          stop after n lanes (a smoke run over a big store)',
  '  --allow-live-db      permit --write on the live data dir (stop CTM first)',
].join('\n');

/**
 * `--db <path>`, the mode flags, and the two bounds. Unknown arguments are an error (exit 2), never
 * ignored — a typo'd flag must not silently become a dry run.
 */
function parseArgs(argv) {
  const opts = { db: null, write: false, json: false, landingDir: null, limit: null, allowLiveDb: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--db') { opts.db = argv[i + 1]; i += 1; }
    else if (arg === '--write' || arg === '--apply') opts.write = true;
    else if (arg === '--dry-run') opts.write = false;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--landing-dir') { opts.landingDir = argv[i + 1]; i += 1; }
    else if (arg === '--limit') { opts.limit = Number(argv[i + 1]); i += 1; }
    else if (arg === '--allow-live-db') opts.allowLiveDb = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else return { error: `unknown argument: ${arg}` };
  }
  if (opts.limit !== null && (!Number.isSafeInteger(opts.limit) || opts.limit <= 0)) return { error: '--limit must be a positive integer' };
  return opts;
}

function isUnderLiveDataDir(dbPath) {
  const live = path.resolve(getDataDir());
  const resolved = path.resolve(dbPath);
  return resolved === live || resolved.startsWith(live + path.sep);
}

/** Every ended lane's ticket, oldest first (deterministic; the ledger is keyed by ticket anyway). */
function endedLaneTickets(db, limit) {
  const rows = db.prepare('SELECT ticket_id FROM program_lanes WHERE ended_json IS NOT NULL ORDER BY created_at, ticket_id').all();
  const ids = (rows || []).map((row) => String(row.ticket_id));
  return limit === null ? ids : ids.slice(0, limit);
}

/**
 * The one function: run the ledger builder over every ended lane. Read-only when `dryRun` is true.
 *
 * After a WRITE pass the backfill also runs `refreshUnsettledLaneOutcomes`, because
 * this walk is exactly the situation the `settled` column exists for — the ~130 lanes being backfilled
 * ended long ago, but a handful still have a landing job queued/running, and those rows must be
 * recomputed rather than frozen as `unmeasured` forever. A dry run writes nothing (so there is nothing
 * to refresh) and reports `{refreshed: 0, settled: 0}`.
 *
 * @param {{db:object, dryRun?:boolean, landingDir?:string|null, now?:number|Date, limit?:number|null}} args
 * @returns {Promise<{lanes:number, written:number, refused:Array<{ticket_id:string, code:string}>,
 *                    rows:Array<object>, counts:object, refresh:{refreshed:number, settled:number}}>}
 */
async function runBackfill({ db, dryRun = true, landingDir = null, now, limit = null } = {}) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('runBackfill: db is required');
  const ticketIds = endedLaneTickets(db, limit === null || limit === undefined ? null : Number(limit));
  const deps = {
    db,
    now,
    // The ledger reads transcripts/landing files itself; `--landing-dir` names a JOBS directory, so its
    // parent is the landing ROOT `listJobs` takes.
    landingRootDir: landingDir ? path.dirname(path.resolve(landingDir)) : undefined,
  };
  const rows = [];
  const refused = [];
  let written = 0;
  for (const ticketId of ticketIds) {
    // eslint-disable-next-line no-await-in-loop -- one lane at a time, bounded by --limit; the ledger is
    // one small statement per lane and a parallel fan-out would only reorder the transcript reads.
    const result = dryRun
      ? await buildLaneOutcomeRow(ticketId, deps)
      : await recordLaneOutcome(ticketId, deps);
    if (!result.ok) {
      refused.push({ ticket_id: ticketId, code: result.code });
      continue;
    }
    rows.push(result.row);
    if (!dryRun) written += 1;
  }
  const refresh = dryRun ? { refreshed: 0, settled: 0 } : await refreshUnsettledLaneOutcomes(deps);
  return { lanes: ticketIds.length, written, refused, rows, counts: countLabels(rows), refresh };
}

/** `{delivered, not_delivered, unmeasured}` plus the per-key breakdown. */
function countLabels(rows) {
  const counts = { delivered: 0, not_delivered: 0, unmeasured: 0 };
  const byKey = {};
  for (const row of Array.isArray(rows) ? rows : []) {
    if (counts[row.label] === undefined) counts[row.label] = 0;
    counts[row.label] += 1;
    const key = `${row.model || '(no model)'} · ${row.lane_class}`;
    if (!byKey[key]) byKey[key] = { delivered: 0, not_delivered: 0, unmeasured: 0 };
    byKey[key][row.label] = (byKey[key][row.label] || 0) + 1;
  }
  return { ...counts, by_key: byKey };
}

function reportLines(report, { dryRun, dbPath }) {
  const verb = dryRun ? 'would write' : 'wrote';
  const lines = [
    `lane outcomes: ${report.lanes} ended lane(s) in ${dbPath} — ${verb} ${dryRun ? report.rows.length : report.written} row(s)`,
    `delivered ${report.counts.delivered} · not_delivered ${report.counts.not_delivered} · unmeasured ${report.counts.unmeasured}`,
  ];
  for (const [key, value] of Object.entries(report.counts.by_key || {}).sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`  ${key}: delivered ${value.delivered} · not_delivered ${value.not_delivered} · unmeasured ${value.unmeasured}`);
  }
  if (report.refused.length) lines.push(`  refused ${report.refused.length}: ${report.refused.map((r) => `${r.ticket_id}(${r.code})`).join(', ')}`);
  if (!dryRun && report.refresh) lines.push(`  settled ${report.refresh.settled} of ${report.refresh.refreshed} unsettled row(s) recomputed`);
  return lines;
}

/**
 * `io` is a test seam, not a feature: `{stdout, stderr}` receive the report text. A caller that
 * passes nothing writes to the process streams exactly as a CLI must. (A test that instead patched
 * `process.stdout` itself would swallow the test runner's own report lines for the neighbouring
 * tests, so the seam lives here.)
 */
async function main(argv, io = {}) {
  const stdout = typeof io.stdout === 'function' ? io.stdout : (text) => { process.stdout.write(text); };
  const stderr = typeof io.stderr === 'function' ? io.stderr : (text) => { process.stderr.write(text); };
  const parsed = parseArgs(argv);
  if (parsed.error) { stderr(`lane-outcomes-backfill: ${parsed.error}\n${USAGE}\n`); return 2; }
  if (parsed.help) { stdout(`${USAGE}\n`); return 0; }
  const dbPath = path.resolve(parsed.db || path.join(getDataDir(), 'core.db'));
  if (!fs.existsSync(dbPath)) { stderr(`lane-outcomes-backfill: database not found: ${dbPath}\n`); return 2; }
  if (parsed.write && !parsed.allowLiveDb && isUnderLiveDataDir(dbPath)) {
    stderr(
      `lane-outcomes-backfill: refusing --write on ${dbPath}: it is inside the live data dir `
      + `${path.resolve(getDataDir())}. Run the backfill on a copy (the safe path), or pass --allow-live-db `
      + 'to write the live store.\n');
    return 2;
  }
  const db = parsed.write ? new Database(dbPath) : new Database(dbPath, { readonly: true });
  let report;
  try {
    report = await runBackfill({
      db, dryRun: !parsed.write, landingDir: parsed.landingDir, limit: parsed.limit,
      now: Date.now(),
    });
  } finally {
    db.close();
  }
  if (parsed.json) stdout(`${JSON.stringify({ db: dbPath, dry_run: !parsed.write, ...report }, null, 2)}\n`);
  else stdout(`${reportLines(report, { dryRun: !parsed.write, dbPath }).join('\n')}\n`);
  return 0;
}

module.exports = { parseArgs, runBackfill, countLabels, endedLaneTickets, isUnderLiveDataDir, main, USAGE };

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`lane-outcomes-backfill: ${(error && error.stack) || error}\n`);
    process.exitCode = 1;
  });
}
