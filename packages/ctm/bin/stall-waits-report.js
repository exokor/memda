#!/usr/bin/env node
'use strict';

// Rank what the CTM main
// thread was blocked on during a stall.
//
// WHY IT EXISTS. Every stall row on Linux carries a wait histogram: `linux.waits` (the
// top 5 `syscall|target|wchan|state` keys by sample count), `linux.waitSamples` (total samples in
// the window) and `linux.otherSamples` (samples past the 16-key cap). A raw row says how long the
// main thread was gone; it does not say which syscall on which file held it. This report folds
// many rows into one ranked table so the top blocking site can be named from data, which is what
// gates a fix (no fix before this report exists).
//
// READ-ONLY. The stall log is a local JSONL file, streamed line by line with readline -- never
// loaded whole (it is streamed line by line). No DB, no network, no writes anywhere.
//
// ESTIMATED BLOCKED MS. For one row, a wait key's share of `blockedMs` is `entry.samples /
// linux.waitSamples` (the window's sampling is uniform, so the sample fraction estimates the time
// fraction). The report sums that over every row that carried the key -- an estimate, never a
// measurement, and it is labelled `est. blocked ms` for that reason.
//
// usage:
//   node bin/stall-waits-report.js [--file <path>] [--hours 24] [--min-ms 1000]
//                                  [--role ctm-server] [--instance primary] [--json]
//
//   --file <path>     stall JSONL to read (default ~/.memda/logs/ctm-main-stalls.jsonl)
//   --hours <n>       only rows with startedAt >= now - n hours (default 24)
//   --min-ms <n>      only rows with blockedMs >= n (default 1000)
//   --role <name>     only rows whose role matches exactly (default: no filter)
//   --instance <name> only rows whose instance matches exactly (default: no filter)
//   --json            print { totals, waits: [...] } as JSON (the same numbers as the table)

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const DEFAULT_LOG = path.join(os.homedir(), '.memda', 'logs', 'ctm-main-stalls.jsonl');
const HOUR_MS = 3600000;

class UsageError extends Error {}

function usage() {
  return [
    'usage: node bin/stall-waits-report.js [--file <path>] [--hours 24] [--min-ms 1000] [--role <name>] [--instance <name>] [--json]',
    `  --file <path>      stall JSONL to read (default ${DEFAULT_LOG})`,
    '  --hours <n>        only rows with startedAt >= now - n hours (default 24)',
    '  --min-ms <n>       only rows with blockedMs >= n (default 1000)',
    '  --role <name>      only rows whose role matches exactly (default: no filter)',
    '  --instance <name>  only rows whose instance matches exactly (default: no filter)',
    '  --json             print { totals, waits: [...] } as JSON instead of the table',
  ].join('\n');
}

// A numeric option value; a non-numeric or negative value is a usage error, never a silent NaN
// (a NaN `hours` would compare false for every row and read as "no stalls", the worst failure).
function numberOption(arg, value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new UsageError(`${arg} needs a non-negative number, got ${value}`);
  return n;
}

function parseArgs(argv) {
  const parsed = { file: DEFAULT_LOG, hours: 24, minMs: 1000, role: null, instance: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue; }
    if (arg === '--json') { parsed.json = true; continue; }
    if (['--file', '--hours', '--min-ms', '--role', '--instance'].includes(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      i += 1;
      if (arg === '--file') parsed.file = value;
      else if (arg === '--hours') parsed.hours = numberOption(arg, value);
      else if (arg === '--min-ms') parsed.minMs = numberOption(arg, value);
      else if (arg === '--role') parsed.role = value;
      else parsed.instance = value;
      continue;
    }
    throw new UsageError(`unknown option ${arg}`);
  }
  return parsed;
}

/* ------------------------------------------------------------------ *
 * Aggregation
 * ------------------------------------------------------------------ */

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Folds ONE parsed row into the running aggregate. Mutates `acc`; returns true when the row was
 * counted as considered. A row is considered when it passes every filter: `startedAt` inside the
 * window, `blockedMs >= minMs`, and (when given) an exact `role`/`instance` match. The count
 * invariants the report prints hold by construction here: considered = withWaits + withoutWaits.
 */
function foldRow(acc, row, opts) {
  if (!isObject(row)) return false;
  const startedAt = Number(row.startedAt);
  const blockedMs = Number(row.blockedMs);
  if (!Number.isFinite(startedAt) || startedAt < opts.windowStart) return false;
  if (!Number.isFinite(blockedMs) || blockedMs < opts.minMs) return false;
  if (opts.role !== null && row.role !== opts.role) return false;
  if (opts.instance !== null && row.instance !== opts.instance) return false;

  acc.totals.rowsConsidered += 1;
  acc.totals.blockedMsConsidered += blockedMs;

  const linux = isObject(row.linux) ? row.linux : null;
  const waits = linux && Array.isArray(linux.waits) ? linux.waits : null;
  if (!waits || waits.length === 0) {
    acc.totals.rowsWithoutWaits += 1;
    return true;
  }
  acc.totals.rowsWithWaits += 1;

  // The denominator is the window's TOTAL sample count, not the sum of the top-5 entries: a window
  // that spilled into `otherSamples` would otherwise over-attribute time to the visible keys. When
  // waitSamples is missing/zero (a hand-written row), fall back to the entries' own sum; a window
  // with no samples at all contributes no time (never a divide-by-zero -> NaN).
  let denom = Number(linux.waitSamples);
  if (!Number.isFinite(denom) || denom <= 0) {
    denom = waits.reduce((sum, entry) => sum + (Number(isObject(entry) && entry.samples) || 0), 0);
  }
  for (const entry of waits) {
    if (!isObject(entry)) continue;
    const syscall = entry.syscall === undefined || entry.syscall === null ? '' : String(entry.syscall);
    const target = entry.target === undefined || entry.target === null ? '' : String(entry.target);
    const wchan = entry.wchan === undefined || entry.wchan === null ? '' : String(entry.wchan);
    const samples = Number(entry.samples);
    if (!Number.isFinite(samples) || samples <= 0) continue;
    const key = `${syscall}|${target}|${wchan}`;
    let bucket = acc.keys.get(key);
    if (!bucket) {
      bucket = { syscall, target, wchan, rows: 0, samples: 0, estMs: 0 };
      acc.keys.set(key, bucket);
    }
    bucket.rows += 1;
    bucket.samples += samples;
    if (denom > 0) bucket.estMs += (blockedMs * samples) / denom;
  }
  return true;
}

/** The report object from a finished aggregate: rows sorted by estMs desc (ties by key asc). */
function finalize(acc) {
  const waits = [...acc.keys.entries()]
    .sort((a, b) => (b[1].estMs - a[1].estMs) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([, bucket]) => ({
      syscall: bucket.syscall,
      target: bucket.target,
      wchan: bucket.wchan,
      rows: bucket.rows,
      samples: bucket.samples,
      estMs: Math.round(bucket.estMs),
    }));
  return { totals: { ...acc.totals, blockedMsConsidered: Math.round(acc.totals.blockedMsConsidered) }, waits };
}

/**
 * Streams the stall log and folds every matching row. Read-only; never loads the file whole.
 * `now` is injected so the `--hours` window is deterministic in tests (a number, or a function).
 * A line that is not JSON (or not an object) is counted in `badLines` and never thrown.
 */
async function aggregate(opts = {}) {
  const file = opts.file || DEFAULT_LOG;
  const hours = Number.isFinite(opts.hours) ? opts.hours : 24;
  const minMs = Number.isFinite(opts.minMs) ? opts.minMs : 1000;
  const role = opts.role === undefined || opts.role === null ? null : String(opts.role);
  const instance = opts.instance === undefined || opts.instance === null ? null : String(opts.instance);
  const nowMs = typeof opts.now === 'function' ? Number(opts.now()) : (Number.isFinite(opts.now) ? Number(opts.now) : Date.now());

  const acc = {
    totals: { rowsConsidered: 0, rowsWithWaits: 0, rowsWithoutWaits: 0, badLines: 0, blockedMsConsidered: 0 },
    keys: new Map(),
  };
  const foldOpts = { windowStart: nowMs - hours * HOUR_MS, minMs, role, instance };

  const lines = readline.createInterface({
    input: fs.createReadStream(file, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      /* expected: a torn or truncated tail line in an append-only log -- count it, never throw */
      acc.totals.badLines += 1;
      continue;
    }
    if (!isObject(row)) {
      // A JSON scalar/array where a row object was expected is as unreadable as a parse failure.
      acc.totals.badLines += 1;
      continue;
    }
    foldRow(acc, row, foldOpts);
  }
  return finalize(acc);
}

/* ------------------------------------------------------------------ *
 * Output
 * ------------------------------------------------------------------ */

function pad(text, width) { return String(text).padEnd(width); }
function padLeft(text, width) { return String(text).padStart(width); }
function numberText(value) { return Number(value).toLocaleString('en-US'); }

function tableLines(report) {
  const lines = [];
  lines.push(`${pad('syscall', 16)}${pad('target', 44)}${pad('wchan', 28)}${padLeft('rows', 7)}${padLeft('samples', 9)}${padLeft('est. blocked ms', 17)}`);
  for (const wait of report.waits) {
    lines.push(`${pad(wait.syscall, 16)}${pad(wait.target, 44)}${pad(wait.wchan, 28)}`
      + `${padLeft(numberText(wait.rows), 7)}${padLeft(numberText(wait.samples), 9)}${padLeft(numberText(wait.estMs), 17)}`);
  }
  const t = report.totals;
  lines.push(`rows considered ${numberText(t.rowsConsidered)} · with waits ${numberText(t.rowsWithWaits)}`
    + ` · without waits ${numberText(t.rowsWithoutWaits)} · bad lines ${numberText(t.badLines)}`
    + ` · blocked ms considered ${numberText(t.blockedMsConsidered)}`);
  return lines;
}

async function main(argv = process.argv.slice(2), io = {}) {
  const out = io.stdout || process.stdout;
  const args = parseArgs(argv);
  if (args.help) { out.write(`${usage()}\n`); return 0; }
  const report = await aggregate({ file: args.file, hours: args.hours, minMs: args.minMs, role: args.role, instance: args.instance });
  if (args.json) out.write(`${JSON.stringify(report, null, 2)}\n`);
  else out.write(`${tableLines(report).join('\n')}\n`);
  return 0;
}

module.exports = { aggregate, main };

if (require.main === module) {
  main()
    .then(() => { process.exitCode = 0; })
    .catch((error) => {
      if (error instanceof UsageError) process.stderr.write(`stall-waits-report: ${error.message}\n${usage()}\n`);
      else process.stderr.write(`stall-waits-report: ${error && error.stack ? error.stack : error}\n`);
      process.exitCode = error instanceof UsageError ? 1 : 2;
    });
}
