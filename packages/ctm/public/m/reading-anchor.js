//@provides: CTMReadingAnchor
//
// On the phone, rotating portrait -> landscape kept `scrollTop` numerically while the
// transcript re-wrapped, so the top visible turn jumped several turns away. Nothing ran on the
// resize that could have kept the position:
// app.js:14484-14487 only writes the keyboard inset and the layout mode, and the row+px repaint anchor
// (app.js captureScrollAnchor/restoreScrollAnchor) is only called from renderUnifiedTimeline, which a
// pure reflow never reaches.
//
// This module keeps the READING POSITION as content, never as pixels:
//
//   { rowAttr, rowKey, blockIndex, blockFraction, atBottom }
//
// and restores it from ONE trigger: a ResizeObserver on `#detail-messages` that fires whenever the
// scroller's client box changes. Rotation, the keyboard, Safari's collapsing toolbars and split
// view all arrive as that one event, which is why there is no `orientationchange`, no
// `visualViewport` and no `matchMedia` listener here.
//
//   * The anchor descends INTO the row (a block index + the fraction into that block), so a tall
//     turn that re-wraps to a different height still keeps the same paragraph on screen.
//   * A scroll that the size change caused is never captured: the module compares the scroller's
//     live size to the recorded size at the moment of the scroll event.
//   * Capture is cheap and continuous: once per animation frame after a `scroll`, and once in the
//     frame after a childList mutation of the scroller (a live repaint — app.js has already restored
//     its own anchor, and we adopt the result). No `scrollHeight` arithmetic.
//   * Restore is a single relative write, `scrollTop += delta`.
//   * `atBottom` uses the existing 72 px rule (app.js isNearTimelineBottom), evaluated at capture
//     time, so a reader at the live bottom stays there across any resize.
//   * While a finger is down the restore is deferred to `touchend` + one frame.
//   * A session or timeline-mode change drops the stored anchor.
//
// No app.js lines: this is a self-installing module, exactly like public/m/scroll-nav.js. It carries
// no timers (no setTimeout/setInterval) — requestAnimationFrame, ResizeObserver, MutationObserver and
// event listeners only. `overflow-anchor: none` on the scroller (app.css:1648) stays: native
// scroll-anchoring is suppressed on exactly this width/height change.
//
// Dual-mode exactly like public/m/scroll-nav.js and public/m/send-outcome.js: a browser global
// (`root.CTMReadingAnchor`) for the phone shell and `module.exports` for the node unit tests
// (tests/phone-reading-anchor.test.js). The pure core (CONSTANTS / pickAnchor / restoreDelta) reads
// and writes no DOM; it takes plain rects so node:test can drive it.

(function attachReadingAnchor(root) {
  'use strict';

  // One frozen constants object; every number the rules name lives here and nowhere else.
  const CONSTANTS = Object.freeze({
    // == app.js:613-614 TIMELINE_SCROLL_ANCHOR_SELECTOR (pinned equal by tests/phone-reading-anchor.test.js).
    ROW_SELECTOR: '.prompt-turn[data-mobile-turn-key], .review-msg[data-mobile-message-key], '
      + '.message-row[data-mobile-message-key], .live-tail-row[data-mobile-turn-key], '
      + '.terminal-tail-panel[data-mobile-turn-key]',
    // The identity attributes a row may carry, in precedence order.
    ROW_ATTRS: Object.freeze(['data-mobile-turn-key', 'data-mobile-message-key']),
    // The deepest block at the content edge. Ordered so the LAST match in document order wins
    // (a `.msg-body` is usually followed, in document order, by its own `p`).
    BLOCK_SELECTOR: 'p, li, pre, blockquote, h1, h2, h3, h4, h5, h6, table, tr, .msg-body, .prompt-text',
    // The same number as app.js isNearTimelineBottom (app.js:8687-8690).
    END_ZONE_PX: 72,
    // How many rows the bisection may step over — a not-laid-out row between two laid-out ones
    // (the probe and the predecessor check both walk over the walk's own skips, and both give up
    // at this bound) and how far the forward scan from the bisection point may go. A run longer than
    // this is pathological, and the plain linear pass is then the correct (and bounded) answer.
    ROW_SKIP_SCAN_LIMIT: 4,
  });

  // ---------------------------------------------------------------------------------------------
  // Pure core (no DOM reads or writes)
  // ---------------------------------------------------------------------------------------------

  function clamp01(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    if (n < 0) return 0;
    if (n > 1) return 1;
    return n;
  }

  function finite(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  /**
   * The index of the block at the content edge — the last block in document order whose top is at
   * or above `contentTop` and whose bottom is below it (the deepest block, as in the CSS spec's anchor
   * selection). `-1` when no block straddles the edge; the row itself is then the block.
   */
  function blockAtEdge(blocks, contentTop) {
    let found = -1;
    for (let i = 0; i < blocks.length; i += 1) {
      const b = blocks[i];
      if (!b) continue;
      if (b.top <= contentTop && b.bottom > contentTop) found = i;
    }
    return found;
  }

  /**
   * Pick the reading anchor from the scroller's current geometry.
   * @param {{contentTop:number, rows:Array<{attr:string,key:string,top:number,bottom:number,blocks:Array<{top:number,bottom:number}>}>, metrics:{scrollTop:number,scrollHeight:number,clientHeight:number}}} input
   * @returns {{rowAttr:string,rowKey:string,blockIndex:number,blockFraction:number,atBottom:boolean}|null}
   *   A row anchor when a row straddles the content edge; a row-less `atBottom` anchor when the
   *   reader is at the live end of a scrollable transcript; `null` otherwise (an empty or
   *   fully-collapsed transcript, or trailing space above the end zone).
   */
  function pickAnchor(input) {
    const { contentTop, rows, metrics } = input || {};
    const list = Array.isArray(rows) ? rows : [];
    const m = metrics || {};
    const scrollTop = finite(m.scrollTop, 0);
    const scrollHeight = finite(m.scrollHeight, 0);
    const clientHeight = finite(m.clientHeight, 0);
    // Evaluated at capture time (before any resize), so a height change cannot flip it.
    const atBottom = (scrollHeight - scrollTop - clientHeight) < CONSTANTS.END_ZONE_PX;
    const edge = finite(contentTop, 0);
    for (const row of list) {
      if (!row || !row.key) continue;
      const top = finite(row.top, NaN);
      const bottom = finite(row.bottom, NaN);
      if (!Number.isFinite(top) || !Number.isFinite(bottom)) continue;
      // The first row whose bottom is below the scroller's content top.
      if (!(bottom > edge)) continue;
      const blocks = Array.isArray(row.blocks) ? row.blocks : [];
      const blockIndex = blockAtEdge(blocks, edge);
      const block = blockIndex >= 0 ? blocks[blockIndex] : null;
      const blockTop = block ? finite(block.top, top) : top;
      const blockBottom = block ? finite(block.bottom, bottom) : bottom;
      const blockHeight = blockBottom - blockTop;
      return {
        rowAttr: String(row.attr || ''),
        rowKey: String(row.key),
        blockIndex,
        blockFraction: blockHeight > 0 ? clamp01((edge - blockTop) / blockHeight) : 0,
        atBottom,
      };
    }
    // Fallback: at the live bottom no row need straddle the content edge at all — a phone
    // transcript carries trailing padding below its last row, so the reader can be exactly at the end
    // with every row already above it. The anchor is then "stay at the bottom", and it needs no row:
    // restoreDelta honours atBottom before it looks at one. Guarded on a scroller that can actually
    // scroll — with no travel there is no position to keep, so an empty transcript still yields null.
    if (atBottom && scrollHeight > clientHeight) {
      return { rowAttr: '', rowKey: '', blockIndex: -1, blockFraction: 0, atBottom: true };
    }
    return null;
  }

  /**
   * The single relative write that re-seats the anchor after layout.
   * @param {{anchor:object|null, contentTop:number, row:{top:number,bottom:number,blocks:Array<{top:number,bottom:number}>}|null, metrics:{scrollTop:number,scrollHeight:number,clientHeight:number}}} input
   * @returns {number|null} the delta to add to `scrollTop`, or `null` when there is nothing to do
   *   (no anchor, or the anchor row is gone — the next repaint's own anchor then governs).
   */
  function restoreDelta(input) {
    const { anchor, contentTop, row, metrics } = input || {};
    if (!anchor) return null;
    const m = metrics || {};
    const scrollTop = finite(m.scrollTop, 0);
    const scrollHeight = finite(m.scrollHeight, 0);
    // A reader at the live bottom stays at the bottom. `scrollTop += (scrollHeight - scrollTop)`
    // is "set scrollTop = scrollHeight", clamped by the browser, as one relative write.
    if (anchor.atBottom) return scrollHeight - scrollTop;
    if (!row) return null;
    const blocks = Array.isArray(row.blocks) ? row.blocks : [];
    const idx = Number.isInteger(anchor.blockIndex) ? anchor.blockIndex : -1;
    const block = idx >= 0 && idx < blocks.length ? blocks[idx] : null;
    const top = block ? finite(block.top, NaN) : finite(row.top, NaN);
    const bottom = block ? finite(block.bottom, NaN) : finite(row.bottom, NaN);
    if (!Number.isFinite(top) || !Number.isFinite(bottom)) return null;
    const height = bottom - top;
    const target = top + clamp01(anchor.blockFraction) * (Number.isFinite(height) ? height : 0);
    return target - finite(contentTop, 0);
  }

  // ---------------------------------------------------------------------------------------------
  // DOM shell
  // ---------------------------------------------------------------------------------------------

  const controllers = new WeakMap();

  function escapeAttrValue(value, win) {
    if (win && win.CSS && typeof win.CSS.escape === 'function') return win.CSS.escape(value);
    return String(value).replace(/["\\]/g, (ch) => '\\' + ch);
  }

  function blocksOf(node, BLOCK_SELECTOR) {
    const out = [];
    if (!node || typeof node.querySelectorAll !== 'function') return out;
    for (const blockNode of node.querySelectorAll(BLOCK_SELECTOR)) {
      const r = blockNode.getBoundingClientRect();
      out.push({ top: r.top, bottom: r.bottom, height: r.height });
    }
    return out;
  }

  /** The row identity a node carries: the first ROW_ATTRS attribute with a value, or null. */
  function identityOf(node) {
    for (const candidate of CONSTANTS.ROW_ATTRS) {
      const value = typeof node.getAttribute === 'function' ? node.getAttribute(candidate) : null;
      if (value) return { attr: candidate, key: value };
    }
    return null;
  }

  /**
   * Bind the reading anchor to one scroller. Returns `{ detach, anchor, size, __stats }`.
   */
  function attach(scroller, options) {
    if (!scroller) return null;
    const opts = options || {};
    const doc = opts.doc || scroller.ownerDocument || root.document;
    const win = opts.win || (doc && doc.defaultView) || root;
    if (controllers.has(scroller)) return controllers.get(scroller);

    // `rowRectsRead` and `blockRowsMeasured` are the capture-cost witnesses the render spec and the unit
    // file pin: a capture reads a logarithmic number of row rects and walks the blocks of exactly one row.
    // Nothing in the product reads them.
    const stats = { captures: 0, restores: 0, deferred: 0, rowRectsRead: 0, blockRowsMeasured: 0 };

    let anchor = null;          // the stored reading anchor
    let lastSize = null;        // { width, height } the anchor was captured/last restored at
    let lastContext = null;     // { session, mode } — reset signal
    let touching = false;       // a finger is down
    let pendingRestore = false; // A resize arrived while the finger was down
    // The finger scrolled and no capture has read that position yet. The scroll path ignores a
    // scroll while the finger is down, and the ResizeObserver callback can arrive after `touchend` —
    // restoring then would write the pre-drag anchor back over the reader's own scroll.
    let touchScrolled = false;
    let scrollFrame = null;     // rAF handle for the coalesced scroll capture
    let mutationFrame = null;   // rAF handle for the post-repaint capture

    function sizeOf() {
      return { width: scroller.clientWidth, height: scroller.clientHeight };
    }

    function sameSize(a, b) {
      return !!a && !!b && a.width === b.width && a.height === b.height;
    }

    function scheduleFrame(fn) {
      if (typeof win.requestAnimationFrame === 'function') return win.requestAnimationFrame(fn);
      // No rAF in this realm (should not happen in a browser): run inline rather than install a timer.
      fn();
      return null;
    }

    /** The scroller's content-box top in viewport coordinates (scrollerRect.top + border + padding). */
    function contentTopOf() {
      const sr = scroller.getBoundingClientRect();
      let borderTop = 0;
      let padTop = 0;
      try {
        const cs = win.getComputedStyle(scroller);
        borderTop = parseFloat(cs.borderTopWidth) || 0;
        padTop = parseFloat(cs.paddingTop) || 0;
      } catch (_e) { /* expected: computed style may be unavailable in a test realm */ }
      return sr.top + borderTop + padTop;
    }

    function metricsOf() {
      return {
        scrollTop: scroller.scrollTop,
        scrollHeight: scroller.scrollHeight,
        clientHeight: scroller.clientHeight,
      };
    }

    function contextOf() {
      const session = typeof win.__ctmMobileActiveSessionId === 'function'
        ? win.__ctmMobileActiveSessionId()
        : null;
      const mode = scroller.dataset ? (scroller.dataset.timelineMode || null) : null;
      return { session, mode };
    }

    function contextChanged(ctx) {
      return !!lastContext && (lastContext.session !== ctx.session || lastContext.mode !== ctx.mode);
    }

    /** Read the current position into the anchor. */
    function capture() {
      const ctx = contextOf();
      if (contextChanged(ctx)) anchor = null; // A session/mode change starts fresh
      lastContext = ctx;
      const contentTop = contentTopOf();
      // Find the anchor row — the first row in document order whose bottom is below the content top —
      // measuring exactly one row's blocks, whatever the transcript's length or how deep the reader is.
      // Rows sit in document order with non-decreasing bottoms (a flow layout does not overlap), so
      // "first row below the edge" is a monotone predicate over the laid-out rows: the search bisects for it in
      // O(log n) rects instead of reading one rect per row above the edge (404 of them at 85 % of a
      // 480-row transcript). The bisection is safe on a list where it is NOT monotone: a not-laid-out row
      // between two visible ones answers through its nearest laid-out successor (edgeVerdict), the
      // result is verified against its predecessor (precedingCrosses), and anything still unproven falls
      // back to linearWalk() — the same walk the bisection replaces, so the chosen row is the walk's row
      // on every input, and the fallback costs at most one linear pass on a pathological layout.
      const nodes = scroller.querySelectorAll(CONSTANTS.ROW_SELECTOR);
      const count = nodes.length;
      const rectAt = (index) => {
        stats.rowRectsRead += 1;
        return nodes[index].getBoundingClientRect();
      };
      const rowAt = (index, id, rect) => ({ attr: id.attr, key: id.key, node: nodes[index], rect, index });
      // Is the content edge inside the row at `index` (or above the row's bottom)? A row that is not
      // laid out cannot answer: a display:none `.prompt-turn.session-update-turn` (app.css:1922, emitted
      // by session-update-runs.js for every run row after the first) reports the zero rect from between
      // two visible siblings, and app.js stamps a turn key on it all the same. The probe walks forward to
      // the nearest laid-out row — bounded — so the bisection sees the sequence the walk sees, which is
      // what makes its predicate monotone. `known: false` means the probe ran out of bound.
      function edgeVerdict(index) {
        for (let i = index, steps = 0; i < count && steps <= CONSTANTS.ROW_SKIP_SCAN_LIMIT; i += 1, steps += 1) {
          const rect = rectAt(i);
          if (rect.height <= 0) continue;
          return { known: true, crosses: rect.bottom > contentTop };
        }
        return { known: false, crosses: false };
      }
      /** The walk itself: the first row with an identity that is laid out and reaches past the edge. */
      function linearWalk() {
        for (let index = 0; index < count; index += 1) {
          const id = identityOf(nodes[index]);
          if (!id) continue; // nothing to anchor to; costs no rect
          const rect = rectAt(index);
          if (rect.height <= 0 || !(rect.bottom > contentTop)) continue;
          return rowAt(index, id, rect);
        }
        return null;
      }
      /** The bisection point, cleared of the rows the walk skips without reading a rect. */
      function scanFrom(start) {
        for (let index = start, scanned = 0; index < count && scanned <= CONSTANTS.ROW_SKIP_SCAN_LIMIT; index += 1) {
          const id = identityOf(nodes[index]);
          if (!id) continue;
          const rect = rectAt(index);
          scanned += 1;
          if (rect.height <= 0 || !(rect.bottom > contentTop)) continue;
          return rowAt(index, id, rect);
        }
        return null;
      }
      /**
       * The row the bisection found is only the walk's row if the row before it — skipping the
       * rows the walk skips, bounded — is at or above the edge. A layout the predicate cannot order
       * (a hidden row between two visible ones, a transform, a detached subtree) can put the bisection
       * past the answer; that is what this check catches, and it is why the walk's result is the one
       * that is returned.
       */
      function precedingCrosses(index) {
        for (let i = index - 1, steps = 0; i >= 0; i -= 1) {
          if (steps > CONSTANTS.ROW_SKIP_SCAN_LIMIT) return { known: false, crosses: true };
          if (!identityOf(nodes[i])) continue;
          const rect = rectAt(i);
          steps += 1;
          if (rect.height <= 0) continue;
          return { known: true, crosses: rect.bottom > contentTop };
        }
        return { known: true, crosses: false }; // nothing before it: it is the walk's row
      }
      let candidate = null;
      let lo = 0;
      let hi = count - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const verdict = edgeVerdict(mid);
        if (!verdict.known) { candidate = null; break; } // cannot decide -> the walk below
        if (verdict.crosses) {
          candidate = mid;
          hi = mid - 1;
        } else {
          lo = mid + 1;
        }
      }
      let chosen = candidate === null ? null : scanFrom(candidate);
      if (chosen) {
        const before = precedingCrosses(chosen.index);
        if (!before.known || before.crosses) chosen = null; // unverified, or not the first: walk
      }
      if (!chosen) chosen = linearWalk();
      const rows = [];
      if (chosen) {
        stats.blockRowsMeasured += 1;
        rows.push({
          attr: chosen.attr,
          key: chosen.key,
          top: chosen.rect.top,
          bottom: chosen.rect.bottom,
          blocks: blocksOf(chosen.node, CONSTANTS.BLOCK_SELECTOR),
        });
      }
      const next = pickAnchor({ contentTop, rows, metrics: metricsOf() });
      // Keep a good anchor: a read that finds no measurable row (mid-repaint, trailing space above the
      // end zone) is not a reading position, so it must not overwrite the one we hold. Only a
      // session/mode change (resolved above) clears it.
      if (next) anchor = next;
      lastSize = sizeOf();
      touchScrolled = false; // the finger's scroll is captured; a later restore is a restore again
      stats.captures += 1;
      return anchor;
    }

    /** Re-seat the anchor after a box change, as one relative write. */
    function restore() {
      // Record the new size whatever happens, so a resize is not re-processed on every callback.
      lastSize = sizeOf();
      if (!anchor) return null;
      const ctx = contextOf();
      if (contextChanged(ctx)) { anchor = null; lastContext = ctx; return null; }
      lastContext = ctx;
      const contentTop = contentTopOf();
      let row = null;
      if (anchor.rowAttr && anchor.rowKey) {
        const selector = '[' + anchor.rowAttr + '="' + escapeAttrValue(anchor.rowKey, win) + '"]';
        const node = scroller.querySelector(selector);
        if (node && node.isConnected !== false) {
          const rect = node.getBoundingClientRect();
          row = {
            top: rect.top,
            bottom: rect.bottom,
            blocks: blocksOf(node, CONSTANTS.BLOCK_SELECTOR),
          };
        }
      }
      const delta = restoreDelta({ anchor, contentTop, row, metrics: metricsOf() });
      if (typeof delta === 'number' && Number.isFinite(delta)) {
        // One relative write. A zero delta writes nothing meaningful and fires no scroll event.
        if (delta !== 0) scroller.scrollTop += delta;
        stats.restores += 1;
      }
      return delta;
    }

    function runRestore() {
      if (touching) { pendingRestore = true; stats.deferred += 1; return; }
      // The finger's scroll has not been captured yet. It happens when the observer's callback lands
      // after `touchend` and before the capture that end scheduled — restoring here would write the
      // pre-drag anchor over the reader's own scroll. Adopt what is on screen instead.
      if (touchScrolled) { pendingRestore = false; capture(); return; }
      restore();
    }

    // The ONE trigger. Fires after layout and before paint for every cause — rotation, keyboard,
    // toolbars, split view — and only when the scroller's client box actually changed.
    function onResize() {
      const size = sizeOf();
      if (sameSize(size, lastSize)) return;
      runRestore();
    }

    // A scroll caused by a size change is never captured; restore instead (the clamp can land
    // before the ResizeObserver callback). Never while a finger is down — the finger's scroll is
    // remembered and the position is captured once the finger lifts.
    function onScroll() {
      if (touching) { touchScrolled = true; return; }
      if (scrollFrame != null) return;
      scrollFrame = scheduleFrame(() => {
        scrollFrame = null;
        if (touching) { touchScrolled = true; return; }
        if (!sameSize(sizeOf(), lastSize)) { runRestore(); return; }
        capture();
      });
    }

    // A live repaint replaces the scroller's children; app.js has already restored its own
    // anchor synchronously, so adopt the result in the next frame (or restore, if the box changed).
    function onMutations(mutations) {
      let childChanged = false;
      for (const mutation of mutations) {
        if (mutation.type === 'childList' && (mutation.addedNodes.length || mutation.removedNodes.length)) {
          childChanged = true;
          break;
        }
      }
      if (!childChanged) return;
      if (mutationFrame != null) return;
      mutationFrame = scheduleFrame(() => {
        mutationFrame = null;
        if (touching) return;
        if (!sameSize(sizeOf(), lastSize)) { runRestore(); return; }
        capture();
      });
    }

    // While a finger is down the restore waits, so the module never fights a reader.
    function onTouchStart() { touching = true; }

    // A resize that lands under the finger, or right after it, is the reader's own
    // position. No capture ran while the finger was down (the scroll path ignores those scrolls), so the
    // anchor still holds the row the finger started on — restoring it would undo the drag. Adopt what is
    // on screen instead: capture() re-reads the position and records the new box, nothing is written
    // back. Both signals schedule it: a restore deferred by the finger, and a finger scroll with no
    // capture yet (which also covers a resize that arrives after `touchend`, via runRestore).
    function onTouchEnd() {
      touching = false;
      if (!pendingRestore && !touchScrolled) return;
      pendingRestore = false;
      scheduleFrame(() => {
        if (touching) return;
        capture();
      });
    }

    const ResizeObserverCtor = win.ResizeObserver
      || (typeof ResizeObserver !== 'undefined' ? ResizeObserver : null);
    let resizeObserver = null;
    if (typeof ResizeObserverCtor === 'function') {
      resizeObserver = new ResizeObserverCtor(onResize);
      try {
        // Exactly one observer, observing the border box (the platform default is content-box).
        // An engine that rejects the options object falls back to that default box — still the same
        // single observer and the same single callback, just a box that ignores the border.
        resizeObserver.observe(scroller, { box: 'border-box' });
      } catch (_e) {
        resizeObserver.observe(scroller);
      }
    }

    const MutationObserverCtor = win.MutationObserver
      || (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
    let mutationObserver = null;
    if (typeof MutationObserverCtor === 'function') {
      mutationObserver = new MutationObserverCtor(onMutations);
      mutationObserver.observe(scroller, { childList: true });
    }

    scroller.addEventListener('scroll', onScroll, { passive: true });
    scroller.addEventListener('touchstart', onTouchStart, { passive: true });
    scroller.addEventListener('touchend', onTouchEnd, { passive: true });
    scroller.addEventListener('touchcancel', onTouchEnd, { passive: true });

    function detach() {
      if (resizeObserver) resizeObserver.disconnect();
      if (mutationObserver) mutationObserver.disconnect();
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('touchstart', onTouchStart);
      scroller.removeEventListener('touchend', onTouchEnd);
      scroller.removeEventListener('touchcancel', onTouchEnd);
      scrollFrame = null;
      mutationFrame = null;
      touching = false;
      pendingRestore = false;
      touchScrolled = false;
      anchor = null;
      lastSize = null;
      lastContext = null;
      controllers.delete(scroller);
    }

    const controller = {
      detach,
      capture,
      restore,
      anchor: () => (anchor ? { ...anchor } : null),
      size: () => sizeOf(),
      __stats: stats,
    };
    controllers.set(scroller, controller);
    // Prime the anchor from the settled layout (idempotent; a no-op on a hidden/empty transcript).
    capture();
    return controller;
  }

  /** Self-install on the phone transcript. Idempotent. */
  function install(win, doc) {
    const w = win || root;
    const d = doc || w.document;
    if (!d || typeof d.getElementById !== 'function') return null;
    const scroller = d.getElementById('detail-messages');
    if (!scroller) return null;
    return attach(scroller, { win: w, doc: d });
  }

  const api = Object.freeze({
    CONSTANTS, pickAnchor, restoreDelta, attach, install,
  });
  root.CTMReadingAnchor = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => { install(window, document); }, { once: true });
    } else {
      install(window, document);
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
