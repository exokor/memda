'use strict';

// `fair-compare recost` — re-price a run from its settled cost.
//
//   fair-compare recost --run-id <id> [--state-root d] [--usage-db p] [--core-db p] [--settle-ms 120000]
//
// The runner reads an arm's cost the moment its lead reports READY, but the usage ledger ingests
// ASYNCHRONOUSLY (a worker thread walks the provider transcript directories), so a record read at
// that instant can be short by the calls that landed a moment later. `recost` re-reads every record's
// cost through cost.js#readCost with the EXACT window the runner stored (`record.costWindow`), re-runs
// the arm-purity gate on the settled cost, and rewrites the record atomically — keeping the
// runner's ORIGINAL reading as `costUsdAtReady` and the settled one as `costUsd`. It prints one line
// per record: `{taskId, arm, usd, settled, pure}`.
//
// READ-ONLY on both databases (cost.js opens them `{readOnly:true}`); the only write is the record's
// own record.json. No model/session/machine/path literal (interfaces.md rule).

const fs = require('node:fs');
const path = require('node:path');

const { writeFileAtomicSync } = require('@memda/shared/platform/fs-replace.js');
const { readCost } = require('./cost');
const { checkArmPurity } = require('./arms');
const { readRunRecords } = require('./grade-run');
// Reuse the runner CLI's own flag parser and state-root default rather than forking a second one.
const { parseArgs, defaultStateRoot } = require('./cmd-run');
const { getDataDir } = require('../../../lib/data-dir');

/** How long to keep re-reading for a settled answer before giving up (the ledger lag budget). */
const DEFAULT_SETTLE_MS = 120000;

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Write `file` through the platform seam (packages/shared/platform/fs-replace.js: temp file + rename), so a
 *  reader never sees a half-written record and the replace carries the win32 retry policy. */
function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomicSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * fix-up 13 (C): `<runRoot>/dev-ledgers/<name>` when the run snapshotted the dev instance's ledgers
 * before teardown, else null — so `recost` reads the run's own copy when the caller named no path.
 */
function devLedgerPath(runRoot, name) {
  if (!runRoot) return null;
  const file = path.join(runRoot, 'dev-ledgers', name);
  try { return fs.existsSync(file) ? file : null; } catch { return null; /* expected: an unreadable path reads as absent */ }
}

/**
 * fix-up 15: the ATTEMPT's own ledger file (`<record.ledgersDir>/<name>`) when the record names one and
 * the file is present, else null. The caller falls back to the run-level default, so a record from an
 * earlier attempt is never re-read through a later attempt's snapshot.
 */
function recordLedgerPath(record, name) {
  const dir = record && record.ledgersDir ? String(record.ledgersDir) : null;
  if (!dir) return null;
  const file = path.join(dir, name);
  try { return fs.existsSync(file) ? file : null; } catch { return null; /* expected: an unreadable path reads as absent */ }
}

/** The window to re-read a record with: its stored one, else a best-effort lead-only window. */
function windowOf(record) {
  if (record && record.costWindow) return record.costWindow;
  const lead = record && record.leadSessionId;
  return { rootCtmSessionIds: lead ? [lead] : [], since: null, until: null };
}

/**
 * @param {string[]} argv the args after the `recost` subcommand
 * @param {{write?:Function, writeErr?:Function}} [io]
 * @returns {Promise<{exitCode:number, json:object}>}
 */
async function run(argv = [], io = {}) {
  const args = parseArgs(argv);
  const runId = args['run-id'] ? String(args['run-id']) : '';
  if (!runId) return { exitCode: 1, json: { ok: false, error: 'missing_run_id' } };

  const stateRoot = args['state-root'] ? String(args['state-root']) : defaultStateRoot();
  const runRoot = path.join(stateRoot, 'fair-compare', runId);
  const settleMs = num(args['settle-ms'], DEFAULT_SETTLE_MS);

  // fix-up 13 (C): the dev instance's own ledgers are deleted at teardown, so a run that snapshotted
  // them into `<runRoot>/dev-ledgers/` is read from that copy — unless the caller named a path.
  const dataDir = getDataDir();
  // The run-level DEFAULT ledgers (fix-up 13 C) — used for a record that names no `ledgersDir`.
  const defaultUsageDbPath = args['usage-db'] ? String(args['usage-db']) : (devLedgerPath(runRoot, 'usage.db') || path.join(dataDir, 'usage.db'));
  const defaultCoreDbPath = args['core-db'] ? String(args['core-db']) : (devLedgerPath(runRoot, 'core.db') || path.join(dataDir, 'core.db'));

  const runJsonPath = path.join(runRoot, 'run.json');
  if (!fs.existsSync(runJsonPath)) {
    return { exitCode: 1, json: { ok: false, error: 'run_not_found', runRoot } };
  }
  const runConfig = JSON.parse(fs.readFileSync(runJsonPath, 'utf8'));

  const records = readRunRecords(runRoot);
  const out = [];
  const recordLedgersDirs = new Set();
  for (const { taskId, arm, record, recordPath } of records) {
    const window = windowOf(record);
    // fix-up 15: read the record's OWN attempt's ledgers when it names them, else the run default.
    if (record && record.ledgersDir) recordLedgersDirs.add(String(record.ledgersDir));
    const usageDbPath = args['usage-db'] ? String(args['usage-db']) : (recordLedgerPath(record, 'usage.db') || defaultUsageDbPath);
    const coreDbPath = args['core-db'] ? String(args['core-db']) : (recordLedgerPath(record, 'core.db') || defaultCoreDbPath);
    const cost = await readCost({
      usageDbPath,
      coreDbPath,
      rootCtmSessionIds: window.rootCtmSessionIds,
      // A DL record's window also names the reviewer workers (launched under their own parent, never
      // the lead) so a re-cost attributes them to `reviewers` exactly as the runner's first read did.
      reviewerRootIds: window.reviewerRootIds || [],
      since: window.since,
      until: window.until,
      settleMs,
    });
    const purity = checkArmPurity(arm, cost, runConfig);
    // Keep the runner's FIRST reading (a repeated recost must not overwrite it with its own previous
    // settle); the settled reading becomes the record's costUsd.
    const costUsdAtReady = Object.prototype.hasOwnProperty.call(record, 'costUsdAtReady')
      ? record.costUsdAtReady
      : record.costUsd;
    atomicWriteJson(recordPath, {
      ...record,
      costUsdAtReady,
      costUsd: cost,
      costWindow: window,
      costSettled: cost.settled,
      costPurity: purity,
    });
    out.push({ taskId, arm, usd: cost.usd, settled: cost.settled, pure: purity.pure });
  }

  return { exitCode: 0, json: { ok: true, runId, usageDbPath: defaultUsageDbPath, coreDbPath: defaultCoreDbPath, recordLedgersDirs: [...recordLedgersDirs], records: out } };
}

module.exports = { run, windowOf, recordLedgerPath };
