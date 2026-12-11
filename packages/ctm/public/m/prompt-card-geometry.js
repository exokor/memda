'use strict';

// The phone's
// geometry BORROW for the prompt card's terminal pane — the ONE state machine that decides when the
// terminal is laid out at the PHONE's columns and when it goes back to its own.
//
// Split out of public/m/prompt-card.js, which sits at its 1500-line cap — the same reason
// public/m/prompt-card-screen.js exists. Dual-mode like its siblings: a browser global for the phone
// shell (loaded BEFORE prompt-card.js in public/m/index.html), module.exports for Node and the unit test.
//
// The rules it keeps:
//   * START a borrow while ALL of these hold — the card is open, the pane is shown, the page is visible,
//     and the latest frame's `screen.cols` is WIDER than the phone's own columns;
//   * KEEP it while the first three still hold, whatever a later frame's `cols` says: once
//     the server has redrawn the PTY at the phone's columns, that frame's `cols` EQUALS the phone's, and
//     re-testing the width on every frame would release and re-borrow forever (an oscillation);
//   * `cols = clamp(floor((pane.clientWidth − grid horizontal padding) / charWidth), 40, 100)`, with
//     `charWidth` measured once from 10 monospace characters at the grid's own font;
//   * renew every 10 s while it holds — the server's lease TTL is 30 s, so one lost message is not an
//     expiry, and a phone that vanishes is back to desktop width inside the TTL;
//   * release the moment it stops holding: the pane hides, the card closes or is dismissed, the session
//     switches, the page is hidden, or the page is going away;
//   * an answer of `geometry_borrow_preempted` stops the borrow until the pane is closed and reopened (a
//     desktop took the session back) — and the phone then owes the server ONE transient
//     `release`, sent when that pause ends, because the server's preemption marker is retired by nothing
//     else; without it every later borrow from this device is refused for the life of the session — and
//     an answer that belongs to a lifecycle `reset()` has already ended is DROPPED, so
//     a refusal that resolves after a session switch cannot preempt the session that replaced it;
//   * every message is TRANSIENT (`{ transient: true }`, public/m/app.js `enqueueRemoteAction`): no
//     outbox entry, no persistence, no retry, and never owner-facing status. A borrow replayed after a
//     reconnect would resize a desktop nobody is viewing from the phone.
//
// It holds no state of its own beyond the lease: the card hands it its live `state` object, the pane
// predicate, the transient send and the timers, so the unit test drives it with no real time and the
// card and the test can never disagree about what "the pane is open" means.

(function exposePromptCardGeometry(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMPromptCardGeometry = api;
})(typeof globalThis === 'object' ? globalThis : this, function createModule() {
  // The phone's own column count, or null when this environment cannot measure one (the unit
  // test's DOM shim reports no widths). A null answer never borrows — the safe direction.
  function phoneCols(cache, state, Model) {
    if (typeof state.deps.measurePhoneCols === 'function') {
      const injected = Number(state.deps.measurePhoneCols());
      return Number.isFinite(injected) ? injected : null;
    }
    const dom = state.dom || {};
    const paneWidth = Number((dom.pane && dom.pane.clientWidth) || 0);
    if (!(paneWidth > 0)) return null;
    const cw = measureCharWidth(cache, state);
    if (!(cw > 0)) return null;
    return Model.phoneCols({ paneWidth, gridPadding: gridPaddingOf(state), charWidth: cw });
  }

  // 10 monospace characters at the grid's OWN font, divided by 10. Measured once per lease (a renewal
  // never forces a layout). The probe is removed in the same call that adds it.
  function measureCharWidth(cache, state) {
    if (cache.charWidth > 0) return cache.charWidth;
    const grid = state.dom && state.dom.grid;
    const doc = state.doc;
    if (!grid || !grid.parentNode || !doc || typeof doc.createElement !== 'function') return 0;
    try {
      const probe = doc.createElement('span');
      probe.className = 'screen-probe';
      probe.textContent = '0123456789';
      if (typeof globalThis.getComputedStyle === 'function') {
        const style = globalThis.getComputedStyle(grid);
        probe.style.font = style.font;
        probe.style.fontFamily = style.fontFamily;
        probe.style.fontSize = style.fontSize;
      }
      grid.parentNode.appendChild(probe);
      const rect = typeof probe.getBoundingClientRect === 'function' ? probe.getBoundingClientRect() : null;
      cache.charWidth = rect && Number(rect.width) > 0 ? Number(rect.width) / 10 : 0;
      if (typeof probe.remove === 'function') probe.remove();
    } catch { /* expected: a layout-less DOM (the unit shim) cannot measure a probe */ cache.charWidth = 0; }
    return cache.charWidth;
  }

  function gridPaddingOf(state) {
    const grid = state.dom && state.dom.grid;
    if (!grid || typeof globalThis.getComputedStyle !== 'function') return 0;
    try {
      const style = globalThis.getComputedStyle(grid);
      return (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    } catch { /* expected: a layout-less DOM (the unit shim) reports no computed style */ return 0; }
  }

  // The card's live facts — the ONLY inputs to the decision, read at the moment of the decision.
  // `borrowing` is the live lease: while it is held, `shouldBorrowGeometry` keeps the
  // borrow whatever `frameCols` says, so the redrawn (phone-width) frame cannot release it and start the
  // oscillate-with-every-frame loop.
  function factsOf(cache, state, Model, isPaneOpen, borrowing) {
    const doc = state.doc;
    return {
      cardOpen: state.open === true,
      paneOpen: isPaneOpen() === true,
      visible: !doc || doc.visibilityState === undefined ? true : doc.visibilityState === 'visible',
      frameCols: cache.frameCols,
      cols: phoneCols(cache, state, Model),
      borrowing: borrowing === true,
    };
  }

  // The ONE borrow lifecycle. `deps` is built by the card (public/m/prompt-card.js `buildGeometry`):
  //   state        — the card's live state object
  //   Model        — public/js/core/phone-prompt.js
  //   isPaneOpen() — the card's pane predicate
  //   send(op, cols)— the TRANSIENT send ({ transient: true }), a diagnostic on failure
  // The card's own injectable timers (`state.deps.setTimer`/`clearTimer`) drive the renewal.
  function createGeometryBorrow(deps) {
    const state = deps.state;
    const Model = deps.Model;
    const cache = { charWidth: 0, frameCols: null };
    let borrowing = false;
    // The column count THIS lease was taken at. A renewal re-sends it rather than
    // re-measuring, so a renewal can never change the width a lease already holds — and a DOM that
    // becomes unmeasurable mid-lease cannot turn a renewal into a `cols: null` message.
    let leaseCols = null;
    let paused = false;       // preempted, or the card closed: no borrow until the pane is reopened
    // The phone was answered `geometry_borrow_preempted`, which means the
    // SERVER still holds this device's preemption marker — and that marker is retired ONLY by this
    // device's own `release` (lib/session-geometry-borrow.js `release()`). `noteAnswer()` has already
    // cleared `borrowing`, so the guarded `release()` above would send nothing and the phone could never
    // borrow again: a close/reopen re-sent a `borrow` the server refused, and a page reload did not help
    // either (the marker lives on the session, keyed by the phone's stable device id). This flag is the
    // phone's memory of a debt it still owes the server; `retirePreemption()` below discharges it.
    let preempted = false;
    // The borrow lifecycle's GENERATION. `reset()` bumps it, and every
    // request's answer is stamped with the generation it was sent under (see `send()` below), so an answer
    // that resolves AFTER a session switch is DROPPED instead of re-marking the phone preempted on the
    // session that replaced it — and the release that debt would later produce can never be handed to a
    // session that was never preempted. Without it the module's state is module-global, so a stale
    // `geometry_borrow_preempted` pins the debt to the NEW session.
    let generation = 0;
    let paneOpenLast = false;
    let renewTimer = null;
    let attached = false;

    function setTimer(fn, ms) {
      if (typeof state.deps.setTimer === 'function') return state.deps.setTimer(fn, ms);
      return setTimeout(fn, ms); /* deadline-exempt: the phone's own borrow TTL renewal bound, a UI policy timer the caller injects — not a recovery/activation deadline */
    }

    function clearRenew() {
      if (renewTimer === null || renewTimer === undefined) return;
      if (typeof state.deps.clearTimer === 'function') state.deps.clearTimer(renewTimer);
      renewTimer = null;
    }

    function armRenew() {
      clearRenew();
      renewTimer = setTimer(tick, Model.SCREEN_GEOMETRY_RENEW_MS);
    }

    // The ONE way a request leaves this module — and the ONE place its answer comes back.
    // `deps.send` is the card's transient send and returns the pending answer (a promise), or null when
    // the phone is offline. The answer is stamped with the generation the request was sent under, so an
    // answer that resolves after `reset()` bumped the generation belongs to a lifecycle that is over and
    // is dropped: it can neither pause the new session nor owe it a release. A non-preemption answer is
    // ignored by `noteAnswer()` on its own, so wrapping the releases here is harmless.
    function send(op, cols) {
      const gen = generation;
      const answer = deps.send(op, cols);
      if (answer && typeof answer.then === 'function') {
        answer.then(
          (value) => { if (gen === generation) noteAnswer(value); },
          (value) => { if (gen === generation) noteAnswer(value); },
        );
      }
      return answer;
    }

    // A release is sent exactly once per borrow, and a failed send is a diagnostic — never status.
    function release() {
      if (!borrowing) return false;
      borrowing = false;
      leaseCols = null;
      clearRenew();
      send('release', null);
      return true;
    }

    // Hand back a PREEMPTED borrow. The phone holds nothing at this point, so this is
    // deliberately NOT routed through the guarded `release()` — that guard is what made preemption
    // one-way. The server's `release` is idempotent and is also what retires its marker, so exactly ONE
    // transient release is sent per preemption: the flag flips first, so however many renders, ticks or
    // lifecycle calls follow, they all see `preempted === false` and stay silent.
    function retirePreemption() {
      if (!preempted) return false;
      preempted = false;
      clearRenew();
      send('release', null);
      return true;
    }

    // The 10 s renewal. A borrow the phone stopped wanting is released here too, so a missed
    // reconciler can never hold a session at phone width. The renewal re-sends the SAME lease width
    // (`leaseCols`, taken when the borrow started — never `phoneCols()` of the newest frame), so a frame
    // the server drew at those columns cannot change what is renewed.
    function tick() {
      renewTimer = null;
      if (paused || !Model.shouldBorrowGeometry(factsOf(cache, state, Model, deps.isPaneOpen, borrowing))) { release(); return; }
      send('borrow', leaseCols !== null ? leaseCols : phoneCols(cache, state, Model));
      armRenew();
    }

    // The reconciler: called on every render and on a visibility change. It never renders (that would
    // recurse through render()) and never re-sends a borrow it already holds — the renewal timer owns the
    // repeat, so a busy screen cannot turn every frame into a geometry message. The held lease is passed
    // in (`borrowing`), which is what stops a frame drawn AT the phone's columns from releasing.
    function sync() {
      const facts = factsOf(cache, state, Model, deps.isPaneOpen, borrowing);
      if (facts.paneOpen !== paneOpenLast) {
        // The preemption pause ends when the pane is CLOSED — the reopen may borrow again.
        if (!facts.paneOpen) paused = false;
        paneOpenLast = facts.paneOpen;
      }
      // A CLOSED pane is where a preemption is discharged. The pause above already ended, so the
      // reopen that follows may borrow again — but only after this one release retires the server's
      // marker. Asked on every sync while the pane is closed (which is also what covers a refusal that
      // lands AFTER the pane closed); `retirePreemption()` is what keeps it to exactly one message.
      if (!facts.paneOpen) retirePreemption();
      if (paused || !Model.shouldBorrowGeometry(facts)) { release(); return; }
      if (borrowing) return;
      borrowing = true;
      leaseCols = facts.cols;
      send('borrow', leaseCols);
      armRenew();
    }

    // The latest frame's viewport width is the other half of the condition. Recording only — every
    // caller renders right after, and render() runs sync().
    function onFrame(screen) {
      const cols = Number(screen && screen.cols);
      cache.frameCols = Number.isFinite(cols) ? cols : null;
    }

    // A preemption: the server refused the borrow because a desktop took the session back. No further
    // borrow until the pane is closed and reopened — and the phone now remembers that it OWES the
    // server a `release` to retire the marker, sent from `retirePreemption()`.
    function noteAnswer(value) {
      const code = String((value && value.code) || (value && value.error)
        || (value && value.result && value.result.error) || '');
      if (code !== 'geometry_borrow_preempted') return false;
      paused = true;
      preempted = true;
      borrowing = false;
      clearRenew();
      return true;
    }

    // The card is gone (a teardown or a session switch): release what is held, discharge a pending
    // preemption, and forget everything.
    // The bump comes FIRST, so anything already in flight is retired (see `send()`) before this
    // lifecycle starts — the card's `open()` calls `reset()` before it assigns the new session id, so the
    // release it sends here still carries the OLD session, which is the one that was preempted.
    function reset() { generation += 1; release(); retirePreemption(); paused = false; paneOpenLast = false; cache.frameCols = null; }
    // close(): the caller asked the terminal to close (the card's own Close), so borrowing stops until the
    // pane is reopened. A preemption still owed is discharged here — the card is going away, so this
    // is the phone's last chance to hand the marker back before the session is somebody else's.
    function pause() { release(); retirePreemption(); paused = true; }

    function attach() {
      if (attached) return;
      const doc = state.doc;
      if (!doc || typeof doc.addEventListener !== 'function') return;
      attached = true;
      doc.addEventListener('visibilitychange', () => { sync(); });
      if (typeof globalThis.addEventListener === 'function') globalThis.addEventListener('pagehide', () => { release(); });
    }

    return {
      sync, onFrame, noteAnswer, release, reset, pause, attach,
      __state: () => ({ borrowing, paused, preempted, leaseCols, frameCols: cache.frameCols, charWidth: cache.charWidth }),
    };
  }

  return { createGeometryBorrow, phoneCols, gridPaddingOf };
});
