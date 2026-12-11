'use strict';

// The hub's
// per-machine Review-registry push, as lib/remote-machine-link.js sees it. A box's
// `review-projects-updated` names no session, so it was reported unrouted and DROPPED -- a box's
// Review change never reached the hub's Review page. It now routes to this sink
// (`reviewPush.note(machine, frame)`, wired in server/init/12.js), which coalesces per machine and
// fans out to desktops (`review-projects-updated`) and phones (`data-changed`). Module state, not a
// deps field: remote-machine-link's production dep object is memoized once and must read the sink
// at CALL time (it is set at boot). Kept beside the link (not inside it) so that file stays under
// its 1500-line cap.

let _sink = null;

/**
 * Set the sink an upstream `review-projects-updated` frame is handed to, as
 * `(machineInstanceId, frame)`. A non-function clears it (same contract as `setDiagnosticsSink`),
 * so a hub without the push wired is silent rather than broken.
 */
function setReviewProjectsSink(fn) {
  _sink = typeof fn === 'function' ? fn : null;
}

// The box's Review registry changed. The frame is NOT relayed to any browser as-is: it is a
// per-machine HINT (with `count`, never the paths -- see the box's `_broadcastReviewProjectsUpdated`),
// so it goes to the hub's push (lib/review-registry-push.js). A hub with no push wired drops it
// silently rather than reporting it unrouted.
function noteReviewFrame(machineInstanceId, frame) {
  if (_sink) _sink(machineInstanceId, frame);
}

// A (re)connected box INVALIDATES its Review view -- a registry change that happened while
// the link was down was never announced on it, so the hub asks for one refresh per machine per
// hello. Boxing the call keeps a sink fault out of the handshake.
function noteReviewReconnect(machineInstanceId) {
  if (!_sink) return;
  try {
    _sink(machineInstanceId, { type: 'review-projects-updated', generatedAt: Date.now(), reconnect: true });
  } catch { /* expected: a push fault must never break the link handshake */ }
}

module.exports = { setReviewProjectsSink, noteReviewFrame, noteReviewReconnect };
