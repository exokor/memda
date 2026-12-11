'use strict';

// Unit tests for the ordered-list MARKER rule of lib/claude-markdown-ansi.js
// (reader-redraw-list-item-blocks's module; this file is the
// nested-marker follow-up).
//
// Claude Code 2.1.326 draws an ordered marker by LIST DEPTH, not always `1. `
// (read from the installed binary: `Aps(e,t)` / `On(e,{number,first,last})` with
// `e = listDepth + 1`):
//   depth 0                          -> digits
//   depth 1, first >= 1              -> lower-case letters (1->a, 26->z, 27->aa)
//   depth 2, first >= 1 && last<=3999 -> lower-case roman (1->i, 3999->mmmcmxcix)
//   anything else                    -> digits
//
// A live session once showed: Claude drew a numbered list
// nested under a `- ` bullet as `a.`..`f.` while CTM drew `1.`..`6.`; the six
// words exist only in the transcript, so the reader's row-join word-cut loss
// guard refused the seam and the whole transcript was stacked above a live screen
// that repeated it. Every expectation below is a literal (no snapshot), so a
// wrong branch, an off-by-one or a reverted depth thread fails a named test.

const { test } = require('node:test');
const assert = require('node:assert');

const marked = require('marked');
const { emitMarkdownRows, claudeListMarker } = require('../lib/claude-markdown-ansi');

// Mirrors lib/claude-transcript-terminal-renderer.js's MARKDOWN_STYLE; only the
// open/off pairs matter here -- every row is SGR-stripped before asserting.
const MD_STYLE = Object.freeze({
  bold: [1], boldOff: [22],
  italic: [3], italicOff: [23],
  del: [9], delOff: [29],
  code: [38, 5, 180], codeOff: [39],
  dim: [2],
});

const stripAnsi = (text) => String(text || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
const rows = (md, cols) => emitMarkdownRows(md, cols || 80, { markdown: marked, style: MD_STYLE }).map(stripAnsi);

// --- claudeListMarker, the pure port of `On` --------------------------

test('claudeListMarker picks the marker by depth (digits / letters / roman)', () => {
  // depth 0 -- top level, always digits, unaligned with `first`.
  assert.strictEqual(claudeListMarker(0, 1, 1, 3), '1');
  assert.strictEqual(claudeListMarker(0, 7, 7, 9), '7');
  assert.strictEqual(claudeListMarker(0, 12, 1, 12), '12');
  // depth 1 -- letters once `first >= 1`.
  assert.strictEqual(claudeListMarker(1, 1, 1, 2), 'a');
  assert.strictEqual(claudeListMarker(1, 3, 3, 4), 'c');
  assert.strictEqual(claudeListMarker(1, 26, 26, 26), 'z');
  assert.strictEqual(claudeListMarker(1, 27, 27, 27), 'aa');
  assert.strictEqual(claudeListMarker(1, 52, 52, 52), 'az');
  assert.strictEqual(claudeListMarker(1, 53, 1, 53), 'ba');
  // depth 2 -- roman while `first >= 1 && last <= 3999`.
  assert.strictEqual(claudeListMarker(2, 1, 1, 4), 'i');
  assert.strictEqual(claudeListMarker(2, 4, 1, 4), 'iv');
  assert.strictEqual(claudeListMarker(2, 9, 1, 9), 'ix');
  assert.strictEqual(claudeListMarker(2, 3999, 1, 3999), 'mmmcmxcix');
  // depth 2 past 3999 -- digits (the `last <= 3999` cap).
  assert.strictEqual(claudeListMarker(2, 4000, 4000, 4000), '4000');
  // depth 3 and deeper -- digits.
  assert.strictEqual(claudeListMarker(3, 1, 1, 2), '1');
  assert.strictEqual(claudeListMarker(4, 2, 1, 2), '2');
  // `first < 1` (a `0.` start) fails the gate at every depth that has one.
  assert.strictEqual(claudeListMarker(1, 0, 0, 1), '0');
  assert.strictEqual(claudeListMarker(1, 1, 0, 1), '1');
  assert.strictEqual(claudeListMarker(2, 0, 0, 1), '0');
});

// --- The live incident ---------------------------------------

test('a list nested one level under a `- ` bullet draws letters, top level keeps digits', () => {
  // Verbatim shape of the incident: a bullet item whose next block is a
  // two-item ordered list, and the exact indent CTM already produced for the
  // nested list (4 = the bullet item's content column `2 + '- '.length`); ONLY
  // the marker changes.
  const md = [
    '- The check run failed on six items:',
    '  1. The first item is fine.',
    '  2. The second item is fine too.',
  ].join('\n');
  assert.deepStrictEqual(rows(md), [
    '  - The check run failed on six items:',
    '    a. The first item is fine.',
    '    b. The second item is fine too.',
  ]);

  // Six items is the incident's own count -- `a.`..`f.`.
  const six = rows([
    '- items:',
    '  1. one',
    '  2. two',
    '  3. three',
    '  4. four',
    '  5. five',
    '  6. six',
  ].join('\n'));
  assert.deepStrictEqual(six.map((r) => r.trim().split(' ')[0]), ['-', 'a.', 'b.', 'c.', 'd.', 'e.', 'f.']);

  // Top level is unchanged: digits, at the same rows as before the fix.
  assert.deepStrictEqual(rows('1. one\n2. two'), ['  1. one', '  2. two']);
  // Bullets are unchanged, nested or not.
  assert.deepStrictEqual(rows('- one\n- two'), ['  - one', '  - two']);
  assert.deepStrictEqual(rows('- one\n  - two'), ['  - one', '    - two']);
});

// --- The PARENT's kind does not matter -------------------------------

test('a list nested under an ORDERED item is letters too (depth counts list nesting)', () => {
  const md = [
    '1. parent one',
    '   1. kid one',
    '   2. kid two',
    '2. parent two',
  ].join('\n');
  assert.deepStrictEqual(rows(md), [
    '  1. parent one',
    '     a. kid one',
    '     b. kid two',
    '  2. parent two',
  ]);
});

// --- Depth 2 roman, depth 3 digits -----------------------------------

test('depth 2 draws lower-case roman, depth 3 draws digits', () => {
  const depth2 = [
    '- l1',
    '  - l2',
    '    1. one',
    '    2. two',
    '    3. three',
    '    4. four',
  ].join('\n');
  assert.deepStrictEqual(rows(depth2), [
    '  - l1',
    '    - l2',
    '      i. one',
    '      ii. two',
    '      iii. three',
    '      iv. four',
  ]);

  const depth3 = [
    '- l1',
    '  - l2',
    '    - l3',
    '      1. one',
    '      2. two',
  ].join('\n');
  assert.deepStrictEqual(rows(depth3), [
    '  - l1',
    '    - l2',
    '      - l3',
    '        1. one',
    '        2. two',
  ]);
});

// --- `start` is honoured, and a `0.` start falls back to digits ------

test('a depth-1 list honours `start`; a start below 1 renders digits', () => {
  assert.deepStrictEqual(rows('- p\n  3. three\n  4. four'), [
    '  - p',
    '    c. three',
    '    d. four',
  ]);
  // `first = 0` fails `first >= 1`, so the item's OWN number prints as a digit
  // (0, 1) -- never silently renumbered to 1 (Claude's `On`/`Cps`).
  assert.deepStrictEqual(rows('- p\n  0. zero\n  1. one'), [
    '  - p',
    '    0. zero',
    '    1. one',
  ]);
  // The same `0.` at top level (depth 0 is digits either way).
  assert.deepStrictEqual(rows('0. zero\n1. one'), ['  0. zero', '  1. one']);
});

// --- The content column follows the new marker's width ---------------

test('wrapped continuation lines hang at the content column of the new marker', () => {
  // At 40 columns the depth-1 item's text wraps once. The nested list's items
  // sit at 4 (the bullet item's content column), and `hangingIndent` is that
  // column plus the marker's own width -- 3 for `a. ` -- exactly as it was 3 for
  // `1. ` before: the continuation lines line up under the text, not the marker.
  const md = ['- p', `  1. ${'word '.repeat(12).trim()}`].join('\n');
  const r = rows(md, 40);
  assert.deepStrictEqual(r, [
    '  - p',
    '    a. word word word word word word',
    '       word word word word word word',
  ]);
  // Marker + one space: every continuation row hangs at `4 + 'a. '.length` (7).
  for (const row of r.slice(2)) assert.strictEqual(row.length - row.trimStart().length, 7);
});
