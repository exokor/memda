'use strict';

// The CONSUMER side of a catalog REQUEST's lifetime — SINGLE-FLIGHT per (link, generation, socket).
//
// WHY THIS FILE EXISTS. lib/remote-machine-link.js owns the CONTROL link that carries the catalog
// `list` round-trip, and it sits at its 1500-line cap (tools/file-size-lint.js — the cap is never
// raised, so an over-cap file is split). This module took the request lifetime with it: the pending
// promise, its ONE catalog-user hold, its ONE deadline, and the ONE `list` frame that serves every
// caller which arrives while that request is in flight.
//
// THE RULE. `requestSessionList(link)` is SINGLE-FLIGHT: the same link, whose
// `generation` AND `socket` are the ones the in-flight request was bound to, returns the SAME
// promise — so an `onLinkReady`/`onHello` overlap, a create/kill refresh and an ambient sweep tick
// all await ONE reply instead of each paying its own round-trip. A request bound to a connection the
// link has since abandoned (a reconnect dial, a closed socket) settles as a failure and releases its
// hold; it is NEVER reused as if the new connection had answered it.
//
// DI ONLY. Nothing here imports the link module (or a timer library, or a logger): `d` is the link's
// own resolved dependency object (`lib/remote-machine-link.js#_d`), and the three link-owned
// callbacks arrive through it — `sendCatalogList(link, d)`, `holdCatalogUser(link, d)` and
// `releaseCatalogUser(link, d)`. The timers and the default deadline are the link's too. A unit test
// therefore drives a fake clock and a stub send and never touches a socket.

// The original request deadline (lib/remote-machine-link.js's CATALOG_TIMEOUT_MS). Exported so the
// relay keeps publishing the same number it always did.
const DEFAULT_CATALOG_TIMEOUT_MS = 5000;
// Low-connectivity: the request
// deadline follows the box's measured RTO (4 RTO, ceiling 20 s); the link's own deadline (default the
// constant above) stays the floor. lib/link-quality-wiring.js is a dependency leaf and never reaches the
// link module, so the DI rule above (no import of the link) still holds.
const CATALOG_BUDGET = Object.freeze({ rtts: 4, ceilingMs: 20_000 });
const lqWiring = require('./link-quality-wiring');

function _num(value) {
  return Number(value) || 0;
}

function _hold(link, d) {
  // The link's own refcount is what the 60 s idle close reads (lib/remote-link-usage.js#hasUsers), so
  // the counters stay ON the link; only the transitions live here.
  if (typeof d.holdCatalogUser === 'function') d.holdCatalogUser(link, d);
  else link.catalogUsers = _num(link.catalogUsers) + 1;
}

function _release(link, d) {
  if (typeof d.releaseCatalogUser === 'function') d.releaseCatalogUser(link, d);
  else link.catalogUsers = Math.max(0, _num(link.catalogUsers) - 1);
}

/**
 * The in-flight request that still belongs to the link's CURRENT (generation, socket), or null. A
 * record created before this connection could send (a dial that has not completed) matches on its
 * generation, so the hello flush serves it on the very socket it was bound to; the next DIAL
 * finishes it first (see lib/remote-machine-link.js), so it can never outlive its connection.
 */
function pendingRequest(link) {
  const rec = link ? link.catalogPending : null;
  if (!rec || rec.done) return null;
  if (rec.generation !== link.generation) return null; // the dial generation moved on
  if (rec.socket && rec.socket !== link.socket) return null; // the connection was replaced/closed
  return rec;
}

/** Is a request in flight on this link at all (any generation)? */
function hasPending(link) {
  return !!(link && link.catalogPending && !link.catalogPending.done);
}

/**
 * Settle ONE record, exactly once: clear its deadline, drop it from the link's waiter map, release
 * the caller's catalog-user hold and resolve. The record clears the link slot only while it IS the
 * link's current record, so a late settle of an abandoned request can never clear or resolve the
 * request that replaced it.
 */
function _settle(link, rec, d, result) {
  if (!rec || rec.done) return false;
  rec.done = true;
  if (rec.timer) {
    try { d.clearTimeoutFn(rec.timer); } catch { /* expected: the injected deadline already fired */ }
    rec.timer = null;
  }
  if (link.catalogWaiters) link.catalogWaiters.delete(rec.seq);
  if (link.catalogPending === rec) link.catalogPending = null;
  _release(link, d);
  rec.resolve(result);
  return true;
}

function _sendList(link, d, rec) {
  let sent = false;
  try {
    sent = typeof d.sendCatalogList === 'function' ? d.sendCatalogList(link, d) !== false : false;
  } catch {
    sent = false; // expected: a send fault is a failed request, never a broken link
  }
  if (!sent) _settle(link, rec, d, { ok: false, code: 'machine_unreachable', error: 'catalog_send_failed' });
  return sent;
}

/**
 * Is this link CURRENTLY a healthy catalog subscription? Narrow on purpose — the
 * CONTROL link (the catalog lane, not a viewer link), not closed, ready with a live socket, holding a
 * full baseline from THIS generation and socket (`rows: []` counts: an empty box is a complete
 * answer), and with no gap resync in flight (a recorded gap means the baseline in hand is
 * known-invalid, so it is never called healthy). No TTL and no second heartbeat: the link's own ping
 * is what detects a lost transport.
 *
 * A baseline the box sent while it was
 * still RESTORING is not a synced list either — the box says so in-band (`frame.restoring === true`) and
 * this predicate now honours it, so the sweep keeps re-asking until a non-restoring list lands on the
 * same socket. A frame with no `restoring` at all behaves exactly as before.
 */
function hasHealthyCatalog(link) {
  if (!link || link.closed || !link.ready || !link.socket || link.kind !== 'control') return false;
  const last = link.lastSessions;
  if (!last || !Array.isArray(last.rows)) return false;
  if (last.generation !== link.generation || last.socket !== link.socket) return false;
  if (last.frame && last.frame.restoring === true) return false;
  const delta = link._sessionListDelta;
  return !(delta && (delta.resyncPending === true || delta.byId == null));
}

function _newRecord(link, d) {
  const rec = {
    seq: (link.catalogSeq = _num(link.catalogSeq) + 1),
    generation: link.generation,
    socket: link.socket || null,
    promise: null,
    resolve: null,
    done: false,
    timer: null,
  };
  rec.promise = new Promise((resolve) => { rec.resolve = resolve; });
  rec.settle = (result) => _settle(link, rec, d, result);
  if (!link.catalogWaiters) link.catalogWaiters = new Map();
  link.catalogPending = rec;
  link.catalogWaiters.set(rec.seq, rec.settle);
  _hold(link, d);
  const timeoutMs = lqWiring.linkBudgetMs(link && link.machineInstanceId, _num(d.catalogTimeoutMs) || DEFAULT_CATALOG_TIMEOUT_MS, CATALOG_BUDGET);
  const timer = d.setTimeoutFn(() => rec.settle({ ok: false, code: 'machine_unreachable', error: 'catalog_timeout' }), timeoutMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  rec.timer = timer;
  return rec;
}

/**
 * Ask the box for its session list over `link` — SINGLE-FLIGHT. One catalog user for the duration of
 * the request, released on the reply (or on the failure paths below), so the 60 s idle close still
 * applies to a catalog-only link and the hub never accumulates a permanently open connection.
 *
 * Every caller that arrives while a request is in flight on the SAME (generation, socket) awaits
 * that one promise; a caller that arrives after the connection moved on gets a fresh request.
 *
 * @returns {Promise<{ok: true, rows: Array, frame: object}|{ok: false, code: string, error: string}>}
 */
function requestSessionList(link, deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  if (!link || link.closed) return Promise.resolve({ ok: false, code: 'machine_unreachable', error: 'link_closed' });
  const current = pendingRequest(link);
  if (current) return current.promise;
  // A record whose (generation, socket) moved on belongs to a connection the link already abandoned:
  // finish it — hold + deadline — BEFORE the new baseline is created, so the two lifetimes never mix.
  if (hasPending(link)) _settle(link, link.catalogPending, d, { ok: false, code: 'machine_unreachable', error: 'link_replaced' });
  const rec = _newRecord(link, d);
  if (link.ready) _sendList(link, d, rec);
  return rec.promise;
}

/** The hello flush: ONE `list` for the pending request, never one per caller. */
function sendPendingList(link, d) {
  const rec = pendingRequest(link);
  if (!rec) return false;
  return _sendList(link, d, rec);
}

/**
 * The delta adapter's resync `list`: the gap asked for the burst ONCE, so that `list` IS
 * the request — it is recorded as the in-flight one, which is what makes a sweep tick landing behind
 * the gap coalesce onto it instead of sending a second `list`.
 */
function sendTrackedList(link, d) {
  if (!link || link.closed) return false;
  const current = pendingRequest(link);
  if (current) return true; // a `list` is already in flight: its full reply is this resync
  if (hasPending(link)) _settle(link, link.catalogPending, d, { ok: false, code: 'machine_unreachable', error: 'link_replaced' });
  const rec = _newRecord(link, d);
  return _sendList(link, d, rec);
}

/**
 * Settle whatever request is in flight — the reply landed, the socket went away, the link closed. A
 * no-op when nothing is pending, so every teardown path can call it unconditionally.
 */
function finishPending(link, d, result) {
  const rec = link ? link.catalogPending : null;
  if (!rec || rec.done) return false;
  return typeof rec.settle === 'function' ? rec.settle(result) : _settle(link, rec, d, result);
}

module.exports = {
  DEFAULT_CATALOG_TIMEOUT_MS,
  pendingRequest,
  hasPending,
  requestSessionList,
  sendPendingList,
  sendTrackedList,
  finishPending,
  hasHealthyCatalog,
};
