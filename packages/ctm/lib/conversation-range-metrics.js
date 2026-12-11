'use strict';

const MAX_SESSION_SNAPSHOTS = 256;

const counters = {
  appendResetViolation: 0,
  authoritativePageMissingRowUuid: 0,
  silentSliceAttempt: 0,
  summarySpanCollision: 0,
  snapshotHwmMismatch: 0,
};
const rangeResetByReason = new Map();
const coverageProofRejectByCause = new Map();
const anchorRestoreByOutcome = new Map();
const pageStats = {
  count: 0,
  sourceRows: 0,
  visibleRecords: 0,
  bytes: 0,
  latencyMs: 0,
  totalMs: 0,
  queueMs: 0,
  queryMs: 0,
  renderMs: 0,
  maxSourceRows: 0,
  maxVisibleRecords: 0,
  maxBytes: 0,
  maxLatencyMs: 0,
  maxTotalMs: 0,
  maxQueueMs: 0,
  maxQueryMs: 0,
  maxRenderMs: 0,
};
const lastPageBySession = new Map();

function _increment(map, keyValue, amount = 1) {
  const key = String(keyValue || 'unknown').trim() || 'unknown';
  map.set(key, Math.max(0, Number(map.get(key) || 0)) + Math.max(0, Number(amount) || 0));
}

function _bounded(value) {
  return Math.max(0, Number(value) || 0);
}

function recordAuthoritativePage(input = {}) {
  const sessionId = String(input.sessionId || '').trim();
  const sourceRows = _bounded(input.sourceRowCount);
  const visibleRecords = _bounded(input.visibleRecordCount);
  const bytes = _bounded(input.bytes);
  const latencyMs = _bounded(input.latencyMs);
  const totalMs = _bounded(input.totalMs);
  const queueMs = _bounded(input.queueMs);
  const queryMs = _bounded(input.queryMs);
  const renderMs = _bounded(input.renderMs);
  pageStats.count += 1;
  pageStats.sourceRows += sourceRows;
  pageStats.visibleRecords += visibleRecords;
  pageStats.bytes += bytes;
  pageStats.latencyMs += latencyMs;
  pageStats.totalMs += totalMs;
  pageStats.queueMs += queueMs;
  pageStats.queryMs += queryMs;
  pageStats.renderMs += renderMs;
  pageStats.maxSourceRows = Math.max(pageStats.maxSourceRows, sourceRows);
  pageStats.maxVisibleRecords = Math.max(pageStats.maxVisibleRecords, visibleRecords);
  pageStats.maxBytes = Math.max(pageStats.maxBytes, bytes);
  pageStats.maxLatencyMs = Math.max(pageStats.maxLatencyMs, latencyMs);
  pageStats.maxTotalMs = Math.max(pageStats.maxTotalMs, totalMs);
  pageStats.maxQueueMs = Math.max(pageStats.maxQueueMs, queueMs);
  pageStats.maxQueryMs = Math.max(pageStats.maxQueryMs, queryMs);
  pageStats.maxRenderMs = Math.max(pageStats.maxRenderMs, renderMs);
  counters.authoritativePageMissingRowUuid += _bounded(input.missingRowUuidCount);
  counters.summarySpanCollision += _bounded(input.summarySpanCollisionCount);
  counters.snapshotHwmMismatch += _bounded(input.snapshotHwmMismatchCount);
  if (input.proofValid === false) _increment(coverageProofRejectByCause, input.proofCause);

  if (sessionId) {
    lastPageBySession.delete(sessionId);
    lastPageBySession.set(sessionId, {
      status: String(input.status || 'unknown'),
      contentEpoch: _bounded(input.contentEpoch),
      rangeEpoch: _bounded(input.rangeEpoch),
      sourceRowCount: sourceRows,
      visibleRecordCount: visibleRecords,
      bytes,
      latencyMs,
      totalMs,
      queueMs,
      queryMs,
      renderMs,
      requestId: Math.max(0, Math.trunc(Number(input.requestId) || 0)),
      proofValid: input.proofValid === true,
      lowerBound: input.lowerBound || null,
      upperBound: input.upperBound || null,
      gapCount: _bounded(input.gapCount),
      gaps: Array.isArray(input.gaps) ? input.gaps.map(gap => ({
        reason: String(gap?.reason || ''),
        lowerBound: gap?.lowerBound || null,
        upperBound: gap?.upperBound || null,
      })) : [],
      observedAt: new Date().toISOString(),
    });
    while (lastPageBySession.size > MAX_SESSION_SNAPSHOTS) {
      lastPageBySession.delete(lastPageBySession.keys().next().value);
    }
  }
}

function recordRangeReset(reason) {
  _increment(rangeResetByReason, reason);
}

function recordAppendResetViolation() {
  counters.appendResetViolation += 1;
}

function recordSilentSliceAttempt() {
  counters.silentSliceAttempt += 1;
}

function recordCoverageProofReject(cause) {
  _increment(coverageProofRejectByCause, cause);
}

function recordAnchorRestore(outcome) {
  _increment(anchorRestoreByOutcome, outcome);
}

function snapshot(sessionIdValue = '') {
  const sessionId = String(sessionIdValue || '').trim();
  return {
    conversation_range_reset_total: Object.fromEntries(rangeResetByReason),
    conversation_append_reset_violation_total: counters.appendResetViolation,
    conversation_authoritative_page_missing_row_uuid_total: counters.authoritativePageMissingRowUuid,
    conversation_coverage_proof_reject_total: Object.fromEntries(coverageProofRejectByCause),
    conversation_silent_slice_attempt_total: counters.silentSliceAttempt,
    conversation_summary_span_collision_total: counters.summarySpanCollision,
    conversation_snapshot_hwm_mismatch_total: counters.snapshotHwmMismatch,
    conversation_page_source_rows: {
      count: pageStats.count,
      total: pageStats.sourceRows,
      max: pageStats.maxSourceRows,
    },
    conversation_page_visible_records: {
      count: pageStats.count,
      total: pageStats.visibleRecords,
      max: pageStats.maxVisibleRecords,
    },
    conversation_page_bytes: {
      count: pageStats.count,
      total: pageStats.bytes,
      max: pageStats.maxBytes,
    },
    conversation_page_latency_ms: {
      count: pageStats.count,
      total: pageStats.latencyMs,
      max: pageStats.maxLatencyMs,
    },
    conversation_page_total_ms: {
      count: pageStats.count,
      total: pageStats.totalMs,
      max: pageStats.maxTotalMs,
    },
    conversation_page_queue_ms: {
      count: pageStats.count,
      total: pageStats.queueMs,
      max: pageStats.maxQueueMs,
    },
    conversation_page_query_ms: {
      count: pageStats.count,
      total: pageStats.queryMs,
      max: pageStats.maxQueryMs,
    },
    conversation_page_render_ms: {
      count: pageStats.count,
      total: pageStats.renderMs,
      max: pageStats.maxRenderMs,
    },
    conversation_anchor_restore_total: Object.fromEntries(anchorRestoreByOutcome),
    lastProvidedPage: sessionId ? (lastPageBySession.get(sessionId) || null) : null,
  };
}

function resetForTests() {
  for (const key of Object.keys(counters)) counters[key] = 0;
  for (const key of Object.keys(pageStats)) pageStats[key] = 0;
  rangeResetByReason.clear();
  coverageProofRejectByCause.clear();
  anchorRestoreByOutcome.clear();
  lastPageBySession.clear();
}

module.exports = {
  recordAnchorRestore,
  recordAppendResetViolation,
  recordAuthoritativePage,
  recordCoverageProofReject,
  recordRangeReset,
  recordSilentSliceAttempt,
  resetForTests,
  snapshot,
};
