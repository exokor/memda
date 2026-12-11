'use strict';

// The hub relay's PENDING
// REPLY-ROUTE store, moved VERBATIM out of lib/remote-machine-link.js so that file can absorb the
// submit-settlement hooks without crossing its 1500-line cap (lint/file-size.config.json).
//
// Moved byte-for-byte (only the constants became factory parameters): `_pendingKey`, `_rememberPending`
// and `_takePending`, whose call sites in lib/remote-machine-link.js keep their names.
//
// The four constants (`PENDING_TTL_MS`, `PENDING_MAX`, `REMEMBER_TYPES`, `REPLY_FOR_REQUEST`) and the
// ONE new behaviour — answering an EXPIRED `submit-prompt` route — stay in the relay, injected here
// through `createPendingOps`. The only import is the shared `_string` bound, so the moved bodies keep
// the exact bounding the relay always applied.

const { _string } = require('./remote-machine-link-helpers');

/**
 * @param {object} opts
 * @param {number} opts.PENDING_TTL_MS   a pending route older than this is pruned on the next remember
 * @param {number} opts.PENDING_MAX      hard cap on the pending map
 * @param {Set<string>} opts.REMEMBER_TYPES      the frame types worth remembering
 * @param {object} opts.REPLY_FOR_REQUEST        request type -> the reply type it produces
 * @param {(entry, reason, d) => void} [opts.onRouteExpired]  answer a pruned/evicted submit route
 */
function createPendingOps({
  PENDING_TTL_MS, PENDING_MAX, REMEMBER_TYPES, REPLY_FOR_REQUEST, onRouteExpired,
} = {}) {
  function _pendingKey(sessionId, frame) {
    const cm = _string(frame && frame.clientMessageId, 200);
    return cm ? `${sessionId}\u0000cm:${cm}` : '';
  }

  /** An expired or evicted `submit-prompt` route is answered, not dropped silently. */
  function _expire(entry, d) {
    if (!entry || entry.requestType !== 'submit-prompt') return;
    if (typeof onRouteExpired === 'function') onRouteExpired(entry, 'relay_route_expired', d);
  }

  function _rememberPending(link, sessionId, msg, ctx, d) {
    if (!REMEMBER_TYPES.has(msg.type)) return;
    const now = d.now();
    // Bounded by construction: a keystroke stream cannot grow this map without bound.
    for (const [key, entry] of link.pending) {
      if (now - entry.at > PENDING_TTL_MS) {
        link.pending.delete(key);
        _expire(entry, d);
      }
    }
    while (link.pending.size >= PENDING_MAX) {
      const oldest = link.pending.keys().next();
      if (oldest.done) break;
      const evicted = link.pending.get(oldest.value);
      link.pending.delete(oldest.value);
      _expire(evicted, d);
    }
    const clientMessageId = _string(msg.clientMessageId, 200);
    // The browser mints a
    // `requestId` for a resume choice and the box echoes it back; keeping it on the pending entry is
    // what lets two concurrent viewers' results be told apart (a requestId-less request stores '').
    const requestId = _string(msg.requestId, 200);
    const key = _pendingKey(sessionId, msg) || `${sessionId}\u0000seq:${++link.pendingSeq}`;
    link.pending.set(key, {
      ctx, replyType: REPLY_FOR_REQUEST[msg.type] || '', requestType: msg.type, clientMessageId, requestId, at: now, sessionId,
      // The ORIGINAL frame, kept for a `submit-prompt` ONLY, so closeLink and
      // `_routeAuthError` can build a typed status for the origin socket after the route is gone.
      // Bounded by the existing PENDING_MAX (the eviction path above pays nothing for it).
      ...(msg.type === 'submit-prompt' ? { msg } : {}),
    });
  }

  /**
   * The pending entry matching `match`, or null. By default the MATCHED entry is consumed (deleted),
   * the release-on-first-reply contract every request type other than a relayed submit-prompt keeps.
   *
   * `options.keep === true`
   * returns the matched entry WITHOUT deleting it and refreshes `entry.at` to `options.now`, so a
   * submit-prompt's route survives every non-terminal status and is released only on a terminal one.
   */
  function _takePending(link, match, options = {}) {
    for (const [key, entry] of link.pending) {
      if (match(entry)) {
        if (options.keep === true) {
          if (typeof options.now === 'number') entry.at = options.now;
          return entry;
        }
        link.pending.delete(key);
        return entry;
      }
    }
    return null;
  }

  return { _pendingKey, _rememberPending, _takePending };
}

module.exports = { createPendingOps };
