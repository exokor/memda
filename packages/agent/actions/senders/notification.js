'use strict';

// notification.push sender.
//
// Thin: this IS `tools/local-tools.js`'s `sendNotification`, called with the
// envelope's own title/message — the same three arguments the `notification`
// switch case passes (`sendNotification(input.title, input.message, input)`).
// Nothing is re-implemented, nothing is moved; the primitive comes from
// actions/policy.js's registry (see the "local-tool primitives seam" note there —
// a direct require of local-tools would put the door inside the
// local-tools←→brain.js SCC).

const { localToolPrimitives } = require('../policy');

async function sendNotification(input = {}) {
  return localToolPrimitives().sendNotification(input.title, input.message, input);
}

module.exports = { sendNotification };
