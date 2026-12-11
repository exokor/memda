'use strict';

const attachment = require('./attachment');
const response = require('./response');

let _getDeps = null;

function configure(getDeps) {
  if (typeof getDeps !== 'function') throw new TypeError('session-create service requires a dependency getter');
  _getDeps = getDeps;
}

function installProviderRuntime(locals) {
  if (!_getDeps) throw new Error('session-create service is not configured');
  const runtime = { ..._getDeps(), ...(locals || {}) };
  attachment.installAttachmentRuntime(runtime);
  response.installResponseRuntime(runtime);
  return runtime;
}

function finalizeProviderSession(runtime, state) {
  const result = response.finalizeProviderSession(runtime, state);
  // lifecycle: observe the existing atomic startup/ownership persistence after the optimistic
  // response — never awaited, so the create path is not blocked and a refresh failure is reported, not raised.
  void runtime.refreshCommittedSessionOwnership?.(state.id, state.startupPersistence);
  return result;
}

module.exports = { configure, installProviderRuntime, finalizeProviderSession };
