'use strict';

// slack.post / slack.reply sender.
//
// Thin: the verification path is `lib/slack-delivery-verification.js`, exactly
// the one `tools/local-tools.js`'s `slack_send_message` case uses — send, then
// read the channel back and confirm the text landed. It is NOT re-implemented
// here; if the two ever diverge, the read-back evidence the ledger records stops
// meaning anything.
//
// `tools/local-tools.js` and `tools/slack-mcp.js` are required INSIDE the call,
// not at module scope: this module is reachable from brain.js (via
// actions/approvals.js), and local-tools pulls in the whole shell/browser/mail
// surface, which must never be part of the brain's load graph.

async function sendSlack(input = {}) {
  const slackMcp = require('../../tools/slack-mcp');
  const { sendSlackMessageWithVerification } = require('../../lib/slack-delivery-verification');
  return sendSlackMessageWithVerification(input, {
    callSlackMcp: slackMcp.callSlackMcp.bind(slackMcp),
  });
}

module.exports = { sendSlack };
