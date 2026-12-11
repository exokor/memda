'use strict';

// The terminal keyboard copy goes through the ONE clean-copy ladder.
//
// The defect: `public/index.html` 's `attachCustomKeyEventHandler` (~:10966/10976/10985) called
// `term.getSelection()` directly for Cmd/Ctrl+C, Cmd/Ctrl+Shift+C and Windows Ctrl+Insert. Its
// `preventDefault()` stopped the browser `copy` event, so the clean-copy listener never ran and the
// clipboard got xterm's raw hard-wrapped rows. This change adds two exports to the wire --
// `terminalHasCopySelection` and `terminalCopySelectionShortcut` -- and swaps the three raw sites for
// calls to them, so every keyboard gesture runs the same ladder the `copy` event runs: seam, then T1
// reply source, then T2 cleaned screen, then "as shown" when the pref is OFF (byte for byte).
//
// The wire is loaded the same way `tests/terminal-clean-copy-warm-gate.test.js` and
// `tests/terminal-context-menu.test.js` load it: a classic-script vm sandbox with the globals the wire
// reads. `CtmClientPlatform`, `document.execCommand` and a fake xterm Terminal are stubbed from the
// observation points the acceptance criteria name.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CleanCopy = require('../public/js/terminal/clean-copy.js');

const WIRE_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'clean-copy-wire.js'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

// ------------------------------------------------------------------------------------------------
// A synthetic monitoring command: three rows, cols 202, each row 2-space indented
// and padded to 202 columns. The hard-wrapped rows are ONE command; the ladder must rejoin them to a
// single line joined by single spaces.
// ------------------------------------------------------------------------------------------------
const SAMPLE_CMD = [
  'cd /srv/app; while :; do clear; date; ps -o pid,etime,%cpu,rss,command -p "$(pgrep -f \'run-server.js serve\' | paste -sd, -)" 2>/dev/null | cut -c1-110; echo; ls -lhT /var/log/app/current/*/*.log',
  '/srv/app/state/*.json /srv/app/archive/2026/*/*.gz /srv/app/exports/*.csv 2>/dev/null | awk \'{print $5, $8, $10}\'; [ -f /var/log/app/server.err ] && tail -3 /var/log/app/server.err | cut -c1-150;',
  'sleep 10; done',
];
const SAMPLE_COLS = 202;
const SAMPLE_ROWS = SAMPLE_CMD.map((row) => '  ' + row);
const SAMPLE_ONE_LINE = SAMPLE_CMD.join(' ');

// ------------------------------------------------------------------------------------------------
// Harness
// ------------------------------------------------------------------------------------------------

// A classic-script sandbox: the globals the wire reads, plus the two observation points the acceptance criteria
// name -- `CtmClientPlatform.copyText` and `document.execCommand` (the rich write).
function loadWire(extra = {}) {
  const writes = [];
  const ctx = {
    console,
    TerminalCleanCopy: CleanCopy,
    CtmClientPlatform: {
      copyText(text) { writes.push(String(text == null ? '' : text)); return Promise.resolve({ ok: true }); },
    },
    showToast() {},
    localStorage: { value: '1', getItem() { return this.value; }, setItem(_k, v) { this.value = String(v); } },
    writes,
  };
  Object.assign(ctx, extra);
  vm.createContext(ctx);
  vm.runInContext(WIRE_SRC, ctx, { filename: 'clean-copy-wire.js' });
  return ctx;
}

// One buffer row per line, one cell per column, exactly what xterm's IBuffer offers. Rows are padded
// to `cols` (the TUI paint), and the selection position spans the requested columns.
function fakeTerm(lines, opts = {}) {
  const cols = opts.cols || Math.max(1, ...lines.map((line) => String(line).length));
  const padded = lines.map((line) => String(line).padEnd(cols, ' '));
  const getLine = (y) => {
    const source = padded[y];
    if (source == null) return null;
    return { getCell: (x) => ({ getChars: () => source[x] || '', getWidth: () => 1 }) };
  };
  return {
    cols,
    buffer: { active: { cols, getLine } },
    hasSelection: () => opts.hasSelection !== false,
    getSelection: () => (opts.selection != null ? opts.selection : padded.join('\n')),
    getSelectionPosition: () => opts.position || { start: { x: 0, y: 0 }, end: { x: cols, y: padded.length - 1 } },
  };
}

// `document.execCommand('copy')` runs the one-shot capture listener synchronously, as a browser does,
// and the listener's `setData` is captured -- the rich write's observation point.
function fakeDocument(captured) {
  const listeners = [];
  return {
    addEventListener(type, fn) { if (type === 'copy') listeners.push(fn); },
    removeEventListener(type, fn) { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
    execCommand(cmd) {
      if (cmd !== 'copy') return false;
      const event = {
        clipboardData: { setData: (type, value) => { captured[type] = String(value); } },
        preventDefault() {},
        stopImmediatePropagation() {},
      };
      for (const fn of [...listeners]) fn(event);
      return true;
    },
  };
}

// ------------------------------------------------------------------------------------------------
// Pref ON -- an xterm selection over the 3 command rows rejoins to ONE line
// ------------------------------------------------------------------------------------------------

test('the 3 wrapped command rows copy as ONE line, via the rich writer (writeClipboard)', () => {
  const captured = {};
  const wire = loadWire({ document: fakeDocument(captured) });
  const term = fakeTerm(SAMPLE_ROWS, { cols: SAMPLE_COLS });

  const handled = wire.terminalCopySelectionShortcut(term, 'ac1a');
  assert.equal(handled, true, 'the shortcut handled the gesture');
  assert.equal(typeof captured['text/plain'], 'string', 'the rich writer set text/plain');
  assert.ok(!captured['text/plain'].includes('\n'), 'the cleaned text has no newline');
  assert.equal(captured['text/plain'], SAMPLE_ONE_LINE, 'equals the command joined by single spaces');
  assert.equal(captured['text/html'], undefined, 'T2 writes text/plain only');
  assert.equal(wire.writes.length, 0, 'the rich path succeeded, so the copyText fallback never ran');
});

// ------------------------------------------------------------------------------------------------
// Pref OFF -- exactly term.getSelection() through CtmClientPlatform.copyText
// ------------------------------------------------------------------------------------------------

test('with the pref OFF the shortcut writes exactly term.getSelection()', () => {
  const captured = {};
  const wire = loadWire({ document: fakeDocument(captured) });
  wire.localStorage.value = '0';
  const term = fakeTerm(SAMPLE_ROWS, { cols: SAMPLE_COLS });

  const handled = wire.terminalCopySelectionShortcut(term, 'ac1b');
  assert.equal(handled, true);
  assert.deepEqual(wire.writes, [term.getSelection()], 'copyText got term.getSelection() byte for byte');
  assert.ok(wire.writes[0].includes('\n'), 'the raw wrapped selection is what today\'s behaviour writes');
  assert.equal(captured['text/plain'], undefined, 'the pref OFF path never reaches writeClipboard');
});

// ------------------------------------------------------------------------------------------------
// No selection and no seam -- false, nothing written
// ------------------------------------------------------------------------------------------------

test('no xterm selection and no seam returns false and writes nothing', () => {
  const captured = {};
  const wire = loadWire({ document: fakeDocument(captured) });
  const term = fakeTerm(['x'], { hasSelection: false });

  assert.equal(wire.terminalHasCopySelection(term, 'ac1c'), false);
  assert.equal(wire.terminalCopySelectionShortcut(term, 'ac1c'), false);
  assert.equal(wire.writes.length, 0, 'no copyText write');
  assert.deepEqual(captured, {}, 'no rich write');
});

// ------------------------------------------------------------------------------------------------
// A seam selection is a selection -- the seam path owns the write
// ------------------------------------------------------------------------------------------------

test('a seam selection counts and copies through copyAsync', () => {
  const seamCalls = [];
  const wire = loadWire({
    document: fakeDocument({}),
    SeamSelectionWire: {
      hasSelection: () => true,
      copyAsync: (sessionId, flavour) => { seamCalls.push({ sessionId, flavour }); return Promise.resolve({ ok: true }); },
      copyTextSync: () => null,
    },
  });
  const term = fakeTerm(['no live xterm selection'], { hasSelection: false });

  assert.equal(wire.terminalHasCopySelection(term, 'ac1d'), true, 'a seam selection counts as a selection');
  assert.equal(wire.terminalCopySelectionShortcut(term, 'ac1d'), true, 'the shortcut handled it');
  assert.deepEqual(seamCalls, [{ sessionId: 'ac1d', flavour: 'clean' }], 'the seam async copy ran with the clean flavour');
  assert.equal(wire.writes.length, 0, 'the seam wire owns the write');
});

// ------------------------------------------------------------------------------------------------
// A real multi-line selection stays multi-line
// ------------------------------------------------------------------------------------------------
// T2 (`cleanRows`) rejoins a row into the previous one ONLY when the next row's first token cannot
// have fit on the same pane line. Its default edge is the widest row IN THE SELECTION, which is
// NARROWER than the pane whenever the selection's rows are short -- so three short rows greedily
// rejoin to `a b c`, and short real lines like `cd /tmp` + `ls` join to one line (a wrong one).
// The live path therefore passes the real pane width (`term.cols - 1`) as the edge. These tests pin
// that, and the third test is the counterfactual (no edge) that shows the assertion is not vacuous.

test('three short real rows at cols 202 copy as three lines (pane edge)', () => {
  const captured = {};
  const wire = loadWire({ document: fakeDocument(captured) });
  const term = fakeTerm(['a', 'b', 'c'], { cols: 202 });

  assert.equal(wire.terminalCopySelectionShortcut(term, 'ac1e'), true, 'the shortcut handled the gesture');
  assert.equal(captured['text/plain'], 'a\nb\nc', 'the pane edge keeps three short rows as three lines');
  assert.equal((captured['text/plain'].match(/\n/g) || []).length, 2, 'exactly three lines');
});

test('two short indented rows at cols 202 copy as two lines (pane edge)', () => {
  const captured = {};
  const wire = loadWire({ document: fakeDocument(captured) });
  const term = fakeTerm(['  cd /tmp', '  ls'], { cols: 202 });

  assert.equal(wire.terminalCopySelectionShortcut(term, 'ac1e-b'), true, 'the shortcut handled the gesture');
  assert.equal(captured['text/plain'], 'cd /tmp\nls', 'the common indent is stripped and the rows stay separate');
});

test('(counterfactual): with NO edge the same short rows rejoin -- the pane-edge regression', () => {
  // `cleanRows` with no edge is the pre-fix call: the widest row in the selection. Both shapes collapse
  // to one line, which is exactly what the two tests above would report if `term.cols - 1` were lost.
  const rows = (lines, cols) => lines.map((line) => ({
    cells: String(line).padEnd(cols, ' ').split('').map((ch) => ({ ch, width: 1 })),
    lastCol: Math.max(0, String(line).length - 1),
  }));
  assert.equal(CleanCopy.cleanRows(rows(['a', 'b', 'c'], 202)), 'a b c', 'no edge: three rows rejoin');
  assert.equal(CleanCopy.cleanRows(rows(['  cd /tmp', '  ls'], 202)), 'cd /tmp ls', 'no edge: cd /tmp and ls rejoin');
  assert.equal(CleanCopy.cleanRows(rows(['a', 'b', 'c'], 202), { edge: 201 }), 'a\nb\nc', 'edge 201: three lines');
  assert.equal(CleanCopy.cleanRows(rows(['  cd /tmp', '  ls'], 202), { edge: 201 }), 'cd /tmp\nls', 'edge 201: two lines');
});

// ================================================================================================
// Unlisted shapes (non-goal boundaries the fix must not cross)
// ================================================================================================

test('a terminal with no hasSelection method, a throwing one, or null never throws and writes nothing', () => {
  const wire = loadWire({ document: fakeDocument({}) });
  const noMethod = { cols: 4, buffer: { active: { cols: 4, getLine: () => null } } };
  const throwing = { hasSelection: () => { throw new Error('disposed mid-gesture'); } };
  for (const term of [noMethod, throwing, null, undefined]) {
    assert.equal(wire.terminalHasCopySelection(term, 'edge'), false, 'no selection is reported');
    assert.equal(wire.terminalCopySelectionShortcut(term, 'edge'), false, 'nothing to copy');
  }
  assert.equal(wire.writes.length, 0);
});

test('a mounted but broken seam controller falls back to the live-terminal path', () => {
  const captured = {};
  const wire = loadWire({
    document: fakeDocument(captured),
    SeamSelectionWire: { hasSelection: () => { throw new Error('torn down'); } },
  });
  const term = fakeTerm(['live'], { cols: 4 });
  assert.equal(wire.terminalHasCopySelection(term, 'broken'), true, 'the xterm selection still counts');
  assert.equal(wire.terminalCopySelectionShortcut(term, 'broken'), true);
  assert.equal(captured['text/plain'], 'live');
});

test('pref OFF also turns a seam copy into the shown flavour', () => {
  const seamCalls = [];
  const wire = loadWire({
    document: fakeDocument({}),
    SeamSelectionWire: {
      hasSelection: () => true,
      copyAsync: (sessionId, flavour) => { seamCalls.push(flavour); return Promise.resolve({ ok: true }); },
      copyTextSync: () => null,
    },
  });
  wire.localStorage.value = '0';
  assert.equal(wire.terminalCopySelectionShortcut(fakeTerm(['x'], { hasSelection: false }), 'seam-off'), true);
  assert.deepEqual(seamCalls, ['shown']);
});

test('with no document the shortcut still copies through CtmClientPlatform.copyText', () => {
  const wire = loadWire(); // no `document`
  const term = fakeTerm(['hello world'], { cols: 11 });
  assert.equal(wire.terminalCopySelectionShortcut(term, 'nodoc'), true);
  // writeClipboard is async, but the copyText CALL EXPRESSION runs before its first `await`, so the
  // plain write is already recorded by the time the shortcut returns.
  assert.deepEqual(wire.writes, ['hello world']);
});

test('an undefined sessionId is treated as the empty-string session, never throwing', () => {
  const small = fakeTerm(['x'], { cols: 1 });
  const wire = loadWire({ document: fakeDocument({}), CTMViewedSessionId: '' });
  assert.equal(wire.terminalHasCopySelection(small), true);
  assert.equal(wire.terminalCopySelectionShortcut(small, undefined), true);
});

// ================================================================================================
// Source assertion: every raw copyText(term.getSelection()) in index.html now sits behind
// terminalCopySelectionShortcut on the same line.
// ================================================================================================

test('index.html has no raw copyText(term.getSelection()) outside the shortcut fallback', () => {
  const lines = INDEX_HTML.split('\n');
  const hits = [];
  lines.forEach((line, index) => {
    if (line.includes('copyText(term.getSelection())')) hits.push({ line: index + 1, text: line });
  });
  assert.equal(hits.length, 3, `expected the three keyboard sites, found ${hits.length}`);
  for (const hit of hits) {
    assert.ok(hit.text.includes('terminalCopySelectionShortcut'),
      `index.html:${hit.line} still copies term.getSelection() without routing through terminalCopySelectionShortcut`);
  }
  assert.equal((INDEX_HTML.match(/globalThis\.terminalHasCopySelection \?/g) || []).length, 3,
    'all three predicates go through terminalHasCopySelection');
  assert.equal((INDEX_HTML.match(/terminalCopySelectionShortcut\(term, id\)/g) || []).length, 3,
    'the three keyboard sites all call the (term, id) helper');
});

test('the wire exports both new globals as functions', () => {
  const wire = loadWire();
  assert.equal(typeof wire.terminalHasCopySelection, 'function');
  assert.equal(typeof wire.terminalCopySelectionShortcut, 'function');
});
