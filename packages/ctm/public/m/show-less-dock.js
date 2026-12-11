//@provides: PhoneShowLessDock
//
// The dock's state is refreshed on a viewport RESIZE, on a
// transcript MUTATION (the renderer replaces the scroller's children on every repaint), and only a READER
// SCROLL reveals a hidden dock — a resize/mutation paint keeps an existing idle flag and never re-arms the
// shared timer, so a streaming reply cannot keep the dock visible over text.
//
// Because a repaint REPLACES the scroller's children, a fresh `.msg-expand` arrives with
// no `data-dock` at all and the CSS default would show it over text until the mutation rAF paints it (a
// one-frame flash on every re-render). So "idle" is a property of the DOCK — which belongs to the
// scroller — not of one button element: the source of truth is the scroller attribute
// `#detail-messages[data-show-less-idle]`, and app.css hides every expand TAB that is not `[data-dock=
// "foot"]` while it is set, so a fresh tab is hidden from its FIRST frame. No per-button idle flag is
// written (nothing outside CSS depends on one).
//
// The expanded reply card's own "Show less" control (`.detail-messages .msg-text:not(.collapsed) +
// .msg-expand`, app.css) is a TAB of the card, not a jump pill. While the card's end is below the visible
// band the button is `stuck` — its sticky inset docks its bottom edge on the jump cluster's Prev row — and
// it HIDES 2.5 s after the reader's last scroll so nothing covers reply text at rest. At the card's
// foot it is `foot`: in flow, below the text, and always visible. `:focus-visible` always reveals a stuck
// dock (WCAG 2.4.7) — that is pure CSS (app.css), this module only owns the two attributes.
//
// This module owns the state and NOTHING else: it never writes scrollTop and never handles a click, so the
// existing collapse tap (app.js's `.msg-expand` toggle plus scroll-nav.js's capture-phase correction)
// is completely unchanged. The timer VALUE 2500 matches scroll-nav.js's IDLE_HIDE_MS, but the state is
// this module's own (it reuses the number, not the timer).
//
// Dual-mode exactly like public/m/scroll-nav.js: a browser global (`window.PhoneShowLessDock`) for the
// phone shell and `module.exports` for a node unit test. Self-installing on `#detail-messages` (like
// scroll-nav.js / reading-anchor.js), so it adds zero lines to the line-frozen app.js.

(function attachPhoneShowLessDock(root) {
  'use strict';

  // The same value as scroll-nav.js's CONSTANTS.IDLE_HIDE_MS. Own state.
  const IDLE_HIDE_MS = 2500;

  // The live buttons: every EXPANDED card's Show less. A live repaint replaces the scroller's children, so
  // the list is re-read on every paint and never held across a frame (no stale node, no stale state).
  const BUTTON_SELECTOR = '.msg-text:not(.collapsed) + .msg-expand';

  // One detach per scroller; a second attach() on the same scroller returns the same detach.
  const controllers = new WeakMap();

  /**
   * Attach to `scroller` (#detail-messages). One passive scroll listener, a ResizeObserver and a
   * MutationObserver, one coalesced rAF paint, one shared 2500 ms idle timer. Returns a detach() that
   * removes the listener, disconnects both observers and clears the timer, or null when the scroller is
   * unusable.
   */
  function attach(scroller) {
    if (!scroller || typeof scroller.addEventListener !== 'function') return null;
    const existing = controllers.get(scroller);
    if (existing) return existing;

    // The scroller's own window (this module is loaded in the page realm; the unit test passes a stub).
    const win = (scroller.ownerDocument && scroller.ownerDocument.defaultView)
      || (typeof window !== 'undefined' ? window : root);

    let rafId = null;
    let idleTimer = null;
    // A reader scroll that lands while a paint is already pending makes that pending paint a reveal.
    let revealPending = false;

    /** The live Show less buttons, re-read per paint. */
    function liveButtons() {
      return scroller.querySelectorAll(BUTTON_SELECTOR);
    }

    /**
     * Hide every STUCK dock. A `foot` dock is in flow, so it is left visible. Idle
     * is a property of the DOCK (the scroller), not of one button — a repaint replaces the scroller's
     * children, so the attribute has to outlive the button that armed the timer. CSS hides every non-`foot`
     * expand tab while this is set, so a fresh tab is hidden from its FIRST frame (no flash).
     */
    function goIdle() {
      idleTimer = null;
      scroller.dataset.showLessIdle = '';
    }

    /**
     * One rect read per button that is inside the scroller viewport. `stuck` is the button's top above
     * its own text's bottom — i.e. the card's end is below the visible band. Buttons outside the viewport
     * keep their attributes.
     *
     * `reveal` is true only for a READER SCROLL paint: it drops the scroller's `data-show-less-idle`
     * (the dock reappears) and re-arms the ONE shared timer, so the dock hides IDLE_HIDE_MS after the
     * reader's LAST scroll. A resize/mutation paint KEEPS an existing idle flag and only arms the
     * timer for a button that is NEWLY stuck — so a streaming reply, whose mutations repaint continuously,
     * cannot keep the dock visible forever.
     */
    function paint(reveal) {
      rafId = null;
      const view = scroller.getBoundingClientRect();
      // Only a READER SCROLL reveals a hidden dock. A resize/mutation paint leaves the
      // scroller's idle attribute alone, so a repaint's fresh `.msg-expand` (no `data-dock` yet) stays
      // hidden by app.css until the reader scrolls — no flash between the repaint and this paint.
      if (reveal) delete scroller.dataset.showLessIdle;
      let stuck = 0;
      let newlyStuck = false;
      for (const btn of liveButtons()) {
        const rect = btn.getBoundingClientRect();
        if (rect.bottom <= view.top || rect.top >= view.bottom) continue; // outside the scroll viewport
        const text = btn.previousElementSibling;
        const isStuck = !!text && rect.top < text.getBoundingClientRect().bottom - 1;
        const was = btn.dataset.dock; // 'stuck' | 'foot' | undefined (a fresh button after a re-render)
        btn.dataset.dock = isStuck ? 'stuck' : 'foot';
        // A button that just became stuck (no prior dock, or it was `foot`) starts its own
        // countdown; a paint that keeps it stuck leaves the flag to the running timer.
        if (isStuck) {
          stuck += 1;
          if (was !== 'stuck') newlyStuck = true;
        }
      }
      // ONE shared timer, armed only while something is stuck; at the card's foot there is nothing to
      // hide, so no timer runs. One call site on purpose: this module owns exactly one timer.
      if (reveal && idleTimer != null) {
        // A scroll re-arms from scratch: hide IDLE_HIDE_MS after the reader's LAST scroll.
        win.clearTimeout(idleTimer);
        idleTimer = null;
      }
      // A reader scroll arms for anything stuck; a resize/mutation paint arms ONLY for a dock that
      // just became stuck. A paint that keeps it stuck leaves the running timer alone, so a streaming
      // reply's mutations cannot extend the visible window.
      const arm = reveal ? stuck > 0 : (newlyStuck && idleTimer == null);
      if (arm) idleTimer = win.setTimeout(goIdle, IDLE_HIDE_MS);
    }

    // At most ONE rAF pending at a time — a scroll, a resize and a mutation during a pending
    // paint are all coalesced into it, and a scroll among them makes the pending paint a reveal.
    function schedule(reveal) {
      if (reveal) revealPending = true;
      if (rafId != null) return;
      rafId = win.requestAnimationFrame(() => {
        const revealNow = revealPending;
        revealPending = false;
        paint(revealNow);
      });
    }

    function onScroll() { schedule(true); }
    // The renderer replaces the scroller's children on every repaint, so a fresh `.msg-expand`
    // appears mid-card with the CSS default (a visible sticky tab) and no idle timer. Watch only childList
    // (+ subtree): observing attributes would retrigger on this module's own `data-dock` writes.
    function onMutation() { schedule(false); }
    // A viewport resize or rotation changes what is stuck — repaint, but never reveal.
    function onResize() { schedule(false); }

    scroller.addEventListener('scroll', onScroll, { passive: true });

    const mo = typeof MutationObserver === 'function' ? new MutationObserver(onMutation)
      : (win.MutationObserver ? new win.MutationObserver(onMutation) : null);
    if (mo) mo.observe(scroller, { childList: true, subtree: true });

    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(onResize)
      : (win.ResizeObserver ? new win.ResizeObserver(onResize) : null);
    if (ro) ro.observe(scroller);

    // Prime the first paint so a session opened mid-card already carries its dock state (idempotent). Not a
    // reveal: a fresh button arms the timer as newly stuck.
    paint(false);

    function detach() {
      if (rafId != null) win.cancelAnimationFrame(rafId);
      if (idleTimer != null) win.clearTimeout(idleTimer);
      rafId = null;
      idleTimer = null;
      revealPending = false;
      // The scroller attribute is this module's, so detach() must take it with it.
      delete scroller.dataset.showLessIdle;
      scroller.removeEventListener('scroll', onScroll);
      if (mo) mo.disconnect();
      if (ro) ro.disconnect();
      controllers.delete(scroller);
    }

    controllers.set(scroller, detach);
    return detach;
  }

  // Self-install on the phone transcript's scroller (the script tag sits at the end of
  // public/m/index.html, so the element exists by the time it runs; the guard keeps the DOMContentLoaded
  // path for any other load order — exactly scroll-nav.js's install()).
  function install(win, doc) {
    const scroller = doc.getElementById('detail-messages');
    if (!scroller) return null;
    return attach(scroller);
  }

  const api = Object.freeze({ IDLE_HIDE_MS, attach });
  root.PhoneShowLessDock = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => { install(window, document); }, { once: true });
    } else {
      install(window, document);
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
