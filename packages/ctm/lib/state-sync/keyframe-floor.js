'use strict';
// Replaces lib/state-sync/keyframe-req-throttle.js's 15s/2s
// coalescing-with-NACK admission for the keyframe-req path with the simple 0.9.33-shaped rule --
// a trailing floor. Every keyframe-req is eventually relayed exactly once; none is ever dropped
// or NACKed. Pure decision logic (no timers, no socket) so it is testable standalone and callable
// from the delivery-chaos harness's server layer, same house pattern as the throttle module it
// replaces.
//
// `map` is caller-owned (one per ws connection, dies with the socket) keyed by sessionId.
const KEYFRAME_FLOOR_MS = 250;

function decideKeyframeFloor(map, sessionId, now, floorMs = KEYFRAME_FLOOR_MS) {
  if (!(map instanceof Map)) throw new TypeError('decideKeyframeFloor requires a Map');
  if (!sessionId) return { action: 'send' };
  const at = Number(now) || 0;
  const prior = map.get(sessionId);
  const lastSentAt = Number(prior && prior.lastSentAt);
  if (!prior || !Number.isFinite(lastSentAt) || at - lastSentAt >= floorMs) {
    map.set(sessionId, { lastSentAt: at });
    return { action: 'send' };
  }
  const dueAt = lastSentAt + floorMs;
  return { action: 'defer', dueInMs: Math.max(0, dueAt - at) };
}

module.exports = { KEYFRAME_FLOOR_MS, decideKeyframeFloor };
