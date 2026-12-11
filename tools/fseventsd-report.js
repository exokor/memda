#!/usr/bin/env node
'use strict';

// Read the host fseventsd sampler's JSONL log and return a verdict.
//
// The verdict judges OUR share of the producers, not host history,
// and a silently dead sampler is itself a finding — hence INSUFFICIENT is a distinct, non-zero
// outcome rather than a PASS on an empty log.
//
//   PASS        exit 0  at least 1 sample row per hour of the covered span, and every
//                       attribution snapshot shows the test-slot broker category at <= 2% of
//                       new unique paths.
//   FAIL        exit 1  an attribution snapshot shows the broker category above 2% — i.e. our
//                       own trees are a plausible producer of fseventsd growth.
//   INSUFFICIENT exit 2 no rows at all, or fewer than 1 sample row per hour of the covered span
//                       (the sampler is dead or was started too recently to say anything).
//
// Usage:
//   node tools/fseventsd-report.js [--log PATH] [--since ISO] [--json]
//   defaults: --log ~/.memda/logs/host-fseventsd.jsonl (the sampler's DEFAULT_LOG_PATH)
//
// Read-only: it opens the log, prints, and exits. It never signals or restarts anything.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_LOG_PATH = path.join(os.homedir(), '.memda', 'logs', 'host-fseventsd.jsonl');
const HOUR_MS = 3600000;
const MB = 1024 * 1024;
// "Our trees are not the producer" requires the broker category to be at most this share
// of the new unique paths in every attribution snapshot.
const BROKER_SHARE_LIMIT = 0.02;
const BROKER_CATEGORY = 'test-slot broker';
const TOP_N = 5;
const USAGE = 'usage: node tools/fseventsd-report.js [--log PATH] [--since ISO] [--json]';

class UsageError extends Error {}

function parseReportArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  let log = DEFAULT_LOG_PATH;
  let since = null;
  let json = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') throw new UsageError(USAGE);
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--log' || arg === '--since') {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value\n${USAGE}`);
      i += 1;
      if (arg === '--log') log = value;
      else {
        const parsed = Date.parse(value);
        if (!Number.isFinite(parsed)) throw new UsageError(`--since must be an ISO date, got ${JSON.stringify(value)}\n${USAGE}`);
        since = parsed;
      }
      continue;
    }
    throw new UsageError(`unknown argument ${JSON.stringify(arg)}\n${USAGE}`);
  }
  return { log, since, json };
}

// readRows: JSONL, one row per line. A malformed line is counted, never fatal — the log is
// appended by a long-lived process and a torn last line is expected after a crash.
function readRows(text) {
  const rows = [];
  let malformed = 0;
  for (const line of String(text === null || text === undefined ? '' : text).split('\n')) {
    if (line.trim() === '') continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object') rows.push(row);
      else malformed += 1;
    } catch {
      /* expected: a torn/partial trailing line in an append-only log */
      malformed += 1;
    }
  }
  return { rows, malformed };
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function round(value, digits = 2) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function topByNewUnique(rows, n = TOP_N) {
  return [...(Array.isArray(rows) ? rows : [])]
    .sort((a, b) => (b.newUnique - a.newUnique) || (b.count - a.count) || (a.name < b.name ? -1 : 1))
    .slice(0, n)
    .map((row) => ({ name: row.name, count: row.count, newUnique: row.newUnique }));
}

// brokerShare: the denominator is the new unique paths across every category; the
// numerator is the broker category's newUnique. Null when the snapshot carries no unique data
// (an older row shape) — that cannot fail the verdict, but it is named in the reasons.
function brokerShare(census) {
  const categories = census && Array.isArray(census.categories) ? census.categories : [];
  const total = categories.reduce((acc, row) => acc + (Number(row.newUnique) || 0), 0);
  const brokerRow = categories.find((row) => row && row.name === BROKER_CATEGORY);
  const broker = brokerRow ? Number(brokerRow.newUnique) || 0 : 0;
  if (total <= 0) return null;
  return { broker, total, share: broker / total };
}

function buildReport(rows, { since = null, malformed = 0 } = {}) {
  const inWindow = rows.filter((row) => !Number.isFinite(since) || (Number.isFinite(row.at) && row.at >= since));
  const samples = inWindow.filter((row) => row.kind === 'sample').sort((a, b) => a.at - b.at);
  const jetsam = inWindow.filter((row) => row.kind === 'jetsam').sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  const attributions = inWindow.filter((row) => row.kind === 'attribution').sort((a, b) => a.at - b.at);
  const errors = inWindow.filter((row) => row.kind === 'error');

  const growthRates = [];
  for (let i = 1; i < samples.length; i += 1) {
    const deltaBytes = samples[i].memBytes - samples[i - 1].memBytes;
    const deltaMs = samples[i].at - samples[i - 1].at;
    if (!Number.isFinite(deltaBytes) || !Number.isFinite(deltaMs) || deltaMs <= 0) continue;
    growthRates.push((deltaBytes / MB) / (deltaMs / HOUR_MS));
  }
  const first = samples[0] || null;
  const last = samples[samples.length - 1] || null;
  const spanMs = first && last ? last.at - first.at : 0;
  const spanHours = spanMs / HOUR_MS;
  const samplesPerHour = samples.length === 0
    ? 0
    : (spanHours > 0 ? samples.length / spanHours : samples.length);

  const reasons = [];
  let verdict = 'PASS';
  if (malformed > 0) reasons.push(`${malformed} malformed log line(s) skipped`);
  if (samples.length === 0) {
    verdict = 'INSUFFICIENT';
    reasons.push('no sample rows: the sampler has never recorded a sample in the covered span');
  } else if (samplesPerHour < 1) {
    verdict = 'INSUFFICIENT';
    reasons.push(`only ${round(samplesPerHour)} sample row(s) per hour over ${round(spanHours)} h (need >= 1/h of primary uptime)`);
  }

  const snapshots = attributions.map((row) => {
    const share = brokerShare(row.census);
    if (share === null) reasons.push(`attribution at ${row.at}: snapshot carries no newUnique data (cannot judge the broker share)`);
    return {
      at: row.at,
      memMB: round((row.memBytes || 0) / MB),
      deltaMB: round((row.deltaBytes || 0) / MB),
      perSecond: row.census ? row.census.perSecond : null,
      totalNewUnique: share ? share.total : null,
      brokerNewUnique: share ? share.broker : null,
      brokerShare: share ? share.share : null,
      topCategories: topByNewUnique(row.census ? row.census.categories : []),
      topFamilies: topByNewUnique(row.census ? row.census.families : []),
    };
  });

  if (verdict === 'PASS') {
    const offenders = snapshots.filter((snap) => snap.brokerShare !== null && snap.brokerShare > BROKER_SHARE_LIMIT);
    if (offenders.length > 0) {
      verdict = 'FAIL';
      const worst = offenders.reduce((a, b) => (b.brokerShare > a.brokerShare ? b : a));
      reasons.push(`${offenders.length} attribution snapshot(s) above the ${BROKER_SHARE_LIMIT * 100}% broker share; worst ${round(worst.brokerShare * 100)}% (${worst.brokerNewUnique}/${worst.totalNewUnique} new unique paths)`);
    } else if (snapshots.length === 0) {
      reasons.push('no growth event recorded an attribution snapshot: nothing grew by more than 256 MiB between samples in this span');
    }
  }

  const exitCode = verdict === 'PASS' ? 0 : (verdict === 'FAIL' ? 1 : 2);
  return {
    verdict,
    exitCode,
    reasons,
    log: {
      rows: inWindow.length,
      malformed,
      skippedBeforeSince: rows.length - inWindow.length,
      errors: errors.length,
    },
    samples: {
      count: samples.length,
      firstAt: first ? first.at : null,
      lastAt: last ? last.at : null,
      spanHours: round(spanHours),
      perHour: round(samplesPerHour),
      maxMemMB: samples.length ? round(Math.max(...samples.map((row) => row.memBytes || 0)) / MB) : null,
      firstMemMB: first ? round((first.memBytes || 0) / MB) : null,
      lastMemMB: last ? round((last.memBytes || 0) / MB) : null,
      totalGrowthMB: first && last ? round(((last.memBytes || 0) - (first.memBytes || 0)) / MB) : null,
    },
    growth: {
      pairs: growthRates.length,
      maxMBPerHour: growthRates.length ? round(Math.max(...growthRates)) : null,
      medianMBPerHour: growthRates.length ? round(median(growthRates)) : null,
    },
    jetsam: jetsam.map((row) => ({
      file: row.file,
      date: row.date,
      largestProcess: row.largestProcess,
      fseventsdMB: row.fseventsdBytes === null || row.fseventsdBytes === undefined ? null : round(row.fseventsdBytes / MB),
    })),
    attributions: snapshots,
    limit: { brokerShare: BROKER_SHARE_LIMIT },
  };
}

function formatReport(report) {
  const lines = [];
  const at = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : 'n/a');
  lines.push(`fseventsd sampler report — ${report.verdict} (exit ${report.exitCode})`);
  lines.push(`log: ${report.log.rows} row(s) in span, ${report.log.malformed} malformed, ${report.log.errors} error row(s)`);
  lines.push(`samples: ${report.samples.count} | first ${at(report.samples.firstAt)} | last ${at(report.samples.lastAt)} | ${report.samples.perHour}/h over ${report.samples.spanHours} h`);
  lines.push(`memory: first ${report.samples.firstMemMB} MB → last ${report.samples.lastMemMB} MB (max ${report.samples.maxMemMB} MB, total ${report.samples.totalGrowthMB} MB)`);
  lines.push(`growth: max ${report.growth.maxMBPerHour} MB/h | median ${report.growth.medianMBPerHour} MB/h over ${report.growth.pairs} interval(s)`);
  lines.push(`jetsam: ${report.jetsam.length} report(s)`);
  for (const row of report.jetsam) {
    lines.push(`  ${row.file} ${row.date || ''} largest=${row.largestProcess || 'n/a'} fseventsd=${row.fseventsdMB === null ? 'n/a' : `${row.fseventsdMB} MB`}`);
  }
  lines.push(`attributions: ${report.attributions.length} snapshot(s)`);
  for (const snap of report.attributions) {
    lines.push(`  at ${at(snap.at)} mem ${snap.memMB} MB (+${snap.deltaMB} MB) census ${snap.perSecond}/s`);
    lines.push(`    broker share ${snap.brokerShare === null ? 'n/a' : `${round(snap.brokerShare * 100)}%`} (${snap.brokerNewUnique}/${snap.totalNewUnique} new unique paths)`);
    for (const row of snap.topCategories) lines.push(`    category ${row.newUnique} new-unique / ${row.count} events  ${row.name}`);
    for (const row of snap.topFamilies) lines.push(`    family   ${row.newUnique} new-unique / ${row.count} events  ${row.name}`);
  }
  for (const reason of report.reasons) lines.push(`reason: ${reason}`);
  return lines.join('\n');
}

function runReport({ logPath = DEFAULT_LOG_PATH, since = null } = {}) {
  let rows = [];
  let malformed = 0;
  try {
    ({ rows, malformed } = readRows(fs.readFileSync(logPath, 'utf8')));
  } catch (err) {
    // HANDLE: no log yet is the INSUFFICIENT case (a sampler that never ran), not a fault.
    if (!(err && err.code === 'ENOENT')) throw err; // RETHROW: EACCES/EIO on an existing path is a real fault.
  }
  return buildReport(rows, { since, malformed });
}

function main(argv) {
  const opts = parseReportArgs(argv);
  const report = runReport({ logPath: opts.log, since: opts.since });
  report.log = { ...report.log, path: opts.log };
  process.stdout.write(`${opts.json ? JSON.stringify(report, null, 2) : formatReport(report)}\n`);
  return report.exitCode;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    // HANDLE: a usage error is the user's typo (exit 2); anything else is a real fault.
    process.stderr.write(`${(err && err.message) || err}\n`);
    process.exitCode = err instanceof UsageError ? 2 : 1;
  }
}

module.exports = {
  BROKER_SHARE_LIMIT,
  DEFAULT_LOG_PATH,
  UsageError,
  buildReport,
  brokerShare,
  formatReport,
  main,
  parseReportArgs,
  readRows,
  runReport,
};
