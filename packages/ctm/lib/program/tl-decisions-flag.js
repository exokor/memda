'use strict';

// The ONE read
// of CTM_PROGRAM_TL_DECISIONS — and, beside it, CTM_PROGRAM_EM_ASK_GUARD.
//
// "One flag, default ON in source. `CTM_PROGRAM_TL_DECISIONS`, read
// `process.env.CTM_PROGRAM_TL_DECISIONS !== '0'`. Off: questions behave as today (always
// person/answer, no ledger, no AskUserQuestion denial)."
//
// WHY A MODULE RATHER THAN A SCATTERED READ. Four files need the same answer in the same release —
// lib/program/report.js (the question refusals + the ledger insert), lib/program/stage.js (only an
// open BLOCKING question holds the lane at `person/answer`), lib/program/events.js (the `lane.question`
// producer) and lib/program/watchdog.js (the 10-minute deadline sweep). One reader means "off" cannot
// mean two different things in two of them.
//
// The read goes through lib/env-flags.js (tools/flag-lint.js refuses a new raw `process.env.CTM_*` read
// outside it), is taken at CALL time — never memoized at module load — so a test can flip it
// per-process and a long-lived server picks up what the operator set before boot. `boolFlag(name
// true)` is the canonical truthiness parser: unset, '' and '1'/'true'/'yes'/'on' are ON (the source
// default), and '0'/'false'/'no'/'off' are OFF — the '0' half of the expression exactly, plus the
// spelled-out forms a person is more likely to type.

const { boolFlag, registerFlag } = require('../env-flags');

registerFlag('CTM_PROGRAM_TL_DECISIONS', {
  kind: 'bool',
  default: true,
  desc: 'A TL lane decides inside its '
    + 'envelope, its questions carry a default and a 10-minute EM deadline, and only an open BLOCKING '
    + 'question moves the lane to person/answer. 0 restores the pre-change behaviour: every question '
    + 'holds the lane at person/answer, there is no program_questions ledger and no deadline.',
});

/** The switch. True (the source default) = TL decisions + the question ledger are ON. */
function tlDecisionsEnabled() {
  return boolFlag('CTM_PROGRAM_TL_DECISIONS', true);
}

// The EM ask guard. Registered here beside the
// TL-decisions flag (the module every program guard reader already requires), read through the shared
// truthiness parser — never a raw `process.env.CTM_*` read (tools/flag-lint.js). Default ON; '0' (or
// false/no/off) restores the pre-change pass-through where an EM's AskUserQuestion reached Claude's
// native widget. The read is taken at CALL time so a test can flip it per-process.
registerFlag('CTM_PROGRAM_EM_ASK_GUARD', {
  kind: 'bool',
  default: true,
  desc: 'A program EM\'s AskUserQuestion (PreToolUse) is refused with reason code '
    + 'em_ask_owner, which points the EM at memda_owner_question_open, because a blocking dialog holds '
    + 'its session and CTM cannot deliver lane reports while it is open. 0 restores the pass-through.',
});

/** The switch. True (the source default) = a program EM's AskUserQuestion is refused. */
function emAskGuardEnabled() {
  return boolFlag('CTM_PROGRAM_EM_ASK_GUARD', true);
}

// The EM ask CONVERSION. With the
// guard on and this flag on (its default), the EM branch opens the owner question itself and denies with
// em_ask_converted; '0' restores today's plain em_ask_owner refusal byte-for-byte. Registered here, beside
// the EM ask guard, because this module is the ONE reader of the program guard flags — a read through
// lib/env-flags.js#boolFlag is the canonical accessor (tools/flag-lint.js /
// tools/stabilization-flag-accessors.js), and the read is taken at CALL time so a test can flip it
// per-process.
registerFlag('CTM_PROGRAM_EM_ASK_CONVERT', {
  kind: 'bool',
  default: true,
  desc: 'A program EM\'s AskUserQuestion is converted — CTM opens the owner question from '
    + 'the dialog\'s own question and options and refuses with reason code em_ask_converted, which names '
    + 'the question id, so the EM keeps working and the owner answers the ask on the phone. 0 restores the '
    + 'plain em_ask_owner refusal (the EM re-asks through memda_owner_question_open).',
});

/** The switch. True (the source default) = a program EM's AskUserQuestion becomes an owner question. */
function emAskConvertEnabled() {
  return boolFlag('CTM_PROGRAM_EM_ASK_CONVERT', true);
}

module.exports = { tlDecisionsEnabled, emAskGuardEnabled, emAskConvertEnabled };
