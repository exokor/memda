'use strict';

(function initSessionStatusPrecedence(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.SessionStatusPrecedence = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildSessionStatusPrecedence() {
  const OBSERVED_TIME_FUTURE_SKEW_MS = 60 * 1000;
  const WAITING_INPUT_STALE_MS = 30 * 60 * 1000;

  const STATUS_TEXT = {
    running: 'Running',
    resuming: 'Resuming',
    waiting: 'Needs You',
    idle: 'Idle',
    exited: 'Exited',
    // The ledger's two extra verdicts travel as themselves; never aliased to idle/waiting.
    unknown: 'Unknown',
    stalled: 'Stalled',
  };

  function normalizeLiveSessionStatus(status) {
    const text = String(status || '').toLowerCase().replace(/[-\s]+/g, '_');
    if (!text) return '';
    if (text === 'busy' || text === 'active' || text === 'thinking') return 'running';
    if (text === 'restoring' || text === 'resuming' || text === 'restore_starting' || text === 'restarting') return 'resuming';
    if (text === 'waiting_input' || text === 'waiting_for_input') return 'waiting';
    if (Object.prototype.hasOwnProperty.call(STATUS_TEXT, text)) return text;
    return '';
  }

  function result(status, source) {
    const normalized = normalizeLiveSessionStatus(status);
    if (!normalized) return null;
    return {
      cls: normalized,
      text: STATUS_TEXT[normalized] || 'Idle',
      source: source || normalized,
    };
  }

  function parseTimeMs(value, fallback = 0, parser) {
    if (value == null || value === '') return fallback || 0;
    if (typeof parser === 'function') {
      const parsed = parser(value);
      if (parsed) return parsed;
    }
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? parsed : (fallback || 0);
  }

  function normalizeObservedTimeMs(value, fallback = 0, parser, now = Date.now()) {
    const parsed = parseTimeMs(value, fallback, parser);
    if (!parsed) return 0;
    if (parsed > now + OBSERVED_TIME_FUTURE_SKEW_MS) return 0;
    return parsed > now ? now : parsed;
  }

  function isBlockingWaitingReason(reason) {
    const text = String(reason || '').toLowerCase();
    return text === 'approval' || text === 'choice' || /\bapproval\b/.test(text) || /\bpermission\b/.test(text);
  }

  // NOTE: resolveSessionStatus (the override block + the full re-derivation ladder)
  // was removed in the session-status redesign — the client now derives ONE phase via
  // the shared SessionPhase model (public/js/session-phase.js). This module survives
  // only as the home for the status normalization/time helpers still shared across the
  // app (stream-view.js, the index.html wrappers, m/app.js).

  return {
    OBSERVED_TIME_FUTURE_SKEW_MS,
    WAITING_INPUT_STALE_MS,
    normalizeLiveSessionStatus,
    isBlockingWaitingReason,
    liveStatusResult: (status) => result(status, 'live-status'),
    normalizeObservedTimeMs,
    parseTimeMs,
  };
});
