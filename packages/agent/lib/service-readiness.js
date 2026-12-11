'use strict';

// Thin re-export — the readiness surface lives in lib/health.js.
// Kept so existing requirers (api-memda.js, tests) do not move; delete once they do.
const health = require('./health');

module.exports = {
  DEFAULTS: health.READINESS_DEFAULTS,
  ServiceReadinessTracker: health.ServiceReadinessTracker,
  buildServiceReadiness: health.buildServiceReadiness,
  getServiceReadiness: health.getServiceReadiness,
};
