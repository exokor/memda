'use strict';

// The ONE read of
// CTM_PROGRAM_POOL.
//
// "CTM_PROGRAM_POOL via lib/env-flags.js, default ON in source. OFF: adopt uses today's local
// check, no ops are registered (a peer gets op_unknown), claims are ignored, and stamping keeps
// today's line." This is the first slice, so this module exists now and later work (adopt, ops,
// claims) read the SAME reader rather than re-registering the flag with their own default.
//
// The flag is read at CALL time (never memoized at module load) so a test can flip it per-process
// and a long-lived server picks up the value the operator set before boot; `boolFlag` is the
// canonical truthiness parser (lib/env-flags.js), and the registration here is what keeps the raw
// `process.env.CTM_PROGRAM_POOL` read out of every other file (tools/flag-lint.js).

const { boolFlag, registerFlag } = require('../env-flags');

registerFlag('CTM_PROGRAM_POOL', {
  kind: 'bool',
  default: true,
  desc: 'Owner-stamped program grouping: a machine stamps `program` only on rows for its OWN sessions and a row tagged `machine` keeps the stamp it arrived with; 0 restores the earlier behaviour, where the viewer overwrites every row from its own program_members',
});

/** The switch. True (the source default) = owner-stamped grouping. */
function programPoolEnabled() {
  return boolFlag('CTM_PROGRAM_POOL', true);
}

module.exports = { programPoolEnabled };
