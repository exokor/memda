'use strict';

// reminder.create sender.
//
// Thin: this IS `tools/local-tools.js`'s `createReminder`, called with
// `inputForExternalActionEnvelope(envelope)` — the same argument the
// `reminder_create` switch case passes. Nothing is re-implemented, nothing is
// moved; the primitive comes from actions/policy.js's registry (see the
// "local-tool primitives seam" note there — a direct require of local-tools
// would put the door inside the local-tools←→brain.js SCC).

const { localToolPrimitives } = require('../policy');

async function createReminder(input = {}) {
  return localToolPrimitives().createReminder(input);
}

module.exports = { createReminder };
