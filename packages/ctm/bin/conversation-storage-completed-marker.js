'use strict';

const { inspectCompletedMarkerSpecs } = require('./conversation-storage-generation-evidence');

function inspectCompletedMarker({ specs, expectedGenerations, inspectSpec }) {
  return inspectCompletedMarkerSpecs(specs, expectedGenerations, inspectSpec);
}

module.exports = { inspectCompletedMarker };
