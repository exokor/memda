'use strict';

// The reconcile sweep piggybacks a resume-projection republish onto its existing
// cadence for any session whose resume attempt hasn't reached a terminal phase — so a client
// that missed the edge-triggered broadcast (e.g. attached during a gap, or the transition raced
// a dropped socket) eventually self-heals instead of staying stuck on a stale projection forever.
// Throttled independently of the sweep's own interval so the piggyback never republishes more
// often than the ≤1-per-5s budget even if the sweep cadence itself changes.
//
// Pure/isomorphic on purpose: no session/server access, just the throttle decision, so it can be
// unit-tested without booting the server (see tests/resume-projection-delivery.test.js).
function shouldRepublishResumeProjection(lastAt, nowMs, intervalMs) {
  const last = Number(lastAt) || 0;
  const now = Number(nowMs) || 0;
  const interval = Math.max(0, Number(intervalMs) || 0);
  if (last <= 0) return true;
  return (now - last) >= interval;
}

module.exports = { shouldRepublishResumeProjection };
