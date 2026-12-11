'use strict';

// Reader cross-seam selection -- the DOM controller. Loaded as the browser global `SeamSelectionWire` (script
// tag) and as `require()` under node (tests), the same UMD shape as
// `public/js/terminal/seam-selection.js`.
//
// While the continuous reader is mounted CTM owns the drag:
//   * Every `pointerdown` inside `.ctm-term-scroller` (capture, so it runs before xterm's own
//          element `mousedown`) calls `disable()` on BOTH Terminals' `_core._selectionService`,
//          probed defensively -- xterm's `disable()` also clears its own selection. A plain
//          `mousedown`/`mouseup` is never stopped, so the click forwarder
//          (`public/js/terminal-wheel.js`) keeps seeing presses; a shift-mousedown IS stopped,
//          because shift is the non-Mac force-selection key.
//   * The selection is stored as LOGICAL endpoints (`SeamSelection`'s Endpoint) and re-mapped to
//          pane rows on every render, so it survives wheel scrolls, band repaints and page prepends.
//   * The highlight is one `div.ctm-seam-selection` inside the scroller (so it scrolls natively)
//          holding one rect per `SeamSelection.highlightSegments` entry. Seam rows get no rect: what
//          is shown is what Copy will take.
//   * Dragging beyond the scroller's box auto-scrolls on `requestAnimationFrame` only (xterm's
//          own 50 px / 15 rows / 50 ms constants), clamped at `restOf(c) - 1` so a drag can never
//          reach rest, which is what unmounts the reader.
//   * `attach` on mount, `detach` on unmount (which re-enables both selection services),
//          `relayout` after every repaint and spacer-height write.
//
// The factory below is a thin assembler over four groups: `createGeometry` (module resolvers, reader
// geometry, the layout object, xterm's own selection service), `createOverlay`, `createDrag`
// and `createAutoScroll`. A group is a function at this factory's top level that
// closes over the module scope and returns its own small API object, so no single function carries
// the whole module (`docs/contributing/function-size.md`). Groups are deliberately NOT file-top-level
// declarations: this file is loaded as a classic <script> in `public/index.html`, where a top-level
// `function` would become a page global.
//
// The reader's hook sites stay bare -- `attach`, `detach` and `relayout` each wrap their own body in
// a disposition-commented catch, so a missing OR a broken wire reads as exactly no wire at all.
//
// `copyTextSync`/`copyAsync` are deliberate stubs here and write nothing.
(function initSeamSelectionWire(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SeamSelectionWire = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildSeamSelectionWire() {
  // The runtime root. Read lazily at call time (never captured at module-eval time), so a host that
  // installs `document`/`requestAnimationFrame` later -- and a node test that injects a scheduler --
  // is honoured.
  const G = typeof globalThis !== 'undefined' ? globalThis : {};

  // Xterm's own drag-scroll constants -- max distance outside the viewport, max speed in
  // rows, and the interval the speed is expressed per.
  const DRAG_SCROLL_MAX_THRESHOLD = 50;
  const DRAG_SCROLL_MAX_SPEED = 15;
  const DRAG_SCROLL_INTERVAL = 50;
  const FALLBACK_ROW_HEIGHT = 17; // HistoryScroller.rowHeightOf's own fallback
  const FALLBACK_CELL_WIDTH = 8;
  const OVERLAY_CLASS = 'ctm-seam-selection';
  const RECT_CLASS = 'ctm-seam-selection-rect';
  const INACTIVE_SELECTION_OPACITY = '0.5'; // The opacity xterm uses while the pane is unfocused
  const RAF_SLOT = 'seamAutoScrollRaf';
  const WRITE_EPSILON = 0.01;

  // One state per controller (`attach`/`detach` are per controller). Keyed by the controller
  // OBJECT, never by session id: `hasSelection(sessionId)` is the only id-keyed reader and it walks
  // this (tiny) map.
  const states = new Map();

  // `guarded(fn, fallback)`: every probe in this file is defensive (the failure mode is a
  // private xterm field disappearing after an upgrade, and the selection-service probe below is exactly that shape).
  function guarded(fn, fallback) {
    try {
      return fn();
    } catch {
      /* expected: an absent/renamed private field or a torn-down node -- the reader keeps today's behaviour */
      return fallback;
    }
  }

  // The four groups (see the header). A drag arms/stops the auto-scroll and the auto-scroll re-extends
  // the drag, so the drag group is late-bound through `dragRef` rather than passed in circles.
  const geometry = createGeometry();
  const overlay = createOverlay(geometry);
  let drag = null;
  const autoScroll = createAutoScroll(geometry, () => drag);
  drag = createDrag(geometry, autoScroll);
  const copy = createCopy(geometry);

  // ---------------------------------------------------------------------------------------------
  // Selection state -- one per controller
  // ---------------------------------------------------------------------------------------------

  function stateOf(c) { return states.get(c) || null; }

  function withCol(endpoint, col) { return endpoint ? Object.assign({}, endpoint, { col }) : null; }

  function hasSelectionFor(state) { return !!(state && state.anchor && state.head); }

  function setSelection(state, anchor, head) {
    state.anchor = anchor || null;
    state.head = head || null;
    overlay.render(state);
  }

  function clearSelection(state) {
    state.anchor = null;
    state.head = null;
    overlay.render(state);
  }

  // ---------------------------------------------------------------------------------------------
  // Lifecycle -- the reader's entry points. Each one catches its own body: the reader calls
  // them bare, so neither a missing nor a throwing wire may reach the reader's stack.
  // ---------------------------------------------------------------------------------------------

  function bind(state, target, type, handler, capture) {
    if (!target || typeof target.addEventListener !== 'function') return;
    const options = typeof capture === 'object' && capture !== null ? capture : { capture: !!capture };
    const listener = (event) => { handler(state, event); };
    const added = guarded(() => { target.addEventListener(type, listener, options); return true; }, false);
    if (added) state.listeners.push({ target, type, listener, options });
  }

  function unbindAll(state) {
    for (const entry of state.listeners) {
      guarded(() => { entry.target.removeEventListener(entry.type, entry.listener, entry.options); return true; }, false);
    }
    state.listeners = [];
  }

  // Idempotent per controller: a second `attach` while one is live does nothing.
  function attach(c) {
    let state = null;
    try {
      if (!c || states.has(c)) return;
      const scroller = c.scrollEl;
      if (!scroller || typeof scroller.addEventListener !== 'function') return;
      const doc = scroller.ownerDocument || G.document || null;
      state = {
        c,
        scroller,
        doc,
        overlay: null,
        rects: [],
        listeners: [],
        anchor: null,
        head: null,
        dragging: false,
        pressRow: null,
        pressCol: null,
        lastX: null,
        lastY: null,
        scrolling: false,
        rafAt: 0,
        frameOwner: {},
      };
      state.overlay = overlay.mountOverlay(doc, scroller);
      bind(state, scroller, 'pointerdown', drag.onPointerDown, { capture: true, passive: true });
      bind(state, scroller, 'mousedown', drag.onMouseDown, { capture: true });
      // A drag leaves the scroller's box (that is the whole point), so the move/up listeners live on
      // the document when there is one -- the same target xterm's own SelectionService uses.
      const moveTarget = doc && typeof doc.addEventListener === 'function' ? doc : scroller;
      bind(state, moveTarget, 'mousemove', drag.onMouseMove, { capture: true });
      bind(state, moveTarget, 'mouseup', drag.onMouseUp, { capture: true });
      states.set(c, state);
    } catch {
      /* expected: a hostile or torn-down controller -- the reader mounts without a highlight, and the
         half-wiring is undone so no listener outlives the failed attach (the reader never fails here) */
      if (state) {
        guarded(() => { unbindAll(state); return true; }, false);
        guarded(() => { overlay.unmountOverlay(state); return true; }, false);
      }
      states.delete(c);
    }
  }

  function detach(c) {
    const state = stateOf(c);
    if (!state) return;
    try {
      autoScroll.stopAutoScroll(state);
      unbindAll(state);
      overlay.unmountOverlay(state);
      state.anchor = null;
      state.head = null;
      state.dragging = false;
      state.pressRow = null;
      state.pressCol = null;
    } catch {
      /* expected: a hostile or torn-down controller -- the teardown above is best-effort; the state
         entry is dropped and both selection services re-enabled below either way */
    } finally {
      states.delete(c);
      // The reader is gone, so both Terminals' own selection is back on.
      guarded(() => { geometry.enableSelections(c); return true; }, false);
    }
  }

  // Called after every repaint and every spacer-height write. The rects are a pure
  // function of the layout, so a re-fit is just a re-render.
  function relayout(c) {
    try {
      overlay.render(stateOf(c));
    } catch {
      /* expected: a hostile or torn-down controller -- a failed re-fit leaves the reader's own paint
         path untouched, which is the only contract this call site has */
    }
  }

  // The one id-keyed reader. `states` is keyed by the controller OBJECT, so a session-id
  // lookup is a walk over this (tiny) map -- `hasSelection(sessionId)` is the only other id reader.
  function stateForSession(sessionId) {
    if (sessionId === null || sessionId === undefined) return null;
    const wanted = String(sessionId);
    if (!wanted) return null;
    for (const state of states.values()) {
      if (geometry.sessionIdOf(state.c) === wanted) return state;
    }
    return null;
  }

  function hasSelection(sessionId) {
    return hasSelectionFor(stateForSession(sessionId));
  }

  // The copy half. Thin wrappers so the public surface below stays the
  // module's own top level; the work lives in `createCopy`, assembled with the other groups.
  function copyTextSync(sessionId, flavour) { return copy.copyTextSync(sessionId, flavour); }
  function copyAsync(sessionId, flavour) { return copy.copyAsync(sessionId, flavour); }

  // ---------------------------------------------------------------------------------------------
  // Group: copy -- the clipboard text of the current selection, plus the loads a
  // selection over unloaded rows needs first. Nothing here writes to a Terminal, owns a timer, or
  // stringifies a buffer wholesale: rows are read cell by cell through clean-copy-wire.js's own
  // reader/cleaner/writer, and the wait is a promise.
  // ---------------------------------------------------------------------------------------------
  function createCopy(g) {
    // The "nothing to copy" result: an empty copy is the honest answer for a selection this walk
    // cannot read (it is also the shape `terminalCleanCopyText` falls back to).
    function shownEmpty() { return { text: '', html: null, tier: 'shown', markdown: null }; }

    // The page fetch and the row-join predicate, resolved lazily like every other reader module.
    function pageFetch() {
      return G.HistoryPageFetch || (typeof require === 'function' ? require('../history-page-fetch') : null);
    }
    function rowJoin() {
      return G.RowJoin || (typeof require === 'function' ? require('../row-join') : null);
    }
    // `clean-copy.js`'s exported row builder (`rowsFromStrings` IS `rowFromString` over a list).
    function cleanCopyModule() {
      const mod = G.TerminalCleanCopy || (typeof require === 'function' ? require('./clean-copy') : null);
      return mod && typeof mod.rowsFromStrings === 'function' ? mod : null;
    }
    // The three clean-copy-wire.js globals: the one buffer-cell reader, the reply/cleaned/as-shown ladder over
    // caller-built runs, and the one rich clipboard writer.
    function globalFn(name) {
      const fn = G[name];
      return typeof fn === 'function' ? fn : null;
    }
    function toast(message) {
      const notify = globalFn('showToast');
      if (!notify) return;
      guarded(() => { notify(message); return true; }, false);
    }
    // A promise out of a call that may throw synchronously (a lazy module resolver takes whatever the
    // host has); `null` is the refusal every caller below already handles.
    function attempt(fn) {
      try {
        return Promise.resolve(fn());
      } catch {
        /* expected: a missing/hostile reader module -- reported to the caller as a failed load */
        return Promise.resolve(null);
      }
    }

    // ---- rows ---------------------------------------------------------------------------

    // The cells of one RowRef, cut at the selection columns (the segment bounds, which
    // `selectionRows` applies the same way for a Terminal selection). null = the row cannot be read,
    // i.e. it is NOT RESIDENT and must be loaded.
    function rowCells(state, ref, loaded) {
      if (ref.kind === 'live') {
        const read = globalFn('terminalCellsInRange');
        const term = g.liveTermOf(state.c);
        const line = guarded(() => (term && term.buffer && term.buffer.active ? term.buffer.active.getLine(ref.liveRow) : null), null);
        if (!read || !line) return null;
        const cols = Math.max(g.colsOf(state.c), ref.toCol + 1);
        return cutCells(read(line, 0, cols), ref.fromCol, ref.toCol);
      }
      const raw = rawRow(state, ref, loaded);
      if (raw === undefined) return null; // a hole in the painted store, or a page that never landed
      const Seam = g.seamModule();
      const mod = cleanCopyModule();
      const text = Seam ? Seam.stripCsi(raw == null ? '' : raw) : String(raw == null ? '' : raw);
      const rows = mod ? guarded(() => mod.rowsFromStrings([text]), null) : null;
      const cells = rows && rows[0] && Array.isArray(rows[0].cells) ? rows[0].cells : [];
      return cutCells(cells, ref.fromCol, ref.toCol);
    }

    // The raw (still ANSI-carrying) row text of a transcript or painted RowRef; `undefined` when the
    // row is not resident. `loaded.pages` is the cache the async path fills as each page lands.
    function rawRow(state, ref, loaded) {
      if (ref.kind === 'painted') {
        const store = g.paintedStore();
        if (!store) return undefined;
        return guarded(() => store.rowsOf(g.sessionIdOf(state.c), ref.index, ref.index + 1)[0], undefined);
      }
      const cache = loaded && loaded.pages;
      if (cache && cache.has(ref.page)) {
        const cached = cache.get(ref.page);
        return Array.isArray(cached) ? cached[ref.row] : undefined;
      }
      const model = state.c && state.c._transcriptModel;
      const rows = guarded(() => (model && model.pages ? model.pages.get(ref.page) : null), null);
      return Array.isArray(rows) ? rows[ref.row] : undefined;
    }

    function cutCells(cells, fromCol, toCol) {
      const list = Array.isArray(cells) ? cells : [];
      const from = Math.max(0, Number(fromCol) || 0);
      const to = Math.min(list.length - 1, Number(toCol) || 0);
      const out = [];
      for (let x = from; x <= to; x += 1) out.push(list[x]);
      return out;
    }

    // A row's plain text: wide glyphs contribute their character once, and the tail is trimmed the way
    // xterm's own whole-row reader trims it (one trailing space per cell is padding, not content).
    function textOfCells(cells) {
      let out = '';
      for (const cell of (Array.isArray(cells) ? cells : [])) {
        if (!cell || cell.width === 0) continue;
        out += cell.ch == null ? '' : cell.ch;
      }
      return out.replace(/ +$/, '');
    }

    // ---- the plan ------------------------------------------------------------------

    function planOf(state) {
      const Seam = g.seamModule();
      if (!Seam) return null;
      const layout = guarded(() => g.layoutOf(state.c), null);
      if (!layout) return null;
      const range = guarded(() => Seam.orderedRange(layout, state.anchor, state.head), null);
      const plan = range ? guarded(() => Seam.copyPlan(layout, range), null) : null;
      return plan && Array.isArray(plan.runs) ? { layout, plan } : null;
    }

    // What the selection cannot read yet. `rows` is how many selected rows must load (the
    // toast's N), `unloadable` how many of them cannot even be asked for (no page index), and
    // `pages`/`painted` are the loads themselves, nearest the live end first.
    function missingOf(state, plan, loaded) {
      const pages = new Set(plan.missing.pages);
      const painted = new Set(plan.missing.painted);
      let rows = 0;
      let unloadable = 0;
      for (const run of plan.runs) {
        for (const ref of run) {
          if (ref.kind === 'live') continue;
          if (rawRow(state, ref, loaded) !== undefined) continue;
          rows += 1;
          if (ref.kind === 'painted' && Number.isSafeInteger(ref.index)) painted.add(ref.index);
          else if (ref.kind === 'transcript' && Number.isSafeInteger(ref.page)) pages.add(ref.page);
          else unloadable += 1;
        }
      }
      const list = (set) => Array.from(set).filter((n) => Number.isSafeInteger(n)).sort((a, b) => a - b);
      return { pages: list(pages), painted: list(painted), rows, unloadable };
    }

    // The landing's own cut record: only an `overlap` join names a live row
    // (row-join.js:295/318/334), so a landing that proved nothing yields null and nothing is dropped.
    // `liveRow` is a plain field of the record history-seam-rejoin.js `cutRecord` builds.
    function cutLiveRowOf(c) { return c && Number.isSafeInteger(c._continuousCut && c._continuousCut.liveRow) ? c._continuousCut.liveRow : null; }

    // ---- runs -> text ------------------------------------------------------------------

    function buildRows(state, runs, loaded) {
      const out = [];
      for (const run of runs) {
        const rows = [];
        for (const ref of run) {
          const cells = rowCells(state, ref, loaded);
          if (cells) rows.push({ ref, cells });
        }
        if (rows.length) out.push(rows);
      }
      return out;
    }

    // Drop the selected live rows whose words the SELECTED transcript rows already hold, bounded
    // by the landing's cut row. The predicate is row-join.js's own (`cutWordsOf`) and the drop is the
    // pure module's (`dropRepeats`), so nothing here re-derives either rule.
    function dropRepeatedLiveRows(state, layout, rows) {
      const Seam = g.seamModule();
      const rj = rowJoin();
      const cut = cutLiveRowOf(state.c);
      if (!Seam || !rj || typeof rj.cutWordsOf !== 'function' || cut === null || !Number.isSafeInteger(cut)) return rows;
      const pinned = Math.max(0, Math.floor(Number(layout && layout.pinned) || 0));
      const transcriptWords = [];
      const liveWords = new Map();
      for (const run of rows) {
        for (const entry of run) {
          const words = rj.cutWordsOf(textOfCells(entry.cells));
          if (entry.ref.kind === 'live') {
            if (!liveWords.has(entry.ref.liveRow)) liveWords.set(entry.ref.liveRow, words);
          } else transcriptWords.push(words);
        }
      }
      const dropped = guarded(() => Seam.dropRepeats(transcriptWords, liveWords, cut, pinned), null);
      if (!dropped || !dropped.size) return rows;
      const out = [];
      for (const run of rows) {
        const kept = run.filter((entry) => !(entry.ref.kind === 'live' && dropped.has(entry.ref.liveRow)));
        if (kept.length) out.push(kept);
      }
      return out;
    }

    // One run's CopyRows = one entry per row, in pane order (runs are joined by \n).
    function resultOf(state, layout, runs, flavour, loaded) {
      const rows = dropRepeatedLiveRows(state, layout, buildRows(state, runs, loaded));
      if (!rows.length) return shownEmpty();
      const runCells = rows.map((run) => run.map((entry) => ({ cells: entry.cells })));
      const plain = rows.map((run) => run.map((entry) => textOfCells(entry.cells)).join('\n')).join('\n');
      const tiers = globalFn('terminalCleanCopyFromRows');
      if (!tiers) return { text: plain, html: null, tier: 'shown', markdown: null };
      const result = guarded(() => tiers(plain, runCells, g.sessionIdOf(state.c), flavour, g.colsOf(state.c) > 0 ? g.colsOf(state.c) - 1 : undefined), null); // copy-oneline: the edge is the TUI's full-width wrap
      return result && typeof result.text === 'string' ? result : { text: plain, html: null, tier: 'shown', markdown: null };
    }

    async function writeResult(state, layout, runs, flavour, loaded) {
      const result = resultOf(state, layout, runs, flavour, loaded);
      const write = globalFn('terminalWriteClipboard');
      if (!write) return { ok: false, reason: 'no-writer' };
      let ok = false;
      try {
        ok = await write(result.text, result.html);
      } catch {
        /* expected: a refused/failed clipboard write is reported as a refusal, never thrown at the click */
        ok = false;
      }
      return ok ? { ok: true } : { ok: false, reason: 'clipboard' };
    }

    // ---- Load, then copy ----------------------------------------------------------------

    // One fetch per page, plus at most one re-issue while the page still is not
    // resident and nothing else holds the index; then the failure is reported honestly.
    const COPY_LOAD_ATTEMPTS = 2;

    // Consecutive store indices as the route's [{ from, count }] runs (it refuses counts over 500).
    function paintedRuns(indices) {
      const out = [];
      for (const index of indices) {
        const last = out[out.length - 1];
        if (last && last.from + last.count === index) last.count += 1;
        else out.push({ from: index, count: 1 });
      }
      return out;
    }

    // The page's rows as the MODEL holds them right now (undefined : not resident, i.e. not loaded).
    function residentRows(state, page) {
      return guarded(() => {
        const model = state.c._transcriptModel;
        const held = model && model.pages ? model.pages.get(page) : null;
        return Array.isArray(held) ? held.slice() : null;
      }, null);
    }

    // Residency: pin the pages this copy loads, so the landing that inserts them cannot
    // evict them in the same synchronous call before the copy reads them back. The HOLD is what
    // keeps a loaded page -- never "the same continuation" (the landing path calls `Pages.evict`
    // itself, against a viewport window a loaded-for-copy page lies outside of). Returns the model
    // the hold was added to (it can be replaced by a rebase) plus this copy's own indices.
    function holdPages(c, indices) {
      const model = c && c._transcriptModel;
      if (!model || !indices || !indices.length) return null;
      if (!(model.copyHold instanceof Set)) model.copyHold = new Set();
      for (const index of indices) model.copyHold.add(index);
      return { c, model, indices: indices.slice() };
    }

    // Release exactly the indices this copy added, from the model it added them to. A release evicts
    // nothing by itself, so ask the reader's own fetch-ahead scheduler -- the path a scroll uses --
    // for one turn: it evicts against the current window and refetches what the window needs.
    function releasePages(hold) {
      if (!hold) return;
      const { c, model, indices } = hold;
      if (model.copyHold instanceof Set) for (const index of indices) model.copyHold.delete(index);
      const hs = G.HistoryScroller || (typeof require === 'function' ? require('../history-scroller') : null);
      if (hs && typeof hs.scheduleFetchAhead === 'function') guarded(() => { hs.scheduleFetchAhead(c); return true; }, false);
    }

    async function loadPages(state, indices, pages) {
      const fetchMod = pageFetch();
      // The reader's in-flight registry for a page index: `c._transcriptAborters` holds the fetch's
      // own AbortController, keyed by index (history-page-fetch.js:107-146).
      const inFlight = (page) => !!(state.c && state.c._transcriptAborters
        && typeof state.c._transcriptAborters.has === 'function' && state.c._transcriptAborters.has(page));
      for (const page of indices) {
        const plan = guarded(() => (fetchMod && typeof fetchMod.planPageFetch === 'function' ? fetchMod.planPageFetch(state.c, page) : null), null);
        if (!plan) return false;
        // TAKEOVER: a page the reader already has in flight makes this fetch a dedupe that reports
        // `{ ok: true, rows: 0 }` and loads nothing (history-page-fetch.js:117), and nothing here can
        // await that transfer -- the module exposes no promise for it. So abort the reader's own
        // request through its own helper and issue the copy's; the read-ahead scheduler refetches the
        // page later if the window still wants it.
        if (inFlight(page) && typeof fetchMod.abortTranscriptPage === 'function') {
          guarded(() => { fetchMod.abortTranscriptPage(state.c, page); return true; }, false);
        }
        let rows = null;
        // One fetch, then at most COPY_LOAD_ATTEMPTS-1 re-issues: a re-issue only while nothing else
        // holds the index (a second call would dedupe against that fetch and land nothing either). A
        // page still not resident after the bound is left unloaded ON PURPOSE, so the re-plan counts
        // it missing and the caller's own failure toast names the rows (honest failure).
        for (let attemptNo = 1; attemptNo <= COPY_LOAD_ATTEMPTS && !rows; attemptNo += 1) {
          const res = await attempt(() => fetchMod.fetchTranscriptPage(state.c, page, plan.cursor, plan.direction, { maxRows: plan.maxRows, attempt: 1, reason: 'copy' }));
          if (!res || res.ok !== true) return false;
          rows = residentRows(state, page);
          if (!rows && inFlight(page)) break;
        }
        if (rows) pages.set(page, rows);
      }
      return true;
    }

    async function loadMissing(state, miss) {
      const pages = new Map();
      if (!await loadPages(state, miss.pages, pages)) return null;
      const store = g.paintedStore();
      if (miss.painted.length && (!store || typeof store.fetch !== 'function')) return null;
      if (store) {
        for (const run of paintedRuns(miss.painted)) {
          const res = await attempt(() => store.fetch(state.c, run.from, run.count));
          if (!res || res.ok !== true) return null;
        }
      }
      return { pages };
    }

    // ---- the public surface -----------------------------------------------------------------------

    function copyTextSync(sessionId, flavour) {
      const state = stateForSession(sessionId);
      if (!hasSelectionFor(state)) return shownEmpty();
      const planned = planOf(state);
      if (!planned) return shownEmpty();
      const miss = missingOf(state, planned.plan, null);
      if (miss.rows > 0) return { pending: true, missingRows: miss.rows }; // The event loads, then copies
      return resultOf(state, planned.layout, planned.plan.runs, flavour || 'clean', null);
    }

    async function copyAsync(sessionId, flavour) {
      const state = stateForSession(sessionId);
      if (!hasSelectionFor(state)) return { ok: false, reason: 'no-selection' };
      const Seam = g.seamModule();
      let planned = planOf(state);
      if (!Seam || !planned) return { ok: false, reason: 'no-plan' };
      let miss = missingOf(state, planned.plan, null);
      if (miss.rows === 0) return writeResult(state, planned.layout, planned.plan.runs, flavour || 'clean', null);
      if (miss.pages.length > Seam.MAX_COPY_LOAD_PAGES) {
        toast('Selection too long to copy (over ' + Seam.MAX_COPY_LOAD_PAGES + ' pages); select less');
        return { ok: false, reason: 'too-long' };
      }
      toast('Loading ' + miss.rows + ' rows to copy…');
      // Hold the pages about to be loaded for as long as this copy runs -- released in
      // the `finally`, on the success path, the failure path and a throw. Held pages do not linger
      // past the release: releasePages asks the reader's fetch-ahead scheduler for one eviction turn.
      const hold = holdPages(state.c, miss.pages);
      try {
        const loaded = await loadMissing(state, miss);
        if (loaded) {
          // Re-plan: pages that landed moved every logical endpoint's pane row, so the plan is
          // stale even though the endpoints are not.
          planned = planOf(state);
          if (planned) {
            const still = missingOf(state, planned.plan, loaded);
            if (still.rows === 0) return writeResult(state, planned.layout, planned.plan.runs, flavour || 'clean', loaded);
            miss = still;
          }
        }
        toast("Couldn't copy: " + miss.rows + ' rows of older history did not load');
        return { ok: false, reason: 'load' };
      } finally {
        releasePages(hold);
      }
    }

    return { copyTextSync, copyAsync };
  }

  // ---------------------------------------------------------------------------------------------
  // Group: the overlay -- one absolutely-positioned box inside the scroller holding one rect
  // per highlighted segment
  // ---------------------------------------------------------------------------------------------
  function createGeometry() {
    // Module resolvers -- the lazy, call-time pattern every reader module uses (a global first,
    // `require` under node), so a missing/unordered module is a no-op and never a load-time throw.
    function seamModule() {
      return G.SeamSelection || (typeof require === 'function' ? require('./seam-selection') : null);
    }
    function pagesModule() {
      return G.HistoryTranscriptPages || (typeof require === 'function' ? require('../history-transcript-pages') : null);
    }
    function scrollerModule() {
      return G.HistoryScroller || (typeof require === 'function' ? require('../history-scroller') : null);
    }
    function paintedStore() {
      return G.HistoryPaintedRows || (typeof require === 'function' ? require('../history-painted-rows') : null);
    }

    function sessionIdOf(c) { return c && c.sessionId != null ? String(c.sessionId) : ''; }

    function bandTermOf(c) { return (c && c.term) || null; }
    function liveTermOf(c) {
      return guarded(() => {
        const live = c && typeof c.getLive === 'function' ? c.getLive() : null;
        return (live && live.term) || null;
      }, null);
    }

    function rowHeightOf(c) {
      const rh = Number(c && c.rowHeight);
      return rh > 0 ? rh : FALLBACK_ROW_HEIGHT;
    }

    function colsOf(c) {
      const explicit = Number(c && c.termCols);
      if (explicit > 0) return Math.floor(explicit);
      const term = bandTermOf(c) || liveTermOf(c);
      const cols = Number(term && term.cols);
      return cols > 0 ? Math.floor(cols) : 0;
    }

    // The renderer's own cell metrics (`_core._renderService.dimensions.css.cell`, index.html:14372 /
    // history-window-core.js:16-20). The live Terminal is preferred: the band mirrors its renderer.
    function cellSizeOf(c) {
      const read = (term) => guarded(() => {
        const cell = term && term._core && term._core._renderService
          && term._core._renderService.dimensions && term._core._renderService.dimensions.css
          && term._core._renderService.dimensions.css.cell;
        const width = Number(cell && cell.width);
        return width > 0 ? { width } : null;
      }, null);
      return read(liveTermOf(c)) || read(bandTermOf(c)) || null;
    }

    function cellWidthOf(c) {
      const cell = cellSizeOf(c);
      if (cell) return cell.width;
      const scroller = c && c.scrollEl;
      const cols = colsOf(c);
      const clientWidth = Number(scroller && scroller.clientWidth);
      if (cols > 0 && clientWidth > 0) return clientWidth / cols;
      return FALLBACK_CELL_WIDTH;
    }

    // Rest is `spacerHeight - clip` (history-scroller.js:97-101) -- the scroll position at which
    // the whole live screen is in view, and the position that exits the reader.
    function restPx(c) {
      const hs = scrollerModule();
      if (hs && typeof hs.restOf === 'function') {
        const fromScroller = guarded(() => Number(hs.restOf(c)), NaN);
        if (Number.isFinite(fromScroller)) return fromScroller;
      }
      return guarded(() => {
        const el = c && c.spacerEl;
        const styled = el ? parseFloat(el.style && el.style.height) : NaN;
        const height = Number.isFinite(styled) ? styled : Number(el && el.offsetHeight) || 0;
        const model = c && c._transcriptModel;
        const pinned = model && model.painted ? Number(model.painted.pinned) || 0 : 0;
        return height - pinned * rowHeightOf(c);
      }, 0);
    }

    function scrollerRect(c) {
      const rect = guarded(() => {
        const el = c && c.scrollEl;
        const r = el && typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        if (!r) return null;
        const top = Number(r.top) || 0;
        const height = Number(r.height) || 0;
        return { top, height, bottom: top + height, left: Number(r.left) || 0, width: Number(r.width) || 0 };
      }, null);
      return rect || { top: 0, height: 0, bottom: 0, left: 0, width: 0 };
    }

    function scrollTopOf(c) {
      return guarded(() => Number(c.scrollEl.scrollTop) || 0, 0);
    }

    // clientY -> content y (scroller rect + scrollTop) -> pane row. Both Terminals fill the
    // scroller's width and start at its content origin, so the scroller's own rect is the shared text
    // origin for the column axis too; the cell size is per-Terminal (cellSizeOf above).
    function paneRowAt(c, clientY) {
      const y = (Number(clientY) || 0) - scrollerRect(c).top + scrollTopOf(c);
      return Math.floor(y / rowHeightOf(c));
    }

    function colAt(c, clientX) {
      const rect = scrollerRect(c);
      const width = cellWidthOf(c);
      const cols = colsOf(c);
      let col = Math.floor(((Number(clientX) || 0) - rect.left) / width);
      if (!Number.isFinite(col)) col = 0;
      if (cols > 0) col = Math.min(col, cols - 1);
      return Math.max(0, col);
    }

    // The band's own load-failed seam row (recorded on the controller) and the painted store's
    // residency view are the two facts the pure layout cannot see.
    function paintedRowsOf(c, model) {
      const store = paintedStore();
      const painted = model && model.painted;
      if (!store || !painted) return null;
      const id = sessionIdOf(c);
      if (!guarded(() => !!store.stateOf(id), false)) return null;
      const join = Math.max(0, Number(painted.join) || 0);
      const top = Math.max(join, Number(painted.top) || 0);
      const rows = guarded(() => store.rowsOf(id, join, top), null);
      if (!Array.isArray(rows)) return null;
      const resident = new Set();
      for (let i = 0; i < rows.length; i += 1) if (rows[i] !== undefined) resident.add(join + i);
      return resident;
    }

    // The `layout` object `SeamSelection` takes. Exported for the copy walk and for the unit
    // tests, which assert that the painted store's residency reaches the pure model.
    function layoutOf(c) {
      const Pages = pagesModule();
      if (!Pages || !c) return null;
      const model = c._transcriptModel;
      if (!model) return null;
      const live = liveTermOf(c);
      const liveRows = Math.max(1, Math.floor(Number(live && live.rows) || 0) || Number(model.liveRows) || 1);
      const pinned = Math.max(0, Math.floor(Number(model.painted && model.painted.pinned) || 0));
      return {
        model,
        pages: Pages,
        pinned,
        liveRows,
        cols: colsOf(c),
        loadFailedRow: c._loadFailedRow === undefined ? null : c._loadFailedRow,
        paintedRows: paintedRowsOf(c, model),
      };
    }

    // xterm's own selection service -- probed defensively (the failure mode above).
    function selectionServiceOf(term) {
      return guarded(() => {
        const service = term && term._core ? term._core._selectionService : null;
        return service && typeof service === 'object' ? service : null;
      }, null);
    }

    function setTermSelectionEnabled(term, enabled) {
      const service = selectionServiceOf(term);
      if (!service) return false;
      const method = enabled ? service.enable : service.disable;
      if (typeof method !== 'function') return false;
      return guarded(() => { method.call(service); return true; }, false);
    }

    function disableSelections(c) {
      setTermSelectionEnabled(bandTermOf(c), false);
      setTermSelectionEnabled(liveTermOf(c), false);
    }

    // The live Terminal's own `protocol-change` path is the only thing that toggles its
    // service, and the mouse DECSETs are stripped before the fan-out, so the reader is the only
    // disabler here and re-enabling restores exactly the pre-drag state.
    function enableSelections(c) {
      setTermSelectionEnabled(bandTermOf(c), true);
      setTermSelectionEnabled(liveTermOf(c), true);
    }

    // Hit-test one client point into a logical endpoint.
    function endpointAtPoint(c, layout, clientX, clientY, dir) {
      const Seam = seamModule();
      if (!Seam || !layout) return null;
      return guarded(() => Seam.endpointAt(layout, paneRowAt(c, clientY), colAt(c, clientX), dir), null);
    }

    // The plain text of the row an endpoint sits on -- the word rule needs it. Rows are read the way
    // the reader already reads them (band page rows, the painted store, live buffer cells); ANSI is
    // stripped by the pure module. The buffer is walked cell by cell, never stringified wholesale
    // (client-write-path lint).
    function rowTextOfEndpoint(c, endpoint) {
      const Seam = seamModule();
      if (!Seam || !endpoint) return '';
      const model = c && c._transcriptModel;
      if (endpoint.seg === 't') {
        const rows = guarded(() => (model && model.pages ? model.pages.get(endpoint.page) : null), null);
        const raw = Array.isArray(rows) ? rows[endpoint.row] : undefined;
        return Seam.stripCsi(raw == null ? '' : raw);
      }
      if (endpoint.seg === 'p') {
        const store = paintedStore();
        const row = guarded(() => store.rowsOf(sessionIdOf(c), endpoint.index, endpoint.index + 1)[0], undefined);
        return row === undefined ? '' : Seam.stripCsi(row);
      }
      if (endpoint.seg === 'l') {
        const term = liveTermOf(c);
        const line = guarded(() => term.buffer.active.getLine(endpoint.row), null);
        if (!line) return '';
        const cols = colsOf(c);
        let text = '';
        for (let x = 0; x < cols; x += 1) {
          const chars = guarded(() => {
            const cell = line.getCell(x);
            return cell ? String(cell.getChars() || '') : '';
          }, '');
          text += chars === '' ? ' ' : chars;
        }
        return text;
      }
      return '';
    }

    // Xterm's own `wordSeparator` option, so word selection in the reader matches the live pane.
    function wordSeparatorOf(c) {
      const options = (bandTermOf(c) && bandTermOf(c).options) || (liveTermOf(c) && liveTermOf(c).options) || null;
      const separators = options ? options.wordSeparator : undefined;
      return typeof separators === 'string' ? separators : undefined;
    }

    return {
      seamModule,
      paintedStore,
      bandTermOf,
      liveTermOf,
      sessionIdOf,
      rowHeightOf,
      colsOf,
      cellWidthOf,
      restPx,
      scrollerRect,
      scrollTopOf,
      paneRowAt,
      colAt,
      layoutOf,
      disableSelections,
      enableSelections,
      endpointAtPoint,
      rowTextOfEndpoint,
      wordSeparatorOf,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Group: the overlay -- one absolutely-positioned box inside the scroller holding one rect
  // per highlighted segment
  // ---------------------------------------------------------------------------------------------
  function createOverlay(g) {
    function createElement(doc, tag) {
      if (doc && typeof doc.createElement === 'function') return doc.createElement(tag);
      const fallback = G.document;
      if (fallback && typeof fallback.createElement === 'function') return fallback.createElement(tag);
      return null;
    }

    function clearRects(state) {
      const overlay = state.overlay;
      if (!overlay) return;
      for (const rect of state.rects) {
        guarded(() => { if (rect.parentNode === overlay) overlay.removeChild(rect); }, null);
      }
      state.rects = [];
    }

    function selectionBackground(c) {
      const theme = guarded(() => {
        const live = g.liveTermOf(c) || g.bandTermOf(c);
        return (live && live.options && live.options.theme) || null;
      }, null);
      const background = theme ? theme.selectionBackground : null;
      return typeof background === 'string' && background ? background : null;
    }

    // Recompute every rect from the LOGICAL endpoints and the CURRENT layout. Seam rows are
    // skipped by `highlightSegments` itself, so the divider stays an unhighlighted gap.
    function render(state) {
      if (!state) return;
      clearRects(state);
      const box = state.overlay;
      if (!box) return;
      const Seam = g.seamModule();
      const c = state.c;
      const layout = g.layoutOf(c);
      if (!Seam || !layout || !hasSelectionFor(state)) return;
      const range = guarded(() => Seam.orderedRange(layout, state.anchor, state.head), null);
      if (!range) return;
      const segments = guarded(() => Seam.highlightSegments(layout, range), []);
      if (!Array.isArray(segments) || !segments.length) return;
      const rh = g.rowHeightOf(c);
      const cellWidth = g.cellWidthOf(c);
      const background = selectionBackground(c);
      const doc = box.ownerDocument || state.doc || null;
      for (const segment of segments) {
        const rect = createElement(doc, 'div');
        if (!rect) return;
        rect.className = RECT_CLASS;
        if (rect.style) {
          rect.style.top = (segment.paneRow * rh) + 'px';
          rect.style.height = rh + 'px';
          rect.style.left = (segment.fromCol * cellWidth) + 'px';
          rect.style.width = Math.max(1, (segment.toCol - segment.fromCol + 1) * cellWidth) + 'px';
          if (background) {
            rect.style.background = background;
            rect.style.opacity = INACTIVE_SELECTION_OPACITY;
          }
        }
        guarded(() => box.appendChild(rect), null);
        state.rects.push(rect);
      }
    }

    function mountOverlay(doc, scroller) {
      const box = createElement(doc, 'div');
      if (!box) return null;
      box.className = OVERLAY_CLASS;
      guarded(() => { scroller.appendChild(box); return true; }, false);
      return box;
    }

    function unmountOverlay(state) {
      const box = state.overlay;
      state.overlay = null;
      state.rects = [];
      if (!box) return;
      guarded(() => {
        if (box.parentNode) box.parentNode.removeChild(box);
        return true;
      }, false);
    }

    return { render, mountOverlay, unmountOverlay };
  }

  // ---------------------------------------------------------------------------------------------
  // Group: drag ownership
  // ---------------------------------------------------------------------------------------------
  function createDrag(g, scroll) {
    function stopEvent(event) {
      guarded(() => { event.stopPropagation(); return true; }, false);
      guarded(() => { event.preventDefault(); return true; }, false);
    }

    // The reader's own focus target: the seam spacer, focused at mount (`history-app-seam.js:1061`),
    // `tabIndex = -1` from `history-scroller.js:1054`. xterm focuses its BAND textarea on the mousedown
    // this drag forwards, and xterm eats ctrl+<letter> as a control sequence, so on Linux the reader's
    // copy chord never reaches the browser unless the press gives focus back. Focusing is neither
    // stopping nor preventing the mouseup, so the click forwarder is unaffected.
    function refocusReader(state) {
      const c = state.c;
      const el = c && (c.el || c.scrollEl);
      guarded(() => { if (el && typeof el.focus === 'function') el.focus({ preventScroll: true }); return true; }, false);
    }

    // The capture-phase pointerdown is what switches xterm's own selection off. It never stops or
    // prevents the event: a disabled service returns early without side effects and the click
    // forwarder keeps seeing the press.
    function onPointerDown(state) {
      g.disableSelections(state.c);
    }

    function onMouseDown(state, event) {
      if (!event || state.pressButtonLocked) return;
      const button = Number(event.button);
      if (Number.isFinite(button) && button !== 0) return; // Primary button only
      const c = state.c;
      const layout = g.layoutOf(c);
      if (!layout) return;
      const x = Number(event.clientX) || 0;
      const y = Number(event.clientY) || 0;
      state.lastX = x;
      state.lastY = y;
      const detail = Number(event.detail) > 0 ? Math.floor(Number(event.detail)) : 1;

      if (event.shiftKey) {
        // Shift is the non-Mac force-selection key. Stopped so xterm cannot start a
        // selection of its own; the plain path below is never stopped.
        stopEvent(event);
        extendTo(state, layout, x, y);
        return;
      }
      if (detail === 2) {
        selectWordAt(state, layout, x, y);
        return;
      }
      if (detail === 3) {
        selectRowAt(state, layout, x, y);
        return;
      }

      // One drag. A press and release in the same cell clears instead (see onMouseUp).
      const endpoint = g.endpointAtPoint(c, layout, x, y, 'down');
      state.pressRow = g.paneRowAt(c, y);
      state.pressCol = g.colAt(c, x);
      state.dragging = !!endpoint;
      setSelection(state, endpoint, endpoint);
    }

    function onMouseMove(state, event) {
      if (!state.dragging) return;
      const x = Number(event.clientX) || 0;
      const y = Number(event.clientY) || 0;
      state.lastX = x;
      state.lastY = y;
      extendTo(state, g.layoutOf(state.c), x, y, dragDirection(state, y));
      if (scroll.outsideScroller(state, y)) scroll.armAutoScroll(state);
    }

    function onMouseUp(state, event) {
      refocusReader(state);
      const pressRow = state.pressRow;
      const pressCol = state.pressCol;
      state.pressRow = null;
      state.pressCol = null;
      state.dragging = false;
      scroll.stopAutoScroll(state);
      if (pressRow === null || !event) return;
      // A press and release in the SAME cell creates none and clears whatever was there.
      const row = g.paneRowAt(state.c, Number(event.clientY) || 0);
      const col = g.colAt(state.c, Number(event.clientX) || 0);
      if (row === pressRow && col === pressCol) clearSelection(state);
    }

    // The one place a drag's endpoint is committed: the scroll tick calls it too (through the group
    // reference the factory hands to `createAutoScroll`), so both paths share the same rule.
    function extendTo(state, layout, x, y, dir) {
      const endpoint = g.endpointAtPoint(state.c, layout, x, y, dir);
      if (!endpoint) return;
      if (!state.anchor) state.anchor = endpoint;
      state.head = endpoint;
      overlay.render(state);
    }

    // The word under the pointer, within its own row (`wordBounds` is inclusive).
    function selectWordAt(state, layout, x, y) {
      const Seam = g.seamModule();
      const endpoint = g.endpointAtPoint(state.c, layout, x, y, 'down');
      if (!Seam || !endpoint) return;
      const text = g.rowTextOfEndpoint(state.c, endpoint);
      const bounds = guarded(() => Seam.wordBounds(text, endpoint.col, g.wordSeparatorOf(state.c)), null);
      if (!bounds || !(bounds.to >= bounds.from)) {
        setSelection(state, endpoint, endpoint);
        return;
      }
      setSelection(state, withCol(endpoint, bounds.from), withCol(endpoint, bounds.to));
    }

    // The whole content row (the seam snap already happened in `endpointAt`).
    function selectRowAt(state, layout, x, y) {
      const endpoint = g.endpointAtPoint(state.c, layout, x, y, 'down');
      if (!endpoint) return;
      setSelection(state, withCol(endpoint, 0), withCol(endpoint, Math.max(0, g.colsOf(state.c) - 1)));
    }

    // The snap direction is what tells `endpointAt` which side of a seam row to land on.
    function dragDirection(state, clientY) {
      const Seam = g.seamModule();
      const layout = g.layoutOf(state.c);
      if (!Seam || !layout || !state.anchor) return 'down';
      const anchorRow = guarded(() => Seam.paneRowOf(layout, state.anchor), null);
      if (anchorRow === null) return 'down';
      return g.paneRowAt(state.c, clientY) < anchorRow ? 'up' : 'down';
    }

    return { onPointerDown, onMouseDown, onMouseMove, onMouseUp, extendTo };
  }

  // ---------------------------------------------------------------------------------------------
  // Group: edge auto-scroll -- requestAnimationFrame only, through the coalescing owner-frame
  // slot (`public/js/core/frame-slot.js`), so hidden-tab rAF accounting covers it and no bare
  // `requestAnimationFrame` site is added (raf-site-lint).
  // ---------------------------------------------------------------------------------------------
  function createAutoScroll(g, dragRef) {
    function outsideScroller(state, clientY) {
      const rect = g.scrollerRect(state.c);
      return clientY < rect.top || clientY > rect.bottom;
    }

    // xterm's `_getMouseEventScrollAmount`: 1 row at the edge, up to 15 rows at/over the threshold.
    function scrollRowsFor(dy) {
      const distance = Math.min(Math.abs(dy), DRAG_SCROLL_MAX_THRESHOLD);
      const rows = 1 + Math.round((distance / DRAG_SCROLL_MAX_THRESHOLD) * (DRAG_SCROLL_MAX_SPEED - 1));
      return dy < 0 ? -rows : rows;
    }

    // Elapsed frame time in ms, bounded by one tick. Two frames inside one millisecond (only a
    // synthetic pump can do that) charge one full interval rather than stalling at zero movement.
    function frameElapsedMs(state) {
      const now = Date.now();
      const previous = state.rafAt;
      state.rafAt = now;
      const elapsed = now - previous;
      if (!(previous > 0) || !(elapsed > 0)) return DRAG_SCROLL_INTERVAL;
      return Math.min(elapsed, DRAG_SCROLL_INTERVAL);
    }

    function armAutoScroll(state) {
      if (state.scrolling) return;
      const request = G.requestOwnerFrame;
      if (typeof request !== 'function') return;
      state.scrolling = true;
      guarded(() => { request(state.frameOwner, RAF_SLOT, () => { scrollTick(state); }); return true; }, false);
    }

    function stopAutoScroll(state) {
      state.scrolling = false;
      state.rafAt = 0;
      const cancel = G.cancelOwnerFrame;
      if (typeof cancel !== 'function') return;
      guarded(() => { cancel(state.frameOwner, RAF_SLOT); return true; }, false);
    }

    function scrollTick(state) {
      state.scrolling = false;
      if (!state.dragging) return;
      const c = state.c;
      const rect = g.scrollerRect(c);
      const y = state.lastY === null ? rect.top : state.lastY;
      const dy = y < rect.top ? y - rect.top : (y > rect.bottom ? y - rect.bottom : 0);
      if (dy === 0) { state.rafAt = 0; return; } // the pointer came back inside: nothing to scroll
      const pixels = scrollRowsFor(dy) * g.rowHeightOf(c) * (frameElapsedMs(state) / DRAG_SCROLL_INTERVAL);
      // The clamp that keeps the drag inside the reader. `restOf(c) - 1` can never read as
      // `isAtRest` (rest - 0.5), so the scroll-to-rest exit never fires mid-drag.
      const max = Math.max(0, g.restPx(c) - 1);
      const before = g.scrollTopOf(c);
      const next = Math.max(0, Math.min(before + pixels, max));
      if (Math.abs(next - before) > WRITE_EPSILON) {
        guarded(() => { c.scrollEl.scrollTop = next; return true; }, false);
      }
      const dragApi = dragRef();
      if (dragApi) dragApi.extendTo(state, g.layoutOf(c), state.lastX === null ? rect.left : state.lastX, y, dy < 0 ? 'up' : 'down');
      const atEdge = (dy > 0 && next >= max - WRITE_EPSILON) || (dy < 0 && next <= WRITE_EPSILON);
      if (atEdge) stopAutoScroll(state);
      else armAutoScroll(state);
    }

    return { outsideScroller, armAutoScroll, stopAutoScroll };
  }

  // The public surface. `layoutOf` is the module's own read of what the wire would draw.
  return Object.freeze({
    attach,
    detach,
    relayout,
    hasSelection,
    copyTextSync,
    copyAsync,
    layoutOf: geometry.layoutOf,
  });
});
