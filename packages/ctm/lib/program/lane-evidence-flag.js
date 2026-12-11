'use strict';

// The ONE read
// of CTM_PROGRAM_LANE_EVIDENCE.
//
// CTM_PROGRAM_LANE_EVIDENCE — the evidence record + lane.evidence +
// unverified_ready push, default ON via registerFlag + boolFlag(name, true).
//
// WHY A MODULE RATHER THAN A SCATTERED READ. Four files need the same answer in the same release —
// lib/program/board.js (the lane row's `evidence`), lib/program/report.js (the ready report's
// `unverified_ready` + its ONE lane.evidence row), lib/program/watchdog-lane-steps.js (the refusal
// to auto-close an unverified ready) and, later, the review dispatch. One reader means "off" cannot
// mean two different things in two of them (the same argument lib/program/tl-decisions-flag.js makes
// for CTM_PROGRAM_TL_DECISIONS).
//
// WHAT OFF MEANS. With the flag OFF: no `evidence` key on a board lane row, no
// `unverified_ready` on the report row, no `lane.evidence` event, and the ready auto-close behaves
// exactly as it did before this change — i.e. every touched surface is byte-for-byte what it was.
//
// The read goes through lib/env-flags.js (tools/flag-lint.js refuses a new raw `process.env.CTM_*` read
// outside it), is taken at CALL time — never memoized at module load — so a test can flip it
// per-process and a long-lived server picks up what the operator set before boot. `boolFlag(name,
// true)` is the canonical truthiness parser: unset, '' and '1'/'true'/'yes'/'on' are ON (the source
// default), and '0'/'false'/'no'/'off' are OFF.

const { boolFlag, registerFlag } = require('../env-flags');

registerFlag('CTM_PROGRAM_LANE_EVIDENCE', {
  kind: 'bool',
  default: true,
  desc: 'CTM derives a lane '
    + 'evidence record (branch/tip, the landing job(s) the lane named, whether the tip is on main, '
    + 'the post-merge verdict) from state it already owns, exposes it as `lane.evidence` on the board '
    + 'and on a ready report, flags a ready with nothing checkable as unverified_ready and delivers '
    + 'that ONE fact to the EM, and refuses to auto-close such a lane. 0 restores the pre-change '
    + 'behaviour: no evidence record, no unverified flag, no lane.evidence row.',
});

/** The switch. True (the source default) = the lane evidence record is ON. */
function laneEvidenceEnabled() {
  return boolFlag('CTM_PROGRAM_LANE_EVIDENCE', true);
}

module.exports = { laneEvidenceEnabled };
