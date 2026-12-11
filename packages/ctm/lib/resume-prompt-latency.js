'use strict';

// Pure rollup for the resume-prompt latency observability gate. Takes the raw
// `resume-transition` rows (to === 'awaiting_user') already filtered/fetched by the
// caller (durable read-pool op or an in-memory ring) and computes the p50/p95/max/
// over-budget summary the /api/diagnostics/resume-metrics endpoint publishes. Kept
// side-effect free and DB-agnostic so it can be unit tested directly and reused
// against either read path without duplicating the math.
const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_BUDGET_MS = 5000;

function percentile(sortedValues, ratio) {
  if (!sortedValues.length) return 0;
  const idx = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil(sortedValues.length * ratio) - 1));
  return sortedValues[idx];
}

// entries: array of { elapsedMs: number, atMs: number }. Only entries with
// nowMs - windowMs <= atMs <= nowMs are counted — anything outside the window
// (stale rows, or clock-skewed future timestamps) is excluded, not clamped.
function summarizePromptLatency(entries, options = {}) {
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const windowMs = Number.isFinite(Number(options.windowMs)) && Number(options.windowMs) > 0
    ? Number(options.windowMs)
    : DEFAULT_WINDOW_MS;
  const budgetMs = Number.isFinite(Number(options.budgetMs)) && Number(options.budgetMs) >= 0
    ? Number(options.budgetMs)
    : DEFAULT_BUDGET_MS;
  const cutoff = nowMs - windowMs;

  const values = [];
  let overBudget = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const atMs = Number(entry?.atMs);
    const elapsedMs = Number(entry?.elapsedMs);
    if (!Number.isFinite(atMs) || atMs < cutoff || atMs > nowMs) continue;
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) continue;
    values.push(elapsedMs);
    if (elapsedMs > budgetMs) overBudget += 1;
  }
  values.sort((a, b) => a - b);

  return {
    count: values.length,
    p50Ms: percentile(values, 0.5),
    p95Ms: percentile(values, 0.95),
    maxMs: values.length ? values[values.length - 1] : 0,
    overBudget,
  };
}

module.exports = { summarizePromptLatency, DEFAULT_WINDOW_MS, DEFAULT_BUDGET_MS };
