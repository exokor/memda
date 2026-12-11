'use strict';

// The one flag for the automatic main machine, `CTM_AUTO_MAIN_MACHINE`, default ON in source.
//
// When the owner's OWN request forms a pool (`create`/`adopt-legacy`) or promotes this machine to
// hub, and no population assignment exists yet, the server names the single enabled hub as the main
// machine (the population coordinator) inside that same request. There is NO background election: the
// owner's own click is the choice, and an existing assignment is never overwritten.
//
// It gates exactly the server step (`ensureAutomaticMainMachine`) — nothing else. The client
// redesign ships without a flag (replace in place), so this flag is server-only.
//
// Registered through lib/env-flags.js so the raw `process.env.CTM_AUTO_MAIN_MACHINE` read lives in
// exactly one place (tools/flag-lint.js) and the truthiness parser is the shared one.

const { boolFlag, registerFlag } = require('./env-flags');

registerFlag('CTM_AUTO_MAIN_MACHINE', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'Automatic main machine: inside the owner\'s own pool-create / adopt-legacy / promote / finish request the server pins the single enabled hub as the population coordinator when no assignment exists; 0 skips the step (state disabled) and writes nothing',
});

/** True unless `CTM_AUTO_MAIN_MACHINE` is set to a falsy token. Default ON (`!== '0'`). */
function autoMainMachineEnabled() {
  return boolFlag('CTM_AUTO_MAIN_MACHINE', true);
}

module.exports = {
  autoMainMachineEnabled,
};
