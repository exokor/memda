'use strict';

// The ONE read
// of CTM_PROGRAM_LANE_END_GATE.
//
// CTM_PROGRAM_LANE_END_GATE — the completed_unverified refusal + adopted_closed,
// "default ON via registerFlag + boolFlag(name, true)".
//
// WHY A MODULE RATHER THAN A READ AT THE DOOR. The flag guards exactly two things and both live in
// lib/program/program-ops.js#laneEnd — the refusal, and the fourth outcome the refusal's alternative
// needs (`adopted_closed`) — but the read is still its own leaf for the same reason
// lib/program/lane-evidence-flag.js is: a flag whose name is spelled in two places is a flag that can
// mean two things. lib/program/lane-end-gate-flag.js is that one spelling.
//
// WHAT OFF MEANS. With the flag OFF the door behaves exactly as it did before this change: the
// three original outcomes (`completed`, `dropped`, `stopped`) are accepted with the same op result and
// write the same row, the refusal text lists the same three names, and `adopted_closed` is refused
// `invalid_request` exactly as an unknown outcome always was. The gate and the fourth outcome are
// one switch because the fourth outcome exists only to say "this lane was adopted for the record,
// which is what the gate would otherwise have asked about" — with the gate off there is nothing for it
// to opt out of.
//
// The read goes through lib/env-flags.js (tools/flag-lint.js refuses a new raw `process.env.CTM_*` read
// outside it), is taken at CALL time — never memoized at module load — so a test can flip it
// per-process and a long-lived server picks up what the operator set before boot. `boolFlag(name, true)`
// is the canonical truthiness parser: unset, '' and '1'/'true'/'yes'/'on' are ON (the source default),
// and '0'/'false'/'no'/'off' are OFF.

const { boolFlag, registerFlag } = require('../env-flags');

registerFlag('CTM_PROGRAM_LANE_END_GATE', {
  kind: 'bool',
  default: true,
  desc: 'The '
    + 'lane_end gate — ending a lane `completed` whose derived evidence record holds nothing a machine '
    + 'can check (no landing job the lane named, no push target, nothing saying its tip is on main) is '
    + 'refused `completed_unverified` unless the EM records `accept_unverified_reason`, and the fourth '
    + 'outcome `adopted_closed` (a lane adopted only for the record) is accepted as its alternative. 0 '
    + 'restores the pre-change door exactly: the three original outcomes, no refusal, no fourth outcome.',
});

/** The switch. True (the source default) = the lane-end gate and `adopted_closed` are ON. */
function laneEndGateEnabled() {
  return boolFlag('CTM_PROGRAM_LANE_END_GATE', true);
}

module.exports = { laneEndGateEnabled };
