'use strict';

// Probe (mouse-mode handoff): a SUCCESSOR host is spawned by the old host, so it has no IPC channel to
// the server, and while it restores its sessions it has no control connection either. Probe frames it
// emits in that window (`host-diagnostic`, and the seed feed's `mirror-mode-change` wrapped in a
// `headless-message`) would be written nowhere. The manager's dial also ignores every frame that
// arrives before the `state` reply (lib/session-host-manager.js _dialControlSocketWithRetry), so the
// hold is released AFTER `state` has been written on the first CONTROLLER hello, not before.
// Report-only: holds a bounded list of observation frames, never touches any other frame.
const MAX_HELD = 200;

function isProbeFrame(msg) {
  if (!msg || typeof msg !== 'object') return false;
  return msg.type === 'host-diagnostic'
    || (msg.type === 'headless-message' && !!msg.message && msg.message.type === 'mirror-mode-change');
}

// `active` is true only for a handoff successor; any other host never holds anything.
function createProbeFrameHold({ active, sendNow }) {
  let holding = !!active;
  let held = [];
  return {
    // true when the frame was taken (to be delivered by release())
    hold(msg) {
      if (!holding || !isProbeFrame(msg)) return false;
      if (held.length < MAX_HELD) held.push(msg);
      return true;
    },
    release() {
      holding = false;
      const batch = held;
      held = [];
      for (const msg of batch) sendNow(msg);
    },
    heldCount: () => held.length,
  };
}

module.exports = { createProbeFrameHold, isProbeFrame, MAX_HELD };
