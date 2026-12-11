'use strict';

// Extracted
// from memda-supervisor.js (file-size lint ratchet — see lint/file-size.config.json)
// so the growing exempt-lane visibility work doesn't push that file over its
// baseline ceiling. Pure bookkeeping, no I/O: the caller (memda-supervisor.js)
// owns journaling/telemetry side effects and only calls in here for the
// counting/dedup decisions.
//
// One `createRestartAccounting()` instance backs a single supervisor's
// restart history: every actual respawn (excluding the initial boot spawn)
// is recorded via record(), tagged `exempt`. restartsLastHour() keeps the
// pre-existing non-exempt-only meaning; exemptRestartsLastHour() is
// the new counterpart, same rolling window, opposite tag.
// shouldRaiseStorm() implements memda_restart_storm dedup: at most one
// "yes, raise it" per stormWindowMs, regardless of how many further
// restarts land while still inside that window.

const RESTART_HISTORY_WINDOW_MS = 60 * 60 * 1000;
const RESTART_STORM_THRESHOLD = 3;
const RESTART_STORM_WINDOW_MS = 30 * 60 * 1000;

function createRestartAccounting({
  historyWindowMs = RESTART_HISTORY_WINDOW_MS,
  stormThreshold = RESTART_STORM_THRESHOLD,
  stormWindowMs = RESTART_STORM_WINDOW_MS,
} = {}) {
  let history = [];
  let lastStormAtMs = null;
  let stormRaisedCount = 0;

  function prune(nowMs) {
    history = history.filter((e) => nowMs - e.at < historyWindowMs);
  }

  // Records one real respawn. Call for every source EXCEPT the initial boot
  // spawn — mirrors the pre-existing exclusion.
  function record(atMs, source, exempt) {
    prune(atMs);
    history.push({ at: atMs, source: source || 'unknown', exempt: !!exempt });
  }

  function restartsLastHour(nowMs) {
    prune(nowMs);
    return history.filter((e) => !e.exempt).length;
  }

  function exemptRestartsLastHour(nowMs) {
    prune(nowMs);
    return history.filter((e) => e.exempt).length;
  }

  // Returns `{ windowCount, raisedCount }` at most once per stormWindowMs —
  // the caller should raise the memda_restart_storm incident iff this
  // returns non-null. Null either because the combined (exempt+crash) count
  // within stormWindowMs hasn't reached stormThreshold yet, or because a
  // storm was already raised and its window hasn't fully elapsed since
  // (dedup).
  function raiseStormIfDue(nowMs) {
    const windowCount = history.filter((e) => nowMs - e.at < stormWindowMs).length;
    if (windowCount < stormThreshold) return null;
    if (lastStormAtMs != null && nowMs - lastStormAtMs < stormWindowMs) return null;
    lastStormAtMs = nowMs;
    stormRaisedCount += 1;
    return { windowCount, raisedCount: stormRaisedCount };
  }

  return {
    record,
    restartsLastHour,
    exemptRestartsLastHour,
    raiseStormIfDue,
    snapshot: () => ({ restartStormRaisedCount: stormRaisedCount, lastRestartStormAtMs: lastStormAtMs }),
  };
}

module.exports = { createRestartAccounting, RESTART_HISTORY_WINDOW_MS, RESTART_STORM_THRESHOLD, RESTART_STORM_WINDOW_MS };
