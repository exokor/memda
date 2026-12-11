#!/usr/bin/env node
'use strict';

// The native archive-row-keyed delta to terminal memory was deferred pending
// payload telemetry. `session_diagnostics` now carries
// 'terminal-activation-payload' rows ({activationEpoch, mode, seedBytes,
// resendKind, appendRefusalReason}) and 'codex-rollout-history-composed' rows
// (details_json.renderMs). This script is the read-only instrument that makes
// the go/no-go answerable from that data.
//
// READ-ONLY, ALWAYS: opens with { readonly: true, fileMustExist: true } --
// never creates a DB, never writes, never runs anything but SELECTs. Refuses
// to run at all if the resolved path does not exist.
//
// Usage: node bin/activation-payload-report.js [--db <path>]

const fs = require('node:fs');
const path = require('node:path');

// better-sqlite3 is a native addon built against ONE Node ABI
// (NODE_MODULE_VERSION). Running this CLI under a stray `node` on PATH that doesn't match
// the pinned notarized build throws an opaque native-load error -- catch it here and print
// the actionable fix instead of a raw stack trace.
const { isNodeAbiMismatchError, pinnedNodeHintMessage } = require('../lib/pinned-node-hint');
let Database;
try {
  Database = require('better-sqlite3');
} catch (error) {
  if (isNodeAbiMismatchError(error)) {
    console.error(pinnedNodeHintMessage('activation-payload-report'));
    process.exit(2);
  }
  throw error;
}

// session_diagnostics is classified 'telemetry' in lib/db-domains.js
// (db-domains.js:249); post-flip its physical home is telemetry.db, a sibling
// of task-manager.db in the same data dir (lib/domain-db-paths.js
// CORE_DB_FILENAME/TELEMETRY_DB_FILENAME, resolveDomainDbPath()). A static
// CLI has no cheap way to read the per-domain flip bit that db.js's
// getDomainDb() consults at runtime (it lives in the `settings` table), so we
// use the same practical resolution every other read-only bin/ script uses:
// prefer telemetry.db when it exists on disk, else fall back to the single
// pre-split task-manager.db (same file db.js's DEFAULT_DB_PATH resolves to).
function resolveDefaultDbPath() {
  const dataDir = require('../lib/data-dir').getDataDir();
  const telemetryPath = path.join(dataDir, 'telemetry.db');
  if (fs.existsSync(telemetryPath)) return telemetryPath;
  return path.join(dataDir, 'task-manager.db');
}

function parseArgs(argv) {
  const args = { db: '' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--db') args.db = String(argv[++i] || '');
  }
  return args;
}

function percentile(sortedAsc, p) {
  const n = sortedAsc.length;
  if (n === 0) return null;
  // Nearest-rank method, consistent across every percentile in this report.
  const idx = Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1));
  return sortedAsc[idx];
}

function stats(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return { count: values.length, avg: null, min: null, max: null, p50: null, p95: null };
  const sum = nums.reduce((a, b) => a + b, 0);
  return {
    count: values.length,
    avg: sum / nums.length,
    min: nums[0],
    max: nums[nums.length - 1],
    p50: percentile(nums, 50),
    p95: percentile(nums, 95),
  };
}

function fmtBytes(n) {
  if (n == null) return '-';
  return `${Math.round(n)}`;
}

function fmtMs(n) {
  if (n == null) return '-';
  return `${Math.round(n)}`;
}

function printTable(rows, columns) {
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

const GO_NO_GO_CRITERIA = [
  'GO for native archive-row-keyed delta only if:',
  '  return visits stamp unchanged/keyframe-only at ~0 bytes is NOT already the common case',
  '  (if unchanged+keyframe-only dominate with ~0 seedBytes, the delta protocol adds little),',
  '  AND full-mode seedBytes p95 is large enough to matter (>=256KB),',
  '  AND renderMs shows the render cost scales with seedBytes.',
];

const FULL_P95_THRESHOLD_BYTES = 256 * 1024;
const MIN_ROWS_FOR_VERDICT = 50;
const UNCHANGED_DOMINANT_SHARE = 0.8;
const FULL_APPEND_MIN_SHARE = 0.3;

function main() {
  const args = parseArgs(process.argv.slice(2));
  const dbPath = args.db || resolveDefaultDbPath();

  if (!fs.existsSync(dbPath)) {
    console.error(`[activation-payload-report] REFUSED: no database file at ${dbPath}. This is a ` +
      `read-only report; it never creates a DB. Pass --db <path> or check CTM_DATA_DIR.`);
    process.exitCode = 1;
    return;
  }

  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const tableExists = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='session_diagnostics'",
    ).get();
    if (!tableExists) {
      console.log('no data — primary has not yet been restarted onto the telemetry chain (terminal-memory endgame)');
      return;
    }

    const payloadRows = db.prepare(
      `SELECT id, session_id, created_at,
              json_extract(details_json, '$.mode') AS mode,
              json_extract(details_json, '$.seedBytes') AS seedBytes,
              json_extract(details_json, '$.appendRefusalReason') AS refusalReason
       FROM session_diagnostics
       WHERE event = 'terminal-activation-payload'`,
    ).all();

    if (payloadRows.length === 0) {
      console.log('no data — primary has not yet been restarted onto the telemetry chain (terminal-memory endgame)');
      return;
    }

    const composedRows = db.prepare(
      `SELECT session_id, strftime('%s', created_at) AS epoch,
              json_extract(details_json, '$.renderMs') AS renderMs
       FROM session_diagnostics
       WHERE event = 'codex-rollout-history-composed'`,
    ).all();

    // Group composed rows by session for the nearest-within-5s join below.
    const composedBySession = new Map();
    for (const row of composedRows) {
      const epoch = Number(row.epoch);
      if (!Number.isFinite(epoch)) continue;
      if (!composedBySession.has(row.session_id)) composedBySession.set(row.session_id, []);
      composedBySession.get(row.session_id).push({ epoch, renderMs: Number(row.renderMs) });
    }

    // Re-fetch payload epochs alongside the aggregation query above (cheap; keeps
    // the aggregation query free of strftime noise).
    const payloadEpochs = db.prepare(
      `SELECT id, strftime('%s', created_at) AS epoch FROM session_diagnostics
       WHERE event = 'terminal-activation-payload'`,
    ).all();
    const epochById = new Map(payloadEpochs.map((r) => [r.id, Number(r.epoch)]));

    // --- Section 1: per-mode seedBytes aggregation ---
    const byMode = new Map();
    const refusalCounts = new Map();
    for (const row of payloadRows) {
      const mode = row.mode || '(null)';
      if (!byMode.has(mode)) byMode.set(mode, []);
      byMode.get(mode).push(Number(row.seedBytes));
      if (row.refusalReason) refusalCounts.set(row.refusalReason, (refusalCounts.get(row.refusalReason) || 0) + 1);
    }

    console.log('=== Per-mode seedBytes distribution (terminal-activation-payload) ===');
    const modeRows = [...byMode.entries()].map(([mode, values]) => {
      const s = stats(values);
      return {
        mode, count: s.count, avg: fmtBytes(s.avg), min: fmtBytes(s.min), max: fmtBytes(s.max),
        p50: fmtBytes(s.p50), p95: fmtBytes(s.p95),
      };
    });
    printTable(modeRows, [
      { key: 'mode', header: 'mode' }, { key: 'count', header: 'count' },
      { key: 'avg', header: 'avgBytes' }, { key: 'min', header: 'minBytes' },
      { key: 'max', header: 'maxBytes' }, { key: 'p50', header: 'p50Bytes' }, { key: 'p95', header: 'p95Bytes' },
    ]);
    console.log('');
    console.log('appendRefusalReason counts (non-null, all modes):');
    if (refusalCounts.size === 0) {
      console.log('  (none)');
    } else {
      for (const [reason, count] of refusalCounts.entries()) console.log(`  ${reason}: ${count}`);
    }
    console.log('');

    // --- Section 2: renderMs join (nearest codex-rollout-history-composed row, same session, within +/-5s) ---
    const renderByMode = new Map();
    let hits = 0;
    for (const row of payloadRows) {
      const mode = row.mode || '(null)';
      const epoch = epochById.get(row.id);
      const candidates = composedBySession.get(row.session_id) || [];
      let nearest = null;
      let nearestDelta = Infinity;
      for (const c of candidates) {
        const delta = Math.abs(c.epoch - epoch);
        if (delta <= 5 && delta < nearestDelta) { nearest = c; nearestDelta = delta; }
      }
      if (nearest) {
        hits += 1;
        if (!renderByMode.has(mode)) renderByMode.set(mode, []);
        renderByMode.get(mode).push(nearest.renderMs);
      }
    }
    const joinHitRate = payloadRows.length ? hits / payloadRows.length : 0;

    console.log('=== renderMs join (nearest codex-rollout-history-composed within +/-5s) ===');
    const renderRows = [...renderByMode.entries()].map(([mode, values]) => {
      const s = stats(values);
      return { mode, count: s.count, p50: fmtMs(s.p50), p95: fmtMs(s.p95) };
    });
    printTable(renderRows, [
      { key: 'mode', header: 'mode' }, { key: 'count', header: 'joinedCount' },
      { key: 'p50', header: 'p50RenderMs' }, { key: 'p95', header: 'p95RenderMs' },
    ]);
    console.log(`join-hit-rate: ${hits}/${payloadRows.length} = ${(joinHitRate * 100).toFixed(1)}%`);
    console.log('');

    // --- Section 3: go/no-go ---
    console.log('=== Deferred endgame go/no-go ===');
    for (const line of GO_NO_GO_CRITERIA) console.log(line);
    console.log('');

    const total = payloadRows.length;
    const unchangedPlusKeyframe = (byMode.get('unchanged')?.length || 0) + (byMode.get('keyframe-only')?.length || 0);
    const unchangedShare = total ? unchangedPlusKeyframe / total : 0;
    const fullValues = byMode.get('full') || [];
    const fullP95 = stats(fullValues).p95;
    const fullPlusAppend = (byMode.get('full')?.length || 0) + (byMode.get('append')?.length || 0);
    const fullAppendShare = total ? fullPlusAppend / total : 0;

    let verdict;
    let reason;
    if (total < MIN_ROWS_FOR_VERDICT) {
      verdict = 'DATA-INSUFFICIENT';
      reason = `only ${total} payload rows (< ${MIN_ROWS_FOR_VERDICT})`;
    } else if (unchangedShare >= UNCHANGED_DOMINANT_SHARE && (fullP95 == null || fullP95 < FULL_P95_THRESHOLD_BYTES)) {
      verdict = 'LEANS-NO';
      reason = `unchanged+keyframe-only = ${(unchangedShare * 100).toFixed(1)}% (>= ${UNCHANGED_DOMINANT_SHARE * 100}%) ` +
        `and full p95 = ${fmtBytes(fullP95)}B (< ${FULL_P95_THRESHOLD_BYTES}B)`;
    } else if (fullP95 != null && fullP95 >= FULL_P95_THRESHOLD_BYTES && fullAppendShare >= FULL_APPEND_MIN_SHARE) {
      verdict = 'LEANS-GO';
      reason = `full p95 = ${fmtBytes(fullP95)}B (>= ${FULL_P95_THRESHOLD_BYTES}B) and full+append = ` +
        `${(fullAppendShare * 100).toFixed(1)}% (>= ${FULL_APPEND_MIN_SHARE * 100}%)`;
    } else {
      verdict = 'INCONCLUSIVE';
      reason = `unchanged+keyframe-only = ${(unchangedShare * 100).toFixed(1)}%, full p95 = ${fmtBytes(fullP95)}B, ` +
        `full+append = ${(fullAppendShare * 100).toFixed(1)}%`;
    }
    console.log(`VERDICT: ${verdict} (${reason})`);
  } finally {
    db.close();
  }
}

main();
