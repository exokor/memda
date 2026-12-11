//@provides: CTMPromptTurnTap
//
// The phone's "tap the By-prompt turn to fold/unfold its responses" gesture guard.
//
// Why this exists: the turn header (`.prompt-turn-header`) is the turn's OWN toggle
// (`role="button"`, `tabindex="0"`, `aria-expanded`), and the "You" prompt card
// (`.prompt-turn-prompt` — label, timestamp and prompt text) fills most of it. A plain
// `click` on the header cannot tell a TAP (fold/unfold) from a gesture that only ended
// there: a drag-to-select of the prompt text, or a scroll that started on the card and
// lifted the finger somewhere else. A click listener that fires on all three folds the
// turn whenever the reader tries to select text or flick the transcript.
//
// So a tap is decided from the GESTURE, not from the click target:
//
//   * a press that travelled no more than `MOVE_TOLERANCE_PX` (10 px) between
//     pointerdown/touchstart and the click — a drag-select or a flick is not a tap;
//   * a press during which the transcript scroller did not move
//     (`SCROLL_TOLERANCE_PX`, 1 px) — a scroll that started on the card is not a tap;
//   * a press held for less than `LONG_PRESS_MS` (500 ms) between pointerdown/touchstart
//     and the click — a long press is text-selection / callout intent, not a fold.
//
// The decision rule is pure (`isTapGesture`) so node:test drives it with plain numbers
// (tests/phone-prompt-turn-tap.test.js); the DOM half (`bindTurnTap`) only records
// coordinates and timestamps and forwards the click it accepts.
//
// Dual-mode exactly like public/m/scroll-nav.js and public/m/reading-anchor.js: a browser
// global (`root.CTMPromptTurnTap`) for the phone shell and `module.exports` for the node
// unit tests. No timers: pointer/touch/click listeners only, and the press duration is read
// from the events' own `timeStamp`s. It is NOT part of public/m/prompt-card*.js (that
// family is the approval / terminal-question card).

(function attachPromptTurnTap(root) {
  'use strict';

  // Every number the rule names lives here and nowhere else.
  const CONSTANTS = Object.freeze({
    // A finger or mouse that travelled further than this between down and up was dragging
    // (a text selection, a flick, a scroll), never tapping.
    MOVE_TOLERANCE_PX: 10,
    // Sub-pixel scroll jitter is not a scroll; a real scroll of the transcript is a reason
    // a click that ended on the card must be ignored.
    SCROLL_TOLERANCE_PX: 1,
    // A press held this long or longer is selection / callout intent — long-press or drag
    // selecting text does not toggle, and never folds the card.
    LONG_PRESS_MS: 500,
  });

  /**
   * Pure: was this gesture a TAP on the card?
   *
   * @param {{downX:number,downY:number,upX:number,upY:number,scrollTopDown:number,scrollTopUp:number,downAt:number,upAt:number}|null} gesture
   *   The recorded press; `null`/absent means no pointer press was observed (a keyboard or
   *   programmatic activation), which is never suppressed — this guard only ever REFUSES a
   *   tap it can prove was a drag, a scroll or a long press.
   * @param {{MOVE_TOLERANCE_PX:number,SCROLL_TOLERANCE_PX:number,LONG_PRESS_MS:number}} [constants]
   */
  function isTapGesture(gesture, constants) {
    const c = constants || CONSTANTS;
    if (gesture == null) return true;
    if (typeof gesture !== 'object') return true;
    const downX = Number(gesture.downX);
    const downY = Number(gesture.downY);
    const upX = Number(gesture.upX);
    const upY = Number(gesture.upY);
    if (![downX, downY, upX, upY].every(Number.isFinite)) return true;
    const dx = upX - downX;
    const dy = upY - downY;
    if (Math.sqrt(dx * dx + dy * dy) > c.MOVE_TOLERANCE_PX) return false;
    const scrollTopDown = Number(gesture.scrollTopDown);
    const scrollTopUp = Number(gesture.scrollTopUp);
    if (Number.isFinite(scrollTopDown) && Number.isFinite(scrollTopUp)
      && Math.abs(scrollTopUp - scrollTopDown) > c.SCROLL_TOLERANCE_PX) return false;
    const downAt = Number(gesture.downAt);
    const upAt = Number(gesture.upAt);
    // A hold this long has become a selection / callout, not a fold. Timestamps that are
    // absent or non-finite are not evidence of a long press — fail open, like the rest.
    if (Number.isFinite(downAt) && Number.isFinite(upAt) && (upAt - downAt) >= c.LONG_PRESS_MS) return false;
    return true;
  }

  /**
   * Bind the guarded click on a turn header.
   *
   * @param {Element} header   the `.prompt-turn-header`
   * @param {{scroller?:Element|null, onTap:(ev:MouseEvent)=>void}} options
   * @returns {() => void} an unbind function
   */
  function bindTurnTap(header, options) {
    const opts = options || {};
    if (!header || typeof header.addEventListener !== 'function' || typeof opts.onTap !== 'function') {
      return function noop() {};
    }
    const scroller = opts.scroller || null;
    const readScrollTop = () => {
      const value = Number(scroller && scroller.scrollTop);
      return Number.isFinite(value) ? value : 0;
    };
    // `timeStamp` is a number on real events; a missing/non-numeric one stays NaN and the rule
    // then fails open (the press is judged on movement/scroll alone).
    const readTime = (ev) => { const t = Number(ev && ev.timeStamp); return Number.isFinite(t) ? t : NaN; };
    let press = null;
    const record = (x, y, at) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      press = { downX: x, downY: y, scrollTopDown: readScrollTop(), downAt: at };
    };
    const onPointerDown = (ev) => {
      // A non-primary mouse button is never a tap on the card.
      if (ev && ev.button != null && ev.button !== 0) return;
      if (ev) record(ev.clientX, ev.clientY, readTime(ev));
    };
    const onTouchStart = (ev) => {
      const touch = ev && ev.touches && ev.touches[0];
      if (touch) record(touch.clientX, touch.clientY, readTime(ev));
    };
    const onClick = (ev) => {
      const gesture = press
        ? Object.assign({}, press, { upX: ev.clientX, upY: ev.clientY, scrollTopUp: readScrollTop(), upAt: readTime(ev) })
        : null;
      press = null;
      if (!isTapGesture(gesture)) return;
      opts.onTap(ev);
    };
    header.addEventListener('pointerdown', onPointerDown, { passive: true });
    header.addEventListener('touchstart', onTouchStart, { passive: true });
    header.addEventListener('click', onClick);
    return function unbind() {
      header.removeEventListener('pointerdown', onPointerDown);
      header.removeEventListener('touchstart', onTouchStart);
      header.removeEventListener('click', onClick);
    };
  }

  const api = { CONSTANTS, isTapGesture, bindTurnTap };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.CTMPromptTurnTap = api;
})(typeof window !== 'undefined' ? window : null);
