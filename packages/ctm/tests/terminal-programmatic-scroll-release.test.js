'use strict';

// The two count-sensitive programmatic-scroll release sites share ONE pending two-frame slot per
// owner, but
// every call still releases exactly one unit of `_programmaticScrollDepth`. A plain latest-wins slot
// would leave the depth one short forever and pin the terminal in "programmatic scroll" mode.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { extractFunctionSource } = require('./helpers/source-slice');

const ROOT = path.join(__dirname, '..');
const RUNTIME_SRC = fs.readFileSync(path.join(ROOT, 'public/js/terminal/runtime-17.js'), 'utf8');
const FRAME_SLOT_SRC = fs.readFileSync(path.join(ROOT, 'public/js/core/frame-slot.js'), 'utf8');

const WITH_SCROLL = extractFunctionSource(RUNTIME_SRC, '_withProgrammaticTerminalScroll', { kind: 'function' }).text;
const COMPACT = extractFunctionSource(RUNTIME_SRC, '_compactCodexInternalBlankGap', { kind: 'function' }).text;

// Both functions are evaluated next to core/frame-slot.js with every collaborator injected.
const load = new Function(
  'requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'deps',
  `${FRAME_SLOT_SRC}
  const { _markTerminalProgrammaticScroll, _codexSyntheticMaintenanceBlocked, _codexNativeComposerInputActive,
    _activeTerminalHasFocus, _terminalInputDraftHasContent, _codexSubmittedPromptSettleActive,
    _terminalViewportHasCodexBusyStatus, _terminalWriteOrSyncActive, _findCodexInternalBlankGap,
    _terminalWriteTracked } = deps;
  const CODEX_BUSY_GAP_SETTLE_MS = 0;
  ${WITH_SCROLL}
  ${COMPACT}
  return { _withProgrammaticTerminalScroll, _compactCodexInternalBlankGap };`,
);

function makeHeldRaf() {
  const held = [];
  let id = 0;
  return {
    held,
    request: (fn) => { held.push(fn); return (id += 1); },
    flush() {
      const batch = held.splice(0, held.length);
      for (const fn of batch) fn();
      return batch.length;
    },
  };
}

function build() {
  const raf = makeHeldRaf();
  const timers = [];
  const deps = {
    _markTerminalProgrammaticScroll: () => {},
    _codexSyntheticMaintenanceBlocked: () => false,
    _codexNativeComposerInputActive: () => false,
    _activeTerminalHasFocus: () => false,
    _terminalInputDraftHasContent: () => false,
    _codexSubmittedPromptSettleActive: () => false,
    _terminalViewportHasCodexBusyStatus: () => false,
    _terminalWriteOrSyncActive: () => false,
    _findCodexInternalBlankGap: () => ({ startAbs: 1, deleteRows: 1 }),
    _terminalWriteTracked: (s, seq, reason, cb) => cb(),
  };
  const fns = load(raf.request, () => {}, (fn) => { timers.push(fn); return timers.length; }, deps);
  return { raf, timers, fns };
}

test('five _withProgrammaticTerminalScroll calls hold ONE two-frame slot and release all five', () => {
  const { raf, fns } = build();
  const s = { writer: {} };
  for (let i = 0; i < 5; i += 1) fns._withProgrammaticTerminalScroll(s, () => {}, 'test');
  assert.equal(s.writer._programmaticScrollDepth, 5);
  assert.equal(raf.held.length, 1, 'exactly one held outer callback');
  raf.flush();
  assert.equal(raf.held.length, 1, 'the inner frame is held');
  assert.equal(s.writer._programmaticScrollDepth, 5, 'nothing released after the first frame');
  raf.flush();
  assert.equal(s.writer._programmaticScrollDepth, 0, 'depth is back to 0, not 4');
  fns._withProgrammaticTerminalScroll(s, () => {}, 'test');
  assert.equal(s.writer._programmaticScrollDepth, 1);
  raf.flush(); raf.flush();
  assert.equal(s.writer._programmaticScrollDepth, 0);
});

test('a release the 50 ms timer already ran is not released twice by the slot', () => {
  const { raf, timers, fns } = build();
  const s = { writer: {} };
  fns._withProgrammaticTerminalScroll(s, () => {}, 'a');
  fns._withProgrammaticTerminalScroll(s, () => {}, 'b');
  timers.shift()();                       // call "a" released by its timer
  assert.equal(s.writer._programmaticScrollDepth, 1);
  raf.flush(); raf.flush();
  assert.equal(s.writer._programmaticScrollDepth, 0, 'b released once, a not again');
  fns._withProgrammaticTerminalScroll(s, () => {}, 'c');
  timers.splice(0).forEach((fn) => fn());
  raf.flush(); raf.flush();
  assert.equal(s.writer._programmaticScrollDepth, 0, 'never negative, never stuck');
});

test('the slot is per writer', () => {
  const { raf, fns } = build();
  const a = { writer: {} };
  const b = { writer: {} };
  fns._withProgrammaticTerminalScroll(a, () => {}, 'x');
  fns._withProgrammaticTerminalScroll(b, () => {}, 'x');
  fns._withProgrammaticTerminalScroll(a, () => {}, 'x');
  assert.equal(raf.held.length, 2);
  raf.flush(); raf.flush();
  assert.equal(a.writer._programmaticScrollDepth, 0);
  assert.equal(b.writer._programmaticScrollDepth, 0);
});

test('repeated _compactCodexInternalBlankGap finishes share one slot and release every depth unit', () => {
  const { raf, fns } = build();
  const s = {
    term: { buffer: { active: { baseY: 0, cursorY: 0, cursorX: 0 } } },
    writer: {},
  };
  for (let i = 0; i < 3; i += 1) {
    assert.equal(fns._compactCodexInternalBlankGap(s, null), true);
  }
  assert.equal(s.writer._programmaticScrollDepth, 3);
  assert.equal(s._codexBlankGapPendingReleases, 3);
  assert.equal(raf.held.length, 1, 'exactly one held outer callback');
  raf.flush(); raf.flush();
  assert.equal(s.writer._programmaticScrollDepth, 0, 'depth is back to 0, not 2');
  assert.equal(s._codexBlankGapPendingReleases, 0);
  fns._compactCodexInternalBlankGap(s, null);
  assert.equal(s.writer._programmaticScrollDepth, 1);
  raf.flush(); raf.flush();
  assert.equal(s.writer._programmaticScrollDepth, 0);
});
