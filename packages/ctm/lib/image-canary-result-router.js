'use strict';

// The routing decision server.js's _imageDeliveryCanary onResult makes. The canary is
// a HOST-level probe (one throwaway synthetic session, never real session data) — a failure or
// recovery is a single host-scoped fact, not one independent fact per live session, so it must
// be recorded ONCE against the '__host__' sentinel (the same convention
// server.js / lib/server-memory-sampler.js already use for host-scoped diagnostics) rather than
// fanned out over every session id. Passes still go through the hourly rollup
// (lib/image-canary-rollup.js) UNLESS CTM_CANARY_QUIET='0', in which case a pass also gets an
// immediate host-scoped row. Per-session diagnostic rows on an actual per-session state change
// remain the canary's onDegradedChange concern (untouched by this fix) — extracted into a pure
// function so it is unit-testable without booting server.js. The server.js call site is a thin
// wrapper around this.

const HOST_SCOPE_ID = '__host__';

function routeImageCanaryResult({
  failing,
  sessionIds,
  quietEnabled,
  recordDiagnostic,
  rollup,
  details,
}) {
  // server.js passes sessions.keys() — a one-shot iterator. Materialize ONCE up
  // front: iterating and then spreading the same iterator would silently yield an
  // empty second pass (count 0 / rows dropped depending on branch order). Still needed
  // for the rollup's own per-session pass count (lib/image-canary-rollup.js), which this
  // fix does not change.
  const ids = Array.isArray(sessionIds) ? sessionIds : [...sessionIds];
  if (failing) {
    recordDiagnostic(HOST_SCOPE_ID, 'uploads-degraded', { ...details, sessionCount: ids.length });
    return { routed: 'failure-host', count: 1 };
  }
  if (quietEnabled) {
    rollup.recordPass(ids);
    return { routed: 'rollup' };
  }
  recordDiagnostic(HOST_SCOPE_ID, 'uploads-recovered', { ...details, sessionCount: ids.length });
  return { routed: 'pass-host', count: 1 };
}

module.exports = { routeImageCanaryResult, HOST_SCOPE_ID };
