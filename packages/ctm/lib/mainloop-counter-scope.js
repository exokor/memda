'use strict';

// Counter
// scope for the event-loop block evidence. Extracted from perf-tracker.js so the scope rule
// is pure and unit-testable, and so perf-tracker.js stays under its file-size ceiling.
//
// Two DIFFERENT measurements are in play and a report must never let one read as the other:
//   - thread CPU  — process.threadCpuUsage(): this thread only;
//   - process resourceUsage — process.resourceUsage(): the whole process, workers included.
//
// `cpuScope` names the source of the evidence's `cpuMs`/`cpuPct`. In
// buildEventLoopBlockEvidence those come from
// `options.mainThreadCpuDeltaMs ?? options.cpuDeltaMs` — the explicit thread delta, or the
// legacy `cpuDeltaMs` alias (historically process-wide CPU). `options.processCpuDeltaMs`
// does NOT feed cpuMs, so a caller that supplied ONLY process CPU has no cpuMs scope and is
// reported `unknown`, never `thread`.
//
// Inputs are validated as STRICT finite numbers: `Number(null) === 0`, `Number('') === 0`
// and `Number('5') === 5`, so coercing would let a null/empty/string input masquerade as a
// supplied counter. Only `typeof value === 'number' && Number.isFinite(value)` counts.

// Signed non-negative delta of a cumulative counter between two baselines. Extracted verbatim
// from lib/perf-tracker.js (was `_positiveDelta`) so it can be shared without a require cycle.
function positiveDelta(current, previous, key) {
  return Math.max(0, Number(current?.[key] || 0) - Number(previous?.[key] || 0));
}

// Scope fields for buildEventLoopBlockEvidence's result; the caller spreads these into the
// evidence object. `resourceUsageScope` is always `process` — the paging / fs / context-switch
// deltas are process-wide counters.
function counterScopes(options = {}) {
  const finite = (value) => typeof value === 'number' && Number.isFinite(value);
  const explicit = options.mainThreadCpuDeltaMs;
  let cpuScope;
  if (explicit !== null && explicit !== undefined) {
    // cpuMs resolved to this explicit input (`?? ` stops at null/undefined only). A
    // non-nullish but non-number value makes cpuMs unusable — scope is unknown, NOT the
    // legacy alias's scope, even when a valid cpuDeltaMs was also passed.
    cpuScope = finite(explicit) ? 'thread' : 'unknown';
  } else if (finite(options.cpuDeltaMs)) {
    // `null`/`undefined` explicit input falls through to the legacy cpuDeltaMs alias.
    cpuScope = 'process';
  } else {
    cpuScope = 'unknown';
  }
  return { resourceUsageScope: 'process', cpuScope };
}

module.exports = { positiveDelta, counterScopes };
