'use strict';

// The continuous reader's pinned prompt header. One presentation-only row at the top
// of the reader showing the human prompt that governs the first document row under it -- the transcript's own marks for transcript
// pages, the existing prompt-line recognizer (injected by index.html via configure) for painted and live rows. The proven prompt
// comes first and unlabelled; when the walk cannot prove one, the header shows the latest prompt labelled "Latest" instead of nothing
// (a labelled latest prompt is a different, true statement, not a guess), and
// every outcome records its reason on container.dataset.promptHeader.
//
// The first half is pure (classifyRow, governing, shouldShow); the second half owns the one DOM element. Cross-module references are
// resolved at CALL time (the script order in index.html puts this file after the reader modules, but a Node test requires it alone).
(function initHistoryPromptHeader(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HistoryPromptHeader = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildHistoryPromptHeader() {
  const MIN_COLS = 16; // A narrower grid has no room for a header that says anything
  const GLYPH_RE = /^\s*(?:[>›❯$#]|user\s*[:>])\s*/i;
  const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

  function historyTranscriptPages() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryTranscriptPages)
      || (typeof require === 'function' ? require('./history-transcript-pages') : null);
  }
  function historyScroller() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryScroller)
      || (typeof require === 'function' ? require('./history-scroller') : null);
  }
  function viewportModule() {
    return (typeof globalThis !== 'undefined' && globalThis.TerminalHistoryViewport)
      || (typeof require === 'function' ? require('./terminal-history-viewport') : null);
  }
  function historyAppSeam() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryAppSeam)
      || (typeof require === 'function' ? require('./history-app-seam') : null);
  }
  function paintedStore() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryPaintedRows)
      || (typeof require === 'function' ? require('./history-painted-rows') : null);
  }

  // ---- pure ----

  const PLAIN = Object.freeze({ kind: 'plain' });

  // `previews` is the session's prompt texts oldest -> newest (an array, or a function returning one that is only called once a row
  // looks like a prompt). A gated row (`> `, Codex `user:`) is a prompt only when a non-empty preview matches it.
  function classifyRow(text, opts) {
    const o = opts || {};
    const line = String(text == null ? '' : text).replace(ANSI_RE, '');
    if (typeof o.isPromptLine !== 'function' || !o.isPromptLine(o.agentType, line)) return PLAIN;
    const list = typeof o.previews === 'function' ? o.previews() : o.previews;
    let matched = null;
    if (Array.isArray(list) && typeof o.matchesPreview === 'function') {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const preview = list[i];
        if (typeof preview === 'string' && preview.trim() !== '' && o.matchesPreview(line, preview)) { matched = preview; break; }
      }
    }
    if (matched === null && typeof o.requiresNeedle === 'function' && o.requiresNeedle(o.agentType, line)) return PLAIN;
    const own = line.replace(GLYPH_RE, '').trim();
    const shown = matched !== null ? matched : own;
    return shown === '' ? PLAIN : { kind: 'prompt', text: shown };
  }

  // Walk upward from the first document row under the header. Live rows (when U is inside the live segment), then the painted
  // region, then the transcript pages. The first prompt wins; an unknown row on the way, a painted break (an unproven stretch
  // boundary the walk must not cross), a painted region whose cut into the transcript above it is not proven, or a transcript that
  // does not know, is null. `cutProven === false` hides the header rather than name a prompt the reader cannot prove governs U.
  function governing(input) {
    const { U, liveFrom, liveRows, paintedFrom, paintedCount, paintedRow, transcript, dividerRow } = input;
    // The optional `trace` array carries the ONE reason this walk stopped without a prompt, for container.dataset.promptHeader. The
    // return value is unchanged by it (`stop()` returns null exactly where the walk used to return null).
    const trace = input.trace;
    const stop = (why) => { if (Array.isArray(trace)) trace.push(why); return null; };
    if (Array.isArray(liveRows) && liveRows.length > 0 && U >= liveFrom) {
      for (let i = Math.min(U - liveFrom, liveRows.length - 1); i >= 0; i -= 1) {
        const r = liveRows[i];
        if (r && r.kind === 'prompt') return { row: liveFrom + i, text: r.text };
        if (r && r.kind === 'unknown') return stop('live-unknown');
      }
    }
    if (paintedCount > 0 && typeof paintedRow === 'function' && U >= paintedFrom) {
      for (let off = Math.min(U - paintedFrom, paintedCount - 1); off >= 0; off -= 1) {
        const r = paintedRow(off);
        if (r && r.kind === 'break') return stop('painted-break'); // A break is an unproven boundary between stretches, never a prompt
        if (r && r.kind === 'prompt') return { row: paintedFrom + off, text: r.text };
        if (!r || r.kind === 'unknown') return stop('painted-unresident');
      }
    }
    // The walk reached the transcript only after crossing its own painted region without finding a prompt; that answer is
    // trustworthy only when the reader's cut from the painted rows into the transcript is proven (undefined = unchanged behaviour).
    if (paintedCount > 0 && U >= paintedFrom && input.cutProven === false) return stop('cut-unproven');
    const t = transcript(Math.min(U, dividerRow - 1));
    if (t && t.kind === 'found') return { row: t.row, text: t.text };
    return stop(t && t.kind === 'none' ? 'transcript-none' : 'transcript-unknown');
  }

  // The labelled latest fallback, pure. `previews` is the session's prompt texts oldest -> newest and `latestRow` the latest
  // prompt's document row when the transcript knows it (null otherwise). An empty preview list hides first (there is nothing to label);
  // a latest prompt at or below the header's own row would name a prompt BELOW the rows in view for a reader that is above it, so it
  // hides too. Otherwise the last non-empty preview is the text, and the caller labels it "Latest".
  function latestFallback(input) {
    const o = input || {};
    const list = Array.isArray(o.previews) ? o.previews : [];
    let text = null;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const p = list[i];
      if (typeof p === 'string' && p.trim() !== '') { text = p; break; }
    }
    if (text === null) return { hide: 'no-preview' };
    if (typeof o.latestRow === 'number' && Number.isFinite(o.latestRow) && o.latestRow >= Number(o.U)) return { hide: 'above-latest' };
    return { text };
  }

  function shouldShow(input) {
    const { mounted, visible, cols, U, gov } = input;
    if (!mounted || !visible || !(cols >= MIN_COLS) || !gov) return false;
    return gov.row !== U;
  }

  // ---- DOM ----

  let deps = null;
  function configure(next) { deps = next && typeof next === 'object' ? next : null; }

  const queued = new Map(); // sessionId -> true while a frame is pending: one computation per frame per session

  const LABEL_TEXT = 'Latest';
  const LATEST_CLASS = 'ctm-reader-prompt-header-latest';
  const LATEST_TITLE = 'Latest prompt — the prompt for these rows is not loaded\n';

  // The last outcome per session, for the diagnostics reader (HistoryPromptHeader.lastState) and for the live reading.
  const lastStates = new Map(); // sessionId -> { mode, why, U, govRow, latestRow }
  function lastState(sessionId) {
    const state = lastStates.get(String(sessionId));
    return state ? { ...state } : null;
  }
  function record(sessionId, container, mode, why, U, govRow, latestRow) {
    if (container && container.dataset) {
      const value = mode === 'proven' ? 'proven' : mode + ':' + why;
      if (container.dataset.promptHeader !== value) container.dataset.promptHeader = value; // one attribute write per change, not per scroll frame
    }
    lastStates.set(String(sessionId), {
      mode,
      why: why === undefined ? null : why,
      U: typeof U === 'number' && Number.isFinite(U) ? U : null,
      govRow: typeof govRow === 'number' && Number.isFinite(govRow) ? govRow : null,
      latestRow: typeof latestRow === 'number' && Number.isFinite(latestRow) ? latestRow : null,
    });
  }
  function hideWith(c, container, sessionId, why, U, govRow, latestRow) {
    hide(c, container);
    record(sessionId, container, 'hidden', why, U, govRow, latestRow);
  }

  function glyphFor(agentType) {
    if (agentType === 'claude') return '❯';
    if (agentType === 'codex') return '›';
    return '>';
  }

  function bindClick(c, container) {
    if (c._promptHeaderClickHost === container) return;
    unbindClick(c);
    c._promptHeaderClick = (event) => {
      const el = c._promptHeaderEl;
      const gov = c._promptHeaderGov;
      if (!el || el.hidden || !gov || !c.scrollEl) return;
      if (!gov.latest && gov.row === null) return; // a proven prompt above the loaded history has no row to land on
      const r = el.getBoundingClientRect();
      if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) return;
      // A labelled latest header lands the latest prompt when its row is known, else drops the reader to its bottom (the live end).
      if (gov.latest && !Number.isFinite(gov.row)) { c.scrollEl.scrollTop = c.scrollEl.scrollHeight; return; }
      c.scrollEl.scrollTop = Math.max(0, (gov.row - 1) * c._promptHeaderRh);
    };
    container.addEventListener('click', c._promptHeaderClick);
    c._promptHeaderClickHost = container;
  }

  function unbindClick(c) {
    if (c._promptHeaderClickHost && c._promptHeaderClick) c._promptHeaderClickHost.removeEventListener('click', c._promptHeaderClick);
    c._promptHeaderClickHost = null;
    c._promptHeaderClick = null;
  }

  function elementOf(c, container) {
    let el = c._promptHeaderEl;
    if (el && el.parentNode === container) return el;
    const doc = container.ownerDocument;
    el = doc.createElement('div');
    el.className = 'ctm-reader-prompt-header';
    el.setAttribute('aria-hidden', 'true');
    // DOM: the label span is the header's first child, hidden until a labelled latest render shows it (a proven render detaches it
    // again, so the proven DOM is exactly glyph + text as before).
    const label = doc.createElement('span');
    label.className = 'ctm-reader-prompt-header-label';
    label.textContent = LABEL_TEXT;
    label.hidden = true;
    const glyph = doc.createElement('span');
    glyph.className = 'ctm-reader-prompt-header-glyph';
    const text = doc.createElement('span');
    text.className = 'ctm-reader-prompt-header-text';
    el.appendChild(label);
    el.appendChild(glyph);
    el.appendChild(text);
    // pointer-events:none -- the header gets no events (no focus, wheel/selection reach the reader); ONE container click listener lands the prompt row when the click is inside the header's box.
    bindClick(c, container);
    container.appendChild(el);
    c._promptHeaderEl = el;
    c._promptHeaderLabel = label;
    c._promptHeaderGlyph = glyph;
    c._promptHeaderText = text;
    return el;
  }

  // The proven shape: no label, no latest class.
  function proveShape(c, el) {
    el.classList.remove(LATEST_CLASS);
    const label = c._promptHeaderLabel;
    if (label && label.hidden === false) label.hidden = true;
    if (label && label.parentNode === el) el.removeChild(label);
  }

  // The labelled shape: the label is the header's first child and visible.
  function latestShape(c, el) {
    el.classList.add(LATEST_CLASS);
    const label = c._promptHeaderLabel;
    if (!label) return;
    label.hidden = false;
    if (label.parentNode === el) return;
    if (typeof el.insertBefore === 'function') el.insertBefore(label, el.firstChild || null);
    else el.appendChild(label);
  }

  function hide(c, container) {
    if (c) c._promptHeaderGov = null;
    if (c && c._promptHeaderEl) c._promptHeaderEl.hidden = true;
    if (container && container.classList) container.classList.remove('ctm-reader-prompt-header-on');
  }

  function unmount(c) {
    if (!c) return;
    unbindClick(c);
    const el = c._promptHeaderEl;
    const container = el && el.parentNode;
    if (el && el.parentNode) el.parentNode.removeChild(el);
    if (container && container.classList) {
      container.classList.remove('ctm-reader-prompt-header-on');
      if (container.style && container.style.removeProperty) container.style.removeProperty('--ctm-reader-prompt-header-h');
    }
    if (container && container.dataset) delete container.dataset.promptHeader; // The reason goes with the header
    lastStates.delete(String(c.sessionId));
    c._promptHeaderEl = null;
    c._promptHeaderLabel = null;
    c._promptHeaderGlyph = null;
    c._promptHeaderText = null;
    c._promptHeaderGov = null;
    c._promptHeaderPainted = null;
    c._promptHeaderPaintedKey = null;
  }

  // The painted-row cache keys on what classified a row -- the painted state (epoch, revision) AND the preview list the
  // classifier consulted (a bare `previewsSignature` of that list). Without the previews in the key a stale list would pin a wrong label.
  function previewsSignature(list) {
    const arr = Array.isArray(list) ? list : [];
    return arr.length + ':' + String(arr[arr.length - 1] || '').slice(0, 64);
  }

  // The painted region's rows classified lazily and cached by painted index; the cache is dropped when the painted state is replaced
  // (epoch) or revised (revision), or when the preview list that classified them changes, because any of the three can change a
  // stored row's label.
  function paintedClassifier(c, model, Pages, store, classify, previews) {
    const p = model.painted;
    const list = typeof previews === 'function' ? previews() : previews;
    const key = p.epoch + ':' + p.revision + ':' + previewsSignature(list);
    if (!(c._promptHeaderPainted instanceof Map) || c._promptHeaderPaintedKey !== key) {
      c._promptHeaderPainted = new Map();
      c._promptHeaderPaintedKey = key;
    }
    const cache = c._promptHeaderPainted;
    return function paintedRow(offset) {
      const entry = Pages.paintedEntry(model, offset);
      if (entry.kind !== 'row') return { kind: 'break' }; // A break entry is an unproven boundary, walked over only to hide the header
      const hit = cache.get(entry.index);
      if (hit) return hit;
      const stored = store ? store.rowsOf(c.sessionId, entry.index, entry.index + 1)[0] : undefined;
      if (typeof stored !== 'string') return { kind: 'unknown' }; // not resident (yet): never cached
      const result = classify(stored);
      if (result.kind === 'prompt' || !classify.looksLikePrompt(stored)) cache.set(entry.index, result); // a gated miss may match once the session's previews arrive
      return result;
    };
  }

  // The reader's cut from its painted rows into the transcript above them is proven only when the seam recorded a `proven` cut. No
  // cut record at all (no painted region / a plain live reader) is not a guess, so it counts as proven.
  function readerCutProven(c) {
    return !c._continuousCut || c._continuousCut.kind === 'proven';
  }

  // The header's one geometry write (height, line height, font size) -- the same row height in both modes.
  function layoutRow(c, container, el, rh, term) {
    const fontSize = Number(term && term.options && term.options.fontSize);
    el.style.height = rh + 'px';
    el.style.lineHeight = rh + 'px';
    if (fontSize > 0) el.style.fontSize = fontSize + 'px';
    el.hidden = false;
    if (container.classList) container.classList.add('ctm-reader-prompt-header-on');
    if (container.style && container.style.setProperty) container.style.setProperty('--ctm-reader-prompt-header-h', rh + 'px');
  }

  function renderProven(c, container, gov, agentType, rh, term) {
    const el = elementOf(c, container);
    c._promptHeaderGov = gov;
    c._promptHeaderRh = rh;
    proveShape(c, el);
    c._promptHeaderGlyph.textContent = glyphFor(agentType);
    c._promptHeaderText.textContent = gov.text;
    el.title = gov.row === null ? gov.text + '\nPrompt is above the loaded history' : gov.text;
    layoutRow(c, container, el, rh, term);
  }

  // The labelled latest fallback; `row` is the latest prompt's document row when known (else null, and a click drops to the bottom).
  function renderLatest(c, container, text, row, agentType, rh, term) {
    const el = elementOf(c, container);
    c._promptHeaderGov = { row: row === undefined ? null : row, text, latest: true };
    c._promptHeaderRh = rh;
    latestShape(c, el);
    c._promptHeaderGlyph.textContent = glyphFor(agentType);
    c._promptHeaderText.textContent = text;
    el.title = LATEST_TITLE + text;
    layoutRow(c, container, el, rh, term);
  }

  // `promptAtOrAbove(model, dividerRow - 1)` is the latest prompt's document row, null unless the transcript proves it is a real row.
  function latestRowOf(model, Pages) {
    const found = Pages.promptAtOrAbove(model, Pages.dividerRow(model) - 1);
    return found && found.kind === 'found' && typeof found.row === 'number' && Number.isFinite(found.row) ? found.row : null;
  }

  function compute(sessionId) {
    const sid = String(sessionId);
    const hv = viewportModule();
    const hs = historyScroller();
    const Pages = historyTranscriptPages();
    const c = hv && typeof hv.get === 'function' ? hv.get(sessionId) : null;
    const live = c && typeof c.getLive === 'function' ? c.getLive() : null;
    const container = live && live.container;
    if (!c || !container || !hs || !Pages) {
      if (c) unmount(c);
      if (container) record(sid, container, 'hidden', 'not-mounted'); // no reader/scroller/pages to consult: the reader surface is not up
      return;
    }
    const mounted = !!(c.active && hs.isMounted(c));
    // Visible = the pane is attached and carries `.active`: setPaneVisible is the only writer of that class (warm-retained panes stay
    // display:flex with opacity 0, so offsetParent would call a hidden tab visible).
    const visible = !!(container.isConnected && container.classList.contains('active'));
    const cols = Number(c.termCols) || 0;
    const model = c._transcriptModel;
    const rh = Number(c.rowHeight) > 0 ? Number(c.rowHeight) : 17; // HistoryScroller.rowHeightOf (not exported): the reader's row height, 17 before the first measure
    const scroller = c.scrollEl;
    // A mounted reader with no model, scroller or configure() deps has no surface to pin a row on at all -- reported as not-mounted.
    if (!mounted || !model || !scroller || !deps) { hideWith(c, container, sid, 'not-mounted'); return; }
    const U = Math.floor((Number(scroller.scrollTop) || 0) / rh) + 1;
    const agentType = deps.agentTypeFor(sessionId);
    let previewsMemo = null;
    const previews = () => { if (previewsMemo === null) previewsMemo = deps.previewsFor(sessionId) || []; return previewsMemo; };
    const opts = { agentType, previews, isPromptLine: deps.isPromptLine, requiresNeedle: deps.requiresNeedle, matchesPreview: deps.matchesPreview };
    const classify = (text) => classifyRow(text, opts);
    classify.looksLikePrompt = (text) => deps.isPromptLine(agentType, String(text).replace(ANSI_RE, ''));

    const liveFrom = Math.round(hs.restOf(c) / rh);
    const term = live.term;
    // The reader's one sanctioned live-row reader (it already drops the app's pinned rows); only walked when U is on the live screen.
    const seam = historyAppSeam();
    const liveRows = U >= liveFrom && seam ? seam.currentLiveLines(c).map(classify) : [];
    const store = paintedStore();
    const count = Pages.paintedCount(model);
    const trace = [];
    const gov = governing({
      U,
      liveFrom,
      liveRows,
      paintedFrom: Pages.paintedRange(model).from,
      paintedCount: count,
      paintedRow: count > 0 ? paintedClassifier(c, model, Pages, store, classify, previews) : null,
      transcript: (row) => Pages.promptAtOrAbove(model, row),
      dividerRow: Pages.dividerRow(model),
      cutProven: readerCutProven(c),
      trace,
    });
    // The base conditions, then the proven prompt, then the labelled fallback -- every branch records its reason.
    if (!visible) { hideWith(c, container, sid, 'not-visible', U, gov && gov.row); return; }
    if (!(cols >= MIN_COLS)) { hideWith(c, container, sid, 'narrow', U, gov && gov.row); return; }
    if (gov) {
      if (gov.row === U) { hideWith(c, container, sid, 'at-prompt', U, gov.row); return; }
      renderProven(c, container, gov, agentType, rh, term);
      record(sid, container, 'proven', null, U, gov.row, null);
      return;
    }
    // No proven prompt. Name the newest prompt we do know, labelled, unless the transcript puts it at or below the rows in view.
    const latestRow = latestRowOf(model, Pages);
    const fallback = latestFallback({ previews: previews(), U, latestRow });
    if (fallback.hide) { hideWith(c, container, sid, fallback.hide, U, null, latestRow); return; }
    renderLatest(c, container, fallback.text, latestRow, agentType, rh, term);
    record(sid, container, 'latest', trace[0] || 'unknown', U, null, latestRow);
  }

  // The reader owns the Term prompt line while it is mounted and active for this session; the current-prompt chip stands down.
  function owns(sessionId) {
    const hv = viewportModule();
    const hs = historyScroller();
    const c = hv && typeof hv.get === 'function' ? hv.get(sessionId) : null;
    return !!(c && c.active && hs && typeof hs.isMounted === 'function' && hs.isMounted(c));
  }

  // Called from every reader scroll/render/enter/exit; one computation per frame per session.
  function update(sessionId) {
    const id = String(sessionId);
    if (queued.has(id)) return;
    const raf = typeof globalThis !== 'undefined' && typeof globalThis.requestAnimationFrame === 'function'
      ? globalThis.requestAnimationFrame.bind(globalThis)
      : (fn) => queueMicrotask(fn);
    queued.set(id, true); // before raf: a host that runs the callback synchronously must find the entry to clear
    raf(() => {
      queued.delete(id);
      compute(id);
    });
  }

  return Object.freeze({ classifyRow, governing, shouldShow, latestFallback, configure, update, unmount, owns, lastState });
});
