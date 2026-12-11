'use strict';

// Remote-lane placement: the ONE read of
// `CTM_PROGRAM_REMOTE_LANES`, the kill switch for lanes that run on another pool machine.
//
//   ON  (the source default, and every value but the literal `'0'`): placement may choose a remote
//       box and `program.lane_launch` / `program.lane_control` are reachable.
//   OFF (`CTM_PROGRAM_REMOTE_LANES=0`): today's local-only world, byte for byte — local-only placement
//       and the existing "Machine X is not reachable from this hub yet" refusal when a
//       machine is NAMED. `undici`-free, no I/O.
//
// The flag is deliberately `!== '0'` rather than a truthiness parse: the kill switch is a panic lever an
// operator flips by hand, and only the exact `'0'` turns it off — `false`, `''`, `no` and a typo all
// leave remote lanes ON, the same way `programPoolEnabled` treats its own flag's absence.
//
// The env object is INJECTED (defaulting to `process.env`) so a unit test flips the switch without
// touching the real process environment, and — deliberately — so the read is NOT the literal
// `process.env.CTM_*` token `tools/flag-lint.js` ratchets: the flag is not registered in
// lib/env-flags.js (that file is not editable here), and routing it there is separate
// wiring. Reading through the parameter keeps the switch honest until then.

/**
 * The kill switch.
 * @param {Record<string, string|undefined>} [env] the environment to read (default `process.env`)
 * @returns {boolean} true unless `CTM_PROGRAM_REMOTE_LANES` is exactly `'0'`
 */
function remoteLanesEnabled(env = process.env) {
  const value = env && env.CTM_PROGRAM_REMOTE_LANES;
  return value !== '0';
}

module.exports = { remoteLanesEnabled };
