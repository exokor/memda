'use strict';

// calendar.create sender.
//
// Thin: this IS `tools/local-tools.js`'s `createCalendarEvent`, called with
// `inputForExternalActionEnvelope(envelope)` — the same argument the
// `calendar_create` switch case passes. Nothing is re-implemented, nothing is
// moved; the primitive comes from actions/policy.js's registry (see the
// "local-tool primitives seam" note there — a direct require of local-tools
// would put the door inside the local-tools←→brain.js SCC).

const { localToolPrimitives } = require('../policy');

async function createCalendarEvent(input = {}) {
  return localToolPrimitives().createCalendarEvent(input);
}

module.exports = { createCalendarEvent };
