'use strict';

// The replay-recovery branch's "delivering" handling, extracted from
// lib/root-prompt-flow.js#submit so that function stays inside its
// function-size budget. This module holds no state and grants no delivery
// authority: it runs ONE read-only, lifetime-free durable-transcript check and
// returns the next `admitted`, or `{ denied: true }` when the request scope
// stopped being current across the await. The caller owns the status writer
// (`storeStatus`), the diagnostic sink (`reportFailure`) and the scope
// re-check (`requestCurrent`) -- all passed in explicitly.

const DURABLE_STATUS = 'durable_user_message_seen';
const DURABLE_REASON = 'replay_durable_match';
const DURABLE_MESSAGE = 'The agent transcript contains this prompt.';

// deps: { admitted, sessionId, text, receiptId, snapshot, source, scope, current,
//         confirmDurablePrompt, storeStatus, reportFailure, requestCurrent }.
async function applyReplayDeliveringEvidence(deps) {
  const {
    admitted, sessionId, text, receiptId, snapshot, source, scope, current,
    confirmDurablePrompt, storeStatus, reportFailure, requestCurrent,
  } = deps;
  let durable = null;
  let durableFailed = false;
  try {
    durable = await confirmDurablePrompt(sessionId, text, { minTimestampMs: snapshot?.parent?.createdAt });
  } catch { durableFailed = true; }
  // A throw or a non-object result = no match: the check could not prove a durable
  // turn, so the replay is answered non-terminal (below).
  if (!durableFailed && (!durable || typeof durable !== 'object')) durableFailed = true;
  if (durableFailed) reportFailure(scope, 'replay_recovery', 'replay_durable_check_failed');
  if (!requestCurrent(scope, current)) return { denied: true };
  if (!durableFailed && durable.matched === true) {
    // The transcript already contains this prompt: report the row as durably seen
    // (the same signal the observer writes) and answer `sent` as a duplicate. No
    // new delivery, no new authority, no downgrade.
    const details = {
      reason: DURABLE_REASON, retryable: false, recoveryAction: 'none',
      message: DURABLE_MESSAGE, source,
      evidenceSource: typeof durable.evidenceSource === 'string' && durable.evidenceSource
        ? durable.evidenceSource : 'message-index',
    };
    try { await storeStatus(sessionId, receiptId, DURABLE_STATUS, details); }
    catch { reportFailure(scope, 'proof_loss_status', 'status_write_failed'); }
    if (!requestCurrent(scope, current)) return { denied: true };
    return { denied: false, admitted: { ...admitted, response: {
      ok: true, status: DURABLE_STATUS, duplicate: true, source,
    } } };
  }
  // No durable turn proven: answer the row's own current (non-terminal) status and
  // write NOTHING. A later replay (or the observer) owns any promotion; a read path
  // never invents a verdict.
  const parentStatus = typeof snapshot?.parent?.status === 'string' && snapshot.parent.status
    ? snapshot.parent.status : 'observing';
  return { denied: false, admitted: { ...admitted, response: {
    ok: true, status: parentStatus, duplicate: true, source,
  } } };
}

module.exports = { applyReplayDeliveringEvidence };
