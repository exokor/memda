#!/usr/bin/env node
'use strict';

function assessTypingLatency(summary, options = {}) {
  const maxAppliedP95Ms = Number(options.maxAppliedP95Ms) || 100;
  const maxPaintedP50Ms = Number(options.maxPaintedP50Ms) || 50;
  const maxPaintedP95Ms = Number(options.maxPaintedP95Ms) || 100;
  const maxPaintedP99Ms = Number(options.maxPaintedP99Ms) || 250;
  const maxPaintedMaxMs = Number(options.maxPaintedMaxMs) || 500;
  const minAppliedSamples = Math.max(1, Number(options.minAppliedSamples) || 20);
  const minPaintedSamples = Math.max(1, Number(options.minPaintedSamples) || minAppliedSamples);
  const requiredProviders = Array.isArray(options.requiredProviders)
    ? options.requiredProviders
    : ['codex', 'claude'];
  const providers = summary?.typingInteractions?.providers || {};
  const failures = [];
  if (!Object.keys(providers).length) failures.push('no-providers');
  for (const provider of requiredProviders) {
    const stages = providers[provider];
    if (!stages) {
      failures.push(`${provider}:missing-provider`);
      continue;
    }
    if (Number(stages.applied?.count || 0) < minAppliedSamples) failures.push(`${provider}:insufficient-applied-samples`);
    if (Number(stages.painted?.count || 0) < minPaintedSamples) failures.push(`${provider}:insufficient-painted-samples`);
    if (Number(stages.applied?.p95Ms || 0) > maxAppliedP95Ms) failures.push(`${provider}:applied`);
    if (Number(stages.painted?.p50Ms || 0) > maxPaintedP50Ms) failures.push(`${provider}:painted-p50`);
    if (Number(stages.painted?.p95Ms || 0) > maxPaintedP95Ms) failures.push(`${provider}:painted-p95`);
    if (Number(stages.painted?.p99Ms || 0) > maxPaintedP99Ms) failures.push(`${provider}:painted-p99`);
    if (Number(stages.painted?.maxMs || 0) > maxPaintedMaxMs) failures.push(`${provider}:painted-max`);
  }
  return { ok: failures.length === 0, failures, providers: Object.keys(providers) };
}

// The --db mode
// reads the typing-latency-rollup rows straight from a telemetry DB instead of the live
// perf-summary endpoint -- useful offline, or against a fixture, without a running server.
//
// Each rollup row already carries its OWN minute's p50/p95/p99/maxMs (see
// lib/typing-interaction-trace.js flushRollups()); this function does not have the underlying
// per-keystroke samples, only each minute's already-computed percentiles, so a mathematically
// exact re-derived percentile across the whole window is not possible here. Taking the MAX of
// each per-minute percentile across the window is a conservative approximation: a canary gate
// that would fail against the worst minute in the window still fails here (never optimistic),
// even though it is not a recomputed percentile of the raw samples.
function aggregateRollupRows(rows) {
  const byProvider = new Map();
  for (const row of rows) {
    const provider = String(row.provider || 'unknown');
    if (!byProvider.has(provider)) {
      byProvider.set(provider, { count: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, ptyWrittenP95Ms: 0 });
    }
    const agg = byProvider.get(provider);
    agg.count += Number(row.count) || 0;
    agg.p50Ms = Math.max(agg.p50Ms, Number(row.p50Ms) || 0);
    agg.p95Ms = Math.max(agg.p95Ms, Number(row.p95Ms) || 0);
    agg.p99Ms = Math.max(agg.p99Ms, Number(row.p99Ms) || 0);
    agg.maxMs = Math.max(agg.maxMs, Number(row.maxMs) || 0);
    agg.ptyWrittenP95Ms = Math.max(agg.ptyWrittenP95Ms, Number(row.ptyWrittenP95Ms) || 0);
  }
  const providers = {};
  for (const [provider, agg] of byProvider) {
    providers[provider] = {
      // No separate 'applied' stage exists in a rollup row -- ptyWrittenP95Ms (the closest
      // stage the rollup captures ahead of painted) stands in for it here.
      applied: { count: agg.count, p95Ms: agg.ptyWrittenP95Ms },
      painted: { count: agg.count, p50Ms: agg.p50Ms, p95Ms: agg.p95Ms, p99Ms: agg.p99Ms, maxMs: agg.maxMs },
    };
  }
  return providers;
}

// READ-ONLY, ALWAYS: never creates a DB, never writes, never touches journal_mode (same hard
// rule bin/freeze-census.js already follows for this project's WAL-backed telemetry DBs).
function assessTypingLatencyFromDb(dbPath, { days, ...thresholds } = {}) {
  const Database = require('better-sqlite3');
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare(`
      SELECT json_extract(details_json, '$.provider') AS provider,
             CAST(json_extract(details_json, '$.count') AS INTEGER) AS count,
             CAST(json_extract(details_json, '$.p50Ms') AS INTEGER) AS p50Ms,
             CAST(json_extract(details_json, '$.p95Ms') AS INTEGER) AS p95Ms,
             CAST(json_extract(details_json, '$.p99Ms') AS INTEGER) AS p99Ms,
             CAST(json_extract(details_json, '$.maxMs') AS INTEGER) AS maxMs,
             CAST(json_extract(details_json, '$.ptyWrittenP95Ms') AS INTEGER) AS ptyWrittenP95Ms
      FROM session_diagnostics
      WHERE event = 'typing-latency-rollup'
        AND created_at >= datetime('now', ?)
    `).all(`-${Math.floor(Number(days) > 0 ? Number(days) : 7)} days`);
    return assessTypingLatency({ typingInteractions: { providers: aggregateRollupRows(rows) } }, thresholds);
  } finally {
    db.close();
  }
}

function parseArgs(argv) {
  let dbPath;
  let days;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--db') { dbPath = argv[i + 1]; i += 1; }
    else if (arg.startsWith('--db=')) dbPath = arg.slice('--db='.length);
    else if (arg === '--days') { days = argv[i + 1]; i += 1; }
    else if (arg.startsWith('--days=')) days = arg.slice('--days='.length);
  }
  return { dbPath, days };
}

function thresholdsFromEnv() {
  return {
    maxAppliedP95Ms: process.env.CTM_CANARY_APPLIED_P95_MS,
    maxPaintedP50Ms: process.env.CTM_CANARY_PAINTED_P50_MS,
    maxPaintedP95Ms: process.env.CTM_CANARY_PAINTED_P95_MS,
    maxPaintedP99Ms: process.env.CTM_CANARY_PAINTED_P99_MS,
    maxPaintedMaxMs: process.env.CTM_CANARY_PAINTED_MAX_MS,
    minAppliedSamples: process.env.CTM_CANARY_MIN_APPLIED_SAMPLES,
    minPaintedSamples: process.env.CTM_CANARY_MIN_PAINTED_SAMPLES,
    requiredProviders: String(process.env.CTM_CANARY_REQUIRED_PROVIDERS || 'codex,claude')
      .split(',').map(value => value.trim()).filter(Boolean),
  };
}

async function main() {
  const { dbPath, days } = parseArgs(process.argv.slice(2));
  const result = dbPath
    ? assessTypingLatencyFromDb(dbPath, { days, ...thresholdsFromEnv() })
    : assessTypingLatency(
      await (async () => {
        const base = String(process.env.CTM_CANARY_URL || 'http://127.0.0.1:3456').replace(/\/$/, '');
        const response = await fetch(`${base}/api/diagnostics/perf-summary`);
        if (!response.ok) throw new Error(`perf summary HTTP ${response.status}`);
        return response.json();
      })(),
      thresholdsFromEnv(),
    );
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.ok) process.exitCode = 1;
}

if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
module.exports = { assessTypingLatency, assessTypingLatencyFromDb, aggregateRollupRows, parseArgs };
