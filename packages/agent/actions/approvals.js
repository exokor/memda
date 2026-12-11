'use strict';

// Durable approvals — the CALLER half of
// the outward-action path.
//
// An approval is the ONE durable row standing between "the owner said maybe" and
// an external side effect. The contract is split across the
// process boundary, mirroring the jobs precedent (`startRun` on the owner → the
// work in the runtime worker → `finishRun` on the owner):
//
//   markApprovalDecided(id, {decision, now})   ON THE OWNER
//     - A row whose TTL lapsed is marked `expired` first and then refused
//       with `{error: 'approval_expired'}` — an expired approval is never a
//       licence to send, even if the clock moved between the read and the CAS.
//     - The state change is a CAS (`UPDATE … WHERE id = ? AND state =
//       'pending'`). `changed: false` means "already decided".
//     - `approve_always` also inserts a standing `allow` policy for the
//       EXACT target, so the next dispatch of the same target needs no approval.
//     All three live in brain/approval-store.js, because all three are pure DB.
//
//   ...and then, HERE (in the caller):
//     - The send happens only AFTER the state change committed, and only
//       when the CAS actually won (`changed && state === 'approved'`). Its
//       outcome is written back as `sent` / `failed` + `result_json` by a second
//       owner op (`setApprovalResult`). A sender throw becomes `failed` with
//       `{error: message}`; it is never rethrown out of here.
//
// Why the split: the send primitives live in tools/local-tools.js, which the
// brain owner process does not load — and must not, because lib/brain-owner-env.js
// hands the owner a minimal, credential-free environment. So the SEND runs where
// the process can actually reach a provider (the daemon, or a runtime child that
// has loaded local-tools), and the ROW lives where the write handle is.
//
// There is no `db` option and no process-wide handle: every DB touch goes through
// lib/brain-service.js's writeBrain, which is the only blessed path to the owner.
// No env flag is involved anywhere in this module.

const { readBrain, writeBrain } = require('../lib/brain-service');
const { inputForExternalActionEnvelope } = require('../external-action-controller');
const { CAPABILITY_FOR_TOOL, targetForEnvelope } = require('./policy');
const { SENDERS, senderOutcome, resultJsonFor } = require('./senders');
const { DECISIONS, APPROVAL_TTL_MS } = require('../brain/approval-store');

// The decision vocabulary is the store's (it is the store that enforces it); the
// HTTP layer imports it from here, so the two can never drift.
const DECISION_VALUES = DECISIONS;

function asMillis(value, fallback = Date.now()) {
  return typeof value === 'function' ? value() : value == null ? fallback : value;
}

function errorText(error) {
  const message = error && error.message ? String(error.message) : String(error == null ? '' : error);
  return message.length > 2000 ? `${message.slice(0, 1999)}…` : message;
}

/**
 * Perform the send and record its outcome on the owner. A missing sender and
 * a throwing sender are both RESULTS (`failed` + why), never exceptions — a
 * failure to send must not take down the process that owed the send.
 *
 * The owner op answers `{approval, changed}`; this function returns the ROW, so
 * that `decideApproval` has ONE return shape (the approval row, or `{error}`) no
 * matter which branch produced it, and the HTTP layer can serialize it directly.
 */
async function runSender(approval, { senders }) {
  const sender = senders ? senders[approval.capability] : null;
  let result;
  if (typeof sender !== 'function') {
    result = { error: `no sender for capability ${approval.capability}` };
  } else {
    try {
      result = await sender(inputForExternalActionEnvelope(approval.envelope || {}));
    } catch (error) {
      // A throw is a result too — `{error: message}` — so the row records
      // why it failed instead of staying `approved` forever.
      result = { error: errorText(error) };
    }
  }
  const written = await writeBrain('setApprovalResult', [
    approval.id,
    { state: senderOutcome(result), result_json: resultJsonFor(result) },
  ]);
  return (written && written.approval) || written;
}

/**
 * Returns the approval row on success, or `{error: 'invalid_decision' |
 * 'not_found' | 'approval_expired', approval?}` when the decision could not be
 * applied. The HTTP layer maps those three to 400/404/409.
 *
 * `now` is a number by the time it reaches the owner (see brain/approval-store.js
 * epochMs): a function in the IPC arguments would throw DataCloneError.
 */
async function decideApproval(id, { decision, now = Date.now, senders = SENDERS } = {}) {
  if (!DECISION_VALUES.includes(decision)) return { error: 'invalid_decision' };
  const at = asMillis(now);

  const decided = await writeBrain('markApprovalDecided', [id, { decision, now: at }]);
  if (decided && decided.error) return decided;
  const approval = decided && decided.approval;
  if (!approval) return { error: 'not_found' };
  // Anything that already left `pending` comes back untouched and sends
  // nothing. (Consequence: a process that died between
  // the CAS and the send leaves an `approved` row that a retry will not send.)
  if (!decided.changed) return approval;
  if (approval.state !== 'approved') return approval;

  return runSender(approval, { senders });
}

/**
 * The owner's IN-TURN "yes" for one exact payload.
 *
 * The CTM client turns a human "go ahead" into an `externalActionApprovals` entry
 * and today chat executed the action directly (a `getKv`/`setKv` idempotency
 * record, no durable trace). This function replaces that: an in-turn yes now walks
 * the SAME door a card click does — a durable row, a policy check and a recorded
 * result — so the two "yes" paths cannot drift.
 *
 * Order matters:
 *   1. Policy for `(capability, target)`. `deny` wins even over an explicit yes
 *      — nothing is written and nothing is sent.
 *   2. `findApprovalByKey` — the newest row with this idempotency key in ANY
 *      state. A row that already reached `sent` means this exact payload already
 *      left the building; report `alreadyExecuted` and do NOT send again. This is
 *      the read the old `setKv` record used to be, but durable.
 *   3. `requestApproval` — the durable row (the existing pending one, or a new
 *      one; a `failed`/`rejected`/`expired` predecessor frees the key).
 *   4. `decideApproval('approve')` — the owner CAS, then the SEND in this
 *      process, then the owner result write-back.
 *
 * @returns {{outcome: string, capability?: string, target?: string, rule_id?: string,
 *            approval?: object, result?: *, alreadyExecuted?: boolean, error?: string}}
 */
async function approveEnvelope(envelope, { origin = null, now = Date.now, senders = SENDERS } = {}) {
  const toolName = envelope && typeof envelope === 'object' ? envelope.toolName : null;
  const capability = CAPABILITY_FOR_TOOL[toolName];
  if (!capability) return { outcome: 'failed', error: `unknown external action tool: ${String(toolName)}` };
  const target = targetForEnvelope(envelope, capability);
  const at = asMillis(now);

  // 1. The deny floor: an explicit yes never overrides a deny rule.
  const policy = (await readBrain('evaluateActionPolicy', [{ capability, target, now: at }])) || { decision: 'ask' };
  if (policy.decision === 'deny') {
    return { outcome: 'denied', capability, target, rule_id: policy.rule_id };
  }

  // 2. Already sent — any state, newest row. `requestApproval` only dedupes
  //    PENDING rows, so without this read a second yes would mint a second row
  //    and send a second time.
  const seen = await readBrain('findApprovalByKey', [envelope.idempotencyKey]);
  if (seen && seen.state === 'sent') {
    return { outcome: 'sent', alreadyExecuted: true, capability, target, approval: seen, result: seen.result };
  }

  // 3. The durable record, then 4. the decision + send.
  const approval = await writeBrain('requestApproval', [{ envelope, capability, target, origin, now: at }]);
  const decided = await decideApproval(approval.id, { decision: 'approve', now: at, senders });
  if (decided && decided.error) {
    return { outcome: 'failed', error: decided.error, capability, target, approval: decided.approval || approval };
  }
  const row = decided || approval;
  const outcome = row.state === 'sent' ? 'sent' : row.state;
  return { outcome, capability, target, approval: row, result: row.result };
}

module.exports = {
  APPROVAL_TTL_MS,
  DECISION_VALUES,
  decideApproval,
  approveEnvelope,
};
