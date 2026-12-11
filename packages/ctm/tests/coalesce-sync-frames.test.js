'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  coalesceSyncFrames,
  hasSynchronizedOutput,
  clearsScrollback,
  _tokenize,
  _beginsWithFullScreenClear,
  SYNC_ON,
  SYNC_OFF,
} = require('../lib/coalesce-sync-frames');

// Build a synchronized frame. `full` => leading full-screen clear.
function frame(label, opts = {}) {
  const clear = opts.full ? '\x1b[2J\x1b[3J\x1b[H' : '';
  return SYNC_ON + clear + '\x1b[1;1H\x1b[K' + label + SYNC_OFF;
}

function countFrames(batch) {
  return _tokenize(batch).filter((s) => s.type === 'frame').length;
}

test('(a) 24 partial + 1 full-clear -> only full-clear frame remains', () => {
  let batch = '';
  for (let i = 0; i < 24; i++) batch += frame(`STALE_${i}`);
  batch += frame('LATEST_READY', { full: true });

  const out = coalesceSyncFrames(batch);

  assert.equal(countFrames(out), 1, 'exactly one frame should remain');
  assert.ok(out.includes('LATEST_READY'));
  for (let i = 0; i < 24; i++) {
    assert.ok(!out.includes(`STALE_${i}`), `STALE_${i} must be dropped`);
  }
  // The remaining frame is the full-clear frame, intact.
  assert.equal(out, frame('LATEST_READY', { full: true }));
});

test('(b) no full-clear -> unchanged', () => {
  let batch = '';
  for (let i = 0; i < 5; i++) batch += frame(`PARTIAL_${i}`);
  const out = coalesceSyncFrames(batch);
  assert.equal(out, batch, 'partial-only batch must be returned unchanged');
  assert.equal(countFrames(out), 5);
});

test('(c) single frame -> unchanged (even if full-clear)', () => {
  const partial = frame('ONLY_PARTIAL');
  assert.equal(coalesceSyncFrames(partial), partial);

  const full = frame('ONLY_FULL', { full: true });
  assert.equal(coalesceSyncFrames(full), full,
    'a lone full-clear frame has nothing before it to drop');
});

test('(d) trailing incomplete frame is preserved', () => {
  const incompleteTrailer = SYNC_ON + '\x1b[1;1HINCOMPLETE_NO_OFF';
  let batch = '';
  for (let i = 0; i < 3; i++) batch += frame(`STALE_${i}`);
  batch += frame('FULL_CLEAR', { full: true });
  batch += incompleteTrailer;

  const out = coalesceSyncFrames(batch);

  assert.ok(out.includes('FULL_CLEAR'));
  assert.ok(out.includes('INCOMPLETE_NO_OFF'), 'trailing incomplete frame kept');
  assert.ok(out.endsWith(incompleteTrailer), 'incomplete frame stays at the tail');
  for (let i = 0; i < 3; i++) assert.ok(!out.includes(`STALE_${i}`));
});

test('(d2) trailing incomplete frame with NO full clear -> unchanged', () => {
  const incompleteTrailer = SYNC_ON + '\x1b[1;1HINCOMPLETE_NO_OFF';
  const batch = frame('PARTIAL_0') + frame('PARTIAL_1') + incompleteTrailer;
  const out = coalesceSyncFrames(batch);
  assert.equal(out, batch);
});

test('(e) two full-clears -> drop everything before the LAST', () => {
  let batch = '';
  batch += frame('STALE_A');
  batch += frame('FIRST_FULL', { full: true });
  batch += frame('STALE_B');
  batch += frame('SECOND_FULL', { full: true });

  const out = coalesceSyncFrames(batch);

  assert.equal(countFrames(out), 1);
  assert.ok(out.includes('SECOND_FULL'));
  assert.ok(!out.includes('STALE_A'));
  assert.ok(!out.includes('FIRST_FULL'), 'first full-clear is superseded too');
  assert.ok(!out.includes('STALE_B'));
});

test('(f) partial frames AFTER the full-clear are preserved', () => {
  let batch = '';
  batch += frame('STALE_0');
  batch += frame('FULL_CLEAR', { full: true });
  batch += frame('AFTER_1'); // partial repaint on top of cleared screen
  batch += frame('AFTER_2');

  const out = coalesceSyncFrames(batch);

  assert.equal(countFrames(out), 3, 'full-clear + two post-clear partials kept');
  assert.ok(!out.includes('STALE_0'));
  assert.ok(out.includes('FULL_CLEAR'));
  assert.ok(out.includes('AFTER_1'));
  assert.ok(out.includes('AFTER_2'));
  // Order preserved.
  assert.ok(out.indexOf('FULL_CLEAR') < out.indexOf('AFTER_1'));
  assert.ok(out.indexOf('AFTER_1') < out.indexOf('AFTER_2'));
});

test('raw inter-frame bytes are preserved in place', () => {
  const raw = '\r\nplain output between frames\r\n';
  const batch =
    frame('STALE_0') + raw + frame('FULL_CLEAR', { full: true }) + 'TAIL';
  const out = coalesceSyncFrames(batch);
  // Pre-clear complete frame dropped, but raw + full-clear + tail kept.
  assert.ok(!out.includes('STALE_0'));
  assert.ok(out.includes(raw));
  assert.ok(out.includes('FULL_CLEAR'));
  assert.ok(out.endsWith('TAIL'));
});

test('empty / nullish input -> empty string, no throw', () => {
  assert.equal(coalesceSyncFrames(''), '');
  assert.equal(coalesceSyncFrames(null), '');
  assert.equal(coalesceSyncFrames(undefined), '');
});

test('full-clear detection tolerates ordering variants', () => {
  assert.ok(_beginsWithFullScreenClear('\x1b[2J\x1b[3J\x1b[Hcontent'));
  assert.ok(_beginsWithFullScreenClear('\x1b[3J\x1b[2Jcontent'));
  assert.ok(_beginsWithFullScreenClear('\x1b[H\x1b[2Jcontent'));
  assert.ok(_beginsWithFullScreenClear('\x1b[1;1H\x1b[2Jcontent'));
  assert.ok(_beginsWithFullScreenClear('\x1b[2Jonly2j'));
  // Not a full clear: 2J appears only after non-clear content.
  assert.ok(!_beginsWithFullScreenClear('\x1b[1;1H\x1b[Krow\x1b[2J'));
  assert.ok(!_beginsWithFullScreenClear('\x1b[Kpartial'));
  assert.ok(!_beginsWithFullScreenClear('plain'));
});

test('large batch with many frames stays linear / correct (elapsed time is diagnostic only)', () => {
  let batch = '';
  for (let i = 0; i < 500; i++) batch += frame(`P_${i}`);
  batch += frame('FINAL', { full: true });
  for (let i = 0; i < 10; i++) batch += frame(`AFTER_${i}`);

  const start = Date.now();
  const out = coalesceSyncFrames(batch);
  const elapsed = Date.now() - start;

  assert.equal(countFrames(out), 11, 'final full-clear + 10 post-clear partials');
  assert.ok(out.includes('FINAL'));
  assert.ok(out.includes('AFTER_9'));
  assert.ok(!out.includes('P_0'));
  assert.ok(!out.includes('P_499'));
  console.log(`[perf-diagnostic] coalescing 511 frames elapsed=${elapsed}ms`);
});

test('frames with embedded cursor moves still coalesce safely', () => {
  const fancy = (label) =>
    SYNC_ON + '\x1b[5;3H\x1b[K' + label + '\x1b[10;1H\x1b[Kstatus' + SYNC_OFF;
  const fancyFull = (label) =>
    SYNC_ON + '\x1b[2J\x1b[H' + '\x1b[5;3H' + label + SYNC_OFF;

  const batch = fancy('OLD_1') + fancy('OLD_2') + fancyFull('NEW');
  const out = coalesceSyncFrames(batch);
  assert.equal(countFrames(out), 1);
  assert.ok(out.includes('NEW'));
  assert.ok(!out.includes('OLD_1'));
  assert.ok(!out.includes('OLD_2'));
});

test('hasSynchronizedOutput: true for ?2026h or ?2026l, false for plain text and null', () => {
  assert.equal(hasSynchronizedOutput('a' + SYNC_ON + 'b'), true);
  assert.equal(hasSynchronizedOutput('a' + SYNC_OFF + 'b'), true);
  assert.equal(hasSynchronizedOutput('plain text\r\n'), false);
  assert.equal(hasSynchronizedOutput(null), false);
});

test('clearsScrollback: false without ESC[3J', () => {
  assert.equal(clearsScrollback('\x1b[2J\x1b[Hhello'), false);
  assert.equal(clearsScrollback(SYNC_ON + '\x1b[2J\x1b[Hx' + SYNC_OFF), false);
  assert.equal(clearsScrollback(null), false);
});

test('clearsScrollback: true for ESC[3J with no ?2026h', () => {
  assert.equal(clearsScrollback('\x1b[3J'), true);
  assert.equal(clearsScrollback('\x1b[2J\x1b[3J\x1b[HPOST-CLEAR\r\n'), true);
});

test('clearsScrollback: true for a synchronized full-clear frame containing ESC[3J', () => {
  const data = SYNC_ON + '\x1b[2J\x1b[3J\x1b[Hbody' + SYNC_OFF;
  const frames = _tokenize(data).filter((s) => s.type === 'frame');
  assert.equal(frames.length, 1);
  assert.equal(frames[0].fullClear, true);
  assert.equal(clearsScrollback(data), true);
});

test('clearsScrollback: false when ESC[3J sits outside a full-clear frame', () => {
  // 3J in a partial (non-full-clear) frame, plus 3J in an incomplete trailing
  // frame (tokenized as raw), plus 3J in raw bytes after a full-clear frame
  // that itself carries no 3J.
  const partial = SYNC_ON + '\x1b[1;1Hx\x1b[3J' + SYNC_OFF;
  const fullNo3J = SYNC_ON + '\x1b[2J\x1b[Hy' + SYNC_OFF;
  const data = partial + fullNo3J + 'raw\x1b[3J' + SYNC_ON + '\x1b[2J\x1b[3Jopen';
  const segments = _tokenize(data);
  assert.deepEqual(
    segments.map((s) => [s.type, Boolean(s.fullClear)]),
    [['frame', false], ['frame', true], ['raw', false], ['raw', false]],
  );
  assert.equal(clearsScrollback(data), false);
});

test('clearsScrollback: tokenizer failure falls back to ESC[2J presence', () => {
  // Non-full-clear frame (leading cursor move) that still carries 2J+3J: the
  // tokenizer path says false, the fallback says true -- so true proves the catch.
  const discriminating = SYNC_ON + '\x1b[5;5H\x1b[2J\x1b[3J' + SYNC_OFF;
  assert.equal(clearsScrollback(discriminating), false);
  const realIndexOf = String.prototype.indexOf;
  String.prototype.indexOf = function () { throw new Error('tokenize boom'); };
  let withClear;
  let withoutClear;
  try {
    withClear = clearsScrollback(discriminating);
    withoutClear = clearsScrollback(SYNC_ON + '\x1b[1;1H\x1b[3J' + SYNC_OFF);
  } finally {
    String.prototype.indexOf = realIndexOf;
  }
  assert.equal(withClear, true);
  assert.equal(withoutClear, false);
});
