'use strict';

const fs = require('fs');
const transcriptSource = require('./transcript-source');
const { dispatchOwnerMutation } = require('./owner-mutation-disposition');
const { computeSessionTokenUsage } = require('./session-token-usage');

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
}

function nullableCost(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parseJsonObject(value) {
  if (!value) return null;
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function tokenFactsFromSummary(summary) {
  if (!summary) return null;
  const breakdown = parseJsonObject(summary.breakdown ?? summary.tokens_breakdown);
  return {
    total: num(summary.total ?? summary.tokens_total),
    ctx: num(summary.ctx ?? summary.tokens_ctx),
    ctxWindow: num(summary.ctxWindow ?? summary.window ?? summary.tokens_window),
    exact: summary.exact !== false && summary.tokens_exact !== 0,
    costUsd: nullableCost(summary.costUsd ?? summary.cost_usd ?? summary.cost ?? breakdown?.costUsd ?? breakdown?.cost_usd),
    breakdown,
  };
}

function tokenFactsFromDbRow(row) {
  if (!row) return null;
  return tokenFactsFromSummary({
    total: row.tokens_total,
    ctx: row.tokens_ctx,
    ctxWindow: row.tokens_window,
    exact: !!row.tokens_exact,
    breakdown: row.tokens_breakdown,
  });
}

function tokenFactsFromRuntimeEvent(row) {
  if (!row) return null;
  const payload = parseJsonObject(row.payload_json || row.payload);
  if (!payload) return null;
  return tokenFactsFromSummary({
    total: payload.total ?? payload.total_tokens ?? payload.totalTokens,
    ctx: payload.ctx ?? payload.context_tokens ?? payload.contextTokens,
    ctxWindow: payload.ctxWindow ?? payload.context_window ?? payload.contextWindow ?? payload.window,
    exact: payload.exact,
    breakdown: payload.breakdown,
    costUsd: payload.costUsd ?? payload.cost_usd ?? payload.cost,
  });
}

function compareTokenFacts(name, expected, actual) {
  const diffs = [];
  if (!actual) return [{ surface: name, field: 'missing', expected: 'present', actual: 'missing' }];
  for (const field of ['total', 'ctx', 'ctxWindow']) {
    if (num(expected[field]) !== num(actual[field])) {
      diffs.push({ surface: name, field, expected: num(expected[field]), actual: num(actual[field]) });
    }
  }
  if (!!expected.exact !== !!actual.exact) {
    diffs.push({ surface: name, field: 'exact', expected: !!expected.exact, actual: !!actual.exact });
  }
  const expectedCost = nullableCost(expected.costUsd);
  const actualCost = nullableCost(actual.costUsd);
  if (expectedCost != null && actualCost == null) {
    diffs.push({ surface: name, field: 'costUsd', expected: expectedCost, actual: null });
  } else if (expectedCost != null && actualCost != null && Math.abs(expectedCost - actualCost) > 0.000001) {
    diffs.push({ surface: name, field: 'costUsd', expected: expectedCost, actual: actualCost });
  }
  return diffs;
}

function reconcileTokenFacts({
  sessionId,
  provider,
  model,
  jsonlPath,
  messages,
  stat,
  contextWindow,
  context1m,
  dbRow,
  runtimeEvent,
  chipSummary,
} = {}) {
  const recomputed = computeSessionTokenUsage({
    provider,
    model,
    jsonlPath,
    messages,
    stat,
    factsWindow: contextWindow,
    context1m,
  });
  const expected = tokenFactsFromSummary(recomputed);
  const comparisons = [];
  if (dbRow !== undefined) comparisons.push(...compareTokenFacts('session_row', expected, tokenFactsFromDbRow(dbRow)));
  if (runtimeEvent !== undefined) comparisons.push(...compareTokenFacts('runtime_event', expected, tokenFactsFromRuntimeEvent(runtimeEvent)));
  if (chipSummary !== undefined) comparisons.push(...compareTokenFacts('chip_summary', expected, tokenFactsFromSummary(chipSummary)));
  return {
    sessionId: sessionId || '',
    provider: provider || '',
    model: model || '',
    recomputed: expected,
    drift: comparisons,
    ok: comparisons.length === 0,
  };
}

function recentSessionCandidates(db, limit = 20) {
  if (!db || typeof db.prepare !== 'function') return [];
  return db.prepare(`
    SELECT agent_session_id, ctm_session_id, provider, model, jsonl_path,
           tokens_total, tokens_ctx, tokens_window, tokens_exact, tokens_breakdown
      FROM agent_sessions
     WHERE provider IN ('claude', 'codex')
       AND jsonl_path IS NOT NULL
       AND jsonl_path != ''
     ORDER BY COALESCE(modified_at, updated_at, created_at) DESC
     LIMIT ?
  `).all(Math.max(1, Math.min(Number(limit) || 20, 200)));
}

function runRecentSessionReconciliation({ dbModule, limit = 20, backfill = false } = {}) {
  if (!dbModule || typeof dbModule.getDb !== 'function') throw new Error('dbModule with getDb() is required');
  // recentSessionCandidates reads agent_sessions (core) — flip-aware handle (post-flip: core.db).
  const db = typeof dbModule.getDomainDb === 'function' ? dbModule.getDomainDb('core') : dbModule.getDb();
  const rows = recentSessionCandidates(db, limit);
  const reports = [];
  let backfilled = 0;
  for (const row of rows) {
    if (!row.jsonl_path || !transcriptSource.statTranscriptSync(row.jsonl_path, { db }).exists) continue;
    const runtimeEvent = typeof dbModule.latestRuntimeEventOfTypes === 'function'
      ? dbModule.latestRuntimeEventOfTypes(row.ctm_session_id || row.agent_session_id, ['context_token_usage', 'token_usage'])
      : undefined;
    const report = reconcileTokenFacts({
      sessionId: row.ctm_session_id || row.agent_session_id,
      provider: row.provider,
      model: row.model,
      jsonlPath: row.jsonl_path,
      dbRow: row,
      runtimeEvent,
    });
    reports.push(report);
    // Only a row with its own ctm session is backfilled. updateSessionTokens upserts that session's primary agent row, so a child's
    // counters must never be written under its root (they would overwrite the root's totals); child usage is carried by the ledger.
    const ownerId = row.ctm_session_id || '';
    if (backfill && ownerId && report.recomputed && report.recomputed.exact && typeof dbModule.updateSessionTokens === 'function') {
      dispatchOwnerMutation(dbModule, 'updateSessionTokens', [ownerId, {
        total: report.recomputed.total,
        ctx: report.recomputed.ctx,
        ctxWindow: report.recomputed.ctxWindow,
        exact: true,
        breakdown: report.recomputed.breakdown,
        costUsd: report.recomputed.costUsd,
      }], 'token reconciliation');
      backfilled += 1;
    }
  }
  return {
    generated_at: new Date().toISOString(),
    checked: reports.length,
    drift_count: reports.reduce((sum, r) => sum + r.drift.length, 0),
    backfill_enabled: !!backfill,
    backfilled,
    reports,
  };
}

function maybeBackfillExactSessionTokens(args = {}) {
  const enabled = args.enabled === true || process.env.CTM_SESSION_TOKEN_BACKFILL === '1';
  if (!enabled) return { skipped: true, reason: 'CTM_SESSION_TOKEN_BACKFILL is not enabled', backfilled: 0 };
  return runRecentSessionReconciliation({ ...args, backfill: true });
}

module.exports = {
  compareTokenFacts,
  maybeBackfillExactSessionTokens,
  reconcileTokenFacts,
  runRecentSessionReconciliation,
  tokenFactsFromDbRow,
  tokenFactsFromRuntimeEvent,
  tokenFactsFromSummary,
};
