'use strict';
const S = require('../state');



// Called once at boot from server.js (same TDZ-safe placement as
// wsMiscApi.configure() / wsLifecycleApi.configure()). Every name in
// REQUIRED_DEPS must be present: a missing one is a wiring bug that would
// otherwise surface a thousand lines deep, mid-turn, as an opaque
// "x is not a function" on a user's prompt. Fail loudly, at boot, naming
// every key that is missing.
function configure(deps) {
  if (!deps || typeof deps !== 'object') {
    throw new TypeError('lib/memda/turn.js configure(deps): deps must be an object');
  }
  const missing = S.REQUIRED_DEPS.filter((name) => deps[name] === undefined);
  if (missing.length) {
    throw new Error(`lib/memda/turn.js configure(): missing required dependencies: ${missing.join(', ')}`);
  }
  const resolved = {};
  for (const name of S.REQUIRED_DEPS) resolved[name] = deps[name];
  S._deps = Object.freeze(resolved);
}

function _requireConfigured() {
  if (!S._deps) {
    throw new Error('lib/memda/turn.js: configure() must be called before handleMemdaMessageWithTranscriptLease()');
  }
  return S._deps;
}
exports.configure = configure;
exports._requireConfigured = _requireConfigured;
