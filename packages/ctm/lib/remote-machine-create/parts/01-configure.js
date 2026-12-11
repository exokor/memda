'use strict';
const S = require('../state');



/** Test/host seam: override any production dependency (db, registry, env, WebSocket, …). */
function configure(deps) {
  S._injected = deps && typeof deps === 'object' ? deps : null;
}
exports.configure = configure;
