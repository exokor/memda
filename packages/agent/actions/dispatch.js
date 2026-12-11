'use strict';

// Dispatch — the ONE door an outward action goes
// through.
//
// Before there were two doors: `tools/local-tools.js` executed the action
// directly, and `external-action-controller.js` blocked it with a one-shot
// in-request confirmation that left no record. This module is the single
// replacement: every external action is built into an envelope, evaluated against
// the owner's policy, and then EITHER sent immediately (allow), recorded as a
// durable approval and left pending (ask — the default when no rule matches), or
// refused with no record at all (deny).
//
// Outcomes:
//   'sent'              an `allow` rule matched and the sender resolved
//   'pending_approval'  no rule / an `ask` rule matched; a durable approval row
//                       (and its inbox item) now exists — approval_id is set
//   'denied'            a `deny` rule matched; nothing was sent, nothing stored
//   'failed'            an `allow` rule matched and the sender threw (or returned
//                       an error), or the capability/origin is unusable — the
//                       caller sees `error`
//
// A key whose newest approval row is already `sent` is reported as
// `{outcome:'sent', alreadyExecuted:true, result}` instead of being asked again —
// the action has already been performed. Nothing is written, so a first-time
// dispatch stores exactly what it did before.
//
// Process split: this module runs in the CALLER. The policy
// read goes through `readBrain('evaluateActionPolicy', …)` and the durable
// record through `writeBrain('requestApproval', …)`, both via lib/brain-service.js
// — the caller never holds a write handle of its own, exactly like the jobs path.
//
// `senders` is injectable through the options object and ONLY through it:
// tests pass a spy, production gets the real table. There is no env flag, and
// there is no second dispatch path to keep in sync.

const { CAPABILITY_FOR_TOOL, targetForEnvelope } = require('./policy');
const { readBrain, writeBrain } = require('../lib/brain-service');
const { inputForExternalActionEnvelope } = require('../external-action-controller');
const { SENDERS, senderOutcome } = require('./senders');

function errorText(error) {
  const message = error && error.message ? String(error.message) : String(error == null ? '' : error);
  return message.length > 2000 ? `${message.slice(0, 1999)}…` : message;
}

async function sendNow(capability, envelope, senders) {
  const sender = senders ? senders[capability] : null;
  let result;
  if (typeof sender !== 'function') {
    result = { error: `no sender for capability ${capability}` };
  } else {
    try {
      result = await sender(inputForExternalActionEnvelope(envelope));
    } catch (error) {
      result = { error: errorText(error) };
    }
  }
  // The same helper the approval path uses, so `{error: 'x'}` (or
  // `{ok: false}`) is a failure on both doors — not just a throw.
  if (senderOutcome(result) === 'sent') return { outcome: 'sent', result };
  return { outcome: 'failed', error: errorText(result.error) };
}

/**
 * @param {object} envelope buildExternalActionEnvelope() output
 * @param {object} [options]
 * @param {string} [options.origin]  'chat:<thread>' | 'job:<id>' | 'slack.inbound'
 * @param {string} [options.capability] defaults to CAPABILITY_FOR_TOOL[envelope.toolName]
 * @param {number|Function} [options.now]
 * @param {object} [options.senders]  test seam — the real SENDERS table by default
 */
async function dispatchExternalAction(envelope, options = {}) {
  const toolName = envelope && typeof envelope === 'object' ? envelope.toolName : null;
  const capability = options.capability || CAPABILITY_FOR_TOOL[toolName];
  const { origin, senders = SENDERS } = options;
  const at = typeof options.now === 'function' ? options.now() : (options.now == null ? Date.now() : options.now);

  // An unknown tool is a caller error, not a policy question: there is no target
  // to evaluate and no rule that could authorize it.
  if (!capability) return { outcome: 'failed', error: `unknown external action tool: ${String(toolName)}` };

  const target = targetForEnvelope(envelope, capability);
  const policy = (await readBrain('evaluateActionPolicy', [{ capability, target, now: at }])) || { decision: 'ask' };
  const base = { capability, target, rule_id: policy.rule_id };

  if (policy.decision === 'deny') return { ...base, outcome: 'denied' };
  if (policy.decision === 'allow') {
    // Allow path: `sendNow` does NOT dedupe, and it cannot. An allow
    // dispatch writes no approval row at all — that absence is the pinned contract
    // (actions/dispatch.js's only durable record is `requestApproval`) —
    // so there is nothing to read that could say "this key already went out". The
    // at-most-once guarantee for the one producer that re-issues a key on purpose
    // (slack/inbound/draft.js) therefore lives there, on the ledger claim, not here.
    return { ...base, ...(await sendNow(capability, envelope, senders)) };
  }

  // Ask path: `requestApproval` reuses the row that is still
  // `pending` for this key — but the partial unique index only covers `pending`
  // (idx_approvals_pending_key), so a key whose newest row has already left the
  // building (`sent`) would mint a SECOND pending approval for an action that was
  // already performed, and a later yes on it would send a second time. This is the
  // same read, for the same reason, that actions/approvals.js's `approveEnvelope`
  // makes before it writes (approval-store.js:200-207); it never writes, so an
  // unrelated dispatch still leaves exactly the rows it did before.
  if (envelope && envelope.idempotencyKey) {
    const seen = await readBrain('findApprovalByKey', [envelope.idempotencyKey]);
    if (seen && seen.state === 'sent') {
      return { ...base, outcome: 'sent', alreadyExecuted: true, result: seen.result };
    }
  }

  try {
    const approval = await writeBrain('requestApproval', [{ envelope, capability, target, origin, now: at }]);
    return { ...base, outcome: 'pending_approval', approval_id: approval.id, approval };
  } catch (error) {
    // A malformed envelope (no target, no origin, no idempotency key) cannot
    // become a durable decision, and half-writing it is worse than refusing it.
    return { ...base, outcome: 'failed', error: errorText(error) };
  }
}

module.exports = { dispatchExternalAction };
