'use strict';
const { globalSetup } = require('./dev-server');
const { ensureRunWatchdog } = require('./run-watchdog');

// Arm the hard run ceiling BEFORE starting the dev server: a wedge inside globalSetup itself is one
// of the ways a runner ends up immortal, and a watchdog armed after the thing it guards is useless.
// config.globalTimeout is the graceful ceiling; the watchdog fires only if that never lands.
module.exports = async (config) => {
  ensureRunWatchdog(config && config.globalTimeout);
  return globalSetup(config);
};
