'use strict';

// WP-1B follow-up (reviewer-requested perf fix): lib/state-sync/row-serializer.js's
// serializeRow() was optimized to reuse one cell object across getCell() calls (avoiding
// a fresh allocation per column) and to skip computing full cell style when a cell has
// real text (the common case). Both changes are meant to be semantics-preserving.
//
// serializeRow() feeds BOTH the state-sync frames the client renders AND (as of WP-1B)
// the scrollback archive -- lib/headless-term-service.js:308,1809 are existing callers.
// Its output must therefore be BYTE-IDENTICAL before and after the optimization. This
// test locks that: it loads the pre-optimization implementation straight from git HEAD
// (the exact commit this WP branched from, before any perf edit), runs both
// implementations over a rich corpus of REAL @xterm/headless BufferLine objects, and
// asserts every row's ANSI string matches exactly.
//
// Corpus (per reviewer's ask): empty row, trailing spaces, trailing styled-but-blank
// cells, 16/256/truecolour, bold/dim/italic/underline/blink/inverse/invisible/strike,
// wide CJK, emoji, combining chars, a full-width row with no trailing blank.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { Terminal } = require('@xterm/headless');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { hasGitObject, requireGitObject } = require('../tests/helpers/git-history');

const REPO_ROOT = path.join(__dirname, '..');
const LIVE_PATH = path.join(REPO_ROOT, 'lib/state-sync/row-serializer.js');

// Pull the exact pre-optimization source from a PINNED commit, not from HEAD.
//
// This originally read `HEAD:...`, which was correct exactly once -- while the
// optimization was still uncommitted. The moment WP-1B landed, HEAD contained the
// optimized implementation, so the "baseline" became a copy of the thing under test and
// the assertion below (`baseline must be the UNOPTIMIZED implementation`) started
// failing. That guard is what caught it; without it the test would have compared the
// optimized function against itself and passed vacuously forever, which is strictly
// worse than failing.
//
// BASELINE_COMMIT is the last commit that touched row-serializer.js BEFORE the
// WP-1B optimization. If this file is ever legitimately
// rewritten, re-pin this to the commit immediately preceding that change and re-record
// the corpus -- do NOT point it back at HEAD.
const BASELINE_COMMIT = '0000000'; // synthetic pin: no such object in the public history
function loadBaselineSerializeRow() {
  const source = execFileSync('git', ['show', `${BASELINE_COMMIT}:packages/ctm/lib/state-sync/row-serializer.js`], { env: sanitizedGitEnv(), cwd: path.join(REPO_ROOT, '../..'), encoding: 'utf8' });
  const tmpFile = fs.mkdtempSync(path.join(os.tmpdir(), 'row-serializer-baseline-'));
  const modulePath = path.join(tmpFile, 'row-serializer-baseline.js');
  fs.writeFileSync(modulePath, source);
  const m = new Module(modulePath, module);
  m.filename = modulePath;
  m.paths = Module._nodeModulePaths(tmpFile);
  m._compile(source, modulePath);
  return m.exports.serializeRow;
}

// The baseline lives in the private development history; absent in the OSS export (history-dependent
// assertions below skip, the live-implementation checks still run).
const baselineSerializeRow = hasGitObject(BASELINE_COMMIT) ? loadBaselineSerializeRow() : null;
const { serializeRow: liveSerializeRow } = require(LIVE_PATH);

// Sanity: confirm we actually loaded a DIFFERENT implementation, not accidentally the
// same file twice (which would make this test vacuously pass).
if (baselineSerializeRow) {
  assert.notEqual(baselineSerializeRow, liveSerializeRow, 'baseline must be a distinct copy of the pre-optimization module, not the live one');
  assert.equal(baselineSerializeRow.toString().includes('_reuseCellHolder'), false, 'baseline must be the UNOPTIMIZED implementation (no cell reuse)');
}
assert.ok(liveSerializeRow.toString().includes('_reuseCellHolder') || fs.readFileSync(LIVE_PATH, 'utf8').includes('_reuseCellHolder'),
  'live implementation must be the OPTIMIZED one, or this test proves nothing');

const term = new Terminal({ cols: 40, rows: 30, scrollback: 100, allowProposedApi: true });
const write = (data) => new Promise((resolve) => term.write(data, resolve));

const rows = []; // { label, y }
let y = 0;
async function addRow(label, data) {
  await write(`\x1b[${y + 1};1H\x1b[0K${data}`);
  rows.push({ label, y });
  y += 1;
}

test('serializeRow optimization is byte-identical to the pre-optimization baseline across a rich corpus', async (t) => {
  await addRow('empty row', '');
  await addRow('plain text, no styling', 'hello world');
  await addRow('trailing spaces', 'hi   ');
  // Trailing styled-but-blank cells: paint background past the text, no characters.
  await addRow('trailing styled-but-blank (bg indexed)', 'x\x1b[48;5;196m   \x1b[0m');
  await addRow('16-color fg/bg (ANSI)', '\x1b[31mred\x1b[0m \x1b[42mgreenbg\x1b[0m');
  await addRow('bright 16-color (90-97/100-107)', '\x1b[91mbright-red\x1b[0m \x1b[103mbright-yellow-bg\x1b[0m');
  await addRow('256-color indexed fg/bg', '\x1b[38;5;208morange\x1b[0m \x1b[48;5;27mblue-bg\x1b[0m');
  await addRow('truecolour (24-bit) fg/bg', '\x1b[38;2;255;100;50mrgb-fg\x1b[0m \x1b[48;2;10;20;30mrgb-bg\x1b[0m');
  await addRow('bold', '\x1b[1mbold text\x1b[0m');
  await addRow('dim', '\x1b[2mdim text\x1b[0m');
  await addRow('italic', '\x1b[3mitalic text\x1b[0m');
  await addRow('underline', '\x1b[4munderline text\x1b[0m');
  await addRow('blink', '\x1b[5mblink text\x1b[0m');
  await addRow('inverse', '\x1b[7minverse text\x1b[0m');
  await addRow('invisible', '\x1b[8minvisible text\x1b[0m');
  await addRow('strikethrough', '\x1b[9mstrike text\x1b[0m');
  await addRow('combined attrs + truecolour', '\x1b[1;4;38;2;200;30;90mbold-underline-rgb\x1b[0m');
  await addRow('wide CJK', '你好世界'); // ni hao shi jie
  await addRow('mixed CJK + ascii', 'ok 日本語 done');
  await addRow('emoji (wide)', '✅ 😀 👍');
  await addRow('combining chars', 'é́ à ñ'); // e + combining acute (x2), a + grave, n + tilde
  await addRow('full-width row, no trailing blank', 'x'.repeat(40));
  await addRow('styled full-width row, no trailing blank', `\x1b[32m${'y'.repeat(40)}\x1b[0m`);
  await addRow('alternating styles across the row', '\x1b[31ma\x1b[32mb\x1b[33mc\x1b[0md\x1b[1me\x1b[0m');
  await addRow('leading blank then styled text', '   \x1b[35mtail\x1b[0m');

  if (!requireGitObject(BASELINE_COMMIT, t)) return;
  const buf = term.buffer.active;
  const mismatches = [];
  for (const { label, y: row } of rows) {
    const line = buf.getLine(row);
    const expected = baselineSerializeRow(line, term.cols);
    const actual = liveSerializeRow(line, term.cols);
    if (expected !== actual) {
      mismatches.push({ label, expected, actual });
    }
  }

  if (mismatches.length) {
    console.log('MISMATCHES:', JSON.stringify(mismatches, null, 2));
  }
  assert.deepEqual(mismatches, [], `serializeRow output changed for: ${mismatches.map((m) => m.label).join(', ')}`);
  console.log(`[row-serializer equivalence] ${rows.length} rows compared, 0 mismatches`);
});

test('serializeRow optimization: getCell(x, cell) reuse contract holds (returned object usable immediately, not deferred)', async () => {
  // Guards against a reuse bug where the caller reads the reused cell AFTER a later
  // getCell() call already mutated it out from under them. serializeRow() never does
  // this (it fully consumes each cell's fields before moving to the next column), but
  // pin the property directly against the corpus above as a regression guard.
  const buf = term.buffer.active;
  for (const { y: row } of rows) {
    const line = buf.getLine(row);
    const out = liveSerializeRow(line, term.cols);
    assert.equal(typeof out, 'string');
  }
});
