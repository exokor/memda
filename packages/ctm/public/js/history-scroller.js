'use strict';

// The continuous history reader on a NATIVE scroller. The live Terminal is the last child of a
// real overflow-y:auto `.ctm-term-scroller` sized exactly like the slot `.xterm` used to
// fill; while the reader is open a `.ctm-history-spacer` (the history band, in flow) sits
// visually above it and `scroller.scrollTop` is the ONE coordinate. No element in the
// pane ever carries a transform or will-change for the reader -- the browser animates wheel
// input and the live terminal keeps painting in place ("Live stays live"), nothing copies it.
//
// Every exported function takes the terminal-history-viewport.js Controller instance `c` as
// its first argument (same pattern as history-seek.js / history-app-seam.js) and keeps its
// own state on `c._hs` (null while closed). CommonJS + globalThis factory like history-seek.js
// so it is unit-testable with plain fake objects.
//
// Two deliberate deviations from the intended layout, both forced by what the pane already is:
//  * the scroller is an in-flow flex item (flex:1 1 0; min-height:0), not position:absolute
//    inset:0 -- a split-pane .term-container also holds the session toolbar and the
//    Conversation view in the same flex column, and an absolute scroller would cover both;
//  * the spacer is appended AFTER `.xterm` and ordered first with flex `order:-1` -- DOM order
//    keeps the LIVE `.xterm` first, because a dozen callers (fit patch, stream-view, the
//    wheel binder) do `container.querySelector('.xterm')` and must never get the history
//    band's own `.xterm`. Layout, scroll geometry and pixels are identical to "before".
// `.xterm` gets `height:100%` (the scroller's own clientHeight) instead of a px value so a
// pane resize can never leave the live grid a frame behind the pane.
//
// This module also owns everything that is a function of the ONE
// coordinate -- the distance-based fetch-ahead scheduler (one decision per animation frame), the
// px-exact anchoring helpers every page landing goes through, and the skeleton region (a
// CSS-painted dim `\u22ef` tile behind the resident window, so the viewport can never show a blank
// row) with its "Loading older history" chip and skeletonMs/travelPx counters.
//
// The band is transcript rows | divider | PAINTED rows
// (rows the terminal painted; the join decides where the region starts: history-painted-rows.js findJoin) and the live screen follows it. While
// the reader is open the live `.xterm` is pulled up by `pinned` rows under the band (negative margin-top: the app's pinned
// rows stay hidden while scrolled), so REST is `spacerHeight - clip` -- the scroll position at which the whole live screen
// is in view -- and commitPainted keeps whatever is on screen where it is when the painted region changes.

(function initHistoryScroller(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HistoryScroller = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildHistoryScroller() {
  const hasDom = typeof document !== 'undefined' && !!document.createElement;
  const REST_EPSILON = 0.5; // atRest <=> scrollTop >= H - 0.5
  const MAX_IN_FLIGHT = 3; // page fetches (and painted-rows requests) in flight per controller
  const PAINTED_FETCH_ROWS = 250; // painted-rows: rows per request
  /* deadline-exempt: progress fallback for a fetch-ahead whose requestAnimationFrame never fires (hidden/occluded/starved tab), not a recovery/activation deadline */
  const FETCH_AHEAD_FALLBACK_MS = 250;
  const CHIP_TEXT_FALLBACK = 'Loading older history\u2026';

  function historyAppSeam() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryAppSeam)
      || (typeof require === 'function' ? require('./history-app-seam') : null);
  }
  function historyTranscriptPages() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryTranscriptPages)
      || (typeof require === 'function' ? require('./history-transcript-pages') : null);
  }
  function viewportModule() {
    return (typeof globalThis !== 'undefined' && globalThis.TerminalHistoryViewport) || null;
  }
  function paintedStore() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryPaintedRows)
      || (typeof require === 'function' ? require('./history-painted-rows') : null);
  }
  // The join rule's own module, for the cheap "did the screen top move" key
  // (hashRow) and the twin's row count (RUN_ROWS). Resolved the same lazy, call-time way as every other cross-module resolver
  // here (a global first, `require` under node, as history-app-seam.js and history-painted-rows.js resolve it).
  function rowJoin() {
    return (typeof globalThis !== 'undefined' && globalThis.RowJoin)
      || (typeof require === 'function' ? require('./row-join') : null);
  }

  function rowHeightOf(c) { return Number(c && c.rowHeight) > 0 ? Number(c.rowHeight) : 17; }
  function spacerHeightOf(c) {
    const el = c && c.spacerEl;
    if (!el) return 0;
    const styled = parseFloat(el.style && el.style.height);
    if (Number.isFinite(styled)) return styled;
    return Number(el.offsetHeight) || 0;
  }

  // created once, idempotent. index.html opens the live Terminal into it. Appended (not
  // prepended) so it takes the slot `.xterm` occupied in `.term-container`'s flex column.
  function ensureTermScroller(container) {
    if (!container) return null;
    let scroller = container.querySelector('.ctm-term-scroller');
    if (scroller) return scroller;
    scroller = document.createElement('div');
    scroller.className = 'ctm-term-scroller';
    container.appendChild(scroller);
    return scroller;
  }

  // the rows the app pins at the top of its screen, hidden under the band while the reader is open; 0 with no
  // painted state. Rest is where the whole live screen is in view.
  function clipPx(c) {
    const p = c && c._transcriptModel && c._transcriptModel.painted;
    return p ? (Number(p.pinned) || 0) * rowHeightOf(c) : 0;
  }
  function restOf(c) { return spacerHeightOf(c) - clipPx(c); }
  // Pull the live `.xterm` up by the clip (idempotent; called whenever the model's `painted` or the row height changes).
  function applyClip(c) {
    const state = c && c._hs;
    if (!state) return false;
    const next = (-clipPx(c)) + 'px';
    if (state.xterm.style.marginTop !== next) state.xterm.style.marginTop = next;
    return true;
  }

  function isMounted(c) { return !!(c && c._hs); }
  function isMountedFor(id) {
    const hv = viewportModule();
    return isMounted(hv && typeof hv.get === 'function' ? hv.get(id) : null);
  }
  // The function passed to term.attachCustomWheelEventHandler
  // on the LIVE Terminal. CTM's screen wheel router (index.html) is the one owner of a live terminal's
  // wheel, so xterm's own consumers -- the alternate-buffer arrow fallback (ESC[A / ESC[B) and the
  // mouse-report path -- never run: a wheel CTM does not route produces nothing. The scrollable
  // element's own native-scroll listener is not gated by this handler and is unaffected.
  function liveWheelVeto(/* id: kept for the call site's signature */) {
    return function liveWheelVetoHandler() { return false; };
  }

  // scrollTop is at (or within half a pixel of) REST -- the spacer's full height less the clip -- where the live
  // terminal fills the viewport exactly.
  function isAtRest(c) {
    const s = c && c._hs;
    if (!s) return false;
    return (Number(s.scroller.scrollTop) || 0) >= restOf(c) - REST_EPSILON;
  }

  // Every extent write is anchored. The old function only changed the band's
  // height, so a render that SHRANK the band let the browser clamp `scrollTop` to the new maximum (0 for a band of one or
  // two rows); the clamp survived the regrow and the reader anchored new pages to that wrong top. Now the row under the
  // viewport's top edge stays under it, resolved by the reader's own captureAnchor/anchoredScrollTop pair, and the
  // unobserved travel of a fling is kept. Signature and the delta-0/delta-free behaviour of every real caller are
  // unchanged; a fully unmounted reader still takes the old path, byte for byte.
  function setSpacerHeightAnchored(c, nextHeightPx, deltaAbovePx) {
    const state = c && c._hs;
    if (!state || !state.snap || !c.scrollEl || !c.spacerEl) {
      // No mounted reader, or a mount still in progress (a sets the first snapshot at its end): today's behaviour exactly.
      if (c && c.spacerEl) c.spacerEl.style.height = (Number(nextHeightPx) || 0) + 'px';
      { const wire = typeof globalThis !== 'undefined' ? globalThis.SeamSelectionWire : null; if (wire && typeof wire.relayout === 'function') wire.relayout(c); } // the band's geometry just moved, so the highlight is re-fitted to it
      // Before the first snapshot exists this height IS the reader's whole scroll range, so it is the
      // floor a clamp outside any commit can reach -- recorded so the first layout move can name it.
      if (c && c._hs && !c._hs.snap) c._hs.mountMinPx = Math.min(c._hs.mountMinPx, Number(nextHeightPx) || 0);
      const delta0 = Number(deltaAbovePx) || 0;
      if (delta0 && c && c.scrollEl) writeScrollTop(c, 'spacer', (Number(c.scrollEl.scrollTop) || 0) + delta0);
      return;
    }
    const scroller = c.scrollEl;
    const before = Number(scroller.scrollTop) || 0; // the OLD height is still laid out: nothing can clamp yet
    const prevRest = restOf(c);
    const rowsBefore = componentsOf(c);
    const snap = state.snap; // the last settled geometry
    // the user's movement whose scroll event has not been dispatched -- except while a restore is HELD (its write was
    // clamped by a band still too short), where the reader is still at the kept row and that row is what this commit lands.
    const travel = state.hold ? 0 : before - snap.top;
    c.spacerEl.style.height = (Number(nextHeightPx) || 0) + 'px';
    { const wire = typeof globalThis !== 'undefined' ? globalThis.SeamSelectionWire : null; if (wire && typeof wire.relayout === 'function') wire.relayout(c); } // same, on the mounted path (the rects are a function of the layout only)
    const rest = restOf(c);
    const delta = Number(deltaAbovePx) || 0;
    // an ABSOLUTE target, never `scrollTop += delta`. a legacy delta (no caller today) is the caller's own
    // measurement of the height change, so it keeps the relative write and the `spacer` site it always had -- it is never
    // added on top of an anchor that already moved by that same height change.
    let target = delta ? before + delta : anchoredScrollTop(c, snap, rest) + travel; // rule a measures to the band just written
    target = Math.max(0, Math.min(target, rest - 1)); // never AT rest: rest exits the reader (same cap as commitPainted)
    if (Math.abs(before - target) > 0.01) writeScrollTop(c, delta ? 'spacer' : 'extent', target);
    else state.lastTop = before; // the write-skip that was always here: a sub-pixel "move" is not a write at all
    // the band is long enough again and the write landed -- the held row is back and the next commit measures from it.
    if (state.hold && Math.abs((Number(scroller.scrollTop) || 0) - target) <= TARGET_EPSILON_PX) state.hold = false;
    if (rest < before - REST_EPSILON) {
      // the browser would clamp here if the extent were left short. Name the commit.
      noteExtent(c, {
        caller: callerFrames(),
        anchor: anchorKind(snap),
        topBefore: Math.round(before),
        target: Math.round(target),
        restBefore: Math.round(prevRest),
        restAfter: Math.round(rest),
        rowsBefore,
        rowsAfter: componentsOf(c),
      });
    }
    state.snap = captureAnchor(c); // (b)
  }

  // the band's composition as integers/booleans only -- what the extent beacon reports so a commit can be named
  // without a single row of text. Never throws (no model, no pages module -> zeros/false).
  function componentsOf(c) {
    const zero = { est: 0, known: 0, painted: 0, total: 0, resident: 0, skeleton: true };
    try {
      const model = c && c._transcriptModel;
      const Pages = historyTranscriptPages();
      if (!model || !Pages) return zero;
      const parts = Pages.layoutParts(model) || { est: 0, known: 0 };
      return {
        est: Math.round(Number(parts.est) || 0),
        known: Math.round(Number(parts.known) || 0),
        painted: Math.round(Number(Pages.paintedCount(model)) || 0),
        total: Math.round(Number(Pages.totalRows(model, { separator: true })) || 0),
        resident: model.pages ? model.pages.size : 0,
        skeleton: model.rowCounts ? model.rowCounts.size === 0 : true,
      };
    } catch { return zero; } /* expected: diagnostics are best-effort */
  }

  // at most three function names off the call stack, so the beacon names WHO changed the extent. Names only (never a
  // path or a line number), the frames of this file's own write path skipped, '' on any failure.
  const CALLER_FRAME_SKIP = Object.freeze(['setSpacerHeightAnchored', 'renderTranscript', '_renderTranscript', 'callerFrames']);
  function callerFrames() {
    try {
      const names = [];
      for (const line of String(new Error().stack || '').split('\n')) {
        const m = /at ([\w$.<>]+) /.exec(line);
        if (!m) continue;
        const name = m[1].slice(m[1].lastIndexOf('.') + 1);
        if (CALLER_FRAME_SKIP.indexOf(name) >= 0) continue;
        names.push(name);
        if (names.length === 3) break;
      }
      return names.join('<').slice(0, 80);
    } catch { return ''; } /* expected: diagnostics are best-effort */
  }

  function anchorKind(snap) {
    if (!snap) return 'distance';
    if (snap.page) return 'page';
    if (snap.painted) return 'painted';
    if (snap.divider) return 'divider';
    return 'distance';
  }

  // the ONE extent record for the episode in progress (the first commit that would have clamped wins). It rides the
  // existing scroll-write beacon -- no new event name, no timer of its own; when the write moved less than a pane the
  // coalescing timer is armed here so the facts are still flushed (count 0 and all).
  function noteExtent(c, facts) {
    if (!c) return;
    try {
      const state = scrollWriteState(c);
      if (!state.extent) state.extent = facts;
      if (state.timer == null && typeof c.sendDiag === 'function') armBigScrollFlush(c, state);
    } catch { /* expected: diag is best-effort */ }
  }

  // (unified-scrollbar track wheel, keys): deltaMode 0 = px, 1 = lines (x row height)
  // 2 = pages (x pane height).
  function deltaPx(c, deltaY, deltaMode) {
    const dy = Number(deltaY) || 0;
    if (deltaMode === 1) return dy * rowHeightOf(c);
    if (deltaMode === 2) return dy * (Number(c && c.scrollEl && c.scrollEl.clientHeight) || 0);
    return dy;
  }
  function scrollByPx(c, deltaY, deltaMode) {
    const scroller = c && c.scrollEl;
    if (!scroller) return false;
    const top = deltaPx(c, deltaY, deltaMode);
    const before = Number(scroller.scrollTop) || 0;
    if (typeof scroller.scrollBy === 'function') scroller.scrollBy({ top });
    else scroller.scrollTop = before + top;
    const after = Number(scroller.scrollTop) || 0;
    // This write is the READER's own -- a key (PageUp/PageDown/ArrowUp/ArrowDown
    // via handleKeydown), a wheel relayed off the reader's own chrome band (onChromeWheel), or the unified
    // scrollbar's wheel over the pane (index.html -> TerminalHistoryViewport.scrollBy). Chrome coalesces the scroll
    // events of writes made inside one frame, so two such steps can arrive as ONE event whose move is their SUM.
    // The discriminator in onScroll reads "a movement past one pane is
    // one NONE of them made -- the browser moved the scroller", and would take that sum for a browser layout clamp
    // and revert the reader to its pre-key anchor. Record the position this write landed on, exactly as
    // writeScrollTop and mountScroller already do ("never counted as travel"), so the event reporting it measures a
    // move of 0 and settles normally -- snapshot, exit check and skeleton sync still run on the accepted path.
    if (c && c._hs) c._hs.lastTop = after;
    noteBigScrollIfPane(c, 'scrollBy', before, after, after); // scrollBy clamps the delta itself: there is no separate target to report
    return true;
  }

  // ---------------------------------------------------------------------------
  // A light wheel-up can jump the reader far up its document and start a long
  // fetch chain, while telemetry names no write. INSTRUMENT
  // ONLY: every write below is the same write it was before, the only additions are the two beacons
  // `history-reader-scroll-write` (a movement bigger than one pane, with its site) and
  // `history-reader-chain-advance` (a burst of chain advances). Both coalesce into bounded integers --
  // no transcript text, no URLs, no cursors -- and every failure is swallowed: nothing in the scroll,
  // anchor, fetch or park path reads any of this.
  // ---------------------------------------------------------------------------
  const SCROLL_WRITE_EVENT = 'history-reader-scroll-write';
  const CHAIN_ADVANCE_EVENT = 'history-reader-chain-advance';
  /* deadline-exempt: the scroll-write beacon's fixed coalescing window (one row per incident burst), not a recovery/activation deadline */
  const SCROLL_WRITE_COALESCE_MS = 1100;
  const CHAIN_WINDOW_MS = 1000; // a chain-advance burst is this many advances inside this sliding window
  const CHAIN_BURST = 4;
  const CHAIN_STAMP_CAP = 16;
  const SCROLL_WRITE_ENTRY_CAP = 4; // the first four entries name the burst; the rest are counted
  const SCROLL_WRITE_ENTRY_CHARS = 40; // the server keeps 40 chars per entry
  const TARGET_EPSILON_PX = 1; // above this the browser did not land where it was told (it clamped)
  // The input budget's two graces. A wheel's px budget lapses this long after its
  // last wheel event; a released pointer/touch keeps an unbounded budget this long, because macOS momentum and a phone fling
  // keep moving the scroller after the lift with no further events the reader can see.
  const WHEEL_GRACE_MS = 1000;
  const RELEASE_GRACE_MS = 1500;

  // The ONE write path: the same scrollTop assignment every instrumented site made before, plus the
  // measurement that names it. `target` is what was asked for, the return value what the browser
  // clamped to (a clamped write is itself the interesting case).
  function writeScrollTop(c, site, target) {
    const scroller = c && c.scrollEl;
    if (!scroller) return 0;
    const before = Number(scroller.scrollTop) || 0;
    scroller.scrollTop = target;
    const after = Number(scroller.scrollTop) || 0;
    if (c._hs) {
      c._hs.lastTop = after; // programmatic: never counted as travel
      c._hs.snap = captureAnchor(c); // (c): the write is a settle point, so the next commit measures from here
    }
    noteBigScrollIfPane(c, site, before, after, target);
    return after;
  }
  function noteBigScrollIfPane(c, site, before, after, target) {
    const scroller = c && c.scrollEl;
    if (!scroller) return;
    if (Math.abs(Number(after) - Number(before)) > (Number(scroller.clientHeight) || 0)) noteBigScroll(c, site, before, after, target);
  }

  // The scroll-write episode's ONE coalescing timer: noteBigScroll and noteExtent both arm it here, flushBigScroll and
  // unmountScroller clear it. A single call site keeps it the release registry's history-scroller.js:setTimeout#1.
  function armBigScrollFlush(c, state) { state.timer = setTimeout(function () { flushBigScroll(c); }, SCROLL_WRITE_COALESCE_MS); }
  function scrollWriteState(c) {
    if (!c._bigScrollDiag) c._bigScrollDiag = { count: 0, entries: [], firstSite: '', lastSite: '', before: 0, after: 0, timer: null, extent: null, layoutMoves: 0, layoutMove: '' };
    return c._bigScrollDiag;
  }
  // `tag.class` (first class only) of whatever holds the keyboard: the one hint a `native` movement cannot
  // otherwise carry. Never an id, a value or any text the element holds.
  function activeElementTagClass() {
    const el = typeof document !== 'undefined' ? document.activeElement : null;
    if (!el) return '';
    const tag = String(el.tagName || '').toLowerCase();
    if (!tag) return '';
    const cls = (typeof el.className === 'string' ? el.className.trim().split(/\s+/)[0] : '') || '';
    return '@' + (cls ? tag + '.' + cls : tag);
  }

  // Coalesced: the first 4 entries (in order) plus the count and the geometry that places them, one
  // beacon per episode. Called per big write -- never per scroll event.
  function noteBigScroll(c, site, before, after, target) {
    if (!c || typeof c.sendDiag !== 'function') return; // no diag channel: nothing to record, and no timer to arm for it
    try {
      const state = scrollWriteState(c);
      const b = Math.round(Number(before) || 0);
      const a = Math.round(Number(after) || 0);
      let entry = site + ':' + b + '>' + a;
      if (Math.abs((Number(target) || 0) - (Number(after) || 0)) > TARGET_EPSILON_PX) entry += '(t=' + Math.round(Number(target) || 0) + ')';
      if (site === 'native') entry += activeElementTagClass();
      if (state.count === 0) { state.before = b; state.firstSite = site; }
      state.count += 1;
      state.after = a;
      state.lastSite = site;
      if (state.entries.length < SCROLL_WRITE_ENTRY_CAP) state.entries.push(entry.slice(0, SCROLL_WRITE_ENTRY_CHARS));
      if (state.timer == null) armBigScrollFlush(c, state);
    } catch { /* expected: diag is best-effort */ }
  }

  // The geometry every beacon carries, read once at flush time (`_hs` is gone after a park, so restPx/
  // spacerPx/sinceMountMs read 0 then -- the entries still name the movement).
  function scrollDiagFacts(c) {
    const hint = c && c._hs;
    const model = c && c._transcriptModel;
    const Pages = historyTranscriptPages();
    const scroller = c && c.scrollEl;
    let totalRows = 0;
    let oldest = -1;
    if (Pages && model) {
      totalRows = Math.round(Number(Pages.totalRows(model, { separator: true })) || 0);
      const known = Pages.oldestKnownIndex(model);
      if (known !== null && known !== undefined) oldest = known;
    }
    return {
      scrollTopPx: Math.round(Number(scroller && scroller.scrollTop) || 0),
      panePx: Math.round(Number(scroller && scroller.clientHeight) || 0),
      restPx: hint ? Math.round(restOf(c)) : 0,
      spacerPx: hint ? Math.round(spacerHeightOf(c)) : 0,
      totalRows,
      oldestPage: oldest,
      residentPages: model && model.pages ? model.pages.size : 0,
      sinceMountMs: hint && Number(hint.mountedAt) ? Math.max(0, Math.round(Date.now() - Number(hint.mountedAt))) : 0,
    };
  }

  // Sends the one beacon for the episode just ended and clears it (synchronously, from unmountScroller
  // too, so a jump right before a park/exit is not lost). The state is cleared BEFORE the send: a
  // re-entrant write from inside sendDiag starts a fresh episode rather than extending this one.
  function flushBigScroll(c) {
    const state = c && c._bigScrollDiag;
    if (!state) return;
    if (state.timer != null) clearTimeout(state.timer);
    c._bigScrollDiag = null;
    if (typeof c.sendDiag !== 'function') return;
    try {
      const details = Object.assign({
        count: state.count, entries: state.entries, firstSite: state.firstSite, lastSite: state.lastSite,
        before: state.before, after: state.after,
        chainAdv1s: chainAdvancesWithin(c, Date.now()), // was the chain running while the viewport moved?
      }, scrollDiagFacts(c));
      if (state.extent) details.extent = state.extent; // only a commit that would have clamped carries one
      // the episode carried a layout move -- the count always, the first one's facts once. Neither key exists otherwise
      // (the episode state is new per episode, so the reset is the initializer).
      if (state.layoutMoves) details.layoutMoves = state.layoutMoves;
      if (state.layoutMove) details.layoutMove = state.layoutMove;
      c.sendDiag(details, SCROLL_WRITE_EVENT);
    } catch { /* expected: diag is best-effort */ }
  }

  // The chain advances inside the last CHAIN_WINDOW_MS, as of `nowMs` (pure; Beacon 1 reads it).
  function chainAdvancesWithin(c, nowMs) {
    const stamps = c && Array.isArray(c._chainAdvanceAt) ? c._chainAdvanceAt : [];
    const now = Number(nowMs) || 0;
    let count = 0;
    for (let i = stamps.length - 1; i >= 0; i -= 1) {
      if (now - (Number(stamps[i]) || 0) > CHAIN_WINDOW_MS) break;
      count += 1;
    }
    return count;
  }

  // Beacon 2: one chain advance started a fetch (the stamps are a sliding window, so an old burst never
  // inflates a new one). The fourth inside the window reports once; the flag clears when the window has
  // fully aged out, so a later burst reports again. No change to WHEN the chain advances.
  function noteChainAdvance(c, where) {
    if (!c) return;
    try {
      const now = Date.now();
      const kept = (Array.isArray(c._chainAdvanceAt) ? c._chainAdvanceAt : []).filter((at) => now - (Number(at) || 0) <= CHAIN_WINDOW_MS);
      if (kept.length === 0) c._chainAdvanceBurstSent = false; // the previous burst's window has cleared
      kept.push(now);
      c._chainAdvanceAt = kept.slice(-CHAIN_STAMP_CAP);
      if (kept.length < CHAIN_BURST || c._chainAdvanceBurstSent || typeof c.sendDiag !== 'function') return;
      c._chainAdvanceBurstSent = true; // set before the send: a throwing sendDiag must not re-report
      c.sendDiag(Object.assign({
        count: kept.length,
        topRow: Math.round(Number(where && where.topRow) || 0),
        oldestPage: where && where.oldestPage !== null && where.oldestPage !== undefined ? where.oldestPage : -1,
        oldestFrom: Math.round(Number(where && where.oldestFrom) || 0),
      }, scrollDiagFacts(c)), CHAIN_ADVANCE_EVENT);
    } catch { /* expected: diag is best-effort */ }
  }

  // ---------------------------------------------------------------------------
  // A scroll the reader did not make is never taken as the
  // reading position: the band's scroll range can shrink for
  // a layout read, the browser clamps `scrollTop` to 0, and the scroll event that clamp dispatches re-captures the snapshot at
  // the top of the document -- so the next anchored commit keeps the WRONG row and the chain fetches older pages from
  // there. The classifier below separates the two: a movement the INPUT BUDGET can account for is the user's (today's path,
  // byte for byte), anything larger with no input behind it is a layout move -- corrected and named in the existing
  // scroll-write beacon. No new event, no timer, no flag.
  // ---------------------------------------------------------------------------

  // (pure): the px the input path can account for as of `nowMs`. Infinity while a pointer/touch is down, or was released
  // inside the release grace -- a scrollbar drag or a touch pan moves the scroller arbitrarily far and dispatches no wheel.
  // Otherwise the wheel px seen inside the wheel grace. Nothing here reads or writes the DOM.
  function inputBudgetPx(state, nowMs) {
    const input = state && state.input;
    if (!input) return 0;
    const now = Number(nowMs) || 0;
    if (input.held > 0) return Infinity;
    if (input.releasedAt > 0 && now - input.releasedAt <= RELEASE_GRACE_MS) return Infinity;
    return now - input.wheelAt <= WHEEL_GRACE_MS ? input.wheelPx : 0;
  }

  // /b: the listeners live on the scroller's own document -- a gesture that moves the scroller may start outside the pane.
  // Every one is recorded (with the options object it was added with) so unmountScroller removes exactly what it added.
  // The first candidate that can actually take a listener wins; a host whose document cannot (a bare stub, a non-DOM runtime)
  // resolves to null, and mountScroller still mounts: it simply has no input budget (budget 0), which is the conservative side
  // (an unaccountable move is a layout move) and never a throw.
  function inputDocument(scroller) {
    const candidates = [(scroller && scroller.ownerDocument) || null, typeof document !== 'undefined' ? document : null];
    for (const doc of candidates) if (doc && typeof doc.addEventListener === 'function') return doc;
    return null;
  }
  function installInputBudget(c, state) {
    const doc = inputDocument(state && state.scroller);
    if (!doc || !state.input) return;
    const input = state.input;
    const opts = { capture: true, passive: true };
    const listen = function (type, fn) {
      doc.addEventListener(type, fn, opts);
      input.listeners.push({ type, fn, opts });
    };
    listen('wheel', function onInputWheel(e) {
      const now = Date.now();
      if (now - input.wheelAt > WHEEL_GRACE_MS) input.wheelPx = 0; // a new gesture starts from zero
      input.wheelPx += Math.abs(deltaPx(c, e && e.deltaY, e && e.deltaMode));
      input.wheelAt = now;
    });
    const held = function onInputHold() { input.held += 1; };
    const released = function onInputRelease() { input.held = Math.max(0, input.held - 1); input.releasedAt = Date.now(); };
    listen('pointerdown', held);
    listen('touchstart', held);
    listen('pointerup', released);
    listen('pointercancel', released);
    listen('touchend', released);
    listen('touchcancel', released);
  }
  function removeInputBudget(state) {
    const doc = inputDocument(state && state.scroller);
    const input = state && state.input;
    if (!input || !input.listeners.length || !doc || typeof doc.removeEventListener !== 'function') return;
    for (const l of input.listeners) doc.removeEventListener(l.type, l.fn, l.opts);
    input.listeners.length = 0;
  }

  // a layout move is corrected, never adopted. `kept` is the last SETTLED snapshot (did not refresh it), so the
  // row under the viewport's top edge resolves through whatever pages landed between the clamp and this event -- one absolute
  // write, in the scroll handler's own task. A write the band was still too short for (it clamped) leaves the kept snapshot
  // in place and holds it: the next extent commit lands the kept row with travel 0.
  function restoreAfterLayoutMove(c, fromTop, toTop) {
    const state = c && c._hs;
    if (!state) return;
    const kept = state.snap;
    const rest = restOf(c);
    const target = Math.max(0, Math.min(anchoredScrollTop(c, kept, rest), rest - 1));
    const after = writeScrollTop(c, 'restore', target);
    if (Math.abs(after - target) > TARGET_EPSILON_PX) { state.snap = kept; state.hold = true; }
    const scroller = c.scrollEl;
    const now = Date.now();
    noteLayoutMove(c, {
      sinceMountMs: now - (Number(state.mountedAt) || 0),
      from: fromTop,
      to: toTop,
      target,
      after,
      budget: inputBudgetPx(state, now),
      spacerPx: spacerHeightOf(c),
      scrollHeight: Number(scroller && scroller.scrollHeight) || 0,
      clientHeight: Number(scroller && scroller.clientHeight) || 0,
      mountMinPx: state.mountMinPx,
    });
  }

  // the FIRST layout move of a scroll-write episode stores one flat string (bounded integers only -- no text, no ids) on
  // the episode state, and every layout move counts. It rides the existing beacon: the restore's own writeScrollTop arms the
  // coalescing timer whenever it moved more than a pane; when it did not, the timer is armed here (noteExtent's own pattern).
  function noteLayoutMove(c, facts) {
    if (!c) return;
    try {
      const state = scrollWriteState(c);
      const f = facts || {};
      const n = (v) => Math.round(Number(v) || 0);
      state.layoutMoves = (Number(state.layoutMoves) || 0) + 1;
      if (!state.layoutMove) {
        state.layoutMove = (n(f.sinceMountMs) + 'ms ' + n(f.from) + '>' + n(f.to) + ' t' + n(f.target) + ' a' + n(f.after)
          + ' b' + (f.budget === Infinity ? 'inf' : n(f.budget))
          + ' sp' + n(f.spacerPx) + ' sh' + n(f.scrollHeight) + ' ch' + n(f.clientHeight)
          + ' m' + (f.mountMinPx === Infinity ? '-' : n(f.mountMinPx))).slice(0, 120);
      }
      if (state.timer == null && typeof c.sendDiag === 'function') armBigScrollFlush(c, state);
    } catch { /* expected: diag is best-effort */ }
  }

  function liveRowsOf(c) {
    const live = c && c.getLive && c.getLive();
    return Math.max(1, Number(live && live.term && live.term.rows) || 1);
  }

  // The model's estimate floor is one live screen; refreshed whenever the geometry is read.
  function refreshLiveRows(c) {
    const live = c && c.getLive && c.getLive();
    const rows = Math.floor(Number(live && live.term && live.term.rows));
    if (c && c._transcriptModel && rows > 0) c._transcriptModel.liveRows = rows;
  }

  // the row window the reader wants resident -- three live screens toward older history
  // one live screen below the viewport's bottom edge. Derived from the one coordinate, never
  // from input events.
  function neededRowWindow(c, scrollTopPx) {
    const rh = rowHeightOf(c);
    const liveRows = liveRowsOf(c);
    const scroller = c && c.scrollEl;
    const row = Math.round((scrollTopPx === undefined ? (Number(scroller && scroller.scrollTop) || 0) : Number(scrollTopPx)) / rh);
    const paneRows = Math.max(1, Math.round((Number(scroller && scroller.clientHeight) || 0) / rh) || liveRows);
    return { topRow: row - 3 * liveRows, bottomRow: row + paneRows + liveRows };
  }

  // the anchor a page landing must hold. `page` is the KNOWN page under the viewport's top
  // edge (rule b: the same row stays at the same px); rule b holds only while that row is shown both before and after the
  // landing -- a landing that hides it (a cut moving up) re-selects the anchor: rule a, as CSS scroll anchoring re-selects a removed anchor node.
  // With nothing known there -- the top edge sits in the skeleton region, or the model was rebased -- the distance from
  // the top edge to the live terminal is what stays constant (rule a).
  function captureAnchor(c, opts) {
    const model = c && c._transcriptModel;
    const Pages = historyTranscriptPages();
    refreshLiveRows(c);
    const top = Number(c && c.scrollEl && c.scrollEl.scrollTop) || 0;
    const snap = { top, distancePx: restOf(c) - top, page: null, painted: null, divider: null };
    if (!model || !Pages || (opts && opts.rebase)) return snap;
    const rh = rowHeightOf(c);
    const row = top / rh;
    if (model.rowCounts.size > 0) {
      // today's page rule: the KNOWN page under the viewport's top edge (or on its seam row).
      const index = Pages.pageAtRow(model, row);
      const range = index === null ? null : Pages.rangeOfPage(model, index);
      if (range && row >= range.from && row <= range.to + 1) {
        const withinPx = top - range.from * rh;
        snap.page = { index, withinPx, row: Math.floor(withinPx / rh), shown: model.rowCounts.get(index) || 0 };
      }
    }
    if (snap.page) return snap;
    // with no known page under the top edge the painted region and the divider still name a real row -- also when the
    // model has no pages at all (a skeleton band with painted rows). An empty model with no painted rows stays
    // distance-only, exactly as it was.
    const paintedRows = Pages.paintedCount(model);
    if (paintedRows > 0 || model.rowCounts.size > 0) {
      const atRow = Math.floor(row);
      const withinPx = top - atRow * rh;
      const range = Pages.paintedRange(model);
      if (paintedRows > 0 && row >= range.from && row <= range.to) {
        const entry = Pages.paintedEntry(model, atRow - range.from);
        const epoch = model.painted ? model.painted.epoch : null;
        snap.painted = entry.kind === 'row' ? { index: entry.index, epoch, withinPx } : { breakAt: entry.at, epoch, withinPx };
      } else if (atRow === Pages.dividerRow(model)) {
        snap.divider = { withinPx };
      }
    }
    return snap;
  }
  // The scrollTop that keeps `snap` where it was, given the model AFTER the change (pure). the page rule first (rule b)
  // then the painted entry, then the divider; each falls back to the live terminal's distance below the viewport top (rule a)
  // when its row is gone. `restPx` (optional): the rest of a band already written -- the extent commit passes it, because a
  // skeleton band is taller than the model's totalRows (skeleton rows); callers that anchor BEFORE their render omit it.
  function anchoredScrollTop(c, snap, restPx) {
    const model = c && c._transcriptModel;
    const Pages = historyTranscriptPages();
    const rh = rowHeightOf(c);
    if (model && Pages && snap) {
      if (snap.page && model.rowCounts.has(snap.page.index) && snap.page.row < Math.min(snap.page.shown, model.rowCounts.get(snap.page.index))) {
        return Pages.rangeOfPage(model, snap.page.index).from * rh + snap.page.withinPx;
      }
      if (snap.painted && model.painted && model.painted.epoch === snap.painted.epoch) {
        const p = model.painted;
        if (Number.isSafeInteger(snap.painted.index) && snap.painted.index >= p.join && snap.painted.index < p.top) {
          return (Pages.paintedRange(model).from + Pages.paintedOffset(model, snap.painted.index)) * rh + snap.painted.withinPx;
        }
        if (Number.isSafeInteger(snap.painted.breakAt)) {
          const brk = Pages.paintedBreaks(model).find((b) => b.at === snap.painted.breakAt);
          // A break's own row sits immediately BEFORE the row at its `at`: paintedEntry's position `b.at - join + before`
          // equals paintedOffset(model, b.at) - 1 (history-transcript-pages.js:133-151).
          if (brk) return (Pages.paintedRange(model).from + Pages.paintedOffset(model, brk.at) - 1) * rh + snap.painted.withinPx;
        }
      }
      if (snap.divider) return Pages.dividerRow(model) * rh + snap.divider.withinPx;
      const rest = Number.isFinite(restPx) ? restPx : Pages.totalRows(model, { separator: true }) * rh - clipPx(c);
      return rest - snap.distancePx; // the live terminal's distance below the viewport top, measured to REST
    }
    return snap && Number(snap.top) > 0 ? Number(snap.top) : 0;
  }
  function applyAnchor(c, target) {
    const scroller = c && c.scrollEl;
    if (!scroller) return false;
    // The 0.01 px guard is the write-skip that was always here: a sub-pixel "move" is not a write at all.
    if (Math.abs((Number(scroller.scrollTop) || 0) - target) > 0.01) writeScrollTop(c, 'anchor', target);
    else if (c._hs) c._hs.lastTop = Number(scroller.scrollTop) || 0; // programmatic: never counted as travel
    return true;
  }

  // skeleton: the spacer itself carries a repeating dim `\u22ef` row tile, so every part of
  // it the resident window does not cover (the unloaded region above, an evicted page below)
  // already reads as skeleton rows -- never blank. The window's own opaque Terminal sits on top.
  function paintSkeletonTile(c) {
    const spacer = c && c.spacerEl;
    if (!spacer) return;
    const rh = rowHeightOf(c);
    const svg = "<svg xmlns='http://www.w3.org/2000/svg' width='24' height='" + rh + "'><text x='2' y='" + (rh * 0.78).toFixed(1)
      + "' font-family='monospace' font-size='" + (rh * 0.8).toFixed(1) + "' fill='#888' fill-opacity='0.55'>\u22ef</text></svg>";
    spacer.style.backgroundImage = 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '")';
    spacer.style.backgroundRepeat = 'repeat-y';
    spacer.style.backgroundSize = '24px ' + rh + 'px';
  }

  // Is any part of the viewport skeleton right now? Then the chip shows (unless a retry row
  // already says why), and skeletonMs accumulates the time it stayed that way.
  function syncSkeleton(c) {
    const state = c && c._hs;
    if (!state) return false;
    const H = spacerHeightOf(c);
    const top = Number(state.scroller.scrollTop) || 0;
    const bottom = Math.min(top + (Number(state.scroller.clientHeight) || 0), H);
    let visible;
    if (c._skeletonMount) visible = true; // nothing loaded yet: the band is skeleton by definition
    else if (bottom <= top) visible = false; // at rest: no band pixel is visible
    else {
      const win = c._winPx;
      visible = !win || top < win.top - 0.5 || bottom > win.bottom + 0.5;
    }
    const now = Date.now();
    if (visible && !c._skelSince) c._skelSince = now;
    if (!visible && c._skelSince) { c._skeletonMs = (Number(c._skeletonMs) || 0) + now - c._skelSince; c._skelSince = 0; }
    const live = c.getLive && c.getLive();
    const seam = historyAppSeam();
    const failed = !!(seam && seam.hasFailedPage && seam.hasFailedPage(c));
    const thv = viewportModule();
    if (typeof c._mountChipText === 'function' && live && live.container) {
      c._mountChipText(visible && !failed ? live.container : null, visible && !failed ? ((thv && thv.REFUSAL_CHIP_TEXT) || CHIP_TEXT_FALLBACK) : null, 'historyContinuousChip', '_continuousLoadingChipEl');
    }
    return visible;
  }
  // ms the band has shown skeleton rows this open (a finished episode + the one in progress).
  function skeletonMs(c) {
    return Math.round((Number(c && c._skeletonMs) || 0) + (c && c._skelSince ? Date.now() - c._skelSince : 0));
  }

  // one fetch decision per animation frame. Every non-resident page of the needed window
  // nearest the viewport first (ties go to the scroll direction), at most MAX_IN_FLIGHT at a
  // time; in-flight pages that left the window + 2 panes are aborted. A page's retry state
  // (history-app-seam.js) decides whether it may be asked for again.
  function runFetchAhead(c) {
    const model = c && c._transcriptModel;
    const seam = historyAppSeam();
    const Pages = historyTranscriptPages();
    if (!model || !seam || !Pages || !c.active || !c.scrollEl || model.rowCounts.size === 0) return 0;
    const live = liveRowsOf(c);
    const rh = rowHeightOf(c);
    const win = neededRowWindow(c);
    const scrollTop = Number(c.scrollEl.scrollTop) || 0;
    const wasUp = c._lastFetchTop === undefined ? true : scrollTop <= c._lastFetchTop;
    c._lastFetchTop = scrollTop;
    if (c._hs) syncSkeleton(c);
    // Residency follows the viewport even when nothing lands: a page the window left is dropped now.
    const evicted = Pages.evict(model, { topRow: win.topRow, bottomRow: win.bottomRow });
    for (const index of evicted) seam.abortTranscriptPage(c, index);
    if (evicted.length) c._renderTranscript();
    const keep = new Set(Pages.pagesForRows(model, win.topRow - 2 * live, win.bottomRow + 2 * live));
    for (const index of Array.from(c._transcriptAborters.keys())) if (!keep.has(index)) seam.abortTranscriptPage(c, index);
    seam.dropPageRetries(c, keep);
    const painted = c._paintedInFlight ? c._paintedInFlight.size : 0; // painted-rows requests share the slots
    let slots = MAX_IN_FLIGHT - c._transcriptAborters.size - painted;
    if (slots <= 0) return 0;
    const viewTop = scrollTop / rh;
    const viewBottom = viewTop + Math.max(1, (Number(c.scrollEl.clientHeight) || 0) / rh);
    const distance = (index) => {
      const r = Pages.rangeOfPage(model, index);
      if (!r) return Infinity;
      return r.to < viewTop ? viewTop - r.to : (r.from > viewBottom ? r.from - viewBottom : 0);
    };
    const want = Pages.pagesForRows(model, win.topRow, win.bottomRow)
      .filter((index) => !model.pages.has(index) && !c._transcriptAborters.has(index) && !seam.pageRetryPending(c, index))
      .sort((a, b) => (distance(a) - distance(b)) || (wasUp ? b - a : a - b));
    let started = 0;
    for (const index of want) {
      if (slots <= 0) break;
      const plan = seam.planPageFetch(c, index);
      if (!plan) continue;
      seam.clearFailedPage(c, index);
      seam.fetchTranscriptPage(c, index, plan.cursor, plan.direction, { attempt: 1, maxRows: plan.maxRows });
      slots -= 1; started += 1;
    }
    // the window lies above what the chain can serve (`pagesForRows` named only "virtual" indices past
    // `oldest + 1`, whose plan is null by construction; nothing landed, so no scroll event follows either --
    // the anchor holds the viewport's distance invariant). Advance the chain one page toward the window; each
    // landing schedules the next frame, and `planPageChain` answers null once reachedStart/_transcriptDone is set.
    if (started === 0 && slots > 0) {
      const oldest = Pages.oldestKnownIndex(model);
      const range = oldest === null ? null : Pages.rangeOfPage(model, oldest);
      const next = oldest === null ? null : oldest + 1;
      if (range && win.topRow < range.from && !model.pages.has(next) && !c._transcriptAborters.has(next) && !seam.pageRetryPending(c, next)) {
        const plan = seam.planPageFetch(c, next);
        if (plan) {
          seam.clearFailedPage(c, next);
          seam.fetchTranscriptPage(c, next, plan.cursor, plan.direction, { attempt: 1, maxRows: plan.maxRows });
          noteChainAdvance(c, { topRow: win.topRow, oldestPage: oldest, oldestFrom: range.from }); // the burst beacon; the advance itself is unchanged
          slots -= 1; started += 1;
        }
      }
    }
    return started + fetchPaintedHoles(c, win, viewTop, slots);
  }

  // painted-rows: the painted rows inside the needed window that are not resident (a delta too big to carry them inline
  // a state that arrived without rows), nearest the viewport first, at most PAINTED_FETCH_ROWS per request. Rows below the
  // store's floor are not holes (they can never be served). A fetch that stores rows calls commitPainted itself.
  function fetchPaintedHoles(c, win, viewTop, slots) {
    const model = c._transcriptModel;
    const Pages = historyTranscriptPages();
    const store = paintedStore();
    const p = model && model.painted;
    if (!p || !store || !Pages) return 0;
    const range = Pages.paintedRange(model);
    const lo = Math.max(0, win.topRow - range.from);
    const hi = Math.min(win.bottomRow, range.to) - range.from;
    if (hi < lo) return 0;
    const first = Pages.paintedEntry(model, lo);
    const last = Pages.paintedEntry(model, hi);
    const from = first.kind === 'row' ? first.index : first.at; // a break entry sits right before the row at its `at`
    const to = last.kind === 'row' ? last.index + 1 : last.at;
    if (to <= from) return 0;
    // Pin the rows the window needs before the store's trim can take them away; refreshed
    // every pass, also when no request slot is free (the reader may hold this span for a while).
    store.keep(c.sessionId, from, to);
    if (slots <= 0) return 0;
    const distance = (h) => { const row = range.from + Pages.paintedOffset(model, h.from); return row < viewTop ? viewTop - row : Math.max(0, row - viewTop); };
    const busy = (a, b) => { for (const r of (c._paintedInFlight || new Map()).values()) if (a < r.to && b > r.from) return true; return false; };
    let started = 0;
    for (const hole of store.holes(c.sessionId, from, to).sort((a, b) => distance(a) - distance(b))) {
      for (let at = hole.from; at < hole.from + hole.count && slots > 0; at += PAINTED_FETCH_ROWS) {
        const count = Math.min(PAINTED_FETCH_ROWS, hole.from + hole.count - at);
        if (busy(at, at + count)) continue;
        store.fetch(c, at, count);
        slots -= 1; started += 1;
      }
    }
    return started;
  }

  // called from every scroll event; the work happens once per animation frame, or after
  // FETCH_AHEAD_FALLBACK_MS when no frame fires. Whichever comes first runs the body once and cancels the other.
  const FETCH_KEYS = Object.freeze({ latch: '_hsFetchQueued', raf: '_hsFetchRaf', timer: '_hsFetchTimer' });
  const RENDER_KEYS = Object.freeze({ latch: '_renderScheduled', raf: '_renderRaf', timer: '_renderTimer' });
  /* deadline-exempt: progress fallback for a render whose requestAnimationFrame never fires (hidden/occluded/starved tab), not a recovery/activation deadline */
  const RENDER_FALLBACK_MS = 250;

  function cancelFrame(c, keys) {
    if (!c) return;
    if (c[keys.raf] != null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(c[keys.raf]);
    if (c[keys.timer] != null) clearTimeout(c[keys.timer]);
    c[keys.raf] = null;
    c[keys.timer] = null;
    c[keys.latch] = false;
  }

  // One latched callback per animation frame, or after fallbackMs when no frame fires; whichever comes first runs fn once and cancels the other.
  function scheduleFrame(c, keys, fn, fallbackMs) {
    if (!c || c[keys.latch]) return false;
    c[keys.latch] = true;
    const hasRaf = typeof requestAnimationFrame === 'function';
    const frame = function (byTimer) {
      if (!c[keys.latch]) return;
      cancelFrame(c, keys);
      fn(byTimer === true && hasRaf);
    };
    /* deadline-exempt: ~60fps scheduling for a non-browser host with no requestAnimationFrame, not a recovery/activation deadline */
    c[keys.timer] = setTimeout(function () { frame(true); }, hasRaf ? fallbackMs : 16);
    if (hasRaf) c[keys.raf] = requestAnimationFrame(frame);
    return true;
  }

  function cancelFetchAhead(c) { cancelFrame(c, FETCH_KEYS); }

  // called from every scroll event; the work happens once per animation frame, or after FETCH_AHEAD_FALLBACK_MS when no frame fires.
  // A timer win is reported through noteFrameFallback, the one once-per-entry diag shared with scheduleRender.
  function scheduleFetchAhead(c) {
    return scheduleFrame(c, FETCH_KEYS, function (byFallback) {
      if (byFallback) noteFrameFallback(c, 'fetch');
      if (c.active) runFetchAhead(c); // the overlay reader (enterAboveApp) has no `_hs` band and still pages; unmountScroller cancels both, and an exited reader is !active
    }, FETCH_AHEAD_FALLBACK_MS);
  }

  // The first timer win of EITHER progress scheduler per reader entry ('render' or 'fetch'); the event name stays
  // history-render-fallback for telemetry readers.
  function noteFrameFallback(c, scheduler) {
    if (c._renderFallbackReported || typeof c.sendDiag !== 'function') return;
    c._renderFallbackReported = true;
    const counts = c._transcriptModel && c._transcriptModel.rowCounts;
    let rows = 0;
    if (counts) for (const n of (counts instanceof Map ? counts.values() : Object.values(counts))) rows += Number(n) || 0;
    c.sendDiag({ waitedMs: scheduler === 'fetch' ? FETCH_AHEAD_FALLBACK_MS : RENDER_FALLBACK_MS, rows, scheduler }, 'history-render-fallback');
  }

  // Fetched rows that never paint look exactly like rows never fetched: the render must not depend on requestAnimationFrame alone.
  function scheduleRender(c) {
    return scheduleFrame(c, RENDER_KEYS, function (byFallback) {
      if (byFallback) noteFrameFallback(c, 'render');
      if (c.active) c.render();
      if (c._scrollLatency) c._scrollLatency.noteApplied(Date.now());
    }, RENDER_FALLBACK_MS);
  }

  function cancelRender(c) {
    cancelFrame(c, RENDER_KEYS);
    if (c) c._renderFallbackReported = false;
  }

  // `by` names how the reader closed for the exit beacon: 'scroll' (reached rest), 'key' (Escape/End, the default), 'typed'.
  function exitReader(c, by) {
    const seam = historyAppSeam();
    return seam ? seam.exitContinuous(c, by) : false;
  }

  // A keydown that is not navigation, while the reader is open: the live-terminal bytes it types, '' when it types nothing
  // (function keys, chords: the reader still closes, the next press reaches the terminal), null when it is not a keystroke at all
  // (a bare modifier, IME composition: ignored, the reader stays).
  const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);
  const TYPED_KEY_BYTES = { Enter: '\r', Backspace: '\x7f', Tab: '\t' };
  function typedKeyData(e) {
    const key = e && e.key;
    if (typeof key !== 'string' || MODIFIER_KEYS.has(key) || e.isComposing || key === 'Process' || key === 'Dead') return null;
    if (e.ctrlKey || e.metaKey || e.altKey) return '';
    if (key.length === 1) return key;
    return key === 'Tab' && e.shiftKey ? '' : (TYPED_KEY_BYTES[key] || '');
  }

  // Typing returns to live and the key is delivered, as in every terminal emulator: close the reader with `exit`, then hand the
  // bytes to the live xterm (`term.input` fires onData, so the key meets every normal input gate). The live pane is captured
  // BEFORE the exit. @returns {boolean} true when the event was a keystroke and is consumed.
  function leaveAndType(c, e, exit) {
    const data = typedKeyData(e);
    if (data === null) return false;
    const live = c.getLive && c.getLive();
    exit();
    e.preventDefault(); e.stopPropagation();
    if (data && live && live.term && typeof live.term.input === 'function') live.term.input(data, true);
    return true;
  }

  // keys while open. Escape/End exit; Home/PageUp/PageDown/ArrowUp/ArrowDown drive the
  // scroller; Cmd/Ctrl+C/A pass; any other keystroke closes the reader and types into the live
  // terminal; a bare modifier or composition is swallowed. Reaching the live terminal by
  // scrolling exits from the scroll listener.
  function handleKeydown(c, e) {
    if (!c || !c._hs) return false;
    if (e.key === 'Escape' || e.key === 'End') { exitReader(c); e.preventDefault(); return true; }
    if ((e.metaKey || e.ctrlKey) && (e.key === 'c' || e.key === 'a')) return false;
    const scroller = c.scrollEl;
    const page = Math.max(1, Number(scroller && scroller.clientHeight) || 1);
    const rh = rowHeightOf(c);
    if (e.key === 'Home') {
      e.preventDefault();
      writeScrollTop(c, 'home', 0); // the reader spells Home the same way it wrote it before (`scrollTo({top:0})` on a scroller whose scroll-behavior is the default `auto`)
      return true;
    }
    const by = { PageUp: -page, PageDown: page, ArrowUp: -rh, ArrowDown: rh }[e.key];
    if (by !== undefined) { e.preventDefault(); scrollByPx(c, by, 0); return true; }
    if (leaveAndType(c, e, () => exitReader(c, 'typed'))) return true;
    e.stopPropagation(); // a bare modifier or composition: swallowed, not counted, the reader stays
    return true;
  }

  // The colour the live terminal paints its background with (theme first, then the element's computed style): the band is
  // opaque in exactly that colour, so it can cover the live rows pulled up under it. '' when neither is readable.
  function terminalBackground(live, xterm) {
    const theme = live && live.term && live.term.options && live.term.options.theme;
    if (theme && typeof theme.background === 'string' && theme.background && theme.background !== 'transparent') return theme.background;
    const computed = typeof getComputedStyle === 'function' && xterm ? getComputedStyle(xterm).backgroundColor : '';
    return computed && computed !== 'transparent' && !/rgba\(.*,\s*0\)$/.test(computed) ? computed : '';
  }

  // Superseding the earlier down-only rule: the cut follows the live screen's
  // FIRST ROW. When its first RJ.RUN_ROWS rows change, the held raw page 0 is joined again against the current screen (findJoin,
  // never offset arithmetic) and lands via landSeamPage, reason 'follow'. Down (a lower cut): 'proven' or 'overlap', only with no
  // painted state -- the painted path owns rows that leave the screen. Up (a higher cut, the app re-showed rows the band holds, e.g.
  // a taller screen): 'proven' only. With painted state a join is asked only when the store says the screen now starts above the
  // painted join (same epoch, st.top < model.painted.join). A 'none' asks once for a fresh page 0; no timer, no retry.
  // @returns {boolean} true when a follow landed (a render ran).
  function followLive(c) {
    const seam = historyAppSeam();
    const store = paintedStore();
    const RJ = rowJoin();
    if (!seam || !store || !RJ || typeof seam.joinSeamPage !== 'function' || typeof seam.landSeamPage !== 'function' || typeof seam.currentLiveLines !== 'function') return false;
    if (typeof seam.followSeamWidth === 'function' && seam.followSeamWidth(c)) return true; // page 0 follows the live terminal's width first; its landing re-joins
    const cut = c._continuousCut;
    const model = c._transcriptModel;
    if (!cut || (cut.kind !== 'proven' && cut.kind !== 'overlap') || (cut.page || 0) !== 0) return false;          // only a landed, unpaged cut
    if (!c._seamRaw || !model || !model.pages.has(0) || c._transcriptAborters.has(0)) return false;                 // page 0 held, no page-0 request in flight
    const st = store.stateOf(c.sessionId);
    // with painted state, only a screen that now starts above the painted join (the store's own statement) is followed, and only up
    const shown = Boolean(st && model.painted && st.epoch === model.painted.epoch && st.top < model.painted.join);
    if (st && !shown) return false;
    const live = seam.currentLiveLines(c);
    const key = live.slice(0, RJ.RUN_ROWS).map((row) => RJ.hashRow(row)).join(':');                                 // only ask when the screen top moved
    if (key === c._followKey) return false;
    c._followKey = key;
    const joined = seam.joinSeamPage(c, c._seamRaw, live);                                                          // the same join, no offset arithmetic
    if (joined.join.kind === 'none') { if (typeof seam.refreshSeamPage === 'function') seam.refreshSeamPage(c); return false; } // past the held page's end -- ask once for a fresh page 0; its 'refresh' landing re-joins
    if (joined.cutPage !== 0) return false;
    const down = !st && (joined.join.kind === 'proven' || joined.join.kind === 'overlap') && joined.cutRow > cut.cut; // down only without painted state (as before)
    const up = joined.join.kind === 'proven' && joined.cutRow < cut.cut;                                            // up only on a proof on page 0
    if (!down && !up) return false;
    seam.landSeamPage(c, c._seamRaw, { reason: 'follow', joined });                                                 // lands like any page 0
    return true;
  }

  // painted-rows: the painted region changed (a frame's write callback, or a fetch stored rows). The model takes
  // the store's state; if the live terminal's top edge is inside the viewport (distance to rest < the pane) the distance to
  // rest is kept -- the live terminal does not move on screen, painted rows and the divider move up -- otherwise nothing in
  // view moves. Never at rest afterwards: reaching rest is the user's scroll. All in this one task.
  // @returns {boolean} true when the model or the drawn rows changed (a render ran).
  function commitPainted(c) {
    const state = c && c._hs;
    const model = c && c._transcriptModel;
    const store = paintedStore();
    if (!state || !c.active || !c._continuousSegment || !model || !store) return false;
    const seam = historyAppSeam();
    if (seam && typeof seam.rejoin === 'function' && seam.rejoin(c)) return true; // (first half): new rows may prove the join; a proof lands like a page 0
    if (followLive(c)) return true; // the screen's top moved -- the cut follows its first row (down, or up on a proof)
    const st = store.stateOf(c.sessionId);
    const old = model.painted;
    let next = null;
    let epochChanged = false;
    if (st) {
      if (old && old.epoch === st.epoch) {
        next = { epoch: old.epoch, join: Math.max(old.join, st.floor), top: st.top, pinned: st.pinned, revision: st.revision, breaks: st.breaks }; // rows below the floor can never be served: the region starts at the floor
      } else {
        // Another epoch renumbers the indexes (a rebase on join, a sealed stretch adopted, a load); the rows are still on the host. The region keeps its height,
        // its rows are holes until fetched, and the cut is proven again once they are resident.
        const held = old ? Math.max(0, old.top - old.join) : 0;
        next = { epoch: st.epoch, join: Math.max(st.floor, st.top - held), top: st.top, pinned: st.pinned, revision: st.revision, breaks: st.breaks };
        epochChanged = !!old;
      }
    }
    const sameBreaks = (a, b) => a.length === b.length && a.every((x, i) => x.at === b[i].at && x.reason === b[i].reason);
    const same = (!old && !next) || (old && next && old.epoch === next.epoch && old.join === next.join && old.top === next.top && old.pinned === next.pinned
      && old.revision === next.revision && sameBreaks(old.breaks || [], next.breaks)); // a revision or a changed breaks list is a change: the painted block is drawn again
    const arrived = Array.isArray(c._paintedSkeleton) && c._paintedSkeleton.some((index) => store.rowsOf(c.sessionId, index, index + 1)[0] !== undefined);
    if (same && !arrived) return false;
    const scroller = state.scroller;
    const dist = restOf(c) - (Number(scroller.scrollTop) || 0);
    const attached = dist < (Number(scroller.clientHeight) || 0);
    model.painted = next;
    if (epochChanged && seam) {
      if (typeof seam.epochChanged === 'function') seam.epochChanged(c, next);
      // The epoch that was just adopted unproved the cut, so the proof has to
      // be given the same chance in this same task -- else it would wait for the commit that refetching the new epoch's rows produces,
      // and a region holding no rows (old top == join) refetches nothing: no next commit comes and the divider stays "join not
      // proven · rows may repeat". A change that
      // unproves the join must re-join now. `rejoin` itself guards the once-per-epoch ask, so this is one
      // extra re-join on epoch commits only, and a proof lands like any page 0 (render and return, exactly as :971 does above).
      if (typeof seam.rejoin === 'function' && seam.rejoin(c)) { scheduleFetchAhead(c); return true; } // the new epoch's rows are still fetched
    }
    applyClip(c);
    c._renderTranscript();
    const rest = restOf(c);
    const target = attached ? rest - dist : (Number(scroller.scrollTop) || 0);
    const before = Number(scroller.scrollTop) || 0;
    applyAnchor(c, Math.max(0, Math.min(target, rest - 1)));
    if ((Number(scroller.scrollTop) || 0) !== before) c._renderTranscript(); // the painted rows the window needs are known only once the anchor has moved scrollTop
    if ((c._paintedSkeleton && c._paintedSkeleton.length) || epochChanged) scheduleFetchAhead(c);
    return true;
  }

  // mount synchronously on the wheel tick that opens the reader. `prefetched` is an
  // ALREADY CUT page body ({ rows, olderCursor, reachedStart }) or null (skeleton). Returns
  // { H0, rows0, skeleton } or null when the live pane has no scroller/.xterm to mount on.
  function mountScroller(c, live, opts) {
    if (!hasDom || !c || !live || !live.container) return null;
    if (c._hs) return null;
    const container = live.container;
    const scroller = container.querySelector('.ctm-term-scroller');
    const xterm = scroller && scroller.querySelector('.xterm');
    if (!scroller || !xterm) return null;
    const Pages = historyTranscriptPages();
    const prefetched = (opts && opts.prefetched) || null;
    const state = {
      scroller, xterm, spacer: null,
      saved: { flex: xterm.style.flex, height: xterm.style.height, marginTop: xterm.style.marginTop },
      onScroll: null, onKey: null, lastTop: 0,
      input: { wheelPx: 0, wheelAt: 0, held: 0, releasedAt: 0, listeners: [] }, // the input budget's own state
      hold: false, // a restore the band clamped; the next extent commit lands the kept row
      mountMinPx: Infinity, // the smallest band height written before state.snap existed
    };
    c._hs = state;
    installInputBudget(c, state); // the gesture listeners the classifier reads (removed in unmountScroller)
    c._skeletonMs = 0; c._skelSince = 0; c._travelPx = 0; c._winPx = null; c._lastFetchTop = undefined; c._seamRefreshes = 0; // counters, per open
    c._bigScrollDiag = null; c._chainAdvanceAt = []; c._chainAdvanceBurstSent = false; // the two beacons' state is per open
    state.mountedAt = Date.now(); // sinceMountMs places a jump in the open's own timeline
    c._seamBehindStep = 0; // the transcript-behind retry ladder, per open
    try {
      const viewportModuleRef = viewportModule();
      if (viewportModuleRef && typeof viewportModuleRef._ensureStyle === 'function') viewportModuleRef._ensureStyle();
      if (typeof c._syncAffordanceChip === 'function') c._syncAffordanceChip(null);
      xterm.style.flex = 'none';
      xterm.style.height = '100%';
      const spacer = document.createElement('div');
      spacer.className = 'ctm-history-spacer';
      spacer.tabIndex = -1;
      spacer.dataset.sessionId = c.sessionId;
      spacer.style.cssText = 'flex:none;order:-1;position:relative;z-index:1;overflow:hidden;width:100%;outline:none;height:0px'; // z-index + an opaque background: the band covers the live rows pulled up under it (the clip)
      const backdrop = terminalBackground(live, xterm);
      if (backdrop) spacer.style.backgroundColor = backdrop;
      const win = document.createElement('div');
      win.className = 'ctm-history-window';
      spacer.appendChild(win);
      scroller.appendChild(spacer);
      state.spacer = spacer;
      c.el = spacer; c.scrollEl = scroller; c.spacerEl = spacer; c.windowEl = win;
      c._buildHistoryTerm(live);
      paintSkeletonTile(c);
      applyClip(c);

      const rh = rowHeightOf(c);
      const pane = Number(scroller.clientHeight) || 0;
      const liveRows = Math.max(1, Number(live.term && live.term.rows) || 1);
      let rows0;
      let skeleton = true;
      if (prefetched && Array.isArray(prefetched.rows) && Pages) { // a cut can leave 0 rows: still the real page
        Pages.insertPage(c._transcriptModel, 0, prefetched);
        if (!prefetched.olderCursor || prefetched.reachedStart === true) c._transcriptDone = true;
        c._skeletonRows = 0;
        rows0 = Pages.totalRows(c._transcriptModel, { separator: true });
        skeleton = false;
      } else {
        c._skeletonRows = liveRows;
        rows0 = liveRows + 1;
      }
      c._skeletonMount = skeleton;
      const mountPx = Math.max(rows0 * rh, pane);
      spacer.style.height = mountPx + 'px';
      if (!state.snap) state.mountMinPx = Math.min(state.mountMinPx, mountPx); // the mount's own first layout is a clamp floor
      c._renderTranscript(); // real rows write their own exact height; skeleton keeps H0
      const H0 = spacerHeightOf(c);
      const distance = Math.max(1, Math.min(Math.abs(Number(opts && opts.deltaYPx) || 0), pane));
      scroller.scrollTop = Math.max(0, restOf(c) - distance);
      state.lastTop = Number(scroller.scrollTop) || 0;
      if (Pages && Pages.paintedCount(c._transcriptModel) > 0) c._renderTranscript(); // the painted rows the window needs are known only now that the scroll position is (the first render saw scrollTop 0)
      state.snap = captureAnchor(c); // (a): the mount's own settle is the first snapshot every later commit measures from

      state.onScroll = function onReaderScroll() {
        const top = Number(scroller.scrollTop) || 0;
        const prevLastTop = state.lastTop; // read before any branch overwrites it: measures the move from here
        c._travelPx = (Number(c._travelPx) || 0) + Math.abs(top - state.lastTop); // travelPx
        // Every instrumented write sets lastTop itself, so a movement past one pane here is one none of
        // them made: the browser moved the scroller (wheel, focus, CSS anchoring, a reflow).
        noteBigScrollIfPane(c, 'native', state.lastTop, top, top);
        // a movement past one pane that the input budget cannot account for is a LAYOUT MOVE -- the scroll range shrank
        // for a layout read and the browser clamped scrollTop. It is the browser's, never the reader's position: it is
        // corrected and settles nothing (no snapshot refresh, no exit check, no syncSkeleton, no _onScroll). The
        // `native` entry above stays, so the move remains visible in telemetry.
        const move = top - prevLastTop;
        const pane = Number(scroller.clientHeight) || 0;
        if (Math.abs(move) > pane && Math.abs(move) > inputBudgetPx(state, Date.now()) + pane) {
          state.lastTop = top;
          restoreAfterLayoutMove(c, prevLastTop, top);
          return;
        }
        // a HELD reader is not settled by the scroll event its own restore write dispatches -- writeScrollTop records the
        // position that write landed on as lastTop, so this event reports move 0 and the accepted path below would clear the
        // hold, re-capture the snapshot at the clamped position and run the exit check, undoing the restore on a scroller whose
        // box is still short. Nothing moved here, so nothing settles: the kept row stays the reader's position until the next
        // extent commit lands it (setSpacerHeightAnchored), which is the only thing that may clear the hold.
        if (state.hold && Math.abs(move) <= TARGET_EPSILON_PX) { state.lastTop = top; return; }
        state.input.wheelPx = Math.max(0, state.input.wheelPx - Math.abs(move)); // an accepted move consumes the budget
        state.hold = false; // the user took over
        state.lastTop = top;
        state.snap = captureAnchor(c); // (d): a native move settles, but only while the reader is still mounted
        if (isAtRest(c)) { exitReader(c, 'scroll'); return; } // the only scroll-driven exit
        syncSkeleton(c);
        if (typeof c._onScroll === 'function') c._onScroll();
      };
      scroller.addEventListener('scroll', state.onScroll);
      state.onKey = function onReaderKey(e) { handleKeydown(c, e); };
      scroller.addEventListener('keydown', state.onKey, true);
      // Part of the reader's own
      // chrome lives in the pane container ABOVE the scroll surface, not in it -- the transient affordance/boundary
      // chip band (`.ctm-history-affordance-chip`, an in-flow `order:-1` band the label floats over) and, on the
      // continuous reader, the pinned prompt header itself, which is deliberately pointer-transparent "so wheel,
      // selection and mousedown reach the reader under it". While that band is up the surface starts one band-height
      // below the container's top, so a wheel over the header's own row lands on the plain container, which owns no
      // scroller: the strip is dead and the reader does not move. The reader owns the whole pane while it is mounted,
      // so any wheel that reached
      // the container instead of the surface is the reader's -- apply the same delta a native wheel would have.
      state.container = container;
      state.onChromeWheel = function onReaderChromeWheel(e) {

        if (!e || e.defaultPrevented) return; // the unified scrollbar's own track listener has already scrolled the reader
        if (scroller.contains(e.target)) return; // inside the surface: its native scroll (or the band's own listeners) owns it
        scrollByPx(c, e.deltaY, e.deltaMode);
        e.preventDefault();
      };
      container.addEventListener('wheel', state.onChromeWheel, { passive: false });
      if (typeof ResizeObserver === 'function') {
        c.ro = new ResizeObserver(function onReaderResize() {
          if (!c._hs || !c.term) return;
          const historyWindowCore = (typeof globalThis !== 'undefined' && globalThis.HistoryWindowCore) || null;
          const liveNow = c.getLive && c.getLive();
          if (!historyWindowCore || !liveNow || !liveNow.term) return;
          const oldHeight = c.rowHeight;
          const next = historyWindowCore.remeasureHistoryTerminal({ term: c.term, liveTerm: liveNow.term, oldHeight, oldTop: scroller.scrollTop });
          if (next.rowHeight === oldHeight) return; // pane resize alone never moves the band
          c.rowHeight = next.rowHeight;
          paintSkeletonTile(c);
          applyClip(c); // the pinned rows are a count of rows: their px follow the row height
          c._renderTranscript();
          writeScrollTop(c, 'remeasure', next.scrollTop);
        });
        c.ro.observe(scroller);
      }
      syncSkeleton(c);
      { const wire = typeof globalThis !== 'undefined' ? globalThis.SeamSelectionWire : null; if (wire && typeof wire.attach === 'function') wire.attach(c); } // the reader is up, so CTM owns the drag in it from here on
      return { H0, rows0, skeleton };
    } catch (err) {
      unmountScroller(c, { reason: 'mount-failed' });
      throw err;
    }
  }

  // remove the spacer, restore `.xterm`, scrollTop = 0. Never removes `.xterm` and never
  // disposes the history Terminal (Controller.exit() does that right after).
  function unmountScroller(c) {
    const state = c && c._hs;
    if (!state) return false;
    { const wire = typeof globalThis !== 'undefined' ? globalThis.SeamSelectionWire : null; if (wire && typeof wire.detach === 'function') wire.detach(c); } // first, while the DOM is still there -- the overlay and its listeners go, and both services are re-enabled
    flushBigScroll(c); // a jump right before a park/exit is not lost; the episode's timer is cleared here, never left pending
    if (c._skelSince) { c._skeletonMs = (Number(c._skeletonMs) || 0) + Date.now() - c._skelSince; c._skelSince = 0; } // kept on `c` for the exit beacon
    c._hs = null;
    cancelFetchAhead(c);
    const seam = historyAppSeam();
    if (seam && typeof seam.resetSeamFollow === 'function') seam.resetSeamFollow(c); // the behind-retry timer
    c._skeletonMount = false;
    c._skeletonRows = 0;
    c._winPx = null;
    if (state.onScroll) state.scroller.removeEventListener('scroll', state.onScroll);
    if (state.onKey) state.scroller.removeEventListener('keydown', state.onKey, true);
    if (state.onChromeWheel && state.container) state.container.removeEventListener('wheel', state.onChromeWheel);
    removeInputBudget(state); // the gesture listeners go with the reader, with the same options they were added with
    if (c.ro) { try { c.ro.disconnect(); } catch { /* expected: observer teardown on a node already gone */ } c.ro = null; }
    if (typeof c._mountChipText === 'function') c._mountChipText(null, null, 'historyContinuousChip', '_continuousLoadingChipEl');
    { const header = typeof globalThis !== 'undefined' ? globalThis.HistoryPromptHeader : null; if (header && typeof header.unmount === 'function') header.unmount(c); } // the header goes with the reader (call-time lookup: it loads after this file)
    if (state.spacer && state.spacer.parentNode) state.spacer.parentNode.removeChild(state.spacer);
    state.xterm.style.flex = state.saved.flex;
    state.xterm.style.height = state.saved.height;
    state.xterm.style.marginTop = state.saved.marginTop; // the closed pane is pixel-identical to one that never opened the reader
    state.scroller.scrollTop = 0;
    c.el = null; c.scrollEl = null; c.spacerEl = null; c.windowEl = null;
    return true;
  }

  return Object.freeze({
    ensureTermScroller, mountScroller, unmountScroller, isMounted, isMountedFor, isAtRest, clipPx, restOf, applyClip, commitPainted, followLive,
    setSpacerHeightAnchored, scrollByPx, neededRowWindow, scheduleFetchAhead, scheduleRender, cancelRender, scheduleFrame, cancelFrame, RENDER_FALLBACK_MS, runFetchAhead, liveWheelVeto,
    noteBigScroll, chainAdvancesWithin, // Scroll-write beacons: the park/resume path and the tests call these
    handleKeydown, typedKeyData, leaveAndType, captureAnchor, anchoredScrollTop, applyAnchor, refreshLiveRows, syncSkeleton, skeletonMs, REST_EPSILON, MAX_IN_FLIGHT,
  });
});
