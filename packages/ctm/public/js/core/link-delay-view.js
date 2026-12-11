//@provides: CtmLinkDelayView
'use strict';

// The ONE pure primitive behind every slow-link surface, desktop and phone.
//
// Why it exists. The old chip printed the age of the hub's own unanswered ping (`receivedAt - silentForMs`,
// floored by max(overdue, srtt)), so a box whose terminal was printing normally still showed
// "box-b busy · 10.4 s" — a number that counted from a ping the owner never sent. This module
// prints only a wait the OWNER is in: it appears while the link is `slow`, counts from the owner's last
// keystroke, and anything HEARD from the box after that keystroke cancels it.
//
//   The page keeps, per machine, `heardAt` (page clock ms of the last terminal `output` frame for any
//        session on that machine, or of an `open` link frame) and `typedAt` (page clock ms of the last
//        owner input frame this page sent to a session on that machine). They arrive as `heard`.
//   The wait anchor exists only while `entry.state === 'slow'`. `anchor = overdueSince`. If
//        `heardAt >= anchor`, then `anchor = typedAt` when `typedAt > heardAt`, otherwise there is no
//        anchor. `waitMs = anchor ? now - anchor : 0`. `srttMs` is never read.
//   `visible = tier present && tier !== 'down' && waitMs >= SHOW_AT_MS (1000)`. No other input makes
//        it visible.
//   No peak hold and no hide dwell. The chip hides on the first render where the show condition is false. The number
//        shown is always the live `waitMs`.
//   One wording: `No reply from <box> for N s`, `N = Math.floor(waitMs/1000)`, with ` · K keystroke(s) waiting to send`
//        appended when `heldKeys > 0` (desktop only, as today). No "busy", no "Slow link", no "network",
//        no decimal.
//   Unchanged: the `down` sentence and the composer hint text (both rendered by the caller), and (no
//        tier -> invisible), and every `lib/` transport behaviour.
//
// PURE: no DOM, no timers, no clock of its own (the caller injects `now`), so it runs in plain node and
// the browser runs the exact same code. UMD, like its js/core/* siblings: a classic script (publishing
// `CtmLinkDelayView` on the global object) and a CommonJS module the Node tests require.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.CtmLinkDelayView = api;
}(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function createLinkDelayViewModule() {
  'use strict';

  const SHOW_AT_MS = 1000;   // Below the 1 s flow limit the chip is never shown.

  /** A non-negative integer, or 0 — the frame and the heard facts are untrusted input (never NaN/negative). */
  function _int(value) {
    const n = Number(value);
    if (!isFinite(n) || n <= 0) return 0;
    return Math.floor(n);
  }

  /** The zeroed view of a machine that shows nothing: every field is pinned to its empty value. */
  function _empty() {
    return { visible: false, waitMs: 0, overdueSince: 0 };
  }

  /**
   * The wait anchor for one machine, or 0 when there is none to show.
   * `overdueSince` is 0 unless the link is `slow`; output heard at/after the ping's anchor cancels it, and
   * only a keystroke MORE RECENT than that output re-arms the wait (the owner typed, nothing came back).
   */
  function _anchorFor(overdueSince, heard) {
    if (!overdueSince) return 0;
    const h = heard || {};
    const heardAt = _int(h.heardAt);
    const typedAt = _int(h.typedAt);
    if (heardAt >= overdueSince) return typedAt > heardAt ? typedAt : 0;
    return overdueSince;
  }

  /**
   * The delay view for one machine.
   * @param {object|null} prev   the previous return value for this machine (null on first call)
   * @param {object|null} entry  a normalised relay-link-state entry {machine, state, silentForMs, srttMs,
   *                             cause, tier, heldKeys, receivedAt}
   * @param {number} now         epoch ms (the caller's injected clock)
   * @param {{heardAt:number, typedAt:number}|null} heard  the page's per-machine heard facts
   * @returns {{visible:boolean, waitMs:number, overdueSince:number}}
   */
  function linkDelayView(prev, entry, now, heard) {
    // No tier (older hub / flag off) or a down box -> invisible, memory zeroed.
    if (!entry || !entry.tier || entry.tier === 'down') return _empty();
    const t = _int(now);
    const slow = entry.state === 'slow';
    // The hub's 1 s re-emit carries the silentForMs
    // recorded at entry, so the anchor is fixed on the frame that ENTERS slow and held while state is slow.
    let overdueSince = 0;
    if (slow) {
      const kept = prev ? _int(prev.overdueSince) : 0;
      overdueSince = kept > 0 ? kept : Math.max(0, _int(entry.receivedAt) - _int(entry.silentForMs));
    }
    const anchor = _anchorFor(overdueSince, heard);
    const waitMs = anchor ? Math.max(0, t - anchor) : 0;
    // Return the slow-entry anchor itself (not the wait anchor): the next render keeps it, so a hub re-emit
    // (receivedAt moves, silentForMs does not) can never re-anchor the wait after output already answered it.
    return { visible: waitMs >= SHOW_AT_MS, waitMs: waitMs, overdueSince: overdueSince };
  }

  /** The chip sentence for a view, or '' when !view.visible. heldKeys > 0 appends the key clause. */
  function linkDelayText(view, label, heldKeys) {
    if (!view || !view.visible) return '';
    const name = String(label == null ? '' : label);
    const parts = ['No reply from ' + name + ' for ' + Math.floor(_int(view.waitMs) / 1000) + ' s'];
    const held = _int(heldKeys);
    if (held > 0) parts.push(held + (held === 1 ? ' keystroke' : ' keystrokes') + ' waiting to send');
    return parts.join(' · ');
  }

  /** The composer bar's hint and pill title for the same view, or '' when nothing is wrong. Unchanged. */
  function linkDelayComposeHint(view, label) {
    if (!view || !view.visible) return '';
    return String(label == null ? '' : label) + ' is slow to answer: type here to send in one go';
  }

  /** True while the caller's 1 s ticker must keep running (shown, or a wait anchor still armed). */
  function linkDelayNeedsTick(view) {
    return !!(view && (view.visible === true || _int(view.overdueSince) > 0));
  }

  // The global the page reads. `const CtmLinkDelayView` is what client-globals-lint.js looks for as this
  // module's declaration of the name it @provides.
  const CtmLinkDelayView = {
    SHOW_AT_MS: SHOW_AT_MS,
    linkDelayView: linkDelayView,
    linkDelayText: linkDelayText,
    linkDelayComposeHint: linkDelayComposeHint,
    linkDelayNeedsTick: linkDelayNeedsTick,
  };

  return CtmLinkDelayView;
}));
