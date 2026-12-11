'use strict';

// Thin re-export of the shared feature-registry core (tools/lib-feature-registry-core.js
// is shared by both CTM and memda — see
// packages/agent/lib/feature-registry.js for the sibling copy).
//
// Requiring this file also loads ./feature-manifest.js, whose sole job is to
// call registerFeature() for every declared CTM feature as a require()-time
// side effect. That keeps "where is a flag declared" answerable by reading
// one data file instead of grepping the codebase.
require('./feature-manifest');
const core = require('../../../tools/lib-feature-registry-core');
const { driftReporter, getDriftRecords, CHANNEL_NAME: DRIFT_CHANNEL_NAME } = require('../../../tools/lib-feature-drift-sink');

// Publish drift onto the shared diagnostics_channel sink — call
// this from a periodic tick (or on demand) rather than on every read, since
// a flag's effective value doesn't change between reads of the same process
// env. Returns the list of drifted entries emitted this call.
function emitDrift() {
  return core.emitDrift(driftReporter);
}

module.exports = { ...core, emitDrift, getDriftRecords, DRIFT_CHANNEL_NAME };
