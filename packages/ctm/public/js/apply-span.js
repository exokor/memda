'use strict';

// The freeze sites
// this measures are today invisible to telemetry — this tiny helper is the thing every
// later change cites to prove it actually shrunk a freeze. It never changes the
// wrapped call's behavior or return value; a beacon failure must never affect the caller.
//
// Two shapes:
//   CTMApplySpan.measure(source, bytes, fn, opts) — wraps a SYNCHRONOUS fn, reports the
//     wall time fn took to return. Returns whatever fn returns.
//   CTMApplySpan.span(source, bytes, opts) -> { end(bytesOverride, sessionIdOverride, sourceOverride) } —
//     for call sites whose completion is signaled later (an async write callback / a
//     promise), so the caller can tap the existing completion path without altering it.
//     sourceOverride: a non-empty
//     string replaces the source for BOTH the beacon and the rate-limit key, so a call site
//     that only learns the message type after parse can still report `source:type`.
//
// Reporting: above MS_THRESHOLD ms OR BYTES_THRESHOLD bytes, the configured reporter
// (wired by the page to the existing client-diag channel) is invoked with
// { source, ms, bytes, sessionId }, rate-limited to one beacon per `source` per
// RATE_LIMIT_MS. Guarded by window.CTM_APPLY_SPAN !== false (default ON in source).
(function initCtmApplySpan(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CTMApplySpan = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildCtmApplySpan() {
  const MS_THRESHOLD = 50;
  const BYTES_THRESHOLD = 262144; // 256 KiB
  const RATE_LIMIT_MS = 5000;
  const SOURCE_MAX_LEN = 40;

  const lastReportAtBySource = new Map();
  let reporter = null;

  function enabled() {
    return typeof globalThis === 'undefined' || globalThis.CTM_APPLY_SPAN !== false;
  }

  function now() {
    return (typeof performance !== 'undefined' && typeof performance.now === 'function')
      ? performance.now()
      : Date.now();
  }

  function setReporter(fn) {
    reporter = typeof fn === 'function' ? fn : null;
  }

  function shouldReport(ms, bytes) {
    return Number(ms) >= MS_THRESHOLD || Number(bytes) >= BYTES_THRESHOLD;
  }

  function report(source, ms, bytes, sessionId) {
    if (!enabled() || !reporter) return false;
    const safeMs = Math.max(0, Math.round(Number(ms) || 0));
    const safeBytes = Math.max(0, Math.round(Number(bytes) || 0));
    if (!shouldReport(safeMs, safeBytes)) return false;
    const key = String(source || 'unknown').slice(0, SOURCE_MAX_LEN);
    const t = now();
    const last = lastReportAtBySource.get(key) || 0;
    if (last && t - last < RATE_LIMIT_MS) return false;
    lastReportAtBySource.set(key, t);
    try {
      reporter({ source: key, ms: safeMs, bytes: safeBytes, sessionId: sessionId || '' });
    } catch (_) {
      /* expected: a beacon reporter failure must never affect the apply it measures */
    }
    return true;
  }

  function measure(source, bytes, fn, opts) {
    if (typeof fn !== 'function') return undefined;
    if (!enabled()) return fn();
    const sessionId = opts && opts.sessionId;
    const start = now();
    try {
      return fn();
    } finally {
      report(source, now() - start, bytes, sessionId);
    }
  }

  function span(source, bytes, opts) {
    const start = now();
    const baseSessionId = opts && opts.sessionId;
    let finished = false;
    return {
      end(bytesOverride, sessionIdOverride, sourceOverride) {
        if (finished) return;
        finished = true;
        const finalBytes = Number.isFinite(bytesOverride) ? bytesOverride : bytes;
        const finalSessionId = sessionIdOverride !== undefined ? sessionIdOverride : baseSessionId;
        const finalSource = typeof sourceOverride === 'string' && sourceOverride ? sourceOverride : source;
        report(finalSource, now() - start, finalBytes, finalSessionId);
      },
    };
  }

  return Object.freeze({ measure, span, setReporter, _shouldReport: shouldReport });
});
