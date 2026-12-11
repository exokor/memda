'use strict';

// A "stage" result
// is not an exception — stageMemdaHistoryImportBatch only throws on checkpoint_too_large or a
// cursor regression. A parser that keeps producing a stage whose committed byte_offset never
// advances is a livelock the checkpoint_too_large LIVELOCK_FAILURE_THRESHOLD guard cannot see
// (it only counts thrown failures, not no-progress successes). Track consecutive no-progress
// stage results per session in-process; the caller (lib/memda-history-migrator-v2.js) reports
// once a session exceeds RESTAGE_STORM_MAX within RESTAGE_STORM_WINDOW_MS. Split into its own
// file so memda-history-migrator-v2.js's file-size ceiling did not have to grow for this change.
const RESTAGE_STORM_MAX = 20;
const RESTAGE_STORM_WINDOW_MS = 60_000;
const RESTAGE_STORM_RETRY_DELAY_MS = 5 * 60_000;
const RESTAGE_STORM_ERROR_CODE = 'checkpoint_restage_storm';
const _tracker = new Map();

function observeRestageStorm(sessionId, byteOffset, nowMs) {
  const prior = _tracker.get(sessionId);
  if (prior && prior.byteOffset === byteOffset
      && (nowMs - prior.windowStartMs) <= RESTAGE_STORM_WINDOW_MS) {
    prior.count += 1;
    return prior.count;
  }
  _tracker.set(sessionId, { byteOffset, count: 1, windowStartMs: nowMs });
  return 1;
}

function clearRestageStorm(sessionId) {
  _tracker.delete(sessionId);
}

module.exports = {
  RESTAGE_STORM_MAX,
  RESTAGE_STORM_WINDOW_MS,
  RESTAGE_STORM_RETRY_DELAY_MS,
  RESTAGE_STORM_ERROR_CODE,
  observeRestageStorm,
  clearRestageStorm,
};
