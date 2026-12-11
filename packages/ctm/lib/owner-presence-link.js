'use strict';

// The PROPAGATION of owner presence between machines — "where is the owner?" answered from
// every TRUSTED box's own view, never from one central server.
//
// THE SHAPE. Each machine publishes ONE whole-set `owner-presence` frame of its OWN surfaces (the
// pure model lib/owner-presence.js `localFrame()`), and a machine that receives a frame stores it per
// origin (the model's `noteRemoteFrame`) and re-sends it UNCHANGED on its other CONTROL legs, with
// its own id appended to `hops` (the model already appended it) and its holding time added to
// `heldMs`. That is flooding with dedup: at most O(n^2) small frames per 30 s for a six-machine
// pool. The wire shape and the validation rule live in the model — this module is only
// the impure edges: the CONTROL legs, the 1 s change debounce, the 30 s keepalive and the privacy
// filter.
//
// THE TWO DIRECTIONS (both reach the model identically, so a box and a hub run the same code):
//   (a) INBOUND control sockets — the legs a PEER opened to us (`_isControlSocket`, the same
//       authenticated-peer-control predicate lib/owner-asks.js:593-601 uses; that module does not
//       export it, so the six-line predicate is repeated here with this pointer). A box sends its
//       own frames up to its hub on them, exactly as lib/owner-asks.js sends its snapshot.
//   (b) OUTBOUND remote-machine links — the CONTROL links THIS machine opened as a hub
//       (lib/remote-machine-link.js `listLinks()`, `kind === 'control'`). A hub sends its own frames
//       and every frame it forwards down to its boxes through them.
//
// THE RECIPIENT FILTER. `presenceRecipient(peerInstanceId)` is the ONE
// place a recipient is admitted: a peer
// trusted `always` (lib/hub-bridge-access.js `trustFor(id) === 'always'`, the same call
// lib/hub-bridge-mesh.js:58 uses) OR one of this hub's own boxes (a CONTROL link we opened to it). A
// relay-only member that is not trusted `always` is excluded — it is never a recipient at all. Both
// the local fan-out and the forward fan-out pass through the SAME filter, so a different ruling is a
// one-function change.
//
// ADVISORY. Nothing here blocks, refuses or delays a delivery, an approval or a question: a
// send fault is REPORTed and the next 30 s tick heals it. PRIVACY: a frame carries machine
// ids, display names, surface kind/door, opaque surface ids and ages — never text, URLs, titles or
// IPs.
//
// TIME IS THE CALLER'S. This module creates NO timer: the boot wiring drives `tick()` (the keepalive)
// from an EXISTING 30 s tick — `timer:memda-work-heartbeat` in server/init/08.js — and `markDirty()`
// arms the one debounce with the INJECTED `setTimeout`, so a unit test owns the clock.

const runtime = require('./owner-presence-runtime');

const FRAME_TYPE = 'owner-presence';
const DEBOUNCE_MS = 1000;
// = lib/owner-presence.js KEEPALIVE_MS (30 s); the caller ticks, this module arms no interval.
const KEEPALIVE_MS = 30 * 1000;
// The peer-control scope the sync peer bearer carries (lib/auth-rules/init/01.js) — the marker of a
// CONTROL socket.
const PEER_CONTROL_SCOPE = 'peer-control';

function _string(value, max = 200) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/** Iterate a collection that may be an array, a Set/Map, or any iterable (S.wss.clients, listLinks()). */
function _iter(collection) {
  if (!collection) return [];
  if (Array.isArray(collection)) return collection;
  if (typeof collection[Symbol.iterator] === 'function') return [...collection];
  return [];
}

/**
 * A CONTROL socket is one server/init/08.js resolved an AUTHENTICATED peer-control
 * principal onto. `ws.peerLink` is an advisory request header, never an auth input, so it ALONE must
 * never admit a frame — see lib/owner-asks.js:593-601, whose predicate this repeats verbatim because
 * that module does not export it (and must not edit it). Keep the two in step.
 */
function _isControlSocket(ws) {
  if (!ws || ws.readyState !== 1 || ws.peerLink !== 'control') return false;
  const auth = ws.auth;
  if (!auth || auth.authenticated !== true) return false;
  const scopes = auth.scopes;
  if (scopes instanceof Set) return scopes.has(PEER_CONTROL_SCOPE);
  return Array.isArray(scopes) && scopes.includes(PEER_CONTROL_SCOPE);
}

/** The AUTHENTICATED peer instance id of an inbound control socket (`ws.auth.peerInstanceId`, never a
 *  request header — lib/peer-wire-traffic.js:128's rule). */
function _peerIdOfSocket(ws) {
  const auth = ws && ws.auth;
  if (!auth) return '';
  return _string(auth.peerInstanceId || auth.peer_instance_id, 200);
}

function _report(d, message) {
  const log = d && d.log;
  if (log && typeof log.warn === 'function') log.warn(`[owner-presence-link] ${message}`);
}

const ZERO_COUNTERS = Object.freeze({
  localFrames: 0,
  forwardedFrames: 0,
  socketSends: 0,
  linkSends: 0,
  skippedHop: 0,
  skippedNonRecipient: 0,
  malformed: 0,
  ignoredDisabled: 0,
});

/** Production deps. Every heavy read is a LAZY require/closure, so a unit test that injects its own
 *  deps never loads the link registry, the trust store or the server state. */
const DEFAULT_DEPS = {
  presence: () => runtime.getOwnerPresence(),
  isEnabled: () => runtime.enabled(),
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms), /* deadline-exempt: the host timer the boot deps inject; the module arms exactly ONE 1 s debounce and stop() clears it — never a recovery or resume deadline */
  clearTimeout: (timer) => clearTimeout(timer),
  debounceMs: DEBOUNCE_MS,
  keepaliveMs: KEEPALIVE_MS,
  // The legs we send ON and the two writes. ALL FOUR are injected at boot (server/init/08.js): the
  // inbound sockets come from the server state, the outbound links from lib/remote-machine-link.js
  // `listLinks()`, and both writes route through `wsOutbound._wsSend` (the env-stamping choke point).
  // The defaults are inert, so this module holds NO static edge to the link registry or the WS writer
  // — no dependency cycle, and no raw `.send(` bypass of the choke point (the unit test injects both).
  inboundControlSockets: () => [],
  outboundControlLinks: () => [],
  sendToSocket: () => {},
  sendOnLink: () => {},
  trustFor: (id) => require('./hub-bridge-access').trustFor(id),
  log: console,
};

let _deps = null;

function _d() {
  return _deps || DEFAULT_DEPS;
}

/**
 * Is `peerInstanceId` an admitted presence recipient? The ONE filter — trusted
 * `always`, or one of this hub's own boxes (a CONTROL link this machine opened to it). Anything that
 * cannot be judged (an unreadable trust store, a link-registry fault) is EXCLUDED, never admitted.
 *
 * @param {string} peerInstanceId
 * @param {object} [deps] the resolved deps (defaults to this module's boot config)
 * @returns {boolean}
 */
function presenceRecipient(peerInstanceId, deps) {
  const d = deps || _d();
  const id = _string(peerInstanceId, 200);
  if (!id) return false;
  try {
    if (d.trustFor(id) === 'always') return true;
  } catch {
    /* expected: an unreadable trust store excludes the peer rather than admitting an unknown one */
  }
  try {
    return _iter(d.outboundControlLinks()).some((link) => link && _string(link.machineInstanceId, 200) === id);
  } catch {
    // HANDLE: a link-registry fault must never admit a peer.
    return false;
  }
}

/**
 * One machine's propagation edge. Pure wiring over the injected deps: no timer is created here (the
 * caller ticks), and every send is best-effort.
 *
 * @param {object} deps see DEFAULT_DEPS; `presence`, `trustFor` and the two leg readers are the ones a
 *   test always supplies (three runtimes wired through fake sockets/links).
 */
function createOwnerPresenceLink(deps = {}) {
  const d = { ...DEFAULT_DEPS, ...deps };
  let debounceTimer = null;
  let stopped = false;
  const counters = { ...ZERO_COUNTERS };

  /** Every candidate leg, deduped by peer id (a socket and a link to the same machine = one recipient). */
  function _recipients() {
    const out = [];
    const seen = new Set();
    for (const ws of _iter(d.inboundControlSockets())) {
      if (!_isControlSocket(ws)) continue; // A non-control socket is never a recipient.
      const id = _peerIdOfSocket(ws);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, via: 'socket', ws });
    }
    for (const link of _iter(d.outboundControlLinks())) {
      if (!link || link.kind !== 'control') continue;
      const id = _string(link.machineInstanceId, 200);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, via: 'link', link });
    }
    return out;
  }

  function _write(recipient, json) {
    if (recipient.via === 'socket') {
      d.sendToSocket(recipient.ws, json);
      counters.socketSends += 1;
    } else {
      d.sendOnLink(recipient.link, json);
      counters.linkSends += 1;
    }
  }

  /** Send `frame` to every admitted leg not already named in `hops`. */
  function _fanout(frame) {
    if (!frame || !Array.isArray(frame.hops)) return 0;
    let sent = 0;
    for (const recipient of _recipients()) {
      if (frame.hops.includes(recipient.id)) {
        counters.skippedHop += 1; // never re-send to a machine already in hops
        continue;
      }
      if (!presenceRecipient(recipient.id, d)) {
        counters.skippedNonRecipient += 1; // An untrusted relay member never receives a frame
        continue;
      }
      try {
        _write(recipient, JSON.stringify(frame));
        sent += 1;
      } catch (error) {
        // REPORT: one dead leg must never stop the frame for the others.
        _report(d, `send to ${recipient.id} failed: ${(error && error.message) || error}`);
      }
    }
    return sent;
  }

  /** Send this machine's own whole-set frame (a NEW seq every call — the model bumps it). */
  function _sendLocal() {
    const frame = d.presence().localFrame();
    counters.localFrames += 1;
    return _fanout(frame);
  }

  /**
   * A local producer changed. Debounced by `debounceMs` (1 s): three calls inside one window
   * send exactly one frame. Returns false when the lane is off, stopped, or a debounce is already
   * armed.
   */
  function markDirty() {
    if (stopped || !d.isEnabled()) return false;
    if (debounceTimer) return false;
    /* deadline-exempt: the 1 s change debounce — coalesces local sends, unref'd, cleared by stop(); not a recovery or resume deadline */
    debounceTimer = d.setTimeout(() => {
      debounceTimer = null;
      if (stopped || !d.isEnabled()) return;
      try {
        _sendLocal();
      } catch (error) {
        // REPORT: a failed build/send is advisory — the next tick heals it.
        _report(d, `local frame failed: ${(error && error.message) || error}`);
      }
    }, d.debounceMs);
    if (debounceTimer && typeof debounceTimer.unref === 'function') debounceTimer.unref();
    return true;
  }

  /** The KEEPALIVE_MS tick — one frame per admitted leg, whether or not anything changed. */
  function tick() {
    if (stopped || !d.isEnabled()) return false;
    try {
      _sendLocal();
      return true;
    } catch (error) {
      // REPORT: advisory-only — a tick fault never escapes into the caller's heartbeat.
      _report(d, `keepalive tick failed: ${(error && error.message) || error}`);
      return false;
    }
  }

  /**
   * A frame arrived on a CONTROL leg. The model validates, dedups and orders it; an
   * ACCEPTED frame is re-sent (with this machine's holding time added to `heldMs`) to every OTHER
   * admitted leg not already in `hops`.
   *
   * @param {object} frame the wire frame
   * @param {{ viaInstanceId: string, receivedAtMs?: number }} opts `viaInstanceId` is the delivering
   *   leg's peer id — the last element of `hops` must equal it.
   */
  function noteFrame(frame, opts = {}) {
    if (stopped || !d.isEnabled()) {
      counters.ignoredDisabled += 1;
      return { accepted: false, reason: 'disabled', forward: null };
    }
    const viaInstanceId = _string(opts.viaInstanceId, 200);
    const receivedAtMs = Number.isFinite(opts.receivedAtMs) ? opts.receivedAtMs : d.now();
    let result;
    try {
      result = d.presence().noteRemoteFrame(frame, { viaInstanceId, receivedAtMs });
    } catch (error) {
      // REPORT: a model fault on one frame never breaks the link loop that delivered it.
      _report(d, `noteRemoteFrame failed: ${(error && error.message) || error}`);
      return { accepted: false, reason: 'error', forward: null };
    }
    if (!result || !result.accepted || !result.forward) {
      if (result && result.reason === 'malformed') counters.malformed += 1;
      return result || { accepted: false, reason: 'rejected', forward: null };
    }
    let sendAt = receivedAtMs;
    try {
      sendAt = d.now();
    } catch {
      /* expected: a clock read fault just leaves heldMs unbumped for this hop */
    }
    const forward = {
      ...result.forward,
      heldMs: result.forward.heldMs + Math.max(0, sendAt - receivedAtMs),
    };
    counters.forwardedFrames += 1;
    _fanout(forward);
    return result;
  }

  /** A CONTROL leg went down. Nothing is deleted; the origin's row simply ages to stale. */
  function noteLinkDown(peerInstanceId) {
    if (stopped || !d.isEnabled()) return false;
    try {
      d.presence().noteLinkDown(_string(peerInstanceId, 200));
      return true;
    } catch (error) {
      // REPORT: advisory-only — a link close never throws because presence could not be recorded.
      _report(d, `noteLinkDown failed: ${(error && error.message) || error}`);
      return false;
    }
  }

  function stop() {
    stopped = true;
    if (debounceTimer) {
      try { d.clearTimeout(debounceTimer); } catch { /* expected: the timer already fired or died with its realm */ }
      debounceTimer = null;
    }
  }

  function stats() {
    return { ...counters };
  }

  return {
    presenceRecipient: (id) => presenceRecipient(id, d),
    markDirty,
    tick,
    noteFrame,
    noteLinkDown,
    stop,
    stats,
  };
}

// ---------------------------------------------------------------------------------------------
// The process's ONE link edge (boot wiring). server/init/08.js configures it beside the runtime and
// calls `tick()` from its existing 30 s heartbeat; the hub-side sink and the box-side ws handler call
// `noteFrame`.
// ---------------------------------------------------------------------------------------------

let _instance = null;

/** Configure ONCE at boot; a re-configure drops the cached instance so the new deps take effect. */
function configure(deps = {}) {
  _deps = { ...DEFAULT_DEPS, ...(deps || {}) };
  _instance = null;
  // Invert the publish edge. The runtime holds NO require of this module; instead
  // THIS module (which already requires the runtime) registers its `markDirty` as the runtime's one
  // publish hook, so the graph is link -> runtime only and a local change still arms the 1 s debounce.
  runtime.setPublishHook(markDirty);
  return _deps;
}

function _singleton() {
  if (!_instance) _instance = createOwnerPresenceLink(_d());
  return _instance;
}

function markDirty() {
  return _singleton().markDirty();
}

function tick() {
  return _singleton().tick();
}

function noteFrame(frame, opts) {
  return _singleton().noteFrame(frame, opts);
}

/** Box side: a frame off an INBOUND control socket — `viaInstanceId` is the socket's authenticated
 *  peer id. */
function noteInbound(frame, ws) {
  return _singleton().noteFrame(frame, { viaInstanceId: _peerIdOfSocket(ws) });
}

function noteLinkDown(peerInstanceId) {
  return _singleton().noteLinkDown(peerInstanceId);
}

function stop() {
  if (_instance) _instance.stop();
  // Tear the publish edge down with the link, so a stopped link is never called back.
  runtime.setPublishHook(null);
}

function stats() {
  return _instance ? _instance.stats() : { ...ZERO_COUNTERS };
}

function _resetForTest() {
  _instance = null;
  _deps = null;
  runtime.setPublishHook(null); // the hook dies with the configured link
}

module.exports = {
  FRAME_TYPE,
  DEBOUNCE_MS,
  KEEPALIVE_MS,
  PEER_CONTROL_SCOPE,
  _isControlSocket,
  _peerIdOfSocket,
  presenceRecipient,
  createOwnerPresenceLink,
  configure,
  markDirty,
  tick,
  noteFrame,
  noteInbound,
  noteLinkDown,
  stop,
  stats,
  _resetForTest,
};
