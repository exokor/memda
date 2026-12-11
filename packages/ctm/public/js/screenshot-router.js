'use strict';

/*
 * screenshot-router.js — single source of truth for "where does a hotkey-daemon
 * screenshot get surfaced?"
 *
 * The global Cmd+Shift+S daemon (bin/ctm-hotkey.swift) captures system-wide and POSTs
 * /api/screenshot; the server saves the image and broadcasts `screenshot-captured` to
 * EVERY browser client. Two failure modes bracket the right behavior:
 *
 *   - Open in every tab            → background windows get a stuck full-viewport overlay
 *                                    that swallows terminal wheel events ("scroll broken").
 *   - Open only when focused+visible → pressing the hotkey while working in ANOTHER app
 *                                    (no CTM window focused) drops the capture entirely
 *                                    ("only works on the CTM page").
 *
 * The router threads between them: open in the focused+visible window; otherwise DEFER and
 * open on the first CTM window the user switches back to — exactly one tab. A cross-tab claim
 * (localStorage map in the client) makes a second overlay impossible. This file is the pure,
 * isomorphic decision core (node-unit-testable); index.html owns the DOM wiring.
 */

(function initScreenshotRouter(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ScreenshotRouter = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildScreenshotRouter() {
  const ACTIONS = {
    OPEN: 'open',   // surface the annotate editor here, now
    DEFER: 'defer', // hold it; open when this window regains focus+visibility
    DROP: 'drop',   // a sibling tab already handled it — never a second overlay
  };

  // A capture's identity. result.id (DB image id) is the stable key; filename is a
  // fallback for any payload shape that lacks it. No id/filename → empty (never dedup-able,
  // so it always opens once in the focused window and is never suppressed as a duplicate).
  function captureKey(msg) {
    if (!msg) return '';
    const id = msg.id != null ? String(msg.id) : '';
    if (id) return id;
    return msg.filename ? String(msg.filename) : '';
  }

  // The whole policy, in one place. Reused verbatim on the focus-return flush so the
  // deferred path and the immediate path can never diverge.
  function decideCaptureAction({ focused, visible, claimed } = {}) {
    if (claimed) return ACTIONS.DROP;
    if (!visible || !focused) return ACTIONS.DEFER;
    return ACTIONS.OPEN;
  }

  // --- cross-tab claim store (pure over a plain {key: claimedAtMs} map) -----------------
  // Within one browser the client persists this map in localStorage so that when several
  // CTM tabs regain focus in turn, only the first opens the capture. TTL-bounded so the
  // map can't grow without limit across a long session.

  function isClaimed(claims, key, now, ttlMs) {
    if (!key || !claims) return false;
    const at = claims[key];
    if (at == null) return false;
    return (now - at) <= ttlMs;
  }

  function pruneClaims(claims, now, ttlMs) {
    const out = {};
    if (!claims) return out;
    for (const k of Object.keys(claims)) {
      if ((now - claims[k]) <= ttlMs) out[k] = claims[k];
    }
    return out;
  }

  // Returns a NEW map with `key` claimed (and expired keys pruned). Empty keys are not
  // stored — an unidentifiable capture is never treated as a duplicate of another.
  function recordClaim(claims, key, now, ttlMs) {
    const out = pruneClaims(claims, now, ttlMs);
    if (key) out[key] = now;
    return out;
  }

  return {
    ACTIONS,
    captureKey,
    decideCaptureAction,
    isClaimed,
    pruneClaims,
    recordClaim,
  };
});
