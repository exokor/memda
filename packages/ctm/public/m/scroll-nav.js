//@provides: CTMScrollNav
//
// Jump controls for the phone transcript reader.
//
// The phone transcript is a NESTED scroller (`#detail-messages`, app.css:1643) whose every child is
// replaced on each live repaint (renderUnifiedTimeline -> replaceTimelineHtml). This module therefore
// lives OUTSIDE the scroller, appended to the composer, and writes `scrollTop` only inside a
// tap handler. It shows at most ONE pair of jump buttons at a time:
//
//   * the up pair  — Top + Prev after the reader travels up, away from the top;
//   * the down pair — Next + Latest after the reader travels down, away from the bottom, or while new
//     output arrived and the reader is away from the bottom (Latest stays visible and counted).
//
// It implements the steps (`prev`/`next` move to the nearest prompt / tall-row boundary, resolved
// by row KEY so a repaint mid-jump still lands on the same row) and keeps the reader on the card after
// a Show less tap (whose Show less button is sticky — public/m/app.css).
//
// Dual-mode exactly like public/m/send-outcome.js: a browser global for the phone shell and
// `module.exports` for the node unit tests (tests/phone-scroll-nav.test.js). The pure core
// (CONSTANTS / initialState / decide / pickStep) reads and writes no DOM.

(function attachScrollNav(root) {
  'use strict';

  // One frozen constants object; every number the rules name lives here and nowhere else.
  const CONSTANTS = Object.freeze({
    MIN_SCREENS: 2,               // no control below 2 screens of content
    INTENT_PX: 48,                // reader travel (one way) before a pair may show
    FAR_SCREENS: 1,               // how far from the pair's end the reader must be
    END_ZONE_PX: 72,              // the same number as app.js isNearTimelineBottom
    IDLE_HIDE_MS: 2500,           // hide the pair this long after the last scroll event
    GESTURE_WINDOW_MS: 1000,      // a scroll this soon after a gesture is the reader's, not a repaint
    JUMP_SMOOTH_MAX_SCREENS: 3,   // longer jumps move instantly to one screen short, then smooth
    JUMP_SETTLE_MS: 1500,         // a jump is "in flight" until scrollend or this long
    TALL_CARD_SCREENS: 1,         // a row taller than the window is a step boundary
    STEP_MARGIN_PX: 8,            // breathing room above a landed row, and the step dead band
    UNREAD_CAP: 99,               // the label caps at "99+"
  });

  // ---------------------------------------------------------------------------------------------
  // Pure core
  // ---------------------------------------------------------------------------------------------

  function num(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  /** The empty state. Also the reset a session change / timeline-mode change applies. */
  function initialState() {
    return {
      dir: null,          // 'up' | 'down' | null — the direction the reader last committed to
      travel: 0,          // px travelled in `dir` since the last direction change
      opposite: 0,        // px travelled against `dir` since (the tolerance accumulator)
      lastTop: 0,         // scrollTop at the previous sample (a repaint re-bases this)
      lastScrollAt: 0,    // ms of the last reader scroll event (drives the idle hide)
      pair: null,         // the pair currently shown: 'up' | 'down' | null
      unread: 0,          // identity keys that appeared below the row seen when the reader left
      newOutput: false,   // scrollHeight grew with no new key (a live reply streaming)
      away: false,        // the reader is above the bottom (bottomGap >= END_ZONE_PX)
    };
  }

  function latestLabelFor(unread, newOutput) {
    if (unread > 0) return unread > CONSTANTS.UNREAD_CAP ? `${CONSTANTS.UNREAD_CAP}+` : `${unread} new`;
    if (newOutput) return 'New output';
    return ''; // '' -> the caller's plain down label (attach's downLabel(mode))
  }

  /**
   * The unread key-diff, pure. `prevKeys` is the identity-key set the reader had already seen when
   * they left the bottom; `anchorKey` is the last keyed row seen then; `orderedCurrentKeys` is the keyed
   * rows in DOCUMENT ORDER now.
   *
   * Rows that sit AFTER the anchor add to unread; rows PREPENDED before it ("Load earlier messages")
   * never count. The anchor's own key never counts. A missing anchor (the row was removed by a repaint)
   * makes `startIdx` 0, i.e. every not-yet-seen key counts — the caller decides whether that is a real
   * session change (it resets on session/mode instead, see applyContext).
   *
   * Duplicate keys (annotateMobileMessageKeys stamps a key on a row AND its `.msg-text`/`.message-body`
   * children) count once. Returns the newly seen keys in document order plus the current last key, so a
   * caller can also detect a trailing row that changed without adding a key.
   */
  function countNewKeys(prevKeys, anchorKey, orderedCurrentKeys) {
    const seen = prevKeys instanceof Set ? prevKeys : new Set(prevKeys || []);
    const keys = (orderedCurrentKeys || []).filter(Boolean);
    let startIdx = 0;
    if (anchorKey != null) {
      const idx = keys.indexOf(anchorKey);
      startIdx = idx >= 0 ? idx + 1 : 0;
    }
    const added = [];
    const counted = new Set();
    for (let i = startIdx; i < keys.length; i += 1) {
      const key = keys[i];
      if (seen.has(key) || counted.has(key)) continue;
      counted.add(key);
      added.push(key);
    }
    return { added, lastKey: keys.length ? keys[keys.length - 1] : null };
  }

  /**
   * The session/mode reset, pure. `prev` / `current` are `{ session, mode }` snapshots; a change to
   * either discards the whole state (the count, the pair, the away snapshot). `attach()`'s
   * maybeResetContext() calls exactly this, so the unit tests drive the real reset, not a copy of it.
   */
  function applyContext(state, prev, current) {
    const before = prev || {};
    const after = current || {};
    if (before.session !== after.session || before.mode !== after.mode) return initialState();
    return state;
  }

  /**
   * The ONE decision function. Pure — it never touches the DOM and never mutates `state` or
   * `sample`; it returns the next state plus the view to paint.
   *
   *   sample = { scrollTop, scrollHeight, clientHeight, now, userInput, kind }
   *            kind: 'scroll' | 'repaint' | 'idle' | 'tap'
   *
   * Rules: below MIN_SCREENS nothing shows; direction + travel + distance, with an idle hide, an
   * end-zone hide and an opposite-travel hide; the away flag + Latest persistence; a repaint is not
   * reader travel, and a scroll with no gesture is not travel; the up pair also hides near the top
   * and within END_ZONE_PX of the bottom, where the last line would sit under the cluster.
   */
  function decide(state, sample) {
    const c = CONSTANTS;
    const s = { ...initialState(), ...(state || {}) };
    const src = sample || {};
    const scrollTop = num(src.scrollTop, 0);
    const scrollHeight = num(src.scrollHeight, 0);
    const clientHeight = num(src.clientHeight, 0);
    const now = num(src.now, 0);
    const kind = src.kind || 'scroll';
    const userInput = !!src.userInput;

    const bottomGap = Math.max(0, scrollHeight - scrollTop - clientHeight);
    // A hidden/hostless scroller reports clientHeight 0 — treat it as "nothing to navigate".
    const short = clientHeight <= 0 || scrollHeight < c.MIN_SCREENS * clientHeight;

    if (kind === 'repaint') {
      // renderUnifiedTimeline has already applied its stick/anchor restore; re-base so the
      // restore's own write is never counted as reader travel, and let the unread update stand.
      s.lastTop = scrollTop;
      s.travel = 0;
      s.opposite = 0;
    } else if (kind === 'scroll') {
      if (!userInput) {
        // No touch/wheel/key gesture preceded this scroll — an anchor restore or a programmatic
        // move. Update the end-zone checks only; never count it as travel.
        s.lastTop = scrollTop;
      } else {
        const delta = scrollTop - s.lastTop;
        s.lastTop = scrollTop;
        if (delta !== 0) {
          s.lastScrollAt = now;
          const dir = delta > 0 ? 'down' : 'up';
          if (s.dir === dir) {
            s.travel += Math.abs(delta);
            s.opposite = 0;
          } else {
            // A movement against the committed direction (or the very first movement). The pair only
            // flips once the opposite travel reaches INTENT_PX; until then it stays.
            s.opposite += Math.abs(delta);
            if (s.dir === null || s.opposite >= c.INTENT_PX) {
              s.dir = dir;
              s.travel = s.opposite;
              s.opposite = 0;
              s.pair = null; // (c) the other way hides the standing pair
            }
          }
        }
      }
    } else {
      // 'idle' and 'tap' carry no movement; a tap restarts the idle timer.
      s.lastTop = scrollTop;
      if (kind === 'tap') s.lastScrollAt = now;
    }

    // Away from the bottom (the snapshot of keys is the caller's job — see attach()).
    s.away = !short && bottomGap >= c.END_ZONE_PX;
    // Reaching the bottom clears the count (both reset when bottomGap < END_ZONE_PX).
    if (!s.away) {
      s.unread = 0;
      s.newOutput = false;
    }

    // ---- hide rules -------------------------------------------------------------
    if (short) s.pair = null;
    if (s.lastScrollAt > 0 && now - s.lastScrollAt >= c.IDLE_HIDE_MS) s.pair = null; // (a)
    if (s.pair === 'up' && scrollTop < c.END_ZONE_PX) s.pair = null;                  // (b) Top/Prev
    // The up pair also hides within END_ZONE_PX of the BOTTOM — the last line would sit
    // under the cluster. (b) only covered the top end; this is its bottom-end mirror.
    if (s.pair === 'up' && bottomGap < c.END_ZONE_PX) s.pair = null;
    if (s.pair === 'down' && bottomGap < c.END_ZONE_PX) s.pair = null;                // (b) Next/Latest

    // ---- show rule (scroll only) ---------------------------------------------------------
    // Only reader travel ever SHOWS a pair (a repaint must neither show nor hide one).
    if (kind === 'scroll' && userInput && s.pair === null && s.travel >= c.INTENT_PX) {
      if (s.dir === 'up' && scrollTop >= c.FAR_SCREENS * clientHeight && scrollTop >= c.END_ZONE_PX
        && bottomGap >= c.END_ZONE_PX) {
        s.pair = 'up';
      } else if (s.dir === 'down' && bottomGap >= c.FAR_SCREENS * clientHeight && bottomGap >= c.END_ZONE_PX) {
        s.pair = 'down';
      }
    }

    // While new output is unread the Latest button stays, regardless of direction and idle, and
    // it replaces the up pair ("At most one pair at a time").
    const showLatest = !short && (s.unread > 0 || s.newOutput);
    // The unread rule must NOT write its forced pair into the persisted state. If it did, the NEXT
    // decide() (a repaint, an idle tick, a programmatic scroll) would read the forced 'down' back as
    // `s.pair` and wrongly re-allow Next — a forced pair must never read back as the reader's own.
    // `s.pair` is the READER's pair only: set by the show rule, cleared by the hide rules and by
    // context resets. The unread rule keeps "at most one pair at a time" by clearing a standing up pair, nothing more.
    if (showLatest && s.pair === 'up') s.pair = null;

    return {
      state: s,
      view: {
        // The VIEW's pair is the unread rule's display (`down` while Latest shows), kept separate
        // from the reader's persisted `s.pair` so Next can follow reader travel alone.
        pair: showLatest ? 'down' : s.pair,
        showLatest,
        latestLabel: latestLabelFor(s.unread, s.newOutput),
        // Next is a travel aid, never a passenger of the Latest flag. Only a down pair
        // the reader's own travel earned (and the idle rule did not clear) allows Next; a down pair that
        // exists only because unread output arrived shows Latest alone.
        nextAllowed: s.pair === 'down',
      },
    };
  }

  /**
   * The step targets a boundary list offers, in document order, as `{ target, edge, boundary }`.
   *
   * `boundaries` is `[{ top, bottom, kind: 'prompt'|'tall' }]` in scroller CONTENT coordinates, in
   * document order. A prompt contributes its TOP edge only (target `top − STEP_MARGIN_PX`); a tall
   * row contributes BOTH edges — its top edge, and its bottom edge (target `bottom − clientHeight`) so
   * that a Next step out of the middle of a long card lands with the card's bottom at the viewport
   * bottom. Every target is clamped to >= 0: a boundary never sends the reader above the content.
   */
  function stepCandidates(boundaries, clientHeight) {
    const ch = num(clientHeight, 0);
    const margin = CONSTANTS.STEP_MARGIN_PX;
    const out = [];
    for (const boundary of boundaries || []) {
      if (!boundary) continue;
      const top = num(boundary.top, 0);
      out.push({ target: Math.max(0, top - margin), edge: 'top', boundary });
      if (boundary.kind === 'tall') {
        out.push({ target: Math.max(0, num(boundary.bottom, top) - ch), edge: 'bottom', boundary });
      }
    }
    return out;
  }

  /**
   * The nearest boundary in `direction` ('prev' | 'next'), or null when there is none.
   *
   * Prev takes the nearest candidate more than STEP_MARGIN_PX ABOVE the current position; Next the
   * nearest more than STEP_MARGIN_PX BELOW it. The 8 px dead band is what stops a step from re-landing
   * on the boundary the reader is already sitting on (a step must always make progress). Ties keep
   * document order.
   */
  function pickBoundary(boundaries, scrollTop, clientHeight, direction) {
    const st = num(scrollTop, 0);
    const up = direction === 'prev';
    const band = CONSTANTS.STEP_MARGIN_PX;
    let best = null;
    for (const candidate of stepCandidates(boundaries, clientHeight)) {
      const delta = candidate.target - st;
      if (up ? delta >= -band : delta <= band) continue;
      if (best === null || (up ? candidate.target > best.target : candidate.target < best.target)) {
        best = candidate;
      }
    }
    return best;
  }

  /**
   * Given the boundary rows' geometry (scroller content coordinates, document order), pick the
   * step target for `direction` ('prev' | 'next'), or null when there is none. Pure — no DOM.
   */
  function pickStep(boundaries, scrollTop, clientHeight, direction) {
    const hit = pickBoundary(boundaries, scrollTop, clientHeight, direction);
    return hit === null ? null : hit.target;
  }

  // ---------------------------------------------------------------------------------------------
  // DOM
  // ---------------------------------------------------------------------------------------------

  const controllers = new WeakMap(); // scroller -> controller (attach is idempotent per scroller)

  const CLUSTER_CLASS = 'scroll-nav';
  const BTN_CLASS = 'scroll-nav-btn';
  const MARKUP = [
    `<div class="${CLUSTER_CLASS}" data-scroll-nav-pair="" aria-label="Jump within the conversation">`,
    `<button type="button" class="${BTN_CLASS}" data-scroll-nav="top" hidden><span aria-hidden="true">⤒</span> Top</button>`,
    `<button type="button" class="${BTN_CLASS}" data-scroll-nav="prev" hidden><span aria-hidden="true">⌃</span> Prev</button>`,
    `<button type="button" class="${BTN_CLASS}" data-scroll-nav="next" hidden><span aria-hidden="true">⌄</span> Next</button>`,
    `<button type="button" class="${BTN_CLASS}" data-scroll-nav="latest" hidden aria-live="polite"><span aria-hidden="true">⤓</span> <span class="scroll-nav-label">Latest</span></button>`,
    '</div>',
  ].join('');

  function prefersReducedMotion(win) {
    try {
      return !!(win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (_err) {
      return false; // expected: matchMedia capability probe
    }
  }

  function resolveHost(value, fallback) {
    const resolved = typeof value === 'function' ? value() : value;
    return resolved || fallback;
  }

  // ---------------------------------------------------------------------------------------------
  // The "away from the bottom" tracker — the unread key-diff's DOM walk. Every walk is bounded by
  // the trailing rows added since the snapshot, never the whole transcript; `stats` records what
  // the LAST walk visited. Module-scope factory: attach() stays under its own function-size budget.
  // ---------------------------------------------------------------------------------------------
  function createAwayTracker(ctx) {
    const { scroller, opts, stats } = ctx;
    let away = null; // { keys:Set, anchorKey, lastKey, lastHeight, scrollHeight } — the snapshot

    /**
     * The LAST keyed row of the scroller, found by a reverse walk (last-child-first) that stops
     * at the first keyed element — the same outermost row `scanTrailingKeys()`' `lastEl` settles on and
     * the same one the old forward scan left in `lastEl`. Returns `{ key, el, visited }`; `visited` is
     * the number of elements examined (a repaint-free bound for `__stats.awayVisited`).
     */
    function lastKeyedRow() {
      let visited = 0;
      let row = null;
      let key = null;
      const find = (node) => {
        for (let child = node.lastElementChild; child; child = child.previousElementSibling) {
          if (find(child)) return true;
        }
        visited += 1;
        const k = opts.keyOf ? opts.keyOf(node) : null;
        if (!k) return false;
        // The first keyed element met is the deepest-last (its `.msg-text`/`.message-body`). Walk out to
        // the outermost element carrying THAT key — the row itself, matching the forward scan.
        let outer = node;
        while (outer.parentElement && outer.parentElement !== scroller
          && (opts.keyOf ? opts.keyOf(outer.parentElement) : null) === k) {
          outer = outer.parentElement;
          visited += 1;
        }
        key = k;
        row = outer;
        return true;
      };
      find(scroller);
      return { key, el: row, visited };
    }

    function capture() {
      // Never `querySelectorAll` over the whole transcript on the scroll path. Walk BACKWARDS
      // from the end (last-child-first) and stop at the first keyed row — that row is the anchor, and
      // its height is the "New output" baseline. The walk visits only the trailing rows, so the
      // cost is bounded by them, not by the transcript (proved by `stats.awayVisited`).
      const found = lastKeyedRow();
      stats.awayVisited = found.visited;
      // The seen-set is seeded with the anchor alone: countNewKeys() only ever inspects keys that sit
      // AFTER the anchor (scanTrailingKeys stops there), so the earlier keys are never needed.
      away = {
        keys: new Set(found.key != null ? [found.key] : []),
        anchorKey: found.key,
        lastKey: found.key,
        lastHeight: found.el ? found.el.offsetHeight : 0,
        scrollHeight: scroller.scrollHeight,
      };
    }

    function clear() {
      away = null;
    }

    /**
     * While away, walk the scroller's DOM BACKWARDS from the end, collecting the distinct keyed rows
     * that sit after the stored anchor, and stop the moment the anchor's own key is reached. Rows prepended
     * before the anchor are never visited, so "Load earlier messages" cannot count. The walk is
     * proportional to the rows added since the last repaint, not to the whole transcript — the storm test
     * reads `stats.keyedVisited` to prove it. The first keyed element seen (deepest-last) names the current
     * last row, whose height growth is the "New output" signal.
     */
    function scanTrailingKeys(anchorKey) {
      const keysAfter = [];
      const walked = new Set();
      let lastKey = null;
      let lastEl = null;
      let stop = false;
      const visit = (node) => {
        for (let child = node.lastElementChild; child && !stop; child = child.previousElementSibling) visit(child);
        if (stop) return;
        const key = opts.keyOf ? opts.keyOf(node) : null;
        if (!key) return;
        // The deepest-last element carrying the last key (its text child, matching capture()).
        if (lastKey === null) { lastKey = key; lastEl = node; }
        else if (key === lastKey) lastEl = node;
        if (walked.has(key)) return;
        if (key === anchorKey) { stop = true; return; }
        walked.add(key);
        keysAfter.push(key);
      };
      visit(scroller);
      keysAfter.reverse();
      return {
        keysAfter,
        lastKey,
        lastHeight: lastEl ? lastEl.offsetHeight : 0,
        visited: walked.size + (lastKey === null ? 0 : 1),
      };
    }

    // Keys that appeared AFTER the row seen when the reader left the bottom add to unread; keys
    // prepended by "Load earlier messages" are before that row and never count. scrollHeight growth with
    // no new key at the bottom (a live reply streaming) sets newOutput instead — a row inserted at the TOP
    // (page controls) must not light it (item 6). `state` is the caller's live state object (attach()
    // reassigns it, so it is passed per call, not captured).
    function update(state) {
      if (!away) return;
      const bottomGap = Math.max(0, scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight);
      if (bottomGap < CONSTANTS.END_ZONE_PX) return; // (a) near the bottom: nothing to count, no scan
      const scan = scanTrailingKeys(away.anchorKey);
      stats.keyedVisited += scan.visited;
      const { added } = countNewKeys(away.keys, null, scan.keysAfter);
      for (const key of added) away.keys.add(key);
      if (added.length > 0) state.unread += added.length;
      // Item 6: only a change or growth of the LAST keyed row is new output — never arbitrary scrollHeight
      // growth (the page-controls row inserted at the top would otherwise light a phantom pill).
      if (added.length === 0 && scan.lastKey != null && away.lastKey != null) {
        const lastChanged = scan.lastKey !== away.lastKey;
        const lastGrew = scan.lastHeight > (away.lastHeight || 0);
        if (lastChanged || lastGrew) state.newOutput = true;
      }
      if (scan.lastKey != null) {
        away.anchorKey = scan.lastKey;
        away.lastKey = scan.lastKey;
        away.lastHeight = scan.lastHeight;
      }
      away.scrollHeight = scroller.scrollHeight;
    }

    return { capture, clear, hasAway: () => away !== null, update };
  }

  // ---------------------------------------------------------------------------------------------
  // Step boundaries. The FULL walk (`list()`) runs only on a Prev/Next tap and once per
  // pair-appearance — NEVER on a repaint and never on the scroll path. A repaint owes only the
  // DOWN pair's bounded next-check (`refreshBounded()`), which walks back from the scroller's last row
  // and stops at the first boundary. Boundaries are resolved from the DOM every time and never held: a
  // repaint replaces every child, and every target is re-found by row KEY. Module-scope factory (not a
  // closure inside attach) to keep attach() itself under the function-size budget.
  // ---------------------------------------------------------------------------------------------
  function createStepper(ctx) {
    const { scroller, opts, mode, jumpTo, stats } = ctx;
    let steps = { up: false, down: false }; // is there a step boundary above / below?
    let full = true;                        // a FULL walk is owed: a tap, or a pair appearing
    let bounded = false;                    // only the DOWN pair's bounded next-check is owed

    /** Every layout read the stepper makes is counted, so a repaint's cost is observable. */
    function rectRead(node) {
      stats.stepRects += 1;
      return node.getBoundingClientRect();
    }

    /** The viewport offset of `el`'s top relative to the scroller's own top, in content coordinates. */
    function contentTopOf(el, scrollerRect) {
      const sr = scrollerRect || rectRead(scroller);
      return rectRead(el).top - sr.top - scroller.clientTop + scroller.scrollTop;
    }

    /**
     * A row is "outer" when no ancestor between it and the scroller is also a row: annotateMobileMessageKeys
     * stamps the same key on a row AND its `.msg-text`/`.message-body` children, so only the outermost
     * element per row may contribute a boundary (and only it may be searched for by key).
     */
    function isOuterRow(el) {
      const sel = opts.rowSelector;
      if (!sel) return true;
      for (let node = el.parentElement; node && node !== scroller; node = node.parentElement) {
        if (typeof node.matches === 'function' && node.matches(sel)) return false;
      }
      return true;
    }

    /** The outermost keyed row with this identity key — the one node lookup a repaint survives. */
    function findRowByKey(key) {
      if (key == null || !opts.rowSelector || typeof opts.keyOf !== 'function') return null;
      for (const el of scroller.querySelectorAll(opts.rowSelector)) {
        if (isOuterRow(el) && opts.keyOf(el) === key) return el;
      }
      return null;
    }

    /**
     * The boundary list, in document order, in content coordinates:
     *   * every prompt's top (By prompt: `.prompt-turn`; Full log: the caller's prompt selector;
     *     document mode has none), and
     *   * the top AND bottom of every row taller than TALL_CARD_SCREENS × clientHeight.
     * A row that is both a prompt and tall contributes ONE entry, of kind 'tall' (its top is covered by
     * the tall top edge), so no target is offered twice. Each entry carries its row's identity key so
     * the caller can re-resolve the target after a repaint.
     */
    function list() {
      const sr = rectRead(scroller);
      const ch = scroller.clientHeight;
      const tallOver = CONSTANTS.TALL_CARD_SCREENS * ch;
      const rowSel = opts.rowSelector || '';
      const promptSel = typeof opts.promptSelector === 'function' ? opts.promptSelector(mode()) : '';
      const kinds = new Map();
      if (rowSel) {
        for (const el of scroller.querySelectorAll(rowSel)) {
          if (!isOuterRow(el)) continue;
          if (rectRead(el).height <= tallOver) continue;
          kinds.set(el, 'tall');
        }
      }
      if (promptSel) {
        for (const el of scroller.querySelectorAll(promptSel)) {
          if (!kinds.has(el)) kinds.set(el, 'prompt');
        }
      }
      if (kinds.size === 0) return [];
      const union = rowSel && promptSel ? `${rowSel}, ${promptSel}` : (rowSel || promptSel);
      const out = [];
      for (const el of scroller.querySelectorAll(union)) {
        const kind = kinds.get(el);
        if (!kind) continue;
        const rect = rectRead(el);
        const top = rect.top - sr.top - scroller.clientTop + scroller.scrollTop;
        out.push({
          top,
          bottom: top + rect.height,
          kind,
          key: typeof opts.keyOf === 'function' ? opts.keyOf(el) : null,
        });
      }
      return out;
    }

    /**
     * The LAST step boundary in document order, found with a BOUNDED reverse walk from the
     * scroller's final row — never `querySelectorAll` over the transcript. The walk stops at the first
     * row that is a prompt (its top is a boundary) or taller than the window (its top AND bottom are);
     * anything above it cannot be the boundary "below" we are asking about. Two counted rect reads at
     * most (the scroller, then that one row), whatever the transcript holds.
     */
    function lastBoundaryRow() {
      const sr = rectRead(scroller);
      const ch = scroller.clientHeight;
      const tallOver = CONSTANTS.TALL_CARD_SCREENS * ch;
      const rowSel = opts.rowSelector || '';
      const promptSel = typeof opts.promptSelector === 'function' ? opts.promptSelector(mode()) : '';
      if (!rowSel && !promptSel) return null;
      const matches = (el, sel) => !!(sel && typeof el.matches === 'function' && el.matches(sel));
      let found = null;
      const visit = (node) => {
        if (found) return;
        const promptHit = matches(node, promptSel);
        const rowHit = matches(node, rowSel);
        if (promptHit || rowHit) {
          // A row's own child (its `.msg-text` carries the same key) holds no nested boundary row.
          if (!isOuterRow(node)) return;
          const rect = rectRead(node);
          const kind = (rowHit && rect.height > tallOver) ? 'tall' : (promptHit ? 'prompt' : null);
          if (kind) {
            const top = rect.top - sr.top - scroller.clientTop + scroller.scrollTop;
            found = { top, bottom: top + rect.height, kind, key: typeof opts.keyOf === 'function' ? opts.keyOf(node) : null };
          }
          return;
        }
        for (let child = node.lastElementChild; child; child = child.previousElementSibling) {
          visit(child);
          if (found) return;
        }
      };
      visit(scroller);
      return found;
    }

    /** The FULL walk — a Prev/Next tap, or the moment a pair appears. Clears both latches. */
    function refresh() {
      const boundaries = list();
      const st = scroller.scrollTop;
      const ch = scroller.clientHeight;
      steps = {
        up: pickBoundary(boundaries, st, ch, 'prev') != null,
        down: pickBoundary(boundaries, st, ch, 'next') != null,
      };
      full = false;
      bounded = false;
    }

    /**
     * After a repaint, keep the cached Prev answer (the rows above are unchanged) and only ask
     * whether Next still has a boundary below. Appended rows can bring one in; the answer comes from the
     * bounded walk, so a repaint never costs a per-row scan. No boundary row at all → keep the cache.
     */
    function refreshBounded() {
      bounded = false;
      const last = lastBoundaryRow();
      if (last) steps = { ...steps, down: pickBoundary([last], scroller.scrollTop, scroller.clientHeight, 'next') != null };
    }

    /**
     * A Prev/Next tap — resolve the nearest boundary, remember WHICH row it belongs to, then jump.
     * Returns false (and clears that button's flag, so paint() hides it) when there is no boundary in
     * that direction: a tap with nowhere to go hides the button and moves nothing.
     */
    function jump(direction) {
      const boundaries = list();
      const hit = pickBoundary(boundaries, scroller.scrollTop, scroller.clientHeight, direction);
      if (!hit) {
        steps = { ...steps, [direction === 'prev' ? 'up' : 'down']: false };
        full = false;
        bounded = false;
        return false;
      }
      jumpTo('step', { key: hit.boundary ? hit.boundary.key : null, edge: hit.edge });
      return true;
    }

    // `contentTopOf` is shared with attach()'s landing re-check (resolveJumpTarget re-resolves a step's
    // row by key and needs the same viewport→content offset).
    return {
      contentTopOf, findRowByKey,
      isDirty: () => full, markDirty: () => { full = true; },
      isBounded: () => bounded, markBounded: () => { bounded = true; },
      refresh, refreshBounded, value: () => steps, jump,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Show less keeps the reader on the card. app.js's own toggle is a delegated BUBBLE-phase click
  // listener on this same scroller (app.js:14347 -> handleDetailMessagesClick, app.js:10217-10222), and
  // it calls event.stopPropagation(). A CAPTURE-phase listener on the scroller therefore runs FIRST,
  // before the class actually flips: this one records the card's top offset, and the correction is
  // queued to the microtask checkpoint — the first moment after the whole dispatch (including app.js's
  // handler) has run. No rAF and no timer (the module stays free of both), so the correction still
  // happens inside the tap's own task, before the next paint. Module-scope factory: attach() stays under
  // its function-size budget.
  // ---------------------------------------------------------------------------------------------
  function createShowLessKeeper(ctx) {
    const { scroller, opts, win, run, findRowByKey } = ctx;
    let pending = null; // { key, el, offset } captured before a Show less toggle

    /**
     * The card Show less restores: the outermost ancestor carrying an identity key, or — when none does
     * (Full-log rows are unkeyed when the record has no key, app.js:10475) — the row itself, i.e. the
     * element directly inside the scroller. Never null while the button sits inside the scroller.
     */
    function cardRowOf(el) {
      const keyed = typeof opts.keyOf === 'function';
      let row = null;
      let top = null;
      for (let node = el; node && node !== scroller; node = node.parentElement) {
        if (node.parentElement === scroller) top = node;
        if (keyed && opts.keyOf(node)) row = node;
      }
      return row || top;
    }

    function deferToTaskEnd(fn) {
      if (typeof win.queueMicrotask === 'function') { win.queueMicrotask(fn); return; }
      Promise.resolve().then(fn);
    }

    /**
     * Capture phase: a Show less tap (the `.msg-text` is currently NOT collapsed) records the card's
     * top relative to the scroller viewport. A Show more tap needs no correction (expanding keeps
     * scrollTop — measured), so it records nothing.
     */
    function onPointer(event) {
      const target = event.target;
      const button = target && target.closest ? target.closest('.msg-expand') : null;
      if (!button) return;
      const textEl = button.previousElementSibling;
      if (!textEl || !textEl.classList || !textEl.classList.contains('msg-text')) return;
      if (textEl.classList.contains('collapsed')) return; // Show more: nothing to correct
      const row = cardRowOf(button);
      if (!row) return;
      pending = {
        key: typeof opts.keyOf === 'function' ? opts.keyOf(row) : null,
        el: row,
        offset: row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientTop,
      };
      // The app's handler runs later in THIS dispatch; the correction runs right after it.
      deferToTaskEnd(apply);
    }

    /**
     * After the toggle: if the card's top was visible, restore that exact offset; otherwise put the
     * card's top at STEP_MARGIN_PX below the viewport top (the reader was deep inside the card, and
     * collapsing it would otherwise clamp scrollTop to the new maximum and throw them to the end of the
     * transcript — the measured bug). The card is re-found by KEY, so a live repaint between the tap and
     * this correction cannot point the write at a detached node. `run()` re-bases the module's travel
     * tracking exactly like a repaint, so the correction never shows or hides a pair.
     */
    function apply() {
      const captured = pending;
      pending = null;
      if (!captured) return;
      // Re-find by KEY when the card has one (a repaint may have replaced the node); otherwise use the
      // captured element itself, and skip the correction if a repaint detached it.
      const row = captured.key != null
        ? findRowByKey(captured.key)
        : (captured.el && captured.el.isConnected ? captured.el : null);
      if (!row) return;
      const offset = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientTop;
      const desired = captured.offset >= 0 ? captured.offset : CONSTANTS.STEP_MARGIN_PX;
      const delta = offset - desired;
      if (delta !== 0) scroller.scrollTop = Math.max(0, scroller.scrollTop + delta); // the reader's tap
      run();
    }

    return { onPointer };
  }

  /**
   * Attach the cluster to `scroller`. Idempotent per scroller (a second call returns the same
   * controller). Returns { refresh(), detach() } or null when the scroller is unusable.
   */
  function attach(scroller, options) {
    if (!scroller || typeof scroller.addEventListener !== 'function') return null;
    const existing = controllers.get(scroller);
    if (existing) return existing;

    const opts = options || {};
    const win = root;
    const doc = scroller.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc) return null;

    const host = resolveHost(opts.anchorHost, scroller.parentNode || doc.body);
    if (!host) return null;

    // The cluster is created ONCE and appended to the composer; it is never rebuilt and
    // never written into the scroller. Buttons are found once and only toggled.
    const template = doc.createElement('template');
    template.innerHTML = MARKUP;
    const cluster = template.content.firstElementChild;
    host.appendChild(cluster);
    const buttons = {
      top: cluster.querySelector('[data-scroll-nav="top"]'),
      prev: cluster.querySelector('[data-scroll-nav="prev"]'),
      next: cluster.querySelector('[data-scroll-nav="next"]'),
      latest: cluster.querySelector('[data-scroll-nav="latest"]'),
    };
    const latestLabelEl = buttons.latest.querySelector('.scroll-nav-label');

    let state = initialState();
    let jumpedAt = 0;             // 0 = no jump in flight
    let jumpKind = null;          // 'top' | 'latest' | 'step'
    let jumpStep = null;          // { key, edge } for a 'step' jump — re-resolved by KEY
    let jumpInputSeen = false;    // a reader gesture arrived after the tap (never re-write then)
    let gestureEndAt = 0;         // ms of the last touch/wheel/pointer/key gesture
    let idleTimer = null;
    let settleTimer = null;
    let lastSession = opts.sessionOf ? opts.sessionOf() : null;
    let lastMode = opts.modeOf ? opts.modeOf() : null;
    let lastPainted = null;
    // A test-only work counter, reachable as `controller.__stats`. `keyedVisited` is the
    // number of distinct keyed rows the LAST repaint inspected (0 unless the reader is away from the
    // bottom); the storm test asserts it stays ≤ rows added by that repaint + 2. `awayVisited` is
    // the number of elements the LAST awayTracker.capture() walk examined (bounded by the trailing
    // rows). `stepRects` is the number of `getBoundingClientRect()` reads the stepper made since the
    // last repaint reset: a small constant, independent of the transcript length.
    const stats = { repaints: 0, keyedVisited: 0, awayVisited: 0, stepRects: 0 };
    const awayTracker = createAwayTracker({ scroller, opts, stats });

    const now = () => Date.now();
    const reduced = () => prefersReducedMotion(win);

    // Three numbers per event, no child reads on the scroll path.
    // While the module's own jump is in flight, its scroll events are the module's, not the
    // reader's — never counted as travel.
    function sample(kind) {
      return {
        scrollTop: scroller.scrollTop,
        scrollHeight: scroller.scrollHeight,
        clientHeight: scroller.clientHeight,
        now: now(),
        userInput: !jumpedAt && gestureActive(),
        kind,
      };
    }

    // A scroll is the reader's when a gesture landed within GESTURE_WINDOW_MS. Each scroll while
    // the window is open extends it (iOS momentum after touchend), so a fling counts the whole way.
    function gestureActive() {
      return (now() - gestureEndAt) < CONSTANTS.GESTURE_WINDOW_MS;
    }

    function gestureSeen() {
      gestureEndAt = now();
    }

    function suppressed() {
      return typeof opts.suppressWhen === 'function' ? !!opts.suppressWhen() : false;
    }

    function mode() {
      const value = typeof opts.modeOf === 'function' ? opts.modeOf() : null;
      return value || 'conversation';
    }

    function downLabel() {
      const value = typeof opts.downLabel === 'function' ? opts.downLabel(mode()) : null;
      return value || 'Latest';
    }

    function setHidden(el, hidden) {
      if (!el) return;
      if (el.hidden !== hidden) el.hidden = hidden;
    }

    // The step boundaries and the Show less correction live at module scope (createStepper /
    // createShowLessKeeper) so attach() stays inside its own function-size budget; attach() owns only
    // the jump state and the DOM wiring they feed.
    const stepper = createStepper({ scroller, opts, mode, jumpTo, stats });
    const showLess = createShowLessKeeper({ scroller, opts, win, run: () => run('repaint'), findRowByKey: stepper.findRowByKey });

    // Patch in place — toggle `hidden`, set the label text, set one dataset attribute. Never
    // rebuild. Nothing here changes layout (the cluster is absolutely positioned).
    function paint(view) {
      const hide = suppressed();
      const showTop = !hide && view.pair === 'up';
      const showDown = !hide && view.pair === 'down';
      // The FULL geometry walk runs only on a tap or when the pair appears (isDirty). A
      // repaint (isBounded) re-checks just the DOWN pair's Next with the bounded walk — never a scan.
      if ((showTop || showDown) && stepper.isDirty()) stepper.refresh();
      else if (showDown && stepper.isBounded()) stepper.refreshBounded();
      const steps = stepper.value();
      setHidden(buttons.top, !showTop);
      setHidden(buttons.prev, !(showTop && steps.up));
      // Next shows only while the reader's own travel holds the down pair. A "Latest" that rides in
      // from unread output alone must not drag Next along with it.
      setHidden(buttons.next, !(showDown && steps.down && view.nextAllowed));
      setHidden(buttons.latest, !showDown);
      // The label is the count while the down pair shows, and the plain label otherwise — a
      // cleared count is never left behind in the DOM for the next show to inherit.
      const label = showDown ? (view.latestLabel || downLabel()) : downLabel();
      if (latestLabelEl.textContent !== label) latestLabelEl.textContent = label;
      if (cluster.dataset.scrollNavPair !== (view.pair || '')) cluster.dataset.scrollNavPair = view.pair || '';
      const any = showTop || showDown;
      if (cluster.hidden !== !any) cluster.hidden = !any;
      lastPainted = view;
    }

    function maybeResetContext() {
      const session = typeof opts.sessionOf === 'function' ? opts.sessionOf() : null;
      const currentMode = typeof opts.modeOf === 'function' ? opts.modeOf() : null;
      const next = applyContext(state, { session: lastSession, mode: lastMode }, { session, mode: currentMode });
      if (next !== state) { state = next; awayTracker.clear(); } // a session/mode change resets unread + pair
      lastSession = session;
      lastMode = currentMode;
    }

    function run(kind) {
      maybeResetContext();
      if (kind === 'repaint') {
        stats.repaints += 1;
        stats.keyedVisited = 0;
        stats.stepRects = 0; // count the stepper's rect reads for THIS repaint
        awayTracker.update(state);
      }
      const result = decide(state, sample(kind));
      state = result.state;
      if (state.away && !awayTracker.hasAway()) awayTracker.capture();
      else if (!state.away && awayTracker.hasAway()) awayTracker.clear();
      // The FULL step geometry is walked on a tap and once when the pair (re)appears (the
      // pair-transition event, like captureAway()) — never per repaint. A repaint owes only the DOWN
      // pair's bounded next-check.
      if (kind === 'tap' || !lastPainted || lastPainted.pair !== result.view.pair) stepper.markDirty();
      else if (kind === 'repaint') stepper.markBounded();
      paint(result.view);
    }

    // One idle timer, re-armed by each reader scroll / button touch.
    function armIdle() {
      if (idleTimer != null) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { idleTimer = null; run('idle'); }, CONSTANTS.IDLE_HIDE_MS);
    }

    // The landing re-check (an iOS bounce can discard the write).
    function clearJump() {
      jumpedAt = 0;
      jumpKind = null;
      jumpStep = null;
      jumpInputSeen = false;
      if (settleTimer != null) { clearTimeout(settleTimer); settleTimer = null; }
    }

    /**
     * The single landing re-check. It writes scrollTop ONLY when the animation actually missed
     * (|scrollTop − target| > 2), the reader has not touched the scroller since the tap, and the page is
     * visible — so a clean landing (or a tab the reader backgrounded) never moves them. The target is
     * re-resolved here (Latest = the current max, Top = 0, a step = the same row's key), so a repaint
     * during the animation cannot leave the jump pointing at a stale position.
     */
    function settleJump() {
      settleTimer = null;
      const target = resolveJumpTarget(jumpKind);
      const visible = !doc || doc.visibilityState === 'visible';
      if (target != null) {
        const drift = Math.abs(scroller.scrollTop - target);
        if (drift > 2 && !jumpInputSeen && visible) scroller.scrollTop = target; // set it once more
      }
      clearJump();
      run('scroll');
    }

    /**
     * Re-resolve a jump's target. Top and Latest are positions; a step is a ROW, found again
     * by its identity key, so a repaint in flight lands on the same row (never on a held node).
     */
    function resolveJumpTarget(kind) {
      if (kind === 'top') return 0;
      if (kind === 'latest') return Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      if (kind === 'step' && jumpStep) {
        const row = stepper.findRowByKey(jumpStep.key);
        if (!row) return null;
        const top = stepper.contentTopOf(row);
        if (jumpStep.edge === 'bottom') {
          return Math.max(0, top + row.getBoundingClientRect().height - scroller.clientHeight);
        }
        return Math.max(0, top - CONSTANTS.STEP_MARGIN_PX);
      }
      return null;
    }

    // Only a tap (or the landing re-check of a tap) writes scrollTop. `step` is the step
    // descriptor `{ key, edge }` a Prev/Next tap resolved (createStepper.jump passes it in), re-found by
    // KEY on every landing re-check so a repaint mid-jump cannot point the write at a stale node.
    function jumpTo(kind, step) {
      if (kind === 'step') jumpStep = step || null;
      const target = resolveJumpTarget(kind);
      if (target == null) return;
      gestureSeen();
      jumpedAt = now();
      jumpKind = kind;
      jumpInputSeen = false; // no reader gesture has arrived since THIS tap
      const distance = Math.abs(target - scroller.scrollTop);
      if (reduced()) {
        scrollTo(target, 'auto'); // "Reduced motion -> instant", whatever the distance
      } else if (distance <= CONSTANTS.JUMP_SMOOTH_MAX_SCREENS * scroller.clientHeight) {
        scrollTo(target, 'smooth');
      } else {
        const sign = target > scroller.scrollTop ? 1 : -1;
        scroller.scrollTop = target - sign * scroller.clientHeight; // instant to one screen short
        scrollTo(target, 'smooth');                                  // then animate the last screen
      }
      if (settleTimer != null) clearTimeout(settleTimer);
      settleTimer = setTimeout(settleJump, CONSTANTS.JUMP_SETTLE_MS);
      awayTracker.clear();  // a Latest tap clears the count immediately
      state.unread = 0;
      state.newOutput = false;
      armIdle();            // a touch on a visible button restarts the idle timer
      run('tap');
    }

    function scrollTo(top, behavior) {
      try {
        if (typeof scroller.scrollTo === 'function') {
          scroller.scrollTo({ top, behavior });
          return;
        }
      } catch (_err) { /* expected: scrollTo options unsupported */ }
      scroller.scrollTop = top;
    }

    function onScroll() {
      if (gestureActive()) gestureEndAt = now(); // extend the momentum window
      if (jumpedAt) {
        // A repaint or a scroll during a jump re-resolves and finishes instantly.
        const target = resolveJumpTarget(jumpKind);
        if (target != null && Math.abs(scroller.scrollTop - target) <= 2) clearJump();
      }
      run('scroll');
      armIdle();
    }

    function onGesture() {
      gestureSeen();
      if (jumpedAt) {
        // The reader took over mid-jump — END the jump through clearJump(), which also
        // cancels the landing re-check (so it can never write scrollTop after a takeover) AND drops
        // `jumpedAt`. Without the latter, `sample()`'s `userInput: !jumpedAt && …` stayed false forever
        // and no later scroll counted as reader travel, so the Top/Latest pair could never reappear.
        clearJump();
      }
    }

    function onMutation() {
      run('repaint'); // re-base travel, then the unread update (inside run)
    }

    const onPointerDown = (event) => {
      // A tap on a nav button must not blur the composer editor and close the keyboard.
      event.preventDefault();
      gestureSeen();
      run('tap');
      armIdle();
    };

    function onClick(event) {
      const button = event.target && event.target.closest ? event.target.closest('[data-scroll-nav]') : null;
      if (!button || !cluster.contains(button)) return;
      event.preventDefault();
      const kind = button.getAttribute('data-scroll-nav');
      if (kind === 'prev' || kind === 'next') {
        // A step with no boundary in that direction hides its button and moves nothing. A real
        // pointer tap already repainted via onPointerDown's run('tap'); a programmatic click did not, so
        // repaint here to apply the cleared flag.
        if (!stepper.jump(kind)) paint(lastPainted || { pair: null, showLatest: false, latestLabel: '', nextAllowed: false });
      } else if (kind === 'top' || kind === 'latest') jumpTo(kind);
    }

    cluster.addEventListener('pointerdown', onPointerDown, { passive: false });
    cluster.addEventListener('click', onClick);
    scroller.addEventListener('scroll', onScroll, { passive: true });
    scroller.addEventListener('touchstart', onGesture, { passive: true });
    scroller.addEventListener('touchend', onGesture, { passive: true });
    scroller.addEventListener('touchcancel', onGesture, { passive: true });
    scroller.addEventListener('wheel', onGesture, { passive: true });
    scroller.addEventListener('pointerdown', onGesture, { passive: true });
    scroller.addEventListener('keydown', onGesture, { passive: true });
    // Capture phase, so this runs BEFORE app.js's own bubble-phase `.msg-expand` toggle.
    scroller.addEventListener('click', showLess.onPointer, true);

    const observer = typeof MutationObserver === 'function'
      ? new MutationObserver(onMutation)
      : (win.MutationObserver ? new win.MutationObserver(onMutation) : null);
    if (observer) observer.observe(scroller, { childList: true, subtree: true });

    // The send menu / skill picker opening hides the cluster: re-paint when either toggles.
    const repaintSuppressed = () => paint(lastPainted || { pair: null, showLatest: false, latestLabel: '', nextAllowed: false });
    const suppressObserver = typeof MutationObserver === 'function'
      ? new MutationObserver(repaintSuppressed)
      : (win.MutationObserver ? new win.MutationObserver(repaintSuppressed) : null);
    if (suppressObserver && doc.getElementById) {
      for (const id of ['send-menu', 'mobile-skill-picker']) {
        const node = doc.getElementById(id);
        if (node) suppressObserver.observe(node, { attributes: true, attributeFilter: ['hidden'] });
      }
    }

    function refresh() {
      run('repaint');
    }

    function detach() {
      if (idleTimer != null) clearTimeout(idleTimer);
      if (settleTimer != null) clearTimeout(settleTimer);
      idleTimer = null;
      settleTimer = null;
      observer?.disconnect();
      suppressObserver?.disconnect();
      cluster.removeEventListener('pointerdown', onPointerDown);
      cluster.removeEventListener('click', onClick);
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('touchstart', onGesture);
      scroller.removeEventListener('touchend', onGesture);
      scroller.removeEventListener('touchcancel', onGesture);
      scroller.removeEventListener('wheel', onGesture);
      scroller.removeEventListener('pointerdown', onGesture);
      scroller.removeEventListener('keydown', onGesture);
      scroller.removeEventListener('click', showLess.onPointer, true);
      cluster.remove();
      controllers.delete(scroller);
    }

    // `__stats` is the test work counter: reachable from the page as
    // `window.CTMScrollNav.attach(scroller).__stats`. `keyedVisited` is the LAST repaint's count.
    const controller = { refresh, detach, __stats: stats };
    controllers.set(scroller, controller);
    // Prime the first paint (idempotent; shows nothing on a short/hidden transcript).
    refresh();
    return controller;
  }

  // The phone transcript's options. `#detail-composer` is the anchor host; the scroller is
  // `#detail-messages`. Everything else is read lazily so the module never holds a node across a
  // repaint.
  function transcriptOptions(scroller) {
    const doc = scroller.ownerDocument || document;
    // The scroller's own window (this module is loaded in the page realm; the unit tests never run
    // this path). `root` is the IIFE's window/globalThis argument.
    const win = (doc && doc.defaultView) || root;
    return {
      anchorHost: () => doc.getElementById('detail-composer'),
      promptSelector: (mode) => (mode === 'conversation'
        ? '.prompt-turn'
        : (mode === 'normal' ? '.review-msg.user, .message-row.self, .message-row.peer' : '')),
      rowSelector: '[data-mobile-turn-key], [data-mobile-message-key], [data-mobile-event-key]',
      keyOf: (row) => (row && row.dataset
        ? (row.dataset.mobileTurnKey || row.dataset.mobileMessageKey || row.dataset.mobileEventKey || null)
        : null),
      modeOf: () => scroller.dataset.timelineMode || 'conversation',
      sessionOf: () => (typeof win.__ctmMobileActiveSessionId === 'function' ? win.__ctmMobileActiveSessionId() : null),
      downLabel: (mode) => (mode === 'document' ? 'Bottom' : 'Latest'),
      suppressWhen: () => {
        for (const id of ['send-menu', 'mobile-skill-picker']) {
          const node = doc.getElementById(id);
          if (node && !node.hidden) return true;
        }
        return false;
      },
    };
  }

  // Self-install on the phone transcript (no app.js edit). The script tag sits at the end of
  // public/m/index.html, so the elements exist by the time it runs; the guard keeps the DOMContentLoaded
  // path for any other load order.
  function install(win, doc) {
    const scroller = doc.getElementById('detail-messages');
    const composer = doc.getElementById('detail-composer');
    if (!scroller || !composer) return null;
    return attach(scroller, transcriptOptions(scroller));
  }

  const api = Object.freeze({
    CONSTANTS, initialState, decide, pickStep, attach,
    // The unit surface: the pure key-diff and the session/mode reset attach() actually calls.
    countNewKeys, applyContext,
  });
  root.CTMScrollNav = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => { install(window, document); }, { once: true });
    } else {
      install(window, document);
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
