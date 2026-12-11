'use strict';

// The catalog LANE of a machine link — everything lib/remote-machine-link.js does for the catalog,
// in its own module because that file sits at the 1,500-line cap (lint/file-size.config.json
// `maxFileLines`; the cap is never raised, so an over-cap file is split).
//
// It is the composition of two things:
//   * the lane — one standing watch per reachable machine's control link, and "is this box's own
//     stream a usable freshness source" — moved VERBATIM out of the link module when IT reached the
//     cap; and
//   * the request lifetime: lib/remote-catalog-request.js, SINGLE-FLIGHT per (link, generation, socket), so
//     an onLinkReady/onHello overlap, a create/kill refresh and an ambient sweep tick all await ONE
//     `list` reply instead of each paying its own round-trip.
//
// It is a FACTORY, not a module with state: lib/remote-machine-link.js creates the ONE lane at load
// time and injects its private helpers (`sendUpstream` = its `_sendUpstream`, the idle-close pair, and
// `resolveDeps` = its `_d`). This module must never require that module back, or lib/** would carry a
// require cycle. lib/remote-catalog-request.js is a LEAF (it requires nothing), so composing it here
// adds no edge either.
//
// The request's DI is the link module's resolved deps: `d.sendCatalogList`, `d.holdCatalogUser`,
// `d.releaseCatalogUser` and `d.setTimeoutFn`/`d.clearTimeoutFn` — the timers and the catalog refcount
// the 60 s idle close reads stay ON the link, where every other user's do.

const catalogRequest = require('./remote-catalog-request');

// The link module injects its own CATALOG_TIMEOUT_MS; this is only the factory default for a caller
// that omits it, so the two can never drift silently in production (there is exactly one caller,
// lib/remote-machine-link.js).
const DEFAULT_CATALOG_TIMEOUT_MS = catalogRequest.DEFAULT_CATALOG_TIMEOUT_MS;

/**
 * Create the catalog lane bound to one link module's private helpers.
 *
 * @param {object} io
 * @param {(link: object, frame: object, d: object) => boolean} io.sendUpstream the link's ONE raw upstream send
 * @param {(link: object, d: object) => void} io.clearIdleClose cancels the 60 s idle close
 * @param {(link: object, d: object) => void} io.maybeScheduleIdleClose re-arms it when nobody holds the link
 * @param {(deps: object) => object} io.resolveDeps the link's `_d` (production defaults + overrides)
 * @param {number} [io.catalogTimeoutMs] the link's CATALOG_TIMEOUT_MS
 */
function createCatalogLane({
  sendUpstream,
  clearIdleClose,
  maybeScheduleIdleClose,
  resolveDeps,
  catalogTimeoutMs = DEFAULT_CATALOG_TIMEOUT_MS,
}) {
  function _d(deps) {
    const resolved = resolveDeps(deps);
    if (resolved && resolved.catalogTimeoutMs) return resolved;
    return { ...resolved, catalogTimeoutMs };
  }

  /**
   * Ask the box for its session list over this link. One
   * catalog user for the duration of the request, released on the reply, so the 60 s idle close still
   * applies to a catalog-only link and a fetch never keeps a machine connection open by itself.
   *
   * SINGLE-FLIGHT per (generation, socket): every caller that arrives while a request is in flight on
   * the SAME connection awaits that one promise, and a request bound to a connection the link has since
   * abandoned settles as a failure and releases its hold instead of being answered by the new
   * one. The whole lifetime — promise, hold, deadline — is lib/remote-catalog-request.js's.
   *
   * @returns {Promise<{ok: true, rows: Array, frame: object}|{ok: false, code: string, error: string}>}
   */
  function requestSessionList(link, deps = {}) {
    return catalogRequest.requestSessionList(link, _d(deps));
  }

  /**
   * The delta adapter's resync `send({type:'list'})` IS the in-flight catalog
   * request (one user, one deadline), so a tick landing behind the gap coalesces onto it instead of
   * sending a second `list`. Every other adapter frame is an ordinary upstream send.
   */
  function sendAdapterFrame(link, msg, d) {
    if (msg && msg.type === 'list') return catalogRequest.sendTrackedList(link, d);
    return sendUpstream(link, msg, d);
  }

  /**
   * The hello flush: a `list` requested while the link was still dialing is sent HERE — once, for the
   * single in-flight request — and the caller learns whether a `list` actually crossed, so it can skip
   * its own connect-time refresh hook instead of paying a second round-trip on the same connection.
   */
  function flushPendingList(link, d) {
    return catalogRequest.sendPendingList(link, d) === true;
  }

  /**
   * The connection a request was bound to is gone (a dial takes the link over, a forced
   * reconnect abandons the socket, a close/error kills it). Whatever that connection still owed is
   * finished here — hold released, deadline cleared, caller told — so a request can never outlive the
   * socket that was going to answer it, and the next connection starts with a clean slate.
   */
  function noteConnectionGone(link, d) {
    catalogRequest.finishPending(link, d, { ok: false, code: 'machine_unreachable', error: 'link_gone' });
  }

  /**
   * The box's session list arrived. It is recorded as the catalog's baseline, handed to the catalog's
   * own ingest (injected — this module never requires the catalog), and settles the in-flight request
   * exactly once, so every coalesced caller resolves off the one reply.
   *
   * A FULL list (a real `sessions` frame, `opts.delta` unset) logs one `list` line naming
   * its size and readiness bit. `lib/session-list-delta.js` REBUILDS a delta into a `sessions`-shaped
   * frame before it reaches here (verified: `resolveFrame` returns `{type:'sessions', sessions}`), so
   * the caller — the only place that still knows the wire type — marks those with `opts.delta`.
   */
  function deliverSessionList(link, frame, d, opts = {}) {
    const rows = Array.isArray(frame.sessions) ? frame.sessions : [];
    // The baseline records the (generation, socket) it was seen ON,
    // so the currency predicate can tell THIS connection's list from a previous one's.
    link.lastSessions = { rows, frame, at: d.now ? d.now() : Date.now(), generation: link.generation, socket: link.socket };
    if (!opts.delta) logListLine(link, rows.length, frame.restoring === true, frame.complete !== false, d);
    if (typeof d.onSessionList === 'function') {
      // The wire kind rides the existing opts through to the ingest, so a diagnostic line can
      // say whether a frame was assembled from deltas — the caller is the only place that still knows.
      try { d.onSessionList(link, rows, frame, { delta: opts.delta === true }); } catch { /* expected: a catalog hook fault must not break the link */ }
    }
    catalogRequest.finishPending(link, d, { ok: true, rows, frame });
  }

  /**
   * One `[remote-catalog] list` line per full (non-delta) delivery; never throws.
   * `complete=1` unless the box stamped `complete:false` (a withheld-rows frame); an ABSENT field
   * means complete, so an old box reads `complete=1` exactly as it did before.
   */
  function logListLine(link, rows, restoring, complete, d) {
    try {
      const line = `[remote-catalog] list id=${(link && link.machineInstanceId) || ''} rows=${rows} restoring=${restoring ? 1 : 0} complete=${complete ? 1 : 0}`;
      if (d.log && typeof d.log.log === 'function') d.log.log(line);
    } catch { /* expected: an injected log that throws must not break the delivery */ }
  }

  // The "why did the seed not happen" line the link's hello gate emits. One line per
  // (machine, reason) per 60 s on the injected `d.now` (the link's own `now`), so a machine that
  // reconnects in a loop cannot flood the log that exists to explain it. Module state lives in this
  // factory's closure (there is exactly one lane per process).
  const SEED_SKIP_WINDOW_MS = 60_000;
  const _seedSkippedAt = new Map();

  function noteSeedSkipped(link, d, reason) {
    try {
      const id = (link && link.machineInstanceId) || '';
      const now = Number(typeof d.now === 'function' ? d.now() : Date.now()) || 0;
      const key = `${id}\u0000${reason}`;
      const last = _seedSkippedAt.get(key);
      if (last !== undefined && now - last < SEED_SKIP_WINDOW_MS) return;
      _seedSkippedAt.set(key, now);
      const row = typeof d.machineRow === 'function' ? d.machineRow(id) : null;
      const line = `[remote-catalog] seed-skipped id=${id} reason=${reason} kind=${(link && link.kind) || ''} health=${(row && row.health) || ''}`;
      if (d.log && typeof d.log.log === 'function') d.log.log(line);
    } catch { /* expected: an injected log/clock/registry read that throws must not break the hello path */ }
  }

  /** Test seam: clear the seed-skip window (the link module's `_resetForTests`). */
  function resetSeedSkipped() {
    _seedSkippedAt.clear();
  }

  function holdCatalogUser(link, d) {
    link.catalogUsers = (Number(link.catalogUsers) || 0) + 1;
    clearIdleClose(link, d);
  }

  function releaseCatalogUser(link, d) {
    link.catalogUsers = Math.max(0, (Number(link.catalogUsers) || 0) - 1);
    maybeScheduleIdleClose(link, d);
  }

  /**
   * Hold the catalog's standing watch on this link — exactly one held catalog user, which
   * keeps the link out of the 60 s idle close so the box's own broadcast stream keeps arriving. The
   * `link.catalogWatched` boolean is the whole state, so a second hold adds NOTHING (the catalog's
   * reconcile runs on every tick and must stay idempotent).
   */
  function holdCatalogWatch(link, d) {
    if (!link || link.catalogWatched) return;
    link.catalogWatched = true;
    holdCatalogUser(link, d);
  }

  /** Release the watch. Idempotent, and `catalogUsers` is clamped so it can never go negative. */
  function releaseCatalogWatch(link, d) {
    if (!link || !link.catalogWatched) return;
    link.catalogWatched = false;
    releaseCatalogUser(link, d);
  }

  /**
   * Is this link's box session stream usable as the catalog's
   * freshness source RIGHT NOW? Pure — no side effects, never throws. Two halves, both required:
   *   * the subscription proof (`catalogRequest.hasHealthyCatalog`): a CONTROL link, not closed,
   *     handshaked on a LIVE socket, holding a full baseline — `rows: []` included, an empty box is a
   *     complete answer — from THIS generation AND socket, with no gap resync in flight; and
   *   * the delta cursor: the box's own change stream is what then keeps the row set fresh, so
   *     a box on an older build (no `listSeq`) is never "current" and keeps being polled as today.
   */
  function isSessionStreamCurrent(link) {
    const delta = link && link._sessionListDelta;
    if (!delta || delta.listSeq === undefined) return false; // no resumable cursor: fall back to polling
    return catalogRequest.hasHealthyCatalog(link) === true;
  }

  /**
   * Settle every pending catalog request at once — called by the link's closeLink. Each
   * record settles itself exactly once (clears its own deadline, releases its own catalog user, drops
   * itself from `link.catalogWaiters`), so a close never leaves a caller waiting out its 5 s timer on a
   * link that will never answer it — and never releases a user twice.
   */
  function settleCatalogWaiters(link, result) {
    if (!link || !link.catalogWaiters) return;
    for (const finish of [...link.catalogWaiters.values()]) {
      try { finish(result); } catch { /* expected: one caller's settle must not strand the others */ }
    }
  }

  return {
    requestSessionList,
    sendAdapterFrame,
    flushPendingList,
    noteConnectionGone,
    deliverSessionList,
    noteSeedSkipped,
    resetSeedSkipped,
    holdCatalogWatch,
    releaseCatalogWatch,
    isSessionStreamCurrent,
    settleCatalogWaiters,
  };
}

module.exports = { createCatalogLane };
