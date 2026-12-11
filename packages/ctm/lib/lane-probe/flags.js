'use strict';

// The PROBE DOOR flag family.
//
// This is the ONE module that registers `CTM_PROBE_DOOR`, and it is deliberately NOT
// lib/lane-review/final-review-flag.js (which another lane owns). Registration
// rides the shared env-flags singleton (tools/lib-env-flags-core.js) exactly like every other CTM flag,
// so the new name is one registered spec, not a second ad-hoc truthiness parser (tools/flag-lint.js).
//
// CTM_PROBE_DOOR is DEFAULT ON in source: an explicit falsy token ('0'/'false'/'no'/'off') makes
// `probeDoorEnabled()` false, and the door then answers `{ ok:false, reason:'door_unavailable' }`
// without running anything. Nothing is mounted on the caller's side in that state,
// but the route itself is the flag's first reader.

const flags = require('../env-flags');

flags.registerFlag('CTM_PROBE_DOOR', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'The probe door (POST /api/lane-probe/run + the ctm-probe-mcp stdio shim) serves test/probe runs to leads and workers; 0 answers door_unavailable and mounts nothing',
});

/** True unless `CTM_PROBE_DOOR` is a falsy token. Read at CALL time, never memoized. */
function probeDoorEnabled() {
  return flags.boolFlag('CTM_PROBE_DOOR', true);
}

module.exports = {
  ...flags,
  probeDoorEnabled,
  FLAG_NAME: 'CTM_PROBE_DOOR',
};
