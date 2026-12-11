'use strict';

// The ATTESTED door — the
// third entry onto the owner-asks `_decideAdmitted` tail, for a caller that has ALREADY certified the
// owner's own words (the EM-only lane-hub-access door, lib/api/programs/parts/lane-hub-access.js). It
// runs the SAME tail the owner's click and the uplink door run, so the forward, the queue, the
// holder-side checks and the audit are byte-identical — nothing about `decide()` or `ownerAuthOf` changes.
//
// There is NO `req`: the certified `assert` string (`em-words:<emSessionId>`) rides as the
// forward's `x-ctm-owner-assert` AND the queue entry's client, instead of being minted from a request.
// `assert` must be a non-empty string of at most MAX_ASSERT_LEN chars — the same ceiling
// `captureAssert`/`_dialHeaders` apply — else the call is refused `400 assert_required` and nothing is
// forwarded. NOT reachable from any route: the ONE caller is the door, pinned by a grep test.
//
// LEAF BY CONSTRUCTION (file-size extraction): no requires — the factory hands in the admitted tail.

const MAX_ASSERT_LEN = 120;

/**
 * Build the attested door over the shared admitted tail.
 * @param {(input:{req:null, body:object, assert:string}) => Promise<{status:number, payload:object}>} runAdmitted
 * @returns {(input:{body:object, assert:string}) => Promise<{status:number, payload:object}>}
 */
function createAttestedDoor(runAdmitted) {
  return async function runAttested({ body, assert } = {}) {
    const certified = typeof assert === 'string' ? assert.trim() : '';
    if (!certified || certified.length > MAX_ASSERT_LEN) {
      return { status: 400, payload: { ok: false, error: 'assert_required' } };
    }
    return runAdmitted({ req: null, body, assert: certified });
  };
}

module.exports = { createAttestedDoor, MAX_ASSERT_LEN };
