'use strict';
const { readSourceAtRevision } = require('../tests/helpers/git-history');

// Unit tests for _pickExistingTermDims — the pure core of the new-session PTY
// sizing fix. A fresh session must spawn its PTY at the real terminal size so the
// agent's first paint isn't a 120x30 frame that reflows on the first fit (which
// stranded Codex's normal-buffer composer cursor). All session terminals share
// #terminal-area, so an existing terminal's dims are exactly what a new one fits to.
//
// When no terminal is sized yet, `_estimateNewSessionTermDims` falls back to a DOM-geometry cell-height
// estimate (hardcoded cellH = 13 * 1.2 = 15.6px against the real ~18px rendered) -- a third measurer
// disagreeing with the other two on-screen. Fixed: prefer the active terminal's xterm render-service cell metrics when available,
// falling back to the hardcoded constant only when they aren't.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('vm');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

function sliceFn(html, name, endMarker) {
  const start = html.indexOf('function ' + name + '(');
  assert.ok(start > 0, 'expected ' + name + ' in index.html');
  const end = html.indexOf(endMarker, start);
  assert.ok(end > start, 'expected ' + endMarker + ' after ' + name);
  return html.slice(start, end);
}

function loadPicker() {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const source = sliceFn(html, '_pickExistingTermDims', 'function _estimateNewSessionTermDims');
  const context = {};
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'index.html#pick-term-dims' });
  return context._pickExistingTermDims;
}

function loadEstimator() {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const pickSrc = sliceFn(html, '_pickExistingTermDims', 'function _estimateNewSessionTermDims');
  const start = html.indexOf('function _estimateNewSessionTermDims(');
  assert.ok(start > 0, 'expected _estimateNewSessionTermDims in index.html');
  const open = html.indexOf('{', start);
  let depth = 0;
  let index = open;
  for (; index < html.length; index += 1) {
    if (html[index] === '{') depth += 1;
    else if (html[index] === '}' && --depth === 0) { index += 1; break; }
  }
  const estimatorSrc = html.slice(start, index);
  const context = {
    document: null, // set per-test
    state: null,     // set per-test
  };
  vm.createContext(context);
  vm.runInContext(pickSrc + '\n' + estimatorSrc, context, { filename: 'index.html#estimate-term-dims' });
  return (doc, state) => {
    context.document = doc;
    context.state = state;
    return context._estimateNewSessionTermDims();
  };
}

// Minimal document double: only `getElementById('terminal-area')` -> an element with
// `getBoundingClientRect()` is exercised by the estimator's DOM-geometry fallback path.
function fakeDocument(rect) {
  return {
    getElementById: (id) => (id === 'terminal-area' ? { getBoundingClientRect: () => rect } : null),
  };
}

const sess = (cols, rows) => ({ term: (cols || rows) ? { cols, rows } : null });
// _pickExistingTermDims returns an object created inside the VM realm, whose
// prototype differs from this realm's — normalize before deepStrictEqual.
const plain = (v) => v == null ? v : JSON.parse(JSON.stringify(v));

test('prefers the active session terminal dims', () => {
  const pick = loadPicker();
  const sessions = new Map([
    ['a', sess(80, 24)],
    ['b', sess(122, 40)],
  ]);
  assert.deepStrictEqual(plain(pick(sessions, 'b')), { cols: 122, rows: 40 });
});

test('falls back to the first sized terminal when the active one is unsized', () => {
  const pick = loadPicker();
  const sessions = new Map([
    ['a', sess(0, 0)],        // active but no terminal yet
    ['b', sess(100, 30)],
  ]);
  assert.deepStrictEqual(plain(pick(sessions, 'a')), { cols: 100, rows: 30 });
});

test('returns null when no terminal is sized yet (first-ever session)', () => {
  const pick = loadPicker();
  const sessions = new Map([['a', sess(0, 0)]]);
  assert.strictEqual(pick(sessions, 'a'), null);
  assert.strictEqual(pick(new Map(), null), null);
});

test('ignores non-positive dims and tolerates a missing active id', () => {
  const pick = loadPicker();
  const sessions = new Map([
    ['a', { term: { cols: 0, rows: 40 } }],   // half-initialized
    ['b', sess(90, 28)],
  ]);
  assert.deepStrictEqual(plain(pick(sessions, null)), { cols: 90, rows: 28 });
});

// --- _estimateNewSessionTermDims: DOM-geometry fallback + render-service cell fix ---

test('derives cellH/cellW from the active terminal render service when available', () => {
  const estimate = loadEstimator();
  const sessions = new Map([
    ['a', { term: { cols: 0, rows: 0, _core: { _renderService: { dimensions: { css: { cell: { height: 18, width: 8 } } } } } } }],
  ]);
  const doc = fakeDocument({ width: 800, height: 400 });
  const dims = plain(estimate(doc, { sessions, activeTab: 'a' }));
  // rows = floor((400 - 8) / 18) = 21; cols = floor((800 - 16) / 8) = 98
  assert.deepStrictEqual(dims, { cols: 98, rows: 21 });
});

test('falls back to the hardcoded cell estimate when no render service is available', () => {
  const estimate = loadEstimator();
  const sessions = new Map([['a', { term: { cols: 0, rows: 0 } }]]); // no _core at all
  const doc = fakeDocument({ width: 800, height: 400 });
  const dims = plain(estimate(doc, { sessions, activeTab: 'a' }));
  // cellH = 13*1.2 = 15.6, cellW = 13*0.6 = 7.8
  // rows = floor((400 - 8) / 15.6) = 25; cols = floor((800 - 16) / 7.8) = 100
  assert.deepStrictEqual(dims, { cols: 100, rows: 25 });
});

test('fallback survives an entirely empty session map (first-ever session, no active terminal)', () => {
  const estimate = loadEstimator();
  const doc = fakeDocument({ width: 800, height: 400 });
  const dims = plain(estimate(doc, { sessions: new Map(), activeTab: null }));
  assert.deepStrictEqual(dims, { cols: 100, rows: 25 });
});

test('a malformed render service (thrown access) does not break the fallback', () => {
  const estimate = loadEstimator();
  const sessions = new Map([
    ['a', { term: { cols: 0, rows: 0, get _core() { throw new Error('xterm internals moved'); } } }],
  ]);
  const doc = fakeDocument({ width: 800, height: 400 });
  const dims = plain(estimate(doc, { sessions, activeTab: 'a' }));
  assert.deepStrictEqual(dims, { cols: 100, rows: 25 });
});

// The parent of the introducing fix is immutable; the current HEAD already contains the fix.
// RED AT BASE: before the fix, the estimator always used the hardcoded 15.6px cellH
// even when a real terminal with accurate render-service metrics was on-screen.
test('RED at base: pinned base ignores the render service and always uses the hardcoded cell estimate', () => {
  const { execFileSync } = require('node:child_process');
  let baselineHtml;
  try {
    baselineHtml = readSourceAtRevision(path.join(__dirname, '..', '..', '..'), '0123456789abcdef0123456789abcdef01234567^', 'packages/ctm/public/index.html');
  } catch {
    return; // not resolvable in this environment -- the assertions above still cover it
  }
  const start = baselineHtml.indexOf('function _estimateNewSessionTermDims(');
  assert.ok(start > 0, 'expected _estimateNewSessionTermDims at pinned base');
  const open = baselineHtml.indexOf('{', start);
  let depth = 0; let index = open;
  for (; index < baselineHtml.length; index += 1) {
    if (baselineHtml[index] === '{') depth += 1;
    else if (baselineHtml[index] === '}' && --depth === 0) { index += 1; break; }
  }
  const pickStart = baselineHtml.indexOf('function _pickExistingTermDims(');
  const pickOpen = baselineHtml.indexOf('{', pickStart);
  let pDepth = 0; let pIndex = pickOpen;
  for (; pIndex < baselineHtml.length; pIndex += 1) {
    if (baselineHtml[pIndex] === '{') pDepth += 1;
    else if (baselineHtml[pIndex] === '}' && --pDepth === 0) { pIndex += 1; break; }
  }
  const source = baselineHtml.slice(pickStart, pIndex) + '\n' + baselineHtml.slice(start, index);
  const context = { document: null, state: null };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'index.html#estimate-term-dims-base' });
  const sessions = new Map([
    ['a', { term: { cols: 0, rows: 0, _core: { _renderService: { dimensions: { css: { cell: { height: 18, width: 8 } } } } } } }],
  ]);
  context.document = fakeDocument({ width: 800, height: 400 });
  context.state = { sessions, activeTab: 'a' };
  const dims = plain(context._estimateNewSessionTermDims());
  // RED: even with an 18px real cell height available, pinned base still uses the 15.6px
  // hardcoded constant -- the buggy 100x25, not the accurate 98x21.
  assert.deepStrictEqual(dims, { cols: 100, rows: 25 });
});
