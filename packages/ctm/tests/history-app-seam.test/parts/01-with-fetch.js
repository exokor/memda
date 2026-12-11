'use strict';
// @test-inputs: ../../../public/js/history-scroller.js
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const PROMPT_P1 = '  please walk through the failing check and report the full result here';
const PROMPT_P2 = '  and tell me whether it is the same issue we already noted earlier';
const ANCHOR_LIVE_ROW = 'a live screen row with no twin in the transcript, long enough to vote';



function sgr(code, text) { return `\x1b[${code}m${text}\x1b[0m`; }

// history-scroller.js needs a DOM, so it is loaded into a
// vm context with a hand-rolled element tree (same approach as terminal-history-viewport.test.js).
// The scroller fake clamps scrollTop like a browser does: [0, scrollHeight - clientHeight],
// where scrollHeight = spacer height + the .xterm's height (= the pane, `height:100%`).
function fakeEl(tag) {
  const listeners = {};
  const el = {
    tagName: tag, style: {}, dataset: {}, children: [], parentNode: null, className: '', tabIndex: 0, _listeners: listeners,
    appendChild(child) { el.children.push(child); child.parentNode = el; return child; },
    removeChild(child) { const at = el.children.indexOf(child); if (at >= 0) el.children.splice(at, 1); child.parentNode = null; },
    addEventListener(type, fn, capture) { (listeners[type] = listeners[type] || []).push({ fn, capture: !!capture }); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((l) => l.fn !== fn); },
    focus() { el._focused = true; },
    querySelector(sel) {
      const cls = sel.replace(/^\./, '');
      for (const child of el.children) {
        if (child.className === cls) return child;
        const deep = child.querySelector(sel);
        if (deep) return deep;
      }
      return null;
    },
    fire(type, ev) { for (const l of (listeners[type] || []).slice()) l.fn(ev); },
  };
  return el;
}

// `sourceOverride` is a test-only seam: undefined (every existing caller, and every caller that passes no
// second argument at all) reads the real public file, exactly as before. A string lets ONE test load the
// same reader with a single statement deliberately mutated, so the reader under test is still the real one.
function loadScroller(extra, sourceOverride) {
  const source = sourceOverride === undefined
    ? fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'history-scroller.js'), 'utf8')
    : sourceOverride;
  const box = Object.assign({
    console, document: { createElement: (tag) => fakeEl(tag) },
    setTimeout: (...a) => globalThis.setTimeout(...a), clearTimeout: (...a) => globalThis.clearTimeout(...a), // resolved per call so node's mock timers apply
    HistoryTranscriptPages: S.Pages, HistoryAppSeam: S.HistoryAppSeam, HistoryPageFetch: S.HistoryPageFetch, HistorySegments: S.HistorySegments,
  }, extra || {});
  vm.createContext(box);
  vm.runInContext(source, box, { filename: 'history-scroller.js' });
  return { HS: box.HistoryScroller, box };
}
function paneRestorer(t, restore) {
  const owner = S.paneOwners.get(t);
  assert.ok(owner, 'a stateful pane must register ownership before its restorer');
  owner.restorers.push(restore);
}
function fakeScrollerPane({ pane = 432, rh = 18, liveRows = 24, HSbox } = {}, t) {
  assert.equal(typeof (t && t.after), 'function', 'fakeScrollerPane requires an owning TestContext as its second argument');
  const container = fakeEl('div');
  const scroller = fakeEl('div');
  scroller.className = 'ctm-term-scroller';
  const xterm = fakeEl('div');
  xterm.className = 'xterm';
  xterm.style.flex = '1'; xterm.style.height = '0';
  scroller.appendChild(xterm); container.appendChild(scroller);
  let top = 0;
  scroller.clientHeight = pane;
  Object.defineProperty(scroller, 'scrollHeight', { get() {
    const spacer = scroller.children.find((ch) => ch.className === 'ctm-history-spacer');
    return (spacer ? parseFloat(spacer.style.height) || 0 : 0) + pane;
  } });
  Object.defineProperty(scroller, 'scrollTop', {
    get() { return top; },
    set(v) { top = Math.max(0, Math.min(scroller.scrollHeight - pane, Number(v) || 0)); },
  });
  scroller.scrollBy = ({ top: dy }) => { scroller.scrollTop = scroller.scrollTop + dy; scroller._scrollByCalls = (scroller._scrollByCalls || 0) + 1; };
  scroller.scrollTo = ({ top: y }) => { scroller.scrollTop = y; };
  // The reader never subscribes to the live terminal's writes any more (the painted rows arrive with the frames); a subscription is counted.
  const live = { container, writeSubscriptions: 0, inputs: [], term: { rows: liveRows, cols: 80, blur() {}, focus() { live.focused = true; }, input(data, user) { live.inputs.push([data, user]); },
    onWriteParsed() { live.writeSubscriptions += 1; return { dispose() {} }; } } };
  const c = {
    sessionId: 'sess-1', active: false, cfg: { pageRows: 25 }, rowHeight: rh, termCols: 80, blockedKeystrokes: 0,
    _generation: 1, _transcriptDone: false, _transcriptModel: S.Pages.createModel({ pageRows: 25 }), _continuousSegment: true,
    getLive() { return live; },
    _syncAffordanceChip() {}, _notifySegmentChange() {},
    _mountChipText() { return null; },
    _onScroll() { c._onScrollCalls = (c._onScrollCalls || 0) + 1; },
    _buildHistoryTerm() {
      c.term = { rows: 1, cols: 80, resize(cols, rows) { this.cols = cols; this.rows = rows; }, write() {}, dispose() {} };
      c.rowHeight = rh;
    },
    _queueAcknowledgedPaint(payload) { c._lastPayload = payload; },
    _renderTranscript() { S.renderTranscript(c); },
    exit() { c.active = false; c._exitCount = (c._exitCount || 0) + 1; S.resetContinuous(c); },
    _emitSeamCrossing(from, to) { (c._crossings = c._crossings || []).push({ from, to, ...S.HistoryAppSeam.joinDiag(c) }); },
  };
  let owned = S.paneOwners.get(t);
  if (!owned) {
    owned = { panes: [], restorers: [] };
    S.paneOwners.set(t, owned);
    t.after(async () => {
      const errors = [];
      const check = (fn) => {
        try { fn(); } catch (error) { errors.push(error); } // REPORT: every teardown error is retained in the AggregateError below
      };
      try {
        // Close every sibling before yielding: an already queued frame must see them all inactive.
        for (const pane of owned.panes) {
          check(() => { if (pane.active || pane._hs) pane.exit({ silent: true }); });
          if (pane._transcriptAborters) {
            for (const index of pane._transcriptAborters.keys()) check(() => S.HistoryPageFetch.abortTranscriptPage(pane, index));
          }
          if (pane._aborters) for (const aborter of pane._aborters) check(() => aborter.abort());
        }
        try { await flush(); } catch (error) { errors.push(error); } // REPORT: draining failures join the same teardown error report
        for (const pane of owned.panes) {
          check(() => assert.equal(pane.active, false, 'the fixture owner must close its reader'));
          check(() => assert.equal(!!pane._hs, false, 'the fixture owner must unmount its reader'));
          check(() => assert.ok(pane._seamRetryTimer == null, 'the fixture owner must cancel its seam retry'));
          for (const name of ['_pageRetry', '_transcriptAborters', '_aborters']) {
            check(() => { if (pane[name]) assert.equal(pane[name].size, 0, `the fixture owner must drain ${name}`); });
          }
        }
      } finally {
        for (let index = owned.restorers.length - 1; index >= 0; index -= 1) {
          try { await owned.restorers[index](); } catch (error) { errors.push(error); } // REPORT: restoration failures are retained while the remaining restorers still run
        }
        owned.panes.length = 0;
        owned.restorers.length = 0;
        S.paneOwners.delete(t);
      }
      if (errors.length) throw new AggregateError(errors, 'owned history pane teardown failed');
    });
  }
  owned.panes.push(c);
  void HSbox;
  return { c, live, container, scroller, xterm };
}

function mountedPane(opts, t) {
  assert.equal(typeof (t && t.after), 'function', 'mountedPane requires an owning TestContext as its second argument');
  const scrollerSource = opts && opts.scrollerSource != null ? opts.scrollerSource : undefined;
  const { HS, box } = loadScroller(undefined, scrollerSource);
  const pane = fakeScrollerPane(opts, t);
  box.TerminalHistoryViewport = { get: () => pane.c };
  // resetContinuous/exitContinuous run in the outer realm and resolve the scroller via require().
  const result = HS.mountScroller(pane.c, pane.live, Object.assign({ deltaYPx: 120 }, (opts && opts.mount) || {}));
  pane.c.active = true;
  return Object.assign(pane, { HS, box, result });
}

// Minimal fake controller for renderTranscript -- no DOM/xterm needed: just plain fields/
// methods the function itself reads/calls (term.resize/write, spacerEl/windowEl.style,
// _queueAcknowledgedPaint, _notifySegmentChange).
function fakeContinuousController(model) {
  const c = {
    term: {
      rows: 0, cols: 80,
      resize(cols, rows) { this.cols = cols; this.rows = rows; },
      write() {},
    },
    rowHeight: 17,
    termCols: 80,
    spacerEl: { style: {} },
    windowEl: { style: {} },
    _transcriptModel: model,
    _continuousSegment: true,
    _generation: 1, // a known numeric lifecycle generation: an acknowledgement can be proven against it
    _painted: null,
    _lastPayload: null,
    _queueAcknowledgedPaint(payload) { c._lastPayload = payload; },
    _notifySegmentChange() {},
  };
  return c;
}

function prefetchController({ buffer, session } = {}) {
  const active = buffer || { type: 'normal', baseY: 120, viewportY: 120 };
  const liveSession = session || {};
  const term = {
    buffer: { active },
    _core: { coreMouseService: { activeProtocol: 'NONE', activeEncoding: 'DEFAULT' } },
  };
  const c = {
    active: false,
    _continuousPrefetchInFlight: false,
    _continuousPrefetchBody: { preserved: true },
    _generation: 7,
    cfg: { pageRows: 25 },
    getLive() { return { term, session: liveSession }; },
    _transcriptUrl(cursor, rows, direction) {
      c._prefetchUrlArgs = { cursor, rows, direction };
      return '/api/session/preflight/history-window?cursor=' + String(cursor) + '&rows=' + String(rows) + '&direction=' + String(direction);
    },
  };
  return { c, term, session: liveSession };
}

async function withFetchStub(fn) {
  const originalFetch = global.fetch;
  const requests = [];
  global.fetch = async (url, options) => {
    requests.push({ url, options });
    return { json: async () => ({ ok: true, rows: ['prefetched row'] }) };
  };
  try {
    await fn(requests);
  } finally {
    global.fetch = originalFetch;
  }
}

// ---- Page 0 is the seam page, landed through one function ----
// A mounted reader whose live terminal reports `screen.rows` as its screen (the serializer is stubbed on
// globalThis, where history-app-seam.js resolves it first; restored when the test ends).
function seamPane(t, screen, opts) {
  const p = mountedPane(Object.assign({ pane: 432, rh: 18, liveRows: 24, mount: { deltaYPx: 120 } }, opts || {}), t);
  const c = p.c;
  c.active = true; c._aborters = new Set(); c._transcriptAborters = new Map(); c.requestCount = 0;
  c._transcriptUrl = (cursor, rows, direction) => `/h?cursor=${cursor}&dir=${direction}`;
  p.live.term.buffer = { active: { viewportY: 0 } };
  const before = globalThis.LiveRowsSerializer;
  globalThis.LiveRowsSerializer = { serializeLiveRows: () => screen.rows };
  paneRestorer(t, () => { if (before === undefined) delete globalThis.LiveRowsSerializer; else globalThis.LiveRowsSerializer = before; });
  return p;
}

/** A mounted reader whose page 0 (100 rows / 1000 source bytes, 9000 bytes older) is resident. */
function pagedPane(opts, t) {
  assert.equal(typeof (t && t.after), 'function', 'pagedPane requires an owning TestContext as its second argument');
  const p = mountedPane(Object.assign({ pane: 432, rh: 18, liveRows: 24, mount: { deltaYPx: 120, prefetched: S.sourceBody(100, 9000, 10000) } }, opts || {}), t);
  const c = p.c;
  c.active = true; c._aborters = new Set(); c._transcriptAborters = new Map(); c.requestCount = 0;
  c._transcriptUrl = (cursor, rows, direction) => `/h?cursor=${cursor}&dir=${direction}`;
  c.beacons = [];
  c.sendDiag = (details, event) => c.beacons.push({ event, details });
  return p;
}
async function flush() { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); }

// ===========================================================================
// The seam follows the live screen.
// ===========================================================================
// A mounted reader whose page 0 is `rawRows` cut against `screenRows`, the viewport one pane above the
// seam. Frames are collected (`runFrames` runs them), renders and toasts are counted, page 0 is the only
// known page and nothing older is asked for.
function followPane(t, rawRows, screenRows, opts) {
  const screen = { rows: screenRows };
  const p = seamPane(t, screen, opts);
  const c = p.c;
  p.screen = screen;
  c._transcriptUrl = (cursor, rows, direction) => `/h?cursor=${cursor}&maxRows=${rows}&dir=${direction}`;
  p.frames = [];
  p.box.requestAnimationFrame = (fn) => p.frames.push(fn);
  // The seam's timers call the scroller module the outer realm loaded (not the vm copy `p.HS`): same frames.
  const rafBefore = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = p.box.requestAnimationFrame;
  paneRestorer(t, () => { if (rafBefore === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = rafBefore; });
  p.runFrames = () => { const frames = p.frames.splice(0); frames.forEach((fn) => fn()); return frames.length; };
  S.landSeamPage(c, S.bodyOf(rawRows, opts && opts.body), { reason: 'entry' });
  c._transcriptDone = true; // nothing older is asked for: the only requests are the ones under test
  p.renders = 0;
  const render = c._renderTranscript;
  c._renderTranscript = () => { p.renders += 1; render(); };
  p.toasts = [];
  c._toastRefusal = (reason, text) => p.toasts.push([reason, text]);
  p.scroller.scrollTop = parseFloat(c.spacerEl.style.height) - 432;
  return p;
}
async function withFetch(handler, fn) {
  const originalFetch = global.fetch;
  const urls = [];
  global.fetch = async (url) => { urls.push(url); return handler(url); };
  try { await fn(urls); } finally { global.fetch = originalFetch; }
}
// A controller that acknowledges every paint at once (like a terminal whose write callback ran) and records each payload.
function paintController(t, model, opts) {
  const o = Object.assign({ liveRows: 5, scrollTop: 0, pane: 170 }, opts || {});
  const c = fakeContinuousController(model);
  c.sessionId = 'painted-seam-' + (S.paintedSessionCount += 1);
  c.scrollEl = { scrollTop: o.scrollTop, clientHeight: o.pane };
  c.getLive = () => ({ term: { rows: o.liveRows } });
  c.payloads = [];
  c.ack = true;
  // Mirrors terminal-history-viewport.js's own contract: `_pendingPaint` KEEPS the payload after the
  // write's callback runs, while `_painted` advances -- so an "outstanding" paint is the difference
  // between the two, not `_pendingPaint != null`. `onPainted` runs in the write's own callback.
  c._queueAcknowledgedPaint = (payload, retry, onPainted) => {
    if (payload === c._painted) return false;
    c.payloads.push(payload);
    c._pendingPaint = payload;
    if (c.ack) { c._painted = payload; if (onPainted) onPainted(); }
    return true;
  };
  t.after(() => S.PaintedRows.drop(c.sessionId));
  return c;
}
function timePane(t) {
  const p = seamPane(t, S.timeScreen());
  S.PaintedRows.noteFrame({ id: p.c.sessionId }, { epoch: 4, top: 140, pinned: 0, floor: 0, from: 100, rows: S.timePainted(), breaks: [{ at: 120, reason: 'holds' }] });
  paneRestorer(t, () => S.PaintedRows.drop(p.c.sessionId));
  return p;
}
function r4Pane(t) {
  const painted = Array.from({ length: 14 }, (_, i) => S.timePaintedOnly(i)) // documents 0..13: the turn before the prompt
    .concat(['', PROMPT_P1, PROMPT_P2, '', '⏺ ANSWER-C']) // documents 14..18: the blank, the prompt (painted mid-stream), the blank that follows, the answer
    .concat(Array.from({ length: 10 }, (_, i) => S.r4CRow(i + 1))); // documents 19..28: the answer streaming in
  const p = seamPane(t, { rows: Array.from({ length: 20 }, (_, i) => S.r4CRow(i + 11)) }); // the live screen continues the C rows
  S.PaintedRows.noteFrame({ id: p.c.sessionId }, { epoch: 4, top: 29, pinned: 0, floor: 0, from: 0, rows: painted, breaks: [] });
  paneRestorer(t, () => S.PaintedRows.drop(p.c.sessionId));
  return p;
}

// ---- The incident, generated ------------------------------------------------
// The incident shape, built rather than quoted: a prompt, an answer holding a nine-row table, three Read calls (the renderer
// collapses them into ONE `tool` row), a compaction record (`chrome`) and a closing sentence. It is written to a temp transcript
// and read back through the SHIPPED file window, so the rows and their kinds are the fixture's own -- this file never types a row or a
// kind by hand. The app's screen redraws the table and the prose its own way (no indent, the box drawing gone, single spaces) and
// draws neither the Read row nor the compaction rows: exactly the shape that used to be relabelled "proven by time".
function incidentPage(t) {
  const tsz = (i) => new Date(1767225600000 + i * 1000).toISOString();
  const txt = (s) => [{ type: 'text', text: s }];
  const table = ['| file | lines | owner |', '| --- | --- | --- |']
    .concat(Array.from({ length: 9 }, (_, i) => `| lib/module-${i}.js | ${100 + i * 7} | platform |`)).join('\n');
  const records = [];
  let parent = null;
  const push = (r) => { records.push(r); parent = r.uuid; return r; };
  push({ type: 'user', uuid: 'u1', parentUuid: parent, sessionId: 'incident', timestamp: tsz(1), message: { role: 'user', content: txt('please summarise the table and read the three files') } });
  push({ type: 'assistant', uuid: 'a1', parentUuid: parent, sessionId: 'incident', timestamp: tsz(2), message: { role: 'assistant', content: txt(`Here is the summary:\n\n${table}\n\nI will read the three files.`) } });
  for (const i of [1, 2, 3]) {
    push({ type: 'assistant', uuid: `t${i}`, parentUuid: parent, sessionId: 'incident', timestamp: tsz(2 + i), message: { role: 'assistant', content: [{ type: 'tool_use', id: `tool-${i}`, name: 'Read', input: { file_path: `lib/module-${i}.js` } }] } });
    push({ type: 'user', uuid: `r${i}`, parentUuid: `t${i}`, sessionId: 'incident', timestamp: tsz(2 + i), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tool-${i}`, content: 'line one of the file\nline two of the file' }] } });
  }
  push({ type: 'user', uuid: 'c1', parentUuid: parent, sessionId: 'incident', timestamp: tsz(6), isCompactSummary: true, message: { role: 'user', content: txt('Summary: the platform team owns the modules.') } });
  push({ type: 'assistant', uuid: 'a2', parentUuid: parent, sessionId: 'incident', timestamp: tsz(7), message: { role: 'assistant', content: txt("The three files are read; the modules are the platform team's.") } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-seam-incident-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'incident.jsonl');
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const res = S.Lane.getClaudeTranscriptFileWindow([{ provider: 'claude', jsonl_path: file, mtime_ms: 1 }],
    { sessionId: 'incident', cursorSecret: 's'.repeat(40), cols: 171, maxRows: 500, tzOffsetMinutes: 0, direction: 'older' });
  return { rows: res.rows, kinds: res.items.map((item) => item.kind) };
}

// The generator's own PRNG (same shape as the fuzz in tests/history-painted-rows.test.js, fixed seed).
function acRng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let x = Math.imul(a ^ (a >>> 15), 1 | a); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; }; }

// An older page that lands EMPTY inserts no rows, so the viewport never moves and no scroll event follows:
// the landing itself has to ask for the next page, or the chain (each page needs the previous one's
// olderCursor) stops with the skeleton still showing. Frames are driven by hand; nothing scrolls.
function frameDriver(t, p) {
  const frames = [];
  const rafBefore = globalThis.requestAnimationFrame;
  p.box.requestAnimationFrame = (fn) => frames.push(fn);
  globalThis.requestAnimationFrame = p.box.requestAnimationFrame; // the seam calls the scroller module the outer realm loaded
  paneRestorer(t, () => { if (rafBefore === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = rafBefore; });
  return { frames, run: async () => { let n = 0; while (frames.length && n < 50) { frames.splice(0).forEach((fn) => fn()); n += 1; await flush(); } return n; } };
}

// A timer win by EITHER progress scheduler is reported once per entry.
function fallbackBeacons(c) { return c.beacons.filter((b) => b.event === 'history-render-fallback'); }
// The painted region a refresh proves on: document rows [from, top); its rows [k, k+3) are the
// transcript's own rows k..k+2 (the one provable twin), the rest are the reader's own rows.
function anchorPaintedRegion(rows, from, top, k) {
  return Array.from({ length: top - from }, (_, i) => (from + i >= k && from + i < k + 3
    ? rows[from + i]
    : `painted row ${from + i} of the reader, long enough to vote`));
}
// A mounted continuous reader whose entry landing proved nothing: join `none`, the whole raw page 0 shown.
function anchorPane(t, rawRows) {
  S.PaintedRows.drop('sess-1'); // the shared harness session: never inherit another test's painted rows
  const p = followPane(t, rawRows, [ANCHOR_LIVE_ROW], { body: { items: S.idItems(0, rawRows.length) } });
  p.c.sessionId = 'sess-landing-anchor-' + (S.anchorSessions += 1);
  paneRestorer(t, () => S.PaintedRows.drop(p.c.sessionId));
  return p;
}
// The refresh answer: the same page 0 (its first row unchanged), landed as a 'refresh'.
function refreshLanding(c, rows) {
  return S.HistoryAppSeam.applyTranscriptWindowBody(c, S.bodyOf(rows, { items: S.idItems(0, rows.length) }), 200, { index: 0, direction: 'older', cursor: null, reason: 'refresh' });
}

// Counts the beacon's own coalescing timers (1100 ms) while the test runs, so "no timer is left pending"
// is measured rather than assumed. Registered AFTER a mock-timers reset restorer, so it is unwrapped first.
//
// The optional `observer` array is a test-only witness of the REAL timer lifetime, because the count alone
// is not evidence: after unmountScroller, flushBigScroll sets `c._bigScrollDiag = null`, so a timer that was
// never actually cleared still produces no later beacon (its callback becomes a no-op). The observer records
// one `arm` per issued timer (with the handle the sandbox really got back), a `clear` only when an actual
// clearTimeout reached that same handle, and a `fire` every time the issued callback really ran. The wrapper
// forwards the original function, its `this`/arguments and the issued handle unchanged, so the reader behaves
// identically with and without an observer, and the return value is still the array of armed delays.
function countCoalescingTimers(t, delayMs, observer) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const armed = [];
  const pending = new Map(); // the handle the sandbox really holds -> the record for that one issued timer
  let issued = 0;
  globalThis.setTimeout = function (fn, ms, ...rest) {
    if (ms !== delayMs || typeof fn !== 'function') return realSetTimeout.call(this, fn, ms, ...rest);
    const record = { id: (issued += 1), delayMs, fires: 0, clears: 0 };
    const fired = function (...args) {
      // Recorded UNCONDITIONALLY, off the closure: a later map deletion must never blind a callback that ran.
      record.fires += 1;
      if (observer) observer.push({ type: 'fire', id: record.id, record });
      return Reflect.apply(fn, this, args);
    };
    const handle = realSetTimeout.call(this, fired, ms, ...rest);
    pending.set(handle, record);
    armed.push(ms);
    if (observer) observer.push({ type: 'arm', id: record.id, handle, record });
    return handle;
  };
  globalThis.clearTimeout = function (handle) {
    const record = pending.get(handle);
    const result = realClearTimeout.call(this, handle);
    if (record) {
      // Only this record's binding goes: a reused handle is never someone else's cancellation.
      if (pending.get(handle) === record) pending.delete(handle);
      record.clears += 1;
      if (observer) observer.push({ type: 'clear', id: record.id, handle, record });
    }
    return result;
  };
  // Both globals come back with ONE restorer, so the mock-timers reset registered before it still runs last.
  paneRestorer(t, () => { globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout; });
  return armed;
}

// The witness (and its negative control) assert: the ONE timer the episode issued was cancelled for
// real -- exactly one actual clearTimeout against the issued handle -- and its callback never ran. Both
// halves come from the observer, never from the production flags: `c._bigScrollDiag === null` is true after
// the unmount flush whether or not the timer was actually cleared.
function assertIssuedTimerCancelled(observer, label) {
  const arms = observer.filter((e) => e.type === 'arm');
  assert.equal(arms.length, 1, `${label}: the episode must issue exactly one coalescing timer, saw ${arms.length}`);
  const record = arms[0].record;
  const clears = observer.filter((e) => e.type === 'clear' && e.record === record);
  assert.equal(clears.length, 1, `${label}: the issued timer was never actually cleared -- no clearTimeout reached the issued handle (saw ${clears.length})`);
  assert.equal(record.fires, 0, `${label}: the issued timer's callback ran ${record.fires} time(s) instead of being cancelled`);
  assert.equal(observer.filter((e) => e.type === 'fire' && e.record === record).length, 0, `${label}: no fired callback may be observed for the issued timer`);
}

// A pane whose viewport sits above the oldest known page (the chain-advance shape), with the page
// fetch stubbed so nothing ever lands: every runFetchAhead advances the chain once.
function chainPane(t) {
  const p = pagedPane(undefined, t);
  p.started = [];
  p.box.HistoryAppSeam = Object.assign({}, S.HistoryAppSeam, {
    fetchTranscriptPage: (c, index) => p.started.push(index),
    clearFailedPage: S.HistoryAppSeam.clearFailedPage,
  });
  // Well above the oldest known page: `pagesForRows` names only virtual indices there (whose plan is null),
  // so `started` stays 0 and the chain advance is the one that fetches (the shape the incident had).
  const est = S.Pages.offsetOfPage(p.c._transcriptModel, 0);
  p.scroller.scrollTop = Math.max(0, (est - 500) * 18);
  return p;
}
exports.sgr = sgr;
exports.fakeEl = fakeEl;
exports.loadScroller = loadScroller;
exports.paneRestorer = paneRestorer;
exports.fakeScrollerPane = fakeScrollerPane;
exports.mountedPane = mountedPane;
exports.fakeContinuousController = fakeContinuousController;
exports.prefetchController = prefetchController;
exports.withFetchStub = withFetchStub;
exports.seamPane = seamPane;
exports.pagedPane = pagedPane;
exports.flush = flush;
exports.followPane = followPane;
exports.withFetch = withFetch;
exports.paintController = paintController;
exports.timePane = timePane;
exports.r4Pane = r4Pane;
exports.incidentPage = incidentPage;
exports.acRng = acRng;
exports.frameDriver = frameDriver;
exports.fallbackBeacons = fallbackBeacons;
exports.anchorPaintedRegion = anchorPaintedRegion;
exports.anchorPane = anchorPane;
exports.refreshLanding = refreshLanding;
exports.countCoalescingTimers = countCoalescingTimers;
exports.assertIssuedTimerCancelled = assertIssuedTimerCancelled;
exports.chainPane = chainPane;
