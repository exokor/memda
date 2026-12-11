'use strict';

// Pure crash-cap decision. A lingering/pooled
// session-host process that dies repeatedly in a short window (not a deliberate
// empty-pool exit code 88, not a deliberate linger-expiry exit code 89 -- an actual
// unexpected exit) means the topology itself is unhealthy; boot adoption should stop
// trying that host and fall back to the revive tier for the WHOLE boot rather than
// re-discovering the same broken host on every restart. No env flag -- plain consts,
// callers may override for tests.
//
// Deliberately pure: takes/returns plain arrays of epoch-ms timestamps. Persistence
// (reading/writing the on-disk death log) lives in lib/host-registry.js, which
// requires this module for pruning -- never the other way around.

const CRASH_CAP_THRESHOLD = 3;
const CRASH_CAP_WINDOW_MS = 10 * 60_000;

// Keeps only the timestamps still inside the trailing window ending at `now`,
// sorted ascending. Non-finite/garbage entries are dropped rather than thrown on --
// this feeds a crash-safety decision and must never itself throw.
function pruneDeaths(deaths, now, windowMs = CRASH_CAP_WINDOW_MS) {
  const list = Array.isArray(deaths) ? deaths : [];
  const cutoff = Number(now) - Math.max(0, Number(windowMs) || CRASH_CAP_WINDOW_MS);
  return list
    .map((t) => Number(t))
    .filter((t) => Number.isFinite(t) && t > cutoff)
    .sort((a, b) => a - b);
}

// True iff `threshold` or more deaths fall inside the trailing `windowMs` window
// ending at `now`.
function isCrashCapTripped(deaths, now, { threshold = CRASH_CAP_THRESHOLD, windowMs = CRASH_CAP_WINDOW_MS } = {}) {
  return pruneDeaths(deaths, now, windowMs).length >= Math.max(1, Number(threshold) || CRASH_CAP_THRESHOLD);
}

module.exports = {
  CRASH_CAP_THRESHOLD,
  CRASH_CAP_WINDOW_MS,
  pruneDeaths,
  isCrashCapTripped,
};
