'use strict';

// Extracted from program-ops.js
// (module split, tools/file-size-lint.js — that file is at its 1 500-line cap), the same split
// lib/program/session-exists.js records above its own reader. The function is re-exported nowhere and
// behaves byte-for-byte as it did inline: `laneDeliveryFor` is its only caller.

const { verdictIsTurnless } = require('../session-verdict');

/**
 * The queued answer, told WHY it waits. When the target's status verdict is readable and names an OPEN
 * turn (i.e. it is NOT turnless — the drain's idle gate would hold the row), the answer carries
 * `lead_status: {status, reason}`, so an EM that reads "queued" also reads the lead's real state
 * instead of guessing. The state itself is unchanged. No reader, a turnless verdict (`idle`, or a
 * `running` verdict the ledger marks as background work), or any fault keeps today's answer exactly.
 *
 * The reader is the router's own `idleVerdictOf` (lib/program/events.js), which is the SAME
 * `_statusLedgerVerdict` the idle gate refuses on (lib/program/events-wiring.js#createLocalIdleVerdict);
 * a caller may also wire it directly as `deps.idleVerdict`.
 *
 * @param {object} answer the delivery answer to decorate (`{state: …}`)
 * @param {object} deps the door's dependencies (`idleVerdict`, or `router.idleVerdictOf`)
 * @param {string} target the session id the message is addressed to
 * @returns {object} the answer, with `lead_status` when the verdict names an open turn
 */
function withLeadStatus(answer, deps, target) {
  const read = typeof deps.idleVerdict === 'function' ? deps.idleVerdict
    : (deps.router && typeof deps.router.idleVerdictOf === 'function' ? deps.router.idleVerdictOf : null);
  if (!read) return answer;
  let verdict = null;
  try {
    verdict = read(target);
  } catch {
    return answer; // expected: a faulty verdict reader keeps today's answer (see laneDeliveryFor)
  }
  if (!verdict || typeof verdict !== 'object' || verdictIsTurnless(verdict)) return answer;
  return {
    ...answer,
    lead_status: {
      status: verdict.status === undefined || verdict.status === null ? 'unknown' : String(verdict.status),
      reason: verdict.reason === undefined || verdict.reason === null ? 'unknown' : String(verdict.reason),
    },
  };
}

module.exports = { withLeadStatus };
