#!/usr/bin/env node
'use strict';

// The read-only census of resume-blocked sessions, grouped by code × startup dialog.
//
// Why it exists: Claude Code 2.1.326 began stopping restored sessions on its own
// `--add-dir` trust prompt. CTM quarantined those sessions as a bare `resume_no_frame` and the incident
// was invisible until a human read the raw `session_diagnostics` rows by hand. Two facts the
// quarantine already records, and neither of which any script counted:
//   `resume-blocked-set`  one row per block set — `code`, and `dialog`
//   `resume-blocked`      the block's `detail` (the screen that stopped it) and, additive, `dialog`
// A row written BEFORE the `dialog` field existed carries neither, so its `detail` is classified
// here with the SAME matcher the server used (`lib/input-readiness.js detectClaudeStartupDialog`) —
// the census and the wire can never disagree about what a screen was.
//
// One block is counted once even though the two rows above describe it: rows are folded per
// (session_id, code) and a block's dialog is taken from whichever of its rows knows it. So the
// headline number is blocks, not rows, and a re-block after a clear is a second block only when it
// is a second (session, code) pair — the census is a coarse instrument for "did a NEW door open",
// which is what a weekly upgrade ritual asks.
//
// The line the incident writes its own alarm on:
//   startup-dialog blocks (last 24h): <n>
// Non-zero on a fleet whose sessions are otherwise healthy means a new upstream dialog took lanes
// down, and names which one (add_dir_trust / folder_trust / auto_mode_notice / login).
//
// READ-ONLY, ALWAYS: opened through a `file:<path>?mode=ro` URI (node:sqlite passes it straight to
// sqlite3_open_v2), so it never creates the file, never writes a row and never touches journal_mode
// on a WAL db (this repo's hard rule for readonly connections) — the same shape
// bin/oneoff-census.js:138 uses, carryable by hand into `sqlite3 -readonly`.
//
// It NEVER throws out of main and NEVER exits non-zero (report by default) — a source it cannot
// read prints `resume-census: <reason>` and the process still exits 0, so a cron/ritual invocation
// cannot turn a missing telemetry.db into a red job.
//
//   node bin/resume-census.js [--since-hours H] [--json] [--db PATH]

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { getDataDir } = require('../lib/data-dir');
const { detectClaudeStartupDialog } = require('../lib/input-readiness');

const SET_EVENT = 'resume-blocked-set';
const BLOCKED_EVENT = 'resume-blocked';
const TABLE = 'session_diagnostics';
const DEFAULT_SINCE_HOURS = 24;
const NO_DIALOG = 'none';

function parseArgs(argv) {
  const opts = { json: false, dbPath: '', sinceHours: DEFAULT_SINCE_HOURS };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '--json') opts.json = true;
    else if (arg === '--db') { opts.dbPath = path.resolve(String(argv[i + 1] || '')); i += 1; }
    else if (arg.startsWith('--db=')) opts.dbPath = path.resolve(arg.slice('--db='.length));
    else if (arg === '--since-hours') {
      const n = Number(argv[i + 1]);
      opts.sinceHours = Number.isFinite(n) && n > 0 ? n : DEFAULT_SINCE_HOURS;
      i += 1;
    } else if (arg.startsWith('--since-hours=')) {
      const n = Number(arg.slice('--since-hours='.length));
      opts.sinceHours = Number.isFinite(n) && n > 0 ? n : DEFAULT_SINCE_HOURS;
    }
  }
  return opts;
}

function resolveDbPath(opts) {
  return opts.dbPath || path.join(getDataDir(), 'telemetry.db');
}

// The read-only URI. `mode=ro` is SQLite's own flag and rides in the URI rather than in a driver
// option, so a `mode=ro` open can never create the file and the operator can replay the same string.
function readOnlyUri(dbPath) {
  const absolute = path.resolve(dbPath);
  const encoded = absolute.split(path.sep).map((segment) => encodeURIComponent(segment)).join('/');
  return `file:${encoded}?mode=ro`;
}

function openReadOnly(dbPath) {
  return new DatabaseSync(readOnlyUri(dbPath));
}

// A file that is not a SQLite database at all raises on the first statement; `main`'s boundary turns
// that into an error line, so this probe stays a plain read (no catch to attribute).
function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function parseDetails(raw) {
  try {
    const parsed = JSON.parse(String(raw || ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {}; /* expected: a malformed/legacy details_json is an unclassifiable row, not a crash */
  }
}

// The dialog for one row: the recorded field when the row has one, else the screen it carries,
// classified with the server's own matcher.
function dialogOf(details) {
  const named = String(details.dialog || '');
  if (named) return named;
  return detectClaudeStartupDialog(String(details.detail || '')).kind || null;
}

function readRows(db, sinceHours) {
  return db.prepare(`
    SELECT session_id AS sessionId, event, details_json AS detailsJson, created_at AS createdAt
      FROM session_diagnostics
     WHERE event IN (?, ?)
       AND created_at >= datetime('now', ?)
     ORDER BY id ASC
  `).all(SET_EVENT, BLOCKED_EVENT, `-${sinceHours} hours`);
}

// Fold the two rows of one block into one entry per (session, code); a dialog known by either row wins.
function foldBlocks(rows) {
  const blocks = new Map();
  for (const row of rows) {
    const details = parseDetails(row.detailsJson);
    const code = String(details.code || '') || '(no code)';
    const key = `${String(row.sessionId || '')}\u0000${code}`;
    const block = blocks.get(key) || { code, dialog: null };
    if (!block.dialog) block.dialog = dialogOf(details);
    blocks.set(key, block);
  }
  return [...blocks.values()];
}

function groupBlocks(blocks) {
  const counts = new Map();
  for (const block of blocks) {
    const key = `${block.code}\u0000${block.dialog || ''}`;
    const entry = counts.get(key) || { code: block.code, dialog: block.dialog, count: 0 };
    entry.count += 1;
    counts.set(key, entry);
  }
  return [...counts.values()]
    .sort((a, b) => (b.count - a.count) || a.code.localeCompare(b.code) || String(a.dialog).localeCompare(String(b.dialog)));
}

function emptyReport(opts, error) {
  return {
    dbPath: resolveDbPath(opts),
    sinceHours: opts.sinceHours,
    rows: 0,
    blocks: 0,
    startupDialogBlocks: 0,
    groups: [],
    error,
  };
}

function buildReport(opts) {
  const dbPath = resolveDbPath(opts);
  if (!fs.existsSync(dbPath)) {
    return emptyReport(opts, `no telemetry db at ${dbPath}`);
  }
  const db = openReadOnly(dbPath);
  try {
    if (!tableExists(db, TABLE)) {
      return { dbPath, sinceHours: opts.sinceHours, rows: 0, blocks: 0, startupDialogBlocks: 0, groups: [], error: `no ${TABLE} table in ${dbPath}` };
    }
    const rows = readRows(db, opts.sinceHours);
    const blocks = foldBlocks(rows);
    const groups = groupBlocks(blocks);
    return {
      dbPath,
      sinceHours: opts.sinceHours,
      rows: rows.length,
      blocks: blocks.length,
      startupDialogBlocks: blocks.filter((block) => !!block.dialog).length,
      groups,
      error: '',
    };
  } finally {
    try { db.close(); } catch { /* expected: a close failure cannot change a read-only report */ }
  }
}

function renderText(report) {
  const lines = [];
  lines.push(`resume census — db=${report.dbPath} window=${report.sinceHours}h`);
  if (report.error) lines.push(`resume-census: ${report.error}`);
  lines.push(`resume blocks (last ${report.sinceHours}h): ${report.blocks} block(s) from ${report.rows} session_diagnostics row(s)`);
  for (const group of report.groups) {
    lines.push(`  ${group.code} · ${group.dialog || NO_DIALOG}: ${group.count}`);
  }
  lines.push(`startup-dialog blocks (last ${report.sinceHours}h): ${report.startupDialogBlocks}`);
  return lines.join('\n');
}

function renderJson(report) {
  return JSON.stringify({
    dbPath: report.dbPath,
    sinceHours: report.sinceHours,
    rows: report.rows,
    blocks: report.blocks,
    startupDialogBlocks: report.startupDialogBlocks,
    groups: report.groups,
    error: report.error,
  });
}

// Never throws and never exits non-zero: an unreadable store becomes the report's `error`, so the
// CLI path and an in-process caller are the same code. `write` is injectable so a caller (the test)
// can read the rendered census without patching `process.stdout`.
function main(argv, { write } = {}) {
  const opts = parseArgs(argv);
  let report;
  try {
    report = buildReport(opts);
  } catch (error) {
    /* REPORT: an unreadable/foreign file is the one failure `buildReport` can still raise; it is a
       line in the census, never a stack for the operator. */
    report = emptyReport(opts, `could not read ${resolveDbPath(opts)}: ${error && error.message ? error.message : error}`);
  }
  const text = `${opts.json ? renderJson(report) : renderText(report)}\n`;
  if (typeof write === 'function') write(text); else process.stdout.write(text);
  return report;
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    /* HANDLE: main already reports every read failure as a line; this is the last residue (a broken
       stdout, a bad argv), and it must still leave the process exiting 0. */
    process.stdout.write(`resume-census: ${error && error.message ? error.message : error}\n`);
  }
  process.exitCode = 0;
}

module.exports = {
  SET_EVENT,
  BLOCKED_EVENT,
  TABLE,
  DEFAULT_SINCE_HOURS,
  parseArgs,
  resolveDbPath,
  readOnlyUri,
  openReadOnly,
  tableExists,
  dialogOf,
  readRows,
  foldBlocks,
  groupBlocks,
  buildReport,
  emptyReport,
  renderText,
  renderJson,
  main,
};
