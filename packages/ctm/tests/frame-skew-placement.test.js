'use strict';
// Pure classifier
// for how a frame authored at `frameRows` should be placed into a `termRows`-tall grid.
// Implements the real verdict and RECORDS it in frame-skew-paint telemetry, but the call site
// does not act on it yet — see public/index.html _maybeReassertStateSyncDims.
// Truth table over equal / frame-taller / frame-shorter / zero / NaN / negative /
// non-numeric, with the fail-safe returning 'apply' (never an invented shift) for garbage input.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { skewPlacement, reanchorRowPatch } = require('../public/js/state-sync-client');

test('equal rows -> apply, shiftBy 0', () => {
  assert.deepEqual(skewPlacement(48, 48), { action: 'apply', shiftBy: 0 });
});

test('frame taller than term (client shorter than the frame) -> bottom-anchor, shiftBy = frameRows - termRows', () => {
  assert.deepEqual(skewPlacement(50, 46), { action: 'bottom-anchor', shiftBy: 4 });
  assert.deepEqual(skewPlacement(2, 1), { action: 'bottom-anchor', shiftBy: 1 });
});

test('frame shorter than term (client taller than the frame) -> apply, shiftBy 0', () => {
  assert.deepEqual(skewPlacement(20, 44), { action: 'apply', shiftBy: 0 });
  assert.deepEqual(skewPlacement(1, 2), { action: 'apply', shiftBy: 0 });
});

test('fail-safe: zero -> apply, shiftBy 0 (never invent a shift from garbage metadata)', () => {
  assert.deepEqual(skewPlacement(0, 48), { action: 'apply', shiftBy: 0 });
  assert.deepEqual(skewPlacement(48, 0), { action: 'apply', shiftBy: 0 });
  assert.deepEqual(skewPlacement(0, 0), { action: 'apply', shiftBy: 0 });
});

test('fail-safe: NaN -> apply, shiftBy 0', () => {
  assert.deepEqual(skewPlacement(NaN, 48), { action: 'apply', shiftBy: 0 });
  assert.deepEqual(skewPlacement(48, NaN), { action: 'apply', shiftBy: 0 });
});

test('fail-safe: negative -> apply, shiftBy 0', () => {
  assert.deepEqual(skewPlacement(-5, 48), { action: 'apply', shiftBy: 0 });
  assert.deepEqual(skewPlacement(48, -5), { action: 'apply', shiftBy: 0 });
});

test('fail-safe: non-numeric -> apply, shiftBy 0', () => {
  assert.deepEqual(skewPlacement(undefined, 48), { action: 'apply', shiftBy: 0 });
  assert.deepEqual(skewPlacement('garbage', 48), { action: 'apply', shiftBy: 0 });
  assert.deepEqual(skewPlacement(48, null), { action: 'apply', shiftBy: 0 });
});

// --- reanchorRowPatch ------------------------------------------------------------------
// Builds a synthetic cell-diff.js-shaped patch: `\x1b[?2026h` + one segment per row in `rows`
// (1-based row -> text) + `\x1b[?2026l`, matching computeAnsiPatch's actual wire format
// (cell-diff.js:108-121) so these tests exercise the real input shape, not a simplification of it.
function buildPatch(rowEntries, opts) {
  opts = opts || {};
  let body = '';
  for (const [row, text] of rowEntries) body += `\x1b[${row};1H\x1b[0m\x1b[2K${text}`;
  if (opts.cursor) body += `\x1b[${opts.cursor.row};${opts.cursor.col}H`;
  return opts.bare ? body : `\x1b[?2026h${body}\x1b[?2026l`;
}

function rowsOf(text) {
  const out = [];
  const re = /\x1b\[(\d+);1H\x1b\[0m\x1b\[2K([^\x1b]*)/g;
  let m;
  while ((m = re.exec(text))) out.push({ row: Number(m[1]), text: m[2] });
  return out;
}

test('reanchorRowPatch: 46-row patch into 42 rows drops the top 4, ascending order, bottom content survives', () => {
  const entries = [];
  for (let r = 1; r <= 46; r++) entries.push([r, `row${r}`]);
  const patch = buildPatch(entries);
  const r = reanchorRowPatch(patch, 4, 42);
  assert.equal(r.unparsed, false);
  assert.equal(r.dropped, 4);
  const rows = rowsOf(r.patch);
  assert.ok(rows.every((seg) => seg.row <= 42 && seg.row >= 1));
  // no row-address above termRows anywhere in the output bytes
  assert.doesNotMatch(r.patch, /\x1b\[(4[3-9]|[5-9]\d);1H/);
  // ascending target-row order
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i].row > rows[i - 1].row);
  // bottom 42 rows (5..46) survive, mapped to 1..42, content preserved
  assert.equal(rows.length, 42);
  assert.equal(rows[0].row, 1);
  assert.equal(rows[0].text, 'row5');
  assert.equal(rows[rows.length - 1].row, 42);
  assert.equal(rows[rows.length - 1].text, 'row46');
});

test('reanchorRowPatch: erase-only segments ABOVE frame.rows (mirror-shrink shape, cell-diff.js maxRows = max(nextRows, cmp.length)) are dropped, not clamped', () => {
  // Mirror shrank 50->46 while the client sits at 42: frame.rows=46, shiftBy=4, but the patch
  // (diffed against the taller prior grid) still carries erase segments for rows 47..50.
  const entries = [];
  for (let r = 1; r <= 46; r++) entries.push([r, `row${r}`]);
  for (let r = 47; r <= 50; r++) entries.push([r, '']); // erase-only: the row shrank away
  const patch = buildPatch(entries);
  const r = reanchorRowPatch(patch, 4, 42);
  assert.equal(r.unparsed, false);
  // rows 1..4 shift below 1 (dropped), rows 47..50 shift to 43..46 which is still > termRows
  // (dropped) -> 4 + 4 = 8.
  assert.equal(r.dropped, 8);
  assert.doesNotMatch(r.patch, /\x1b\[(4[3-9]|[5-9]\d);1H/); // no row-address > 42 anywhere
  const rows = rowsOf(r.patch);
  assert.equal(rows.length, 42);
  assert.equal(rows[0].row, 1);
  assert.equal(rows[0].text, 'row5');
  assert.equal(rows[rows.length - 1].row, 42);
  assert.equal(rows[rows.length - 1].text, 'row46');
});

test('reanchorRowPatch: the tail cursor at row 50 in the mirror-shrink scenario still clamps to termRows(42)', () => {
  const entries = [];
  for (let r = 1; r <= 46; r++) entries.push([r, `row${r}`]);
  for (let r = 47; r <= 50; r++) entries.push([r, '']);
  const patch = buildPatch(entries, { cursor: { row: 50, col: 3 } });
  const r = reanchorRowPatch(patch, 4, 42);
  assert.equal(r.unparsed, false);
  assert.equal(r.dropped, 8);
  assert.doesNotMatch(r.patch, /\x1b\[(4[3-9]|[5-9]\d);1H/);
  assert.match(r.patch, /\x1b\[42;3H\x1b\[\?2026l$/); // 50-4=46 > termRows(42) -> clamp to 42
});

test('reanchorRowPatch: shiftBy drops ALL rows except the tail', () => {
  const entries = [[1, 'a'], [2, 'b'], [3, 'c']];
  const patch = buildPatch(entries);
  const r = reanchorRowPatch(patch, 2, 10);
  assert.equal(r.unparsed, false);
  assert.equal(r.dropped, 2);
  const rows = rowsOf(r.patch);
  assert.deepEqual(rows, [{ row: 1, text: 'c' }]);
});

test('reanchorRowPatch: every row survives (rows 5..46 -> 1..42)', () => {
  const entries = [];
  for (let r = 5; r <= 46; r++) entries.push([r, `row${r}`]);
  const patch = buildPatch(entries);
  const r = reanchorRowPatch(patch, 4, 42);
  assert.equal(r.unparsed, false);
  assert.equal(r.dropped, 0);
  const rows = rowsOf(r.patch);
  assert.equal(rows.length, 42);
  assert.equal(rows[0].row, 1);
  assert.equal(rows[rows.length - 1].row, 42);
});

test('reanchorRowPatch: trailing cursor CUP is shifted and clamped', () => {
  const entries = [[44, 'x'], [46, 'y']];
  const patch = buildPatch(entries, { cursor: { row: 46, col: 5 } });
  const r = reanchorRowPatch(patch, 4, 42);
  assert.equal(r.unparsed, false);
  assert.match(r.patch, /\x1b\[42;5H\x1b\[\?2026l$/); // 46-4=42, clamped to termRows anyway
  // an out-of-range cursor clamps to termRows, not just shifts past it
  const patch2 = buildPatch([[46, 'y']], { cursor: { row: 46, col: 3 } });
  const r2 = reanchorRowPatch(patch2, 10, 20); // 46-10=36 > termRows(20) -> clamp to 20
  assert.match(r2.patch, /\x1b\[20;3H\x1b\[\?2026l$/);
  // a cursor whose shifted row would be < 1 clamps to 1
  const patch3 = buildPatch([[5, 'y']], { cursor: { row: 5, col: 2 } });
  const r3 = reanchorRowPatch(patch3, 4, 42); // 5-4=1, still >=1
  assert.match(r3.patch, /\x1b\[1;2H\x1b\[\?2026l$/);
  const patch4 = buildPatch([[5, 'y']], { cursor: { row: 5, col: 2 }, bare: true });
  const r4 = reanchorRowPatch(patch4, 10, 42); // 5-10=-5 -> clamp to 1
  assert.match(r4.patch, /\x1b\[1;2H$/);
});

test('reanchorRowPatch: non-row-addressed payload -> input unchanged, unparsed: true', () => {
  const garbage = '\x1b[?2026hsome raw bytes with no CUP header\x1b[?2026l';
  const r = reanchorRowPatch(garbage, 4, 42);
  assert.equal(r.unparsed, true);
  assert.equal(r.patch, garbage);
  assert.equal(r.dropped, 0);

  // a scroll-prefix artifact (\x1b[3J) is not a plain row-segment diff
  const scrollErase = `\x1b[?2026h\x1b[3J${buildPatch([[1, 'a']], { bare: true })}\x1b[?2026l`;
  const r2 = reanchorRowPatch(scrollErase, 4, 42);
  assert.equal(r2.unparsed, true);
  assert.equal(r2.patch, scrollErase);

  // a raw newline (streamed-scrollback-row artifact) is not attributable
  const withNewline = `\x1b[?2026h\x1b[1;1H\x1b[0m\x1b[2Kfoo\x1b[42;1H\n\x1b[?2026l`;
  const r3 = reanchorRowPatch(withNewline, 4, 42);
  assert.equal(r3.unparsed, true);
  assert.equal(r3.patch, withNewline);

  // a CUP with col != 1 appearing mid-patch (not at the tail) is unattributable
  const midCup = buildPatch([[1, 'a\x1b[5;9Hb'], [2, 'c']]);
  const r4 = reanchorRowPatch(midCup, 1, 42);
  assert.equal(r4.unparsed, true);
  assert.equal(r4.patch, midCup);
});

test('reanchorRowPatch: shiftBy = 0 -> patch returned unchanged (identity)', () => {
  const patch = buildPatch([[1, 'a'], [2, 'b']]);
  const r = reanchorRowPatch(patch, 0, 42);
  assert.deepEqual(r, { patch, dropped: 0, unparsed: false });
});

test('reanchorRowPatch: empty patch -> unchanged, not unparsed', () => {
  const r = reanchorRowPatch('', 4, 42);
  assert.deepEqual(r, { patch: '', dropped: 0, unparsed: false });
});

test('reanchorRowPatch: SGR sequences inside row text are not rewritten', () => {
  const entries = [[45, '\x1b[31mred\x1b[0m plain'], [46, 'y']];
  const patch = buildPatch(entries);
  const r = reanchorRowPatch(patch, 4, 42);
  assert.equal(r.unparsed, false);
  // 45-4=41: the row's SGR content survives byte-for-byte, unrewritten, right after its new header.
  assert.ok(r.patch.includes('\x1b[41;1H\x1b[0m\x1b[2K\x1b[31mred\x1b[0m plain'));
  assert.ok(r.patch.includes('\x1b[42;1H\x1b[0m\x1b[2Ky'));
});

// ---- wrapped rows landing on target row 1 ----
const { stripWrapPrefix: serverStripWrapPrefix, wrapRowAnsi } = require('../lib/state-sync/row-serializer');
const { stripWrapPrefix: clientStripWrapPrefix } = require('../public/js/state-sync-client');

test('reanchorRowPatch strips a wrap prefix only when the row lands on target row 1', () => {
  const wrapped = '\x1b[A\x1b[20G\x1b[0m\x1b[31mX\x1b[0mbody';
  const patch = buildPatch([[2, 'above'], [3, wrapped], [4, wrapped]]);
  const toOne = reanchorRowPatch(patch, 2, 42); // row 3 -> 1, row 4 -> 2
  assert.equal(toOne.unparsed, false);
  assert.ok(toOne.patch.includes('\x1b[1;1H\x1b[0m\x1b[2Kbody'), 'target 1 loses the prefix');
  assert.ok(toOne.patch.includes(`\x1b[2;1H\x1b[0m\x1b[2K${wrapped}`), 'other targets keep it');
  const keep = reanchorRowPatch(patch, 1, 42);
  assert.equal(keep.unparsed, false);
  assert.ok(keep.patch.includes(`\x1b[2;1H\x1b[0m\x1b[2K${wrapped}`));
});

test('client stripWrapPrefix is byte-compatible with the server one', () => {
  const line = (chars) => ({ getCell: (c) => (c === 19 ? chars : { getChars: () => '', getWidth: () => 1 }) });
  const cell = (ch) => ({ getChars: () => ch, getWidth: () => 1 });
  const samples = [
    wrapRowAnsi({ getCell: (c) => (c === 19 ? cell('Q') : null) }, 20, 'body'),
    wrapRowAnsi(line(cell('')), 20, 'body'), // empty last cell: filler + restore suffix
    wrapRowAnsi(line(cell('')), 20, ''), // empty cell and empty body
    wrapRowAnsi({ getCell: (c) => (c === 19 ? cell('Q') : null) }, 20, ''),
    '', 'plain', '\x1b[31mred\x1b[0m', ' \b\x1b[X', '\x1b[A\x1b[3G',
  ];
  for (const sample of samples) {
    assert.equal(clientStripWrapPrefix(sample), serverStripWrapPrefix(sample), JSON.stringify(sample));
  }
  assert.equal(clientStripWrapPrefix(samples[0]), 'body');
  assert.equal(clientStripWrapPrefix(samples[2]), '');
});
