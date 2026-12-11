'use strict';

// The ONE read of
// CTM_PROGRAM_FOLLOWUPS.
//
// One flag CTM_PROGRAM_FOLLOWUPS (default ON: process.env.CTM_PROGRAM_FOLLOWUPS
// !== '0'). Off: the lane_end refusal is not enforced, the sweeps emit nothing, and the table and tools still
// work.
//
// WHY A MODULE RATHER THAN A SCATTERED READ. The flag gates four later changes — the
// lane_end refusal, the ready+push filing, the ruling sweep and the
// sweeps — each of which reads it in a different file. One reader means "off" cannot
// mean two different things in two of them (the same argument
// lib/program/lane-end-gate-flag.js makes for CTM_PROGRAM_LANE_END_GATE).
//
// WHAT OFF MEANS. The record and its core module are NOT gated: the `program_followups` table,
// the store ops and lib/program/followups.js keep working (a caller may still add/settle/list). Only
// the ENFORCEMENT and the EM/OWNER NOTICES that the later changes add are gated — so with the flag off this
// change is byte-for-byte what it was, and a database that never flips it on grows nothing new
// but never loses the record either.
//
// The read goes through lib/env-flags.js (tools/flag-lint.js refuses a new raw `process.env.CTM_*`
// read outside it), is taken at CALL time — never memoized at module load — so a test can flip it
// per-process and a long-lived server picks up what the operator set before boot. `boolFlag(name,
// true)` is the canonical truthiness parser: unset, '' and '1'/'true'/'yes'/'on' are ON (the source
// default), and '0'/'false'/'no'/'off' are OFF.

const { boolFlag, registerFlag } = require('../env-flags');

registerFlag('CTM_PROGRAM_FOLLOWUPS', {
  kind: 'bool',
  default: true,
  desc: 'The program follow-up '
    + 'record — the durable "pending next" item an ended lane or a pending owner-go files — and the '
    + 'enforcement/notices built on it (the lane_end refusal, the sweeps and notices). 0 '
    + 'restores the pre-change behaviour exactly: no refusal, no notice, while the table and tools '
    + 'still work.',
});

/** The switch. True (the source default) = the follow-up enforcement and notices are ON. */
function programFollowupsEnabled() {
  return boolFlag('CTM_PROGRAM_FOLLOWUPS', true);
}

module.exports = { programFollowupsEnabled };
