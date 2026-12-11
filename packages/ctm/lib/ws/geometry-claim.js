'use strict';

// Wire compatibility retains 'terminal-geometry-claim-v2'; ownership and PTY
// resize authority are independent of the activation transaction.

const { registerWsHandlers } = require('../ws-router');
const sessionGeometryAuthorityHandler = require('../session-geometry-authority-handler');

function register() {
  registerWsHandlers('geometry-claim', {
    'terminal-geometry-claim-v2': async (ctx, msg) => {
      sessionGeometryAuthorityHandler.handleSessionGeometryClaim(ctx.ws, msg);
    },
  });
}

module.exports = { register };
