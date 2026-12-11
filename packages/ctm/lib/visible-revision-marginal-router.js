'use strict';

// The routing decision
// server.js's visible-revision-watchdog sweep loop makes for each incident's telemetry row —
// extracted into a pure function so it is unit-testable without booting server.js. The
// server.js call site is a thin wrapper around this. The deadline/classification that
// PRODUCES `incident` (lib/visible-revision-watchdog.js) is untouched by this module; this
// only decides where the row goes.

function routeVisibleRevisionIncident({
  incident,
  coalesceEnabled,
  marginalMissThresholdMs,
  recordDiagnostic,
  coalescer,
}) {
  const boundaryAgeMs = Number(incident.boundaryAgeMs) || 0;
  if (coalesceEnabled && boundaryAgeMs < marginalMissThresholdMs) {
    coalescer.recordMarginal(incident.sessionId, boundaryAgeMs);
    return 'coalesced';
  }
  recordDiagnostic(incident.sessionId, 'visible-revision-stall', incident);
  return 'immediate';
}

module.exports = { routeVisibleRevisionIncident };
