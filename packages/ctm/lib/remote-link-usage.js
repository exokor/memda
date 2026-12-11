'use strict';

// The link
// USAGE ledger — who is currently keeping a remote-machine CONTROL link alive, and the 60 s idle
// close that only runs when EVERY user is gone.
//
// WHY THIS FILE EXISTS. lib/remote-machine-link.js owned exactly two usage kinds (viewer sessions
// and in-flight catalog requests) and closed the socket itself on idle; this module adds two PURPOSE holds
// — `ambient` (this machine's coordinator interest in the mesh) and `bridge` (a box→hub
// `hub-bridge-request` op in flight) — and the rule that a release must NOT force the socket shut
// while some other user still holds it. That is a distinct, small responsibility, so it lives here
// and the relay re-uses it from its original call sites.
//
// DI ONLY. Nothing in this file imports the link module, a timer library or a logger: `closeLink`,
// the idle constant and the timer functions arrive through the caller's resolved deps (`d`), so a
// unit test can drive a fake clock and a stub close and never touch a socket. A purpose hold is
// released by an IDEMPOTENT closure — a second release is a no-op, so a `finally` and a defensive
// path can both run.
//
// Hub desktop parity adds the `warm` purpose:
// a VIEWER link whose last viewer left is held 15 min (`holdWarm` / `idleOrWarm`) instead of arming
// the 60 s idle, so an off-LAN tab switch or a hidden window does not pay a 1.5–19.7 s redial.

// The original 60 s idle close (lib/remote-machine-link.js's IDLE_CLOSE_MS). Exported so the relay
// keeps publishing the same number it always did.
const IDLE_CLOSE_MS = 60000;

// The purpose vocabulary is CLOSED — `ambient` (the mesh coordinator's interest
// in this link) and `bridge` (a box→hub `hub-bridge-request` op in flight). A hold is only ever
// RELEASED by name, so an unknown name (a typo, a number, a name a caller sliced/coerced) would be a
// hold nothing can find again; it is refused outright and NOTHING is mutated.
// Hub desktop parity adds `warm`: a VIEWER link
// that just lost its last viewer is held this long before it closes, because off-LAN a redial costs
// 1.5–19.7 s and 28 of 41 viewer opens on were redials of a link closed 60 s earlier.
const PURPOSES = Object.freeze(['ambient', 'bridge', 'warm']);
const VIEWER_WARM_IDLE_MS = 900_000;
const PURPOSE_NAMES = new Set(PURPOSES);

function _num(value) {
  return Number(value) || 0;
}

/** Does ANY user still hold this link? Viewers, an in-flight catalog request, or a purpose hold. */
function hasUsers(link) {
  if (!link) return false;
  if (link.viewers && typeof link.viewers.values === 'function') {
    for (const viewers of link.viewers.values()) {
      if (viewers && viewers.size > 0) return true;
    }
  }
  if (_num(link.catalogUsers) > 0) return true;
  return _num(link.purposeUsers) > 0;
}

/** Held purpose names, sorted — diagnostics and tests, never a decision input. */
function heldPurposes(link) {
  if (!link || !link.purposes || typeof link.purposes.keys !== 'function') return [];
  return [...link.purposes.keys()].sort();
}

/** How many holds one purpose name currently has on this link (0 when none). */
function purposeCount(link, purpose) {
  if (!link || !link.purposes || typeof link.purposes.get !== 'function') return 0;
  return Math.max(0, _num(link.purposes.get(String(purpose))));
}

function clearIdleClose(link, d) {
  if (!link || !link.idleTimer) return;
  try { d.clearTimeoutFn(link.idleTimer); } catch { /* expected: the injected idle timer already fired */ }
  link.idleTimer = null;
}

/**
 * Arm the 60 s idle close UNLESS some user is still here. Holding a purpose cancels the timer (see
 * `holdPurpose`), so a link with a live hold simply never arms one; the timer callback rechecks
 * EVERY user kind before closing, because a viewer or a catalog request can arrive inside the window.
 */
function maybeScheduleIdleClose(link, d) {
  if (!link) return;
  if (hasUsers(link)) return;
  if (link.idleTimer || link.closed) return;
  const ms = Number(d.idleCloseMs || IDLE_CLOSE_MS) || IDLE_CLOSE_MS;
  const timer = d.setTimeoutFn(() => {
    link.idleTimer = null;
    if (link.closed) return;
    if (hasUsers(link)) return; // someone came back during the idle window
    const close = typeof d.closeLink === 'function' ? d.closeLink : null;
    if (typeof close === 'function') close(link);
  }, ms);
  if (timer && typeof timer.unref === 'function') timer.unref();
  link.idleTimer = timer;
}

/** Drop ONE hold of `purpose` and arm the original idle close only when ALL users are gone. */
function releasePurpose(link, purpose, d) {
  if (!link || !link.purposes) return;
  const name = String(purpose);
  const held = purposeCount(link, name);
  if (held <= 0) return;
  if (held === 1) link.purposes.delete(name);
  else link.purposes.set(name, held - 1);
  link.purposeUsers = Math.max(0, _num(link.purposeUsers) - 1);
  maybeScheduleIdleClose(link, d);
}

/**
 * Take ONE hold of a CLOSED purpose name (`PURPOSES`). An INVALID `purpose` is refused with `null`
 * and no mutation at all (no counter, no map entry, no timer change), so a hold always has a name the
 * release path can produce again. Returns an IDEMPOTENT release closure, or null when the link is
 * already gone. Holding cancels the idle timer; the release arms the original 60 s idle only once
 * every user has gone.
 */
function holdPurpose(link, purpose, d) {
  if (!link || link.closed) return null;
  if (!PURPOSE_NAMES.has(purpose)) return null; // the ORIGINAL value only: no String()/trim/slice coercion
  const name = purpose;
  if (!link.purposes || typeof link.purposes.set !== 'function') link.purposes = new Map();
  link.purposes.set(name, purposeCount(link, name) + 1);
  link.purposeUsers = _num(link.purposeUsers) + 1;
  clearIdleClose(link, d);
  let released = false;
  const release = () => {
    if (released) return false;
    released = true;
    releasePurpose(link, name, d);
    return true;
  };
  release.purpose = name;
  release.link = link;
  return release;
}

/** Drop every purpose hold (link teardown / test reset). Never closes the link: the caller owns that. */
function releaseAllPurposes(link) {
  if (!link) return;
  _clearWarmTimer(link);
  link.purposes = new Map();
  link.purposeUsers = 0;
}

// ---------------------------------------------------------------------------------------------
// Hub desktop parity: the `warm` hold.
// ---------------------------------------------------------------------------------------------

/** "flags default ON in source": `CTM_HUB_DESKTOP_PARITY=0` restores today's 60 s close. */
function parityEnabled(env = process.env) {
  return String((env && env.CTM_HUB_DESKTOP_PARITY) || '') !== '0';
}

/** Does any hub socket still VIEW a session on this link? (Catalog/purpose users are not viewers.) */
function hasViewers(link) {
  if (!link || !link.viewers || typeof link.viewers.values !== 'function') return false;
  for (const viewers of link.viewers.values()) {
    if (viewers && viewers.size > 0) return true;
  }
  return false;
}

function _clearWarmTimer(link) {
  if (!link || !link.warmTimer) return;
  const clear = typeof link.warmClearFn === 'function' ? link.warmClearFn : clearTimeout;
  try { clear(link.warmTimer); } catch { /* expected: the injected warm timer already fired */ }
  link.warmTimer = null;
}

/** Drop the ONE `warm` hold WITHOUT arming the 60 s idle (the caller decides what follows). */
function _dropWarmHold(link) {
  if (purposeCount(link, 'warm') <= 0) return false;
  link.purposes.delete('warm');
  link.purposeUsers = Math.max(0, _num(link.purposeUsers) - 1);
  return true;
}

/**
 * hold `warm` on `link` (at most ONE warm hold per link) and arm its VIEWER_WARM_IDLE_MS timer.
 * When it fires the hold is dropped and, if no user of any kind is left, the link closes through the
 * injected `d.closeLink` — the same close the 60 s idle runs, so the link is gone at 15 min, not 16.
 *
 * `opts.refresh` re-arms an already-armed timer (a prewarm: the owner is pointing at this box right
 * now). Without it an existing warm deadline is KEPT, so a view frame that merely re-touches a link
 * nobody watches cannot keep a box the owner stopped using warm forever.
 * @returns {boolean} true when the link now holds `warm`
 */
function holdWarm(link, d, opts) {
  if (!link || link.closed) return false;
  const refresh = !!(opts && opts.refresh);
  if (purposeCount(link, 'warm') > 0 && link.warmTimer && !refresh) {
    clearIdleClose(link, d);
    return true;
  }
  if (purposeCount(link, 'warm') <= 0 && !holdPurpose(link, 'warm', d)) return false;
  clearIdleClose(link, d);
  _clearWarmTimer(link);
  const ms = Number(d.viewerWarmIdleMs || VIEWER_WARM_IDLE_MS) || VIEWER_WARM_IDLE_MS;
  const timer = d.setTimeoutFn(() => {
    link.warmTimer = null;
    if (link.closed) return;
    _dropWarmHold(link);
    if (hasUsers(link)) return; // a viewer came back, or a catalog/purpose user still holds it
    if (typeof d.closeLink === 'function') d.closeLink(link);
  }, ms);
  if (timer && typeof timer.unref === 'function') timer.unref();
  link.warmTimer = timer;
  link.warmClearFn = d.clearTimeoutFn;
  return true;
}

/** Cancel the warm timer and drop `warm` (a viewer arrived: the viewer is the user now). */
function releaseWarm(link, d) {
  if (!link) return;
  _clearWarmTimer(link);
  _dropWarmHold(link);
  clearIdleClose(link, d);
}

/**
 * The idle call sites of lib/remote-machine-link.js (releaseViewer, the forward-only touch and the
 * view reconcile): a LIVE viewer link with no viewer left holds `warm` when the parity flag
 * is on; every other link — a control link, a link still viewed, the flag off — takes the original
 * `maybeScheduleIdleClose` unchanged.
 */
function idleOrWarm(link, d) {
  if (link && link.kind === 'viewer' && !link.closed && !hasViewers(link) && parityEnabled(d && d.env)) {
    holdWarm(link, d);
    return;
  }
  maybeScheduleIdleClose(link, d);
}

module.exports = {
  IDLE_CLOSE_MS,
  PURPOSES,
  hasUsers,
  heldPurposes,
  purposeCount,
  clearIdleClose,
  maybeScheduleIdleClose,
  releasePurpose,
  holdPurpose,
  releaseAllPurposes,
  VIEWER_WARM_IDLE_MS,
  parityEnabled,
  hasViewers,
  holdWarm,
  releaseWarm,
  idleOrWarm,
};
