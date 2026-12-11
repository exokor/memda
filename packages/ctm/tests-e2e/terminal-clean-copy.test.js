'use strict';

// The terminal-clean-copy proof:
// the browser proof that Cmd+C over a CTM terminal now yields the
// REPLY's own text (T1) or the cleaned screen (T2), and that "Copy reply" writes the answer as
// plain + HTML.
//
// What is REAL here:
//   * the terminal is the VENDORED xterm (`public/js/vendor/xterm-6.0.0-ctm.js`) driven through its
//     real public API -- `Terminal.open/write/select/selectLines/getSelection/getSelectionPosition`
//     and `buffer.active.getLine().getCell()` -- so T2 is exercised against real buffer cells (wide
//     pairs in the CJK fixtures, trailing blanks, rows the TUI hard-wrapped), never a string model;
//   * `public/js/terminal/clean-copy.js` and `public/js/terminal/clean-copy-wire.js` are read off
//     disk and served over http from the same `public/` tree the app boots from, and the fixture rows
//     are the checked-in goldens (`tests/golden/clean-copy/*.json`);
//   * the copy itself is a real DOM `copy` event (a `ClipboardEvent` carrying a real `DataTransfer`)
//     dispatched at xterm's own textarea, so the capture-phase listener on the container and the
//     vendored handler's bubble-phase listener are both genuinely wired.
//
// What is stubbed, and why: the CONVERSATION PAGE (`window._fetchConversationPage`, the app's own
// global) and the CLIPBOARD (`navigator.clipboard`), because the assertions ARE the payload those
// seams receive. Nothing here intercepts a module or re-implements the clean-copy logic.
//
// The CTM server comes from the scheduler lease (tests/helpers/server-fixture.js#startServer); the
// file's own two loopback listeners bind port 0 and read `.address().port`, since
// nothing needs their numbers before the bind. 3456/3457 are never touched. Every wait is
// `waitFor`-bounded by this file's hang guard, never a sleep.
//
// This file also carries the folded-in path-parity boot test (its own `parity*` helpers, its own
// CTM server, and its own single `test()`); see the section header near the bottom. It was folded in
// from `tests-e2e/path-parity-boot.test.js` to stay inside the tests-e2e file ceiling.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
// The pure module, loaded exactly as the unit tests load it: the oracle every browser assertion is
// held against (never a second implementation of the strip/join rules).
const CleanCopy = require('../public/js/terminal/clean-copy.js');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
const CTM_ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(CTM_ROOT, 'public');
const GOLDEN_DIR = path.join(CTM_ROOT, 'tests', 'golden', 'clean-copy');
// The harness screenshot directory.
const REPORT_DIR = process.env.TERMINAL_CLEAN_COPY_SCREENSHOT_DIR || os.tmpdir();
const SCREENSHOT_PATH = path.join(REPORT_DIR, 'terminal-clean-copy-harness.png');

// --- browser discovery (the ONE allowed skip: chromium is genuinely absent) -----------------------
// A hermetic test child runs under a fake $HOME (tools/lib-test-env.js), so playwright's browser cache —
// resolved from $HOME — is empty even though the host has chromium. Resolve the real cache the way the
// OS user record does and export it BEFORE the first require('playwright').
function ensureBrowserCache() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return;
  let home = process.env.CTM_TEST_REAL_HOME;
  if (!home) { try { home = os.userInfo().homedir; } catch { home = ''; } }
  if (!home) return;
  const candidate = process.platform === 'darwin' ? path.join(home, 'Library', 'Caches', 'ms-playwright')
    : process.platform === 'win32' ? path.join(home, 'AppData', 'Local', 'ms-playwright')
      : path.join(home, '.cache', 'ms-playwright');
  if (fs.existsSync(candidate)) process.env.PLAYWRIGHT_BROWSERS_PATH = candidate;
}

function chromiumMissingReason() {
  ensureBrowserCache();
  let playwright;
  try { playwright = require('playwright'); } catch (err) { return `require('playwright') threw: ${err.message}`; }
  try {
    const exe = playwright.chromium.executablePath();
    return fs.existsSync(exe) ? null : `chromium executable missing: ${exe}`;
  } catch (err) {
    return `executablePath() threw: ${err.message}`;
  }
}

// --- fixtures -----------------------------------------------------------------------------------

function readFixture(name) {
  return JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, name), 'utf8'));
}

/** The conversation-page v4 shape `_fetchConversationPage` resolves (lib/conversation-page-v4.js). */
function pageWithReply(source, key) {
  return {
    contractVersion: 4,
    status: 'ok',
    turns: [{ turnId: 'turn-1', entries: [{ kind: 'answer', stableKeys: [key], text: source }] }],
  };
}

// --- the harness page (served, never written to disk) --------------------------------------------
// It loads the SHIPPING scripts (`/js/vendor/xterm-6.0.0-ctm.js`, `/js/terminal/clean-copy.js`,
// `/js/core/client-platform.js`, `/js/terminal/clean-copy-wire.js`) and installs only the two app globals the wire module reads.

const HARNESS_PATH = '/__terminal-clean-copy-harness.html';
const HARNESS_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>terminal clean copy harness</title>
<style>
  #host { width: 900px; height: 320px; background: #101014; color: #e6e6e6; font: 14px monospace; }
  #host .xterm { position: relative; }
</style>
</head>
<body>
<div id="host"></div>
<script src="/js/vendor/xterm-6.0.0-ctm.js"></script>
<script src="/js/terminal/clean-copy.js"></script>
<script src="/js/core/client-platform.js"></script>
<script src="/js/terminal/clean-copy-wire.js"></script>
<script>
(function () {
  var host = document.getElementById('host');
  var state = {
    term: null, uninstall: null, sessionId: null,
    fetch: { mode: 'ok', payload: null, calls: 0, lastArgs: null },
    toasts: [], clip: { texts: [], items: [], execCalls: 0 }, errors: [], clipboardStubbed: false, execMode: 'ok',
  };
  window.__cc = state;

  // The wire warms the reply cache ONLY for the VIEWED session. The app names that
  // session with window.CTMViewedSessionId (index.html:3508-3510, i.e. state.activeTab); here it
  // tracks the session under test, so the install in setup() IS the viewed pane's install -- the
  // existing "cache is warm ahead of the copy" assertions keep their meaning.
  Object.defineProperty(window, 'CTMViewedSessionId', {
    configurable: true,
    get: function () { return state.sessionId || ''; },
  });

  // The app globals the wire module reads: the real page's conversation fetch and its toast.
  window._fetchConversationPage = function (sessionId, opts) {
    state.fetch.calls += 1;
    state.fetch.lastArgs = { sessionId: sessionId, fresh: !!(opts && opts.fresh) };
    if (state.fetch.mode === 'throw') throw new Error('conversation fetch blocked');
    if (state.fetch.mode === 'reject') return Promise.reject(new Error('conversation fetch blocked'));
    if (state.fetch.mode === 'pending') return new Promise(function () {});
    return Promise.resolve(state.fetch.payload);
  };
  window.showToast = function (message) { state.toasts.push(String(message)); };

  // The clipboard is a seam here: the assertions ARE the payload it receives.
  function installClipboardStub() {
    state.clip = { texts: [], items: [], execCalls: 0 };
    var clip = {
      writeText: function (text) { state.clip.texts.push(String(text)); return Promise.resolve(); },
      write: function (items) {
        var item = items && items[0];
        var types = item && item.types ? Array.prototype.slice.call(item.types) : [];
        return Promise.all(types.map(function (type) {
          return item.getType(type).then(function (blob) { return blob.text(); }).then(function (text) {
            return { type: type, text: text };
          });
        })).then(function (records) { state.clip.items.push(records); });
      },
    };
    try {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clip });
    } catch (error) {
      state.errors.push('clipboard stub: ' + error.message);
      try { navigator.clipboard.writeText = clip.writeText; } catch (error2) { state.errors.push('clipboard fallback: ' + error2.message); }
    }
    state.clipboardStubbed = !!(navigator.clipboard && navigator.clipboard.writeText === clip.writeText);
    return state.clipboardStubbed;
  }
  installClipboardStub();

  // The RICH write path: terminalCopyReply fills both flavours through a one-shot capture
  // copy listener and runs it with document.execCommand('copy'). Only the browser CALL is stubbed --
  // a real ClipboardEvent is dispatched, so the wire's own listener is what produces the payload.
  // state.execMode = 'reject' models a browser that refuses the synchronous copy (the fallback case).
  document.execCommand = function (command) {
    if (command !== 'copy') return false;
    state.clip.execCalls += 1;
    if (state.execMode !== 'ok') return false;
    var transfer = new DataTransfer();
    var event = new ClipboardEvent('copy', { clipboardData: transfer, bubbles: true, cancelable: true });
    document.dispatchEvent(event);
    if (!event.defaultPrevented) return false;
    state.clip.items.push(Array.prototype.slice.call(transfer.types || []).map(function (type) {
      return { type: type, text: transfer.getData(type) };
    }));
    return true;
  };

  state.setPref = function (value) {
    try {
      if (value === null) localStorage.removeItem('ctm.terminalCleanCopy');
      else localStorage.setItem('ctm.terminalCleanCopy', String(value));
      return localStorage.getItem('ctm.terminalCleanCopy');
    } catch (error) { state.errors.push('setPref: ' + error.message); return null; }
  };

  state.setMarkdown = function (on) {
    if (on) {
      window.marked = { parse: function (md) { return '<p>' + md + '</p>'; } };
      window.DOMPurify = { sanitize: function (html) { return html; } };
    } else {
      window.marked = undefined;
      window.DOMPurify = undefined;
    }
    return { marked: typeof window.marked, purify: typeof window.DOMPurify };
  };

  // A fresh terminal, a fresh install, the given rows written through the real parser.
  state.setup = function (opts) {
    if (state.uninstall) { try { state.uninstall(); } catch (error) { state.errors.push('uninstall: ' + error.message); } }
    state.uninstall = null;
    if (state.term) { try { state.term.dispose(); } catch (error) { state.errors.push('dispose: ' + error.message); } }
    state.term = null;
    host.innerHTML = '';
    state.fetch.calls = 0;
    state.fetch.lastArgs = null;
    state.toasts = [];
    state.clip = { texts: [], items: [], execCalls: 0 };
    var term = new window.Terminal({ cols: opts.cols, rows: opts.rowsCount || 24, scrollback: 200 });
    term.open(host);
    state.term = term;
    state.sessionId = String(opts.sessionId);
    state.uninstall = window.installTerminalCleanCopy(term, host, state.sessionId);
    return new Promise(function (resolve) {
      term.write(opts.rows.join('\\r\\n') + '\\r\\n', function () { resolve(true); });
    });
  };

  state.selectLines = function (from, to) { state.term.selectLines(from, to); return state.term.getSelection(); };
  state.select = function (col, row, length) { state.term.select(col, row, length); return state.term.getSelection(); };
  state.selection = function () { return state.term.getSelection(); };
  state.selectionPosition = function () { return state.term.getSelectionPosition(); };
  state.rowText = function (row) {
    var line = state.term.buffer.active.getLine(row);
    return line ? line.translateToString(true) : null;
  };
  // The row as a list of display COLUMNS (one entry per cell, wide glyphs keep their two cells), so a
  // test can say which column a selection landed on without a grapheme-width assumption.
  state.rowCells = function (row) {
    var buffer = state.term.buffer.active;
    var line = buffer.getLine(row);
    if (!line) return null;
    // The public IBuffer carries no cols of its own in the vendored xterm (its own keys are type and
    // _buffer); the width is the terminal's, exactly as the wire module reads it.
    var cols = state.term.cols;
    var cells = [];
    for (var x = 0; x < cols; x++) {
      var cell = line.getCell(x);
      cells.push(cell ? cell.getChars() : '');
    }
    return cells;
  };
  state.cleanCopyText = function () { return window.terminalCleanCopyText(state.term, state.sessionId); };
  state.replySource = function () {
    var source = window.terminalReplySource(state.sessionId);
    return { replies: source.replies, fetchedAt: source.fetchedAt };
  };
  state.replyForRow = function (row) { return window.terminalReplyForRow(state.sessionId, row); };
  state.copyReply = function (row) {
    return window.terminalCopyReply(state.sessionId, typeof row === 'number' ? { row: row } : undefined);
  };
  state.globals = function () {
    return {
      install: typeof window.installTerminalCleanCopy,
      text: typeof window.terminalCleanCopyText,
      reply: typeof window.terminalCopyReply,
      source: typeof window.terminalReplySource,
      forRow: typeof window.terminalReplyForRow,
      pure: typeof window.TerminalCleanCopy,
      terminal: typeof window.Terminal,
      menu: typeof window.terminalCleanCopyMenuHtml,
      menuAction: typeof window.terminalCleanCopyMenuAction,
      appendReply: typeof window.terminalAppendCopyReplyButton,
    };
  };

  // The copy: a real DOM copy event carrying a real DataTransfer, dispatched at xterm's own textarea
  // (which is inside the container the wire module listens on).
  state.dispatchCopy = function () {
    var transfer = new DataTransfer();
    var event = new ClipboardEvent('copy', { clipboardData: transfer, bubbles: true, cancelable: true });
    var target = state.term.textarea;
    target.dispatchEvent(event);
    return {
      plain: transfer.getData('text/plain'),
      html: transfer.getData('text/html'),
      types: Array.prototype.slice.call(transfer.types || []),
      prevented: event.defaultPrevented,
      target: target ? target.className : null,
    };
  };
})();
</script>
</body></html>`;

// --- the static host ----------------------------------------------------------------------------

const MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

/** A REAL http server serving the real `public/` tree byte for byte, plus the harness page. */
async function startStaticHost() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === HARNESS_PATH) {
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      res.end(HARNESS_HTML);
      return;
    }
    const rel = String(url.pathname).replace(/^\/+/, '');
    const file = path.join(PUBLIC_DIR, rel);
    if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(fs.readFileSync(file));
  });
  // Bind port 0 and read back the port the kernel gave us. The old `pickPort()` hand-out
  // returned a number nothing held (the scheduler lease path yields `server: null`, so the `probe`
  // close was a no-op), and a sibling listener in the shared 30000-30999 band could take it before
  // this bind -- the EADDRINUSE that failed every release campaign (the same
  // shape was fixed in path-parity-matrix / chrome-door-real-chrome). Nothing here needs a number before bind.
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  return { port, url: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** A fresh browser + page on the harness path, with page errors collected for the final assertion. */
async function openHarnessPage(browser, url) {
  const page = await browser.newPage({ viewport: { width: 960, height: 400 } });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error && error.message)));
  await page.goto(`${url}${HARNESS_PATH}`, { waitUntil: 'load', timeout: HANG_GUARD_MS });
  return { page, pageErrors };
}

// Capture the harness screenshot. It is a review artifact, never an
// assertion -- nothing in the repo reads SCREENSHOT_PATH (no golden, no gate/export consumer) -- so a Chromium
// capture refusal on a loaded host (`Page.captureScreenshot` -> "Unable to capture screenshot": the
// renderer is alive -- the fonts-ready probe it runs inside the page just answered -- but the
// compositor has no valid frame to copy) must not become the verdict on the behaviour asserted above.
// It is REPORTed as a diagnostic (silent-catch REPORT disposition), never swallowed silently, and the
// assertions in each test remain that test's only verdict.
async function captureHarnessScreenshot(page, t) {
  try {
    await page.screenshot({ path: SCREENSHOT_PATH });
    t.diagnostic(`clean-copy harness screenshot: ${SCREENSHOT_PATH}`);
  } catch (error) {
    /* expected: a loaded host can refuse Page.captureScreenshot; the screenshot is a review artifact
       and no assertion here reads it, so the capture failure is reported, not the verdict */
    t.diagnostic(`clean-copy harness screenshot FAILED (review artifact, not asserted): ${String(error && error.message)}`);
  }
}

let browser = null;
let site = null;

test.before(async () => {
  site = await startStaticHost();
  if (chromiumMissingReason()) return; // the per-test skip owns the message; nothing to launch
  const { chromium } = require('playwright');
  browser = await chromium.launch({ headless: true });
});

test.after(async () => {
  if (browser) await browser.close();
  if (site) await site.close();
});

// -------------------------------------------------------------------------------------------------
// Cmd+C copies the reply's own text (T1)
// -------------------------------------------------------------------------------------------------

test('Cmd+C over the blockquote golden copies the REPLY source as text/plain + sanitized text/html', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`chromium unavailable: ${missing}`); return; }
  const fx = readFixture('cn-blockquote-100.json');
  const { page, pageErrors } = await openHarnessPage(browser, site.url);
  try {
    const globals = await page.evaluate(() => window.__cc.globals());
    assert.deepEqual(globals, {
      install: 'function', text: 'function', reply: 'function',
      source: 'function', forRow: 'function', pure: 'object', terminal: 'function',
      menu: 'function', menuAction: 'function', appendReply: 'function',
    }, 'the serving page exposes the wire globals (incl. the menu + toggle seams) and the vendored Terminal');
    assert.equal(await page.evaluate(() => window.__cc.clipboardStubbed), true, 'the clipboard seam is stubbed');

    await page.evaluate(({ rows, cols, payload, sessionId }) => {
      window.__cc.setPref(null);      // Unset means ON
      window.__cc.fetch.mode = 'ok';
      window.__cc.fetch.payload = payload;
      window.__cc.setMarkdown(true);  // Both flavours available
      return window.__cc.setup({ rows, cols, sessionId });
    }, { rows: fx.rows, cols: fx.cols, payload: pageWithReply(fx.source, 'reply-1'), sessionId: 'ac2a-blockquote' });

    // The cache is filled ahead of the copy, through the app's own fetch global.
    await waitFor(async () => await page.evaluate(() => window.__cc.replySource().replies.length === 1), {
      label: 'reply cache warm',
    });
    const fetchArgs = await page.evaluate(() => window.__cc.fetch.lastArgs);
    assert.deepEqual(fetchArgs, { sessionId: 'ac2a-blockquote', fresh: true }, 'the refresh asks for a fresh page');

    const selection = await page.evaluate((last) => window.__cc.selectLines(0, last), fx.rows.length - 1);
    const tier = await page.evaluate(() => window.__cc.cleanCopyText());
    assert.equal(tier.tier, 'source', 'a warm cache takes T1');

    const copied = await page.evaluate(() => window.__cc.dispatchCopy());
    assert.equal(copied.prevented, true, 'the copy event was consumed');
    assert.deepEqual(copied.types.slice().sort(), ['text/html', 'text/plain'], 'both flavours were written');

    const hit = CleanCopy.matchSource(selection, [{ key: 'reply-1', text: fx.source }]);
    assert.ok(hit, 'the painted selection maps back onto the reply source');
    const span = fx.source.slice(hit.start, hit.end);
    assert.equal(copied.plain, CleanCopy.markdownToPlain(span).trim());
    assert.equal(copied.plain, CleanCopy.markdownToPlain(fx.source).trim(), 'the whole reply came back, not the screen');
    assert.equal(copied.html, '<p>' + span + '</p>');
    assert.ok(!copied.plain.includes('⏺') && !copied.plain.includes('│'), 'no screen decoration survives T1');
    assert.deepEqual(pageErrors, []);
    await captureHarnessScreenshot(page, t);
  } finally {
    await page.close();
  }
});

test('T1 keeps the reply own line break where T2 would join the wrapped screen rows', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`chromium unavailable: ${missing}`); return; }
  // A reply whose source breaks mid-sentence: the TUI paints it wrapped, so the screen rows have to be
  // rejoined with a space while the reply itself has a newline there. This is the case where the
  // two tiers differ, and it proves the copy took T1 rather than T2.
  const rows = ['⏺ Alpha beta', '  gamma delta.'];
  const source = 'Alpha beta\ngamma delta.';
  const { page, pageErrors } = await openHarnessPage(browser, site.url);
  try {
    await page.evaluate(({ rowList, payload, sessionId }) => {
      window.__cc.setPref(null);
      window.__cc.fetch.mode = 'ok';
      window.__cc.fetch.payload = payload;
      window.__cc.setMarkdown(true);
      return window.__cc.setup({ rows: rowList, cols: 40, sessionId });
    }, { rowList: rows, payload: pageWithReply(source, 'reply-wrap'), sessionId: 'ac2a-wrap' });
    await waitFor(async () => await page.evaluate(() => window.__cc.replySource().replies.length === 1), {
      label: 'reply cache warm',
    });
    await page.evaluate(() => window.__cc.selectLines(0, 1));
    const copied = await page.evaluate(() => window.__cc.dispatchCopy());
    assert.equal(copied.plain, source, 'T1 is the reply source, newline and all');
    const screenText = CleanCopy.cleanRows(CleanCopy.rowsFromStrings(rows));
    assert.equal(screenText, 'Alpha beta gamma delta.', 'T2 joins the wrapped rows');
    assert.notEqual(copied.plain, screenText, 'this fixture distinguishes T1 from T2');
    assert.equal(copied.html, '<p>' + source + '</p>');
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

// -------------------------------------------------------------------------------------------------
// A blocked reply fetch cannot delay the copy -- T2, synchronously
// -------------------------------------------------------------------------------------------------

test('with the reply fetch failing or hanging, the copy is the cleaned screen (T2), synchronously', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`chromium unavailable: ${missing}`); return; }
  const fx = readFixture('cn-paragraph-100.json');
  const t2 = CleanCopy.cleanRows(CleanCopy.rowsFromStrings(fx.rows));
  const { page, pageErrors } = await openHarnessPage(browser, site.url);
  try {
    for (const mode of ['throw', 'reject', 'pending']) {
      await page.evaluate(({ rows, cols, mode: fetchMode, sessionId }) => {
        window.__cc.setPref(null);
        window.__cc.fetch.mode = fetchMode;
        window.__cc.fetch.payload = null;
        window.__cc.setMarkdown(true);
        return window.__cc.setup({ rows, cols, sessionId });
      }, { rows: fx.rows, cols: fx.cols, mode, sessionId: `ac2b-${mode}` });
      await page.evaluate((last) => window.__cc.selectLines(0, last), fx.rows.length - 1);
      const source = await page.evaluate(() => window.__cc.replySource());
      assert.equal(source.replies.length, 0, `${mode}: the cache is cold`);
      const calls = await page.evaluate(() => window.__cc.fetch.calls);
      assert.ok(calls >= 1, `${mode}: the wire did try to fill the cache`);
      const copied = await page.evaluate(() => window.__cc.dispatchCopy());
      assert.equal(copied.plain, t2, `${mode}: T2 is the cleaned screen`);
      assert.equal(copied.html, '', `${mode}: no HTML flavour on T2`);
      assert.deepEqual(copied.types, ['text/plain'], `${mode}: text/plain only`);
      assert.equal(copied.prevented, true, `${mode}: the event was still consumed`);
      const tier = await page.evaluate(() => window.__cc.cleanCopyText());
      assert.equal(tier.tier, 'screen', `${mode}: the tier is T2`);
    }
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

// -------------------------------------------------------------------------------------------------
// The off switch leaves xterm's own copy untouched
// -------------------------------------------------------------------------------------------------

test("pref '0' leaves xterm's own copy alone, byte for byte", async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`chromium unavailable: ${missing}`); return; }
  // A reply the TUI HARD-WRAPPED at the pane width: row 0 fills all 40 columns (its last non-blank
  // cell is column 39), so T2's greedy-fit test MUST rejoin row 1 onto it. The clean-copy edge
  // is the real pane width (`term.cols - 1 === 39`), so a short pair whose first row does NOT
  // fill the width would (correctly) stay two lines and could not show the rejoin at all. This
  // fixture makes the rejoin the observable proof that the unset pref ran the clean-copy path.
  const rows = ['⏺ cd /tmp && for f in *.log; do echo $f;', '  done'];
  const { page, pageErrors } = await openHarnessPage(browser, site.url);
  try {
    const pref = await page.evaluate((rowList) => {
      const stored = window.__cc.setPref('0');
      window.__cc.setMarkdown(true);
      return window.__cc.setup({ rows: rowList, cols: 40, sessionId: 'ac2c-off' }).then(() => stored);
    }, rows);
    assert.equal(pref, '0', 'the pref is stored');
    const selection = await page.evaluate(() => window.__cc.selectLines(0, 1));
    const copied = await page.evaluate(() => window.__cc.dispatchCopy());
    assert.equal(copied.plain, selection, "pref 0: the payload is xterm's own selection, exactly");
    assert.equal(copied.html, '', 'pref 0: nothing else was written');
    assert.equal(copied.prevented, true, "pref 0: xterm's own handler consumed the event");
    assert.notEqual(copied.plain, CleanCopy.cleanRows(CleanCopy.rowsFromStrings(rows)), 'the clean-copy path did not run');
    assert.ok(copied.plain.includes('⏺'), 'the decoration is still there, as before');
    // ... and the default (unset) is ON again.
    const onAgain = await page.evaluate((rowList) => {
      window.__cc.setPref(null);
      return window.__cc.setup({ rows: rowList, cols: 40, sessionId: 'ac2c-on' }).then(() => null);
    }, rows).then(() => page.evaluate(() => {
      window.__cc.selectLines(0, 1);
      return window.__cc.dispatchCopy();
    }));
    assert.equal(onAgain.plain, 'cd /tmp && for f in *.log; do echo $f; done', 'unset means ON: the wrapped reply rejoined to one line');
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

// -------------------------------------------------------------------------------------------------
// Copy reply
// -------------------------------------------------------------------------------------------------

test('Copy reply writes the latest answer as plain + HTML and toasts the line count', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`chromium unavailable: ${missing}`); return; }
  const fx = readFixture('synthetic-sample-cn.json');
  const { page, pageErrors } = await openHarnessPage(browser, site.url);
  try {
    await page.evaluate(({ rows, cols, payload, sessionId }) => {
      window.__cc.setPref(null);
      window.__cc.fetch.mode = 'ok';
      window.__cc.fetch.payload = payload;
      window.__cc.setMarkdown(true);
      return window.__cc.setup({ rows, cols, sessionId });
    }, { rows: fx.rows, cols: fx.cols, payload: pageWithReply(fx.source, 'reply-owner'), sessionId: 'ac3a-owner' });
    const written = await page.evaluate(() => window.__cc.copyReply());
    assert.equal(written, true, 'the write reported success');
    const clip = await page.evaluate(() => window.__cc.clip);
    assert.equal(clip.execCalls, 1, 'the write went through the copy event + execCommand path');
    assert.equal(clip.texts.length, 0, 'the rich path was used, not the plain fallback');
    assert.equal(clip.items.length, 1, 'one copy payload was captured');
    assert.deepEqual(clip.items[0].slice().sort((a, b) => a.type.localeCompare(b.type)), [
      { type: 'text/html', text: '<p>' + fx.source + '</p>' },
      { type: 'text/plain', text: fx.source },
    ], 'plain is the reply text, HTML is the sanitized render');
    const toasts = await page.evaluate(() => window.__cc.toasts);
    // The synthetic fixture source is two paragraphs, i.e. THREE lines of payload: the blank line between them
    // counts, because the toast reports the line count of what was actually copied.
    assert.deepEqual(toasts, ['Copied reply (3 lines)']);
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test('a refused execCommand falls back to a plain clipboard write', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`chromium unavailable: ${missing}`); return; }
  const fx = readFixture('synthetic-sample-cn.json');
  const { page, pageErrors } = await openHarnessPage(browser, site.url);
  try {
    await page.evaluate(({ rows, cols, payload, sessionId }) => {
      window.__cc.setPref(null);
      window.__cc.fetch.mode = 'ok';
      window.__cc.fetch.payload = payload;
      window.__cc.setMarkdown(true);
      window.__cc.execMode = 'reject'; // the browser refuses the synchronous copy
      return window.__cc.setup({ rows, cols, sessionId });
    }, { rows: fx.rows, cols: fx.cols, payload: pageWithReply(fx.source, 'reply-fallback'), sessionId: 'ac3a-fallback' });
    const written = await page.evaluate(() => window.__cc.copyReply());
    assert.equal(written, true, 'the plain fallback still reports success');
    const clip = await page.evaluate(() => window.__cc.clip);
    assert.equal(clip.execCalls, 1, 'the rich path was attempted first');
    assert.equal(clip.items.length, 0, 'nothing was captured through the copy event');
    assert.deepEqual(clip.texts, [fx.source], 'the plain text went through navigator.clipboard.writeText');
    assert.deepEqual(await page.evaluate(() => window.__cc.toasts), ['Copied reply (3 lines)']);
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test('Copy reply with nothing to copy writes nothing and says so', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`chromium unavailable: ${missing}`); return; }
  const fx = readFixture('cn-paragraph-100.json');
  const { page, pageErrors } = await openHarnessPage(browser, site.url);
  try {
    await page.evaluate(({ rows, cols, sessionId }) => {
      window.__cc.setPref(null);
      window.__cc.fetch.mode = 'reject';
      window.__cc.fetch.payload = null;
      window.__cc.setMarkdown(true);
      return window.__cc.setup({ rows, cols, sessionId });
    }, { rows: fx.rows, cols: fx.cols, sessionId: 'ac3a-empty' });
    const written = await page.evaluate(() => window.__cc.copyReply());
    assert.equal(written, false, 'a refused fetch leaves nothing to copy');
    const clip = await page.evaluate(() => window.__cc.clip);
    assert.deepEqual(clip, { texts: [], items: [], execCalls: 0 }, 'the clipboard was not touched');
    assert.deepEqual(await page.evaluate(() => window.__cc.toasts), ['No reply found to copy']);
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test('the row under the click decides whether Copy this reply is offered', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`chromium unavailable: ${missing}`); return; }
  const fx = readFixture('cn-paragraph-100.json');
  // The reply rows, then two rows of tool output the reply does not contain (the disabled case).
  const rows = fx.rows.filter((row) => row !== '').concat(['  ⎿  Ran 3 shell commands', '     git status --porcelain   ok', '']);
  const toolRow = rows.indexOf('  ⎿  Ran 3 shell commands');
  const { page, pageErrors } = await openHarnessPage(browser, site.url);
  try {
    await page.evaluate(({ rowList, cols, payload, sessionId }) => {
      window.__cc.setPref(null);
      window.__cc.fetch.mode = 'ok';
      window.__cc.fetch.payload = payload;
      window.__cc.setMarkdown(true);
      return window.__cc.setup({ rows: rowList, cols, sessionId });
    }, { rowList: rows, cols: fx.cols, payload: pageWithReply(fx.source, 'reply-row'), sessionId: 'ac3b-row' });
    await waitFor(async () => await page.evaluate(() => window.__cc.replySource().replies.length === 1), {
      label: 'reply cache warm',
    });
    const replyRow = await page.evaluate(() => window.__cc.replyForRow(0));
    assert.ok(replyRow, 'a reply row resolves to its reply');
    assert.equal(replyRow.key, 'reply-row');
    assert.equal((await page.evaluate((row) => window.__cc.rowText(row), toolRow)).trim(), '⎿  Ran 3 shell commands');
    assert.equal(await page.evaluate((row) => window.__cc.replyForRow(row), toolRow), null, 'a tool-output row is not a reply');
    // The enabled path (menu item with the row): it writes the reply the row belongs to.
    assert.equal(await page.evaluate((row) => window.__cc.copyReply(row), 0), true);
    const clip = await page.evaluate(() => window.__cc.clip);
    assert.equal(clip.execCalls, 1, 'the enabled item wrote through the copy path');
    assert.equal((clip.items[0].find((record) => record.type === 'text/plain') || {}).text, fx.source);
    // The disabled path (menu item on a tool row) must never write.
    assert.equal(await page.evaluate((row) => window.__cc.copyReply(row), toolRow), false);
    assert.equal((await page.evaluate(() => window.__cc.clip)).items.length, 1, 'no second write');
    assert.deepEqual(await page.evaluate(() => window.__cc.toasts), ['Copied reply (1 lines)', 'No reply found to copy']);
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

// -------------------------------------------------------------------------------------------------
// The menu items and the toggle button the two classic scripts now call into
// -------------------------------------------------------------------------------------------------

test('the clean-copy menu items and the toggle button come from the wire', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`chromium unavailable: ${missing}`); return; }
  const source = 'Alpha beta\ngamma delta.';
  // The reply's rows, then a tool-output row the reply does not contain (the disabled case).
  const rows = ['⏺ Alpha beta', '  gamma delta.', '  ⎿  Ran 3 shell commands', ''];
  const { page, pageErrors } = await openHarnessPage(browser, site.url);
  try {
    await page.evaluate(({ rowList, payload, sessionId }) => {
      window.__cc.setPref(null);
      window.__cc.fetch.mode = 'ok';
      window.__cc.fetch.payload = payload;
      window.__cc.setMarkdown(true);
      return window.__cc.setup({ rows: rowList, cols: 40, sessionId });
    }, { rowList: rows, payload: pageWithReply(source, 'reply-menu'), sessionId: 'ac3c-menu' });
    await waitFor(async () => await page.evaluate(() => window.__cc.replySource().replies.length === 1), {
      label: 'reply cache warm',
    });

    // The menu HTML: the same build the real contextmenu handler calls, over a click on the
    // REPLY row (all four enabled) and over a click on a TOOL row with no selection (all disabled).
    const menu = await page.evaluate(() => {
      const state = window.__cc;
      const term = state.term;
      const screen = term.element.querySelector('.xterm-screen');
      const rect = screen.getBoundingClientRect();
      const height = term._core._renderService.dimensions.css.cell.height;
      const read = (html) => {
        const parsed = new DOMParser().parseFromString('<div>' + html + '</div>', 'text/html');
        return Array.prototype.slice.call(parsed.querySelectorAll('.term-ctx-item')).map((el) => ({
          action: el.dataset.action, label: el.textContent.trim(), disabled: el.classList.contains('disabled'),
        }));
      };
      term.selectLines(0, 1);
      const onReply = read(window.terminalCleanCopyMenuHtml(term, state.sessionId, new MouseEvent('contextmenu', {
        clientX: rect.left + 5, clientY: rect.top + height * 0.5, cancelable: true,
      })));
      term.clearSelection();
      const onTool = read(window.terminalCleanCopyMenuHtml(term, state.sessionId, new MouseEvent('contextmenu', {
        clientX: rect.left + 5, clientY: rect.top + height * 2.5, cancelable: true,
      })));
      return { onReply, onTool };
    });
    assert.deepEqual(menu.onReply, [
      { action: 'copy', label: 'Copy', disabled: false },
      { action: 'copy-as-shown', label: 'Copy as shown', disabled: false },
      { action: 'copy-as-markdown', label: 'Copy as Markdown', disabled: false },
      { action: 'copy-reply', label: 'Copy this reply', disabled: false },
    ], 'over a selected reply every clean-copy item is offered, in place of the old plain Copy');
    assert.deepEqual(menu.onTool, [
      { action: 'copy', label: 'Copy', disabled: true },
      { action: 'copy-as-shown', label: 'Copy as shown', disabled: true },
      { action: 'copy-as-markdown', label: 'Copy as Markdown', disabled: true },
      { action: 'copy-reply', label: 'Copy this reply', disabled: true },
    ], 'with no selection on a tool row nothing is enabled');

    // The actions: the four clean-copy ones are owned here and write the T1 reply; anything else
    // (select-all, paste, the image items) is NOT ours and falls through to the menu's own chain.
    const actions = await page.evaluate(() => {
      const state = window.__cc;
      const term = state.term;
      const screen = term.element.querySelector('.xterm-screen');
      const rect = screen.getBoundingClientRect();
      const height = term._core._renderService.dimensions.css.cell.height;
      term.selectLines(0, 1);
      window.terminalCleanCopyMenuHtml(term, state.sessionId, new MouseEvent('contextmenu', {
        clientX: rect.left + 5, clientY: rect.top + height * 0.5, cancelable: true,
      }));
      const handled = {
        copy: window.terminalCleanCopyMenuAction('copy', term, state.sessionId),
        markdown: window.terminalCleanCopyMenuAction('copy-as-markdown', term, state.sessionId),
        copyReply: window.terminalCleanCopyMenuAction('copy-reply', term, state.sessionId),
      };
      const notOurs = {
        selectAll: window.terminalCleanCopyMenuAction('select-all', term, state.sessionId),
        paste: window.terminalCleanCopyMenuAction('paste', term, state.sessionId),
      };
      return { handled, notOurs, texts: state.clip.texts.slice() };
    });
    assert.deepEqual(actions.handled, { copy: true, markdown: true, copyReply: true }, 'the wire owns its four actions');
    assert.deepEqual(actions.notOurs, { selectAll: false, paste: false }, 'every other action stays with the menu');
    assert.deepEqual(actions.texts, [source, source], 'Copy and Copy as Markdown both wrote the T1 reply source');
    // Copy this reply is async (a fetch may be needed), so its payload is awaited through the seam.
    await waitFor(async () => await page.evaluate(() => window.__cc.clip.execCalls === 1), {
      label: 'copy-reply payload captured',
    });
    const captured = await page.evaluate(() => (window.__cc.clip.items[0] || []).find((record) => record.type === 'text/plain'));
    assert.equal(captured && captured.text, source, 'the remembered click row resolved to the reply');

    // The toggle button: a real <button> with an accessible name, and NOT a tab.
    const button = await page.evaluate(() => {
      const toggle = document.createElement('div');
      toggle.setAttribute('role', 'tablist');
      const built = window.terminalAppendCopyReplyButton(toggle, 'ac3c-menu');
      const el = toggle.children[0] || null;
      return {
        built: !!built, count: toggle.children.length,
        tag: el ? el.tagName : null, type: el ? el.type : null, className: el ? el.className : null,
        title: el ? el.title : null, label: el ? el.getAttribute('aria-label') : null,
        role: el ? el.getAttribute('role') : null,
      };
    });
    assert.deepEqual(button, {
      built: true, count: 1, tag: 'BUTTON', type: 'button',
      className: 'stream-view-btn copy-reply-btn', title: 'Copy the latest reply',
      label: 'Copy reply', role: null,
    }, 'the toggle gets one plain, labelled button that is not a tab');
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

// -------------------------------------------------------------------------------------------------
// The vendored xterm contract T2 depends on: getSelectionPosition() is 0-based, end.x exclusive
// -------------------------------------------------------------------------------------------------

test('vendored xterm: getSelectionPosition() is 0-based with an exclusive end.x', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`chromium unavailable: ${missing}`); return; }
  // One-column-per-cell rows: index 0 is the FIRST display column, so the coordinates below are the
  // buffer's own cell columns with nothing in between (no wide glyph, no decoration).
  const rows = ['Alpha beta gamma delta', 'second row here'];
  const { page, pageErrors } = await openHarnessPage(browser, site.url);
  try {
    await page.evaluate(({ rowList }) => {
      window.__cc.setPref(null);
      window.__cc.fetch.mode = 'pending';
      return window.__cc.setup({ rows: rowList, cols: 24, sessionId: 'ac-selection-position' });
    }, { rowList: rows });

    await page.evaluate(() => window.__cc.selectLines(0, 1));
    assert.deepEqual(await page.evaluate(() => window.__cc.selectionPosition()), {
      start: { x: 0, y: 0 }, end: { x: 24, y: 1 },
    }, 'whole rows: start at column 0, end.x is the column AFTER the last selected cell');

    // `select(col, row, length)` is on the same 0-based coordinates the wire module reads back: a
    // selection of 3 cells starting at column 4 must be cells 4,5,6 -- "a b" of "Alpha beta gamma".
    const cells = await page.evaluate(() => window.__cc.rowCells(0));
    const middle = await page.evaluate(() => window.__cc.select(4, 0, 3));
    assert.equal(cells.slice(4, 7).join(''), 'a b');
    assert.equal(middle, 'a b', 'a 1-based end or start would have shifted the selection');
    assert.deepEqual(await page.evaluate(() => window.__cc.selectionPosition()), {
      start: { x: 4, y: 0 }, end: { x: 7, y: 0 },
    }, 'a mid-row selection reports 0-based columns and an exclusive end');

    // T2 slices the buffer with those coordinates: only the selected cells, no row margin.
    const copied = await page.evaluate(() => window.__cc.dispatchCopy());
    assert.equal(copied.plain, 'a b');
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

// =================================================================================================
// The LAN/WAN
// transparency contract's enforcement test, folded into this file to stay inside the tests-e2e file
// ceiling. It is a
// SELF-CONTAINED section: its own helpers (all `parity*`-named), its own CTM server + data dir, and
// its own single test. It shares only the module-level `browser` launched in test.before above, so
// nothing in the ten clean-copy tests above changes.
//
// The SAME 120-session desktop page is booted twice -- once against the fixture server's own HTTP/1.1
// port (the "direct" path, ~0.3 ms RTT on loopback) and once through a small TCP delay proxy in this
// same file that holds every byte 200 ms each way. Both paths must behave the same.
//
// What is REAL here:
//   * the server is this worktree's own `server.js`, booted on a scheduler-leased port with a
//     mkdtemp'd data dir by tests/helpers/server-fixture.js (`startServer`). Ports 3456/3457 are
//     never touched (the fixture refuses the primary pair outright).
//   * the page is the shipping `/index.html`, so the boot burst (the sessions-list hydration that
//     installs clean copy per warm-live session) and the client network scheduler are the shipping
//     ones; the sessions are ordinary cheap `bash -c 'sleep 3600'` PTYs created over the page's own
//     authenticated WebSocket.
//   * the delay proxy is a real Node `net` server: a per-direction FIFO queue releases each chunk
//     `PARITY_ONE_WAY_DELAY_MS` after it arrived, in arrival order (a per-socket ordered queue with one
//     timer -- never independent setTimeouts, which can reorder bytes and corrupt HTTP framing).
//
// What is stubbed: nothing -- the init script below is observation only (it records WebSocket close
// codes, samples `window.CTMNet.stats()`, and wraps `fetch` to log each bulk read's dispatch→settle
// interval; none of it changes what the page does). This is a browser check, not a unit test.
//
// The "at most 3 bulk reads in flight" claim is checked three ways, all recorded as diagnostics:
// resource timing, the page's own fetch dispatch log, and CTMNet's own in-flight accounting. On
// loopback the first is nearly vacuous (a read completes in ~0.3 ms, so a 143-deep burst can still
// look serial in [startTime, responseEnd] terms); the fetch log measures at the dispatch point and is
// what catches a burst there. All three are asserted.
//
// The failing-first meta-test (this test's assertions failing before the wiring landed) is not encoded
// here: the test has no way to check out another tree.
//
// Wait deadlines come from `tools/wait-for.js`: every option value below is an identifier,
// never a short literal, so no wait here is a load verdict. The one wall-clock window (the 60 s
// observation) is the sanctioned exception and is named once, PARITY_OBSERVATION_MS.

// The page must behave the same on a large page over either path. Overridable so the test can be
// run small while iterating.
const PARITY_SESSION_COUNT = Math.max(1, Number(process.env.CTM_TEST_PATH_PARITY_SESSIONS || 120));
// "no close(4001) within 60 s of load". The one wall-clock window in this file.
const PARITY_OBSERVATION_MS = Number(process.env.CTM_TEST_PATH_PARITY_WINDOW_MS || 60_000);
// A wait-for deadline that starts only just after the window closes (so a slow alarm clock cannot
// turn the window itself into a verdict) -- kept as an expression, never a literal deadline.
const PARITY_OBSERVATION_DEADLINE_MS = PARITY_OBSERVATION_MS + 15_000;
// The delay proxy's one-way delay (≈400 ms RTT).
const PARITY_ONE_WAY_DELAY_MS = Number(process.env.CTM_TEST_PATH_PARITY_DELAY_MS || 200);
// Seed setup deadline (the page's first session list). An identifier, never a literal deadline.
const PARITY_SEED_DEADLINE_MS = PARITY_OBSERVATION_DEADLINE_MS;
// At most 3 bulk reads may be in flight per origin at any time.
const PARITY_BULK_MAX_INFLIGHT = 3;
const PARITY_SESSIONS_LABEL_PREFIX = 'parity-session-';

// Installed before any page script runs. Observation only -- none of it changes what the page does:
//   * hooks `WebSocket` to record every close (the 4001 check);
//   * samples the client network scheduler's own per-origin in-flight counts (`window.CTMNet.stats()`)
//     -- the bulk cap's own accounting, and the only measurement that is meaningful on loopback, where
//     a burst of fast reads finishes faster than resource-timing intervals can be told apart;
//   * wraps `window.fetch` to record the [dispatch, settle] interval of every bulk read the page
//     issues, which is the same quantity Resource Timing reports but measured at the page's own
//     dispatch point (so a request queued behind the browser's 6-socket cap is still counted).
// `api.auth.identity` reads are deliberately NOT bulk: they are the critical read the storm starved,
// and the scheduler reserves headroom for them outside the bulk class.
const PARITY_OBSERVER_INIT = `(() => {
  const parity = window.__parity = { closes: [], maxInflight: 0, ctmNetSeen: false, samplerTicks: 0, fetches: [] };
  // 120 sessions plus the page's own traffic overflows Chrome's default 250-entry resource-timing
  // buffer, which would silently drop the very reads this test counts; keep every entry.
  try { performance.setResourceTimingBufferSize(100000); } catch (err) { /* expected: unsupported */ }
  const isBulkPath = (pathname) => pathname === '/api/session-prompts'
    || pathname === '/api/session/messages'
    || /^\\/api\\/session\\/[^/]+\\/history-window$/.test(pathname);
  const pathOf = (input) => {
    try {
      const raw = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : String(input));
      return new URL(raw, location.href).pathname;
    } catch (err) { return String(input); }
  };

  const NativeWS = window.WebSocket;
  function HookedWebSocket(url, protocols) {
    const ws = protocols === undefined ? new NativeWS(url) : new NativeWS(url, protocols);
    try {
      ws.addEventListener('close', (event) => {
        parity.closes.push({ code: event.code, reason: String(event.reason || ''), at: performance.now() });
      });
    } catch (err) { /* expected: a non-EventTarget stub has nothing to observe */ }
    return ws;
  }
  HookedWebSocket.prototype = NativeWS.prototype;
  for (const name of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
    try { Object.defineProperty(HookedWebSocket, name, { value: NativeWS[name] }); } catch (err) { /* expected: frozen ctor */ }
  }
  window.WebSocket = HookedWebSocket;

  const nativeFetch = window.fetch.bind(window);
  window.fetch = function parityFetch(input, init) {
    const pathname = pathOf(input);
    if (!isBulkPath(pathname)) return nativeFetch(input, init);
    const start = performance.now();
    const record = () => parity.fetches.push({ pathname, start, end: performance.now() });
    const pending = nativeFetch(input, init);
    return pending.then(
      (response) => { record(); return response; },
      (error) => { record(); throw error; },
    );
  };

  setInterval(() => {
    parity.samplerTicks += 1;
    if (!window.CTMNet || typeof window.CTMNet.stats !== 'function') return;
    parity.ctmNetSeen = true;
    let stats = {};
    try { stats = window.CTMNet.stats() || {}; } catch (err) { return; }
    for (const origin of Object.keys(stats)) {
      const inflight = Number(stats[origin] && stats[origin].inflight) || 0;
      if (inflight > parity.maxInflight) parity.maxInflight = inflight;
    }
  }, 100);
})();`;

// --- the delay proxy -----------------------------------------------------------------------------
// One TCP listener in front of `targetPort`. Each accepted socket gets an upstream socket and TWO
// independent per-direction FIFO queues. A chunk is released PARITY_ONE_WAY_DELAY_MS after it ARRIVED,
// in arrival order: the queue head holds the single timer until the write callback fires, so bytes are
// never reordered (independent setTimeouts for a chunk sequence can and do reorder).
function parityForwardWithDelay(src, dst, delayMs) {
  const queue = [];
  let draining = false;
  let ended = false;
  function drain() {
    if (draining) return;
    const head = queue[0];
    if (!head) { if (ended && !dst.destroyed) dst.end(); return; }
    draining = true;
    const wait = Math.max(0, head.at - Date.now());
    setTimeout(() => {
      if (dst.destroyed) { queue.length = 0; draining = false; return; }
      queue.shift();
      dst.write(head.chunk, () => { draining = false; drain(); });
    }, wait);
  }
  src.on('data', (chunk) => { queue.push({ chunk, at: Date.now() + delayMs }); drain(); });
  src.on('end', () => { ended = true; if (!draining && queue.length === 0 && !dst.destroyed) dst.end(); });
  src.on('error', () => { try { dst.destroy(); } catch (err) { /* expected: peer already gone */ } });
}

async function parityStartDelayProxy(targetPort, delayMs) {
  // Same fix as startStaticHost -- bind 0 and read `.address().port`, so no picked number
  // sits unbound between `pickPort()` and this bind.
  const sockets = new Set();
  const proxy = net.createServer((client) => {
    const upstream = net.connect(targetPort, '127.0.0.1');
    sockets.add(client);
    sockets.add(upstream);
    client.on('close', () => { sockets.delete(client); upstream.destroy(); });
    upstream.on('close', () => { sockets.delete(upstream); client.destroy(); });
    client.on('error', () => { /* expected: a torn-down socket */ });
    upstream.on('error', () => { /* expected: a torn-down socket */ });
    parityForwardWithDelay(client, upstream, delayMs);
    parityForwardWithDelay(upstream, client, delayMs);
  });
  await new Promise((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', resolve);
  });
  const port = proxy.address().port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => {
      for (const socket of sockets) { try { socket.destroy(); } catch (err) { /* expected: already closed */ } }
      proxy.close(resolve);
    }),
  };
}

// --- resource-timing overlap ---------------------------------------------------------------------
// The "at most 3 bulk requests in flight at any time" bound, measured from Resource Timing: the bulk
// reads are `/api/session-prompts`, `/api/session/messages` and the per-session history pages
// (`/api/session/<id>/history-window`). Two entries overlap when their [startTime, responseEnd]
// intervals intersect; the answer is the largest overlap count. (A request that never completes is
// still in `performance.getEntriesByType('resource')` once it settles -- aborted or failed -- which
// is exactly the pre-fix storm's shape, so this sees the burst the scheduler exists to prevent.)
function parityIsBulkUrl(rawUrl) {
  let pathname;
  try { pathname = new URL(rawUrl).pathname; } catch { pathname = String(rawUrl); }
  if (pathname === '/api/session-prompts') return true;
  if (pathname === '/api/session/messages') return true;
  return /^\/api\/session\/[^/]+\/history-window$/.test(pathname);
}

function parityMaxOverlap(intervals) {
  const events = [];
  for (const { start, end } of intervals) {
    events.push({ at: start, delta: 1 });
    events.push({ at: Math.max(end, start), delta: -1 });
  }
  // A start before an end at the same timestamp must not count as overlap, so ends sort first.
  events.sort((a, b) => (a.at - b.at) || (a.delta - b.delta));
  let current = 0;
  let peak = 0;
  for (const event of events) { current += event.delta; if (current > peak) peak = current; }
  return peak;
}

// --- one run over one path -----------------------------------------------------------------------
async function parityObserveRun({ name, url, serverUrl, browser: pageBrowser, consoleLines }) {
  const page = await pageBrowser.newPage({ viewport: { width: 1440, height: 900 } });
  const identityResponses = [];
  page.on('response', (response) => {
    let pathname = '';
    try { pathname = new URL(response.url()).pathname; } catch { pathname = response.url(); }
    if (pathname === '/api/auth/identity') identityResponses.push({ status: response.status(), url: response.url() });
  });
  page.on('console', (message) => { if (message.type() === 'error') consoleLines.push(`[${name}] console: ${message.text()}`); });
  page.on('pageerror', (error) => consoleLines.push(`[${name}] pageerror: ${String(error && error.message)}`));

  try {
    await page.addInitScript(PARITY_OBSERVER_INIT);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: HANG_GUARD_MS });

    // The page is "loaded" once its own socket is open and its session list has arrived; the
    // observation window starts there (within 60 s of load).
    await waitFor(async () => await page.evaluate(
      () => !!(window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1),
    ), { label: `${name}: app WebSocket open`, timeoutMs: HANG_GUARD_MS });

    const loadedAt = Date.now();
    await waitFor(() => Date.now() - loadedAt >= PARITY_OBSERVATION_MS, {
      label: `${name}: ${PARITY_OBSERVATION_MS} ms observation window`,
      timeoutMs: PARITY_OBSERVATION_DEADLINE_MS,
      intervalMs: 250,
    });

    const observed = await page.evaluate(() => {
      const parity = window.__parity || { closes: [], maxInflight: 0, ctmNetSeen: false, samplerTicks: 0, fetches: [] };
      const resources = performance.getEntriesByType('resource')
        .map((entry) => ({ name: entry.name, startTime: entry.startTime, responseEnd: entry.responseEnd, duration: entry.duration }));
      const sessionCount = window._ctmState && window._ctmState.sessions ? window._ctmState.sessions.size : -1;
      return { parity, resources, sessionCount };
    });

    const allBulk = observed.resources.filter((entry) => parityIsBulkUrl(entry.name));
    const bulkIntervals = allBulk.map((entry) => ({
      name: entry.name,
      start: entry.startTime,
      end: Math.max(entry.responseEnd, entry.startTime + entry.duration),
    }));
    // The page's own bulk dispatch log (the `window.fetch` wrapper above). Same quantity as resource
    // timing, measured where the page calls fetch, so a read parked behind the browser's socket cap
    // is still counted here even though its network interval may be short.
    const fetchIntervals = (observed.parity.fetches || []).map((entry) => ({
      name: entry.pathname,
      start: entry.start,
      end: Math.max(entry.end, entry.start),
    }));

    // Settle before counting. `observed.sessionCount` is read the instant the observation window
    // closes; the page's session map is fed by the ~2/s session-list broadcast as well as by
    // per-session frames, so that instant can catch the map mid-update -- a row a later list frame is
    // about to prune, or one not yet applied. Both paths serve ONE server behind two transports, so
    // what this run "actually serves" is the server's own list once this page has applied it. Wait
    // for that agreement (bounded by the file's hang guard; never a fixed sleep), then count THAT.
    await waitFor(async () => {
      const clientCount = await page.evaluate(
        () => (window._ctmState && window._ctmState.sessions ? window._ctmState.sessions.size : -1));
      return clientCount >= 0 && clientCount === await parityServerSessionCount(serverUrl);
    }, { label: `${name}: session map settled to the server list`, timeoutMs: HANG_GUARD_MS, intervalMs: 250 });
    const settled = await page.evaluate((prefix) => {
      const sessions = window._ctmState && window._ctmState.sessions;
      let seededCount = 0;
      if (sessions && typeof sessions.values === 'function') {
        for (const session of sessions.values()) {
          const meta = session && session.meta;
          const label = meta && (meta.label || meta.title || meta.displayTitle);
          if (typeof label === 'string' && label.startsWith(prefix)) seededCount += 1;
        }
      }
      return { sessionCount: sessions ? sessions.size : -1, seededCount };
    }, PARITY_SESSIONS_LABEL_PREFIX);

    return {
      name,
      sessionCount: settled.sessionCount,
      seededCount: settled.seededCount,
      closes: observed.parity.closes,
      maxInflight: observed.parity.maxInflight,
      ctmNetSeen: observed.parity.ctmNetSeen,
      samplerTicks: observed.parity.samplerTicks,
      identityResponses,
      resourceCount: observed.resources.length,
      bulkCount: bulkIntervals.length,
      bulkPeak: parityMaxOverlap(bulkIntervals),
      bulkIntervals,
      fetchCount: fetchIntervals.length,
      fetchPeak: parityMaxOverlap(fetchIntervals),
      fetchIntervals,
    };
  } finally {
    await page.close();
  }
}

/** The SERVER's own session count, read over this process's loopback socket from
 *  `GET /api/diagnostics/session-resources` (`{ sessions: [...] }`, the same list the fixture's own
 *  `/api/diagnostics/db-census` readiness poll reads). That row is `read` scope and not
 *  `loopbackOnly`, and a loopback caller is authorized without a token, so no auth header is needed.
 *  Resolves -1 on any transport/parse failure so a `waitFor` poll keeps retrying instead of rejecting. */
function parityServerSessionCount(baseUrl) {
  return new Promise((resolve) => {
    const req = http.get(`${baseUrl}/api/diagnostics/session-resources`, (res) => {
      if (res.statusCode !== 200) { res.resume(); resolve(-1); return; }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          resolve(Array.isArray(parsed.sessions) ? parsed.sessions.length : -1);
        } catch { resolve(-1); /* expected: a non-JSON body is "not yet", never a rejection */ }
      });
    });
    req.on('error', () => resolve(-1)); // expected: a not-yet-listening server just keeps the poll alive
  });
}

/** Create PARITY_SESSION_COUNT cheap PTYs through the page's own authenticated socket, sending
 *  EXACTLY ONE `create` per label. A label whose `created` reply is lost is settled from the server's
 *  own broadcast (`window._ctmState.sessions`, label under `session.meta`) instead of being re-sent: a
 *  resend is what minted a SECOND session under the same label and made the direct and delayed paths
 *  report different counts. A label that never arrives REJECTS (naming the missing labels and any
 *  server error frame), so a short seed is a loud failure, never a smaller returned list. */
async function paritySeedSessions(page) {
  await waitFor(async () => await page.evaluate(
    () => !!(window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1),
  ), { label: 'seed: app WebSocket open', timeoutMs: HANG_GUARD_MS });
  // The page must have applied its first server-side session list before it is asked to create more;
  // a create sent while the list pass is still settling can lose its `created` reply.
  await page.evaluate(() => {
    window.__seedListSeen = false;
    const pending = window._ctmState && window._ctmState._sessionsListDone;
    if (pending && typeof pending.then === 'function') {
      Promise.resolve(pending).then(() => { window.__seedListSeen = true; }, () => { window.__seedListSeen = true; });
    } else {
      window.__seedListSeen = true;
    }
  });
  await waitFor(async () => await page.evaluate(() => window.__seedListSeen === true),
    { label: 'seed: first session list applied', timeoutMs: PARITY_SEED_DEADLINE_MS });

  return page.evaluate(({ count, prefix, guardMs }) => new Promise((resolve, reject) => {
    const ws = window._ctmState.ws;
    const byLabel = new Map();
    // Any `error` frame the server sent while this seed ran, so a short seed can name WHY a label
    // never appeared instead of returning silently. Bounded: the tail is all a failure message needs.
    const errors = [];
    let settled = false;
    let guardTimer = null;
    // Terminal resolution. If every requested label is accounted for the seed resolves with the ids;
    // otherwise it REJECTS, naming the labels that never arrived (and the server's own reply/error for
    // them) -- a short list is never returned as if it were the answer.
    const finish = () => {
      if (settled) return;
      settled = true;
      if (guardTimer) clearTimeout(guardTimer);
      ws.removeEventListener('message', onMessage);
      if (byLabel.size >= count) { resolve([...byLabel.values()]); return; }
      const missing = [];
      for (let i = 0; i < count; i += 1) {
        const label = `${prefix}${i}`;
        if (!byLabel.has(label)) missing.push(label);
      }
      const named = missing.slice(0, 10).map((label) => `${label} (no created reply, not in the page session map)`);
      const serverErrors = errors.length
        ? `; server errors: ${errors.slice(0, 5).map((e) => `${e.code}:${e.message}`).join(' | ')}`
        : '';
      reject(new Error(`seed: ${byLabel.size}/${count} sessions created; missing ${missing.length}: ${named.join('; ')}${serverErrors}`));
    };
    // A NO-PROGRESS bound, not a fixed deadline: the timer is re-armed every time a label is newly
    // accounted for (a `created` reply arriving, or a session-list broadcast carrying one in), so a
    // slow-but-advancing seed on a loaded host is never cut off, while a seed that truly stalls still
    // ends inside guardMs. (A fixed deadline here cut off a seed that was still progressing under host
    // load and returned a short list -- the failure this fixes.)
    const armGuard = () => {
      if (guardTimer) clearTimeout(guardTimer);
      guardTimer = setTimeout(finish, guardMs);
    };
    // The page's own session map is the server truth: a session whose `created` reply was lost still
    // shows up there (the server broadcasts the delta), so looking it up settles its label WITHOUT
    // re-creating it. The label lives under `session.meta` (index.html builds `s.meta = { label, ... }`
    // for a terminal session and never sets a top-level `label`), which is the SAME field the settled
    // count below reads -- the two must agree or the fallback is inert and a lost reply is never
    // recovered. Re-checked on every incoming message (below), never on a timer, so a lost `created`
    // reply can never turn into a second `create`.
    const labelOf = (session) => {
      const meta = session && session.meta;
      if (meta) {
        const label = meta.label || meta.title || meta.displayTitle;
        if (typeof label === 'string' && label) return label;
      }
      // A few surfaces (recent/fleet rows) keep the label at the top level.
      return session ? (session.label || session.title || session.displayTitle) : null;
    };
    const alreadyListed = (label) => {
      const sessions = window._ctmState && window._ctmState.sessions;
      if (!sessions || typeof sessions.values !== 'function') return null;
      for (const session of sessions.values()) {
        if (labelOf(session) === label) return session;
      }
      return null;
    };
    // Fold the page's session map into `byLabel` for every label not yet accounted for by a `created`
    // reply, then settle once all `count` labels are known.
    const reapListed = () => {
      if (settled) return;
      let progressed = false;
      for (let i = 0; i < count; i += 1) {
        const label = `${prefix}${i}`;
        if (byLabel.has(label)) continue;
        const listed = alreadyListed(label);
        if (listed) { byLabel.set(label, listed.id || listed._id); progressed = true; }
      }
      if (progressed) armGuard();
      if (byLabel.size >= count) finish();
    };
    const onMessage = (event) => {
      let msg = null;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.type === 'created' && typeof msg.label === 'string' && msg.label.startsWith(prefix)) {
        if (!byLabel.has(msg.label)) armGuard();
        byLabel.set(msg.label, msg.id);
      } else if (msg.type === 'error') {
        errors.push({ code: String(msg.code || 'error'), message: String(msg.message || '').slice(0, 160) });
      }
      reapListed();
    };
    ws.addEventListener('message', onMessage);
    // EXACTLY one `create` per label. A label the page already lists is adopted from the map by the
    // reap below rather than re-created.
    for (let i = 0; i < count; i += 1) {
      const label = `${prefix}${i}`;
      if (alreadyListed(label)) continue;
      ws.send(JSON.stringify({
        type: 'create', label, cmd: 'bash', args: ['-c', 'sleep 3600'], cwd: '/tmp', cols: 80, rows: 24,
      }));
    }
    armGuard();
    reapListed();
  }), { count: PARITY_SESSION_COUNT, prefix: PARITY_SESSIONS_LABEL_PREFIX, guardMs: HANG_GUARD_MS });
}

test(`a ${PARITY_SESSION_COUNT}-session page boots the same over the direct port and a ~${PARITY_ONE_WAY_DELAY_MS * 2} ms RTT proxy`, async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`playwright chromium unavailable — ${missing}`); return; }
  t.diagnostic(`ctm root: ${CTM_ROOT}`);

  // This section owns its CTM server and data dir, so it cannot disturb the harness `site` above.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-path-parity-'));
  const ctm = await startServer({ dataDir, readyTimeoutMs: undefined });
  try {
    const consoleLines = [];
    const seedPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    let sessionIds;
    try {
      await seedPage.goto(ctm.url, { waitUntil: 'domcontentloaded', timeout: HANG_GUARD_MS });
      sessionIds = await paritySeedSessions(seedPage);
    } finally {
      await seedPage.close().catch(() => { /* expected: a failed run may already be closed */ });
    }
    t.diagnostic(`seeded ${sessionIds.length}/${PARITY_SESSION_COUNT} sessions`);
    assert.equal(sessionIds.length, PARITY_SESSION_COUNT, `the fixture created ${PARITY_SESSION_COUNT} sessions`);

    // The page's count is its view of the broadcast; this reads the SERVER's own list, so a stray
    // extra session left behind by the seed is a named failure here rather than a count that silently
    // drifts between the direct and delayed runs. The seeder sends one `create` per label, so this
    // settles as soon as the last create lands.
    await waitFor(async () => (await parityServerSessionCount(ctm.url)) === PARITY_SESSION_COUNT,
      { label: `seed: server holds exactly ${PARITY_SESSION_COUNT} sessions`, timeoutMs: PARITY_SEED_DEADLINE_MS, intervalMs: 250 });

    // Run (i): the fixture server's own HTTP/1.1 port.
    const direct = await parityObserveRun({ name: 'direct', url: ctm.url, serverUrl: ctm.url, browser, consoleLines });

    // Run (ii): the same server behind the delay proxy (≈400 ms RTT).
    const proxy = await parityStartDelayProxy(ctm.port, PARITY_ONE_WAY_DELAY_MS);
    let delayed;
    try {
      delayed = await parityObserveRun({ name: 'delayed', url: proxy.url, serverUrl: ctm.url, browser, consoleLines });
    } finally {
      await proxy.close();
    }

    for (const run of [direct, delayed]) {
      const byPath = {};
      for (const interval of run.bulkIntervals) {
        let pathname = interval.name;
        try { pathname = new URL(interval.name).pathname; } catch { /* expected: keep the raw text */ }
        byPath[pathname] = (byPath[pathname] || 0) + 1;
      }
      const longest = run.bulkIntervals.slice().sort((a, b) => (b.end - b.start) - (a.end - a.start)).slice(0, 3)
        .map((interval) => `${Math.round(interval.end - interval.start)}ms@${Math.round(interval.start)}`);
      t.diagnostic(`${run.name}: sessions=${run.sessionCount} seeded=${run.seededCount} resources=${run.resourceCount} bulk=${run.bulkCount} peak=${run.bulkPeak} `
        + `fetchCount=${run.fetchCount} fetchPeak=${run.fetchPeak} `
        + `bulkByPath=${JSON.stringify(byPath)} longest=${JSON.stringify(longest)} `
        + `ctmNetMaxInflight=${run.maxInflight} ctmNetSeen=${run.ctmNetSeen} identityCount=${run.identityResponses.length} `
        + `wsCloses=${JSON.stringify(run.closes)}`);
    }
    if (consoleLines.length) t.diagnostic(`console/page errors:\n${consoleLines.slice(0, 20).join('\n')}`);

    for (const run of [direct, delayed]) {
      const label = run.name;

      // (1): no WebSocket close with code 4001 within the observation window.
      const forbidden = run.closes.filter((close) => close.code === 4001);
      assert.deepEqual(forbidden, [], `${label}: no 4001 "private state paused" close within ${PARITY_OBSERVATION_MS} ms`);

      // (2): at most 3 bulk reads in flight at any time, measured THREE ways (see the section
      // header): resource timing, the page's own `fetch` dispatch log, and CTMNet's own accounting.
      // The dispatch log is the load-bearing one on loopback, where a read completes before resource
      // timing can tell a 100-deep burst from a serial drain.
      assert.ok(run.fetchPeak <= PARITY_BULK_MAX_INFLIGHT,
        `${label}: at most ${PARITY_BULK_MAX_INFLIGHT} bulk reads dispatched concurrently (page fetch log peak was ${run.fetchPeak} of ${run.fetchCount})`);
      assert.ok(run.bulkPeak <= PARITY_BULK_MAX_INFLIGHT,
        `${label}: resource timing peak was ${run.bulkPeak} of ${run.bulkCount} bulk reads (<= ${PARITY_BULK_MAX_INFLIGHT})`);
      assert.ok(run.maxInflight <= PARITY_BULK_MAX_INFLIGHT,
        `${label}: CTMNet.stats() peak in-flight was ${run.maxInflight} (<= ${PARITY_BULK_MAX_INFLIGHT})`);
      // The cap cannot exist without the scheduler: it is a scheduler property, not a page accident.
      assert.equal(run.ctmNetSeen, true,
        `${label}: window.CTMNet (the bulk scheduler) is installed; the page dispatched ${run.fetchCount} bulk reads`);

      // (3): every /api/auth/identity response the page observed is 200.
      const nonOk = run.identityResponses.filter((response) => response.status !== 200);
      assert.deepEqual(nonOk, [], `${label}: every /api/auth/identity response is 200`);

      // The page really did list the sessions it was booted with (a run that quietly loaded
      // zero sessions would satisfy the three assertions vacuously). `seededCount` counts the rows
      // this test created; it must be exactly PARITY_SESSION_COUNT on each path.
      assert.ok(run.sessionCount >= PARITY_SESSION_COUNT,
        `${label}: the page listed ${run.sessionCount} sessions (>= ${PARITY_SESSION_COUNT})`);
      assert.equal(run.seededCount, PARITY_SESSION_COUNT,
        `${label}: listed all ${PARITY_SESSION_COUNT} seeded sessions (saw ${run.seededCount} of ${run.sessionCount})`);
    }

    // The parity claim itself: both paths reached the same session count and the same (clean) outcome.
    // Each count above is read only after that page's map had settled to the server's own list (the
    // inventory both paths actually serve -- one server behind two transports), so the two are
    // compared on the same settled state rather than on two snapshots taken 60+ s apart. A snapshot
    // read the instant a window closes can catch a map mid-update (a row a later list frame prunes, or
    // one not yet applied), which reads as a path difference but is a property of the host.
    assert.equal(direct.sessionCount, delayed.sessionCount, 'both paths listed the same number of sessions');
  } finally {
    await ctm.stop().catch(() => { /* expected: stop() is idempotent */ });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
