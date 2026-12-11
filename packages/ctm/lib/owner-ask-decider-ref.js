'use strict';

// The process-scope holder
// of the ACTIVE owner-ask decider, so a door wired in lib/api/programs (the EM-only lane-hub-access
// door) can reach the ATTESTED entry onto `_decideAdmitted` — it has no `req` to mint an owner-assert
// from, so it hands over the certified `em-words:<emSessionId>` string instead. lib/api/owner-asks.js
// publishes it while `bootOwnerAsks` runs and clears it on stop; a null holder means the owner-asks lane
// is off, exactly like a null `S.ownerAskDecider`. Kept in its own leaf so owner-asks.js stays ≤1500.

let _activeOwnerAskDecider = null;

/** The decider the door reaches, or null when the owner-asks lane is not booted. */
function activeOwnerAskDecider() {
  return _activeOwnerAskDecider;
}

/** Boot wiring: publish the decider `bootOwnerAsks` built (a falsy value clears it). */
function setActiveOwnerAskDecider(decider) {
  _activeOwnerAskDecider = decider || null;
}

module.exports = { activeOwnerAskDecider, setActiveOwnerAskDecider };
