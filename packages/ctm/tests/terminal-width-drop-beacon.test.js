'use strict';

// The read-only width-drop beacon.
//
// The incident narrowed the hub's live xterm 191 -> 88 columns with rows steady and
// nothing recorded which element took the width. The beacon fires from the REAL
// _markTerminalLayoutChanged (runtime-02.js) and reads the REAL runtime-04.js helpers, so the one
// call line in runtime-02.js is load-bearing: deleting it makes the assertion fail (revert-proof
// recorded in the work report).
//
// Every test runs a fresh vm context, because the rate-limit ledger is module state.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const { createClientDiagHandler } = require('../lib/client-diag-handler');

const RUNTIME_02 = path.join(__dirname, '..', 'public/js/terminal/runtime-02.js');
const RUNTIME_04 = path.join(__dirname, '..', 'public/js/terminal/runtime-04.js');

const runtime04 = fs.readFileSync(RUNTIME_04, 'utf8');
const runtime02 = fs.readFileSync(RUNTIME_02, 'utf8');

// The real label rule (shared by the whole terminal-area diagnostic family)...
const labelSource = extractFunctionSource(runtime04, '_terminalAreaElementLabel', { kind: 'function' }).text;
// ...and the real width-drop block: its constants, its bounded ledger, and the two helpers.
const widthDropSource = (() => {
  const start = runtime04.indexOf('const TERMINAL_WIDTH_DROP_CHARS');
  const end = runtime04.indexOf('// ── Shared-terminal-area beacon');
  assert.ok(start > 0 && end > start, 'the width-drop block must stay sliceable out of runtime-04.js');
  const block = runtime04.slice(start, end);
  for (const name of ['_terminalWidthDropDetails', '_noteTerminalWidthDrop', '_terminalWidthDropSentAt', '_terminalWidthDropSeenCols']) {
    assert.ok(block.includes(name), `${name} must live inside the width-drop block`);
  }
  return block;
})();
// The REAL converged call site.
const layoutChangedSource = extractFunctionSource(runtime02, '_markTerminalLayoutChanged', { kind: 'function' }).text;

const SECRET = 'sk-SECRET-token-123';

test('wiring: _markTerminalLayoutChanged still ends with the one beacon call line', () => {
  assert.match(layoutChangedSource, /if \(s && typeof _noteTerminalWidthDrop === 'function'\) _noteTerminalWidthDrop\(s, reason\);/,
    'runtime-02.js _markTerminalLayoutChanged must call the width-drop beacon');
});

function el(o = {}) {
  const node = {
    id: o.id || '',
    className: o.cls || '',
    children: [],
    parentElement: null,
    nodeType: 1,
    textContent: SECRET,
    _w: o.w == null ? 100 : o.w,
    _display: o.display || 'block',
    _pos: o.pos || 'static',
    _overlay: !!o.overlay,
    getBoundingClientRect() { return { width: this._w, height: o.h == null ? 400 : o.h }; },
    querySelector(selector) {
      return this._overlay && /ctm-history-overlay|ctm-history-scroll/.test(selector) ? { id: 'overlay' } : null;
    },
  };
  return node;
}

function body() {
  const b = el({ id: '__body' });
  b.parentElement = null;
  return b;
}

// #main > (#sidebar, .col > #terminal-area > #term-<id> > .ctm-term-scroller > .xterm), and
// #queue-panel beside .col. Returns the nodes the tests poke at.
function buildDom(opts = {}) {
  const root = body();
  const main = el({ id: 'main', w: opts.mainW == null ? 2400 : opts.mainW });
  const sidebar = el({ id: 'sidebar', w: 260 });
  const col = el({ cls: 'col', w: 2140 });
  const queue = el({ id: 'queue-panel', w: 320, display: opts.queueVisible === false ? 'none' : 'block' });
  const area = el({ id: 'terminal-area', w: 2140 });
  const container = el({ id: 'term-abc123', w: opts.containerW == null ? 1440 : opts.containerW });
  const scroller = el({ cls: 'ctm-term-scroller', w: opts.scrollerW == null ? 1440 : opts.scrollerW });
  const xterm = el({ cls: 'xterm', w: 1440 });
  const spurious = el({ id: 'absolute-panel', w: 900, pos: 'absolute' });

  for (const node of [sidebar, col, queue, spurious]) { node.parentElement = main; main.children.push(node); }
  col.parentElement = main;
  area.parentElement = col; col.children.push(area);
  container.parentElement = area; area.children.push(container);
  scroller.parentElement = container; container.children.push(scroller);
  xterm.parentElement = scroller; scroller.children.push(xterm);
  main.parentElement = root; root.children.push(main);

  const throwing = { on: false };
  const byId = new Map([['main', main], [container.id, container], [queue.id, queue], [sidebar.id, sidebar],
    [area.id, area], ['__body', root]]);
  const document = {
    body: root,
    getElementById: (id) => byId.get(id) || null,
  };
  const getComputedStyle = (node) => {
    if (throwing.on) throw new Error('boom');
    return { display: node._display, position: node._pos };
  };
  return { root, main, sidebar, col, queue, area, container, scroller, xterm, spurious, document, getComputedStyle, throwing };
}

function harness(opts = {}) {
  const sent = [];
  const clock = { now: opts.clock == null ? 1000 : opts.clock };
  const dom = buildDom(opts);
  const window = { innerWidth: 2560, _ctmState: { queuePanelOpen: opts.queuePanelOpen === true, sidebarManuallyHidden: opts.sidebarHidden === true } };
  window.send = (message) => { sent.push(message); return true; };
  const phases = { PAINT_SETTLING: 'paint-settling' };
  const effects = { epochs: 0, phases: [] };
  const sandbox = { console, document: dom.document, window, getComputedStyle: dom.getComputedStyle };
  sandbox.Date = { now: () => clock.now };
  sandbox._bumpTerminalViewEpoch = () => { effects.epochs += 1; return true; };
  sandbox._setTerminalViewPhase = (s, phase, reason) => { effects.phases.push([phase, reason]); };
  sandbox._terminalRestorePhases = () => phases;
  vm.createContext(sandbox);
  vm.runInContext([labelSource, widthDropSource, layoutChangedSource].join('\n'), sandbox);

  const session = {
    _id: opts.sessionId === undefined ? 'abc123' : opts.sessionId,
    term: {
      cols: opts.cols == null ? 191 : opts.cols,
      rows: opts.rows == null ? 45 : opts.rows,
      element: dom.xterm,
      dimensions: { css: { cell: { width: opts.cellW == null ? 7.53 : opts.cellW } } },
    },
    meta: opts.machine ? { machine: opts.machine } : {},
  };
  return {
    sandbox, session, sent, dom, clock, effects, window,
    layoutChanged: (reason) => sandbox._markTerminalLayoutChanged(session, reason),
    setCols(cols) { session.term.cols = cols; },
  };
}

test('a 191 -> 88 drop through the real _markTerminalLayoutChanged sends one frame', () => {
  const h = harness();
  h.layoutChanged('xterm-resize');                       // baseline: nothing to compare against yet
  assert.equal(h.sent.length, 0);
  assert.equal(h.session._widthDropSeenCols, undefined, 'the beacon adds no session field');

  h.setCols(88);
  h.layoutChanged('xterm-resize');

  assert.equal(h.sent.length, 1, 'exactly one beacon frame for one qualifying drop');
  const frame = h.sent[0];
  assert.equal(frame.type, 'client-diag');
  assert.equal(frame.id, 'abc123');
  assert.equal(frame.event, 'client-terminal-width-drop');
  assert.equal(frame.details.oldCols, 191);
  assert.equal(frame.details.newCols, 88);
  assert.equal(frame.details.rows, 45);
  assert.equal(frame.details.innerW, 2560);
  assert.equal(frame.details.parentW, 1440);
  assert.equal(frame.details.reason, 'xterm-resize');
  assert.ok(frame.details.chain.length > 0 && frame.details.chain.includes('#main:2400'), frame.details.chain);
  assert.ok(frame.details.mainKids.length > 0 && frame.details.mainKids.includes('#sidebar:260'), frame.details.mainKids);
  // The call site's own effects are untouched.
  assert.equal(typeof h.session._lastLocalTermGridChangeAt, 'number');
  assert.equal(h.effects.epochs, 2);
  assert.equal(h.effects.phases.length, 2);
});

test('no baseline, a <=4-column drop, a widening, and a rows-only change all send nothing', () => {
  const first = harness();
  first.layoutChanged('xterm-resize');                   // first call: seen=191 recorded, nothing sent
  assert.equal(first.sent.length, 0);

  const small = harness();
  small.layoutChanged('xterm-resize');
  small.setCols(188);
  small.layoutChanged('xterm-resize');
  assert.equal(small.sent.length, 0, 'a drop of 3 columns is scrollbar/padding jitter');

  const edge = harness();
  edge.layoutChanged('xterm-resize');
  edge.setCols(187);
  edge.layoutChanged('xterm-resize');
  assert.equal(edge.sent.length, 0, 'a drop of exactly 4 columns is still inside the band');

  const wide = harness({ cols: 88 });
  wide.layoutChanged('xterm-resize');
  wide.setCols(191);
  wide.layoutChanged('xterm-resize');
  assert.equal(wide.sent.length, 0, 'a widening is not a drop');

  const rowsOnly = harness();
  rowsOnly.layoutChanged('xterm-resize');
  rowsOnly.session.term.rows = 60;
  rowsOnly.layoutChanged('xterm-resize');
  assert.equal(rowsOnly.sent.length, 0, 'rows are not part of the trigger');
  assert.equal(rowsOnly.session._widthDropSeenCols, undefined, 'the beacon adds no session field');
});

test('one frame per session per 10 s, and a second once the window has passed', () => {
  const h = harness();
  h.layoutChanged('xterm-resize');                       // seen 191
  h.setCols(88);
  h.layoutChanged('xterm-resize');                       // qualifying -> frame 1
  assert.equal(h.sent.length, 1);

  h.setCols(200);                                        // widening (seen -> 200, nothing sent)
  h.layoutChanged('xterm-resize');
  h.setCols(88);
  h.clock.now += 5000;                                   // inside the 10 s window
  h.layoutChanged('xterm-resize');
  assert.equal(h.sent.length, 1, 'a second qualifying drop inside 10 s is rate-limited');

  h.setCols(200);
  h.layoutChanged('xterm-resize');
  h.setCols(88);
  h.clock.now += 10001;                                  // past the window
  h.layoutChanged('xterm-resize');
  assert.equal(h.sent.length, 2, 'after 10 s the same session beacons again');
  assert.equal(h.sent[1].details.oldCols, 200);
  assert.equal(h.sent[1].details.newCols, 88);
});

test('distinct sessions each get their own window', () => {
  const h = harness();
  const term = () => ({ cols: 191, rows: 45, element: h.dom.xterm, dimensions: { css: { cell: { width: 7.53 } } } });
  const a = { _id: 'aaa111', term: term(), meta: {} };
  const b = { _id: 'bbb222', term: term(), meta: {} };
  h.sandbox._markTerminalLayoutChanged(a, 'xterm-resize');
  h.sandbox._markTerminalLayoutChanged(b, 'xterm-resize');
  a.term.cols = 88;
  b.term.cols = 88;
  h.sandbox._markTerminalLayoutChanged(a, 'xterm-resize');
  h.sandbox._markTerminalLayoutChanged(b, 'xterm-resize');
  assert.deepEqual(h.sent.map((frame) => frame.id), ['aaa111', 'bbb222']);
});

test('mainKids lists a visible #queue-panel and omits a display:none one', () => {
  const visible = harness();
  const withQueue = visible.sandbox._terminalWidthDropDetails(visible.session, 'abc123', 191, 88, 'xterm-resize');
  assert.ok(withQueue.mainKids.includes('#queue-panel:320'), withQueue.mainKids);
  assert.ok(withQueue.mainKids.includes('#sidebar:260'), withQueue.mainKids);
  assert.ok(withQueue.mainKids.includes('.col:2140'), withQueue.mainKids);
  assert.ok(!withQueue.mainKids.includes('absolute-panel'), 'absolute children are out of flow');

  const hidden = harness({ queueVisible: false });
  const withoutQueue = hidden.sandbox._terminalWidthDropDetails(hidden.session, 'abc123', 191, 88, 'xterm-resize');
  assert.ok(!withoutQueue.mainKids.includes('queue-panel'), withoutQueue.mainKids);
  assert.deepEqual(Object.keys(withQueue).length, Object.keys(withoutQueue).length);
});

test('a throwing getComputedStyle yields details.error and never escapes the call site', () => {
  const h = harness();
  h.dom.throwing.on = true;
  h.layoutChanged('xterm-resize');                       // baseline probe (details not built for it)
  h.setCols(88);
  assert.doesNotThrow(() => h.layoutChanged('xterm-resize'));

  assert.equal(h.sent.length, 1);
  const details = h.sent[0].details;
  assert.equal(details.error, 'boom');
  assert.equal(details.oldCols, 191);
  assert.equal(details.newCols, 88);
  assert.equal(details.chain, undefined);
  // The call site's own effects still happen.
  assert.equal(typeof h.session._lastLocalTermGridChangeAt, 'number');
  assert.equal(h.effects.epochs, 2);
});

test('bounded flat details, no text content, and the real client-diag sanitizer keeps them', () => {
  const h = harness({ machine: 'box-a', queuePanelOpen: true, sidebarHidden: true });
  h.dom.container._overlay = true;
  const details = h.sandbox._terminalWidthDropDetails(h.session, 'abc123', 191, 88, 'x'.repeat(90));
  const keys = Object.keys(details);
  assert.ok(keys.length <= 24, `keys ${keys.length}`);
  assert.equal(keys.length, 13);
  for (const [key, value] of Object.entries(details)) {
    assert.ok(typeof value === 'number' || typeof value === 'string', `${key} is a scalar`);
    if (typeof value === 'string') assert.ok(value.length <= 120, `${key} length ${value.length}`);
  }
  assert.equal(details.reason.length, 40);
  assert.equal(details.box, 1);
  assert.equal(details.reader, 1);
  assert.equal(details.queueOpen, 1);
  assert.equal(details.sidebarHidden, 1);
  assert.equal(details.cellW, 7.5);
  assert.ok(!JSON.stringify(details).includes(SECRET), 'no terminal text in telemetry');

  const recorded = [];
  const handler = createClientDiagHandler({
    getSession: () => ({}),
    recordDiagnostic: (id, event, detail) => recorded.push({ id, event, detail }),
  });
  handler({}, { id: 'abc123', event: 'client-terminal-width-drop', details });
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].event, 'client-client-terminal-width-drop');
  for (const [key, value] of Object.entries(details)) {
    if (typeof value === 'string' && value.length > 120) continue;   // the sanitizer's own 120-char cut
    assert.equal(recorded[0].detail[key], value, `${key} survives the generic passthrough`);
  }
});

test('the beacon is read-only: a beacon never resizes, refits or mutates the grid', () => {
  const h = harness();
  const before = { cols: h.session.term.cols, rows: h.session.term.rows };
  h.layoutChanged('xterm-resize');
  h.setCols(88);
  h.layoutChanged('xterm-resize');
  assert.equal(h.sent.length, 1);
  assert.deepEqual({ cols: h.session.term.cols, rows: h.session.term.rows }, { cols: 88, rows: before.rows });
  assert.equal(h.session.term.resize, undefined, 'the beacon must never call term.resize');
  assert.equal(h.session._suppressResize, undefined);
});

test('a session without an id, and a host without a sender, both stay silent', () => {
  const noId = harness({ sessionId: '' });
  noId.layoutChanged('xterm-resize');
  noId.setCols(88);
  noId.layoutChanged('xterm-resize');
  assert.equal(noId.sent.length, 0, 'no sessionId means no beacon');

  const noSender = harness();
  noSender.window.send = null;
  noSender.layoutChanged('xterm-resize');
  noSender.setCols(88);
  noSender.layoutChanged('xterm-resize');
  assert.equal(noSender.sent.length, 0);
});
