'use strict';

// the one process-wide
// latch a clean exit sets BEFORE closeDb invalidates the instance-identity memo
// (lib/instance-identity-access.js:131). Peer dials that BEGIN after identity is gone would sign
// with an empty key id — where the signer could fall back to the member
// key and a receiver read that key id as a new instance id. Nothing is sent unsigned or under a
// substituted id in place of a real identity, so every member sweep and the credential builder
// check this latch: once it is set, no peer dial starts.
//
// on purpose (dependency-lint, cycle budget 0): no requires and no state beyond one boolean
// so any module — pool-config, pool-credentials, the peer-credential builder, the shutdown
// sequencer — can read it without a cycle. It is process-lifetime state, never persisted; a
// restart is a new process with a fresh latch.

let _shuttingDown = false;

/** Mark this process as shutting down. Idempotent; called once per process, before closeDb. */
function markShuttingDown() {
  _shuttingDown = true;
}

/** True once `markShuttingDown()` has run for this process. */
function shuttingDown() {
  return _shuttingDown;
}

/** Test-only: clear the latch so one test file's shutdown cases cannot leak into the next. */
function _resetForTests() {
  _shuttingDown = false;
}

module.exports = { markShuttingDown, shuttingDown, _resetForTests };
