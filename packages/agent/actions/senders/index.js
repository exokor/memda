'use strict';

// The sender table — capability → the ONE
// function that performs the outward action.
//
// This map is the ONLY place an outward action is actually performed for the
// policy/approval path, and `actions/dispatch.js` + `actions/approvals.js` are
// the only modules allowed to `require` it (the outbound-send lint: any other `require` of
// `actions/senders` fails the build). The senders themselves are thin wrappers
// over the functions `tools/local-tools.js` already had — see the per-file
// headers — so there is exactly one implementation of "post to Slack", one of
// "send mail", and so on; the redesign changes WHO may call them, not HOW they
// work.
//
// `slack.reply` shares `slack.post`'s sender: an inbound reply is a channel
// message, and the verification path is the same read-back.
//
// This module also owns the sender RESULT contract (`senderOutcome` /
// `resultJsonFor`) precisely because it is the one module
// both callers already share.

const { sendSlack } = require('./slack');
const { sendMail, sendMailReply } = require('./mail');
const { createCalendarEvent } = require('./calendar');
const { createReminder } = require('./reminder');
const { sendNotification } = require('./notification');
const { sendSms } = require('./sms');

const SENDERS = Object.freeze({
  'slack.post': sendSlack,
  'slack.reply': sendSlack,
  'mail.send': sendMail,
  'mail.reply': sendMailReply,
  'calendar.create': createCalendarEvent,
  'reminder.create': createReminder,
  'notification.push': sendNotification,
  'sms.send': sendSms,
});

// `result_json` is clamped before it crosses the owner IPC boundary: a sender
// that returns a large provider payload must not be able to bloat the approval
// row (or its IPC frame) without bound.
const RESULT_JSON_MAX = 4000;

/**
 * The ONE place a sender result becomes an outcome. Both
 * callers of the table — `dispatch.sendNow` and `approvals.decideApproval` — must
 * agree about what "the send failed" means, or the same result would land as
 * `sent` in one path and `failed` in the other.
 *
 * A result is a FAILURE when the sender threw (the callers translate the throw
 * into `{error: message}` before asking), or when it came back carrying an
 * `error`, or with `ok === false` / `success === false`. Everything else —
 * including a sender that returns nothing at all — resolved, so it is `sent`.
 */
function senderOutcome(result) {
  if (!result || typeof result !== 'object') return 'sent';
  if (result.error) return 'failed';
  if (result.ok === false) return 'failed';
  if (result.success === false) return 'failed';
  return 'sent';
}

/** The approval row's `result_json`: the sender's own result, JSON, truncated. */
function resultJsonFor(result) {
  let text;
  try {
    text = JSON.stringify(result);
  } catch (_error) {
    // expected: a sender is free to return a circular or BigInt-bearing object;
    // the row must still record SOMETHING honest about the send rather than
    // failing to write a result the caller already observed.
    text = JSON.stringify({ error: 'sender result was not serializable' });
  }
  if (typeof text !== 'string') text = 'null';
  return text.length > RESULT_JSON_MAX ? text.slice(0, RESULT_JSON_MAX) : text;
}

module.exports = {
  SENDERS,
  RESULT_JSON_MAX,
  senderOutcome,
  resultJsonFor,
  sendSlack,
  sendMail,
  sendMailReply,
  createCalendarEvent,
  createReminder,
  sendNotification,
  sendSms,
};
