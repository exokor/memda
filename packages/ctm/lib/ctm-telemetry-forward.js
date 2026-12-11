'use strict';

// CTM's `S.telemetry` used to be a
// no-op stub, so every CTM event — including the update funnel (`upgrade_prompt_shown` from
// lib/api/worktrees.js) — was dropped while the banner itself showed. This forwards those calls to
// the Memda telemetry pipeline that the repair bridge (server/init/05.js `S.memdaRepairTelemetry`)
// already uses.
//
// Rules:
// - Resolved at CALL time. The bridge and the Memda module are created after `S.telemetry` is
//   (init/04 runs before init/05), and every consumer captured `S.telemetry` at its own init, so
//   the object must exist first and find its target later.
// - Never throws. A missing bridge/module, or Memda telemetry being off (opt-out, or no endpoint —
//   an exported build sends nothing), keeps every call a no-op; the Memda module itself
//   early-returns when it is disabled.
// - Forwards the UPDATE FUNNEL ONLY: every trackFunnelStep call, and track(event) only when
//   `event` starts with `ctm_update_` (lib/update-telemetry.js). Every other `S.telemetry.track` —
//   per-tab-switch resume metrics (lib/api/diagnostics.js), ctm_session, setup and supervisor events
//   — was deliberately local and stays a no-op; widening this needs its own design decision.
// - Buffers, then flushes on a short unref'd debounce; funnel steps are rare and flush at once.
// - start()/stop() own only this forwarder's flush timer. They never call Memda's own start(),
//   which would drain the installer's lifecycle file and emit the daemon's startup/install events
//   from the CTM process.

const DEFAULT_FLUSH_DELAY_MS = 30_000;
const DEFAULT_PERIODIC_FLUSH_MS = 5 * 60_000;
const FORWARDED_EVENT_PREFIX = 'ctm_update_';

function isForwardedEvent(event) {
  return typeof event === 'string' && event.startsWith(FORWARDED_EVENT_PREFIX);
}

/**
 * @param {object} opts
 * @param {() => object|null} opts.getTelemetry  the Memda telemetry module, or null while it is
 *   unavailable (the bridge not created yet, not a sibling checkout, load failed)
 * @param {(label: string, error: Error) => void} [opts.onError]  REPORT sink; default console.warn,
 *   once per label
 * @param {number} [opts.flushDelayMs]
 * @param {number} [opts.periodicFlushMs]
 * @param {Function} [opts.setTimer] / [opts.clearTimer] / [opts.setIntervalTimer] / [opts.clearIntervalTimer]
 *   test seams
 */
function createCtmTelemetryForward(opts = {}) {
  const getTelemetry = typeof opts.getTelemetry === 'function' ? opts.getTelemetry : () => null;
  const flushDelayMs = Number.isFinite(opts.flushDelayMs) ? opts.flushDelayMs : DEFAULT_FLUSH_DELAY_MS;
  const periodicFlushMs = Number.isFinite(opts.periodicFlushMs) ? opts.periodicFlushMs : DEFAULT_PERIODIC_FLUSH_MS;
  const setTimer = opts.setTimer || setTimeout;
  const clearTimer = opts.clearTimer || clearTimeout;
  const setIntervalTimer = opts.setIntervalTimer || setInterval;
  const clearIntervalTimer = opts.clearIntervalTimer || clearInterval;
  const reported = new Set();
  const onError = typeof opts.onError === 'function' ? opts.onError : (label, error) => {
    if (reported.has(label)) return;
    reported.add(label);
    console.warn(`[ctm-telemetry] ${label} failed (forwarding stays best-effort):`, error && error.message);
  };
  let flushTimer = null;
  let periodicTimer = null;

  function report(label, error) {
    try { onError(label, error); } catch { /* expected: the REPORT sink itself threw; telemetry must never throw into its caller */ }
  }

  function resolve() {
    try {
      const telemetry = getTelemetry();
      return telemetry && typeof telemetry === 'object' ? telemetry : null;
    } catch (error) {
      report('resolve', error);
      return null;
    }
  }

  function flush() {
    if (flushTimer) { clearTimer(flushTimer); flushTimer = null; }
    const telemetry = resolve();
    if (!telemetry || typeof telemetry.flush !== 'function') return Promise.resolve();
    return Promise.resolve()
      .then(() => telemetry.flush())
      .catch((error) => report('flush', error));
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimer(() => { flushTimer = null; void flush(); }, flushDelayMs);
    if (flushTimer && typeof flushTimer.unref === 'function') flushTimer.unref();
  }

  function track(event, props) {
    if (!isForwardedEvent(event)) return; // Only the update funnel leaves CTM
    const telemetry = resolve();
    if (!telemetry || typeof telemetry.track !== 'function') return;
    try {
      telemetry.track(event, props);
      scheduleFlush();
    } catch (error) {
      report('track', error);
    }
  }

  function trackFunnelStep(step, options) {
    const telemetry = resolve();
    if (!telemetry || typeof telemetry.trackFunnelStep !== 'function') return;
    try {
      telemetry.trackFunnelStep(step, options);
    } catch (error) {
      report('trackFunnelStep', error);
      return;
    }
    void flush();
  }

  function start() {
    if (periodicTimer) return;
    periodicTimer = setIntervalTimer(() => { void flush(); }, periodicFlushMs);
    if (periodicTimer && typeof periodicTimer.unref === 'function') periodicTimer.unref();
  }

  function stop() {
    if (periodicTimer) { clearIntervalTimer(periodicTimer); periodicTimer = null; }
    return flush();
  }

  return { track, trackFunnelStep, flush, start, stop };
}

module.exports = { createCtmTelemetryForward, isForwardedEvent, DEFAULT_FLUSH_DELAY_MS, FORWARDED_EVENT_PREFIX };
