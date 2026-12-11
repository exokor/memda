'use strict';

// The "Dedupe-logger pattern". Extracted from the per-(host,ctx) window
// logic that lived inside packages/shared/network/external-network-guard.js's makeAuditDedupeLogger
// (first-hit full line, lazy count summary, key cap, exit-flush) so a second caller
// (packages/ctm/lib/reconnect-diag-log.js) can reuse the exact same dedupe shape without
// duplicating it. The guard's own behavior after extraction must stay byte-identical — see
// tests/external-network-guard.test.js.
//
// Key separator: callers that need a composite key (e.g. `${host}` + backslash-u0000 + `${ctx}`) MUST use the
// escaped backslash-u0000 form in source, never a raw NUL byte — an earlier version shipped a raw control
// byte literal and it broke `git diff`/`git show` for the file.

function makeDedupeLogger({
  logFn = console.log,
  windowMs = 600_000,
  maxKeys = 1000,
  // Default dispatches through the LIVE global Date.now on every call, rather than
  // capturing today's Date.now function reference once — callers (notably the guard's
  // tests) reassign global Date.now after this factory has already run, and the
  // original pre-extraction code called Date.now() inline on every hit.
  now = () => Date.now(),
  formatSummary,
} = {}) {
  const state = new Map(); // key -> { windowStart, count }

  const summarize = typeof formatSummary === 'function'
    ? formatSummary
    : (key, count, wms) => `dedupe-summary key=${key} count=${count} windowMs=${wms}`;

  function emitSummaryIfRepeated(key, entry) {
    // A lone (non-repeated) hit needs no summary — matches the guard's original semantics.
    if (entry.count > 1) logFn(summarize(key, entry.count, windowMs));
  }

  // `lineOrFn` may be a plain string, or a zero-arg function that lazily builds the line —
  // the latter preserves the guard's original perf characteristic of only paying for
  // expensive line construction (e.g. stack-frame capture) on a non-deduped hit.
  function log(key, lineOrFn) {
    const ts = now();
    const existing = state.get(key);

    if (existing && ts - existing.windowStart < windowMs) {
      existing.count += 1;
      return;
    }

    // Either the first hit for this key, or a prior window that has expired — in the
    // latter case flush that window's summary first (only if repeats actually happened).
    if (existing) emitSummaryIfRepeated(key, existing);

    if (!existing && state.size >= maxKeys) {
      const oldestKey = state.keys().next().value;
      if (oldestKey !== undefined) state.delete(oldestKey);
    }

    const line = typeof lineOrFn === 'function' ? lineOrFn() : lineOrFn;
    logFn(line);
    state.set(key, { windowStart: ts, count: 1 });
  }

  function flush() {
    for (const [key, entry] of state) emitSummaryIfRepeated(key, entry);
    state.clear();
  }

  return { log, flush };
}

module.exports = { makeDedupeLogger };
