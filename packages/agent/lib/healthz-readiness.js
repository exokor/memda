'use strict';

// Thin re-export — the deps-manifest reader lives in lib/health.js.
// Kept for tests-integration/healthz-readiness.test.js; server.js now requires
// lib/health directly. Delete once the test moves.
const health = require('./health');

module.exports = {
  readDepsReadiness: health.readDepsReadiness,
  resolveLiveDataDir: health.resolveLiveDataDir,
  _resetDepsCacheForTests: health._resetDepsCacheForTests,
};
