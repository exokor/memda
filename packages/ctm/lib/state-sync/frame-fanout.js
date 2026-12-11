'use strict';
// Pure fan-out decision for a state-sync 'frame' message: given a session's client list
// and the frame's targeting (targetClientId set for a single-viewer keyframe, unset for a normal
// broadcast), decide which clients should receive it and whether the WHOLE frame missed everyone.
//
// A targeted keyframe skipping every OTHER client in a multi-viewer session is normal routing, not
// a bug — only a frame that reached ZERO clients is the silent-drop failure mode worth surfacing
// (a mirror can freeze silently with zero console output because
// this fan-out dropped frames with no counter and no log line).
function planFrameFanout(clients, opts) {
  const o = opts || {};
  if (typeof o.isSubscribed !== 'function') {
    throw new TypeError('planFrameFanout requires an isSubscribed authority');
  }
  const isSubscribed = o.isSubscribed;
  const targetClientId = o.targetClientId;
  const targetSocketGeneration = Number(o.targetSocketGeneration || 0);
  const sessionId = o.sessionId;
  const deliverTo = [];
 // Per-client skip
  // reasons for the two skip counters below -- consumed by the caller to stamp a `frame-dropped`
  // trace stage and (for invalid-baseline) the drop counter. targetMismatchSkips stays counter-
  // only (unchanged) since it already feeds the whole-frame `target-mismatch` dropReason.
  const skippedClients = [];
  let targetMismatchSkips = 0;
  let notEligibleSkips = 0;
  for (const client of clients || []) {
    if (targetClientId && client.clientId !== targetClientId) { targetMismatchSkips += 1; continue; }
    if (targetSocketGeneration > 0
        && Number(client.socketGeneration || 0) !== targetSocketGeneration) {
      targetMismatchSkips += 1;
      continue;
    }
    // The invalid-baseline fence gate is deleted -- targeting
    // and subscription are the only eligibility tests. `sessionId` stays a param (targeting keys
    // off it via isSubscribed) even though nothing else here reads it any more.
    if (client.readyState === 1 && isSubscribed(client, sessionId)) {
      deliverTo.push(client);
    } else {
      notEligibleSkips += 1;
      skippedClients.push({ client, reason: 'not-eligible' });
    }
  }
  let dropReason = null;
  if (!deliverTo.length) {
    if (targetClientId && targetMismatchSkips > 0) dropReason = 'target-mismatch';
    else if (notEligibleSkips > 0) dropReason = 'subscribed-miss';
  }
  return { deliverTo, dropReason, skippedClients };
}

module.exports = { planFrameFanout };
