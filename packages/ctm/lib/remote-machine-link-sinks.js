'use strict';

// The hub-side
// SINKS of the two session-less frames lib/remote-machine-link.js routes that carry no session and no
// relay payload of their own -- a box's Review-registry hint (`review-projects-updated`) and a box's
// whole-set owner-ask snapshot (`owner-asks`). Both are per-machine HINTS (never relayed to a browser
// as-is), so the link hands each to its own store and stops.
//
// WHY BESIDE THE LINK, NOT INSIDE IT. `lib/remote-machine-link.js` is at its 1,500-line cap, and its
// two branches were the only free lines. Moving them here together is a PURE EXTRACTION: the
// per-machine calls (`reviewSink.noteReviewFrame`, `noteFrame`) and their order are unchanged, and
// `route()` returns whether it consumed the frame so the handler's `return` stays where it was.
//
// Module state, not a deps field: the link's production dep object is memoized once and must read the
// sink at CALL time (both are set at boot -- see server/init/12.js and server/init/13.js).

const reviewSink = require('./remote-machine-link-review-sink');

// The hub's owner-ask store (lib/owner-asks-hub.js's own return value: `noteFrame` + `noteLinkDown`),
// assigned whole -- never a bare callback, because a machine has TWO events (a frame arrived, its link
// went away) and they are not the same call. Non-object clears it, so a hub without the store wired is
// silent rather than broken (the same contract as `setReviewProjectsSink` / `setDiagnosticsSink`).
let _ownerAskSink = null;

/** Set the hub's owner-ask store (`{ noteFrame, noteLinkDown }`), or clear it with anything else. */
function setOwnerAskSink(fn) {
  _ownerAskSink = fn && typeof fn === 'object' && typeof fn.noteFrame === 'function' ? fn : null;
}

/**
 * Route ONE upstream frame to its per-machine sink.
 *
 * @returns {boolean} true iff this module consumed the frame (the caller must `return`). Both types
 *   are consumed even with NO sink wired: the box has already paid the tunnel cost, and reporting a
 *   frame unrouted on a hub that merely has the store unwired would be noise, not a fault.
 */
function route(link, frame) {
  if (!frame || typeof frame !== 'object' || !link) return false;
  if (frame.type === 'review-projects-updated') {
    reviewSink.noteReviewFrame(link.machineInstanceId, frame);
    return true;
  }
  if (frame.type === 'owner-asks') {
    if (_ownerAskSink) {
      try {
        _ownerAskSink.noteFrame(link.machineInstanceId, frame);
      } catch {
        // expected: a store fault must never break the link's frame loop (the next snapshot heals it)
      }
    }
    return true;
  }
  // A box's
  // whole-set owner-presence frame. lib/owner-presence-link.js validates/dedups it in the pure model
  // and forwards the accepted frame on this hub's other admitted CONTROL legs; `viaInstanceId` is the
  // DELIVERING link's peer id (the last element of `hops` must equal it). The frame is consumed either
  // way, and a fault here never escapes into the link's frame loop.
  // A box's whole-set
  // phone-pairing snapshot, pushed up every authenticated CONTROL socket by lib/phone-pairing-push.js.
  // The hub store (lib/phone-pairing-hub.js) validates it in the pure model — keyed by the DELIVERING
  // link's authenticated peer id, never the frame's own `machine` claim — and lib/phone-access.js reads
  // the accepted answer back through its `freshAnswer` seam. Consumed either way; a fault here
  // never escapes into the link's frame loop.
  if (frame.type === 'phone-pairing') {
    let hubStore = null;
    try {
      hubStore = require('./phone-pairing-hub').getPairingHubStore();
    } catch {
      hubStore = null; // expected: no pairing-push lane in this process changes nothing about the frame
    }
    if (hubStore && typeof hubStore.noteFrame === 'function') {
      try {
        hubStore.noteFrame(link.machineInstanceId, frame);
      } catch {
        // expected: a store fault must never break the link's frame loop (the next frame heals it)
      }
    }
    return true;
  }
  if (frame.type === 'owner-presence') {
    let presenceLink = null;
    try {
      presenceLink = require('./owner-presence-link');
    } catch {
      presenceLink = null; // expected: no presence lane in this process changes nothing about the frame
    }
    if (presenceLink && typeof presenceLink.noteFrame === 'function') {
      try {
        presenceLink.noteFrame(frame, { viaInstanceId: link.machineInstanceId });
      } catch {
        // expected: a presence fault must never break the link's frame loop (the next frame heals it)
      }
    }
    return true;
  }
  return false;
}

/**
 * This machine's link is gone. Its owner-ask set is KEPT and marked stale until a snapshot
 * arrives on the next link; only a CONTROL link carries owner-ask frames, so a viewer link's close
 * (which happens per hub socket, with the control link still up) must not mark the machine stale.
 */
function noteLinkDown(link) {
  if (!link || link.kind !== 'control') return;
  if (_ownerAskSink) {
    try {
      _ownerAskSink.noteLinkDown(link.machineInstanceId);
    } catch {
      // expected: a store fault must never break link teardown
    }
  }
  // The SAME control-link teardown drops this machine's pushed pairing answer
  // to non-fresh at once, so the next plan pulls instead of trusting a snapshot from a link that is
  // gone. Only a CONTROL link carries phone-pairing frames (lib/phone-pairing-push.js), so a viewer
  // link's close must not mark it stale. The store is resolved lazily and a fault never escapes.
  let hubStore = null;
  try {
    hubStore = require('./phone-pairing-hub').getPairingHubStore();
  } catch {
    hubStore = null; // expected: no pairing-push lane in this process changes nothing about teardown
  }
  if (hubStore && typeof hubStore.noteLinkDown === 'function') {
    try {
      hubStore.noteLinkDown(link.machineInstanceId);
    } catch {
      // expected: a store fault must never break link teardown
    }
  }
  // The SAME
  // teardown tells the presence lane the leg is gone. Nothing is deleted — the origin's row is KEPT
  // and simply ages to `stale` on the receiver — so this is a record only, and a fault never escapes.
  let presenceLink = null;
  try {
    presenceLink = require('./owner-presence-link');
  } catch {
    presenceLink = null; // expected: no presence lane in this process changes nothing about teardown
  }
  if (presenceLink && typeof presenceLink.noteLinkDown === 'function') {
    try {
      presenceLink.noteLinkDown(link.machineInstanceId);
    } catch {
      // expected: a presence fault must never break link teardown
    }
  }
}

function _resetForTests() {
  _ownerAskSink = null;
}

module.exports = { setOwnerAskSink, route, noteLinkDown, _resetForTests };
