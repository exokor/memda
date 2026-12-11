'use strict';

// The ONE read of CTM_PROGRAM_LANE_REVIEW. The flag gates the review worker
// dispatch on ready (risky|design) and defaults ON via registerFlag + boolFlag(name, true).
//
// WHY A MODULE RATHER THAN A READ AT EACH DOOR. Three surfaces ask the same question in the same release
// and "off" must mean ONE thing in all three: lib/program/lane-review.js#createLaneReviewStep (the tick
// dispatches nothing and settles nothing), lib/program/lane-evidence-readers.js#createReadLaneReview
// and
// lib/program/watchdog-wiring.js (the production launcher is never even constructed). This is the same
// argument lib/program/lane-evidence-flag.js, lib/program/lane-end-gate-flag.js and
// lib/program/lane-criteria-flag.js make for their own switches.
//
// WHAT OFF MEANS. With CTM_PROGRAM_LANE_REVIEW=0: no review worker is ever dispatched, nothing
// is written to program_lanes.review_json, and the derived evidence record reads `review:null` — i.e.
// the earlier board, report and lane_end payloads are byte-for-byte what they were.
//
// The read goes through lib/env-flags.js (tools/flag-lint.js refuses a new raw `process.env.CTM_*` read
// outside it) and is taken at CALL time — never memoized at module load — so a test can flip it
// per-process and a long-lived server picks up what the operator set before boot. `boolFlag(name, true)`
// is the canonical truthiness parser: unset, '' and '1'/'true'/'yes'/'on' are ON (the source default),
// and '0'/'false'/'no'/'off' are OFF. An injected `env` (the tick's own `deps.env`, exactly as
// lib/program/progress-ledger-flag.js takes one) is parsed by its OWN flags instance — the same parser,
// never a second reading of the same name.

const { boolFlag, createEnvFlags, registerFlag } = require('../env-flags');

registerFlag('CTM_PROGRAM_LANE_REVIEW', {
  kind: 'bool',
  default: true,
  desc: 'On a lane\'s '
    + '`ready` report for a risky|design lane (or one the EM asks for), CTM dispatches exactly ONE '
    + 'read-only review worker against the lane\'s worktree and its done_criteria, and records the '
    + 'verdict on the lane (`program_lanes.review_json`) so the EM reads a verdict and never a diff. A '
    + 'worker that fails or times out records verdict \'unknown\'. The review never gates `land submit` '
    + 'and never touches the landing queue. 0 restores the pre-change behaviour exactly: no dispatch, no '
    + 'review record, and `review:null` on the evidence record.',
});

/**
 * The review-dispatch switch. True (the source default) = the ready-time review dispatch is ON.
 * @param {object} [env] an injected env (the tick's own); omitted reads the process env
 * @returns {boolean}
 */
function laneReviewEnabled(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return boolFlag('CTM_PROGRAM_LANE_REVIEW', true);
  return createEnvFlags({ env: source, warn: () => {} }).boolFlag('CTM_PROGRAM_LANE_REVIEW', true);
}

module.exports = { laneReviewEnabled };
