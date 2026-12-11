'use strict';

// The journalLagMs SLI alert. The existing upload-metrics probe (lib/upload-metrics.js) already
// folds journalLagMs into its own `degraded` verdict at a 30s threshold (tuned for "uploads
// are broken"); this is a SEPARATE, tighter, dedicated alert at >5s sustained, requested by
// the SLO table (media journal lag p99 <= 5s + alert), so a growing backlog pages before
// it gets bad enough to also blow the upload p95/degraded gate. A growing lag can go silent
// precisely because no distinct check watched this threshold.
//
// Pure level-based state machine — no timers, no I/O. `evaluate()` is meant to be
// called on a cheap periodic poll (a few seconds) of the SAME journal-status object
// upload-metrics already computes; it transitions between at most three states and is
// naturally deduped: the caller is told 'start' exactly once when the lag crosses the
// threshold, 'clear' exactly once when it drops back below, and 'sustained' (informational,
// caller may choose to ignore) on every poll while the alarm stays active.

const DEFAULT_THRESHOLD_MS = 5000;

function createJournalLagAlarm(options = {}) {
  const thresholdMs = Math.max(1, Number(options.thresholdMs) || DEFAULT_THRESHOLD_MS);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  let active = false;
  let since = 0;
  let lastLagMs = 0;

  function evaluate(journalLagMs) {
    const numeric = typeof journalLagMs === 'number'
      || (typeof journalLagMs === 'string' && journalLagMs.trim() !== '');
    const candidate = numeric ? Number(journalLagMs) : NaN;
    if (!Number.isFinite(candidate) || candidate < 0) {
      lastLagMs = null;
      return { transition: 'unknown', active, journalLagMs: null, thresholdMs, since };
    }
    const lag = candidate;
    lastLagMs = lag;
    const breach = lag > thresholdMs;
    if (breach && !active) {
      active = true;
      since = now();
      return { transition: 'start', active: true, journalLagMs: lag, thresholdMs, since };
    }
    if (!breach && active) {
      active = false;
      const result = { transition: 'clear', active: false, journalLagMs: lag, thresholdMs, since };
      since = 0;
      return result;
    }
    return { transition: breach ? 'sustained' : 'none', active: breach, journalLagMs: lag, thresholdMs, since };
  }

  function getStatus() {
    return { active, lastLagMs, thresholdMs, since, sinceMs: active ? Math.max(0, now() - since) : 0 };
  }

  return { evaluate, getStatus };
}

module.exports = { createJournalLagAlarm, DEFAULT_THRESHOLD_MS };
