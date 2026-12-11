'use strict';

// The phone-pairing hub.
//
// THE CONSUMER of the phone-pairing push — the hub's half of "a pairing request reaches the hub the
// owner is using within seconds". The holder (lib/phone-pairing-push.js) sends a `phone-pairing`
// frame up every AUTHENTICATED control socket; lib/remote-machine-link.js's sink router
// (lib/remote-machine-link-sinks.js) hands each one here, keyed by the DELIVERING link's peer id, and
// lib/phone-access.js reads the newest accepted one back through its `freshAnswer` seam so a plan can
// answer WITHOUT dialling the member.
//
// IN MEMORY ONLY, LINK-KEYED, NEVER DECIDED HERE. A pushed snapshot is a READ the holder
// delivered, not a copy: it is stored per the LINK's authenticated peer instance id (a frame whose
// `machine` differs is dropped), superseded only by a higher `(bootId, seq)`, fresh for
// PAIRING_PUSH_FRESH_MS after the last frame, and marked stale the moment the link drops. Approve and
// reject still call the holder (`phone_access.decide`, unchanged) — nothing is decided locally.
//
// THE VALIDATOR IS THE PULL'S OWN. `validate` defaults to a reader built from
// lib/phone-access-peer.js, so a dropped-in frame is normalized exactly as a `phone_access.pending`
// reply is and a push and a pull cannot diverge (parity, rejection).
//
// FLAG. `CTM_PHONE_PAIRING_PUSH`, default ON, read through lib/env-flags.js (tools/flag-lint.js
// forbids a raw `process.env.CTM_*` read outside it). Off means an arriving frame is consumed and
// ignored (returned false, nothing stored), so the plan falls back to the pull path.

const { boolFlag } = require('./env-flags');
const peer = require('./phone-access-pending-shape');

/** How long a pushed answer stays fresh after the frame that carried it (two keepalives + slack). */
const PAIRING_PUSH_FRESH_MS = 40000;

/**
 * Is the phone-pairing push lane ON? Default ON (`!== '0'`), read through the one flag seam.
 * The real (process.env) path goes through lib/env-flags.js; a caller-supplied env object keeps the
 * exact `!== '0'` semantics — the same shape as lib/phone-pairing-push.js#pairingPushEnabled.
 */
function pairingPushEnabled(env = process.env) {
  if (env === process.env) return boolFlag('CTM_PHONE_PAIRING_PUSH', true);
  return env.CTM_PHONE_PAIRING_PUSH !== '0';
}

/**
 * The expiry rule, mirrored: a row whose `expiresAt` is a positive finite number in the past is dropped.
 * Pure; the caller passes the clock it read.
 */
function _liveRows(rows, now) {
  const list = Array.isArray(rows) ? rows : [];
  return list.filter((row) => {
    const expiresAt = Number(row && row.expiresAt);
    return !(Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= now);
  });
}

/**
 * The fingerprint of a pushed queue — its request ids, sorted and de-duplicated. `onChanged`
 * fires only when this CHANGES, so a keepalive that re-sends the same set is silent and the
 * store stays O(rows) per frame however fast a holder pushes (the 200-frames/s abuse case).
 */
function fingerprintOf(pending) {
  const ids = new Set();
  for (const row of Array.isArray(pending) ? pending : []) {
    const id = String((row && row.requestId) || '');
    if (id) ids.add(id);
  }
  return [...ids].sort().join('\u0000');
}

/**
 * The default `validate`: read a `phone-pairing` frame's `{facts, pending}` through the SAME parser the
 * pull path uses and refuse a frame whose facts are not an object or whose rows are malformed.
 * The `malformedField` from lib/phone-access-peer.js's `validatePendingRows` is exactly the pull's own
 * verdict, so an invalid row is `malformed` on both carriers.
 *
 * @returns {{facts:object, pending:object[]}|null} the normalized body, or null to refuse the frame
 */
function _defaultValidate(frame) {
  const body = frame && typeof frame === 'object' ? frame : null;
  if (!body) return null;
  const facts = body.facts && typeof body.facts === 'object' && !Array.isArray(body.facts) ? body.facts : null;
  if (!facts) return null;
  const parsed = peer.parsePendingAnswer({ ...facts, pending: body.pending });
  if (parsed.malformedField) return null;
  return { facts: parsed.facts, pending: parsed.pending };
}

/**
 * `createPairingHubStore`. One instance owns the per-link map; the process holds one (below) and
 * lib/api/phone-access.js reads it through the `freshAnswer` seam.
 *
 * @param {{now?:Function, validate?:Function, onChanged?:Function, enabled?:Function}} [options]
 *        `now` is the injected clock (ms); `validate(frame)` returns `{facts, pending}` or null;
 *        `onChanged(instanceId)` fires only when the request-id set changes; `enabled` gates the lane.
 * @returns {{noteFrame:Function, noteLinkDown:Function, freshAnswer:Function, snapshot:Function,
 *   reset:Function}}
 */
function createPairingHubStore({ now = Date.now, validate, onChanged, enabled } = {}) {
  const clock = typeof now === 'function' ? now : Date.now;
  const parse = typeof validate === 'function' ? validate : _defaultValidate;
  const changed = typeof onChanged === 'function' ? onChanged : () => {};
  const isEnabled = typeof enabled === 'function' ? enabled : pairingPushEnabled;
  const byLink = new Map();     // instanceId -> {facts, pending, at, seq, bootId, receivedAt, fingerprint, truncated, down}
  const lastSeq = new Map();    // instanceId -> {bootId, seq}  (the newest accepted frame, kept across a link-down)

  /**
   * Accept ONE upstream frame for the link whose authenticated peer id is `linkInstanceId`.
   * Drops a frame whose `machine` names another machine (never trusted over the link), a `(bootId, seq)`
   * not newer than the last accepted one (a new bootId always wins), and a malformed facts/rows body.
   *
   * @returns {boolean} true iff the frame was accepted and stored
   */
  function noteFrame(linkInstanceId, frame) {
    if (!isEnabled()) return false; // Off — consumed and ignored
    const id = String(linkInstanceId || '');
    if (!id) return false;
    const incoming = frame && typeof frame === 'object' ? frame : null;
    if (!incoming) return false;
    if (String(incoming.machine || '') !== id) return false; // The LINK's peer id, never the frame's claim
    const bootId = String(incoming.bootId || '');
    const seq = Number(incoming.seq);
    if (!Number.isFinite(seq)) return false;
    const last = lastSeq.get(id);
    if (last && last.bootId === bootId && seq <= last.seq) return false; // same boot, not newer
    let parsed = null;
    try {
      parsed = parse(incoming);
    } catch {
      return false; // expected: a validator that throws is "malformed", never a thrown frame loop
    }
    if (!parsed || !parsed.facts || !Array.isArray(parsed.pending)) return false;
    const fingerprint = fingerprintOf(parsed.pending);
    const previous = byLink.get(id);
    lastSeq.set(id, { bootId, seq });
    byLink.set(id, {
      facts: parsed.facts,
      pending: parsed.pending,
      at: Number(incoming.at) || 0,
      seq,
      bootId,
      receivedAt: Number(clock()) || 0,
      fingerprint,
      // A holder with more than the cap sends `truncated:true`; the hub then also pulls
      // (freshAnswer returns null for it) rather than offering a partial queue as authoritative.
      truncated: incoming.truncated === true,
      down: false,
    });
    // Exactly one change signal per fingerprint change; a keepalive with the same set fires nothing.
    if (!previous || previous.fingerprint !== fingerprint) {
      try {
        changed(id);
      } catch { /* expected: a broadcast fault never fails the link's frame loop */ }
    }
    return true;
  }

  /**
   * This machine's link is gone — its pushed answer is no longer fresh at once, so the plan
   * falls back to the pull. The accepted `(bootId, seq)` watermark is kept, so a re-attach cannot replay
   * an already-superseded frame.
   */
  function noteLinkDown(linkInstanceId) {
    const id = String(linkInstanceId || '');
    const entry = byLink.get(id);
    if (entry) entry.down = true;
    return true;
  }

  /**
   * The freshest accepted answer for `instanceId`, or null. Null when the lane is off, when
   * nothing was accepted, when the last frame was truncated (so the plan must pull), when the link
   * went down, or when the last frame is older than PAIRING_PUSH_FRESH_MS. Rows past their `expiresAt`
   * are filtered out of the returned set (the expiry rule, mirrored).
   *
   * @returns {{facts:object, pending:object[], at:number, seq:number}|null}
   */
  function freshAnswer(instanceId) {
    if (!isEnabled()) return null;
    const id = String(instanceId || '');
    const entry = byLink.get(id);
    if (!entry || entry.down || entry.truncated) return null;
    const now = Number(clock()) || 0;
    if (now - entry.receivedAt >= PAIRING_PUSH_FRESH_MS) return null;
    return { facts: entry.facts, pending: _liveRows(entry.pending, now), at: entry.at, seq: entry.seq };
  }

  /** Diagnostics: what the store currently holds, per link (no clock read, so it is test-friendly). */
  function snapshot() {
    const out = {};
    for (const [id, entry] of byLink) {
      out[id] = {
        bootId: entry.bootId,
        seq: entry.seq,
        at: entry.at,
        receivedAt: entry.receivedAt,
        count: Array.isArray(entry.pending) ? entry.pending.length : 0,
        fingerprint: entry.fingerprint,
        truncated: entry.truncated,
        down: entry.down,
      };
    }
    return out;
  }

  /** Tests only: forget every stored answer and every `(bootId, seq)` watermark. */
  function reset() {
    byLink.clear();
    lastSeq.clear();
    return true;
  }

  return { noteFrame, noteLinkDown, freshAnswer, snapshot, reset };
}

// ---------------------------------------------------------------------------------------------
// The process singleton (in memory, one per hub)
// ---------------------------------------------------------------------------------------------

/**
 * The hub → BROWSER fan-out seam. lib/api/owner-asks.js builds its own
 * (`waitState.broadcastToAll`) and a boot wiring line hands the SAME one here, so the poke rides the
 * hub's existing browser broadcast rather than opening a second one. Null until boot sets it: a hub
 * whose boot has not reached the line still accepts frames (they are stored) and simply pokes nobody.
 */
let _browserBroadcast = null;

/** Set (or clear) the hub → browser broadcast. Anything but a function clears it. */
function setBrowserBroadcast(fn) {
  _browserBroadcast = typeof fn === 'function' ? fn : null;
}

/** The frame a store change broadcasts. Session-less and browser-only (never a peer link). */
function _changedFrame(instanceId) {
  return { type: 'phone-access-changed', machine: String(instanceId || '') };
}

/** The process's ONE store, built lazily so a process that never consumes a push pays nothing. */
let _singleton = null;

function getPairingHubStore() {
  if (!_singleton) {
    _singleton = createPairingHubStore({
      now: () => Date.now(),
      onChanged: (instanceId) => {
        if (!_browserBroadcast) return;
        try {
          _browserBroadcast(_changedFrame(instanceId));
        } catch { /* expected: a browser-broadcast fault never fails the link's frame loop */ }
      },
    });
  }
  return _singleton;
}

/** Tests only: drop the singleton and the broadcast seam so the next file starts clean. */
function _resetForTests() {
  if (_singleton) _singleton.reset();
  _singleton = null;
  _browserBroadcast = null;
}

module.exports = {
  PAIRING_PUSH_FRESH_MS,
  pairingPushEnabled,
  fingerprintOf,
  createPairingHubStore,
  setBrowserBroadcast,
  getPairingHubStore,
  _resetForTests,
};
