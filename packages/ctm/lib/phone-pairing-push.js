'use strict';

//
// THE PRODUCER of the phone-pairing push — the holder's half of "a pairing request reaches the hub the
// owner is using within seconds". A machine that HOLDS a pairing queue (its own `ctm_pairing_requests`
// rows) pushes its `phone_access.pending` answer UP every AUTHENTICATED peer-control socket:
//   * within PAIRING_PUSH_DEBOUNCE_MS of any change to its own queue (create / approve / reject /
//     expire) — debounced, so a burst of writes is one frame;
//   * at once when a control socket opens (`noteSocketOpen`);
//   * every PAIRING_PUSH_KEEPALIVE_MS with a strictly increasing `seq`.
//
// THE FRAME:
//   { type:'phone-pairing', machine, machineName, bootId, seq, at, facts, pending, truncated }
// where `{facts, pending}` is EXACTLY what the `phone_access.pending` bridge op answers for the same
// store state (`readPending()` is the injected twin of that op — the boot wiring hands in the same
// `selfAnchorFacts()` + `pendingOnSelf()` pair the op body runs, so push and pull can never diverge.
// At most PAIRING_PUSH_MAX_ROWS rows; `truncated:true` past that.
//
// IT REUSES, NEVER COPIES. The authenticated-control-socket rule and the fan-out filter are the
// SAME `_isControlSocket` / `_controlSocketsForSend` the owner-asks outbox uses
// (lib/owner-asks.js, now exported unchanged): a browser socket (no peer link) and a viewer socket are
// never written, whatever the caller hands in. The frame is session-less by construction, so it must
// also be on lib/peer-link-frame-policy.js's allow-list, or the box's own outbound choke point
// would drop it.
//
// NO CLOCK OF ITS OWN. `now` and the four timer hooks are injected (defaults are the real ones), so the
// debounce, the keepalive and the expiry timer are all drivable with fake timers and fake sockets.
//
// FLAG. `CTM_PHONE_PAIRING_PUSH`, default ON, read through lib/env-flags.js. Off means no
// outbox is constructed at all (`createPairingPushOutboxIfEnabled` answers null), so no frame is ever
// sent. The hub ignores received frames under the same flag.

const { boolFlag } = require('./env-flags');
// The ONE authenticated-control-socket rule and the ONE fan-out filter, exported by the owner-asks
// outbox and reused here unchanged (this module never re-implements `ws.auth`/scope checks).
const { _isControlSocket, _controlSocketsForSend } = require('./owner-asks');
// The frame's `machineName` is the
// ONE policy's label for this machine (machine-self), never its id.
const { ownerNameOf } = require('./machine-owner-label');

const PAIRING_PUSH_DEBOUNCE_MS = 250;
const PAIRING_PUSH_KEEPALIVE_MS = 15000;
// The row cap. `truncated:true` makes overflow visible instead of silently dropping the tail.
const PAIRING_PUSH_MAX_ROWS = 50;

/**
 * Is the phone-pairing push ON? Default ON (`!== '0'`), read through the one flag seam.
 *
 * The real (process.env) path goes through lib/env-flags.js (`tools/flag-lint.js` forbids a raw
 * `process.env.CTM_*` read outside lib/env-flags.js); a caller-supplied env object keeps the exact
 * `!== '0'` semantics verbatim — the same shape as lib/owner-asks.js#ownerAsksEnabled.
 */
function pairingPushEnabled(env = process.env) {
  if (env === process.env) return boolFlag('CTM_PHONE_PAIRING_PUSH', true);
  return env.CTM_PHONE_PAIRING_PUSH !== '0';
}

function _text(value) {
  return value === undefined || value === null ? '' : String(value);
}

/** Read `readPending()`, tolerating a synchronous fixture as well as the Promise the op answers. */
async function _awaitPending(readPending) {
  const value = readPending();
  return value && typeof value.then === 'function' ? await value : value;
}

/**
 * The frame for `{facts, pending}` at `frameSeq`. Content only — the caller owns `seq`/`at`.
 * The row cap is applied here, so no caller can forget it.
 */
function _frameFrom(body, { machine, machineName, bootId, seq, at }) {
  const facts = body && typeof body.facts === 'object' && body.facts ? body.facts : {};
  const rows = body && Array.isArray(body.pending) ? body.pending : (Array.isArray(body) ? body : []);
  const truncated = rows.length > PAIRING_PUSH_MAX_ROWS;
  return {
    type: 'phone-pairing',
    machine,
    machineName,
    bootId,
    seq,
    at,
    facts,
    pending: truncated ? rows.slice(0, PAIRING_PUSH_MAX_ROWS) : rows,
    truncated,
  };
}

/** The soonest FUTURE `expiresAt` among `pending` rows, or null. The one expiry input. */
function _soonestExpiry(pending, at) {
  let soonest = null;
  for (const row of Array.isArray(pending) ? pending : []) {
    const expiresAt = Number(row && row.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= at) continue;
    if (soonest === null || expiresAt < soonest) soonest = expiresAt;
  }
  return soonest;
}

/**
 * The holder-side outbox. See the header for the contract; `deps` is the whole world (no globals read).
 *
 * @param {object} deps
 * @param {() => Iterable} [deps.sockets] the same candidate set the owner-asks outbox is handed
 *   (`S.wss.clients`); this module filters it to authenticated peer-control sockets.
 * @param {() => ({facts:object, pending:object[]}|Promise<…>)} [deps.readPending] the body of the
 *   `phone_access.pending` op — `{facts, pending}` for the holder's own store.
 * @param {() => {instanceId:string, displayName?:string}} [deps.selfIdentity] this machine's identity
 *   (the frame's `machine` / `machineName`).
 * @param {string} [deps.bootId] the boot id (`seq` is monotonic within it); default a fresh uuid.
 * @param {object} [deps.timers] `{now, setTimeout, clearTimeout, setInterval, clearInterval}`; each
 *   default is the real one, and any of the five may be passed individually instead.
 * @param {Function} [deps.log] one-line reporter (default console.warn).
 * @param {(() => object|null)|object|null} [deps.readPresenceView] the presence seam the fan-out
 *   ORDER uses (passed straight to `_controlSocketsForSend`); absent = today's order.
 * @param {Function} [deps.routeTargets] the CARD fan-out ORDER router (`lib/owner-route.js`), passed
 *   straight to `_controlSocketsForSend`; absent = today's order.
 * @returns {{noteChanged:Function, noteSocketOpen:Function, stop:Function, stats:Function}}
 */
function createPairingPushOutbox(deps = {}) {
  const {
    sockets = () => [],
    readPending = () => ({ facts: {}, pending: [] }),
    selfIdentity = () => ({ instanceId: '', displayName: '' }),
    log = (message) => console.warn(message),
    send = () => {},
    readPresenceView,
    routeTargets,
  } = deps;

  // The clock and the four timer hooks are INJECTED (defaults are the real ones). The call sites below
  // read as bare `setTimeout(`/`setInterval(` for the reason lib/owner-asks.js documents: a timer site
  // this module OWNS must be a visible stabilization surface (tools/stabilization-lint.js) registered in
  // release/ownership-registry.json, so the aliases are named here, never re-spelled at the call.
  // `deps.timers.<hook>` is accepted as well as a top-level `deps.<hook>`, so a caller may hand in
  // either `{setTimeout}` or `{timers:{setTimeout}}`.
  const timers = deps.timers || {};
  const now = deps.now || timers.now || Date.now;
  const setTimeout = deps.setTimeout || timers.setTimeout || global.setTimeout;
  const clearTimeout = deps.clearTimeout || timers.clearTimeout || global.clearTimeout;
  const setInterval = deps.setInterval || timers.setInterval || global.setInterval;
  const clearInterval = deps.clearInterval || timers.clearInterval || global.clearInterval;

  const bootId = deps.bootId !== undefined && deps.bootId !== null
    ? _text(deps.bootId)
    : require('node:crypto').randomUUID();
  // `seq` is monotonic per bootId and strictly increases per send. 0 = never framed.
  let seq = 0;
  let debounceTimer = null;
  let expiryTimer = null;
  let stopped = false;
  // Serialises every emit, so two overlapping reads can never reorder their `seq` assignments.
  let queue = Promise.resolve();

  function _identity() {
    const value = selfIdentity() || {};
    // `machine` keeps the id; `machineName` is the policy's label, never an id.
    return { machine: _text(value.instanceId), machineName: ownerNameOf(value) };
  }

  /** The control sockets a fan-out frame goes to (authenticated peer-control only), active hub first. */
  function _targets() {
    return _controlSocketsForSend(sockets(), readPresenceView, routeTargets);
  }

  /**
   * Arm ONE timer for the earliest pending `expiresAt`, cleared and re-armed after every send, so
   * an expired request leaves the snapshot without waiting for the keepalive. No polling loop.
   */
  function _armExpiry(pending) {
    if (expiryTimer) {
      try { clearTimeout(expiryTimer); } catch { /* expected: the timer already fired or died with its realm */ }
      expiryTimer = null;
    }
    if (stopped) return;
    const soonest = _soonestExpiry(pending, Number(now()));
    if (soonest === null) return;
    const delay = Math.max(1, soonest - Number(now()) + 1);
    expiryTimer = setTimeout(() => { expiryTimer = null; noteChanged('expire'); }, delay);
    if (expiryTimer && typeof expiryTimer.unref === 'function') expiryTimer.unref();
  }

  /** One read + one frame + fan-out. `target` (an array) narrows the send to those sockets only. */
  async function _emit(target) {
    if (stopped) return;
    let body;
    try {
      body = await _awaitPending(readPending);
    } catch (error) {
      // REPORT: a store-read fault skips THIS frame; the next debounce/keepalive retries.
      log(`[phone-pairing] readPending failed: ${(error && error.message) || error}`);
      return;
    }
    if (stopped) return;
    const identity = _identity();
    seq += 1;
    const frame = _frameFrom(body, {
      machine: identity.machine, machineName: identity.machineName, bootId, seq, at: Number(now()) || 0,
    });
    const list = Array.isArray(target) ? target : _targets();
    for (const ws of list) {
      try {
        send(ws, JSON.stringify(frame));
      } catch (error) {
        // REPORT: one dead hub socket must never fail the frame for the others
        log(`[phone-pairing] send failed: ${(error && error.message) || error}`);
      }
    }
    _armExpiry(frame.pending);
  }

  /** Append one emit to the serial queue; returns the promise so tests can await it. */
  function _enqueue(target) {
    queue = queue.then(() => _emit(target));
    return queue;
  }

  /**
   * A pairing-queue producer changed (create / approve / reject / expire). Debounced: three calls inside
   * one window send exactly one frame.
   */
  function noteChanged(reason) { // eslint-disable-line no-unused-vars -- reason is carried for the log/tests
    if (stopped || debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      _enqueue(null);
    }, PAIRING_PUSH_DEBOUNCE_MS);
    if (debounceTimer && typeof debounceTimer.unref === 'function') debounceTimer.unref();
  }

  /** The immediate snapshot a newly opened control socket gets (that socket only). */
  function noteSocketOpen(ws) {
    if (stopped || !_isControlSocket(ws)) return;
    _enqueue([ws]);
  }

  const keepaliveTimer = setInterval(() => { if (!stopped) _enqueue(null); }, PAIRING_PUSH_KEEPALIVE_MS);
  if (keepaliveTimer && typeof keepaliveTimer.unref === 'function') keepaliveTimer.unref();

  function stop() {
    stopped = true;
    for (const clear of [
      () => { if (debounceTimer) clearTimeout(debounceTimer); },
      () => { if (expiryTimer) clearTimeout(expiryTimer); },
      () => clearInterval(keepaliveTimer),
    ]) {
      try { clear(); } catch { /* expected: the timer already fired or died with its realm */ }
    }
    debounceTimer = null;
    expiryTimer = null;
  }

  /** Diagnostics: the current sequence, the boot id and how many control sockets would be written. */
  function stats() {
    return {
      bootId, seq, stopped, keepaliveMs: PAIRING_PUSH_KEEPALIVE_MS, debounceMs: PAIRING_PUSH_DEBOUNCE_MS,
      controlSockets: _targets().length,
    };
  }

  return Object.freeze({ noteChanged, noteSocketOpen, stop, stats });
}

/** The flag-aware constructor — `null` (and no timers) when the lane is off. */
function createPairingPushOutboxIfEnabled(deps = {}, env = process.env) {
  if (!pairingPushEnabled(env)) return null;
  return createPairingPushOutbox(deps);
}

module.exports = {
  PAIRING_PUSH_DEBOUNCE_MS,
  PAIRING_PUSH_KEEPALIVE_MS,
  PAIRING_PUSH_MAX_ROWS,
  pairingPushEnabled,
  createPairingPushOutbox,
  createPairingPushOutboxIfEnabled,
};
