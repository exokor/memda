'use strict';

// The ONE accessor the approval-time queue policy reads the one-off ledger through.
//
// WHY ITS OWN MODULE. lib/api/fleet.js already builds this ledger for the reaper/door
// (`_oneOffLedgerFor()`), but fleet.js is owned by a concurrent worker, so this file builds the
// IDENTICAL ledger the IDENTICAL way — `createOneOffLedger({ getDb })` over fleet.js's own core
// handle (`db.getDomainDb('core')`, falling back to `db.getDb()`) — and memoizes it once per
// process. Two ledgers over two different handles in one process is exactly the failure this avoids
// (the approver would ask about a different database than the reaper writes).
//
// NEVER THROWS, NEVER OPENS A DATABASE AT LOAD. The handle is resolved on first use (the same
// laziness the ledger itself has), and every failure — no core handle, an unavailable ledger, an
// unreadable row — answers null. For the policy that means "not a queue session", i.e. today's
// cascade, never a new deny (fail towards the existing behaviour).

const { ONEOFF_LIVE_STATES } = require('./constants');

let _ledger;
let _warned = false;

/** The core db handle, resolved lazily: lib/api/fleet.js's own `_coreHandle` (`require('../../db')`). */
function coreHandle() {
  const dbModule = require('../../db');
  if (dbModule && typeof dbModule.getDomainDb === 'function') return dbModule.getDomainDb('core');
  return dbModule.getDb();
}

/** The process's one-off ledger (built once), or null when this process cannot have one. */
function ledgerOrNull() {
  if (_ledger !== undefined) return _ledger;
  _ledger = null;
  try {
    const { createOneOffLedger } = require('./ledger');
    _ledger = createOneOffLedger({ getDb: coreHandle });
  } catch (error) {
    // REPORT: the ledger is optional bookkeeping; the approval cascade runs without it.
    _warnOnce(`[oneoff] queue-policy ledger unavailable: ${(error && error.message) || error}`);
  }
  return _ledger;
}

function _warnOnce(message) {
  if (_warned) return;
  _warned = true;
  console.warn(message);
}

/**
 * The OPEN attempt row a CTM session belongs to, or null: `spawning|running|ending` (the live
 * states) only — a landed/dropped/reaped row means the queue is done with that session, and its
 * approvals are the human cascade's business again.
 *
 * This is the function lib/oneoff/queue-session-policy.js injects as `oneoffAttemptOf`.
 */
function attemptOf(ctmSessionId) {
  const id = ctmSessionId === undefined || ctmSessionId === null ? '' : String(ctmSessionId);
  if (!id) return null;
  const ledger = ledgerOrNull();
  if (!ledger) return null;
  try {
    const row = ledger.bySession(id);
    return row && ONEOFF_LIVE_STATES.includes(String(row.state || '')) ? row : null;
  } catch (error) {
    // REPORT: an unreadable ledger must never decide an approval — the cascade proceeds as before.
    _warnOnce(`[oneoff] queue-policy ledger read failed: ${(error && error.message) || error}`);
    return null;
  }
}

module.exports = { attemptOf };
