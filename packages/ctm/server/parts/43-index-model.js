const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const getMemda = require('./02-get-memda');
const pdbOwner = require('./05-db-owner');
const runCtm = require('./06-run-ctm');
const scheduleRecent = require('./17-schedule-recent');
const markServer = require('./19-mark-server');
const heartbeatToken = require('./46-heartbeat-token');
const crypto = require('crypto');
const MEMDA_TOKEN_SUMMARY_MAX_CACHE = 500;



function _modelFactsWindowValue(value) {
  const n = Math.round(Number(value) || 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// Memda's model_facts is keyed by CANONICAL bare model id (the writer
// canonicalizes on insert) — no registry-id map, no fuzzy resolution here. CTM ports the
// same canonicalization rules (lib/model-facts-id.js) so a raw session model id (which may
// carry a `[1m]` tag, a dated suffix, or a provider/region prefix) resolves to the same key
// Memda used.
function _indexModelFacts(facts) {
  const rows = Array.isArray(facts) ? facts : [];
  const byModelId = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const ctxWindow = _modelFactsWindowValue(row.context_window ?? row.contextWindow);
    const key = S.canonicalModelFactsId(row.model_id || row.modelId || '');
    if (!key || !ctxWindow) continue;
    byModelId.set(key, ctxWindow);
  }
  if (byModelId.size) {
    S._modelFactsCache.byModelId = byModelId;
    S._modelFactsCache.loadedAt = Date.now();
  }
  return byModelId.size;
}

function _indexBrainModelFacts() {
  try {
    const fallback = S.readBrainModelFacts();
    if (fallback && Array.isArray(fallback.facts) && fallback.facts.length) {
      return _indexModelFacts(fallback.facts);
    }
  } catch {}
  return 0;
}

function _scheduleModelFactsRefresh(reason = 'token-summary') {
  const now = Date.now();
  if (S._modelFactsCache.refreshing || now < S._modelFactsCache.nextRefreshAt) return;
  S._modelFactsCache.nextRefreshAt = now + S.MODEL_FACTS_CACHE_RETRY_MS;
  S._modelFactsCache.refreshing = S.requestMemdaAllPages(getMemda.requestMemdaData, '/api/models/facts', { listKey: 'facts', timeoutMs: 2500 })
    .then((data) => {
      const indexed = _indexModelFacts(data.items);
      // A failed/empty refresh must never blank a warm cache — only advance the retry
      // clock when the brain fallback also came up empty.
      if (!indexed) _indexBrainModelFacts();
      S._modelFactsCache.nextRefreshAt = Date.now() + S.MODEL_FACTS_CACHE_TTL_MS;
    })
    .catch((err) => {
      if (_indexBrainModelFacts()) {
        S._modelFactsCache.nextRefreshAt = Date.now() + S.MODEL_FACTS_CACHE_TTL_MS;
        return;
      }
      S._modelFactsCache.nextRefreshAt = Date.now() + S.MODEL_FACTS_CACHE_RETRY_MS;
      if (reason !== 'lightweight') {
        try { S.telemetry.track('model_facts_refresh_failed', { error: err && err.message ? err.message : String(err || '') }); } catch {}
      }
    })
    .finally(() => {
      S._modelFactsCache.refreshing = null;
    });
}

// The session's resolved model-facts context window (0 = none). Replaces
// _sessionModelContextWindow's registry-id lookup entirely — model_facts has no registry-id
// concept, only the canonical bare model id.
function _sessionFactsWindow(s, modelId) {
  const now = Date.now();
  if (!S._modelFactsCache.loadedAt || now - S._modelFactsCache.loadedAt > S.MODEL_FACTS_CACHE_TTL_MS) {
    _scheduleModelFactsRefresh('token-summary');
  }
  const key = S.canonicalModelFactsId(modelId || (s && (s.model_id || s.modelId)) || '');
  if (!key) return 0;
  if (S._modelFactsCache.byModelId.has(key)) {
    return S._modelFactsCache.byModelId.get(key);
  }
  // (mirrors packages/agent/lib/model-facts-core.js's lookupFactRowCore): on a canonical miss,
  // retry once with a trailing -YYYYMMDD dated suffix stripped.
  const stripped = key.replace(/-\d{8}$/, '');
  if (stripped !== key && S._modelFactsCache.byModelId.has(stripped)) {
    return S._modelFactsCache.byModelId.get(stripped);
  }
  return 0;
}

function _indexModelPricingRows(models, source) {
  const rows = Array.isArray(models)
    ? models.filter((row) => row && typeof row === 'object')
    : [];
  if (rows.length) {
    S._modelPricingCache.rows = rows;
    S._modelPricingCache.source = source;
    S._modelPricingCache.loadedAt = Date.now();
  }
  return rows.length;
}

function _indexBrainModelPricingRows() {
  try {
    const fallback = S.readBrainModelOverview({ includeModels: true });
    if (fallback && Array.isArray(fallback.models) && fallback.models.length) {
      return _indexModelPricingRows(fallback.models, 'brain_fallback');
    }
  } catch {}
  return 0;
}

function _scheduleModelPricingRefresh(reason = 'token-summary') {
  if (S.serverConfig.CTM_AGENT_SESSION_COST === '0') return;
  const now = Date.now();
  if (S._modelPricingCache.refreshing || now < S._modelPricingCache.nextRefreshAt) return;
  S._modelPricingCache.nextRefreshAt = now + S.MODEL_PRICING_CACHE_RETRY_MS;
  S._modelPricingCache.refreshing = S.requestMemdaAllPages(getMemda.requestMemdaData, '/api/models/pricing', { listKey: 'models', timeoutMs: 2500 })
    .then((data) => {
      const indexed = _indexModelPricingRows(data.items, 'memda');
      const fellBack = !indexed && _indexBrainModelPricingRows();
      // A fallback catalog is retried soon so cache rates come from Memda again; a Memda catalog keeps the TTL.
      S._modelPricingCache.nextRefreshAt = Date.now() + (fellBack ? S.MODEL_PRICING_CACHE_RETRY_MS : S.MODEL_PRICING_CACHE_TTL_MS);
    })
    .catch((err) => {
      if (_indexBrainModelPricingRows()) {
        S._modelPricingCache.nextRefreshAt = Date.now() + S.MODEL_PRICING_CACHE_RETRY_MS;
        return;
      }
      S._modelPricingCache.nextRefreshAt = Date.now() + S.MODEL_PRICING_CACHE_RETRY_MS;
      if (reason !== 'lightweight') {
        try { S.telemetry.track('model_pricing_refresh_failed', { error: err && err.message ? err.message : String(err || '') }); } catch {}
      }
    })
    .finally(() => {
      S._modelPricingCache.refreshing = null;
    });
}

function _sessionTokenPricingRows(reason = 'token-summary') {
  if (S.serverConfig.CTM_AGENT_SESSION_COST === '0') return null;
  const now = Date.now();
  if (!S._modelPricingCache.loadedAt || now - S._modelPricingCache.loadedAt > S.MODEL_PRICING_CACHE_TTL_MS) {
    _scheduleModelPricingRefresh(reason);
  }
  return S._modelPricingCache.rows.length ? S._modelPricingCache.rows : null;
}

function _tokenPct(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null;
}

function _tokenCtxPct(ctx, window, suppressPct) {
  const w = Math.max(0, Number(window) || 0);
  if (suppressPct || w <= 0) return null;
  return Math.round((Math.min(Math.max(0, Number(ctx) || 0), w) / w) * 100);
}

function _tokenPctLeftFromUsed(ctxPct) {
  return Number.isFinite(Number(ctxPct))
    ? Math.max(0, Math.min(100, 100 - Math.round(Number(ctxPct))))
    : null;
}

// Reshape token summaries from any source into the compact, client-ready chip
// payload. `label`/`ctx` are the CURRENT context headline; `total` remains the
// cumulative lifetime count for cost/breakdown/tooltips.
function _shapeTokenSummary(sum) {
  if (!sum || typeof sum !== 'object') return null;
  const cumulativeTotal = Math.max(0, Math.round(Number(
    sum.cumulativeTotal ?? sum.cumulative_total ?? sum.totalTokens ?? sum.total_tokens ?? sum.total ?? 0
  ) || 0));
  const ctx = Math.max(0, Math.round(Number(
    sum.ctx ?? sum.contextTokens ?? sum.context_tokens ?? 0
  ) || 0));
  const window = Math.max(0, Math.round(Number(
    sum.window ?? sum.ctxWindow ?? sum.contextWindow ?? sum.context_window ?? 0
  ) || 0));
  const fidelity = String(sum.fidelity || (sum.exact === false ? 'estimate' : 'native') || 'native');
  const suppressPct = !!(sum.suppressPct || sum.suppress_pct || fidelity === 'estimate');
  const ctxPct = suppressPct
    ? null
    : (_tokenPct(sum.ctxPct ?? sum.ctx_pct) ?? _tokenCtxPct(ctx, window, false));
  const pctLeftNative = _tokenPct(sum.pctLeftNative ?? sum.pct_left_native) ?? _tokenPctLeftFromUsed(ctxPct);
  const cumulativeLabel = String(
    sum.cumulativeLabel || sum.cumulative_label || sum.totalLabel || sum.total_label || _formatTokensCompact(cumulativeTotal)
  );
  const contextLabel = String(sum.contextLabel || sum.context_label || _formatTokensCompact(ctx));
  const headline = String(sum.headline || (process.env.CTM_CHIP_HEADLINE === 'total' ? 'total' : 'context'));
  const label = String(sum.label || (headline === 'total' ? cumulativeLabel : contextLabel));
  const rawCost = sum.costUsd ?? sum.cost_usd ?? sum.cost ?? null;
  const cost = rawCost == null ? null : Number(rawCost);
  return {
    total: cumulativeTotal,
    cumulativeTotal,
    cumulativeLabel,
    totalLabel: cumulativeLabel,
    label,
    ctx,
    window,
    ctxWindow: window,
    ctxPct,
    pctLeftNative,
    exact: sum.exact !== false,
    contextLabel,
    headline,
    fidelity,
    windowSource: sum.windowSource || sum.window_source || null,
    suppressPct,
    compactBoundary: sum.compactBoundary || sum.compact_boundary || null,
    autoCompact: Math.max(0, Math.round(Number(sum.autoCompact ?? sum.auto_compact ?? 0) || 0)),
    breakdown: sum.breakdown || null,
    source: sum.source || null, servedModel: sum.servedModel || null,
    diagnostics: sum.diagnostics || null,
    cost: Number.isFinite(cost) && cost >= 0 ? cost : null,
    costUsd: Number.isFinite(cost) && cost >= 0 ? cost : null,
    costSource: sum.costSource || sum.cost_source || null,
    costFormula: sum.costFormula || sum.cost_formula || null,
    routes: Array.isArray(sum.routes) ? sum.routes : null,
  };
}

// Headline = CURRENT context occupancy (latest turn), not the cumulative lifetime
// sum — see lib/memda-token-chip.js. Kept as a thin server-side wrapper so the pure
// mapping stays unit-testable (server.js can't be required without side effects).
function _shapeMemdaTokenSummary(raw, fallbackContextWindow = 0) {
  return S.shapeMemdaLedgerSummary(raw, fallbackContextWindow);
}

function _memdaTokenCacheEntry(sessionId) {
  const key = String(sessionId || '').trim();
  if (!key) return null;
  let entry = S._memdaTokenSummaryCache.get(key);
  if (!entry) {
    entry = { summary: null, lastFetch: 0, inFlight: null, lastError: null };
    S._memdaTokenSummaryCache.set(key, entry);
    if (S._memdaTokenSummaryCache.size > MEMDA_TOKEN_SUMMARY_MAX_CACHE) {
      const first = S._memdaTokenSummaryCache.keys().next().value;
      if (first) S._memdaTokenSummaryCache.delete(first);
    }
  }
  return entry;
}

function _sameTokenSummarySignature(a, b) {
  if (!a || !b) return false;
  return a.total === b.total
    && a.cumulativeTotal === b.cumulativeTotal
    && a.label === b.label
    && a.contextLabel === b.contextLabel
    && a.ctx === b.ctx
    && a.window === b.window
    && a.ctxPct === b.ctxPct
    && a.pctLeftNative === b.pctLeftNative
    && a.exact === b.exact
    && a.fidelity === b.fidelity
    && a.source === b.source
    && a.suppressPct === b.suppressPct
    && (a.costUsd ?? null) === (b.costUsd ?? null)
    && JSON.stringify(a.routes || []) === JSON.stringify(b.routes || []);
}

function _scheduleMemdaTokenSummaryRefresh(s, contextWindow = 0, opts = {}) {
  const sessionId = String(s && s.id || '').trim();
  if (!sessionId) return null;
  const entry = _memdaTokenCacheEntry(sessionId);
  if (!entry) return null;
  const now = Date.now();
  if (entry.inFlight || (now - entry.lastFetch) < S.MEMDA_TOKEN_SUMMARY_TTL_MS) return entry.summary;
  entry.lastFetch = now;
  const path = '/api/models/session-token-summary?session_id=' + encodeURIComponent(sessionId);
  entry.inFlight = getMemda.requestMemdaData(path, {}, S.MEMDA_TOKEN_SUMMARY_TIMEOUT_MS)
    .then((data) => {
      const shaped = _shapeMemdaTokenSummary(data && data.summary, contextWindow);
      if (shaped) {
        const previous = entry.summary || s._lastTokenSummary || null;
        entry.summary = shaped;
        const live = S.sessions.get(sessionId);
        if (live) _rememberTokenSummary(live, shaped, live._lastTokenSummaryFileSig || '');
        if (!opts.silent && !_sameTokenSummarySignature(previous, shaped)) heartbeatToken.broadcastSessionList(false, { reason: 'token-summary' });
      }
      entry.lastError = null;
    })
    .catch((err) => {
      entry.lastError = err && err.message ? err.message : String(err || '');
    })
    .finally(() => {
      entry.inFlight = null;
    });
  if (typeof entry.inFlight.catch === 'function') entry.inFlight.catch(() => {});
  return entry.summary;
}

function _memdaTokenSummary(s, contextWindow = 0, opts = {}) {
  const sessionId = String(s && s.id || '').trim();
  if (!sessionId) return s && s._lastTokenSummary || null;
  const entry = _memdaTokenCacheEntry(sessionId);
  if (entry && entry.summary) {
    _rememberTokenSummary(s, entry.summary, s._lastTokenSummaryFileSig || '');
    _scheduleMemdaTokenSummaryRefresh(s, contextWindow, opts);
    return entry.summary;
  }
  if (s && s._lastTokenSummary) {
    _scheduleMemdaTokenSummaryRefresh(s, contextWindow, opts);
    return s._lastTokenSummary;
  }
  _scheduleMemdaTokenSummaryRefresh(s, contextWindow, opts);
  return null;
}

// Read the persisted estimate (the only DB-stored copy). Used to SEED an idle
// session's badge once; live exact values come from the file path instead.
function _tokenSummaryFromDb(s) {
  const row = S.dbModule.getSessionTokens ? S.dbModule.getSessionTokens(s.id) : null;
  if (!row || row.tokens_total == null) return null;
  const total = Number(row.tokens_total) || 0;
  const window = Number(row.tokens_window) || 0;
  const hasCtx = row.tokens_ctx != null;
  const exact = !!row.tokens_exact;
  const ctx = hasCtx ? Math.max(0, Math.round(Number(row.tokens_ctx) || 0)) : total;
  let breakdown = null;
  try { breakdown = row.tokens_breakdown ? JSON.parse(row.tokens_breakdown) : null; } catch {}
  const cost = breakdown && Number.isFinite(Number(breakdown.costUsd)) ? Number(breakdown.costUsd) : null;
  return _shapeTokenSummary({
    total,
    cumulativeTotal: total,
    ctx,
    ctxWindow: window,
    exact,
    fidelity: exact ? 'native' : 'estimate',
    suppressPct: !exact,
    breakdown,
    cost,
    costUsd: cost,
    costSource: breakdown && (breakdown.costSource || breakdown.cost_source) || null,
    source: 'session-token-db',
    windowSource: window > 0 ? 'session-token-db' : 'unknown',
  });
}

// Shared shaping for a raw runtimeContextTruth.latestContextTruth() row, used by both the
// synchronous per-session lookup below and the off-thread heartbeat batch (which primes
// s._lastRuntimeContextTruth from the SAME shape without ever calling latestContextTruth on main).
function _shapeRuntimeContextTruth(truth) {
  if (!truth) return null;
  return _shapeTokenSummary({
    ...truth,
    source: truth.source || truth.truth_source || 'runtime-context-truth',
    diagnostics: {
      ...(truth.diagnostics || {}),
      runtimeTruth: true,
      truthSource: truth.truth_source || '',
      compacted: !!truth.compacted,
      stalePrecompactTokenUsage: !!truth.stale_precompact_token_usage,
      runtimeTruthCreatedAtMs: Number(truth.created_at_ms) || 0,
    },
  });
}

function _tokenSummaryFromRuntimeTruth(s, opts = {}) {
  const sessionId = String(s && s.id || '').trim();
  if (!sessionId) return null;
  const now = Date.now();
  // The BROADCAST path. It used to serve the primed value only while it was fresh and otherwise
  // fall through to the synchronous read below — and that read is FOUR main-thread queries
  // (latestContextTruth → 2× latestRuntimeEventOfTypes, each looping its event types), so a busy
  // fleet pays a synchronous read storm on the event loop the moment the
  // priming batch is late.
  //
  // And it is late exactly when it hurts: a slow read pool makes the cache stale, the stale cache
  // drags the per-session reads onto the loop, and the busy loop makes the pool slower — the same
  // timeout→on-main-fallback doom loop as the bounded transcript read.
  //
  // A primed value — INCLUDING a primed `null`, which is a legitimate "this session has no runtime
  // truth" — is now served regardless of age. Staleness is bounded by the batch's own cadence, and
  // the batch (_refreshHeartbeatRuntimeTruthBatch) already re-primes exactly the sessions whose
  // transcript signature moved. An UNPRIMED session still takes the read below ONCE, so first paint
  // is unchanged for every session type (incl. any the batch does not cover); it just never pays it
  // again.
  if (opts.lightweight && s._lastRuntimeContextTruth !== undefined) {
    return s._lastRuntimeContextTruth || null;
  }
  // The heartbeat batch-primes s._lastRuntimeContextTruth off-thread once per tick, in ONE
  // read-pool op covering every session (see _refreshHeartbeatRuntimeTruthBatch). A
  // heartbeatBatch caller must NEVER fall back to the synchronous per-session DB read below —
  // serve whatever the last batch primed (including a legitimate "no runtime truth" null) and
  // let the next tick's batch retry. This is what removed the per-changed-session cold-page DB
  // read that blocked the loop.
  if (opts.heartbeatBatch) return s._lastRuntimeContextTruth || null;
  let truth = null;
  try { truth = S.runtimeContextTruth.latestContextTruth(S.dbModule, sessionId); } catch {}
  const shaped = _shapeRuntimeContextTruth(truth);
  // Prime the NEGATIVE result too. "This session has no runtime truth" is an answer, and it must be
  // cached like any other: leaving the field `undefined` here would send every truth-less session
  // straight back through this 4-query read on the very next broadcast — i.e. exactly the storm the
  // lightweight short-circuit above exists to stop.
  s._lastRuntimeContextTruth = shaped || null;
  s._lastRuntimeContextTruthFetchedAt = now;
  return shaped || null;
}

// Every branch that serves a
// token summary WITHOUT recording a new runtime-truth row names itself here, so the next stall is
// self-reporting instead of silent. In-memory field writes only — no DB read, no stat.
// Cleared by a successful record, which opens the next episode for the token-truth-stale detector
// (46-heartbeat-token.js _checkTokenTruthStale). The three GENERIC reasons are true on nearly every
// tick, so they only ever replace one another; a specific seed/record reason always wins.
const _TOKEN_NO_RECORD_GENERIC = new Set(['request-safe-serve', 'batch-skip', 'memo-certified']);
function _markTokenNoRecordReason(s, reason, detail = '') {
  if (!s || !s.id || !reason) return;
  if (_TOKEN_NO_RECORD_GENERIC.has(reason) && s._tokenNoRecordReason
    && !_TOKEN_NO_RECORD_GENERIC.has(s._tokenNoRecordReason)) return;
  s._tokenNoRecordReason = reason;
  s._tokenNoRecordAtMs = Date.now();
  s._tokenNoRecordDetail = detail ? String(detail).slice(0, 200) : '';
}

function _clearTokenNoRecordReason(s) {
  if (!s) return;
  s._tokenNoRecordReason = '';
  s._tokenNoRecordAtMs = 0;
  s._tokenNoRecordDetail = '';
}

function _recordRuntimeTokenSummaryForSession(s, agentType, shaped, fileSig = '', opts = {}) {
  if (!s || !shaped || !s.id) return;
  // The old combined early return is split so the reason names which half fired.
  if (!fileSig) { _markTokenNoRecordReason(s, 'record-no-sig'); return; }
  if (!opts.force && s._lastRuntimeTokenRecordedFileSig === fileSig) {
    _markTokenNoRecordReason(s, 'record-dedup');
    return;
  }
  try {
    const idempotencySig = opts.idempotencySig || fileSig;
    const createdAtMs = Date.now();
    S.runtimeContextTruth.recordRuntimeTokenUsage(S.dbModule, {
      ctmSessionId: s.id,
      agentSessionId: s._claudeSessionId || s.agentSessionId || s.chatSessionId || '',
      adapter: agentType,
      provider: agentType,
      model: agentType === 'codex' ? (shaped.servedModel || null) : (s.model_id || ''),
      totalTokens: shaped.cumulativeTotal ?? shaped.total ?? 0,
      cumulativeTotal: shaped.cumulativeTotal ?? shaped.total ?? 0,
      contextTokens: shaped.ctx || 0,
      contextWindow: shaped.window || shaped.ctxWindow || 0,
      exact: shaped.exact !== false,
      label: shaped.label || '',
      contextLabel: shaped.contextLabel || shaped.label || '',
      cumulativeLabel: shaped.cumulativeLabel || shaped.totalLabel || '',
      totalLabel: shaped.totalLabel || shaped.cumulativeLabel || '',
      pctLeftNative: shaped.pctLeftNative,
      fidelity: shaped.fidelity,
      windowSource: shaped.windowSource,
      suppressPct: shaped.suppressPct,
      headline: shaped.headline || 'context',
      compactBoundary: shaped.compactBoundary || null,
      autoCompact: shaped.autoCompact || 0,
      breakdown: shaped.breakdown || null,
      costUsd: shaped.costUsd ?? shaped.cost ?? null,
      costSource: shaped.costSource || shaped.cost_source || null,
      costFormula: shaped.costFormula || shaped.cost_formula || (shaped.breakdown && (shaped.breakdown.costFormula || shaped.breakdown.cost_formula)) || null,
      source: shaped.source || `${agentType || 'runtime'}-token-summary`,
      diagnostics: {
        ...((shaped && shaped.diagnostics) || {}),
        fileSig,
      },
      createdAtMs,
      idempotencyKey: `runtime-token-summary:${s.id}:${crypto.createHash('sha1').update(idempotencySig).digest('hex').slice(0, 16)}`,
    });
    if (shaped.compactBoundary && typeof S.runtimeContextTruth.recordRuntimeCompactBoundary === 'function') {
      const boundary = shaped.compactBoundary || {};
      // The boundary id is the boundary's OWN identity — Claude's record uuid, else
      // a hash of its time and pre/post tokens — never the transcript file signature. The signature
      // changes on every append, which re-recorded ONE compaction as a new row per file change.
      const identity = boundary.id
        || crypto.createHash('sha1').update(`${boundary.at || ''}|${boundary.preTokens ?? boundary.pre_tokens ?? 0}|${boundary.postTokens ?? boundary.post_tokens ?? 0}`).digest('hex').slice(0, 16);
      S.runtimeContextTruth.recordRuntimeCompactBoundary(S.dbModule, {
        ctmSessionId: s.id,
        agentSessionId: s._claudeSessionId || s.agentSessionId || s.chatSessionId || '',
        adapter: agentType,
        provider: agentType,
        model: agentType === 'codex' ? (shaped.servedModel || null) : (s.model_id || ''),
        trigger: boundary.trigger || 'provider',
        preTokens: boundary.preTokens ?? boundary.pre_tokens ?? 0,
        postTokens: boundary.postTokens ?? boundary.post_tokens ?? shaped.ctx ?? 0,
        contextWindow: shaped.window || shaped.ctxWindow || 0,
        source: boundary.source || shaped.source || `${agentType || 'runtime'}-compact-boundary`,
        compactBoundaryId: `${s.id}:${identity}`,
        // The boundary's own time when the transcript carried one (the summary write's Date.now()
        // otherwise, e.g. a codex boundary with no in-band event time).
        createdAtMs: Number.isFinite(boundary.at) ? boundary.at : createdAtMs,
        metadata: { fileSig },
      });
    }
    if (S.serverConfig.CTM_PERSIST_EXACT_SESSION_TOKENS !== '0'
      && shaped.exact !== false
      && S.dbModule
      && typeof S.dbModule.updateSessionTokens === 'function') {
      void pdbOwner._detachOwnerMutation('exact-session-tokens', () => S.dbModule.updateSessionTokens(s.id, {
        total: shaped.cumulativeTotal ?? shaped.total ?? 0,
        ctx: shaped.ctx || 0,
        ctxWindow: shaped.window || shaped.ctxWindow || 0,
        exact: true,
        breakdown: shaped.breakdown || null,
        cost: shaped.costUsd ?? shaped.cost ?? null,
      }));
    }
    s._lastRuntimeTokenRecordedFileSig = fileSig;
    _clearTokenNoRecordReason(s);
  } catch (err) {
    _markTokenNoRecordReason(s, 'record-failed', err && err.message ? err.message : String(err || ''));
    wsOutbound.recordSessionDiagnostic(s.id, 'runtime-token-summary-record-failed', {
      error: err && err.message ? err.message : String(err || ''),
      agentType,
    });
  }
}

// Track A:
// persist the memda coding orchestrator's live `{type:'usage', usage:{...}}` progress
// snapshot (coding-orchestrator.js emitUsageSnapshot → lib/usage.js usageSnapshot; same
// numbers the WORK-bar card renders) into the SAME durable runtime-truth store the
// claude/codex file-backed path writes via _recordRuntimeTokenSummaryForSession above. Once
// this lands, _sessionTokenSummary's runtime-truth early return (below, unconditional on
// agentType — see `if (runtimeTruthMatchesFile && !runtimeTruthNeedsEnrichment)`) serves the
// REAL contextTokens/cost for a memda coding session instead of _tokenSummaryFromDb's stale
// ~12k per-conversation estimate — durably, with no live event required on reload/resume/
// reconnect (the client change is then a no-op: the existing session-list/heartbeat path
// already carries whatever _sessionTokenSummary returns into s.meta.tokens, and the
// _tokensFromMemdaLive guard in index.html already lets a fresher live event win over it).
// Also refreshes the session_tokens DB row (the same fallback _tokenSummaryFromDb reads) so
// even that last-resort path is exact, mirroring the exact-token persistence claude/codex
// sessions already get just above.
function _recordMemdaUsageSnapshotRuntimeTruth(session, usage, meta = {}) {
  if (!session || !session.id || !usage || typeof usage !== 'object') return;
  const contextTokens = Math.max(0, Math.round(Number(usage.contextTokens) || 0));
  const cumulativeTotal = Math.max(0, Math.round(Number(usage.cumulativeTokens) || 0));
  // A snapshot with no real signal (e.g. emitted before the first model response settles)
  // would otherwise stamp a bogus 0/0 "exact" row over a perfectly good prior value.
  if (contextTokens <= 0 && cumulativeTotal <= 0) return;
  const contextWindow = Math.max(0, Math.round(Number(usage.contextMax) || 0));
  const exact = usage.exact !== false;
  const costUsd = Number.isFinite(Number(usage.costUsd)) ? Number(usage.costUsd) : null;
  const sig = [session.id, contextTokens, cumulativeTotal, costUsd ?? '', contextWindow].join(':');
  if (session._lastMemdaUsageRuntimeTruthSig === sig) return;
  session._lastMemdaUsageRuntimeTruthSig = sig;
  const createdAtMs = Date.now();
  try {
    S.runtimeContextTruth.recordRuntimeTokenUsage(S.dbModule, {
      ctmSessionId: session.id,
      agentSessionId: meta.agentSessionId || session._claudeSessionId || session.agentSessionId || session.chatSessionId || '',
      adapter: 'memda',
      provider: usage.provider || meta.provider || '',
      model: usage.model || meta.model || session.model_id || '',
      totalTokens: cumulativeTotal,
      cumulativeTotal,
      contextTokens,
      contextWindow,
      exact,
      windowSource: usage.windowSource || '',
      suppressPct: !!usage.suppressPct,
      costUsd,
      source: 'memda-coding-usage-snapshot',
      createdAtMs,
      idempotencyKey: `memda-usage-snapshot:${session.id}:${sig}`,
    });
  } catch (err) {
    wsOutbound.recordSessionDiagnostic(session.id, 'memda-usage-runtime-truth-record-failed', {
      error: err && err.message ? err.message : String(err || ''),
    });
  }
  if (S.serverConfig.CTM_PERSIST_EXACT_SESSION_TOKENS !== '0'
    && exact
    && S.dbModule
    && typeof S.dbModule.updateSessionTokens === 'function') {
    void pdbOwner._detachOwnerMutation('exact-memda-session-tokens', () => S.dbModule.updateSessionTokens(session.id, {
      total: cumulativeTotal,
      ctx: contextTokens,
      ctxWindow: contextWindow,
      exact: true,
      breakdown: null,
      cost: costUsd,
    }));
  }
}

function _scheduleCodexFullScanRecovery(s, agentType, jsonlPath, factsWindow, stat, fileSig, shaped, pricingRows) {
  if (process.env.CTM_CODEX_FULL_SCAN_RECOVERY === '0') return;
  if (agentType !== 'codex' || !s || !s.id || !jsonlPath || !fileSig || !shaped) return;
  if (!(shaped.diagnostics && shaped.diagnostics.tailMiss)) return;
  if (S._codexFullScanRecoveries.has(fileSig)) return;
  const payload = {
    jsonlPath,
    model: s.model_id || '',
    factsWindow: Math.max(0, Number(factsWindow) || 0),
    stat: stat && Number.isFinite(stat.size) && Number.isFinite(stat.mtimeMs)
      ? { size: stat.size, mtimeMs: stat.mtimeMs }
      : null,
    // Same reason as _seedSessionTokenUsageOffThread: never clone the whole catalog across the
    // worker boundary on the main thread.
    pricingRows: S.narrowPricingRowsForPayload(pricingRows, s.model_id || '', agentType),
    codexThreadId: agentType === 'codex' ? (s._claudeSessionId || s._providerResumeId || null) : null,
  };
  const promise = runCtm._runReadPoolOp('codexFullTokenScan', payload, {
    timeoutMs: Math.max(5000, Number(process.env.CTM_CODEX_FULL_SCAN_TIMEOUT_MS) || 60000),
    heavy: true,
  })
    .then((result) => {
      const summary = result && result.summary;
      if (!summary) return;
      const recovered = _shapeTokenSummary(summary);
      if (!recovered || (recovered.diagnostics && recovered.diagnostics.tailMiss)) return;
      const previous = s._lastTokenSummary || null;
      _recordRuntimeTokenSummaryForSession(s, agentType, recovered, fileSig, {
        force: true,
        idempotencySig: `${fileSig}:fullscan`,
      });
      _rememberTokenSummary(s, recovered, fileSig);
      if (!_sameTokenSummarySignature(previous, recovered)) heartbeatToken.broadcastSessionList(false, { reason: 'token-summary' });
    })
    .catch((err) => {
      wsOutbound.recordSessionDiagnostic(s.id, 'codex-token-full-scan-recovery-failed', {
        error: err && err.message ? err.message : String(err || ''),
      });
    })
    .finally(() => {
      S._codexFullScanRecoveries.delete(fileSig);
    });
  S._codexFullScanRecoveries.set(fileSig, promise);
}

function _tokenFileSignature(path, opts = {}) {
  const p = String(path || '').trim();
  if (!p) return '';
  const st = opts.stat || {};
  if (Number.isFinite(st.size) && Number.isFinite(st.mtimeMs)) {
    return `${p}|${Math.max(0, Math.round(st.size))}|${Math.round(st.mtimeMs)}`;
  }
  const size = Number(opts.fileSize);
  const modified = String(opts.modifiedAt || '').trim();
  if (Number.isFinite(size) && size >= 0 && modified) {
    return `${p}|${Math.round(size)}|${modified}`;
  }
  return '';
}

function _rememberTokenSummary(s, shaped, fileSig = '', opts = {}) {
  if (!s || !shaped) return shaped;
  const clearFileSig = opts.clearFileSig === true;
  const previousFileSig = String(s._lastTokenSummaryFileSig || '');
  const nextFileSig = clearFileSig ? '' : (fileSig || previousFileSig);
  const summaryChanged = !_sameTokenSummarySignature(s._lastTokenSummary || null, shaped);
  const fileChanged = previousFileSig !== nextFileSig;
  if (summaryChanged || fileChanged) {
    s._tokenSummaryRevision = Math.max(0, Number(s._tokenSummaryRevision) || 0) + 1;
    heartbeatToken._markHeartbeatDirty(s);
  }
  s._lastTokenSummary = shaped;
  if (fileSig || clearFileSig) s._lastTokenSummaryFileSig = nextFileSig;
  return shaped;
}
// Only Claude's incremental append-scan actually reads (size - offset) bytes on main; Codex's
// scan is already a bounded tail read regardless of total file size, so this bound applies to
// Claude only (see lib/session-token-usage.js _computeFromFile).
function _claudeAppendExceedsMainBound(jsonlPath, stat) {
  if (!stat || !Number.isFinite(stat.size)) return false;
  const entry = S._peekTokenUsageCacheEntry(jsonlPath);
  const cachedOffset = entry && Number.isFinite(entry.offset) ? entry.offset : 0;
  return Math.max(0, stat.size - cachedOffset) > S.CTM_TOKEN_SCAN_MAIN_MAX;
}
// CTM heap OOM: a Claude scan must not run on main when it would read more than
// CTM_TOKEN_SCAN_MAIN_MAX bytes. Without a stat, only a cold (never cached) file counts as too large:
// its scan reads the whole transcript, while a cached one only reads the append.
function _claudeMainScanTooLarge(jsonlPath, stat) {
  if (!stat || !Number.isFinite(stat.size)) return !S._peekTokenUsageCacheEntry(jsonlPath);
  return _claudeAppendExceedsMainBound(jsonlPath, stat);
}
function _seedSessionTokenUsageOffThread(s, agentType, path, factsWindow, stat, pricingRows, context1m = false) {
  if (s && s.id && !path) _markTokenNoRecordReason(s, 'no-path');
  if (!S.CTM_TOKEN_SEED_OFFLOAD || !s || !s.id || !path) return;
  if (S._tokenSeedInFlight.has(path)) { // already seeding this file
    _markTokenNoRecordReason(s, 'seed-in-flight');
    return;
  }
  const model = s.model_id || '';
  const payload = {
    provider: agentType,
    jsonlPath: path,
    model,
    stat: stat && Number.isFinite(stat.size) && Number.isFinite(stat.mtimeMs)
      ? { size: stat.size, mtimeMs: stat.mtimeMs }
      : null,
    // Plain number/boolean only — never the facts table itself (structured-clone cost; see the
    // pricingRows comment just below for the same reasoning applied to the pricing catalog).
    factsWindow: Math.max(0, Number(factsWindow) || 0),
    context1m: !!context1m,
    // NOT the whole catalog. worker.postMessage() structured-clones the payload ON THE MAIN THREAD,
    // and the pricing catalog is large — cloned once per session per broadcast tick
    // (across many sessions). A live profile attributed seconds of main-loop time across multiple
    // calls to `readPool:postMessage:computeSessionTokenUsage`, a probe that wraps ONLY the
    // postMessage — the clone, not the work. The consumer wants the first row matching this
    // (model, provider), so narrow here: narrowPricingRows shares the predicate with
    // _ratesFromPricingRows and preserves order, so the rates it resolves are identical.
    pricingRows: S.narrowPricingRowsForPayload(pricingRows, model, agentType),
    codexThreadId: agentType === 'codex' ? (s._claudeSessionId || s._providerResumeId || null) : null,
  };
  // Capture the pool error here (its own frame) and publish it as the no-record detail.
  let seedFailDetail = '';
  const promise = scheduleRecent._offthreadRead({
    breaker: S._tokenSeedBreaker,
    op: 'computeSessionTokenUsage',
    payload,
    timeoutMs: Math.max(2000, Number(process.env.CTM_TOKEN_SEED_TIMEOUT_MS) || 20000),
    requestClass: S.CTM_READPOOL_INTERACTIVE_LANE_ENABLED
      && S.codexRolloutHistory._sessionHasFocusedViewer(s, s.id)
      ? 'interactive'
      : undefined,
    onSuccess: (res) => res,
    // Failure fallback = skip this tick: s._tokenSeedTried stays false so a later broadcast
    // retries. NEVER fall back to computing the cold read on main.
    onFail: (err) => {
      seedFailDetail = String((err && (err.code || err.message)) || '').slice(0, 200);
      return null;
    },
  })
    .then((res) => {
      if (!res) {
        _markTokenNoRecordReason(S.sessions.get(s.id) || s, 'seed-failed', seedFailDetail);
        return;
      }
      if (res.cacheEntry) S._primeTokenUsageCache(path, res.cacheEntry);
      const summary = res.summary;
      const shaped = summary ? _shapeTokenSummary(summary) : null;
      if (!shaped) {
        _markTokenNoRecordReason(S.sessions.get(s.id) || s, 'seed-null-summary');
        return;
      }
      const fileSig = _tokenFileSignature(path, { stat });
      const live = S.sessions.get(s.id) || s;
      live._tokenSeedTried = true;
      _recordRuntimeTokenSummaryForSession(live, agentType, shaped, fileSig);
      const previous = live._lastTokenSummary || null;
      _rememberTokenSummary(live, shaped, fileSig);
      // The worker response is the materialization point for this transcript signature. Clear the
      // heartbeat projection that may still hold the prior signature and make lightweight session
      // metadata agree with the same stat. _tokenSummaryRevision invalidates the whole-payload memo;
      // deleting it as well guarantees the event-driven broadcast cannot reuse an object built in
      // the same millisecond before the revision changed.
      S._heartbeatTokenMemo.delete(live.id);
      delete live._lightPayloadMemo;
      if (stat && Number.isFinite(stat.size) && Number.isFinite(stat.mtimeMs)) {
        const freshStat = {
          size: Math.max(0, Number(stat.size) || 0),
          mtimeMs: Math.max(0, Number(stat.mtimeMs) || 0),
        };
        live._fileInfoPayloadCache = {
          at: Date.now(),
          value: {
            filePath: path,
            fileSize: freshStat.size,
            modifiedAt: new Date(freshStat.mtimeMs).toISOString(),
            _stat: freshStat,
          },
        };
      }
      if (!_sameTokenSummarySignature(previous, shaped)) heartbeatToken.broadcastSessionList(false, { reason: 'token-summary' });
    })
    .catch((err) => {
      wsOutbound.recordSessionDiagnostic(s.id, 'token-seed-offthread-failed', {
        error: err && err.message ? err.message : String(err || ''),
        agentType,
      });
    })
    .finally(() => {
      S._tokenSeedInFlight.delete(path);
    });
  S._tokenSeedInFlight.set(path, promise);
}

// Token-usage summary for the model chip. Kill switches:
//   CTM_RUNTIME_TRUTH_STRICT_FILESIG=0 restores legacy fail-open matching.
//   CTM_TOKEN_STALE_DIAGNOSTIC=0 disables the token-truth-stale detector
//   (46-heartbeat-token.js _checkTokenTruthStale; CTM_TOKEN_STALE_DIAGNOSTIC_MS tunes its threshold).
// Claude/Codex are computed live + exact
// from their transcript (cheap: lib/session-token-usage.js caches by file
// size+mtime, so an unchanged file is just a statSync). Other providers fall back
// to the estimate stored at conversation-parse time. The frequent lightweight
// broadcast serves an in-memory cache (seeded once) to avoid per-broadcast fs/DB
// work. Returns a compact, client-ready object or null. Never throws.
function _sessionTokenSummary(s, agentType, jsonlPath, opts = {}) {
  try {
    // Request-zone payloads publish only state already present in memory. Cold
    // token truth/estimate reads are warmed by the heartbeat/read-pool paths.
    if (opts.requestSafe) {
      // This fires on nearly every broadcast, so it may only ever name ITSELF —
      // never overwrite a more specific reason left by the real seed/record path.
      if (agentType === 'claude' || agentType === 'codex') _markTokenNoRecordReason(s, 'request-safe-serve');
      // The request-safe serve is decorated exactly like the heartbeat serve, so the badge cannot flap.
      return heartbeatToken._decorateTokenStale(s, S._dshContextTruth.badgeForSession(s) || s._lastTokenSummary || s._lastRuntimeContextTruth || null, agentType);
    } // A dsh badge is the freshest record of its own ACP usage_update (the primed values below lag by up to one heartbeat tick)
    // Prefer the path the full payload already resolved (DB jsonl_path); fall back
    // to the live-linked one. This lets the cheap 3s heartbeat reuse a good path
    // even for restored sessions whose live s.jsonlPath isn't linked yet.
    const path = jsonlPath || s._tokenJsonlPath || '';
    const factsWindow = _sessionFactsWindow(s, s.model_id);
    // The session's own [1m] selection — Claude window rule (b)'s model-selected-1m term.
    // classifyClaudeSelection (not normalizeClaudeModelId, which refuses alias/policy
    // literals and would silently return context1m:false for e.g. 'sonnet[1m]'/'opusplan[1m]')
    // is the SAME parser the ledger itself uses to write the 'selected' observation
    // (lib/claude-model-truth.js:210) — it classifies concrete/alias/policy selections alike.
    const claudeSelectionCls = agentType === 'claude' ? S.classifyClaudeSelection(s.model_selected || '') : null;
    const context1m = !!(claudeSelectionCls && claudeSelectionCls.context1m);
    const fileBacked = !!(path && (agentType === 'claude' || agentType === 'codex'));
    const pricingRows = _sessionTokenPricingRows(opts.lightweight ? 'lightweight' : 'token-summary');
    if (opts.offThreadOnly && fileBacked) {
      _seedSessionTokenUsageOffThread(s, agentType, path, factsWindow, opts.stat, pricingRows, context1m);
      return s._lastTokenSummary || null;
    }
    // The model chip is secondary to keeping input/health/session-list broadcasts
    // responsive. `deferColdStartTokenSeed` is gated on "not yet seeded" (not storm state — see
    // the call site), so an unseeded session NEVER pays the cold fs.openSync+readSync of the
    // whole transcript on main: kick exactly one off-thread seed (deduped per jsonlPath) and
    // serve the stale/null summary until it resolves and the next broadcast picks it up.
    if (opts.lightweight && opts.deferColdStartTokenSeed) {
      if (s._lastRuntimeContextTruth && (Date.now() - (s._lastRuntimeContextTruthFetchedAt || 0)) < 1000) {
        return _rememberTokenSummary(s, s._lastRuntimeContextTruth, s._lastTokenSummaryFileSig || '');
      }
      // Only the file-backed (claude/codex) cold read is the storm risk; memda's seed-once is a
      // cheap in-memory lookup (_memdaTokenSummary), so let it fall through to the normal path
      // below instead of stalling its first badge on an off-thread round-trip.
      if (fileBacked) {
        _seedSessionTokenUsageOffThread(s, agentType, path, factsWindow, opts.stat, pricingRows, context1m);
        if (s._lastTokenSummary) return s._lastTokenSummary;
        return null;
      }
    }
    const fileSig = (fileBacked && !(opts.lightweight && opts.deferColdStartTokenSeed))
      ? _tokenFileSignature(path, opts)
      : '';
    const runtimeTruth = _tokenSummaryFromRuntimeTruth(s, opts);
    // CTM_RUNTIME_TRUTH_STRICT_FILESIG=0 restores the legacy fail-open behavior.
    const strictRuntimeTruthFileSig = process.env.CTM_RUNTIME_TRUTH_STRICT_FILESIG !== '0';
    const runtimeTruthMatchesFile = S.runtimeContextTruth.runtimeTruthMatchesFile(runtimeTruth, {
      fileBacked,
      fileSig,
      strictFileSig: strictRuntimeTruthFileSig,
    });
    // The old `token-freeze` detector stood HERE, after both primary serve paths had already
    // returned, so on a Claude/Codex session it could not fire. The token-truth-stale detector replaces it, on every exit of
    // _heartbeatTokenSummaryMemoized (46-heartbeat-token.js).
    const runtimeTruthNeedsEnrichment = S.shouldEnrichFileBackedTokenSummary(runtimeTruth, fileBacked);
    if (runtimeTruthMatchesFile && !runtimeTruthNeedsEnrichment) {
      return _rememberTokenSummary(s, runtimeTruth, fileSig);
    }

    // Lightweight (full session-list broadcast) fires on nearly every state change
    // and is engineered to be cheap. Serve the in-memory summary the 3s heartbeat
    // keeps fresh for live sessions; seed it ONCE per process for idle/restored
    // sessions (one file read or DB estimate), then ride the cache until the
    // caller's cheap DB/file metadata signature changes. This is what makes
    // /compact visible immediately instead of pinning a stale pre-compact ctx%.
    if (opts.lightweight) {
      if (opts.deferColdStartTokenSeed && s._lastTokenSummary) return s._lastTokenSummary;
      const cachedNeedsEnrichment = S.shouldEnrichFileBackedTokenSummary(s._lastTokenSummary, fileBacked);
      if (s._lastTokenSummary && (!fileBacked || !fileSig || s._lastTokenSummaryFileSig === fileSig) && !cachedNeedsEnrichment) return s._lastTokenSummary;
      if (!s._tokenSeedTried) {
        s._tokenSeedTried = true;
        let seeded = null;
        if (agentType === 'memda') seeded = _memdaTokenSummary(s, factsWindow, opts);
        if (path && (agentType === 'claude' || agentType === 'codex')) {
          if (agentType === 'claude' && S.CTM_TOKEN_SEED_OFFLOAD && _claudeMainScanTooLarge(path, opts.stat)) {
            _seedSessionTokenUsageOffThread(s, agentType, path, factsWindow, opts.stat, pricingRows, context1m);
          } else {
            const sum = S.computeSessionTokenUsage({ provider: agentType, jsonlPath: path, model: s.model_id, stat: opts.stat, factsWindow, context1m, pricingRows, codexThreadId: agentType === 'codex' ? (s._claudeSessionId || s._providerResumeId || null) : null });
            if (sum) {
              seeded = _shapeTokenSummary(sum);
              _recordRuntimeTokenSummaryForSession(s, agentType, seeded, fileSig);
              _scheduleCodexFullScanRecovery(s, agentType, path, factsWindow, opts.stat, fileSig, seeded, pricingRows);
            }
          }
        }
        if (!seeded) {
          seeded = _tokenSummaryFromDb(s);
          if (seeded) return _rememberTokenSummary(s, seeded, '', { clearFileSig: fileBacked });
        }
        if (seeded) return _rememberTokenSummary(s, seeded, fileSig);
      } else if (fileBacked && fileSig && (s._lastTokenSummaryFileSig !== fileSig || cachedNeedsEnrichment || runtimeTruthNeedsEnrichment)) {
        // A Claude append larger than CTM_TOKEN_SCAN_MAIN_MAX since the cached
        // offset would block main with a multi-hundred-KB read+regex scan — route it off-thread
        // instead (never on main) and serve the stale value until it resolves.
        if (agentType === 'claude' && S.CTM_TOKEN_SEED_OFFLOAD && _claudeAppendExceedsMainBound(path, opts.stat)) {
          _seedSessionTokenUsageOffThread(s, agentType, path, factsWindow, opts.stat, pricingRows, context1m);
        } else {
          const sum = S.computeSessionTokenUsage({ provider: agentType, jsonlPath: path, model: s.model_id, stat: opts.stat, factsWindow, context1m, pricingRows, codexThreadId: agentType === 'codex' ? (s._claudeSessionId || s._providerResumeId || null) : null });
          if (sum) {
            const shaped = _shapeTokenSummary(sum);
            _recordRuntimeTokenSummaryForSession(s, agentType, shaped, fileSig);
            _scheduleCodexFullScanRecovery(s, agentType, path, factsWindow, opts.stat, fileSig, shaped, pricingRows);
            return _rememberTokenSummary(s, shaped, fileSig);
          }
        }
      }
      return (runtimeTruthMatchesFile ? runtimeTruth : null) || s._lastTokenSummary || null;
    }

    if (agentType === 'memda') {
      const shaped = _memdaTokenSummary(s, factsWindow, opts);
      if (shaped) return shaped;
      if (!opts.fileOnly) {
        const fallback = _tokenSummaryFromDb(s);
        if (fallback) return _rememberTokenSummary(s, fallback, fileSig);
      }
      return s._lastTokenSummary || null;
    }

    if (path && (agentType === 'claude' || agentType === 'codex')) {
      if (agentType === 'claude' && S.CTM_TOKEN_SEED_OFFLOAD && _claudeMainScanTooLarge(path, opts.stat)) {
        _seedSessionTokenUsageOffThread(s, agentType, path, factsWindow, opts.stat, pricingRows, context1m);
      } else {
        const sum = S.computeSessionTokenUsage({ provider: agentType, jsonlPath: path, model: s.model_id, stat: opts.stat, factsWindow, context1m, pricingRows, codexThreadId: agentType === 'codex' ? (s._claudeSessionId || s._providerResumeId || null) : null });
        if (sum) {
          const shaped = _shapeTokenSummary(sum);
          _recordRuntimeTokenSummaryForSession(s, agentType, shaped, fileSig);
          _scheduleCodexFullScanRecovery(s, agentType, path, factsWindow, opts.stat, fileSig, shaped, pricingRows);
          return _rememberTokenSummary(s, shaped, fileSig);
        }
      }
    }
    if (runtimeTruthMatchesFile) return _rememberTokenSummary(s, runtimeTruth, fileSig);
    // The 3s heartbeat passes fileOnly to avoid a per-session DB read every tick;
    // the stored-estimate fallback rides the (debounced) full session-list payload.
    if (!opts.fileOnly) {
      const shaped = _tokenSummaryFromDb(s);
      if (shaped) return _rememberTokenSummary(s, shaped, '', { clearFileSig: fileBacked });
    }
  } catch (err) {
    // Name the throwing branch (the whole body is one try). The prior value is still
    // returned below: a stale badge beats a blank one.
    _markTokenNoRecordReason(s, 'summary-threw', err && err.message ? err.message : String(err || ''));
  }
  // Couldn't recompute this tick — reuse the last good value rather than wiping
  // the chip badge (tokens only grow; a stale value beats a blank).
  return s._lastTokenSummary || null;
}

// Mirror of formatTokens for the stored-estimate fallback (avoids re-importing).
function _formatTokensCompact(n) {
  const v = Math.max(0, Math.round(Number(n) || 0));
  if (v < 1000) return String(v);
  if (v < 1_000_000) { const k = v / 1000; return (k < 10 ? k.toFixed(1) : Math.round(k)) + 'k'; }
  const m = v / 1_000_000; return (m < 10 ? m.toFixed(1) : Math.round(m)) + 'M';
}
exports._modelFactsWindowValue = _modelFactsWindowValue;
exports._indexModelFacts = _indexModelFacts;
exports._indexBrainModelFacts = _indexBrainModelFacts;
exports._scheduleModelFactsRefresh = _scheduleModelFactsRefresh;
exports._sessionFactsWindow = _sessionFactsWindow;
exports._indexModelPricingRows = _indexModelPricingRows;
exports._indexBrainModelPricingRows = _indexBrainModelPricingRows;
exports._scheduleModelPricingRefresh = _scheduleModelPricingRefresh;
exports._sessionTokenPricingRows = _sessionTokenPricingRows;
exports._tokenPct = _tokenPct;
exports._tokenCtxPct = _tokenCtxPct;
exports._tokenPctLeftFromUsed = _tokenPctLeftFromUsed;
exports._shapeTokenSummary = _shapeTokenSummary;
exports._shapeMemdaTokenSummary = _shapeMemdaTokenSummary;
exports._memdaTokenCacheEntry = _memdaTokenCacheEntry;
exports._sameTokenSummarySignature = _sameTokenSummarySignature;
exports._scheduleMemdaTokenSummaryRefresh = _scheduleMemdaTokenSummaryRefresh;
exports._memdaTokenSummary = _memdaTokenSummary;
exports._tokenSummaryFromDb = _tokenSummaryFromDb;
exports._shapeRuntimeContextTruth = _shapeRuntimeContextTruth;
exports._tokenSummaryFromRuntimeTruth = _tokenSummaryFromRuntimeTruth;
exports._markTokenNoRecordReason = _markTokenNoRecordReason;
exports._clearTokenNoRecordReason = _clearTokenNoRecordReason;
exports._recordRuntimeTokenSummaryForSession = _recordRuntimeTokenSummaryForSession;
exports._recordMemdaUsageSnapshotRuntimeTruth = _recordMemdaUsageSnapshotRuntimeTruth;
exports._scheduleCodexFullScanRecovery = _scheduleCodexFullScanRecovery;
exports._tokenFileSignature = _tokenFileSignature;
exports._rememberTokenSummary = _rememberTokenSummary;
exports._claudeAppendExceedsMainBound = _claudeAppendExceedsMainBound;
exports._claudeMainScanTooLarge = _claudeMainScanTooLarge;
exports._seedSessionTokenUsageOffThread = _seedSessionTokenUsageOffThread;
exports._sessionTokenSummary = _sessionTokenSummary;
exports._formatTokensCompact = _formatTokensCompact;
