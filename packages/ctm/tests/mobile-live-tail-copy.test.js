'use strict';

// The phone's
// Live-terminal panel renders ONE row element per terminal row and has no clean copy. A copy gesture
// whose selection lies inside one of those bodies must write TerminalCleanCopy.cleanRows of the
// selected rows (the desktop's own rejoin), and a selection anywhere else must be left untouched.
//
// The repo has no jsdom (every client spec runs a hand-rolled DOM shim — tests/helpers/mr-dom-shim.js
// is one), so the pure row-collection core (`rowsForSelection`) is unit-tested directly and the
// listener is driven with a minimal Range/Selection stub built here.

const test = require('node:test');
const assert = require('node:assert/strict');

const CleanCopy = require('../public/js/terminal/clean-copy.js');
const LiveTailCopy = require('../public/m/live-tail-copy.js');

// The /m/ page loads clean-copy.js as a CLASSIC script, so the ladder is the browser global
// `window.TerminalCleanCopy` (clean-copy.js:21-22 — under `require()` it is `module.exports` only).
// live-tail-copy.js deliberately reads it off the root at copy time, exactly like the page, so the
// test publishes it the same way the script tag does.
//
// The wrap width is the session's terminal width, which the server now
// ships as `cols` on the `terminal-tail` frame (server/parts/28-terminal-tail.js:320-333); the phone
// page's reader is the single global `window.CTMLiveTailCols` (see live-tail-copy.js:164-181). The
// tests set it at 202 — a 202-column tail. Cases that need it absent clear it.
test.before(() => { globalThis.TerminalCleanCopy = CleanCopy; globalThis.CTMLiveTailCols = 202; });

// --- a minimal DOM: text nodes, elements, and a Range whose toString() is the text between two
// boundary points in document order (block elements contribute nothing, exactly like the real
// Range.toString for text-node boundaries). ---------------------------------------------------------
function textNode(data) {
  const node = { nodeType: 3, textContent: String(data) };
  return node;
}

function element(tag, className) {
  const el = { nodeType: 1, tagName: String(tag).toUpperCase(), className: className || '', children: [], parentElement: null };
  el.appendChild = (child) => { child.parentElement = el; el.children.push(child); return child; };
  // A real element concatenates its descendants' text; `rowElementsOf` reads it to tell a body with
  // no <p> at all from an empty one (live-tail-copy.js:67).
  Object.defineProperty(el, 'textContent', { get() { return collectTextNodes(el, []).map((n) => n.textContent).join(''); } });
  return el;
}

function collectTextNodes(node, out) {
  for (const child of (node && node.children) || []) {
    if (child.nodeType === 3) out.push(child);
    else collectTextNodes(child, out);
  }
  return out;
}

function textLenOf(node) {
  return collectTextNodes(node, []).reduce((sum, n) => sum + n.textContent.length, 0);
}

function firstTextNode(node) {
  return collectTextNodes(node, [])[0] || null;
}

function nodeTextStart(node, startOf) {
  if (node.nodeType === 3) return startOf.get(node);
  const first = firstTextNode(node);
  return first ? startOf.get(first) : 0;
}

function nodeTextEnd(node, startOf) {
  if (node.nodeType === 3) return startOf.get(node) + node.textContent.length;
  return nodeTextStart(node, startOf) + textLenOf(node);
}

function boundaryIndex(node, offset, startOf) {
  if (!node) return 0;
  if (node.nodeType === 3) return (startOf.get(node) || 0) + offset;
  const kids = node.children || [];
  if (offset <= 0) return nodeTextStart(node, startOf);
  if (offset >= kids.length) return nodeTextEnd(node, startOf);
  return nodeTextEnd(kids[offset - 1], startOf);
}

function makeRange(root, body) {
  const range = {
    startContainer: null,
    startOffset: 0,
    endContainer: null,
    endOffset: 0,
    commonAncestorContainer: body,
    get collapsed() { return this.startContainer === this.endContainer && this.startOffset === this.endOffset; },
    setStart(node, offset) { this.startContainer = node; this.startOffset = offset; },
    setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; },
    toString() {
      const nodes = collectTextNodes(root, []);
      const startOf = new Map();
      let acc = 0;
      for (const n of nodes) { startOf.set(n, acc); acc += n.textContent.length; }
      const all = nodes.map((n) => n.textContent).join('');
      const a = boundaryIndex(this.startContainer, this.startOffset, startOf);
      const b = boundaryIndex(this.endContainer, this.endOffset, startOf);
      return all.slice(Math.min(a, b), Math.max(a, b));
    },
    intersectsNode(el) {
      const nodes = collectTextNodes(root, []);
      const startOf = new Map();
      let acc = 0;
      for (const n of nodes) { startOf.set(n, acc); acc += n.textContent.length; }
      const absStart = boundaryIndex(this.startContainer, this.startOffset, startOf);
      const absEnd = boundaryIndex(this.endContainer, this.endOffset, startOf);
      const s = nodeTextStart(el, startOf);
      const e = nodeTextEnd(el, startOf);
      return !(e <= absStart || s >= absEnd);
    },
  };
  return range;
}

function makeDocument(root) {
  const listeners = {};
  const doc = {
    nodeType: 9,
    _selection: null,
    getSelection() { return doc._selection; },
    createRange() { return makeRange(root, root); },
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    removeEventListener(type, fn) {
      if (listeners[type]) listeners[type] = listeners[type].filter((entry) => entry !== fn);
    },
    dispatchCopy(event) { for (const fn of listeners.copy || []) fn(event); },
  };
  return doc;
}

function copyEvent() {
  const calls = { setData: [], preventDefault: 0 };
  return {
    calls,
    clipboardData: { setData(type, value) { calls.setData.push([type, value]); } },
    preventDefault() { calls.preventDefault += 1; },
  };
}

// Builds `<div class=...><p>row</p>...</div>`, returns { body, rows, texts }.
function buildBody(className, rows) {
  const body = element('div', className);
  const paras = rows.map((row) => {
    const p = element('p');
    p.appendChild(textNode(row));
    body.appendChild(p);
    return p;
  });
  return { body, paras };
}

// Drives the REAL listener over `<p>`-per-row rows and returns the copy event's call record, so every
// assertion below exercises the listener, not just the pure core.
function copyOverRows(rows, opts = {}) {
  const className = opts.className || 'msg-text message-body live-tail-text terminal-tail-body';
  const startRow = opts.startRow == null ? 0 : opts.startRow;
  const endRow = opts.endRow == null ? rows.length - 1 : opts.endRow;
  const { body, paras } = buildBody(className, rows);
  const doc = makeDocument(body);
  LiveTailCopy.installLiveTailCopy(doc);
  const range = makeRange(body, body);
  range.setStart(paras[startRow].children[0], opts.startOffset || 0);
  range.setEnd(paras[endRow].children[0], opts.endOffset == null ? rows[endRow].length : opts.endOffset);
  doc._selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => range };
  const event = copyEvent();
  doc.dispatchCopy(event);
  return event;
}

// A synthetic command's 3 rows, exactly as the phone's Live tail renders them (each prefixed by the
// 2-space Ink indent): a long one-liner, hard-wrapped by Claude Code.
const SAMPLE_ROWS = [
  "  cd /srv/app; while :; do clear; date; ps -o pid,etime,%cpu,rss,command -p \"$(pgrep -f 'run-server.js serve' | paste -sd, -)\" 2>/dev/null | cut -c1-110; echo; ls -lhT /var/log/app/current/*/*.log",
  "  /srv/app/state/*.json /srv/app/archive/2026/*/*.gz /srv/app/exports/*.csv 2>/dev/null | awk '{print $5, $8, $10}'; [ -f /var/log/app/server.err ] && tail -3 /var/log/app/server.err | cut -c1-150;",
  "  sleep 10; done",
];
const SAMPLE_COMMAND = [
  "cd /srv/app; while :; do clear; date; ps -o pid,etime,%cpu,rss,command -p \"$(pgrep -f 'run-server.js serve' | paste -sd, -)\" 2>/dev/null | cut -c1-110; echo; ls -lhT /var/log/app/current/*/*.log",
  "/srv/app/state/*.json /srv/app/archive/2026/*/*.gz /srv/app/exports/*.csv 2>/dev/null | awk '{print $5, $8, $10}'; [ -f /var/log/app/server.err ] && tail -3 /var/log/app/server.err | cut -c1-150;",
  "sleep 10; done",
].join(' ');

test('a copy over the 3 command rows writes ONE line', () => {
  const rows = ['Here is the command Claude ran:', ...SAMPLE_ROWS, 'Done.'];
  const { body, paras } = buildBody('msg-text message-body live-tail-text terminal-tail-body', rows);
  const doc = makeDocument(body);
  LiveTailCopy.installLiveTailCopy(doc);

  const range = makeRange(body, body);
  range.setStart(paras[1].children[0], 0);
  range.setEnd(paras[3].children[0], SAMPLE_ROWS[2].length);
  doc._selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => range };

  const event = copyEvent();
  doc.dispatchCopy(event);

  assert.equal(event.calls.preventDefault, 1, 'the copy event is handled');
  assert.deepEqual(event.calls.setData, [['text/plain', SAMPLE_COMMAND]]);
  assert.equal(SAMPLE_COMMAND.indexOf('\n'), -1, 'the command is one line');
});

test('(conversation mode): the .live-tail-text body is covered too', () => {
  // public/m/app.js:9382/9373 render conversation/standalone response turns into
  // `<div class="msg-text live-tail-text">` (no `.terminal-tail-body`), so the listener must match it.
  const rows = ['Preface.', ...SAMPLE_ROWS];
  const { body, paras } = buildBody('msg-text live-tail-text', rows);
  const doc = makeDocument(body);
  LiveTailCopy.installLiveTailCopy(doc);

  const range = makeRange(body, body);
  range.setStart(paras[1].children[0], 0);
  range.setEnd(paras[3].children[0], SAMPLE_ROWS[2].length);
  doc._selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => range };

  const event = copyEvent();
  doc.dispatchCopy(event);

  assert.equal(event.calls.preventDefault, 1);
  assert.equal(event.calls.setData[0][1].split('\n').length, 1);
  assert.equal(event.calls.setData[0][1], SAMPLE_COMMAND);
});

test('the same 3 rows inside ONE <p> joined by <br> also rejoin to one line', () => {
  // With NO blank row between the wrapped command rows, the phone's fallback markdown
  // renderer emits `<p>r1<br>r2<br>r3</p>` (public/js/message-renderer/parts/01-functions.js
  // flushParagraph joins a paragraph's lines with `<br>`), so `<p>`-textContent alone would run the rows
  // together and lose the wrap-boundary spaces. The listener splits on `<br>` exactly as the browser's
  // own copy does.
  const p = element('p');
  const t1 = textNode(SAMPLE_ROWS[0]); p.appendChild(t1);
  p.appendChild(element('br'));
  const t2 = textNode(SAMPLE_ROWS[1]); p.appendChild(t2);
  p.appendChild(element('br'));
  const t3 = textNode(SAMPLE_ROWS[2]); p.appendChild(t3);
  const body = element('div', 'msg-text message-body live-tail-text terminal-tail-body');
  body.appendChild(p);

  const doc = makeDocument(body);
  LiveTailCopy.installLiveTailCopy(doc);
  const range = makeRange(body, p);
  range.setStart(t1, 0);
  range.setEnd(t3, SAMPLE_ROWS[2].length);
  doc._selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => range };

  const event = copyEvent();
  doc.dispatchCopy(event);

  assert.equal(event.calls.preventDefault, 1);
  assert.deepEqual(event.calls.setData, [['text/plain', SAMPLE_COMMAND]]);
});

test('a selection outside every row body is untouched (no preventDefault)', () => {
  const outer = element('div', 'plain');
  const p = element('p');
  p.appendChild(textNode('just some prose on the phone'));
  outer.appendChild(p);
  const doc = makeDocument(outer);
  LiveTailCopy.installLiveTailCopy(doc);

  const range = makeRange(outer, outer);
  range.setStart(p.children[0], 0);
  range.setEnd(p.children[0], 12);
  doc._selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => range };

  const event = copyEvent();
  doc.dispatchCopy(event);

  assert.equal(event.calls.preventDefault, 0, 'the native copy is left alone');
  assert.deepEqual(event.calls.setData, []);
});

test('two short real rows on a 202-column tail stay TWO lines', () => {
  // The rows are short; the session is 202 columns wide, so the edge is 201 and the greedy wrap test
  // (7 + 1 + 2 > 201) is false — a genuine newline is preserved. cleanRows then strips the block's
  // common 2-space Ink indent, the same as it does for the desktop selection (clean-copy.js:275+).
  const event = copyOverRows(['  cd /tmp', '  ls']);
  assert.equal(event.calls.preventDefault, 1, 'the copy event is handled');
  assert.equal(event.calls.setData[0][1], 'cd /tmp\nls');
});

test('three un-wrapped short rows on a 202-column tail stay THREE lines (rule C3)', () => {
  // The case the widest-row fallback got WRONG: on a 202-column tail these three fit side by side
  // under a guessed edge of 15 (the widest row, 6, minus one), so they merged into one line. With the
  // session's own width there is no guessing and each row is its own line.
  const event = copyOverRows(['a.txt', 'bb.txt', 'c.txt']);
  assert.equal(event.calls.preventDefault, 1);
  assert.equal(event.calls.setData[0][1], 'a.txt\nbb.txt\nc.txt');
});

test('with no known terminal width the listener leaves the copy untouched', () => {
  // No `cols` on the frame (a session with no PTY width) and no `window.CTMLiveTailCols` on the page:
  // the listener must not rejoin and must not preventDefault — the browser's native copy runs.
  const saved = globalThis.CTMLiveTailCols;
  try {
    globalThis.CTMLiveTailCols = undefined;
    const absent = copyOverRows([...SAMPLE_ROWS]);
    assert.equal(absent.calls.preventDefault, 0, 'no width -> the native copy is left alone');
    assert.deepEqual(absent.calls.setData, []);
    assert.equal(LiveTailCopy.readCols({}), 0, 'an absent width reads as 0');

    globalThis.CTMLiveTailCols = 0;
    assert.equal(copyOverRows([...SAMPLE_ROWS]).calls.preventDefault, 0, 'a zero width is not a width');
    globalThis.CTMLiveTailCols = -80;
    assert.equal(copyOverRows([...SAMPLE_ROWS]).calls.preventDefault, 0, 'a negative width is not a width');
    globalThis.CTMLiveTailCols = 'wide';
    assert.equal(copyOverRows([...SAMPLE_ROWS]).calls.preventDefault, 0, 'a non-numeric width is not a width');

    globalThis.CTMLiveTailCols = '202';
    assert.equal(LiveTailCopy.readCols(globalThis), 202, 'a numeric string is coerced');
    assert.equal(copyOverRows([...SAMPLE_ROWS]).calls.preventDefault, 1, 'a known width handles the copy');
  } finally {
    globalThis.CTMLiveTailCols = saved;
  }
});

test('an unlisted shape: a single-row partial selection cuts both ends and keeps the column', () => {
  const rows = ['  alpha beta gamma'];
  // columns 2..7 are "alpha"; the first row is left-padded to its selection column so cleanRows still
  // reads the row's geometry (`lastCol`), then cleanRows strips the block's common indent as usual.
  const selected = LiveTailCopy.rowsForSelection(rows, 0, 2, 0, 7);
  assert.deepEqual(selected, ['  alpha']);
  assert.equal(CleanCopy.cleanRows(CleanCopy.rowsFromStrings(selected), { edge: 30 }), 'alpha');
});

test('an unlisted shape: a collapsed / empty selection is untouched', () => {
  const { body } = buildBody('live-tail-text', ['  a', '  b']);
  const doc = makeDocument(body);
  LiveTailCopy.installLiveTailCopy(doc);
  doc._selection = { isCollapsed: true, rangeCount: 1, getRangeAt: () => makeRange(body, body) };
  const event = copyEvent();
  doc.dispatchCopy(event);
  assert.equal(event.calls.preventDefault, 0);

  doc._selection = { isCollapsed: false, rangeCount: 0, getRangeAt: () => { throw new Error('no range'); } };
  const event2 = copyEvent();
  doc.dispatchCopy(event2);
  assert.equal(event2.calls.preventDefault, 0);
});

test('an unlisted shape: no TerminalCleanCopy means the native copy runs', () => {
  const { body, paras } = buildBody('live-tail-text', [...SAMPLE_ROWS]);
  const doc = makeDocument(body);
  LiveTailCopy.installLiveTailCopy(doc);
  const range = makeRange(body, body);
  range.setStart(paras[0].children[0], 0);
  range.setEnd(paras[2].children[0], SAMPLE_ROWS[2].length);
  doc._selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => range };
  const saved = globalThis.TerminalCleanCopy;
  try {
    globalThis.TerminalCleanCopy = undefined;
    const event = copyEvent();
    doc.dispatchCopy(event);
    assert.equal(event.calls.preventDefault, 0, 'without the ladder the phone keeps the browser copy');
  } finally {
    globalThis.TerminalCleanCopy = saved;
  }
});

test('an unlisted shape: a body with no <p> children is one row', () => {
  const body = element('div', 'live-tail-text');
  body.appendChild(textNode('  cd ~; and a wrapped tail here'));
  const doc = makeDocument(body);
  LiveTailCopy.installLiveTailCopy(doc);
  const range = makeRange(body, body);
  range.setStart(body.children[0], 0);
  range.setEnd(body.children[0], 32);
  doc._selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => range };
  const event = copyEvent();
  doc.dispatchCopy(event);
  assert.equal(event.calls.preventDefault, 1);
  assert.equal(event.calls.setData[0][1].indexOf('\n'), -1);
});

test('the module exposes installLiveTailCopy and its uninstall detaches the listener', () => {
  // The classic-script UMD publishes the API on the global (the /m/ page has no bootstrap that calls
  // it until installLiveTailCopy self-installs on `document`).
  assert.equal(typeof globalThis.installLiveTailCopy, 'function');
  assert.equal(globalThis.installLiveTailCopy, LiveTailCopy.installLiveTailCopy);
  assert.equal(typeof LiveTailCopy.rowsForSelection, 'function');

  const { body, paras } = buildBody('terminal-tail-body', [...SAMPLE_ROWS]);
  const doc = makeDocument(body);
  const uninstall = LiveTailCopy.installLiveTailCopy(doc);
  const range = makeRange(body, body);
  range.setStart(paras[0].children[0], 0);
  range.setEnd(paras[2].children[0], SAMPLE_ROWS[2].length);
  doc._selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => range };

  const before = copyEvent();
  doc.dispatchCopy(before);
  assert.equal(before.calls.preventDefault, 1);

  uninstall();
  const after = copyEvent();
  doc.dispatchCopy(after);
  assert.equal(after.calls.preventDefault, 0, 'the uninstalled listener no longer handles the copy');
});
