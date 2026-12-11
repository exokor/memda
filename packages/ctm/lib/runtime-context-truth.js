'use strict';

const crypto = require('crypto');
const {
  cleanString,
  cleanNumber,
  normalizeAdapter,
} = require('./runtime-contract');
const { dispatchOwnerMutation } = require('./owner-mutation-disposition');
const { formatTokens } = require('./session-token-usage');

function _hash(value) {
  return crypto.createHash('sha1').update(String(value || '')).digest('hex').slice(0, 16);
}

function _metadata(input = {}) {
  return input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
    ? { ...input.metadata }
    : {};
}

function _clampPct(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null;
}

function _ctxPct(ctx, window, suppressPct) {
  const w = Number(window) || 0;
  if (suppressPct || w <= 0) return null;
  return Math.round((Math.min(Math.max(0, Number(ctx) || 0), w) / w) * 100);
}

function _pctLeftFromUsed(ctxPct) {
  return Number.isFinite(Number(ctxPct))
    ? Math.max(0, Math.min(100, 100 - Math.round(Number(ctxPct))))
    : null;
}

function _publicTokenSummary(payload = {}) {
  const total = Math.max(0, Math.round(Number(
    payload.cumulativeTotal ?? payload.cumulative_total ?? payload.totalTokens ?? payload.total_tokens ?? payload.total ?? 0
  ) || 0));
  const ctx = Math.max(0, Math.round(Number(payload.contextTokens ?? payload.context_tokens ?? payload.ctx ?? 0) || 0));
  const window = Math.max(0, Math.round(Number(payload.contextWindow ?? payload.context_window ?? payload.ctxWindow ?? payload.window ?? 0) || 0));
  const breakdown = payload.breakdown && typeof payload.breakdown === 'object' && !Array.isArray(payload.breakdown)
    ? payload.breakdown
    : null;
  const diagnostics = payload.diagnostics && typeof payload.diagnostics === 'object' && !Array.isArray(payload.diagnostics)
    ? payload.diagnostics
    : null;
  const rawCost = payload.costUsd ?? payload.cost_usd ?? payload.cost;
  const cost = rawCost == null ? null : Number(rawCost);
  const costSource = cleanString(payload.costSource || payload.cost_source || '', 80);
  const costFormula = cleanString(payload.costFormula || payload.cost_formula || '', 500);
  const fidelity = cleanString(payload.fidelity || (payload.exact === false ? 'estimate' : 'native'), 40) || 'native';
  const suppressPct = !!(payload.suppressPct || payload.suppress_pct || fidelity === 'estimate');
  const ctxPct = suppressPct
    ? null
    : (_clampPct(payload.ctxPct ?? payload.ctx_pct) ?? _ctxPct(ctx, window, false));
  const pctLeftNative = _clampPct(payload.pctLeftNative ?? payload.pct_left_native) ?? _pctLeftFromUsed(ctxPct);
  const cumulativeLabel = cleanString(
    payload.cumulativeLabel || payload.cumulative_label || payload.totalLabel || payload.total_label || formatTokens(total),
    40
  );
  const contextLabel = cleanString(payload.contextLabel || payload.context_label || formatTokens(ctx), 40);
  const headline = cleanString(payload.headline || 'context', 40) || 'context';
  const label = cleanString(payload.label || (headline === 'total' ? cumulativeLabel : contextLabel), 40);
  return {
    total,
    cumulativeTotal: total,
    cumulativeLabel,
    totalLabel: cumulativeLabel,
    label,
    ctx,
    ctxWindow: window,
    window,
    ctxPct,
    pctLeftNative,
    exact: payload.exact !== false,
    contextLabel,
    headline,
    fidelity,
    windowSource: cleanString(payload.windowSource || payload.window_source || '', 80) || null,
    suppressPct,
    compactBoundary: payload.compactBoundary || payload.compact_boundary || null,
    autoCompact: Math.max(0, Math.round(Number(payload.autoCompact || payload.auto_compact || 0) || 0)),
    source: cleanString(payload.source || 'runtime-event', 120),
    provider: cleanString(payload.provider || '', 80),
    model: cleanString(payload.model || payload.model_id || '', 200),
    // ctm_runtime_events keeps no payload JSON: a Codex row's `model` column IS the served model (server.js writes it so).
    servedModel: cleanString(payload.servedModel || payload.served_model || (String(payload.provider || payload.adapter || '').toLowerCase() === 'codex' ? (payload.model || payload.model_id) : '') || '', 200) || null,
    compacted: !!payload.compacted,
    compact_boundary_id: cleanString(payload.compactBoundaryId || payload.compact_boundary_id || '', 200),
    created_at_ms: cleanNumber(payload.createdAtMs || payload.created_at_ms, Date.now()),
    breakdown,
    costUsd: Number.isFinite(cost) && cost >= 0 ? cost : null,
    cost: Number.isFinite(cost) && cost >= 0 ? cost : null,
    costSource: costSource || null,
    costFormula: costFormula || null,
    diagnostics,
  };
}

function buildRuntimeTokenUsagePayload(input = {}) {
  return _publicTokenSummary({
    totalTokens: input.totalTokens ?? input.total_tokens ?? input.total,
    cumulativeTotal: input.cumulativeTotal ?? input.cumulative_total,
    contextTokens: input.contextTokens ?? input.context_tokens ?? input.ctx,
    contextWindow: input.contextWindow ?? input.context_window ?? input.ctxWindow ?? input.window,
    exact: input.exact,
    label: input.label,
    contextLabel: input.contextLabel || input.context_label,
    cumulativeLabel: input.cumulativeLabel || input.cumulative_label,
    totalLabel: input.totalLabel || input.total_label,
    headline: input.headline,
    pctLeftNative: input.pctLeftNative ?? input.pct_left_native,
    fidelity: input.fidelity,
    windowSource: input.windowSource || input.window_source,
    suppressPct: input.suppressPct ?? input.suppress_pct,
    compactBoundary: input.compactBoundary || input.compact_boundary,
    autoCompact: input.autoCompact ?? input.auto_compact,
    source: input.source || 'provider-token-usage',
    provider: input.provider || input.adapter,
    model: input.model || input.model_id,
    servedModel: input.servedModel || input.served_model,
    breakdown: input.breakdown,
    costUsd: input.costUsd ?? input.cost_usd ?? input.cost,
    costSource: input.costSource || input.cost_source,
    costFormula: input.costFormula || input.cost_formula,
    diagnostics: input.diagnostics,
    compacted: input.compacted,
    compactBoundaryId: input.compactBoundaryId || input.compact_boundary_id,
    createdAtMs: input.createdAtMs || input.created_at_ms,
  });
}

function recordRuntimeTokenUsage(db, input = {}) {
  if (!db || typeof db.appendRuntimeEvent !== 'function') return null;
  const ctmSessionId = cleanString(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id || '', 160);
  if (!ctmSessionId) return null;
  const turnId = cleanString(input.turnId || input.turn_id || '', 200);
  const agentSessionId = cleanString(input.agentSessionId || input.agent_session_id || '', 200);
  const createdAtMs = cleanNumber(input.createdAtMs || input.created_at_ms, Date.now());
  const payload = buildRuntimeTokenUsagePayload({ ...input, createdAtMs });
  const event = dispatchOwnerMutation(db, 'appendRuntimeEvent', [{
    eventId: input.eventId || input.event_id || `evt:tokens:${ctmSessionId}:${turnId || 'session'}:${_hash(JSON.stringify(payload))}`,
    idempotencyKey: input.idempotencyKey || input.idempotency_key || `runtime-tokens:${ctmSessionId}:${turnId || 'session'}:${payload.created_at_ms}:${payload.ctx}:${payload.total}:${payload.label || ''}`,
    ctmSessionId,
    agentSessionId,
    turnId,
    adapter: normalizeAdapter(input.adapter || input.provider || ''),
    type: 'context_token_usage',
    payload,
    createdAtMs,
  }], 'runtime-token-event');
  if (turnId && typeof db.upsertRuntimeTurn === 'function') {
    const existing = typeof db.getRuntimeTurn === 'function' ? db.getRuntimeTurn(ctmSessionId, turnId) : null;
    dispatchOwnerMutation(db, 'upsertRuntimeTurn', [{
      ctmSessionId,
      agentSessionId,
      turnId,
      status: existing?.status || 'open',
      openedAtMs: existing?.openedAtMs || createdAtMs,
      metadata: {
        ...((existing && existing.metadata) || {}),
        tokenUsage: payload,
      },
    }], 'runtime-token-turn');
  }
  return { payload, event };
}

function buildCompactBoundaryPayload(input = {}) {
  const createdAtMs = cleanNumber(input.createdAtMs || input.created_at_ms, Date.now());
  const boundaryId = cleanString(input.compactBoundaryId || input.compact_boundary_id || input.boundaryId || input.boundary_id || '', 200)
    || `compact:${cleanString(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id || 'unknown', 160)}:${_hash([
      input.turnId || input.turn_id || '',
      input.preTokens || input.pre_tokens || 0,
      input.postTokens || input.post_tokens || 0,
      createdAtMs,
    ].join(':'))}`;
  return {
    compact_boundary_id: boundaryId,
    trigger: cleanString(input.trigger || 'manual', 80),
    pre_tokens: Math.max(0, Math.round(Number(input.preTokens || input.pre_tokens || 0) || 0)),
    post_tokens: Math.max(0, Math.round(Number(input.postTokens || input.post_tokens || 0) || 0)),
    context_window: Math.max(0, Math.round(Number(input.contextWindow || input.context_window || input.ctxWindow || 0) || 0)),
    provider: cleanString(input.provider || input.adapter || '', 80),
    model: cleanString(input.model || input.model_id || '', 200),
    source: cleanString(input.source || 'provider-compact-boundary', 120),
    created_at_ms: createdAtMs,
    metadata: _metadata(input),
  };
}

// In-process observers of a RECORDED compaction: lib/program/park.js learns that a lane's
// `/compact` landed from the same main-thread write that appends the `context_compacted` row, so no
// read-pool op is needed. A listener can never fail the write: each one is isolated and REPORTed.
const _compactListeners = new Set();
function onCompactBoundary(listener) {
  if (typeof listener !== 'function') return () => {};
  _compactListeners.add(listener);
  return () => _compactListeners.delete(listener);
}
function _notifyCompactBoundary(ctmSessionId, payload) {
  for (const listener of _compactListeners) {
    try {
      listener({
        ctmSessionId,
        at: payload.created_at_ms,
        postTokens: payload.post_tokens,
        preTokens: payload.pre_tokens,
        trigger: payload.trigger,
      });
    } catch (error) {
      // REPORT: an observer bug never fails the recorded compaction.
      console.error('[runtime-context-truth] compact-boundary listener failed:', (error && error.message) || error);
    }
  }
}

function recordRuntimeCompactBoundary(db, input = {}) {
  if (!db || typeof db.appendRuntimeEvent !== 'function') return null;
  const ctmSessionId = cleanString(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id || '', 160);
  if (!ctmSessionId) return null;
  const turnId = cleanString(input.turnId || input.turn_id || '', 200);
  const agentSessionId = cleanString(input.agentSessionId || input.agent_session_id || '', 200);
  const payload = buildCompactBoundaryPayload({ ...input, ctmSessionId });
  const event = dispatchOwnerMutation(db, 'appendRuntimeEvent', [{
    eventId: input.eventId || input.event_id || `evt:compact:${payload.compact_boundary_id}`,
    idempotencyKey: input.idempotencyKey || input.idempotency_key || `runtime-compact:${payload.compact_boundary_id}`,
    ctmSessionId,
    agentSessionId,
    turnId,
    adapter: normalizeAdapter(input.adapter || input.provider || ''),
    type: 'context_compacted',
    payload,
    createdAtMs: payload.created_at_ms,
  }], 'runtime-compact-event');
  if (turnId && typeof db.upsertRuntimeTurn === 'function') {
    const existing = typeof db.getRuntimeTurn === 'function' ? db.getRuntimeTurn(ctmSessionId, turnId) : null;
    dispatchOwnerMutation(db, 'upsertRuntimeTurn', [{
      ctmSessionId,
      agentSessionId,
      turnId,
      status: existing?.status || 'open',
      openedAtMs: existing?.openedAtMs || payload.created_at_ms,
      compactBoundary: payload,
    }], 'runtime-compact-turn');
  }
  _notifyCompactBoundary(ctmSessionId, payload);
  return { payload, event };
}

function runtimeTruthMatchesFile(runtimeTruth, opts = {}) {
  if (!runtimeTruth) return false;
  const fileBacked = !!opts.fileBacked;
  const fileSig = cleanString(opts.fileSig || '', 2000);
  if (!fileBacked || !fileSig) return true;
  const runtimeTruthFileSig = cleanString(runtimeTruth?.diagnostics?.fileSig || '', 2000);
  if (opts.strictFileSig === false) {
    return !runtimeTruthFileSig || runtimeTruthFileSig === fileSig;
  }
  return !!runtimeTruthFileSig && runtimeTruthFileSig === fileSig;
}

// The detector for a token
// summary that keeps being SERVED while the transcript on disk has moved on. It replaces the
// token-freeze detector, whose `openTurn` gate made it unreachable on every primary serve path. A
// served summary whose fileSig differs from the heartbeat-observed signature, continuously for
// longer than the threshold, is a diagnosable stall regardless of turn state. Pure: the caller
// passes everything, including the clock.
function shouldRecordTokenTruthStaleDiagnostic(opts = {}) {
  if (!opts.fileBacked || opts.alreadyReported) return false;
  const observedFileSig = cleanString(opts.observedFileSig || '', 2000);
  if (!observedFileSig) return false;
  // An EMPTY servedFileSig counts as a mismatch: "we have no idea what this summary was computed
  // from" is exactly the state that pins a stale chip.
  const servedFileSig = cleanString(opts.servedFileSig || '', 2000);
  if (servedFileSig === observedFileSig) return false;
  const mismatchSinceMs = Number(opts.mismatchSinceMs) || 0;
  if (!(mismatchSinceMs > 0)) return false;
  const nowMs = Number(opts.nowMs) || Date.now();
  const thresholdMs = Math.max(0, Number(opts.thresholdMs) || 0);
  return nowMs > mismatchSinceMs && (nowMs - mismatchSinceMs) > thresholdMs;
}

function latestContextTruth(db, ctmSessionId, opts = {}) {
  const sessionId = cleanString(ctmSessionId, 160);
  if (!sessionId || !db) return null;
  const turnId = cleanString(opts.turnId || opts.turn_id || '', 200);
  let latestToken = null;
  let latestCompact = null;
  if (typeof db.latestRuntimeEventOfTypes === 'function') {
    // Fast path: two O(1) indexed seeks for the latest token + latest compact event, instead of
    // fetching + JSON-parsing the oldest 1000 events per session per poll (the on-main freeze cost).
    latestToken = db.latestRuntimeEventOfTypes(sessionId, ['context_token_usage', 'token_usage'], { turnId });
    latestCompact = db.latestRuntimeEventOfTypes(sessionId, ['context_compacted', 'compact_boundary'], { turnId });
  } else if (typeof db.listRuntimeEvents === 'function') {
    // Fallback for an older db module / a test stub without the targeted accessor.
    const events = db.listRuntimeEvents(sessionId, { turnId, limit: 1000 });
    for (const event of events) {
      const type = event.type || event.event_type || '';
      if (type === 'context_token_usage' || type === 'token_usage') latestToken = event;
      if (type === 'context_compacted' || type === 'compact_boundary') latestCompact = event;
    }
  } else {
    return null;
  }
  if (!latestToken && !latestCompact) return null;
  const tokenPayload = latestToken && latestToken.payload || null;
  const compactPayload = latestCompact && latestCompact.payload || null;
  const tokenAt = latestToken ? Number(latestToken.createdAtMs || latestToken.created_at_ms || 0) || 0 : 0;
  const compactAt = latestCompact ? Number(latestCompact.createdAtMs || latestCompact.created_at_ms || compactPayload?.created_at_ms || 0) || 0 : 0;
  if (tokenPayload && tokenAt >= compactAt) {
    return {
      ..._publicTokenSummary({
        ...tokenPayload,
        created_at_ms: tokenPayload.createdAtMs || tokenPayload.created_at_ms || tokenAt,
      }),
      ctm_session_id: sessionId,
      turn_id: turnId,
      truth_source: 'runtime_token_usage',
    };
  }
  const postTokens = Math.max(0, Math.round(Number(compactPayload?.post_tokens ?? compactPayload?.postTokens ?? 0) || 0));
  const window = Math.max(
    0,
    Math.round(Number(compactPayload?.context_window ?? compactPayload?.contextWindow ?? tokenPayload?.ctxWindow ?? tokenPayload?.window ?? 0) || 0)
  );
  const total = Math.max(0, Math.round(Number(
    tokenPayload?.cumulativeTotal ?? tokenPayload?.cumulative_total ?? tokenPayload?.total ?? tokenPayload?.totalTokens ?? tokenPayload?.total_tokens ?? 0
  ) || 0));
  const ctxPct = _ctxPct(postTokens, window, false);
  const cumulativeLabel = formatTokens(total);
  const contextLabel = formatTokens(postTokens);
  const compactFileSig = cleanString(
    compactPayload?.metadata?.fileSig
      || compactPayload?.metadata?.file_sig
      || tokenPayload?.diagnostics?.fileSig
      || tokenPayload?.diagnostics?.file_sig
      || '',
    2000,
  );
  return {
    total,
    cumulativeTotal: total,
    cumulativeLabel,
    totalLabel: cumulativeLabel,
    label: contextLabel,
    ctx: postTokens,
    ctxWindow: window,
    window,
    ctxPct,
    pctLeftNative: _pctLeftFromUsed(ctxPct),
    exact: true,
    contextLabel,
    headline: 'context',
    fidelity: 'native',
    windowSource: 'compact-boundary',
    suppressPct: false,
    compactBoundary: {
      trigger: cleanString(compactPayload?.trigger || 'manual', 80),
      preTokens: Math.max(0, Math.round(Number(compactPayload?.pre_tokens ?? compactPayload?.preTokens ?? 0) || 0)),
      postTokens,
      source: cleanString(compactPayload?.source || 'runtime-compact-boundary', 120),
    },
    autoCompact: Math.max(0, Math.round(Number(compactPayload?.pre_tokens ?? compactPayload?.preTokens ?? 0) || 0)),
    source: cleanString(compactPayload?.source || 'runtime-compact-boundary', 120),
    truth_source: 'runtime_compact_boundary',
    provider: cleanString(compactPayload?.provider || tokenPayload?.provider || '', 80),
    model: cleanString(compactPayload?.model || tokenPayload?.model || '', 200),
    servedModel: cleanString(tokenPayload?.servedModel || '', 200) || null,
    compacted: true,
    compact_boundary_id: cleanString(compactPayload?.compact_boundary_id || '', 200),
    stale_precompact_token_usage: !!tokenPayload,
    created_at_ms: compactAt,
    ctm_session_id: sessionId,
    turn_id: turnId,
    breakdown: tokenPayload?.breakdown || null,
    diagnostics: {
      compacted: true,
      sourceEventId: latestCompact?.eventId || latestCompact?.event_id || '',
      ...(compactFileSig ? { fileSig: compactFileSig } : {}),
    },
  };
}

module.exports = {
  buildRuntimeTokenUsagePayload,
  buildCompactBoundaryPayload,
  recordRuntimeTokenUsage,
  recordRuntimeCompactBoundary,
  onCompactBoundary,
  runtimeTruthMatchesFile,
  shouldRecordTokenTruthStaleDiagnostic,
  latestContextTruth,
};
