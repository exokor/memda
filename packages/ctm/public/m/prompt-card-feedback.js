'use strict';

// The prompt card's pinned FOOT and
// its "every tap answers in the same frame" feedback — the Close busy label + elapsed-seconds line, the
// repeat-tap sentence, and the More ▾ / Interrupt-disabled rendering. Split out of
// public/m/prompt-card.js (which sits at its 1500-line cap), the same way prompt-card-screen.js and
// prompt-card-geometry.js were.
//
// The rules it keeps:
//   * The foot is a flex SIBLING of the body, carrying the key bar, the digit row and the text row.
//     Never `position: sticky` and never `position: fixed` (see public/m/app.css `.prompt-foot`).
//   * The foot is shown whenever the card is open and the session's screen class is one whose body
//     IS the terminal pane (`screen`, `prompt`, `unknown`), or while the phone is still waiting for the
//     frame its own slash send produced. "Hide terminal" hides the grid, never the way out.
//   * While `closeState === 'pending'` the Close button reads `Closing…`, carries
//     `aria-busy="true"`, and the status line is repainted every whole second; a repeat tap keeps the
//     bound and only re-words the status line.
//   * More ▾ is never hidden by the Close walk; Interrupt stays gated by the unchanged
//     `Model.canInterrupt`, and says why it is disabled.
//
// Dual-mode like its siblings: a browser global for the phone shell (loaded BEFORE prompt-card.js in
// public/m/index.html), module.exports for Node and the unit tests. It holds no state of its own — the
// card hands it its live `state` object and the primitives it already builds — so both files read one card
// state and one model.

(function exposePromptCardFeedback(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMPromptCardFeedback = api;
})(typeof globalThis === 'object' ? globalThis : this, function createModule() {
  // The screen classes whose body IS the terminal pane — the ones where the key bar is the way out.
  const FOOT_CLASSES = Object.freeze(['screen', 'prompt', 'unknown']);
  // The ONE repaint cadence while the card is waiting on the terminal.
  const WAIT_TICK_MS = 1000;
  // The pause between "Still open" and a tappable Interrupt has two causes.
  const WAIT_ESC_LINE = 'Waiting for the terminal to confirm the Esc…';
  const WAIT_REPEAT_LINE = 'Interrupt sent. Wait a few seconds before sending another.';

  function create(deps = {}) {
    const state = deps.state;
    const Model = deps.Model;
    const el = deps.el;
    const setHidden = deps.setHidden;
    const setAttribute = deps.setAttribute;
    const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
    const render = typeof deps.render === 'function' ? deps.render : () => {};
    const noteStatus = typeof deps.noteStatus === 'function' ? deps.noteStatus : () => {};
    const interruptAllowed = typeof deps.interruptAllowed === 'function' ? deps.interruptAllowed : () => false;
    const COPY = Model.CARD_TABLES.copy;
    // The ONE wait timer. The Close settle timer is the card's own (`state.closeTimer`); this one only
    // repaints, so it can never settle the walk.
    let waitTimer = null;

    // Whole seconds between two instants, never negative.
    function elapsedSecs(fromMs, toMs) {
      const from = Number(fromMs) || 0;
      const to = Number(toMs) || 0;
      return Math.max(0, Math.floor((to - from) / 1000));
    }

    // The card was opened by a slash command the phone SENT and no frame newer than that send has
    // arrived. The window is the model's own (the same one the trigger machine auto-opens inside).
    function awaitingSent() {
      return Model.awaitingSentFrame({
        open: state.open,
        reason: state.reason,
        slashCommand: state.slashCommand,
        sawSendLanded: state.sawSendLanded,
        sentAtMs: state.sentAtMs,
        nowMs: now(),
      });
    }

    // Group the three rows into the foot node. The CARD builds them (and attaches their listeners);
    // this only owns the wrapper and the show/hide, so the whole foot moves as one flex sibling.
    function buildFoot(rows = {}) {
      const foot = el('div', 'prompt-foot');
      if (rows.keybar) foot.appendChild(rows.keybar);
      if (rows.digitRow) foot.appendChild(rows.digitRow);
      if (rows.textrow) foot.appendChild(rows.textrow);
      return foot;
    }

    // The foot shows for the pane's own screen classes, and also during the wait — the way out is on
    // screen while the panel the phone asked for is still coming.
    function footVisible() {
      if (state.open !== true) return false;
      if (awaitingSent()) return true;
      return FOOT_CLASSES.indexOf(String(state.screenClass || '')) !== -1;
    }

    // The honest wait line. `COPY.sentWaitingSecs` is the template, so the real command text is
    // what the owner reads.
    function waitBodyText() {
      return COPY.sentWaitingSecs(String(state.slashCommand || ''), elapsedSecs(state.sentAtMs, now()));
    }

    // The Close button answers in the same frame the tap happens — its own text while the walk is
    // pending, and `aria-busy` so assistive tech reads it as busy.
    function renderClose() {
      const dom = state.dom;
      if (!dom || !dom.close) return;
      const busy = state.closeState === 'pending';
      dom.close.textContent = busy ? COPY.closeBusyLabel : 'Close';
      if (busy) setAttribute(dom.close, 'aria-busy', 'true');
      else if (typeof dom.close.removeAttribute === 'function') dom.close.removeAttribute('aria-busy');
    }

    // The status line's sentence while the walk is pending.
    function closePendingStatus() {
      return COPY.closePending(elapsedSecs(state.closePendingAt, now()));
    }

    // The repeat tap's sentence — the Esc already went out, and the bound is kept.
    function closeRepeatStatus() {
      return COPY.closeRepeat(elapsedSecs(state.closePendingAt, now()));
    }

    // More ▾ is always available, and Interrupt is listed always — disabled with the reason until
    // the walk has read "Still open" AND the Esc delivery has been acknowledged (`Model.canInterrupt` is
    // unchanged). The two lines keep their own sentences while the walk HAS read "still open".
    function renderOverflow() {
      const dom = state.dom;
      if (!dom || !dom.overflow) return;
      setHidden(dom.overflow, false);
      const stillOpen = state.closeState === 'still_open';
      const allowed = stillOpen && interruptAllowed() === true;
      setHidden(dom.interruptItem, false);
      dom.interruptItem.disabled = !allowed;
      setHidden(dom.interruptWaiting, allowed);
      if (!allowed) {
        dom.interruptWaiting.textContent = !stillOpen
          ? COPY.interruptLater
          : (state.closeAcked === true ? WAIT_REPEAT_LINE : WAIT_ESC_LINE);
      }
      setHidden(dom.menu, !state.menuOpen);
      setHidden(dom.confirm, !state.interruptConfirm);
    }

    // The foot's one repaint point, plus the two header controls whose text is a state read.
    function renderFoot() {
      const dom = state.dom;
      if (!dom) return;
      if (dom.foot) setHidden(dom.foot, !footVisible());
      renderClose();
      renderOverflow();
    }

    // ONE 1000 ms timer, armed only while the walk is pending or the card is waiting for its sent
    // frame. It repaints (so the seconds keep advancing) and re-arms itself; `syncWait()` is idempotent,
    // so every render can call it without stacking timers.
    function shouldWait() {
      return state.closeState === 'pending' || awaitingSent();
    }

    function armWait() {
      if (waitTimer !== null && waitTimer !== undefined) return waitTimer;
      const set = typeof state.deps.setTimer === 'function' ? state.deps.setTimer : (fn, ms) => setTimeout(fn, ms); /* deadline-exempt: the phone's own one-second repaint cadence while Close is pending or the sent frame has not arrived — a UI policy timer injected by the caller, not a recovery/activation deadline */
      waitTimer = set(() => { waitTimer = null; tickWait(); }, WAIT_TICK_MS);
      return waitTimer;
    }

    function clearWait() {
      if (waitTimer === null || waitTimer === undefined) return false;
      const clear = typeof state.deps.clearTimer === 'function' ? state.deps.clearTimer : (handle) => clearTimeout(handle);
      clear(waitTimer);
      waitTimer = null;
      return true;
    }

    function tickWait() {
      render();
      if (state.closeState === 'pending') noteStatus(closePendingStatus(), '');
      syncWait();
    }

    function syncWait() {
      if (shouldWait()) armWait();
      else clearWait();
    }

    // The card's ONE wait-timer teardown, called from `hideCard()`/`reset()` so a hidden card leaves
    // no interval behind.
    function clear() {
      return clearWait();
    }

    return {
      buildFoot, renderFoot, renderClose, renderOverflow,
      footVisible, waitBodyText, awaitingSent, elapsedSecs,
      closePendingStatus, closeRepeatStatus, syncWait, clear,
      __waitTimer: () => waitTimer,
    };
  }

  return { create, FOOT_CLASSES, WAIT_TICK_MS };
});
