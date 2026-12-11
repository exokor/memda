'use strict';

// The 30s
// maintenance-tick reaper used to terminate a WebSocket on a SINGLE missed pong. A
// stalled main loop (GC pause, a busy renderer skipping one event-loop tick under
// memory pressure) misses its own ping/pong
// round-trip exactly like a truly dead client, so a single miss is not failure
// evidence (RFC 6455: liveness is probed, not inferred from one silent
// beat). This module is the pure decision extracted out of the setInterval body in
// server.js so the two-miss threshold is unit-testable without a real WebSocket,
// timers, or wss.clients — the interval body just wires this decision to
// ws.terminate()/ws.ping()/ws._missedPongs.
//
// Flag: CTM_SOCKET_LIVENESS_PONG (default ON, boolFlag default true — off restores
// the earlier single-miss behavior exactly, regardless of missedPongs so far).
const MISSED_PONG_TERMINATE_THRESHOLD = 2;

// reaperDecision({ isAlive, missedPongs, flagEnabled }) -> { terminate, missedPongs }
//   isAlive       — ws.isAlive as set by the last pong (true) / cleared by the last
//                   ping (false) at the top of this same tick, mirroring today's field.
//   missedPongs   — consecutive misses counted so far (0 once a pong has landed).
//   flagEnabled   — CTM_SOCKET_LIVENESS_PONG; false reproduces the exact earlier
//                   single-miss terminate regardless of the running counter.
// Returns the NEXT missedPongs value the caller should store on the socket, and
// whether this tick should terminate instead of pinging again.
function reaperDecision({ isAlive, missedPongs, flagEnabled } = {}) {
  if (isAlive) return { terminate: false, missedPongs: 0 };
  const nextMissedPongs = Math.max(0, Number(missedPongs) || 0) + 1;
  const terminate = flagEnabled === false || nextMissedPongs >= MISSED_PONG_TERMINATE_THRESHOLD;
  return { terminate, missedPongs: nextMissedPongs };
}

module.exports = { MISSED_PONG_TERMINATE_THRESHOLD, reaperDecision };
