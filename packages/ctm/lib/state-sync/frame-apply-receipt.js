'use strict';

// No behaviour change. Extracted out of lib/ws/state-sync.js
// (frozen line count) so a slow or timed-out client apply persists a `frame-apply-slow`
// diagnostic row -- and, for the apply-timeout case, also a `frame-apply-pending-deadline`
// row -- carrying the client apply-accounting fields the client's `frame-receipt` message
// itself carries (produced in public/js/terminal/runtime-16.js:_sendStateSyncFrameReceipt and the
// public/index.html writer-health deadline beacon) so a >10s composer freeze can be attributed to
// what the client's apply pipeline was waiting on, instead of guessed. A field the browser did not
// send is recorded as null, never as an invented default. Both event names are already
// in db.js's SESSION_DIAGNOSTIC_PROTECTED_SQL lane, so these rows survive retention churn.

const SLOW_APPLY_THRESHOLD_MS = 300;
const RATE_LIMIT_MS = 1000;
const MAX_TRACKED_SESSIONS = 512;
const STALE_ENTRY_MS = 60000;

// Per-sessionId last-persisted-at, so the ≤1/s/session bound holds across every receipt this
// process handles for that session, not just within one handleFrameReceipt call. Bounded below
// so a long-lived process with many short-lived sessions never grows
// this map forever.
const _lastPersistedAt = new Map();

function _boundedNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// One pass, no timer: only runs once the map exceeds the cap, and only removes entries already
// stale (older than a session could plausibly still be rate-limited by), so it never evicts an
// entry the ≤1/s bound still needs.
function _pruneStaleEntries(nowMs) {
  if (_lastPersistedAt.size <= MAX_TRACKED_SESSIONS) return;
  for (const [sessionId, at] of _lastPersistedAt) {
    if (nowMs - Number(at || 0) > STALE_ENTRY_MS) _lastPersistedAt.delete(sessionId);
  }
}

// A field the browser did not send is recorded as null -- an invented 0/-1/'visible' default
// is a lie in the evidence lane. Bounding/coercion is kept for every field that IS present
// (undefined = absent; null is a present, coerced value, as before).
function frameApplyReceiptFields(msg) {
  const m = msg == null ? {} : Object(msg);
  return {
    bytes: m.bytes === undefined ? null : Math.max(0, _boundedNumber(m.bytes, 0)),
    applyDurationMs: m.applyDurationMs === undefined ? null : Math.max(0, _boundedNumber(m.applyDurationMs, 0)),
    batchesDone: m.batchesDone === undefined ? null : Math.max(0, _boundedNumber(m.batchesDone, 0)),
    batchesTotal: m.batchesTotal === undefined ? null : Math.max(0, _boundedNumber(m.batchesTotal, 0)),
    lane: m.lane === undefined ? null : String(m.lane || 'visible').slice(0, 24),
    supervisorQueueDepth: m.supervisorQueueDepth === undefined ? null : Math.max(0, _boundedNumber(m.supervisorQueueDepth, 0)),
    supervisorPaused: m.supervisorPaused === undefined ? null : !!m.supervisorPaused,
    xtermWritePending: m.xtermWritePending === undefined ? null : _boundedNumber(m.xtermWritePending, -1),
  };
}

// A receipt that names neither frameKind nor baseSeq is 'unknown', never an invented 'keyframe'.
function _frameKind(msg) {
  if (msg && msg.frameKind === 'keyframe') return 'keyframe';
  if (msg && msg.frameKind === 'diff') return 'diff';
  if (!msg || (msg.frameKind == null && msg.baseSeq == null)) return 'unknown';
  return Number(msg.baseSeq || 0) === 0 ? 'keyframe' : 'diff';
}

// Persists a diagnostic row when applyDurationMs exceeds the slow threshold, or the receipt
// is itself the client's 10s apply-timeout deadline (that case always persists,
// regardless of the measured duration, since the deadline firing IS the slow signal).
function maybePersistFrameApplyReceipt(sessionId, msg, disposition, recordSessionDiagnostic, nowMs) {
  if (typeof recordSessionDiagnostic !== 'function' || !sessionId) return false;
  const isTimeout = disposition === 'apply-timeout';
  if (disposition !== 'applied' && !isTimeout) return false;
  const fields = frameApplyReceiptFields(msg);
  // applyDurationMs is null when the client did not send it; a missing duration is never
  // "slow" -- it takes the same early exit as a fast one, with no NaN or null comparison.
  if (!isTimeout
    && !(typeof fields.applyDurationMs === 'number' && fields.applyDurationMs > SLOW_APPLY_THRESHOLD_MS)) {
    return false;
  }
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const lastAt = Number(_lastPersistedAt.get(sessionId)) || 0;
  if (now - lastAt < RATE_LIMIT_MS) return false;
  _pruneStaleEntries(now);
  _lastPersistedAt.set(sessionId, now);
  const row = {
    seq: Math.max(0, _boundedNumber(msg && msg.seq, 0)),
    kind: _frameKind(msg),
    ...fields,
    deadline: isTimeout,
  };
  recordSessionDiagnostic(sessionId, 'frame-apply-slow', row);
  if (isTimeout) recordSessionDiagnostic(sessionId, 'frame-apply-pending-deadline', row);
  return true;
}

function _resetFrameApplyReceiptRateLimitForTests() {
  _lastPersistedAt.clear();
}

function _lastPersistedAtSizeForTests() {
  return _lastPersistedAt.size;
}

module.exports = {
  frameApplyReceiptFields,
  maybePersistFrameApplyReceipt,
  _frameKind,
  _resetFrameApplyReceiptRateLimitForTests,
  _lastPersistedAtSizeForTests,
};
