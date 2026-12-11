'use strict';

// The LINK-side reactions to
// the path table — the second half of "re-path on network change, re-promote to the LAN".
//
//   On `path-reset` (a network change / wake) every open, READY machine link is
//          VALIDATED at once with one WS ping, rather than blindly reconnected: a socket that answers
//          its pong is left alone, and only a socket that stays silent for `PROBE_DEADLINE_MS` is
//          force-reconnected — no waiting for the 10 s missed-ping counter, and no recycle at all for
//          a link that never lost its peer.
//   On `path-changed` for an origin — the lane the re-promotion probe (lib/peer-path.js) turns a
//          `via:*` path back into `direct` — the links whose machine row owns that origin are
//          force-reconnected, so a link that was riding a relay tunnel lands back on the LAN.
//
// The path layer (`lib/peer-path.js`) owns the TABLE and the events; this module owns only "what a link
// does about them". `lib/remote-machine-link.js` owns the ONE recovery action (`forceReconnect`,
// "the next dial measures"), which this module calls — it never reaches into a link's socket itself.
//
// Both dependencies are injected: `peerPath` (anything with `onChange`) and `links` (an object with
// `listLinks()` + `forceReconnect(link, reason)`, or a resolver returning one). Production passes the
// real `lib/remote-machine-link.js` through a lazy require at the boot composition point
// (`lib/peer-path-boot.js`), so this module stays require-inert and a unit test drives it with fakes.

// The ONE probe deadline (`lib/relay-upstream-health.js`, 4000 ms)
// — a `path-reset` validation waits exactly as long as the relay's own probe does, never a new number.
const { PROBE_DEADLINE_MS } = require('./relay-upstream-health');

/**
 * The origin a link dials: `scheme://host[:port]`, lowercased — `ws:`/`wss:` folded to `http:`/`https:`
 * exactly as `lib/peer-transport.js` `_originOf` folds them, so a `wss:` link resolves to the SAME
 * origin the path table recorded for its pinned `https:` dial. `''` for a url that names no host.
 */
function _originOfUrl(url) {
  let parsed = null;
  try {
    parsed = new URL(String(url === undefined || url === null ? '' : url));
  } catch {
    return ''; // expected: an unparsable row url names no origin — it matches no path entry
  }
  if (!parsed.host) return '';
  const scheme = parsed.protocol === 'wss:' ? 'https:' : parsed.protocol === 'ws:' ? 'http:' : parsed.protocol;
  return `${scheme}//${parsed.host}`.toLowerCase();
}

/** `links` may be the module itself or a resolver (a lazy require); `null` when neither yields one. */
function _resolveLinks(links) {
  if (typeof links === 'function') {
    try {
      return links();
    } catch {
      return null; // expected: a resolver that throws (no link module in this process) is "no links"
    }
  }
  return links || null;
}

/** The one warn sink; a logger that throws (or is absent) is a no-op. */
function _warn(logger, message) {
  const sink = logger && typeof logger.warn === 'function' ? logger : null;
  if (!sink) return;
  try {
    sink.warn(message);
  } catch {
    /* expected: a throwing logger must never break a recycle it is only describing */
  }
}

/**
 * The ONE line a `path-reset` validation writes. An injected warn sink wins (the unit tests record
 * through it); the boot composition point (`lib/peer-path-boot.js`) wires no logger, and a line nobody
 * can read in the hub log is no line at all, so it falls back to the console that already carries
 * `[peer-path]`/`[machine-link]`.
 */
function _announce(logger, message) {
  const sink = logger && typeof logger.warn === 'function' ? logger : null;
  try {
    if (sink) sink.warn(message);
    else console.log(message);
  } catch {
    /* expected: a throwing logger (or console) must never break a validation it is only describing */
  }
}

/** Read the open links, or `[]` — an unreadable link list recycles nothing rather than throwing. */
function _openLinks(linkModule) {
  let links = null;
  try {
    links = linkModule.listLinks();
  } catch {
    return []; // expected: an unreadable link list offers nothing to recycle
  }
  return (Array.isArray(links) ? links : []).filter((link) => link && link.closed !== true);
}

/** Call the ONE recovery action, never letting its fault escape the path layer's dispatch. */
function _forceReconnect(linkModule, link, reason, logger) {
  try {
    linkModule.forceReconnect(link, reason);
  } catch (error) {
    // REPORT: the recycle failed for this link; the next dial/event tries again.
    _warn(logger, `[peer-path-links] force-reconnect failed: ${(error && error.message) || error}`);
  }
}

/**
 * Validate every open, READY link instead of recycling it. For each such link send ONE
 * WS ping and wait for THAT socket's next `pong`; a pong proves the link still crosses the network and
 * the link is left untouched. Only a socket that stays silent for `PROBE_DEADLINE_MS` is
 * force-reconnected — the link really did lose its peer, so the next dial measures the path.
 *
 * The failure this guards against: `lib/peer-path.js` `reset()` clears the table on a suspect, so the
 * next dial re-records the SAME path and emits `path-changed`, which would force-reconnect every link a
 * SECOND time. A false suspect must cost one ping, not a viewer-socket teardown.
 *
 * Links that are not ready (dialing) are left alone — there is no byte stream to question, and the next
 * dial measures them. A socket that was replaced or a link that closed before the deadline is someone
 * else's recovery: `link.socket !== socket` / `link.closed` makes this validation a no-op, so it never
 * races the recovery that already replaced the socket.
 *
 * `deps.pending` is a per-install Set of links with a validation in flight (one ping per link, however
 * many resets arrive); `deps.setTimeout`/`deps.clearTimeout` are the injectable timer pair.
 *
 * @param {object} linkModule `listLinks()` + `forceReconnect(link, reason)`
 * @param {string} reason the reset reason, for the one summary line (the reconnect reason stays the
 *        literal `path-reset`, the phase name the `[machine-link] reconnect` log already carries)
 * @param {object|null} logger the warn sink (`_forceReconnect` reports through it)
 * @param {{pending: Set<object>, setTimeout: Function, clearTimeout: Function}} deps
 */
function _validateReset(linkModule, reason, logger, deps) {
  const setTimer = typeof deps.setTimeout === 'function' ? deps.setTimeout : setTimeout;
  const clearTimer = typeof deps.clearTimeout === 'function' ? deps.clearTimeout : clearTimeout;
  const pending = deps.pending;
  let validating = 0;
  for (const link of _openLinks(linkModule)) {
    if (link.ready !== true) continue; // dialing: nothing to question — the next dial measures it
    const socket = link.socket;
    // A socket that cannot be pinged or cannot report a pong can never answer: arming a deadline for a
    // question never asked would tear down a link that may be perfectly healthy.
    if (!socket || typeof socket.ping !== 'function' || typeof socket.once !== 'function') continue;
    if (pending.has(link)) continue; // a validation for THIS link is already in flight — one ping is enough
    validating += 1;
    let settled = false;
    let timer = null;
    const onPong = () => settle(false);
    /** Settle once, always freeing the timer, the listener and the pending slot — then act only if it is still our socket. */
    function settle(reconnect) {
      if (settled) return;
      settled = true;
      pending.delete(link);
      if (timer !== null) {
        try {
          clearTimer(timer);
        } catch {
          // expected: the injected timeout is already cleared (a mock harness or a double settle)
        }
      }
      try {
        if (typeof socket.removeListener === 'function') socket.removeListener('pong', onPong);
      } catch {
        // expected: a socket that is already gone has no listener list left to edit
      }
      // Someone else already recovered this link (a reconnect replaced the socket, or it closed): the
      // pong is moot and reconnecting again is exactly the churn this validation exists to stop.
      if (link.closed === true || link.socket !== socket) return;
      if (reconnect) _forceReconnect(linkModule, link, 'path-reset', logger);
    }
    pending.add(link);
    try {
      socket.once('pong', onPong);
    } catch {
      // expected: a socket that takes no listener can never answer — the deadline below reconnects it
    }
    timer = setTimer(() => settle(true), PROBE_DEADLINE_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
    try {
      socket.ping();
    } catch {
      settle(true); // REPORT: a ping that never reached the wire is a link that is already gone
    }
  }
  _announce(logger, `[peer-path-links] path-reset reason=${reason} links=${validating} validating`);
}

/**
 * Recycle the links whose machine row owns the changed origin. The path table already resolved
 * the origin's target (`payload.targetId`, from the ONE `rowForOrigin` reader), so a link is matched by
 * that id first; a link whose `machineInstanceId` is unknown falls back to the origin its own url dials.
 */
function _recycleOrigin(linkModule, payload, logger) {
  const targetId = String((payload && payload.targetId) || '');
  const origin = String((payload && payload.origin) || '').toLowerCase();
  for (const link of _openLinks(linkModule)) {
    const ownsId = targetId !== '' && String(link.machineInstanceId || '') === targetId;
    const ownsOrigin = origin !== '' && _originOfUrl(link.url) === origin;
    if (ownsId || ownsOrigin) _forceReconnect(linkModule, link, 'path-promoted', logger);
  }
}

/**
 * Subscribe the link reactions to `peerPath`. Returns `{ stop }` (the unsubscribe). A
 * missing path layer or link module yields an inert handle rather than throwing: boot must never fail on
 * a reaction it cannot wire.
 *
 * @param {{peerPath?: object, links?: object|Function, logger?: object, setTimeout?: Function,
 *          clearTimeout?: Function}} [deps]
 *        `setTimeout`/`clearTimeout` are the injectable timer pair the `path-reset` validation
 *        deadline rides (defaulting to the globals) so a test drives it with fake timers.
 * @returns {{stop: Function}}
 */
function installPeerPathLinks({ peerPath = null, links = null, logger = null, setTimeout: setTimeoutFn = null, clearTimeout: clearTimeoutFn = null } = {}) {
  if (!peerPath || typeof peerPath.onChange !== 'function') return { stop() {} };
  const timers = {
    setTimeout: typeof setTimeoutFn === 'function' ? setTimeoutFn : setTimeout,
    clearTimeout: typeof clearTimeoutFn === 'function' ? clearTimeoutFn : clearTimeout,
  };
  // The links with a `path-reset` validation in flight, per install — one ping per link per suspect
  // burst, however many resets land while its deadline runs.
  const pending = new Set();
  // Resolved LAZILY at the first event: the link module is a large, side-effectful boot module, and a
  // process that never records a path change never pays for it (the brief's "lazy require"). A resolver
  // is called once; anything without the two actions degrades to an inert reaction, warned once.
  let linkModule = null;
  let warned = false;
  const reactor = () => {
    if (linkModule !== null) return linkModule;
    const resolved = _resolveLinks(links);
    if (resolved && typeof resolved.listLinks === 'function' && typeof resolved.forceReconnect === 'function') {
      linkModule = resolved;
      return linkModule;
    }
    if (!warned) {
      warned = true;
      _warn(logger, '[peer-path-links] no link module — path reactions are inert');
    }
    linkModule = {};
    return linkModule;
  };
  const off = peerPath.onChange((event, payload) => {
    if (event === 'path-reset') {
      const reason = String((payload && payload.reason) || 'reset');
      _validateReset(reactor(), reason, logger, { ...timers, pending });
    } else if (event === 'path-changed') _recycleOrigin(reactor(), payload, logger);
  });
  return {
    stop() {
      if (typeof off === 'function') off();
    },
  };
}

module.exports = {
  installPeerPathLinks,
  _originOfUrl,
};
