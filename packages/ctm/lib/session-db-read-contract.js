'use strict';

const DEFAULT_TOLERANCE_BYTES = 64 * 1024;

function finiteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function classifyDbConversationFreshness(input = {}) {
  const rawToleranceBytes = Number(input.toleranceBytes);
  const toleranceBytes = Number.isFinite(rawToleranceBytes)
    ? Math.max(0, rawToleranceBytes)
    : DEFAULT_TOLERANCE_BYTES;
  const rowCount = finiteNumber(input.rowCount);
  const hasRows = input.hasRows !== false && rowCount !== 0;
  if (!hasRows) {
    const importedSize = finiteNumber(input.importedSize);
    const expectedSize = finiteNumber(input.expectedSize);
    return {
      fresh: false,
      state: 'missing_rows',
      cacheFresh: false,
      importedSize,
      expectedSize,
      lagBytes: Math.max(0, expectedSize - importedSize),
    };
  }

  const importedSize = finiteNumber(input.importedSize);
  const expectedSize = finiteNumber(input.expectedSize);
  const lagBytes = Math.max(0, expectedSize - importedSize);
  if (expectedSize > 0 && importedSize <= 0) {
    return { fresh: false, state: 'missing_import_watermark', cacheFresh: false, importedSize, expectedSize, lagBytes };
  }
  if (expectedSize > 0 && lagBytes > toleranceBytes) {
    return { fresh: false, state: 'catching_up', cacheFresh: false, importedSize, expectedSize, lagBytes };
  }
  if (expectedSize > 0 && lagBytes > 0) {
    return { fresh: true, state: 'within_tolerance', cacheFresh: true, importedSize, expectedSize, lagBytes };
  }
  return {
    fresh: true,
    state: expectedSize > 0 ? 'fresh' : 'db_only',
    cacheFresh: true,
    importedSize,
    expectedSize,
    lagBytes,
  };
}

function readinessReason(freshness, extra, explicit) {
  if (explicit && typeof explicit.reason === 'string' && explicit.reason) return explicit.reason;
  if (extra.partial === true) return 'partial_window';
  if (freshness.state === 'missing_rows' || freshness.state === 'db_cache_miss') return 'cache_miss';
  if (extra.stale === true || extra.catchingUp === true || freshness.fresh === false) return 'rows_behind';
  if (freshness.fresh === true) return 'complete';
  return 'unknown';
}

function freshnessResponseFields(freshness = {}, opts = {}) {
  const extra = opts.extra && typeof opts.extra === 'object' ? opts.extra : {};
  const fresh = freshness.fresh === true;
  const reason = readinessReason(freshness, extra, opts.readiness);
  const explicitRowCount = Number(opts.readiness?.rowCount ?? opts.rowCount);
  const rowCount = Number.isFinite(explicitRowCount) ? explicitRowCount : -1;
  const readiness = {
    ...(opts.readiness && typeof opts.readiness === 'object' ? opts.readiness : {}),
    reason,
    rowCount,
  };
  const importLagBytes = Number(
    opts.readiness?.importLagBytes ?? freshness.lagBytes ?? extra.dbLagBytes,
  );
  if (Number.isFinite(importLagBytes) && importLagBytes >= 0) readiness.importLagBytes = importLagBytes;
  const rowSourceId = String(opts.readiness?.rowSourceId || opts.rowSourceId || '').trim();
  if (rowSourceId) readiness.rowSourceId = rowSourceId;
  const derivedSettled = fresh
    && extra.catchingUp !== true
    && extra.stale !== true
    && extra.partial !== true
    && reason === 'complete';
  const out = {
    cacheFresh: fresh,
    freshness: freshness.state || (fresh ? 'fresh' : 'catching_up'),
    // Callers may conservatively force a response provisional, but they may
    // never override stale/partial readiness into a terminal claim.
    settled: opts.settled === false ? false : derivedSettled,
    readiness,
  };
  if (!fresh) {
    out.stale = true;
    out.partial = true;
    out.catchingUp = true;
  }
  if (Number.isFinite(Number(freshness.importedSize))) out.dbImportedBytes = Number(freshness.importedSize) || 0;
  if (Number.isFinite(Number(freshness.expectedSize))) out.dbExpectedBytes = Number(freshness.expectedSize) || 0;
  if (Number.isFinite(Number(freshness.lagBytes))) out.dbLagBytes = Number(freshness.lagBytes) || 0;
  if (Number.isFinite(Number(freshness.cursorLagBytes))) out.dbCursorLagBytes = Number(freshness.cursorLagBytes) || 0;
  if (Number.isFinite(Number(freshness.backfillLagBytes))) out.dbBackfillLagBytes = Number(freshness.backfillLagBytes) || 0;
  if (Number.isFinite(Number(freshness.renderableTailBytes))) out.dbRenderableTailBytes = Number(freshness.renderableTailBytes) || 0;
  if (Number.isFinite(Number(freshness.pendingEvents))) out.dbPendingEvents = Number(freshness.pendingEvents) || 0;
  if (Number.isFinite(Number(freshness.oldestLagMs)) && Number(freshness.oldestLagMs) > 0) {
    out.dbOldestLagMs = Number(freshness.oldestLagMs) || 0;
  }
  return out;
}

module.exports = {
  DEFAULT_TOLERANCE_BYTES,
  classifyDbConversationFreshness,
  freshnessResponseFields,
};
