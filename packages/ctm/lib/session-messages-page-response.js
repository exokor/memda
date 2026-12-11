'use strict';

// The WHOLE synchronous onSuccess body of
// `_buildSessionMessagesPageResponseFromRowsOffThread`, relocated unchanged. One worker result
// maps to one of four transport outcomes: the transferred byte body carrying its timing symbol,
// the worker-owned stale record, the `'empty'` sentinel, or `null`. The three values the old
// callback closed over -- its request-start clock, `_responseBufferWithMetadata` and
// `_RESPONSE_HISTORY_TIMING` -- arrive as explicit parameters bound to the same identifiers, so
// every statement, branch, timing formula and metadata read below is the same code.
function mapSessionMessagesPageReadResult(result, {
  requestStartedAt,
  responseBufferWithMetadata: _responseBufferWithMetadata,
  responseHistoryTiming: _RESPONSE_HISTORY_TIMING,
} = {}) {
  if (result && Buffer.isBuffer(result.__resultBuffer)) {
    const buffer = _responseBufferWithMetadata(result, () => null);
    const rangeMetrics = result.__resultMetadata?.rangeMetrics || {};
    const totalMs = Math.max(0, performance.now() - requestStartedAt);
    const workerMs = Math.max(0,
      Number(rangeMetrics.workerMs) || Number(rangeMetrics.latencyMs) || 0);
    buffer[_RESPONSE_HISTORY_TIMING] = {
      totalMs,
      queueMs: Math.max(0, totalMs - workerMs),
      workerMs,
      queryMs: Math.max(0, Number(rangeMetrics.queryMs) || 0),
      renderMs: Math.max(0, Number(rangeMetrics.renderMs) || 0),
    };
    return buffer;
  }
  if (result && result.staleCursor === true) {
    // Worker-owned target fields only, through the protocol's own-descriptor
    // extractor; the protocol module is required inline so a non-stale result never loads it.
    return {
      staleCursor: true, field: result.staleField || 'offset',
      ...require('./conversation-read-protocol').resumeHistoryObservationFields(result),
    };
  }
  if (result && result.empty === true) return 'empty';
  return null;
}

module.exports = {
  mapSessionMessagesPageReadResult,
};
