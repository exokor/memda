'use strict';

// The box latch.
//
// WHY IT EXISTS. Role class decides which causes may restart a machine, and it reads 'box' when
// this process has recorded a hub hello. The live status().role reads 'none' EXACTLY while a sick
// box's links are down — which is the moment the watchdog needs to know the answer — so the hello
// is latched here at the one place a hub hello is recorded (lib/hub-bridge-box.js noteHello) and
// read back later. "Ever" means this process's first hello, so the latch cannot be un-set by a
// later disconnect.
//
// It lives in its own tiny module because lib/hub-bridge-box.js is at its 1500-line cap: the box
// side gets exactly ONE added line, a call to mark(). Nothing here does I/O, and nothing here is
// imported by the hub side.

let firstAt = null;
let lastAt = null;
let count = 0;

/**
 * Record a hub hello. The first call wins for everHubLinkedAt(); every call refreshes lastAt().
 * @param {number} [now] epoch-ms; the caller passes Date.now()
 * @returns {number} the latched first-hello epoch-ms
 */
function mark(now) {
  const at = typeof now === 'number' && Number.isFinite(now) ? now : 0;
  if (firstAt == null || at < firstAt) firstAt = at;
  lastAt = at;
  count += 1;
  return firstAt;
}

/** @returns {number} the first hub hello's epoch-ms, or 0 when this process never linked a hub. */
function everHubLinkedAt() {
  return firstAt == null ? 0 : firstAt;
}

/** The most recent hello, for diagnostics only. */
function lastHubLinkedAt() {
  return lastAt == null ? 0 : lastAt;
}

/** Test seam: forget every latch. Never called in production paths. */
function _resetForTests() {
  firstAt = null;
  lastAt = null;
  count = 0;
}

module.exports = { mark, everHubLinkedAt, lastHubLinkedAt, _resetForTests };
