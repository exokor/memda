#!/usr/bin/env node
'use strict';

// Measure the cost of one UNCONTENDED locked write through the installed module, on a throwaway temp
// database, and print the distribution. The kernel-backed protocol's budget is p50 ≤ 100 µs;
// the earlier link-claim mechanism it replaced was markedly slower per cycle.
//
//   node bin/write-lock-bench.js --cycles 5000
//
// This is a measurement, not a gate: it always exits 0 and prints whether the budget was met.
// The cycle measured is a full `createSqliteWriteLock(...)(fn)` round trip — kernel BEGIN
// EXCLUSIVE, the fence, the 1,024-byte in-place identity write, and the COMMIT — i.e. everything
// a wrapped write pays before and after the caller's own statement.
//
// Adapted from an exploration harness that compared the candidate mechanisms; this file keeps
// only the shipped one, so the numbers printed here stay comparable to the ones recorded for
// the shipped protocol.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createSqliteWriteLock, closeSqliteWriteLocksForTests } = require('@memda/shared/sqlite-write-lock');

const AC_1H_P50_BUDGET_US = 100;
const DEFAULT_CYCLES = 2000;

function parseCycles(argv) {
  const index = argv.indexOf('--cycles');
  if (index === -1) return DEFAULT_CYCLES;
  const raw = argv[index + 1];
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    console.error(`write-lock-bench: --cycles needs a positive integer, got ${JSON.stringify(raw)}`);
    process.exit(2);
  }
  return value;
}

// Nearest-rank percentile over an ascending array.
function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

function main() {
  const cycles = parseCycles(process.argv.slice(2));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'write-lock-bench-'));
  const lockPath = path.join(dir, 'bench.db.write-lock');
  const lock = createSqliteWriteLock(lockPath, { Database, label: 'bench' });
  const warmup = Math.min(200, Math.max(1, Math.floor(cycles / 10)));
  const samples = new Float64Array(cycles);
  const hold = [];

  try {
    // Warmup absorbs the one-time costs (lock DB creation, the record's first write, the
    // journal's first open) so the distribution describes steady state, which is what the budget
    // compares against.
    for (let i = 0; i < warmup; i += 1) lock(() => {}, 'bench');
    for (let i = 0; i < cycles; i += 1) {
      const started = process.hrtime.bigint();
      lock(() => {}, 'bench');
      samples[i] = Number(process.hrtime.bigint() - started) / 1000;
    }
  } finally {
    closeSqliteWriteLocksForTests();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* expected: best-effort removal of the throwaway bench directory; a leaked temp dir must
         not turn a successful measurement into a failed run. */
    }
  }

  const sorted = Float64Array.prototype.slice.call(samples).sort((a, b) => a - b);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  const p50 = percentile(sorted, 50);
  const report = {
    // The mechanism is named without its lock-path literal on purpose: that literal is confined to
    // packages/shared/sqlite-write-lock.js by tools/lint-shared-copy-parity.js, because an unrelated
    // open()+close() on it drops a live holder's POSIX lock.
    mechanism: 'kernel write lock (BEGIN EXCLUSIVE on the module\'s lock DB, protocol 2)',
    cycles,
    warmupCycles: warmup,
    platform: `${process.platform}/${process.arch} node ${process.version}`,
    p50us: Number(p50.toFixed(1)),
    p95us: Number(percentile(sorted, 95).toFixed(1)),
    p99us: Number(percentile(sorted, 99).toFixed(1)),
    minUs: Number(sorted[0].toFixed(1)),
    maxUs: Number(sorted[sorted.length - 1].toFixed(1)),
    meanUs: Number((total / sorted.length).toFixed(1)),
    budgetP50us: AC_1H_P50_BUDGET_US,
    withinBudget: p50 <= AC_1H_P50_BUDGET_US,
  };
  console.log(`[write-lock-bench] ${report.platform}`);
  console.log(
    `[write-lock-bench] cycles=${report.cycles} (warmup ${report.warmupCycles}) `
    + `p50=${report.p50us}µs p95=${report.p95us}µs p99=${report.p99us}µs `
    + `min=${report.minUs}µs max=${report.maxUs}µs mean=${report.meanUs}µs`,
  );
  console.log(
    `[write-lock-bench] budget p50 <= ${report.budgetP50us}µs: `
    + `${report.withinBudget ? 'MET' : 'MISSED'}`,
  );
  console.log(JSON.stringify(report));
}

main();
