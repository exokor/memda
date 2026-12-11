'use strict';

/**
 * Per-session failure analysis — auto-classifies root causes
 * when any scoring dimension falls below threshold.
 *
 * Root causes: "doom_loop" | "no_edits" | "timeout" | "test_failure" | "path_error"
 */

const crypto = require('crypto');

const FAILING_THRESHOLD = 0.3;

const ROOT_CAUSE_PATTERNS = [
  { name: 'timeout',      test: (_seq, meta) => meta?.error?.includes('timeout') || meta?.error?.includes('TIMEOUT') },
  { name: 'doom_loop',    test: (seq) => hasDoomLoop(seq) },
  { name: 'path_error',   test: (seq) => seq.some(t => t.result?.includes?.('ENOENT') || t.result?.includes?.('no such file')) },
  { name: 'test_failure', test: (_seq, meta) => meta?.testsPassed === false },
  { name: 'no_edits',     test: (seq) => seq.length > 0 && !seq.some(t => /write_file|edit_file|Edit|Write/.test(t.name)) },
];

/**
 * Detect doom loops — same tool call pattern repeated 3+ times consecutively.
 */
function hasDoomLoop(toolSequence) {
  if (toolSequence.length < 6) return false;
  for (let windowSize = 2; windowSize <= 4; windowSize++) {
    for (let i = 0; i <= toolSequence.length - windowSize * 3; i++) {
      const pattern = toolSequence.slice(i, i + windowSize).map(t => t.name).join(',');
      let repeats = 1;
      for (let j = i + windowSize; j <= toolSequence.length - windowSize; j += windowSize) {
        const next = toolSequence.slice(j, j + windowSize).map(t => t.name).join(',');
        if (next === pattern) repeats++;
        else break;
      }
      if (repeats >= 3) return true;
    }
  }
  return false;
}

/**
 * Classify root cause from tool call sequence and metadata.
 */
function classifyRootCause(toolSequence, meta) {
  for (const pattern of ROOT_CAUSE_PATTERNS) {
    if (pattern.test(toolSequence, meta)) return pattern.name;
  }
  return 'unknown';
}

/**
 * Analyze a benchmark result and store payload-free aggregate diagnostics for
 * any failing dimensions. Tool sequences are used only during classification
 * and are never returned or persisted.
 * @param {Object} brain - Brain module
 * @param {Object} result - Benchmark result with score.dimensions and toolCallDetails
 * @returns {Array} diagnostics entries created
 */
function analyzeBenchmarkResult(brain, result) {
  const entries = [];
  const dimensions = result.score?.dimensions || {};
  const toolSequence = result.toolCallDetails || result.actualToolCalls?.map(name => ({ name })) || [];
  const meta = {
    error: result.error,
    testsPassed: result.testsPassed,
  };

  for (const [dim, score] of Object.entries(dimensions)) {
    if (typeof score !== 'number' || score >= FAILING_THRESHOLD) continue;

    const rootCause = classifyRootCause(toolSequence, meta);
    const entry = {
      id: crypto.randomUUID(),
      sessionId: result.sessionId || null,
      benchmarkId: result.benchmarkId,
      failingDimension: dim,
      score,
      rootCause,
    };

    entries.push(entry);

    if (brain) {
      try {
        const db = brain.getDb();
        db.prepare(`
          INSERT OR IGNORE INTO eval_diagnostics (id, session_id, benchmark_id, failing_dimension, score, root_cause)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(entry.id, entry.sessionId, entry.benchmarkId, entry.failingDimension, entry.score, entry.rootCause);
      } catch { /* expected: the INSERT OR IGNORE into eval_diagnostics is a persistence side-car —
        `entry` was already pushed onto `entries` above and is what this function returns to the
        caller and to the CLI printer below, so a locked DB or a brain without the table (see
        ensureTable) costs only the stored history row. */ }
    }
  }

  return entries;
}

/**
 * Query recent diagnostics.
 * @param {Object} brain - Brain module
 * @param {Object} [opts]
 * @param {number} [opts.days=7] - Look-back window
 * @param {string} [opts.rootCause] - Filter by root cause
 * @param {string} [opts.benchmarkId] - Filter by benchmark
 * @returns {Array} diagnostic entries
 */
function queryDiagnostics(brain, opts = {}) {
  const { days = 7, rootCause, benchmarkId } = opts;
  const db = brain.getDb();

  let sql = `SELECT * FROM eval_diagnostics WHERE created_at >= datetime('now', ?)`;
  const params = [`-${days} days`];

  if (rootCause) {
    sql += ' AND root_cause = ?';
    params.push(rootCause);
  }
  if (benchmarkId) {
    sql += ' AND benchmark_id = ?';
    params.push(benchmarkId);
  }

  sql += ' ORDER BY created_at DESC LIMIT 200';

  try {
    return db.prepare(sql).all(...params);
  } catch {
    return [];
  }
}

/**
 * Get a summary of root cause distribution.
 */
function getDiagnosticsSummary(brain, days = 7) {
  const db = brain.getDb();
  try {
    return db.prepare(`
      SELECT root_cause, COUNT(*) as count, AVG(score) as avg_score,
             GROUP_CONCAT(DISTINCT benchmark_id) as benchmarks
      FROM eval_diagnostics
      WHERE created_at >= datetime('now', ?)
      GROUP BY root_cause
      ORDER BY count DESC
    `).all(`-${days} days`);
  } catch {
    return [];
  }
}

/**
 * Best-effort READ-ONLY readiness probe for eval_diagnostics.
 *
 * This module is NOT the schema owner. `eval_diagnostics` is
 * created by brain.js's createTables() baseline and by migration 1; a CREATE
 * TABLE here would be a second, drift-prone DDL authority for the same table.
 * The probe only checks readability, and returns undefined either way: the
 * product brain has already been initialized by its owner, and a missing or
 * unreadable table costs only the stored history row — analyzeBenchmarkResult()
 * still returns the computed diagnostics it built in memory.
 */
function ensureTable(brain) {
  try {
    brain.getDb().prepare('SELECT 1 FROM eval_diagnostics LIMIT 0').all();
  } catch { /* expected: the probe throws when eval_diagnostics does not exist yet (an unmigrated or
    read-only brain), or when the native binding is unavailable. The INSERT in analyzeBenchmarkResult()
    is guarded the same way, so the caller still gets the computed diagnostics array, just unstored. */ }
}

/**
 * CLI entry point: node runtime/evaluation/diagnostics.js [--days 7] [--root-cause doom_loop]
 * Extracted verbatim from the old eval/diagnostics.js main block; the legacy
 * eval/ wrapper invokes it when that path is run directly, and this module
 * invokes it when THIS path is run directly.
 */
function runCli() {
  const args = process.argv.slice(2);
  const daysIdx = args.indexOf('--days');
  const days = daysIdx >= 0 ? parseInt(args[daysIdx + 1], 10) : 7;
  const rcIdx = args.indexOf('--root-cause');
  const rootCause = rcIdx >= 0 ? args[rcIdx + 1] : undefined;

  let brain;
  try {
    brain = require('../../brain');
    brain.ensureDb();
    ensureTable(brain);
  } catch (err) {
    console.error('Brain not available:', err.message);
    process.exit(1);
  }

  console.log(`=== Eval Diagnostics (last ${days} days) ===\n`);

  const summary = getDiagnosticsSummary(brain, days);
  if (summary.length === 0) {
    console.log('No diagnostics found.');
  } else {
    console.log('Root cause distribution:');
    for (const row of summary) {
      console.log(`  ${row.root_cause}: ${row.count} failures (avg score ${row.avg_score.toFixed(3)})`);
      console.log(`    Benchmarks: ${row.benchmarks}`);
    }
  }

  const entries = queryDiagnostics(brain, { days, rootCause });
  if (entries.length > 0) {
    console.log(`\nRecent entries (${entries.length}):`);
    for (const e of entries.slice(0, 20)) {
      console.log(`  [${e.created_at}] ${e.benchmark_id} — ${e.failing_dimension}: ${e.score.toFixed(3)} (${e.root_cause})`);
    }
  }
}

if (require.main === module) runCli();

module.exports = {
  runCli,
  FAILING_THRESHOLD,
  classifyRootCause,
  hasDoomLoop,
  analyzeBenchmarkResult,
  queryDiagnostics,
  getDiagnosticsSummary,
  ensureTable,
};
