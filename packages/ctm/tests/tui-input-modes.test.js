'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { scanTuiInputModes, tuiModesChanged, DEFAULT_MODES } = require('../lib/tui-input-modes.js');

test('default: empty/plain chunk leaves modes off', () => {
  assert.deepStrictEqual(scanTuiInputModes(null, 'hello world'), { ...DEFAULT_MODES, pending: '' });
  assert.deepStrictEqual(scanTuiInputModes(undefined, ''), { ...DEFAULT_MODES, pending: '' });
});

test('alt-screen enter/exit (?1049, ?1047, ?47)', () => {
  assert.strictEqual(scanTuiInputModes(null, '\x1b[?1049h').altScreen, true);
  assert.strictEqual(scanTuiInputModes({ altScreen: true }, '\x1b[?1049l').altScreen, false);
  assert.strictEqual(scanTuiInputModes(null, '\x1b[?1047h').altScreen, true);
  assert.strictEqual(scanTuiInputModes(null, '\x1b[?47h').altScreen, true);
});

test('mouse tracking enable/disable (?1000/?1002/?1003)', () => {
  assert.strictEqual(scanTuiInputModes(null, '\x1b[?1003h').appMouse, true);
  assert.strictEqual(scanTuiInputModes(null, '\x1b[?1000h').appMouse, true);
  assert.strictEqual(scanTuiInputModes(null, '\x1b[?1002h').appMouse, true);
  assert.strictEqual(scanTuiInputModes({ appMouse: true }, '\x1b[?1003l').appMouse, false);
});

test('SGR encoding (?1006) toggles mouseEnc', () => {
  assert.strictEqual(scanTuiInputModes(null, '\x1b[?1006h').mouseEnc, 'SGR');
  assert.strictEqual(scanTuiInputModes({ mouseEnc: 'SGR' }, '\x1b[?1006l').mouseEnc, 'DEFAULT');
});

test('combined enter — Claude fullscreen / Codex: alt + any-event mouse in one chunk', () => {
  const m = scanTuiInputModes(null, '\x1b[?1049h\x1b[?1003h\x1b[2J\x1b[H');
  assert.deepStrictEqual(m, { altScreen: true, appMouse: true, mouseEnc: 'DEFAULT', pending: '' });
});

test('SGR app: alt + 1003 + 1006', () => {
  const m = scanTuiInputModes(null, '\x1b[?1049h\x1b[?1002h\x1b[?1006h');
  assert.deepStrictEqual(m, { altScreen: true, appMouse: true, mouseEnc: 'SGR', pending: '' });
});

test('cumulative across chunks + last-toggle-wins within a chunk', () => {
  let m = scanTuiInputModes(null, '\x1b[?1049h');           // enter alt
  m = scanTuiInputModes(m, 'some output');                  // unrelated — unchanged
  assert.strictEqual(m.altScreen, true);
  m = scanTuiInputModes(m, '\x1b[?1003h ... \x1b[?1003l');  // enable then disable in one chunk
  assert.strictEqual(m.appMouse, false);
  m = scanTuiInputModes(m, '\x1b[?1049l');                  // exit alt
  assert.strictEqual(m.altScreen, false);
});

test('ignores unrelated private modes (bracketed paste ?2004, focus ?1004)', () => {
  const m = scanTuiInputModes(null, '\x1b[?2004h\x1b[?1004h');
  assert.deepStrictEqual(m, { ...DEFAULT_MODES, pending: '' });
});

test('tuiModesChanged detects any field flip', () => {
  assert.strictEqual(tuiModesChanged({ altScreen: false, appMouse: false, mouseEnc: 'DEFAULT' }, DEFAULT_MODES), false);
  assert.strictEqual(tuiModesChanged(DEFAULT_MODES, { altScreen: true, appMouse: false, mouseEnc: 'DEFAULT' }), true);
  assert.strictEqual(tuiModesChanged(DEFAULT_MODES, { altScreen: false, appMouse: true, mouseEnc: 'DEFAULT' }), true);
  assert.strictEqual(tuiModesChanged(DEFAULT_MODES, { altScreen: false, appMouse: false, mouseEnc: 'SGR' }), true);
  assert.strictEqual(tuiModesChanged(null, DEFAULT_MODES), false);
});

test('tuiModesChanged ignores `pending` differences (scan bookkeeping, not a mode)', () => {
  assert.strictEqual(
    tuiModesChanged({ ...DEFAULT_MODES, pending: '\x1b[?1049' }, { ...DEFAULT_MODES, pending: '' }),
    false,
  );
  assert.strictEqual(
    tuiModesChanged({ ...DEFAULT_MODES, pending: '\x1b' }, { ...DEFAULT_MODES, altScreen: true, pending: '\x1b' }),
    true,
  );
});

test('multi-param DECSET sets all three modes from one sequence', () => {
  const m = scanTuiInputModes(null, '\x1b[?1000;1006;1049h');
  assert.strictEqual(m.altScreen, true);
  assert.strictEqual(m.appMouse, true);
  assert.strictEqual(m.mouseEnc, 'SGR');
  assert.strictEqual(m.pending, '');
});

test('multi-param DECSET disable in one sequence turns all three off', () => {
  const on = scanTuiInputModes(null, '\x1b[?1000;1006;1049h');
  const off = scanTuiInputModes(on, '\x1b[?1000;1006;1049l');
  assert.deepStrictEqual(off, { altScreen: false, appMouse: false, mouseEnc: 'DEFAULT', pending: '' });
});

test('torn escape across chunks: bare ESC at the end of chunk 1, rest in chunk 2', () => {
  const m1 = scanTuiInputModes(null, 'some output\x1b');
  assert.strictEqual(m1.altScreen, false);
  assert.strictEqual(m1.pending, '\x1b');
  const m2 = scanTuiInputModes(m1, '[?1049h more output');
  assert.strictEqual(m2.altScreen, true);
  assert.strictEqual(m2.pending, '');
});

test('torn escape across chunks: split mid-parameter (\\x1b[?10 | 49h)', () => {
  const m1 = scanTuiInputModes(null, 'text\x1b[?10');
  assert.strictEqual(m1.altScreen, false);
  assert.strictEqual(m1.pending, '\x1b[?10');
  const m2 = scanTuiInputModes(m1, '49h');
  assert.strictEqual(m2.altScreen, true);
  assert.strictEqual(m2.pending, '');
});

test('torn escape across chunks: split mid-parameter list for a multi-param sequence', () => {
  const m1 = scanTuiInputModes(null, '\x1b[?1000;10');
  assert.strictEqual(m1.pending, '\x1b[?1000;10');
  const m2 = scanTuiInputModes(m1, '06;1049h');
  assert.strictEqual(m2.altScreen, true);
  assert.strictEqual(m2.appMouse, true);
  assert.strictEqual(m2.mouseEnc, 'SGR');
  assert.strictEqual(m2.pending, '');
});

test('pending is bounded: an overlong incomplete private-mode prefix is dropped, not carried', () => {
  const longDigits = '1'.repeat(100);
  const m1 = scanTuiInputModes(null, `text\x1b[?${longDigits}`);
  assert.strictEqual(m1.pending, '', 'fragment longer than MAX_PENDING_LEN is not a real DECSET; drop it');
  // Completing it afterwards must NOT retroactively apply (the prefix was dropped).
  const m2 = scanTuiInputModes(m1, 'h');
  assert.strictEqual(m2.altScreen, false);
});

test('a chunk with no ESC and no prior pending stays on the cheap early-return path', () => {
  const m = scanTuiInputModes({ altScreen: true, appMouse: false, mouseEnc: 'DEFAULT', pending: '' }, 'plain text, no escapes at all');
  assert.deepStrictEqual(m, { altScreen: true, appMouse: false, mouseEnc: 'DEFAULT', pending: '' });
});

test('existing single-sequence behavior is unchanged by the multi-param/torn-escape hardening', () => {
  assert.strictEqual(scanTuiInputModes(null, '\x1b[?1049h').altScreen, true);
  assert.strictEqual(scanTuiInputModes({ altScreen: true, pending: '' }, '\x1b[?1049l').altScreen, false);
  assert.strictEqual(scanTuiInputModes(null, '\x1b[?1003h').appMouse, true);
  assert.strictEqual(scanTuiInputModes(null, '\x1b[?1006h').mouseEnc, 'SGR');
});
