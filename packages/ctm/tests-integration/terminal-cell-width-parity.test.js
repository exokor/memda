// Parity: lib/terminal-cell-width.js's wrapToCells/stringCellWidth must agree with what a real
// xterm.js pane does with the same text, at both the version pin literal AND the wrap-boundary
// level -- see the module's header comment.
// This is the ONLY test allowed to assert against @xterm/headless's rendered output directly;
// every other renderer test goes through lib/terminal-cell-width.js.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Terminal } = require('@xterm/headless');

const {
  cellWidth, stringCellWidth, wrapToCells, TERMINAL_UNICODE_VERSION,
} = require('../lib/terminal-cell-width');

const SGR_RE = /\x1b\[[0-9;]*m/g;
const stripSgr = (s) => String(s).replace(SGR_RE, '');

const CORPUS = [
  'plain ascii words to wrap here',
  '日本語テスト🙂🙂🙂x👨‍👩‍👧y─────',
  '🇯🇵🇺🇸 flags',
  'café combining',
  'tabs\tand\tmore',
  '──────────────────────────',
  'mixed 中文 and english 🙂 text',
  'a'.repeat(45),
  '\x1b[1mbold\x1b[0m sgr',
];

// Renders `text` in a real headless pane at `cols` and returns the settled rows (trailing
// spaces trimmed, SGR stripped -- xterm consumes SGR as styling, never as printed cells, so a
// fair comparison against wrapToCells' plain-text rows must strip it from both sides).
// `write` parses asynchronously (chunked off the main thread's write buffer even for headless),
// so the buffer is only safe to read from the completion callback -- reading right after the
// synchronous `write()` call races the parser and sees an empty buffer (proven while writing
// this test: every sample read back as "").
function renderRowsInPane(text, cols) {
  return new Promise((resolve) => {
    const term = new Terminal({ cols, rows: 200, scrollback: 0, allowProposedApi: true });
    term.unicode.activeVersion = TERMINAL_UNICODE_VERSION;
    term.write(text.replace(/\n/g, '\r\n'), () => {
      const rows = [];
      const buf = term.buffer.active;
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        rows.push(line ? line.translateToString(true).replace(/\s+$/, '') : '');
      }
      while (rows.length && rows[rows.length - 1] === '') rows.pop();
      term.dispose();
      resolve(rows);
    });
  });
}

// The real parity question isn't wrap POLICY (wrapToCells word-wraps like wrapToWidth always
// did -- the ASCII goldens are pinned to that word-wrap behavior; a bare
// xterm pane hard-wraps at the literal cell boundary with no word preference, so feeding it the
// UNWRAPPED string and diffing against wrapToCells's word-wrapped rows fails on any sample with
// a space near the boundary even when every width is measured correctly -- proven while writing
// this test). It's width MEASUREMENT: does the pane agree that each row wrapToCells produced
// really is <= cols cells? Write wrapToCells's own output back into a same-width pane, one row
// per terminal row (explicit \r\n after each, exactly how the renderer emits rows); if a row's
// true cell width were undercounted (the CJK/emoji bug this change fixes), the pane would silently
// reflow it and the row-for-row readback would drift from what wrapToCells claimed.
for (const cols of [20, 120]) {
  for (const sample of CORPUS) {
    test(`wrapToCells rows replay unchanged in a ${cols}-col pane: ${JSON.stringify(sample)}`, async () => {
      const wrapped = wrapToCells(sample, cols);
      const replayed = await renderRowsInPane(wrapped.join('\r\n'), cols);
      const expected = wrapped.map((l) => stripSgr(l).replace(/\s+$/, ''));
      const actual = replayed.map((l) => stripSgr(l));
      assert.deepStrictEqual(actual, expected);
    });
  }
}

// Ground truth from a measured sample (no spaces in this sample, so hard-wrap
// vs. word-wrap policy can't cause a false pass/fail): the mixed CJK/emoji/ZWJ/rule string wraps
// after `y`, exactly 20 cells into row 0, when the RAW string is auto-wrapped by a real pane.
test('measured ground truth: mixed CJK/emoji/ZWJ string wraps after y at cols=20', async () => {
  const sample = '日本語テスト🙂🙂🙂x👨‍👩‍👧y─────';
  const rows = await renderRowsInPane(sample, 20);
  assert.strictEqual(rows[0], '日本語テスト🙂🙂🙂x👨‍👩‍👧y');
  assert.strictEqual(stringCellWidth(rows[0]), 20);
  assert.deepStrictEqual(wrapToCells(sample, 20), rows.map((l) => l.replace(/\s+$/, '')));
});

test('stringCellWidth matches the seven measured samples', () => {
  const samples = [
    ['a', 1],
    ['日', 2],
    ['🙂', 1],
    ['👨‍👩‍👧', 3],
    ['🇯🇵', 2],
    ['é', 1],
    ['─', 1],
  ];
  for (const [str, expected] of samples) {
    assert.strictEqual(stringCellWidth(str), expected, `stringCellWidth(${JSON.stringify(str)})`);
  }
});

test('cellWidth guards non-integer/negative input to 0', () => {
  assert.strictEqual(cellWidth(-1), 0);
  assert.strictEqual(cellWidth(1.5), 0);
  assert.strictEqual(cellWidth(NaN), 0);
  assert.strictEqual(cellWidth(97), 1); // 'a'
});

test('@xterm/headless and @xterm/xterm are pinned at the same version', () => {
  const headlessVersion = require('@xterm/headless/package.json').version;
  const xtermVersion = require('@xterm/xterm/package.json').version;
  assert.strictEqual(headlessVersion, xtermVersion);
});

test('the pane pin literal in both client entry points equals TERMINAL_UNICODE_VERSION', () => {
  const fs = require('node:fs');
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const historyCore = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-window-core.js'), 'utf8');
  const PIN_RE = /term\.unicode\.activeVersion\s*=\s*'([^']+)'/;
  const indexMatch = indexHtml.match(PIN_RE);
  const coreMatch = historyCore.match(PIN_RE);
  assert.ok(indexMatch, 'expected term.unicode.activeVersion pin in public/index.html');
  assert.ok(coreMatch, 'expected term.unicode.activeVersion pin in public/js/history-window-core.js');
  assert.strictEqual(indexMatch[1], TERMINAL_UNICODE_VERSION);
  assert.strictEqual(coreMatch[1], TERMINAL_UNICODE_VERSION);
});

test('requiring the module does not keep the event loop alive', () => {
  const script = "require('" + path.join(__dirname, '..', 'lib', 'terminal-cell-width.js').replace(/\\/g, '\\\\') + "'); "
    + "console.log(require('" + path.join(__dirname, '..', 'lib', 'terminal-cell-width.js').replace(/\\/g, '\\\\') + "').stringCellWidth('🙂'));";
  const out = execFileSync(process.execPath, ['-e', script], { timeout: 2000, encoding: 'utf8' });
  assert.strictEqual(out.trim(), '1');
});
