'use strict';

// "the live route wins
// immediately".
//
// Observed: the coordinator's control link to a member started
// dialling the member's persisted (black-holed) direct url at 17:48:16.770; the member's pool uplink
// re-attached at 17:48:17.474, which made the loopback egress `http://127.0.0.1:<port>` the
// machine's live view url. Nothing re-aimed the in-flight dial, so it ended only on the kernel
// connect timeout at ageMs=134731 — while a healthy route existed one poll away.
//
// This module owns BOTH halves of "which address does a hub-side link dial", and lives beside
// lib/remote-machine-link.js because that file is at its 1,500-line cap (tools/file-size-lint.js):
//
//   * `refreshDialUrl(link, d)` — the helper, moved here VERBATIM (same name, same
//     behaviour, same call site inside `_dial`) so the re-aim wiring below fits in that file;
//   * `retargetMachine(machineId, deps)`: every NOT-ready link of `machineId` (control AND
//     viewer) whose dial address is stale abandons that dial and dials the machine's CURRENT view url
//     now, instead of waiting for the kernel connect timeout.
//
// It never requires lib/remote-machine-link.js back: the core's helpers (`listLinks`, `dial`,
// `report`, the deps factory) arrive through `deps`, so lib/** stays acyclic
// (tools/dependency-lint.js).
//
// The route-retarget work lives here too, for the
// same reason: "start from the route that last worked". Three seams, all of them called BY the core
// file (which is at its 1,500-line cap and may gain at most three lines — one call each):
//
//   * `awaitingUplink(link, d, dial)` — the dial-path gate. `_dial` calls it right where it calls
//     `refreshDialUrl`: when this machine's last READY route was its uplink and no reach link overlays
//     the machine's view row right now, the dial is POSTPONED (no socket constructed) for a bounded
//     UPLINK_WAIT_MS, because the member is only reachable through an uplink that is about to
//     re-attach. The timer dials the persisted url when it expires.
//   * `noteLinkReady(link, d)` — the ready transition: record which transport this route was, clear a
//     pending uplink wait, and let the NEXT dial wait again.
//   * `clearUplinkWait(link, d)` — `closeLink` cleanup (a closed link holds no armed timer).
//
// `retargetMachine` gains the fourth rule: a link already in `awaiting_uplink` whose view url MOVED
// (the uplink attached and published its loopback egress) stops waiting and dials that egress NOW; a
// route event that leaves the view url where it was — `live:false`, i.e. the uplink went away — does
// nothing at all, so the link keeps waiting out its own timer instead of being re-aimed at direct.

const { createLastGoodStore } = require('./machine-link-last-good');
const { getDataDir } = require('./data-dir');
const { _string } = require('./remote-machine-link-helpers');

/** 2 x the pool-uplink tick (lib/pool-uplink.js TICK_MS 30 s). */
const UPLINK_WAIT_MS = 60_000;
/** a record older than this names a route that may no longer exist — dial as before. */
const LAST_GOOD_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// The store this process records into: the caller's (`d.lastGoodStore`, the test seam), else the one
// under the CTM data dir, built once. A store that cannot be built is "no record", never a dial fault.
let _defaultStore = null;

function _store(d) {
  if (d && d.lastGoodStore) return d.lastGoodStore;
  if (!_defaultStore) {
    try {
      _defaultStore = createLastGoodStore({ dataDir: getDataDir() });
    } catch {
      // expected: an unresolvable data dir means "no record" — the dial below is tried as before
      _defaultStore = null;
    }
  }
  return _defaultStore;
}

/** The machine's CURRENT view transport (`viewFields`): 'reach'/'uplink' when overlaid, else 'direct'. */
function _viewTransport(link, d) {
  try {
    if (typeof d.machineRow !== 'function') return 'direct';
    const row = d.machineRow(link.machineInstanceId, d);
    return _string(row && row.transport, 40) || 'direct';
  } catch {
    // expected: an unreadable registry is not proof of an overlay — the dial is tried as before
    return 'direct';
  }
}

function _nowMs(d) {
  try {
    return Number(typeof d.now === 'function' ? d.now() : Date.now()) || Date.now();
  } catch {
    // expected: a throwing clock is not worth failing a dial over
    return Date.now();
  }
}

/** Disarm the uplink wait (its own clearer — never `_clearReconnectTimer`, a different timer). */
function clearUplinkWait(link, d) {
  if (!link || link.uplinkWaitTimer == null) return;
  try {
    if (typeof d.clearTimeoutFn === 'function') d.clearTimeoutFn(link.uplinkWaitTimer);
    else clearTimeout(link.uplinkWaitTimer);
  } catch {
    // expected: the injected timer already fired (or was never a real handle)
  }
  link.uplinkWaitTimer = null;
}

/** Arm the bounded wait: on expiry the flag latches and the dial runs for real. */
function _armUplinkWait(link, d, dial) {
  const waitMs = Number(d.uplinkWaitMs) > 0 ? Number(d.uplinkWaitMs) : UPLINK_WAIT_MS;
  const setTimer = typeof d.setTimeoutFn === 'function' ? d.setTimeoutFn : setTimeout;
  const timer = setTimer(() => {
    link.uplinkWaitTimer = null;
    link.uplinkWaitDone = true; // latched: the next `_dial` for this link dials instead of waiting
    dial(link, d);
  }, waitMs);
  // Unref'd: a hub waiting for an uplink must never be what keeps the process alive.
  if (timer && typeof timer.unref === 'function') timer.unref();
  link.uplinkWaitTimer = timer;
}

/**
 * The dial-path gate. Returns true when the dial was POSTPONED (nothing was constructed), false
 * when the caller should dial as usual. Postpones only when every one of these holds:
 *   * the link is a control/viewer link and nothing is connected yet;
 *   * its machine's view row is NOT overlaid by a live reach/pool link (`transport === 'direct'`) —
 *     an overlay already wins, so that address is dialled immediately;
 *   * the last route that WORKED for this machine was its uplink, and that record is younger than
 *     LAST_GOOD_MAX_AGE_MS;
 *   * this link has not already waited once (`uplinkWaitDone`, reset on the next ready).
 */
function awaitingUplink(link, d, dial) {
  if (!link || link.closed || link.ready || link.uplinkWaitDone) return false;
  if (link.kind !== 'control' && link.kind !== 'viewer') return false;
  if (_viewTransport(link, d) !== 'direct') return false;
  if (typeof dial !== 'function') return false;
  const store = _store(d);
  if (!store || typeof store.get !== 'function') return false;
  let entry = null;
  try {
    entry = store.get(link.machineInstanceId);
  } catch {
    entry = null; // expected: a store read fault is "no record" — the dial is tried as before
  }
  if (!entry || entry.transport !== 'uplink') return false;
  const at = Number(entry.at) || 0;
  if (!at || _nowMs(d) - at > LAST_GOOD_MAX_AGE_MS) return false;
  link.state = 'awaiting_uplink';
  _armUplinkWait(link, d, dial);
  report(d, null, `link ${link.machineInstanceId}: waiting up to 60 s for its uplink (last good route)`);
  return true;
}

/**
 * The ready transition. Clear any armed uplink wait, clear the latch so the NEXT dial may wait
 * again, and record WHICH transport this route was (`viewFields`' `transport`: 'reach'/'uplink' ⇒ the
 * machine was reached over a reach/pool link, so 'uplink'; 'direct' ⇒ 'direct').
 */
function noteLinkReady(link, d) {
  if (!link) return;
  clearUplinkWait(link, d);
  link.uplinkWaitDone = false;
  if (link.kind !== 'control' && link.kind !== 'viewer') return;
  const store = _store(d);
  if (!store || typeof store.record !== 'function') return;
  const url = _string(link.url, 1000);
  if (!url) return;
  try {
    store.record(link.machineInstanceId, { transport: _viewTransport(link, d) === 'direct' ? 'direct' : 'uplink', url });
  } catch {
    // expected: the ready path never fails on a store write — a last-good hint is not a link obligation
  }
}

/** Resolve the deps the caller handed us: either a factory (`getDeps`) or the object itself. */
function resolveDeps(deps) {
  if (deps && typeof deps.getDeps === 'function') {
    try {
      return deps.getDeps() || {};
    } catch {
      // expected: a deps-factory fault degrades to an empty object — a route change is never worth a
      // throw into the reach-links listener dispatch that called us.
      return {};
    }
  }
  return deps || {};
}

/** Take a core helper from the call-time deps first, then from the resolved deps object. */
function pick(deps, d, name) {
  if (deps && typeof deps[name] === 'function') return deps[name];
  return d && typeof d[name] === 'function' ? d[name] : null;
}

/** One REPORT line, through the module's own report sink when the caller passed one. */
function report(d, deps, message) {
  const sink = pick(deps, d, 'report');
  if (sink) {
    sink(d, message);
    return;
  }
  // REPORT, never throw: a link fault is a degraded remote session, not a hub fault.
  if (d && d.log && typeof d.log.warn === 'function') d.log.warn(`[remote-machine-link] ${message}`);
}

/** Clear a link's pending reconnect timer through whatever clear function the caller's deps carry. */
function _clearReconnectTimer(link, d) {
  if (!link.reconnectTimer) return;
  try {
    if (typeof d.clearTimeoutFn === 'function') d.clearTimeoutFn(link.reconnectTimer);
    else clearTimeout(link.reconnectTimer);
  } catch {
    // expected: the injected timer is already cleared (the backoff already fired)
  }
  link.reconnectTimer = null;
}

/** The machine's CURRENT view url, or '' when the registry cannot answer. */
function _currentDialUrl(link, d) {
  try {
    if (typeof d.machineRow !== 'function') return '';
    const row = d.machineRow(link.machineInstanceId, d);
    return _string(row && row.url, 1000);
  } catch {
    // expected: an unreadable registry keeps the last known address — never re-aim onto a guess
    return '';
  }
}

/**
 * Adopt the machine's CURRENT dial address before dialling.
 *
 * The address is LIVE state, not a creation-time snapshot. `lib/machine-registry-reach.js
 * viewFields()` overlays a machine reached over a reach link with its loopback egress port while the
 * link is up, and `lib/reach-links.js _bindEgress()` binds a NEW port whenever the persisted one is
 * still in use (EADDRINUSE → port 0). The credential below is already recomputed on EVERY dial from
 * the same live map (`buildPeerControlHeaders` → the grant token), so a snapshot taken at link
 * creation can pair THIS dial's credential with a PREVIOUS address. Nothing then ever corrects it:
 * `_openKeyed` reuses an existing link without re-reading the row, and the only recycler — the 60 s
 * idle close — is held off by every in-flight catalog request (holdCatalogUser, one per request). The link then
 * re-dials a dead address on every backoff forever, which is a catalog that times out at
 * CATALOG_TIMEOUT_MS on every poll while plain HTTP and the probe sweep stay healthy.
 *
 * A registry read fault keeps the last known address (REPORT-and-continue, never throw).
 */
function refreshDialUrl(link, d) {
  try {
    if (typeof d.machineRow !== 'function') return;
    const row = d.machineRow(link.machineInstanceId, d);
    const url = _string(row && row.url, 1000);
    if (!url || url === link.url) return;
    report(d, null, `link ${link.machineInstanceId}: dial address moved ${link.url} -> ${url}`);
    link.url = url;
  } catch {
    // expected: an unreadable registry keeps the last known address — the dial below is still tried
  }
}

/**
 * Re-aim every NOT-ready link of `machineId` whose dial address is stale.
 *
 * `machineId` is the machine's instance id (`link.machineInstanceId`) — the same id the reach-links
 * store publishes as `grantorInstanceId`. A READY link is never touched (its route is already live
 * and winning); a closed link is gone. Returns the number of links re-aimed.
 *
 * Three states, one rule — the address may only change while nothing is connected:
 *   * `awaiting_uplink`: the dial is POSTPONED waiting for this machine's uplink. A route event
 *     that leaves the view url where it was (`live:false`: the uplink went away) must not re-aim the
 *     link at direct — it keeps waiting out its own timer. A view url that DID move is the uplink's
 *     loopback egress arriving: stop waiting and dial it NOW;
 *   * `dialing` — abandon the in-flight attempt (generation bump makes the old socket's handlers
 *     no-ops, `terminate()` releases it) and dial the new address in the same tick;
 *   * waiting on the reconnect timer — clear it and dial now, instead of at the end of a backoff
 *     that would have dialled the address we already know is dead;
 *   * anything else (mid-open, credential-terminal, idle) — untouched.
 */
function retargetMachine(machineId, deps) {
  const d = resolveDeps(deps);
  const wanted = _string(machineId, 160);
  const listLinks = pick(deps, d, 'listLinks');
  const dial = pick(deps, d, 'dial');
  if (!wanted || typeof listLinks !== 'function' || typeof dial !== 'function') return 0;
  let reaimed = 0;
  for (const link of listLinks()) {
    if (!link || link.machineInstanceId !== wanted) continue;
    if (link.closed || link.ready) continue;
    const url = _currentDialUrl(link, d);
    if (!url || url === link.url) continue;
    if (link.state === 'awaiting_uplink') {
      // reachable only when the view url MOVED (the uplink's egress arrived). The wait is over.
      clearUplinkWait(link, d);
      link.uplinkWaitDone = true;
      link.url = url;
      report(d, deps, `link ${wanted}: uplink appeared, dialling ${url} now`);
      dial(link, d);
      reaimed += 1;
      continue;
    }
    const stale = link.url;
    if (link.dialing) {
      // Bump the generation FIRST: the abandoned socket's close/error handlers become no-ops
      // (`isCurrent()`), so they can neither report nor schedule a second reconnect for it.
      link.generation += 1;
      const socket = link.socket;
      try { if (socket) socket.terminate(); } catch { /* expected: the abandoned socket is already gone */ }
      link.socket = null;
      link.dialing = false;
      link.attempts = 0;
      _clearReconnectTimer(link, d);
    } else if (link.reconnectTimer) {
      link.attempts = 0;
      _clearReconnectTimer(link, d);
    } else {
      continue; // not dialling and not waiting: nothing in flight to re-aim
    }
    link.url = url;
    report(d, deps, `link ${wanted}: re-aimed a stale dial ${stale} -> ${url}`);
    dial(link, d);
    reaimed += 1;
  }
  return reaimed;
}

module.exports = {
  resolveDeps,
  refreshDialUrl,
  retargetMachine,
  // The dial-path gate, the ready-transition record and the wait's own clearer —
  // all three called BY lib/remote-machine-link.js (one line each: it is at its 1,500-line cap).
  awaitingUplink,
  noteLinkReady,
  clearUplinkWait,
  UPLINK_WAIT_MS,
  LAST_GOOD_MAX_AGE_MS,
};
