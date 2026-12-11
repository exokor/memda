'use strict';

// One pending overlay-refresh animation frame per terminal.
// `_requestTerminalScrollOverlayRefresh` replaced three unguarded
// `requestAnimationFrame(refreshScrollOverlays)` sites in `term.onScroll`
// (public/index.html). A hidden page never runs animation frames, so without a
// pending slot those callbacks pile up for hours and all run in one frame on wake
// (production: 815 queued callbacks in one 8.7 s frame).

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { extractFunctionSource } = require('./helpers/source-slice');

const html = readDashboardClientSource(path.join(__dirname, '..'));

const SLOT_ASSIGNMENT = 'writer._scrollOverlayRaf = requestAnimationFrame(function refreshScrollOverlays(';
const UNGUARDED_CALL = 'requestAnimationFrame(refreshScrollOverlays)';

const overlayRefreshSource = extractFunctionSource(html, '_requestTerminalScrollOverlayRefresh', { kind: 'function' }).text;
// The two overlay helpers live in the extracted terminal runtime modules; inject
// recording stubs so the frame's effects are observable without a DOM.
const loadRefresh = new Function(
  'requestAnimationFrame',
  '_alignXtermHelperTextareaToViewport',
  '_updateTerminalCurrentPromptChip',
  `${overlayRefreshSource}
  return _requestTerminalScrollOverlayRefresh;`,
);

function overlayHarness() {
  const held = [];
  const alignCalls = [];
  const chipCalls = [];
  let rafCalls = 0;
  let rafId = 0;
  let onAlign = null;
  const refresh = loadRefresh(
    fn => { rafCalls += 1; held.push(fn); rafId += 1; return rafId; },
    target => { alignCalls.push(target); if (onAlign) onAlign(); },
    id => { chipCalls.push(id); },
  );
  return {
    refresh,
    held,
    alignCalls,
    chipCalls,
    rafCalls: () => rafCalls,
    setOnAlign(fn) { onAlign = fn; },
    // Runs every callback pending when flush() started; a callback that re-schedules
    // leaves its fresh callback in `held`.
    flush() {
      const pending = held.splice(0, held.length);
      for (const fn of pending) fn();
      return pending.length;
    },
  };
}

test('500 scroll requests on one terminal hold exactly one pending rAF callback', () => {
  const h = overlayHarness();
  const writer = {};
  for (let i = 0; i < 500; i += 1) h.refresh('s1', writer, { _id: 's1', seq: i });
  assert.equal(h.held.length, 1, `expected exactly 1 pending rAF callback, held ${h.held.length}`);
});

test('the coalesced frame aligns the LAST requested session and updates the prompt chip once', () => {
  const h = overlayHarness();
  const writer = {};
  let last = null;
  for (let i = 0; i < 500; i += 1) {
    last = { _id: 's1', seq: i };
    h.refresh('s1', writer, last);
  }
  assert.equal(h.alignCalls.length, 0, 'no overlay work before the frame runs');
  assert.equal(h.chipCalls.length, 0, 'no prompt-chip work before the frame runs');
  h.flush();
  assert.equal(h.alignCalls.length, 1, 'the alignment runs exactly once for the coalesced burst');
  assert.equal(h.alignCalls[0], last, 'latest-wins: the frame aligns the session object of the last request');
  assert.deepEqual(h.chipCalls, ['s1'], 'the prompt chip updates once, for the terminal id');
  assert.equal(h.held.length, 0, 'the slot is empty after the frame ran');
  assert.equal(writer._scrollOverlayRaf, 0, 'the slot resets to 0 when the frame runs');
  assert.equal(writer._scrollOverlayTarget, null, 'the target is cleared when the frame runs');
});

test('a scroll that happens inside the running frame schedules a fresh frame', () => {
  const h = overlayHarness();
  const writer = {};
  let reentered = false;
  h.setOnAlign(() => {
    if (reentered) return;
    reentered = true;
    h.refresh('s1', writer, { _id: 's1', seq: 'nested' });
  });
  h.refresh('s1', writer, { _id: 's1', seq: 0 });
  assert.equal(h.held.length, 1);
  h.flush();
  assert.equal(h.held.length, 1, 'the slot is cleared before the work, so a nested scroll queues a new frame');
});

test('the pending slot is per terminal, not page-global', () => {
  const h = overlayHarness();
  const writerA = {};
  const writerB = {};
  h.refresh('a', writerA, { _id: 'a' });
  h.refresh('b', writerB, { _id: 'b' });
  h.refresh('a', writerA, { _id: 'a' });
  assert.equal(h.held.length, 2, 'each terminal owns its own pending callback');
});

test('a missing writer schedules nothing and never throws', () => {
  const h = overlayHarness();
  assert.doesNotThrow(() => h.refresh('s1', null, { _id: 's1' }));
  assert.doesNotThrow(() => h.refresh('s1', undefined, { _id: 's1' }));
  assert.equal(h.rafCalls(), 0, 'no frame is requested without a per-terminal slot to own it');
  assert.equal(h.held.length, 0);
});

test('source contract: no unguarded per-event call site survives and the slot owns the frame', () => {
  assert.equal(html.includes(UNGUARDED_CALL), false,
    'the three unguarded requestAnimationFrame(refreshScrollOverlays) call sites must be gone');
  const guarded = html.split(SLOT_ASSIGNMENT).length - 1;
  assert.equal(guarded, 1, `expected exactly 1 guarded slot assignment, found ${guarded}`);
});
