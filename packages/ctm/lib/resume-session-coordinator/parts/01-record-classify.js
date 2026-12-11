'use strict';
const S = require('../state');



// Every classify pass that does NOT reach
// ready is otherwise silently discarded — inputReadinessDecision (lib/input-readiness.js) already
// computes a structured `reason` ('small-fast-path', 'awaiting-live-evidence', 'floor-not-met',
// 'dialog-blocked', ...), and the viewport classifier already computes a `kind` ('waiting', 'busy',
// 'unknown') for a pass that didn't classify ready. This just counts them instead of throwing them
// away, so the [resume] line can distinguish "(A) still loading, correctly waiting" from "(B) ready
// but the classifier missed it". Observation only; it is called from
// classifyNow() below but never changes what classifyNow dispatches (anti-goal — do not touch
// the readiness detectors or their verdicts).
//
// Redaction is MANDATORY: the fingerprint is shape-only (every non-whitespace char replaced with
// 'x'), never real viewport content — it must match /^[x |]*$/. Rate-limited to once per
// 5s so this stays well under the <=1ms-per-pass budget on the 80ms settle timer. Module-level
// (not a coordinator-instance closure) so it can be benchmarked/tested directly.
// `viewport` accepts the RAW viewport string (or a pre-split row array). Splitting is
// deliberately deferred until a fingerprint is actually sampled: this runs on the 80ms
// settle timer, while the fingerprint is rate-limited to once per 5s, so splitting eagerly
// would allocate a row array for a full terminal viewport ~62x more often than the result
// is used. That is the exact "the measurement becomes the problem it measures" trap
// deferring the split guards against.
function recordClassifyMiss(session, r, viewport) {
  if (!session) return;
  const s = session._classifyMisses ||= { total: 0, byReason: Object.create(null), lastReason: '', fingerprint: '' };
  s.total += 1;
  const reason = (r && r.reason) || 'no-prompt-match';
  s.lastReason = reason;
  s.byReason[reason] = (s.byReason[reason] || 0) + 1;
  const nowMs = Date.now();
  if (nowMs - (s.lastFingerprintAt || 0) > 5000) {
    s.lastFingerprintAt = nowMs;
    const rows = Array.isArray(viewport) ? viewport : String(viewport || '').split('\n');
    s.fingerprint = rows.slice(-3)
      .map((row) => String(row || '').replace(/\S/g, 'x').slice(0, 60))
      .join('|');
  }
}
exports.recordClassifyMiss = recordClassifyMiss;
