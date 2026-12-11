'use strict';

// The ONE read of CTM_PROGRAM_DONE_CRITERIA.
//
// CTM_PROGRAM_DONE_CRITERIA — done_criteria / ack_criteria / criteria[],
// "default ON via registerFlag + boolFlag(name, true)".
//
// WHY A MODULE RATHER THAN A READ AT EACH DOOR. Four surfaces ask the same question in the same release
// — lib/program/lane-create.js (validate + store the criteria, render the brief's "Definition of done"
// block), lib/program/report.js (validate `criteria[]`, decide `criteria_unacked`), lib/program/board.js
// (publish `criteria[]` + `criteria_acked`) and lib/api/programs/parts/02-handle-post.js (whether the
// route reads the fields off the body at all) — and "off" must mean ONE thing in all four. This is the
// same argument lib/program/lane-evidence-flag.js and lib/program/lane-end-gate-flag.js
// make for their own switches.
//
// WHAT OFF MEANS. With the flag OFF: `done_criteria` is not validated, not stored and not
// rendered, `ack_criteria`/`criteria` are not validated, not stored and not returned, no lane row grows
// a `criteria`/`criteria_acked` key, and nothing writes `criteria_unacked`. The create and report
// payloads and the rendered brief are then BYTE-FOR-BYTE what they were before this change.
//
// The read goes through lib/env-flags.js (tools/flag-lint.js refuses a new raw `process.env.CTM_*` read
// outside it), is taken at CALL time — never memoized at module load — so a test can flip it
// per-process and a long-lived server picks up what the operator set before boot. `boolFlag(name, true)`
// is the canonical truthiness parser: unset, '' and '1'/'true'/'yes'/'on' are ON (the source default),
// and '0'/'false'/'no'/'off' are OFF.

const { boolFlag, registerFlag } = require('../env-flags');

registerFlag('CTM_PROGRAM_DONE_CRITERIA', {
  kind: 'bool',
  default: true,
  desc: 'The definition of '
    + 'done agreed at handoff. `memda_program_lane_create` accepts optional `done_criteria[]` (≤ 8 lines, '
    + '≤ 200 chars each), CTM renders them into the lane brief as C1..Cn verbatim, `memda_program_report` '
    + 'accepts `ack_criteria` (the first report plays them back) and `criteria:[{id, met, evidence}]` '
    + '(the ready report maps each one, `met:null` = unreported), and the board publishes each lane\'s '
    + 'criteria with what the lane reported. 0 restores the pre-change behaviour exactly: no criteria '
    + 'fields on any payload, no brief block, no `criteria_unacked` fact, no board keys.',
});

/** Reads the done-criteria switch. True (the source default) = the definition-of-done fields are ON. */
function doneCriteriaEnabled() {
  return boolFlag('CTM_PROGRAM_DONE_CRITERIA', true);
}

module.exports = { doneCriteriaEnabled };
