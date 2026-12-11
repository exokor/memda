'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const m = require('../lib/flush-redraw-markers');

// A minimal stripAnsi mirroring server.js's (CSI + OSC + control stripping). Used so the test
// is self-contained; the predicates only care about the cleaned text.
function stripAnsi(value) {
  return String(value || '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

const SYNC_ON = '\x1b[?2026h';
const SYNC_OFF = '\x1b[?2026l';
const CLEAR = '\x1b[2J\x1b[H';

test('hasClaudeTuiMarkers: matches Claude Ink markers, rejects plain output', () => {
  assert.equal(m.hasClaudeTuiMarkers('✻ Crunching… (esc to interrupt)'), true);
  assert.equal(m.hasClaudeTuiMarkers('● Bash(ls -la)'), true);
  assert.equal(m.hasClaudeTuiMarkers('Do you want to proceed?'), true);
  assert.equal(m.hasClaudeTuiMarkers('just some ordinary stdout text with no tui'), false);
});

test('hasCodexSyncTuiMarkers: matches Codex working/status markers', () => {
  assert.equal(m.hasCodexSyncTuiMarkers('Working (12s • esc to interrupt)'), true);
  assert.equal(m.hasCodexSyncTuiMarkers('• Ran  cat file.txt'), true);
  assert.equal(m.hasCodexSyncTuiMarkers('gpt-5.5-codex high'), true);
  assert.equal(m.hasCodexSyncTuiMarkers('hello world output'), false);
});

test('hasCodexSkillRedrawMarkers: requires a dollar prompt, then picker or model line', () => {
  assert.equal(m.hasCodexSkillRedrawMarkers('› $deep\n[Skill] deep-research  Press enter to insert'), true);
  assert.equal(m.hasCodexSkillRedrawMarkers('› $sk  gpt-5.5-codex high'), true);
  // No dollar trigger -> false even with a model line present
  assert.equal(m.hasCodexSkillRedrawMarkers('gpt-5.5-codex high'), false);
  // Dollar but neither picker nor model continuation -> false
  assert.equal(m.hasCodexSkillRedrawMarkers('› type a $ here'), false);
});

test('markerTailText: bounds work to the tail but preserves a marker that is visible', () => {
  // A huge superseded prefix (no marker) + a visible tail frame carrying the marker.
  const prefix = SYNC_ON + CLEAR + 'x'.repeat(200 * 1024) + SYNC_OFF;
  const visible = SYNC_ON + CLEAR + 'Working (3s • esc to interrupt)' + SYNC_OFF;
  const batch = prefix + visible;

  const tailText = m.markerTailText(batch, stripAnsi, 65536);
  assert.ok(tailText.length <= 65536, `tail text should be bounded, got ${tailText.length}`);
  assert.equal(m.hasCodexSyncTuiMarkers(tailText), true, 'visible-tail marker must still be detected');

  // Full-scan (tailBytes=0) agrees on the visible marker.
  const fullText = m.markerTailText(batch, stripAnsi, 0);
  assert.equal(m.hasCodexSyncTuiMarkers(fullText), true);
});

test('markerTailText: bounds a valid UTF-8 suffix by bytes, not characters', () => {
  const limit = 64 * 1024;
  const marker = '\nWorking (9s - esc to interrupt)';
  const input = `${'🙂'.repeat(limit)}${marker}`;
  let observed = '';
  const result = m.markerTailText(input, value => {
    observed = value;
    return value;
  }, limit);
  assert.equal(result, observed);
  assert.ok(Buffer.byteLength(observed, 'utf8') <= limit);
  assert.doesNotMatch(observed, /\uFFFD/);
  assert.ok(observed.endsWith(marker));
});

test('markerTailText: equal-content slices reuse a value-keyed stripAnsi memo (single strip per flush)', () => {
  let strips = 0;
  let memoIn = null, memoOut = '';
  const memoStrip = (s) => {
    if (s === memoIn) return memoOut; // strings compare by value in JS
    strips++;
    memoIn = s; memoOut = stripAnsi(s);
    return memoOut;
  };
  const batch = SYNC_ON + CLEAR + 'y'.repeat(120 * 1024) + 'Working esc to interrupt' + SYNC_OFF;
  // Three predicates each derive the tail text the same way within one flush.
  const t1 = m.markerTailText(batch, memoStrip, 65536);
  const t2 = m.markerTailText(batch, memoStrip, 65536);
  const t3 = m.markerTailText(batch, memoStrip, 65536);
  assert.equal(t1, t2);
  assert.equal(t2, t3);
  assert.equal(strips, 1, 'identical-content tail slices must hit the value memo -> one strip');
});

test('tail-bound classification scans only the tail of a pathological 1MB repaint batch', () => {
  const batch = SYNC_ON + CLEAR
    + ('\x1b[38;2;200;200;200m' + 'lorem ipsum dolor '.repeat(60000) + '\x1b[39m')
    + 'Working (9s • esc to interrupt)\n› ready' + SYNC_OFF;
  assert.ok(batch.length > 1024 * 1024, 'fixture should exceed 1MB');
  // Work counter: the cost of classification is the bytes the strip and
  // the marker regexes scan, so assert that the 1MB batch is cut to the 64KB tail before either runs.
  const stripInputs = [];
  const countingStrip = (s) => { stripInputs.push(s); return stripAnsi(s); };
  const text = m.markerTailText(batch, countingStrip, 65536);
  const codex = m.hasCodexSyncTuiMarkers(text);
  const claude = m.hasClaudeTuiMarkers(text);
  assert.equal(stripInputs.length, 1, 'one strip per classification');
  assert.ok(Buffer.byteLength(stripInputs[0], 'utf8') <= 65536,
    `strip scanned ${Buffer.byteLength(stripInputs[0], 'utf8')} bytes of a ${batch.length}-char batch; it must see only the 64KB tail`);
  assert.ok(text.length <= 65536, `the classifiers scan ${text.length} chars; they must see only the stripped tail`);
  assert.equal(codex, true);
  assert.equal(typeof claude, 'boolean');
});

test('DEFAULT_TAIL_BYTES is a positive bound', () => {
  assert.ok(m.DEFAULT_TAIL_BYTES > 0);
});

test('CTM_REDRAW_CLASSIFY_TAIL_BYTES cannot disable or exceed the 64KB byte bound', () => {
  assert.equal(typeof m.resolveRedrawClassifyTailBytes, 'function');
  for (const value of ['0', '-1', '999999999', 'not-a-number', '']) {
    assert.equal(
      m.resolveRedrawClassifyTailBytes({ CTM_REDRAW_CLASSIFY_TAIL_BYTES: value }),
      64 * 1024,
      `invalid bound ${JSON.stringify(value)} must resolve to 64KB`,
    );
  }
  assert.equal(
    m.resolveRedrawClassifyTailBytes({ CTM_REDRAW_CLASSIFY_TAIL_BYTES: '4096' }),
    4096,
  );

  const marker = '\nWorking (9s - esc to interrupt)';
  const input = `${'🙂'.repeat(80 * 1024)}${marker}`;
  const observed = m.markerTailText(input, value => value, m.DEFAULT_TAIL_BYTES);
  assert.ok(Buffer.byteLength(observed, 'utf8') <= 64 * 1024);
  assert.doesNotMatch(observed, /\uFFFD/);
  assert.ok(observed.endsWith(marker));
});
