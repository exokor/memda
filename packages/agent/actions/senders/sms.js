'use strict';

// sms.send sender.
//
// `sms_send` is an EXTERNAL_ACTION_TOOL (external-action-controller.js) but has
// NO implementation anywhere in the tree — `tools/local-tools.js` has no
// `sendSms`, and its `sms_send` switch case does not exist. This sender is
// therefore the honest one: it refuses with a coded error instead of silently
// doing nothing.
//
// Consequence, and it is the intended one: an sms.send that policy ALLOWS reports
// `{outcome: 'failed'}`, and one that goes through an approval lands in state
// `failed` with `result_json = {error: ...}` — a durable, visible record that the
// capability is unimplemented. Wiring a real provider is not this tool's job.

async function sendSms() {
  const error = new Error('sms.send is not implemented in this build (no sms sender exists in tools/local-tools.js)');
  error.code = 'sender_unimplemented';
  throw error;
}

module.exports = { sendSms };
