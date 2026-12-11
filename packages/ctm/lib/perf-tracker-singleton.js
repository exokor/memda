'use strict';

// Main-thread stall rows name the running code: the ONE place a lib module resolves the perf
// tracker. `lib/perf-tracker.js` is a process singleton, so a lazy `require` here reaches the same
// instance the server assigns to `S._perfTracker` (server/init/01.js) and whose op-stamp buffer the
// watchdog worker reads — no wiring through the callers that construct those modules. Cached because
// the frame path resolves it per call; a module that fails to load resolves to null (the call sites
// then run unwrapped) rather than throwing out of a hot path.
let _module;
let _resolved = false;
function perfTrackerSingleton() {
  if (!_resolved) {
    _resolved = true;
    try { _module = require('./perf-tracker'); } catch { _module = null; }
  }
  return _module;
}

// Hold `host:frame:<type>` for the SYNCHRONOUS dispatch of one host frame. The manager's frame seams
// and `HostedPtyAdapter#_handleChildMessage` both funnel here, and a manager-routed frame reaches both
// in turn — the re-entrancy counter keeps that ONE stamp on the hottest path instead of two (the stamp
// is released at the first await, exactly like every other `wrap()`).
let _frameDepth = 0;
function withHostFrameOp(tracker, msg, fn) {
  if (typeof tracker?.runSyncProbed !== 'function' || !msg || typeof msg.type !== 'string' || _frameDepth > 0) return fn();
  _frameDepth += 1;
  try {
    return tracker.runSyncProbed(`host:frame:${msg.type}`, fn);
  } finally {
    _frameDepth -= 1;
  }
}

module.exports = { perfTrackerSingleton, withHostFrameOp };
