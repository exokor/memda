'use strict';

// The process-wide RUNTIME that feeds the PURE model lib/owner-presence.js from real owner sockets on
// THIS machine. It is deliberately small and local:
//
//   * ONE tracker per process, created lazily and reachable as getOwnerPresence(). The model stays
//     pure (no timers, no I/O) — this module owns the impure edges: the socket -> surface mapping,
//     the owner-door judge and the CTM_OWNER_PRESENCE kill switch.
//   * The owner door is decided by lib/prompt-origin-runtime.js#classifyDoor (the single judge).
//     A machine-principal / sync-peer / runtime-api socket NEVER creates a surface.
//   * surfaceId is the socket's own opaque ws.clientId, so a reconnect on the same clientId
//     keeps its surface.
//   * IN-MEMORY ONLY. Persists nothing, propagates nothing and exposes
//     no route or tool — so this file never requires db.js, the session map or the hub bridge.
//
// Time is injectable (deps.now) so a test drives every window with a fake clock; the model stamps
// receipt itself, so presence-beat ignores a client-supplied `at` for ordering.

const crypto = require('node:crypto');
const { createOwnerPresence } = require('./owner-presence');
const { classifyDoor } = require('./prompt-origin-runtime');
const flags = require('./env-flags');

// The beat reasons the server accepts. Anything else is ignored (never an error frame).
const BEAT_REASONS = Object.freeze(['input', 'visible', 'hidden']);

// DOORS: the door vocabulary the model validates against, derived from the auth the door judge
// already classified. `owner_ui` splits into loopback vs owner-session; `owner_phone` is the device
// token door.
function surfaceForAuth(auth, transportKind = 'ws') {
  const door = classifyDoor(transportKind, auth);
  if (!door || door.actor !== 'owner') return null;
  if (door.source === 'owner_phone') return { kind: 'phone', door: 'device-token' };
  if (door.source !== 'owner_ui') return null;
  const loopback = auth?.source === 'loopback' && auth.authenticated === true && auth.isLoopback === true;
  return { kind: 'web', door: loopback ? 'loopback' : 'owner-session' };
}

let _deps = {
  selfIdentity: () => ({ instanceId: '', displayName: null }),
  now: () => Date.now(),
  bootId: null, // minted on first tracker creation, so a re-configure in a test can re-mint
};
let _presence = null;
// The persistence seam. `{ persist(payload), load() }`, resolved LAZILY from
// lib/agent-memory-bootstrap.js (the db-owner op path) unless a caller injects one via configure(),
// which a test does so it can drive a real temp db synchronously. Never resolved at module load: this
// module is required before boot configures identity and must not pull the db graph in.
let _store = null;
let _restoreAttempted = false;
// The ONE publish-hook slot. The presence LINK registers its `markDirty` here through
// setPublishHook() (from its own configure(), the path server/init/08.js drives) and clears it in
// stop(). This module therefore holds NO require of the link: the graph is link -> runtime only, and
// the callback goes the other way through this slot — no dependency cycle.
let _publishHook = null;

/** True unless `CTM_OWNER_PRESENCE` is a falsy token (default ON in source, `!== '0'` polarity). */
function enabled() {
  return flags.ownerPresenceEnabled();
}

/**
 * Publish a LOCAL change promptly.
 *
 * A local producer just changed what this machine would publish, so arm the presence link's 1 s change
 * debounce instead of waiting up to a full 30 s keepalive for the change to leave the machine. The
 * debounce itself is `lib/owner-presence-link.js#markDirty`: its first line is
 * `if (stopped || !d.isEnabled()) return false;` and its second is `if (debounceTimer) return false;`,
 * so every call inside the window is a no-op and the ONE armed callback runs `_sendLocal()` exactly
 * once — keystroke-rate input therefore costs at most one whole-set frame per debounce window.
 *
 * INVERTED EDGE: this module holds NO require of the link. The link requires THIS
 * module (link -> runtime, one direction) and registers its `markDirty` through setPublishHook() when
 * it is configured at boot (server/init/08.js), so the two modules are no longer a dependency cycle.
 * ADVISORY: a throwing hook never reaches the presence write that armed it. The kill switch is
 * honoured HERE as well as inside the link, so a disabled runtime arms nothing at all.
 *
 * Deliberately NOT called from sweepLocal(): the 30 s `timer:memda-work-heartbeat` already publishes
 * (server/init/08.js), so arming from the sweep would be a second producer for the same tick.
 *
 * @returns {boolean} true when this call armed the debounce, false when nothing was armed
 */
function _armPublish() {
  if (!enabled()) return false;
  const hook = _publishHook;
  if (typeof hook !== 'function') return false;
  try {
    return hook() === true;
  } catch {
    // REPORT via false: a hook fault never reaches the caller — the next 30 s tick heals it.
    return false;
  }
}

/**
 * The publish-hook seam that breaks the runtime <-> link cycle. The presence link calls
 * this from its own configure() and clears it (null) in stop(), so a stopped link is never called and
 * the runtime never requires the link. A null or non-function clears the slot.
 *
 * @param {Function|null} fn the link's `markDirty`, or null to clear
 * @returns {Function|null} the hook now installed
 */
function setPublishHook(fn) {
  _publishHook = typeof fn === 'function' ? fn : null;
  return _publishHook;
}

/**
 * Configure the runtime once at server init. `selfIdentity`/`now` are LAZY accessors: the identity
 * (the same id + display name the instance manifest publishes) is only readable after the population
 * and hub-bridge steps have run, well after this module is required.
 */
function configure(deps = {}) {
  if (deps && typeof deps.selfIdentity === 'function') _deps.selfIdentity = deps.selfIdentity;
  if (deps && typeof deps.now === 'function') _deps.now = deps.now;
  if (deps && typeof deps.bootId === 'string' && deps.bootId) _deps.bootId = deps.bootId;
  if (deps && deps.store) _store = deps.store;
  // Read-back: load the last process's rows ONCE, now that identity is configured. Sync when a
  // store is injected (a test), async on the db-owner op (production) — in which case the first
  // sweep retries if the worker was not up yet.
  // Marked attempted BEFORE the read: an async load that rejects clears it (see restoreFromStore), so
  // only a failed read is retried by the sweep — a pending or successful one is never re-issued.
  _restoreAttempted = false;
  _restoreOnce();
}

/** Resolve the persistence seam once. Returns null when no worker client is reachable. */
function _storeOrNull() {
  if (_store) return _store;
  try {
    const bootstrap = require('./agent-memory-bootstrap');
    _store = {
      persist: (payload) => bootstrap.persistOwnerPresence(payload),
      load: () => bootstrap.loadOwnerPresence(),
    };
    return _store;
  } catch {
    // REPORT via null: presence stays in memory, which is the whole contract.
    return null;
  }
}

/**
 * Read-back. Load the persisted rows into the model as RESTORED entries. Never throws: a
 * disabled flag, an unreachable store or a failed read returns an outcome and leaves the in-memory
 * view exactly as it was.
 *
 * @returns {{ restored:number, reason:string }}
 */
function restoreFromStore() {
  if (!enabled()) return { restored: 0, reason: 'disabled' };
  const store = _storeOrNull();
  if (!store || typeof store.load !== 'function') return { restored: 0, reason: 'no-store' };
  let rows;
  try {
    rows = store.load();
  } catch {
    // REPORT: an unreadable store leaves the model empty; the next boot tries again.
    return { restored: 0, reason: 'load-failed' };
  }
  if (rows && typeof rows.then === 'function') {
    rows.then(
      (loaded) => { try { getOwnerPresence().restore(loaded); } catch { /* expected: a malformed persisted row set is ignored — the view keeps whatever it had */ } },
      () => { _restoreAttempted = false; /* HANDLE: the owner worker was not up yet — the next sweep retries the boot-race read */ },
    );
    return { restored: 0, reason: 'async' };
  }
  try {
    return { restored: getOwnerPresence().restore(rows).restored, reason: 'ok' };
  } catch {
    // REPORT: a malformed row set is ignored, never fatal.
    return { restored: 0, reason: 'restore-failed' };
  }
}

/** One-shot guard for the sweep-driven retry (the boot-time restore ran already). */
function _restoreOnce() {
  if (_restoreAttempted) return;
  _restoreAttempted = true;
  const outcome = restoreFromStore();
  // keep retrying until the store answers; an in-flight async load is not a failure (its rejection
  // handler clears the flag), so it is never re-issued every tick
  if (outcome.reason !== 'ok' && outcome.reason !== 'async') _restoreAttempted = false;
}

/** Fire-and-forget: persist the rows the MODEL says are due (PERSIST_MS throttle + always on gone). */
function _persistDue(opts = {}) {
  try {
    const store = _storeOrNull();
    if (!store || typeof store.persist !== 'function') return false;
    const t = opts && Number.isFinite(opts.nowMs) ? opts.nowMs : _deps.now();
    let due;
    try {
      due = getOwnerPresence().persistRows({ nowMs: t });
    } catch {
      // HANDLE: advisory-only — a model fault just skips this window.
      return false;
    }
    if (!due || (due.surfaces.length === 0 && due.origins.length === 0)) return false;
    const view = getOwnerPresence().view({ nowMs: t });
    const stateBySurface = new Map();
    for (const row of view.surfaces) {
      if (row.confidence === 'local') stateBySurface.set(row.surface.surfaceId, row.state);
    }
    const self = view.self;
    const payload = {
      updatedAtMs: t,
      surfaces: due.surfaces.map((s) => ({
        surfaceId: s.surfaceId,
        kind: s.kind,
        door: s.door,
        machineInstanceId: self.instanceId,
        machineDisplayName: self.displayName,
        state: stateBySurface.get(s.surfaceId) || 'away',
        lastInputAtMs: s.lastInputAtMs,
      })),
      origins: [],
    };
    const dueOrigins = new Set(due.origins.map((o) => o.instanceId));
    for (const row of view.surfaces) {
      if (row.confidence === 'local') continue;
      if (!dueOrigins.has(row.machine.instanceId)) continue;
      payload.origins.push({
        originInstanceId: row.machine.instanceId,
        surfaceId: row.surface.surfaceId,
        machineDisplayName: row.machine.displayName,
        kind: row.surface.kind,
        door: row.surface.door,
        state: row.state,
        lastInputAtMs: row.inputAgeMs == null ? null : Math.max(0, t - row.inputAgeMs),
        lastHeardAtMs: Number.isFinite(row.heardAgeMs) ? Math.max(0, t - row.heardAgeMs) : null,
      });
    }
    const pending = store.persist(payload);
    if (pending && typeof pending.catch === 'function') {
      pending.catch(() => { /* expected: presence is advisory — a failed persist never reaches a caller and the next sweep retries */ });
    }
    return true;
  } catch {
    // REPORT via false: a model/store fault in this window never reaches the tick that called it.
    return false;
  }
}

/** The one tracker for this process, created on first use. Never null, so `view()` is always safe. */
function getOwnerPresence() {
  if (!_presence) {
    _presence = createOwnerPresence({
      selfIdentity: _deps.selfIdentity,
      now: _deps.now,
      bootId: _deps.bootId || (_deps.bootId = crypto.randomUUID()),
    });
  }
  return _presence;
}

/** The owner surface this socket's door belongs to, or null for a non-owner door. */
function surfaceOf(ws) {
  if (!ws || !ws.clientId) return null;
  return surfaceForAuth(ws.auth);
}

/** Connect hook (server/init/08.js, right after `ws.auth` is set). */
function noteSocketConnect(ws) {
  if (!enabled()) return false;
  const surface = surfaceOf(ws);
  if (!surface) return false;
  try {
    getOwnerPresence().noteConnect(ws.clientId, surface);
    _armPublish(); // a new owner surface is a change worth publishing (debounced).
    return true;
  } catch {
    // HANDLE: a malformed surface is skipped — presence is advisory and may never break a connection.
    return false;
  }
}

/** Close hook (server/init/08.js, inside `ws.on('close')`). Keeps the surface for the 30 s grace. */
function noteSocketDisconnect(ws) {
  if (!enabled()) return false;
  if (!ws || !ws.clientId) return false;
  try {
    getOwnerPresence().noteDisconnect(ws.clientId);
    _armPublish(); // the close is a change too (state moves toward away/gone).
    return true;
  } catch {
    // HANDLE: advisory-only — a close path never throws because presence could not be recorded.
    return false;
  }
}

/** Owner input on an owner-door socket. Server stamps receipt time; the client's `at` is
 *  NOT consulted for ordering. */
function noteSocketInput(ws) {
  if (!enabled()) return false;
  const surface = surfaceOf(ws);
  if (!surface) return false;
  try {
    const presence = getOwnerPresence();
    // The connect hook normally ran already; make sure an input on a not-yet-seen surface still
    // carries the right kind/door instead of the model's loopback default.
    presence.noteConnect(ws.clientId, surface);
    // The client only reports input while its page is visible (skips a hidden tab), so an input
    // is itself evidence of visibility — and it is what recovers a surface whose stale `visible:false`
    // survived a reconnect (the model keeps `visible` across noteConnect).
    presence.noteVisibility(ws.clientId, true);
    presence.noteInput(ws.clientId);
    _armPublish(); // owner input — the debounce makes the keystroke rate cost ≤1 frame/window.
    return true;
  } catch {
    // HANDLE: advisory-only — a presence fault never blocks the input it observes.
    return false;
  }
}

/** The `presence-beat` frame: reason `input` -> noteInput, `visible`/`hidden` -> noteVisibility. */
function noteBeat(ws, msg) {
  if (!enabled()) return false;
  const reason = String((msg && msg.reason) || '');
  if (!BEAT_REASONS.includes(reason)) return false;
  const surface = surfaceOf(ws);
  if (!surface) return false;
  try {
    const presence = getOwnerPresence();
    presence.noteConnect(ws.clientId, surface);
    if (reason === 'input') {
      // Same rule as noteSocketInput: the client never reports an input beat from a hidden page.
      presence.noteVisibility(ws.clientId, true);
      presence.noteInput(ws.clientId);
    } else {
      presence.noteVisibility(ws.clientId, reason === 'visible');
    }
    _armPublish(); // a beat changes the surface the pool sees — publish it debounced.
    return true;
  } catch {
    // HANDLE: advisory-only — a beat is telemetry, never a delivery.
    return false;
  }
}

/** The periodic sweep, driven by an EXISTING tick (no new timer is created here). */
function sweepLocal(opts = {}) {
  if (!enabled()) return { dropped: 0 };
  let result = { dropped: 0 };
  try {
    result = getOwnerPresence().sweep(opts);
  } catch {
    // HANDLE: advisory-only — a failed sweep just leaves the rows for the next tick.
    result = { dropped: 0 };
  }
  // Ride THIS tick for both the persistence write and the boot-race restore retry — no new
  // timer. Both are fire-and-forget and never throw into the tick; a failure is REPORTed (swallowed)
  // and ignored.
  _restoreOnce();
  _persistDue(opts);
  return result;
}

/** The single read accessor will later project onto a route/MCP tool. */
function view(opts = {}) {
  return getOwnerPresence().view(opts);
}

function _resetForTest() {
  _presence = null;
  _store = null;
  _restoreAttempted = false;
  _publishHook = null;
  _deps = {
    selfIdentity: () => ({ instanceId: '', displayName: null }),
    now: () => Date.now(),
    bootId: null,
  };
}

module.exports = {
  configure,
  enabled,
  getOwnerPresence,
  surfaceForAuth,
  setPublishHook,
  noteSocketConnect,
  noteSocketDisconnect,
  noteSocketInput,
  noteBeat,
  sweepLocal,
  view,
  restoreFromStore,
  _persistDue,
  BEAT_REASONS,
  _resetForTest,
};
