'use strict';

function _timestampMs(value) {
  if (Number.isFinite(Number(value)) && Number(value) > 0) return Number(value);
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function projectionLagFromCursor(cursor = {}) {
  const expectedBytes = Math.max(0, Number(cursor.jsonlSize || 0));
  const committedBytes = expectedBytes > 0
    ? Math.min(expectedBytes, Math.max(0, Number(cursor.cursorOffset || 0)))
    : 0;
  const lagBytes = Math.max(0, expectedBytes - committedBytes);
  const producerAt = _timestampMs(cursor.jsonlMtimeMs);
  const committedAt = _timestampMs(cursor.rowMaxTimestamp);
  const lagMs = lagBytes > 0 && producerAt > 0 && committedAt > 0
    ? Math.max(0, producerAt - committedAt)
    : 0;
  return {
    expectedBytes,
    committedBytes,
    lagBytes,
    lagMs,
    lagSeconds: Math.ceil(lagMs / 1000),
  };
}

module.exports = { projectionLagFromCursor };
