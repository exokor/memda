'use strict';

// Thin re-export — the liveness/operation ledger lives in lib/health.js,
// sharing ONE module-level state with every other requirer. Kept because brain.js,
// lib/scheduler.js, agent.js, loops/*, coding/session-journal.js and eval/harvester.js
// require this path (and brain.js cannot move yet); delete once they move.
const health = require('./health');

module.exports = {
  beginOperation: health.beginOperation,
  endOperation: health.endOperation,
  recordOperation: health.recordOperation,
  snapshot: health.runtimeSnapshot,
  _resetForTests: health._resetRuntimeForTests,
};
