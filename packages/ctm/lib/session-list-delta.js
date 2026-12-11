'use strict';

//
// the session-list DELTA — the CONSUMER-side module.
//
// The producer half (`buildListPayloads`, `encodeResult`, `decodeResult`) lives in
// lib/broadcast-serialize.js, next to `serializeSessionListEnvelope`, because the full payload is
// built BY that envelope function; this module re-exports it under the names the callers use (the worker
// op and the serializer both call them here), and adds the one thing consumers need:
// `resolveLinkFrame`, which turns a delta back into the FULL row set for a link's frame handler.
//
// The reconstruction rules themselves live in the UMD core shared with the page
// (`public/js/core/session-list-delta-client.js`, the same lib-requires-public/js pattern
// lib/agent-capabilities.js uses for agent-command) — this module re-exports them rather than
// restating them, so the producer and the consumers can never disagree.
//
// This file runs on main (resolveLinkFrame for the hub's peer links) and is pure: no timers, no
// I/O, no module state.
const { buildListPayloads, encodeResult, decodeResult } = require('./broadcast-serialize');
const {
  rowIdKey, createState, applyDelta, resolveFrame,
  STAMP_PATHS, AGE_PATHS, canonicalRowForHash, reprojectRow,
  diffRowPaths, applyRowPatch,
} = require('../public/js/core/session-list-delta-client');

// The PEER CATALOG EPOCH adapter. The provider stamps every peer
// catalog frame with `catalogOwnerInstanceId` (the instance that owns every row it carries) and
// `catalogEpoch` (regenerated when the provider's catalog stream restarts). This adapter decides
// which frames the shared core is even allowed to see — it is NOT a second reconstruction rule and
// changes nothing for the browser or for a legacy (untagged) link.
//
// The epoch is an opaque bounded token (`[a-z0-9-]{1,32}`), never parsed for meaning; the history
// is bounded (2) so a stale old-epoch delta is silently ignored rather than re-requesting the list
// on every tick of a straggling burst.
const PEER_EPOCH_RE = /^[a-z0-9-]{1,32}$/;
// The producer's own instance id, strictly (no internal whitespace, bounded): a padded or over-long
// value is a DIFFERENT identity claim and is refused, never trimmed into a match.
const PEER_ID_RE = /^\S{1,160}$/;
const PEER_EPOCH_HISTORY_MAX = 2;

// A hub reuses ONE link object across reconnects: lib/remote-machine-link.js assigns `link.socket` on
// every dial and nulls it on close. The catalog adapter's state belongs to that SOCKET GENERATION, not
// to the link — after a reconnect a legacy, or differently-epoch'd, stream must be accepted again. This
// touches only this adapter's own fields; the link module's `socketGeneration` fence is left alone.
function _resetPeerCatalogForSocket(link) {
  const socket = link.socket;
  if (link._peerCatalogSocket === socket) return;
  link._peerCatalogSocket = socket;
  link._peerCatalogTagged = false;
  link._peerCatalogEpoch = '';
  link._peerCatalogEpochHistory = [];
}

function _peerIdentity(link, frame) {
  // PRESENCE, not truthiness: a half-written pair (an explicit null/undefined on one or both sides)
  // is a malformed peer frame and is refused — it is never read as a legacy untagged frame.
  const hasOwner = Object.prototype.hasOwnProperty.call(frame, 'catalogOwnerInstanceId');
  const hasEpoch = Object.prototype.hasOwnProperty.call(frame, 'catalogEpoch');
  if (!hasOwner && !hasEpoch) return { tagged: false, ok: false };
  if (!hasOwner || !hasEpoch) return { tagged: true, ok: false };
  const owner = frame.catalogOwnerInstanceId;
  const epoch = frame.catalogEpoch;
  if (typeof owner !== 'string' || !PEER_ID_RE.test(owner)) return { tagged: true, ok: false };
  if (typeof epoch !== 'string' || !PEER_EPOCH_RE.test(epoch)) return { tagged: true, ok: false };
  // FOREIGN-OWNER: the frame claims another instance's catalog. Never apply it to this link.
  const linkOwner = typeof link.machineInstanceId === 'string' ? link.machineInstanceId : '';
  if (!linkOwner || owner !== linkOwner) return { tagged: true, ok: false };
  return { tagged: true, ok: true, epoch };
}

function _rememberEpoch(link, epoch) {
  const history = Array.isArray(link._peerCatalogEpochHistory) ? link._peerCatalogEpochHistory : [];
  const previous = link._peerCatalogEpoch;
  if (previous && previous !== epoch && !history.includes(previous)) history.push(previous);
  while (history.length > PEER_EPOCH_HISTORY_MAX) history.shift();
  link._peerCatalogEpochHistory = history;
  link._peerCatalogEpoch = epoch;
}

function _applyCore(link, frame, send) {
  const resolved = resolveFrame(link._sessionListDelta || null, frame, send);
  link._sessionListDelta = resolved.state;
  return resolved.message;
}

// An unexpected epoch delta is a gap whose base this link never held: ask ONCE for the burst (the
// core's own `resyncPending` coalesces the rest of it, unchanged), then drop the frame.
function _requestResync(link, send) {
  const state = link._sessionListDelta;
  if (state && state.resyncPending) return null;
  if (typeof send === 'function') send({ type: 'list' });
  link._sessionListDelta = { listSeq: undefined, byId: null, resyncPending: true };
  return null;
}

/**
 * The hub's consumer of a box's frames, keeping its cursor on the link. A full frame is
 * recorded and returned unchanged; a delta is reconstructed into the FULL row set so
 * `_deliverSessionList` keeps its "complete rows every frame" contract; a gap asks the box
 * for a fresh `list` (whose solicited reply re-seeds the cursor), marks that resync in flight, and
 * returns null — the deltas of the burst behind that one gap are dropped, not re-requested.
 *
 * The rule itself is the shared pure core's `resolveFrame` (the page runs the same function), so the
 * two consumers cannot drift; this is only the link-shaped adapter around it.
 *
 * @param {object} link  the hub's link object (`_sessionListDelta` is this module's only field)
 * @param {object} frame the parsed upstream frame
 * @param {(msg: object) => void} send  upstream sender for the resync request
 * @returns {object|null} a `sessions`-shaped frame, or null after a gap
 */
function resolveLinkFrame(link, frame, send) {
  if (!link || !frame) return null;
  _resetPeerCatalogForSocket(link);
  const identity = _peerIdentity(link, frame);
  if (!identity.tagged) {
    // A legacy (untagged) frame: today's behaviour — unless this link already carried an epoch-tagged
    // catalog stream, which may not downgrade to untagged. A NEW link generation may still start
    // legacy (a fresh link object carries no `_peerCatalogTagged`).
    if (link._peerCatalogTagged) return null;
    return _applyCore(link, frame, send);
  }
  if (!identity.ok) return null;
  link._peerCatalogTagged = true;
  if (frame.type === 'sessions') {
    // A FULL frame naming a RETIRED (older) epoch is stale evidence from a generation this link has
    // already moved past: applying it would roll the baseline BACK, and a source that alternates between
    // two epochs would ping-pong the list forever. Rejected exactly like a retired-epoch delta, and
    // BEFORE `_rememberEpoch`, so the retired nonce is never re-adopted.
    if (link._peerCatalogEpoch && link._peerCatalogEpoch !== identity.epoch
      && (link._peerCatalogEpochHistory || []).includes(identity.epoch)) return null;
    // A valid FULL frame of a new (or the current) epoch resets the core baseline and is accepted;
    // the core clears its own `resyncPending`, so the first baseline needs no special case.
    _rememberEpoch(link, identity.epoch);
    return _applyCore(link, frame, send);
  }
  if (frame.type !== 'sessions-delta') return null;
  if (link._peerCatalogEpoch === identity.epoch) return _applyCore(link, frame, send);
  if (link._peerCatalogEpoch
    && (link._peerCatalogEpochHistory || []).includes(identity.epoch)) return null;
  return _requestResync(link, send);
}

module.exports = {
  buildListPayloads,
  applyDelta,
  resolveFrame,
  rowIdKey,
  encodeResult,
  decodeResult,
  resolveLinkFrame,
  // The as-of projection, re-exported from the same shared core the page and the
  // hub link load — the producer and the consumer of a row hash must be the same functions.
  STAMP_PATHS,
  AGE_PATHS,
  canonicalRowForHash,
  reprojectRow,
  // The path patch, re-exported from the same shared core — the producer of a
  // patch and the consumer that applies it must be the same two functions, never two spellings.
  diffRowPaths,
  applyRowPatch,
};
