'use strict';

// mail.send / mail.reply sender.
//
// Thin: these ARE `tools/local-tools.js`'s `sendMail` / `sendMailReply`, called
// with `inputForExternalActionEnvelope(envelope)` — the same arguments the
// `mail_send` / `mail_reply` switch cases pass, so the approval path and the
// direct tool path cannot drift. Nothing is re-implemented, nothing is moved.
//
// The primitives come from actions/policy.js's registry, which tools/local-tools.js
// fills at load — a direct require of local-tools here would put the door inside
// the local-tools←→brain.js SCC. See the "local-tool primitives seam" note in
// actions/policy.js.

const { localToolPrimitives } = require('../policy');

async function sendMail(input = {}) {
  return localToolPrimitives().sendMail(input);
}

async function sendMailReply(input = {}) {
  return localToolPrimitives().sendMailReply(input);
}

module.exports = { sendMail, sendMailReply };
