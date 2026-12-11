'use strict';

// resizeComposerTextarea's height:'auto' + scrollHeight read is a
// forced synchronous full-document layout flush. The row-count cache added in
// this WP should skip that measure whenever the arithmetic row projection for
// the CURRENT textarea value matches the projection recorded at the last real
// measure -- for ANY edit kind (append, backspace, mid-string edit, spaces,
// punctuation, CJK/emoji, tabs), not just whitespace-free ASCII appends (the
// pre-restriction, preserved as the flag-off fallback).
// a mixed 30-keystroke sequence that never crosses a wrap boundary
// should cost <=2 real measures with the cache on, vs. ~30 with it off
// (red-proof for the same sequence).
// a 12-case height-parity golden -- for every case, the height the
// cache-on path ends up applying must equal what the cache-off (always
// measure unless a clean ASCII append) path would have applied, using a
// scrollHeight mock derived from the SAME row-width model the module itself
// uses (so this is a real parity check, not a tautology against a mock that
// merely echoes the module's own decision).

const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const root = path.join(__dirname, '..');
const memdaSource = fs.readFileSync(path.join(root, 'public', 'js', 'memda-session.js'), 'utf8');
// The composer-layout block schedules its resize through core/frame-slot.js (rAF burndown), so
// the harness evaluates the real primitive. Its requestAnimationFrame never fires (this file counts
// measures, not frames) but must still return a truthy id: the slot doubles as the pending probe.
const frameSlotSource = fs.readFileSync(path.join(root, 'public', 'js', 'core', 'frame-slot.js'), 'utf8');

function sourceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.notEqual(start, -1, `missing start marker ${startNeedle}`);
  const end = source.indexOf(endNeedle, start);
  assert.notEqual(end, -1, `missing end marker ${endNeedle}`);
  return source.slice(start, end);
}

const composerBlock = sourceBetween(memdaSource, 'var _composerLayoutStates', 'var _composerPreviewSchedules');

// --- Independent width model, mirroring the module's own approximation ----
// The module's charWidthPx falls back to fontSize when no canvas 2D context
// is available (true in this harness, same as composer-keystroke-hygiene's
// harness) -- so fixing fontSize === UNIT_PX below makes the module's
// internal wrapCapacity and this file's `capacityUnitsFor` land on the exact
// same integer, letting `trueScrollHeight` stand in for a real DOM measure.
const UNIT_PX = 8;
const LINE_HEIGHT_PX = 16;

function isWideCodePoint(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115F) ||
    (cp >= 0x2E80 && cp <= 0xA4CF && cp !== 0x303F) ||
    (cp >= 0xAC00 && cp <= 0xD7A3) ||
    (cp >= 0xF900 && cp <= 0xFAFF) ||
    (cp >= 0xFE30 && cp <= 0xFE4F) ||
    (cp >= 0xFF00 && cp <= 0xFF60) ||
    (cp >= 0xFFE0 && cp <= 0xFFE6) ||
    (cp >= 0x1F300 && cp <= 0x1FAFF) ||
    (cp >= 0x20000 && cp <= 0x3FFFD)
  );
}

function lineWidthUnits(line) {
  let units = 0;
  for (let i = 0; i < line.length; i++) {
    const code = line.charCodeAt(i);
    let cp = code;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < line.length) {
      const low = line.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = (code - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
        i++;
      }
    }
    if (cp === 9) units += 4;
    else if (isWideCodePoint(cp)) units += 2;
    else units += 1;
  }
  return units;
}

function trueRows(value, capacityUnits) {
  const lines = String(value || '').split('\n');
  let rows = 0;
  lines.forEach(line => {
    rows += Math.max(1, Math.ceil(lineWidthUnits(line) / capacityUnits));
  });
  return rows;
}

function trueScrollHeight(value, capacityUnits) {
  return trueRows(value, capacityUnits) * LINE_HEIGHT_PX;
}

function capacityUnitsFor(widthPx) {
  return Math.max(1, Math.floor(widthPx / UNIT_PX));
}

// --- Harness: extracts the real resizeComposerTextarea (+ its private
// metrics/projection helpers) out of memda-session.js via `new Function`,
// exactly like composer-keystroke-hygiene.test.js's harness (including the
// `_ctmApplySpanMeasure` no-op shim already required there). ----------
function createHarness(flagValue, widthPx) {
  const observers = [];
  class ResizeObserver {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe() {}
  }
  const ws = { composerHeightPx: null };
  const handle = { setAttribute() {} };
  const sessionRoot = {
    id: 'memda-session-s1',
    querySelector(selector) { return selector === '.memda-composer-resize' ? handle : null; },
  };
  const document = {
    getElementById: () => sessionRoot,
    fonts: { addEventListener() {} },
  };
  const windowObj = {
    CTM_COMPOSER_MEASURE_CACHE: flagValue,
    getComputedStyle() {
      return {
        minHeight: '16px',
        maxHeight: '4000px',
        fontSize: UNIT_PX + 'px',
        lineHeight: LINE_HEIGHT_PX + 'px',
        paddingLeft: '0px',
        paddingRight: '0px',
        paddingTop: '0px',
        paddingBottom: '0px',
      };
    },
  };
  // This harness's requestAnimationFrame never fires (the file counts measures,
  // not frames), but the frame-slot primitive must still be handed a truthy id:
  // the slot it stores is also the "frame already armed" probe the module reads
  // back, so a falsy id would make every probe look unarmed.
  let frameId = 0;
  const frameSlotPrimitive = new Function(
    'requestAnimationFrame',
    'cancelAnimationFrame',
    `${frameSlotSource}\nreturn { requestOwnerFrame, cancelOwnerFrame };`
  )(() => ++frameId, () => {});
  const factory = new Function(
    'ResizeObserver',
    'window',
    'document',
    'getState',
    'COMPOSER_HEIGHT_MIN_PX',
    'COMPOSER_HEIGHT_MAX_PX',
    'COMPOSER_HEIGHT_DEFAULT_PX',
    'requestAnimationFrame',
    'requestOwnerFrame',
    // wrapped resizeComposerTextarea in the composer-resize apply-span;
    // give it a no-op twin, same as composer-keystroke-hygiene's harness.
    `function _ctmApplySpanMeasure(source, bytes, fn) { return fn(); }\n${composerBlock}\nreturn { resizeComposerTextarea: resizeComposerTextarea };`
  );
  const api = factory(
    ResizeObserver,
    windowObj,
    document,
    () => ws,
    16,
    4000,
    16,
    () => {},
    frameSlotPrimitive.requestOwnerFrame
  );

  const capacityUnits = capacityUnitsFor(widthPx);
  let scrollReads = 0;
  const textarea = {
    value: '',
    style: {},
    classList: { toggle() {} },
    closest: () => sessionRoot,
    get scrollHeight() {
      scrollReads++;
      return trueScrollHeight(textarea.value, capacityUnits);
    },
  };

  return {
    ws,
    textarea,
    capacityUnits,
    scrollReads: () => scrollReads,
    // First call establishes cssBounds/textMetrics (metrics.invalidated is
    // true for a brand-new textarea); the width/rootHeight observer entry
    // that follows only *establishes* the baseline (per the module's own
    // "initial observation establishes a width baseline without
    // remeasurement" contract, exercised by the harness) so it must not itself force
    // a second measure.
    prime(initialValue) {
      textarea.value = initialValue;
      api.resizeComposerTextarea(textarea);
      observers[0].callback([
        { target: textarea, contentRect: { width: widthPx } },
        { target: sessionRoot, contentRect: { height: 8000 } },
      ]);
    },
    type(value) {
      textarea.value = value;
      api.resizeComposerTextarea(textarea);
    },
  };
}

test('mixed 30-keystroke sequence costs <=2 real measures with the cache on, ~30 with it off', () => {
  const widthPx = 600; // capacityUnits = 75, comfortably above every state's unit width below
  const keystrokes = [
    'a', 'ab', 'abc', 'abc ', 'abc d', 'abc de', 'abc de,', 'abc de,!',
    'abc de,!?', 'abc de,!', // backspace
    'abc de,!你', 'abc de,!你好', 'abc de,!你好😀',
    'abc de,!你好', // backspace over the emoji
    'abc de,!你好.', 'abc de,!你好. ', 'abc de,!你好. w', 'abc de,!你好. wo',
    'abc de,!你好. wor', 'abc de,!你好. worl', 'abc de,!你好. world',
    'abc de,!你好. world!', 'abc de,!你好. world! ', 'abc de,!你好. world! t',
    'abc de,!你好. world! ta', 'abc de,!你好. world! tab\t',
    'abc de,!你好. world! tab\tx', 'abc de,!你好. world! tab\txy',
    'abc de,!你好. world! tab\txyz', 'abc de,!你好. world! tab\txyzw',
  ];
  assert.equal(keystrokes.length, 30, 'sanity: this is the 30-keystroke fixture');
  const capacityUnits = capacityUnitsFor(widthPx);
  keystrokes.forEach(value => {
    assert.equal(trueRows(value, capacityUnits), 1, `fixture keystroke "${value}" must stay in row 1 for this AC`);
  });

  const cacheOn = createHarness(true, widthPx);
  cacheOn.prime('');
  keystrokes.forEach(value => cacheOn.type(value));
  assert.ok(cacheOn.scrollReads() <= 2, `cache-on real measures should be <=2, got ${cacheOn.scrollReads()}`);

  const cacheOff = createHarness(false, widthPx);
  cacheOff.prime('');
  keystrokes.forEach(value => cacheOff.type(value));
  assert.ok(
    cacheOff.scrollReads() >= 25,
    `red-proof: flag-off should remeasure on nearly every mixed edit, got ${cacheOff.scrollReads()}`
  );
});

test('12-case height-parity golden: cache-on ends at the same height as cache-off', () => {
  const cases = [
    { name: 'short line', widthPx: 400, states: ['', 'hi'] },
    { name: 'exactly-full line', widthPx: 40, states: ['', 'aaaaa'] }, // capacityUnits = 5
    { name: '+1 char wraps', widthPx: 40, states: ['aaaaa', 'aaaaaa'] },
    { name: 'CJK doubling', widthPx: 40, states: ['', '你你你'] }, // 3*2=6 units > capacity 5 -> wraps
    { name: 'emoji', widthPx: 40, states: ['', '😀😀😀'] },
    { name: 'multi-line with trailing newline', widthPx: 400, states: ['one line', 'line one\nline two\n'] },
    { name: 'tab', widthPx: 40, states: ['', 'a\tb'] }, // tab = 4 units
    { name: 'very long unbroken token', widthPx: 40, states: ['', 'supercalifragilisticexpialidocious'] },
    { name: 'cleared value', widthPx: 400, states: ['some prior draft text', ''] },
    { name: 'paste of 10 lines', widthPx: 400, states: ['', Array.from({ length: 10 }, (_, i) => 'line ' + i).join('\n')] },
    { name: 'backspace across a wrap boundary', widthPx: 40, states: ['aaaaaa', 'aaaaa'] }, // 6 units (2 rows) -> 5 units (1 row)
    { name: 'mixed CJK+ascii', widthPx: 40, states: ['', 'a你b好c'] },
  ];
  assert.equal(cases.length, 12, 'sanity: this is the 12-case golden');

  cases.forEach(({ name, widthPx, states }) => {
    const on = createHarness(true, widthPx);
    on.prime(states[0]);
    states.slice(1).forEach(value => on.type(value));

    const off = createHarness(false, widthPx);
    off.prime(states[0]);
    states.slice(1).forEach(value => off.type(value));

    assert.equal(
      on.textarea.style.height,
      off.textarea.style.height,
      `${name}: cache-on height (${on.textarea.style.height}) must equal cache-off height (${off.textarea.style.height})`
    );
    assert.match(on.textarea.style.height, /^\d+(\.\d+)?px$/, `${name}: a height must actually have been committed`);
  });
});

test('flag defaults ON and flag-off reproduces the pre-ASCII-append-only gate', () => {
  const source = memdaSource;
  assert.match(source, /window\.CTM_COMPOSER_MEASURE_CACHE !== false/, 'cache must default ON (flag !== false)');
  // Reviewer restructure: the pre-gate lives verbatim in
  // _legacyUnbrokenTokenAppend; the flag-off lane must route through it, and the
  // flag-on lane must ALSO fall back to it for wrapped content (word-wrap hazard
  // guard — see _canReuseComposerRows).
  assert.match(
    source,
    /function _legacyUnbrokenTokenAppend\(metrics, value\) \{[\s\S]{0,200}indexOf\(metrics\.value\)/,
    'the original ASCII-append-only prefix check must live in _legacyUnbrokenTokenAppend'
  );
  assert.match(
    source,
    /\} else if \(!_legacyUnbrokenTokenAppend\(metrics, value\)\) \{/,
    'flag-off lane must route through the legacy gate'
  );
  assert.match(
    source,
    /if \(!bothUnwrapped && !_legacyUnbrokenTokenAppend\(metrics, value\)\) return false;/,
    'flag-on lane must require unwrapped-both-sides or the legacy gate (word-wrap hazard)'
  );
});
