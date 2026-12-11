'use strict';

// Collapses a
// mass-rejection event into ONE aggregate log line instead of one unrated line per
// failure. A wedged worker's mass-expiry drain can emit one such line per failure
// across many distinct milliseconds — enough log volume that the diagnostic write
// itself becomes a significant share of the storm.
//
// record() must stay O(1) and allocation-light: it is called once per failure in a
// mass burst, synchronously, on the hot path that is already under
// load. It only bumps a handful of Map counters — no string building, no array
// pushes — until the window's single `emit` call.
//
// Default-ON in source: process.env.CTM_DB_OWNER_FAILURE_ROLLUP !== '0'. When
// disabled, record() falls back to logging one line per failure immediately (the
// pre-rollup behavior) so the kill switch is a true kill switch, not a silent drop.
function _rollupEnabled() {
  try {
    return typeof process === 'undefined' || process.env?.CTM_DB_OWNER_FAILURE_ROLLUP !== '0';
  } catch {
    return true;
  }
}

function _label(value, fallback = 'unknown', maxLength = 160) {
  const text = String(value == null ? '' : value).trim();
  return (text || fallback).slice(0, maxLength);
}

function _bumpCount(map, key) {
  map.set(key, (map.get(key) || 0) + 1);
}

function _formatBreakdown(prefix, map) {
  return [...map.entries()]
    .sort((left, right) => right[1] - left[1])
    .map(([key, count]) => `${prefix}=${key}:${count}`)
    .join(' ');
}

function createFailureRollup({
  windowMs = 1000,
  prefix = '[db-owner]',
  emit = (line) => console.error(line),
  // Long-lived, module-scoped rollups (the common case) want a shutdown flush so a
  // burst still buffered at exit is not lost. Short-lived/per-instance rollups
  // (e.g. one per db-owner-worker-client instance, which tests create many of)
  // should opt out to avoid accumulating 'exit' listeners across instances.
  registerExitFlush = true,
  // Most op/code labels are short (an action name, an error code). A couple of
  // call sites (worker-death attribution) fold a richer one-line diagnosis into
  // the label; let them ask for more room instead of forcing every caller's cap up.
  labelMaxLength = 160,
} = {}) {
  const interval = Math.max(1, Number(windowMs) || 1000);
  const byOp = new Map();
  const byCode = new Map();
  let total = 0;
  let windowStartedAt = 0;
  let timer = null;

  function _resetWindow() {
    byOp.clear();
    byCode.clear();
    total = 0;
    windowStartedAt = 0;
  }

  function _emitLine(line) {
    try { emit(line); } catch { /* expected: a throwing logger must not break the caller's hot path */ }
  }

  function flush() {
    if (timer) { try { clearTimeout(timer); } catch { /* expected: timer may already be cleared/fired */ } timer = null; }
    if (total <= 0) return;
    const elapsedMs = Math.max(0, Date.now() - windowStartedAt);
    const opBreakdown = _formatBreakdown('op', byOp);
    const codeBreakdown = _formatBreakdown('code', byCode);
    const tail = [opBreakdown, codeBreakdown].filter(Boolean).join(' ');
    _emitLine(`${prefix} ${total} failures in ${elapsedMs}ms — ${tail}`.trim());
    _resetWindow();
  }

  function _armTimer() {
    if (timer) return;
    timer = setTimeout(flush, interval);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function record(op, code) {
    if (!_rollupEnabled()) {
      _emitLine(`${prefix} ${_label(op, 'op')} failed: ${_label(code, 'unknown')}`);
      return;
    }
    if (total === 0) windowStartedAt = Date.now();
    total += 1;
    _bumpCount(byOp, _label(op, 'op', labelMaxLength));
    _bumpCount(byCode, _label(code, 'unknown', labelMaxLength));
    _armTimer();
  }

  // Flush a burst that is still buffered when the process exits so it is not lost.
  // 'exit' handlers must be synchronous — emit() above is (console.error).
  if (registerExitFlush) {
    const _exitFlush = () => flush();
    try { process.on('exit', _exitFlush); } catch { /* expected: no process events in some embedded/test hosts */ }
  }

  return { record, flush };
}

module.exports = { createFailureRollup };
