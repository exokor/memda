'use strict';

// The one
// flag for the coordinator switch, `CTM_COORDINATOR_SWITCH`, default ON in source.
//
// It gates the whole feature: the per-card "Make coordinator — X" / "Take over as coordinator — X"
// buttons, the switch confirmation dialog, the progress line, and the
// /api/coordinator-switch* routes (which answer 404 when the flag is off). The planning core
// (lib/coordinator-switch.js) is policy-free and is NOT flag-gated — only the surfaces are.
//
// Registered through lib/env-flags.js so the raw `process.env.CTM_COORDINATOR_SWITCH` read lives in
// exactly one place (tools/flag-lint.js) and the truthiness parser is the shared one. Shape copied
// verbatim from lib/auto-main-machine-flag.js.

const { boolFlag, registerFlag } = require('./env-flags');

registerFlag('CTM_COORDINATOR_SWITCH', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'Coordinator switch: per-card Make coordinator / Take over and the reconciled switch behind them; 0 hides the buttons and 404s the switch routes',
});

/** True unless `CTM_COORDINATOR_SWITCH` is set to a falsy token. Default ON. */
function coordinatorSwitchEnabled() {
  return boolFlag('CTM_COORDINATOR_SWITCH', true);
}

module.exports = {
  coordinatorSwitchEnabled,
};
