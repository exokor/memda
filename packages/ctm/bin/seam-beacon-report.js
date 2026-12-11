#!/usr/bin/env node
'use strict';

// A read-only, counts-only reader for
// the reader-seam beacon — session_diagnostics rows whose event is 'client-history-seam-crossing'.
// The reader seam designs' acceptance evidence lives in these rows, and the 500-row per-session
// retention cap (plus the HTTP API's own 500-row window) can hide or evict it. This script reads
// the SQLite FILE directly instead:
//
//   node bin/seam-beacon-report.js [--db PATH] [--ledger PATH] [--since 'YYYY-MM-DD HH:MM:SS' | boot] [--hours N] [--session SID8] [--json]
//
// (non-negotiable): never contacts 3456/3457 (no HTTP at all), opens the db file READ-ONLY
// (readonly: true, fileMustExist: true), never sets a pragma (no journal_mode change), never writes.
// The restart ledger is read with a plain readFileSync — read-only, no fd kept.
//
// `--since boot` locates primary's last boot in the
// RESTART LEDGER (lib/restart-ledger.js writes it at boot, JSONL), not in the db: ctm_runtime_events
// hashes its event_id/idempotency_key (`event-v2:<hash>` / `idem-v2:<hash>`), so no pid survives
// there and the probe rows cannot identify a boot (observed on a dev telemetry.db and on primary).
// A BOOT entry is either
//   - stage === 'new_process_started' — a clean restart's own boot receipt (it carries newPid), or
//   - method === 'launchd-respawn' with reason starting 'no clean-shutdown marker found at boot'
//     — an unclean (signal/kill) boot.
// Other launchd-respawn entries are NOT boots (e.g. reason 'restore complete (no restart id)').
// Boot = the greatest `at` among boot entries, floored to the second as UTC 'YYYY-MM-DD HH:MM:SS'.
//
// Privacy: counts only. Session ids are never printed; no string that came out of a row is
// echoed except the small enumerated categorical fields (joinKind, the joinVerified bucket, joinWhy)
// and, through `--since boot`, the boot timestamp derived from the ledger entry's own `at`.

const fs = require('node:fs');
const path = require('node:path');
const { getDataDir } = require('../lib/data-dir');

const SEAM_EVENT = 'client-history-seam-crossing';
const DEFAULT_HOURS = 24;
// An unclean boot is a launchd-respawn entry with exactly this reason prefix.
const UNCLEAN_BOOT_REASON = 'no clean-shutdown marker found at boot';
const BOOT = 'boot';
// A session whose TOTAL diagnostic-row count is at/over this is at the 500-row cap or close to
// it, so its seam evidence may already have been truncated by retention: worth flagging.
const SESSION_AT_CAP_THRESHOLD = 490;

const USAGE = `usage: node bin/seam-beacon-report.js [--db PATH] [--ledger PATH] [--since 'YYYY-MM-DD HH:MM:SS' | boot] [--hours N] [--session SID8] [--json]

  --db PATH      SQLite file to read (default: <data dir>/telemetry.db, via lib/data-dir.js).
                 Opened READ-ONLY (readonly: true, fileMustExist: true); no pragma is set.
  --since TS     UTC 'YYYY-MM-DD HH:MM:SS' lower bound on created_at (inclusive).
  --since boot   self-locating lower bound: the last boot in the restart ledger — a clean restart's
                 'new_process_started' entry, else a launchd-respawn entry whose reason says the
                 clean-shutdown marker was missing. Exits 2 with
                 "seam-beacon-report: no boot entry in <path>: cannot locate boot" when the ledger
                 is missing or holds no boot entry.
  --ledger PATH  restart ledger (JSONL) to read for --since boot; read-only. Default: the ledger
                 beside --db (<db dir>/logs/restart-ledger.jsonl), else the instance's own ledger
                 from lib/restart-ledger.js restartLedgerPath() (primary: ~/.memda/logs/restart-ledger.jsonl).
  --hours N      window length in hours (default: ${DEFAULT_HOURS}). ALONE it means a window ENDING NOW,
                 [now - N h, now]. Given WITH --since it bounds the other end instead, [since,
                 since + N h] — so '--since boot --hours 24' reads the first 24 h after boot.
  --session SID  restrict to one session, by session-id PREFIX (the beacon's own sid8 form).
  --json         print the JSON report (also the default output).
  --help, -h     print this usage and exit 0.

Output is counts only: no row text and no session id is ever printed.`;

// The table's created_at format is `datetime('now')` — 'YYYY-MM-DD HH:MM:SS' in UTC.
const UTC_STAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

function fmtUtc(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

function parseUtc(stamp) {
  return Date.parse(`${stamp.replace(' ', 'T')}Z`);
}

function normaliseSince(raw) {
  const value = String(raw || '').trim().replace('T', ' ');
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return `${value} 00:00:00`;
  if (UTC_STAMP.test(value)) return value;
  throw new Error(`--since must be a UTC 'YYYY-MM-DD HH:MM:SS' timestamp, got ${JSON.stringify(String(raw))}`);
}

// Is this restart-ledger entry a boot? (see the file header for the rule)
function isBootEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.stage === 'new_process_started') return true; // a clean restart's boot receipt (newPid)
  return entry.method === 'launchd-respawn'
    && typeof entry.reason === 'string'
    && entry.reason.startsWith(UNCLEAN_BOOT_REASON);
}

// The last boot, as a UTC 'YYYY-MM-DD HH:MM:SS' string, or null when the ledger text carries
// no boot entry. Pure over the FILE TEXT (the caller owns the read; nothing here opens or writes
// anything). The greatest `at` wins; it is FLOORED to the second so the boot second itself is
// inside the window (created_at never carries sub-second precision).
function bootSince(ledgerText) {
  let bootMs = null;
  for (const line of String(ledgerText == null ? '' : ledgerText).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry = null;
    try {
      entry = JSON.parse(trimmed);
    } catch { continue; /* expected: a torn/rotated/partial JSONL line is skipped, never fatal */ }
    if (!isBootEntry(entry)) continue;
    const atMs = Date.parse(String(entry.at || ''));
    if (!Number.isFinite(atMs)) continue;
    if (bootMs === null || atMs > bootMs) bootMs = atMs;
  }
  return bootMs === null ? null : fmtUtc(Math.floor(bootMs / 1000) * 1000);
}

// Which ledger `--since boot` reads: --ledger wins; a --db in a dev data dir implies THAT dir's own
// ledger (<db dir>/logs/restart-ledger.jsonl); otherwise the instance's own ledger.
function activeLedgerPath(args = {}) {
  if (args.ledger) return args.ledger;
  if (args.db) return path.join(path.dirname(args.db), 'logs', 'restart-ledger.jsonl');
  return require('../lib/restart-ledger').restartLedgerPath();
}

function readLedgerText(ledgerPath) {
  try {
    return fs.readFileSync(ledgerPath, 'utf8');
  } catch {
    return ''; /* expected: a missing/unreadable ledger has no boot entry — the caller reports it */
  }
}

function parseArgs(argv) {
  const args = {
    db: '', ledger: '', since: '', hours: DEFAULT_HOURS, hoursExplicit: false, session: '', json: false, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--help' || flag === '-h') args.help = true;
    else if (flag === '--json') args.json = true;
    else if (flag === '--db') {
      args.db = String(argv[++i] || '');
      if (!args.db) throw new Error('--db requires a path');
    } else if (flag === '--ledger') {
      args.ledger = String(argv[++i] || '');
      if (!args.ledger) throw new Error('--ledger requires a path');
    } else if (flag === '--since') {
      i += 1;
      const raw = String(argv[i] == null ? '' : argv[i]).trim();
      // 'boot' is a marker, resolved against the already-open db by run(); anything else
      // must be a timestamp.
      args.since = raw === BOOT ? BOOT : normaliseSince(raw);
    } else if (flag === '--hours') {
      const hours = Number(argv[++i]);
      if (!Number.isFinite(hours) || hours <= 0) throw new Error('--hours requires a positive number');
      args.hours = hours;
      args.hoursExplicit = true;
    } else if (flag === '--session') {
      const session = String(argv[++i] || '');
      // A prefix, not a pattern: reject the LIKE metacharacters so a caller cannot widen the
      // filter by accident (the value is bound as a parameter either way).
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(session)) throw new Error('--session requires a session-id prefix (<= 64 chars of [A-Za-z0-9_-])');
      args.session = session;
    } else {
      throw new Error(`unknown argument ${JSON.stringify(flag)}`);
    }
  }
  return args;
}

// Pure over an already-open better-sqlite3 handle: `opts` is { since?, hours?, hoursExplicit?, session?, now? }.
// `since` is a resolved UTC timestamp (a caller that passes 'boot' must resolve it first — see run()).
// Returns the counts-only report object; the caller owns the handle.
function report(db, opts = {}) {
  const nowMs = Number.isFinite(opts.now) ? opts.now : Date.now();
  const hours = Number.isFinite(opts.hours) ? opts.hours : DEFAULT_HOURS;
  const since = opts.since ? normaliseSince(opts.since) : fmtUtc(nowMs - (hours * 3600 * 1000));
  // --hours alone means a window ENDING NOW; --hours WITH --since bounds the other end instead,
  // [since, since + N h] (the shape `--since boot --hours 24` needs).
  const bounded = Boolean(opts.since && opts.hoursExplicit);
  const until = bounded ? fmtUtc(parseUtc(since) + (hours * 3600 * 1000)) : fmtUtc(nowMs);

  const clauses = ['event = ?', 'created_at >= ?'];
  const params = [SEAM_EVENT, since];
  if (bounded) {
    clauses.push('created_at <= ?');
    params.push(until);
  }
  if (opts.session) {
    clauses.push("session_id LIKE ? || '%'");
    params.push(opts.session);
  }
  const rows = db.prepare(
    `SELECT session_id, details_json FROM session_diagnostics WHERE ${clauses.join(' AND ')}`
  ).all(...params);

  const sessionIds = new Set();
  const byKind = {};
  const joinWhy = {};
  const hidden = [];
  let entries = 0;
  let landings = 0;
  let provenWithDup = 0;
  let provenBelow = 0;
  let belowMax = 0;
  let dup3 = 0;
  let fenceNonNull = 0;
  let missingVerifiedKey = 0;

  for (const row of rows) {
    sessionIds.add(row.session_id);
    let details = null;
    try {
      details = JSON.parse(row.details_json);
    } catch { /* expected: a malformed/truncated details_json is skipped, never fatal for a counts report */ }
    const d = (details && typeof details === 'object') ? details : {};
    if (d.to === 'transcript') entries += 1;
    const kind = (typeof d.joinKind === 'string' && d.joinKind) ? d.joinKind : null;
    if (!kind) continue; // not a landing
    landings += 1;
    // v = the content proof backed this landing, nv = it explicitly did not, v? = either the key
    // is absent (an older client) or the value is null (no continuous cut recorded).
    const verified = d.joinVerified === true ? 'v' : (d.joinVerified === false ? 'nv' : 'v?');
    const kindKey = `${kind}/${verified}`;
    byKind[kindKey] = (byKind[kindKey] || 0) + 1;
    if (!('joinVerified' in d)) missingVerifiedKey += 1;
    if (typeof d.joinWhy === 'string' && d.joinWhy) joinWhy[d.joinWhy] = (joinWhy[d.joinWhy] || 0) + 1;
    if (Number.isSafeInteger(d.joinHidden)) hidden.push(d.joinHidden);
    // Retired the fence: no record carries one any more, so this stays 0. A MISSING key is
    // not a fence either — only an actual non-null value counts.
    if (d.paintedFence !== null && d.paintedFence !== undefined) fenceNonNull += 1;
    if (kind === 'proven' && Number.isSafeInteger(d.joinDup) && d.joinDup > 0) provenWithDup += 1;
    // A landing proved through the window rule carries joinBelow > 0 (the transcript
    // rows the app held below its screen). Optional field: an older client has no key at all, and
    // joinDiag writes null when the store had no `below` — both are ignored, never counted as 0.
    if (Number.isSafeInteger(d.joinBelow)) {
      if (d.joinBelow > belowMax) belowMax = d.joinBelow;
      if (kind === 'proven' && d.joinBelow > 0) provenBelow += 1;
    }
    if (Number.isSafeInteger(d.joinDup) && d.joinDup >= 3) dup3 += 1;
  }

  hidden.sort((a, b) => a - b);
  // Sessions in THIS result whose TOTAL diagnostic-row count says retention may already have
  // truncated them. Counts only — the session id itself never leaves this function.
  const countRows = db.prepare('SELECT COUNT(*) AS n FROM session_diagnostics WHERE session_id = ?');
  let sessionsAtCap = 0;
  for (const sessionId of sessionIds) {
    if (countRows.get(sessionId).n >= SESSION_AT_CAP_THRESHOLD) sessionsAtCap += 1;
  }

  return {
    window: { since, until },
    rows: rows.length,
    sessions: sessionIds.size,
    entries,
    landings,
    byKind,
    provenWithDup, // MUST be 0 — a proven landing never repeats a block
    provenBelow, // landings proved through the window rule (joinBelow > 0); 0 = never scrolled
    belowMax, // max joinBelow among landings; 0 = no landing carried the field
    dup3,
    dup3Share: landings ? Number((dup3 / landings).toFixed(3)) : 0,
    joinWhy,
    hiddenP50: hidden.length ? hidden[Math.max(0, Math.ceil(hidden.length / 2) - 1)] : null, // nearest-rank
    hiddenMax: hidden.length ? hidden[hidden.length - 1] : null,
    fenceNonNull, // MUST be 0
    missingVerifiedKey,
    sessionsAtCap,
  };
}

// The whole CLI as a function of (argv, io) -> exit code, so the real parse -> open -> report ->
// print path is exercisable in-process (no spawn, no process.exit) while main() stays a one-liner.
function run(argv, io = {}) {
  const stdout = io.out || process.stdout;
  const stderr = io.err || process.stderr;
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    stderr.write(`seam-beacon-report: ${error.message}\n\n${USAGE}\n`);
    return 2;
  }
  if (args.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (args.session && args.session.length !== 8) {
    // Not fatal: the beacon's sid8 is 8 chars, but any prefix is a valid narrowing filter.
    stderr.write(`seam-beacon-report: note: --session '${args.session}' is not 8 chars; it is used as a prefix.\n`);
  }
  const dbPath = args.db || path.join(getDataDir(), 'telemetry.db');
  let since = args.since;
  if (since === BOOT) {
    // Read the restart ledger (plain readFileSync, read-only). Resolved BEFORE the db is
    // opened, so a boot we cannot locate is reported as such rather than as a db error.
    const ledgerPath = activeLedgerPath(args);
    since = bootSince(readLedgerText(ledgerPath));
    if (!since) {
      stderr.write(`seam-beacon-report: no boot entry in ${ledgerPath}: cannot locate boot\n`);
      return 2;
    }
  }
  const Database = require('better-sqlite3');
  let db = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const result = report(db, {
      since, hours: args.hours, hoursExplicit: args.hoursExplicit, session: args.session, now: Date.now(),
    });
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    stderr.write(`seam-beacon-report: ${dbPath}: ${error.message}\n`);
    return 1;
  } finally {
    if (db) {
      try {
        db.close();
      } catch { /* expected: closing a read-only handle cannot fail usefully; never mask the error above */ }
    }
  }
}

function main(argv) {
  process.exitCode = run(argv);
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { report, parseArgs, run, bootSince, isBootEntry, activeLedgerPath, SEAM_EVENT, USAGE };
