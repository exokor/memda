#!/usr/bin/env node
'use strict';

// North-star counters: a read-only reporter over the client apply-span beacons,
// public/js/apply-span.js -> handleClientDiag's 'apply-span' branch, server.js:54779 ->
// recordSessionDiagnostic(id, 'client-apply-span', {source, ms, bytes})) and the
// terminal-tail-readiness derivations (public/index.html:37397
// _terminalTailPresentationForSession -> client-diag 'terminal-tail-readiness' ->
// recordSessionDiagnostic(id, 'client-terminal-tail-readiness', {state, reason, lag, ...})),
// whose 'degraded' state is the north-star regression metric ("Tail-truth
// reducer" row): CTM could not confirm the newest output reached the screen.
// The degraded count should drive this toward zero; this script is the daily-count instrument for that claim.
//
// READ-ONLY, ALWAYS: opens with { readonly: true, fileMustExist: true } -- never creates a
// DB, never writes, never changes journal_mode (this project's hard rule: never mutate
// journal_mode on a readonly connection against a WAL db -- CLAUDE.md "Testing" section).
// Refuses to run at all if the resolved path does not exist.
//
// Usage: node bin/freeze-telemetry-report.js [--db <path>] [--days N]

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

// Mirrors bin/activation-payload-report.js's resolveDefaultDbPath(): session_diagnostics is
// classified 'telemetry' (lib/db-domains.js) and its physical home post-split is
// telemetry.db, a sibling of task-manager.db under CTM_DATA_DIR (default
// ~/.memda/data). Pre-split installs (or installs where the domain split hasn't run) keep
// session_diagnostics in task-manager.db, so fall back to that when telemetry.db is absent.
function resolveDefaultDbPath() {
  const dataDir = require('../lib/data-dir').getDataDir();
  const telemetryPath = path.join(dataDir, 'telemetry.db');
  if (fs.existsSync(telemetryPath)) return telemetryPath;
  return path.join(dataDir, 'task-manager.db');
}

function parseArgs(argv) {
  const args = { db: '', days: 7, blockAttribution: false, blockAttributionPath: '' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--db') args.db = String(argv[++i] || '');
    else if (argv[i] === '--days') {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) args.days = n;
    } else if (argv[i] === '--block-attribution') {
      args.blockAttribution = true;
      // Optional positional path argument — only consume the next token if it isn't itself
      // a flag, so `--block-attribution` with no path falls back to the default ctm.err.
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args.blockAttributionPath = next;
        i += 1;
      }
    }
  }
  return args;
}

// The [perf-lag] console
// line server.js:11097 emits — see the `console.warn(\`[perf-lag] Event loop blocked
// ${blockedMs}ms — active op: ${name} (${opDur}ms) incident=...\`)` call — where `name` is
// either a real op string (e.g. 'broadcast:buildPayloads') or the literal '(unknown)'
// (server.js:10948: `const name = _attributedOp ? _attributedOp.name : '(unknown)';`), and
// where a verbose-logged line additionally carries ` attribution={signal:X,...}` from the
// evidence block built a few lines above the console.warn. Note the em dash (U+2014) between
// "blocked Nms" and "active op:" — copied verbatim from the source template literal, not a
// hyphen.
const PERF_LAG_LINE_RE = /\[perf-lag\] Event loop blocked (\d+)ms — active op: (.+?) \((\d+)ms\) incident=(\S+)/;
const PERF_LAG_SIGNAL_RE = /attribution=\{signal:([^,}]*)/;

function parsePerfLagLines(text) {
  const entries = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = PERF_LAG_LINE_RE.exec(line);
    if (!match) continue;
    const signalMatch = PERF_LAG_SIGNAL_RE.exec(line);
    entries.push({
      blockedMs: Number(match[1]),
      op: match[2],
      opDurMs: Number(match[3]),
      incident: match[4],
      signal: signalMatch ? (signalMatch[1] || '(none)') : '(unattributed)',
    });
  }
  return entries;
}

function runBlockAttributionReport({ logPath }) {
  const resolved = logPath || path.join(require('node:os').homedir(), '.memda', 'logs', 'ctm.err');
  if (!fs.existsSync(resolved)) {
    console.log(`[freeze-telemetry-report] no log file at ${resolved} -- nothing to report `
      + '(pass a path as the argument after --block-attribution, or check ~/.memda/logs/ctm.err).');
    return { ok: true, empty: true };
  }
  const text = fs.readFileSync(resolved, 'utf8');
  const entries = parsePerfLagLines(text);

  console.log(`=== --block-attribution: [perf-lag] lines in ${resolved} ===`);
  console.log(`total [perf-lag] lines parsed: ${entries.length}`);
  console.log('');

  // --- count by signal ---
  const bySignal = new Map();
  for (const entry of entries) bySignal.set(entry.signal, (bySignal.get(entry.signal) || 0) + 1);
  console.log('=== count by signal ===');
  const signalRows = [...bySignal.entries()]
    .map(([signal, count]) => ({
      signal,
      count,
      share: entries.length ? `${((count / entries.length) * 100).toFixed(1)}%` : '-',
    }))
    .sort((a, b) => b.count - a.count);
  printTable(signalRows, [
    { key: 'signal', header: 'signal' },
    { key: 'count', header: 'count' },
    { key: 'share', header: 'share' },
  ]);
  console.log('');

  // --- % of blocks >= 2000ms with a NAMED op (not "(unknown)") ---
  const criticalEntries = entries.filter((entry) => entry.blockedMs >= 2000);
  const criticalNamed = criticalEntries.filter((entry) => entry.op !== '(unknown)');
  const namedPct = criticalEntries.length ? (criticalNamed.length / criticalEntries.length) * 100 : 0;
  console.log('=== blocks >= 2000ms: named vs unknown ===');
  console.log(`  blocks >= 2000ms: ${criticalEntries.length}`);
  console.log(`  named (op !== '(unknown)'): ${criticalNamed.length}`);
  console.log(`  unnamed ('(unknown)'): ${criticalEntries.length - criticalNamed.length}`);
  console.log(`  named %: ${namedPct.toFixed(1)}%`);
  console.log('');

  // --- top named ops ---
  const opCounts = new Map();
  for (const entry of entries) {
    if (entry.op === '(unknown)') continue;
    opCounts.set(entry.op, (opCounts.get(entry.op) || 0) + 1);
  }
  const topOps = [...opCounts.entries()]
    .map(([op, count]) => ({ op, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);
  console.log('=== top named ops ===');
  printTable(topOps, [
    { key: 'op', header: 'op' },
    { key: 'count', header: 'count' },
  ]);

  return {
    ok: true,
    empty: entries.length === 0,
    total: entries.length,
    bySignal: Object.fromEntries(bySignal),
    criticalCount: criticalEntries.length,
    criticalNamedCount: criticalNamed.length,
    namedPct,
    topOps,
  };
}

function percentile(sortedAsc, p) {
  const n = sortedAsc.length;
  if (n === 0) return null;
  const idx = Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1));
  return sortedAsc[idx];
}

function stats(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return { count: values.length, p50: null, max: null };
  return { count: values.length, p50: percentile(nums, 50), max: nums[nums.length - 1] };
}

function fmtMs(n) {
  return n == null ? '-' : `${Math.round(n)}`;
}

function printTable(rows, columns) {
  if (rows.length === 0) {
    console.log('  (none)');
    return;
  }
  const widths = columns.map((col) => Math.max(
    col.header.length,
    ...rows.map((row) => String(row[col.key] ?? '').length),
  ));
  console.log(columns.map((c, i) => c.header.padEnd(widths[i])).join('  '));
  console.log(columns.map((_c, i) => '-'.repeat(widths[i])).join('  '));
  for (const row of rows) {
    console.log(columns.map((c, i) => String(row[c.key] ?? '').padEnd(widths[i])).join('  '));
  }
}

function tableExists(db, name) {
  return !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function runReport({ dbPath, days }) {
  if (!fs.existsSync(dbPath)) {
    console.log(`[freeze-telemetry-report] no database file at ${dbPath} -- nothing to report `
      + '(this is a read-only report; it never creates a DB). Pass --db <path> or check CTM_DATA_DIR.');
    return { ok: true, empty: true };
  }

  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    if (!tableExists(db, 'session_diagnostics')) {
      console.log('[freeze-telemetry-report] no data -- session_diagnostics table does not exist yet');
      return { ok: true, empty: true };
    }

    const sinceClause = "created_at >= datetime('now', ?)";
    const sinceParam = `-${Math.floor(days)} days`;

    // --- client-apply-span, grouped by source, p50/max ms ---
    const applySpanRows = db.prepare(
      `SELECT json_extract(details_json, '$.source') AS source,
              json_extract(details_json, '$.ms') AS ms
       FROM session_diagnostics
       WHERE event = 'client-apply-span' AND ${sinceClause}`,
    ).all(sinceParam);

    const bySource = new Map();
    for (const row of applySpanRows) {
      const source = row.source || '(null)';
      if (!bySource.has(source)) bySource.set(source, []);
      bySource.get(source).push(Number(row.ms));
    }

    console.log(`=== §1 client-apply-span by source (last ${days}d) ===`);
    const applyRows = [...bySource.entries()]
      .map(([source, values]) => {
        const s = stats(values);
        return { source, count: s.count, p50: fmtMs(s.p50), max: fmtMs(s.max) };
      })
      .sort((a, b) => b.count - a.count);
    printTable(applyRows, [
      { key: 'source', header: 'source' },
      { key: 'count', header: 'count' },
      { key: 'p50', header: 'p50Ms' },
      { key: 'max', header: 'maxMs' },
    ]);
    console.log('');

    // --- terminal-tail-readiness degraded count (the north-star) ---
    const tailRows = db.prepare(
      `SELECT json_extract(details_json, '$.state') AS state
       FROM session_diagnostics
       WHERE event = 'client-terminal-tail-readiness' AND ${sinceClause}`,
    ).all(sinceParam);

    const stateCounts = new Map();
    for (const row of tailRows) {
      const state = row.state || '(null)';
      stateCounts.set(state, (stateCounts.get(state) || 0) + 1);
    }
    const degradedCount = stateCounts.get('degraded') || 0;
    const totalTailRows = tailRows.length;

    console.log(`=== §2 terminal-tail-readiness state distribution (last ${days}d) ===`);
    const tailStateRows = [...stateCounts.entries()]
      .map(([state, count]) => ({ state, count, share: totalTailRows ? `${((count / totalTailRows) * 100).toFixed(1)}%` : '-' }))
      .sort((a, b) => b.count - a.count);
    printTable(tailStateRows, [
      { key: 'state', header: 'state' },
      { key: 'count', header: 'count' },
      { key: 'share', header: 'share' },
    ]);
    console.log('');
    console.log(`NORTH-STAR: degraded derivations = ${degradedCount} / ${totalTailRows} total `
      + `(${totalTailRows ? ((degradedCount / totalTailRows) * 100).toFixed(2) : '0.00'}%) over the last ${days}d`);

    return {
      ok: true,
      empty: applySpanRows.length === 0 && tailRows.length === 0,
      applySpanBySource: Object.fromEntries(applyRows.map((r) => [r.source, r])),
      degradedCount,
      totalTailRows,
    };
  } finally {
    db.close();
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.blockAttribution) {
    runBlockAttributionReport({ logPath: args.blockAttributionPath });
    return;
  }
  const dbPath = args.db || resolveDefaultDbPath();
  runReport({ dbPath, days: args.days });
}

if (require.main === module) main();

module.exports = {
  runReport, resolveDefaultDbPath, parseArgs, parsePerfLagLines, runBlockAttributionReport,
};

