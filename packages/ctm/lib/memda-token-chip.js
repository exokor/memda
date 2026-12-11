'use strict';

// Shape a Memda brain ledger summary (the output of brain.summarizeSessionModelUsage)
// into the compact payload the model-chip token badge reads.
//
// The HEADLINE number is the CURRENT context occupancy — the latest turn's resident
// tokens — matching the live Memda path (applyMemdaLiveUsage sets `label/contextLabel`
// from current context while keeping `total/cumulativeTotal` as lifetime usage) and
// the Claude/Codex pill semantics "<context size> · <% of window>". It is NOT the
// cumulative lifetime sum: a coding session that has compacted should read "~22k · 2%",
// not "850k". The cumulative total and cost remain available (cumulativeTokens / cost)
// for the tooltip.

const { formatTokens } = require('./session-token-usage');

function _nonNegInt(value) {
  return Math.max(0, Math.round(Number(value) || 0));
}

function shapeMemdaLedgerSummary(raw, fallbackContextWindow = 0) {
  if (!raw || typeof raw !== 'object') return null;

  // Any real usage at all? (cumulative is the existence signal.)
  const cumulativeTokens = _nonNegInt(raw.total_tokens ?? raw.total);
  if (!cumulativeTokens) return null;

  // Current context occupancy = latest turn's resident tokens.
  const ctx = _nonNegInt(raw.context_tokens ?? raw.latest_context_tokens ?? raw.ctx);
  // Headline IS the current context. Fall back to cumulative only when the ledger
  // carries no per-turn context signal, so the chip never blanks.
  const headline = ctx > 0 ? ctx : cumulativeTokens;

  const ctxWindow = _nonNegInt(raw.context_window ?? raw.window ?? fallbackContextWindow);
  const rawPct = Number(raw.context_pct ?? raw.ctxPct);
  const exact = raw.exact !== false;
  const capacityVerified = raw.capacity_verified === true || raw.capacityVerified === true;
  const suppressPct = !exact || !capacityVerified || ctxWindow <= 0;
  const ctxPct = suppressPct
    ? null
    : Number.isFinite(rawPct)
      ? Math.max(0, Math.round(rawPct))
      : Math.round((Math.min(ctx, ctxWindow) / ctxWindow) * 100);
  const pctLeftNative = Number.isFinite(Number(ctxPct))
    ? Math.max(0, Math.min(100, 100 - Math.round(Number(ctxPct))))
    : null;

  const rawCost = raw.cost_usd ?? raw.costUsd ?? raw.cost ?? null;
  const cost = rawCost == null ? null : Number(rawCost);
  const finiteCost = Number.isFinite(cost) ? cost : null;

  return {
    total: cumulativeTokens,
    cumulativeTotal: cumulativeTokens,
    cumulativeLabel: formatTokens(cumulativeTokens),
    totalLabel: formatTokens(cumulativeTokens),
    label: formatTokens(headline),
    contextLabel: formatTokens(headline),
    headline: 'context',
    ctx: headline,
    window: ctxWindow,
    ctxWindow,
    ctxPct,
    pctLeftNative,
    exact,
    fidelity: exact ? 'native' : 'estimate',
    capacityVerified,
    windowSource: raw.window_source || raw.windowSource || 'memda-ledger',
    suppressPct,
    source: raw.source || 'memda-ledger',
    cost: finiteCost,
    costUsd: finiteCost,
    // Cumulative lifetime tokens — kept for the tooltip, NOT the headline.
    cumulativeTokens,
    // Cumulative per-bucket counts don't describe the CURRENT context, and the badge
    // derives "in + out = total" from `total`. Showing cumulative buckets against a
    // current-context total would print arithmetic that doesn't reconcile, so omit
    // the breakdown (the live Memda chip likewise shows none).
    breakdown: null,
    routes: Array.isArray(raw.routes) ? raw.routes : [],
    calls: _nonNegInt(raw.calls),
    updatedAt: raw.latest_at || raw.updated_at || null,
  };
}

module.exports = { shapeMemdaLedgerSummary };
