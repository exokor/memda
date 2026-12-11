// Unit coverage for the Claude stale-width composer-bleed detector
// (_claudeViewportHasStrandedRightFragment in public/index.html). The detector
// keys the auto redraw-reflow recovery, so it must fire on the real symptom
// (orphaned box-drawing rule chars / detached right-aligned branch badge after a
// narrower redraw) and NOT on normal Claude output. The function lives inside the
// index.html IIFE; we extract its source by slice and evaluate it in isolation so
// the detection logic is regression-tested without a browser.

'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { extractFunctionSource } = require('./helpers/source-slice');

const html = readDashboardClientSource(path.join(__dirname, '..'));
const detectorSource = [
  html.match(/const CLAUDE_STALE_WIDTH_BLANK_GAP\s*=\s*\d+\s*;/)?.[0] || '',
  html.match(/const CLAUDE_SCROLLBACK_GARBLE_SCAN_ROWS\s*=\s*\d+\s*;/)?.[0] || '',
  ...[
    '_lineHasStrandedRightFragment',
    '_lineLooksWidthBakedFragment',
    '_claudeViewportHasStrandedRightFragment',
    '_claudeScrollbackHasStrandedRightFragment',
  ].map(name => extractFunctionSource(html, name, { kind: 'function' }).text),
].join('\n');
// eslint-disable-next-line no-new-func — evaluating our OWN trusted source slice (no interpolation)
const detect = new Function('window', detectorSource + '; return _claudeViewportHasStrandedRightFragment;')({});

function term(lines, cols = 120) {
  return { term: { cols, rows: lines.length, buffer: { active: {
    baseY: 0, length: lines.length,
    getLine: (i) => lines[i] == null ? null : { translateToString: (trim) => trim ? lines[i].replace(/\s+$/, '') : lines[i] },
  } } } };
}

test('fires on orphaned box-drawing rule remnant stranded on the right', () => {
  assert.equal(detect(term(['> yes, make the inline box send on Enter', 'content text here          ─', '  auto mode on'])), true);
});

test('fires on a detached right-aligned branch badge island', () => {
  assert.equal(detect(term(['some content ends here' + ' '.repeat(70) + 'example-task-name'])), true);
});

test('does NOT fire on a clean full-width rule (legit separator)', () => {
  assert.equal(detect(term(['─'.repeat(80)])), false);
});

test('does NOT fire on a full rule with a centered label', () => {
  assert.equal(detect(term(['─'.repeat(20) + ' Then ' + '─'.repeat(20)])), false);
});

test('does NOT fire on normal wrapped prose', () => {
  assert.equal(detect(term(['this is a normal paragraph of claude output that wraps naturally without any gaps here'])), false);
});

test('does NOT fire on a normal prompt line', () => {
  assert.equal(detect(term(['> make them consistent. let csv also include clicks from last week'])), false);
});

test('does NOT fire on an empty screen', () => {
  assert.equal(detect(term(['', '', ''])), false);
});

test('does NOT fire on a short tail not far enough right (small two-column line)', () => {
  // gap present but tail sits left of the 55%-of-cols threshold → not the badge signature
  assert.equal(detect(term(['hi' + ' '.repeat(4) + 'world'])), false);
});

// --- Scrollback-aware detection (the fix for garble that has scrolled out of the
// live viewport: the viewport detector above misses it, so it lingered until a
// manual tab-away/back). Same per-line signature, scanned across a bounded window
// of rows ABOVE the viewport. ---
const lineFn = new Function('window', detectorSource + '; return _lineHasStrandedRightFragment;')({});
const bakedFn = new Function('window', detectorSource + '; return _lineLooksWidthBakedFragment;')({});
const scrollFn = new Function('window', detectorSource + '; return _claudeScrollbackHasStrandedRightFragment;')({});

// term with a viewport of `rows` lines at the bottom and `scrollbackLines` above it.
// baseY = scrollbackLines.length, so rows [0, baseY) are scrollback, [baseY, end] live.
function termWithScrollback(scrollbackLines, viewportLines, cols = 120) {
  const all = scrollbackLines.concat(viewportLines);
  return { term: { cols, rows: viewportLines.length, buffer: { active: {
    baseY: scrollbackLines.length, length: all.length,
    getLine: (i) => all[i] == null ? null : { translateToString: (trim) => trim ? all[i].replace(/\s+$/, '') : all[i] },
  } } } };
}

test('_lineHasStrandedRightFragment: rule remnant tail → true', () => {
  assert.equal(lineFn('content text here          ─', 120), true);
});
test('_lineHasStrandedRightFragment: clean full-width rule → false', () => {
  assert.equal(lineFn('─'.repeat(80), 120), false);
});
test('_lineHasStrandedRightFragment: detached right-aligned badge island → true', () => {
  assert.equal(lineFn('some content ends here' + ' '.repeat(70) + 'example-task-name', 120), true);
});
test('_lineHasStrandedRightFragment: normal prose / empty → false', () => {
  assert.equal(lineFn('this is normal claude output that wraps naturally without gaps', 120), false);
  assert.equal(lineFn('', 120), false);
});

// The broad scrollback detector must catch the broken-input-BOX shape (head is
// itself a rule — the box top) that the strict viewport detector deliberately skips.
const brokenBox = '╭────── example-remediation          ─';
test('strict detector SKIPS a broken box top (head has rule) — avoids viewport redraw false-positive', () => {
  assert.equal(lineFn(brokenBox, 120), false);
});
test('broad detector CATCHES the broken box top (the captured screenshot shape)', () => {
  assert.equal(bakedFn(brokenBox, 120), true);
});
test('broad detector still does NOT fire on a clean contiguous rule / box border (no wide gap)', () => {
  assert.equal(bakedFn('─'.repeat(80), 120), false);
  assert.equal(bakedFn('╭' + '─'.repeat(40) + '╮', 120), false);
  // A normal box row's right border (│) sits after a wide gap, but │ is not a rule
  // glyph or a label, so it must NOT trigger — that's the key no-false-positive case.
  assert.equal(bakedFn('│ > a normal prompt line inside the box' + ' '.repeat(20) + '│', 120), false);
});
test('broad detector ignores normal prose / empty', () => {
  assert.equal(bakedFn('normal claude output without any stranded right fragment', 120), false);
  assert.equal(bakedFn('', 120), false);
});

test('scrollback scan: fires on stranded fragment that has scrolled ABOVE the viewport', () => {
  const s = termWithScrollback(
    ['earlier output', '╭───── example-remediation          ─', 'more earlier output'],
    ['> clean live prompt line', '  auto mode on'],
  );
  assert.equal(scrollFn(s), true);
});

test('scrollback scan: clean scrollback → false', () => {
  const s = termWithScrollback(
    ['earlier output', 'a normal finished line', 'another normal line'],
    ['> clean live prompt line', '  auto mode on'],
  );
  assert.equal(scrollFn(s), false);
});

test('scrollback scan: garble ONLY in the live viewport is NOT a scrollback hit (viewport path owns it)', () => {
  const s = termWithScrollback(
    ['clean earlier output'],
    ['content text here          ─', '  auto mode on'], // garble is in the viewport, not scrollback
  );
  assert.equal(scrollFn(s), false);
});

test('scrollback scan: nothing scrolled off (baseY=0) → false', () => {
  const s = termWithScrollback([], ['content text here          ─', '  auto mode on']);
  assert.equal(scrollFn(s), false);
});

test('scrollback scan: respects the bounded window (garble older than maxRows is not scanned)', () => {
  // 10 scrollback rows; garble at row 0; scan only the most recent 3 → should miss it.
  const scrollback = ['old garble row          ─'].concat(Array.from({ length: 9 }, (_, i) => 'clean row ' + i));
  const s = termWithScrollback(scrollback, ['> clean live prompt', '  auto mode on']);
  assert.equal(scrollFn(s, 3), false);   // bounded to last 3 rows → misses row 0
  assert.equal(scrollFn(s, 50), true);   // wide enough → catches it
});
