'use strict';

// The hold route's PURE response
// contract, in its own zero-require leaf.
//
// WHY A LEAF. `lib/api/program-publication-hold.js` is the route MODULE: it requires `../../db`, and
// through it the session/transcript stack (db.js -> db/init/01.js -> session-history.js ->
// regex-scan-bound.js). A unit test that only needs to pin this response SHAPE
// (`tests/landing-publication-hold-cli.test.js`) should not drag that graph in — test-reach-lint
// `hubFilesOver25Pct` counts every test file that transitively imports a file, and that route was the
// knife-edge (the repo's own precedent: `lib/program/program-error.js`, extracted from staffing.js for
// exactly this reason). The route module RE-EXPORTS every name here, so a caller that reaches them through
// `require('../lib/api/program-publication-hold')` keeps working unchanged.

/** A per-root state counts as "in force at the integrator". */
const EFFECTIVE_STATES = Object.freeze(['local', 'acknowledged']);

/** The one sentence a non-effective set (or release) reports, so the EM knows what to do. */
const NEXT_STEP =
  'the hold is recorded here and the watchdog re-sends it every few minutes; if it is still not effective after that, check the integrator box is reachable (a mirror forwards over the hub) — until it is acknowledged, the integrator\'s runner can still land this program\'s queued jobs.';
/** The same sentence for the case where this box has no landing root to freeze at all. */
const NEXT_STEP_NO_ROOT =
  'this box has no local lane checkout for the program yet, so there is no landing root to freeze here; the hold is recorded and every lane seeds its repo\'s ledger when it is created.';

/**
 * The POST's response body, from a mirror result. PURE, so the acknowledgement contract is
 * unit-tested directly (`tests/landing-publication-hold-cli.test.js`) instead of only through sqlite.
 *
 * `effective` is "in force at the publishing integrator RIGHT NOW", per landing root. A hold that has
 * not reached the integrator, or was refused there, is still RECORDED (`ok:true`) — this box's guard, the
 * lane markers and the watchdog's re-send keep it moving — but it is NOT yet effective, and the runner on
 * the integrator box can still select this program's queued jobs until the acknowledgement arrives.
 *
 * @param {object} hold the stored hold (`lib/program/publication-hold.js`)
 * @param {{mirrored:string[], mirrorFailures:Array, ledgerWritten:string[],
 *   ledgerFailures:Array, integratorSent:string[], integratorAcked:string[],
 *   integratorFailures:Array, roots:Array}} result `mirrorHoldToLanes`'s value
 */
function holdResponse(hold, result) {
  const r = result && typeof result === 'object' ? result : {};
  const roots = Array.isArray(r.roots) ? r.roots : [];
  const effective = roots.length > 0 && roots.every((entry) => entry && entry.integrator && EFFECTIVE_STATES.includes(entry.integrator.state));
  return {
    ok: true,
    hold,
    effective,
    ...(effective ? {} : { next_step: roots.length ? NEXT_STEP : NEXT_STEP_NO_ROOT }),
    // Per landing root, whether the hold is in force at the integrator that would run the job.
    landing_roots: roots.map((entry) => ({ root: entry.root, role: entry.role, integrator: entry.integrator })),
    mirrored: Array.isArray(r.mirrored) ? r.mirrored : [],
    mirror_failures: Array.isArray(r.mirrorFailures) ? r.mirrorFailures : [],
    // The landing-root ledgers this write reached, and the roots it could not — so the EM's
    // call reports exactly which repos' runner-side freeze was seeded.
    ledger_written: Array.isArray(r.ledgerWritten) ? r.ledgerWritten : [],
    ledger_failures: Array.isArray(r.ledgerFailures) ? r.ledgerFailures : [],
    // The repos whose hold was SHIPPED to the integrator box, and the sends that failed —
    // so a mirror's EM can see whether the integrator's runner-side freeze actually received the write.
    integrator_sent: Array.isArray(r.integratorSent) ? r.integratorSent : [],
    // The subset the integrator ACKNOWLEDGED (its own ledger rename completed).
    integrator_acked: Array.isArray(r.integratorAcked) ? r.integratorAcked : [],
    integrator_failures: Array.isArray(r.integratorFailures) ? r.integratorFailures : [],
  };
}

module.exports = {
  EFFECTIVE_STATES,
  NEXT_STEP,
  NEXT_STEP_NO_ROOT,
  holdResponse,
};
