'use strict';

// The ONE pure combiner that turns the TWO producers' own narrow
// snapshots into a single honest readiness answer.
//
// TWO PRODUCERS, ONE VERDICT. A configured fleet has two independent halves of "this box holds its
// data": the NATIVE producer (lib/population-data.js — the per-node ingest/upload/ACK proof) and the
// linear HISTORY driver (lib/population-history.js — the owner's completed linear journal). Neither
// half alone is the fleet's data, so `ready` is true only when BOTH say ready, both are configured
// for the SAME non-empty assignment digest, and both carry a REAL numeric observation stamp.
//
// NO FALSE FLEET COMPLETE. This function never claims a global/fleet completion and never says a
// peer is done: it aggregates exactly the two local snapshots it was handed. An unknown, missing,
// stopped or MOVED digest is NEVER ready — a moved digest is the loudest honest failure
// (`digest_mismatch`), and a digest that is simply absent is `data_setup_required`.
//
// PURE BY CONSTRUCTION. No timer, no IO, no owner RPC, no clock read of its own: `observedAt` is
// the MIN of the two producers' own last-ACTUAL stamps when both are known, and `null` otherwise —
// never `Date.now()` and never a guess. Nothing here mutates its arguments or can be mutated through
// what it returns.

const REASONS = Object.freeze({
  READY: 'ready',
  SETUP_REQUIRED: 'data_setup_required',
  DIGEST_MISMATCH: 'digest_mismatch',
  NATIVE_CATCHING_UP: 'native_catching_up',
  HISTORY_CATCHING_UP: 'history_catching_up',
});

function _plain(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** A non-empty digest string, or null — an empty/absent digest is `unknown`, never a match. */
function _digest(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** A real hub-clock stamp: a POSITIVE safe integer, or null (never 0-as-known, never a getter's clock). */
function _stamp(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * ONE side's readiness: its own verdict AND its own proof. A side that says `ready` without a
 * non-empty digest or without a real stamp has not proven anything and is treated as not ready.
 */
function _side(snapshot, configured, digest, observedAt) {
  return !!(configured
    && snapshot.ready === true
    && snapshot.stopped !== true
    && !!digest
    && observedAt !== null);
}

/**
 * Combine the native producer snapshot and the history driver snapshot into ONE copied answer:
 * `{ready, reason, mode, observedAt, digest}`.
 *
 * `mode` is the NATIVE producer's own role/mode, preserved verbatim (`primary` / `nonprimary` /
 * `unconfigured` / `invalid`), or `'unknown'` when it published none — the history half is per-node
 * state and never relabels the role.
 */
function combineNativeAndHistory(native, history) {
  const n = _plain(native) ? native : null;
  const h = _plain(history) ? history : null;

  const mode = n && typeof n.mode === 'string' && n.mode ? n.mode : 'unknown';
  const nativeDigest = n ? _digest(n.digest) : null;
  const historyDigest = h ? _digest(h.digest) : null;
  const nativeObservedAt = n ? _stamp(n.observedAt) : null;
  const historyObservedAt = h ? _stamp(h.observedAt) : null;

  const nativeConfigured = !!(n && n.configured === true);
  const historyConfigured = !!(h && h.configured === true);
  const nativeReady = n ? _side(n, nativeConfigured, nativeDigest, nativeObservedAt) : false;
  const historyReady = h ? _side(h, historyConfigured, historyDigest, historyObservedAt) : false;

  let reason = REASONS.SETUP_REQUIRED;
  let ready = false;
  if (!nativeConfigured || !historyConfigured) {
    // Either half has no configuration to verify against: nothing is ready, and the honest ask is setup.
    reason = REASONS.SETUP_REQUIRED;
  } else if (nativeDigest && historyDigest && nativeDigest !== historyDigest) {
    // One half moved (a reassignment, a stale proof): loudly NOT ready, and never "catching up".
    reason = REASONS.DIGEST_MISMATCH;
  } else if (!nativeDigest || !historyDigest) {
    // Configured but no digest at all is still "nothing to verify": never ready, never a mismatch.
    reason = REASONS.SETUP_REQUIRED;
  } else if (!nativeReady) {
    reason = REASONS.NATIVE_CATCHING_UP;
  } else if (!historyReady) {
    reason = REASONS.HISTORY_CATCHING_UP;
  } else {
    ready = true;
    reason = REASONS.READY;
  }

  // MIN of the two REAL stamps when both are known; null otherwise — a partial stamp is not an age.
  const observedAt = nativeObservedAt !== null && historyObservedAt !== null
    ? Math.min(nativeObservedAt, historyObservedAt)
    : null;

  return {
    ready,
    reason,
    mode,
    observedAt,
    // The digest is published ONLY when both halves named the SAME non-empty one — an echoed
    // half-known digest would let a reader treat this box as configured for something it is not.
    digest: nativeDigest && historyDigest && nativeDigest === historyDigest ? nativeDigest : null,
  };
}

module.exports = { combineNativeAndHistory, REASONS };
