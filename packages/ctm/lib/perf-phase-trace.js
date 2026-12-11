'use strict';

// Phase trace for one synchronous scan run (measurement only). Used by session-integrity.js
// (detectMismatches) and lib/relink-audit.js (auditRelink): on the hub the
// sessionIntegrityDetect op outlives its caller's timeout and the result is discarded, so the
// `[session-integrity] phases {...}` line each scan logs at its end is the only record.
//
// Gated by CTM_PERF_ATTRIBUTION (on by default; '0'/'false'/'no'/'off' → createPerfTrace()
// returns null and callers record nothing). Cost: one performance.now() per lap. Memory is
// bounded by the caller's fixed set of phase/counter names, never by row count.

const { boolFlag } = require('./env-flags');

const NOOP_LAP = () => {};

function perfNow() {
  return performance.now();
}

function createPerfTrace() {
  if (!boolFlag('CTM_PERF_ATTRIBUTION', true)) return null;
  const start = perfNow();
  const trace = { t0: start, t: start, phases: Object.create(null), counters: Object.create(null) };
  // lap(name, n): closes the open segment and charges it to `name`, then opens the next one —
  // so the laps of a run partition its wall time and sum(phases.ms) == totalMs.
  trace.lap = (name, n = 1) => {
    const now = perfNow();
    const phase = trace.phases[name] || (trace.phases[name] = { ms: 0, n: 0 });
    phase.ms += now - trace.t;
    phase.n += n;
    trace.t = now;
  };
  // count(name, ms, n): an overlapping sub-measurement of a call already inside a lap
  // (e.g. findCodexSessionFiles). Kept apart so it can never distort the phase sum.
  trace.count = (name, ms, n = 1) => {
    const counter = trace.counters[name] || (trace.counters[name] = { ms: 0, n: 0 });
    counter.ms += ms;
    counter.n += n;
  };
  // timed(name, fn): runs fn and records it under counters[name].
  trace.timed = (name, fn) => {
    const started = perfNow();
    try {
      return fn();
    } finally {
      trace.count(name, perfNow() - started, 1);
    }
  };
  return trace;
}

function _round(value) {
  return Math.round(value * 10) / 10;
}

function _roundMap(map) {
  const out = {};
  for (const [name, entry] of Object.entries(map)) out[name] = { ms: _round(entry.ms), n: entry.n };
  return out;
}

function perfPhasesJson(scope, trace) {
  return JSON.stringify({
    scope,
    totalMs: _round(perfNow() - trace.t0),
    phases: _roundMap(trace.phases),
    counters: _roundMap(trace.counters),
  });
}

module.exports = { NOOP_LAP, createPerfTrace, perfPhasesJson };
