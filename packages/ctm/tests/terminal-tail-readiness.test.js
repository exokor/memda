'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  deriveTerminalTailReadiness,
  terminalTailPresentation,
} = require('../public/js/terminal-tail-readiness');

function input(overrides = {}) {
  return {
    activationPhase: 'ready', currentGeometryTuple: true,
    localViewportY: 100, localBaseY: 100, pendingWrites: 0,
    sourceHwm: 12, receivedHwm: 12, appliedHwm: 12, paintedHwm: 12,
    applyGap: false, catchupInFlight: false, degraded: false, retryAllowed: false,
    ...overrides,
  };
}

test('tail truth separates local scrollback from source-to-paint freshness', () => {
  assert.deepEqual(deriveTerminalTailReadiness(input({ localViewportY: 90 })), {
    state: 'local-scrollback', localRowsBehind: 10,
  });
  assert.deepEqual(deriveTerminalTailReadiness(input({ sourceHwm: 15, receivedHwm: 12 })), {
    state: 'syncing', reason: 'receive-lag', sourceLag: 3,
  });
  assert.deepEqual(deriveTerminalTailReadiness(input({ sourceHwm: 15, receivedHwm: 15, appliedHwm: 13 })), {
    state: 'syncing', reason: 'apply-lag', sourceLag: 2,
  });
  assert.deepEqual(deriveTerminalTailReadiness(input({ sourceHwm: 15, receivedHwm: 15, appliedHwm: 15, paintedHwm: 14 })), {
    state: 'syncing', reason: 'paint-lag', sourceLag: 1,
  });
  assert.deepEqual(deriveTerminalTailReadiness(input({
    sourceHwm: 12, receivedHwm: 13, appliedHwm: 12, paintedHwm: 12,
  })), {
    state: 'syncing', reason: 'apply-lag', sourceLag: 1,
  }, 'a received frame must stay syncing even when the last server heartbeat is older');
  assert.deepEqual(deriveTerminalTailReadiness(input({
    sourceHwm: 12, receivedHwm: 13, appliedHwm: 13, paintedHwm: 12,
  })), {
    state: 'syncing', reason: 'paint-lag', sourceLag: 1,
  }, 'an applied frame must stay syncing until that exact frame is painted');
  assert.deepEqual(deriveTerminalTailReadiness(input()), { state: 'at-latest' });
});

test('tail presentation is truthful, accessible, and hides syncing/degraded chips', () => {
  assert.deepEqual(terminalTailPresentation({ state: 'local-scrollback', localRowsBehind: 4 }), {
    visible: true, disabled: false, label: 'Jump to bottom', action: 'scroll-local',
    title: 'Show the newest output already loaded in this terminal.',
  });
  const hidden = { visible: false, disabled: true, label: '', action: 'none', title: '' };
  assert.deepEqual(terminalTailPresentation({ state: 'syncing', reason: 'apply-lag', sourceLag: 12 }), hidden);
  assert.deepEqual(
    terminalTailPresentation({ state: 'degraded', reason: 'catchup-timeout', retryAllowed: true }),
    hidden,
  );
  assert.equal(terminalTailPresentation({ state: 'at-latest' }).visible, false);
});

test('activation, tuple, pending writes, and apply gaps block latest truth', () => {
  assert.equal(deriveTerminalTailReadiness(input({ activationPhase: 'applying' })).state, 'syncing');
  assert.equal(deriveTerminalTailReadiness(input({ currentGeometryTuple: false })).reason, 'geometry-stale');
  assert.equal(deriveTerminalTailReadiness(input({ pendingWrites: 2 })).reason, 'pending-writes');
  assert.equal(deriveTerminalTailReadiness(input({ applyGap: true })).reason, 'apply-gap');
  assert.deepEqual(deriveTerminalTailReadiness(input({ degraded: true, retryAllowed: true })), {
    state: 'degraded', reason: 'catchup-timeout', retryAllowed: true,
  });
});

test('every syncing cause presents as a hidden, disabled, no-op chip', () => {
  const reasons = [
    'geometry-stale', 'activation-pending', 'pending-writes', 'apply-gap',
    'receive-lag', 'apply-lag', 'paint-lag', 'catchup-in-flight', 'invalid-input',
  ];
  for (const reason of reasons) {
    const presentation = terminalTailPresentation({ state: 'syncing', reason, sourceLag: 3 });
    assert.equal(presentation.visible, false, reason);
    assert.equal(presentation.disabled, true, reason);
    assert.equal(presentation.action, 'none', reason);
    assert.equal(presentation.label, '', reason);
  }
});

test('no reachable presentation ever exposes a retry affordance', () => {
  const states = [
    { state: 'at-latest' },
    { state: 'local-scrollback', localRowsBehind: 4 },
    { state: 'syncing', reason: 'apply-lag', sourceLag: 3 },
    { state: 'syncing', reason: 'invalid-input', sourceLag: 0 },
    { state: 'degraded', reason: 'catchup-timeout', retryAllowed: false },
    { state: 'degraded', reason: 'catchup-timeout', retryAllowed: true },
  ];
  for (const readiness of states) {
    const presentation = terminalTailPresentation(readiness);
    assert.notEqual(presentation.label, 'Retry latest output', JSON.stringify(readiness));
    assert.notEqual(presentation.action, 'retry-catchup', JSON.stringify(readiness));
  }
});

test('local scrollback remains an enabled local action while source catch-up is pending', () => {
  assert.deepEqual(deriveTerminalTailReadiness(input({
    localViewportY: 80, sourceHwm: 20, receivedHwm: 12, appliedHwm: 12, paintedHwm: 12,
  })), { state: 'local-scrollback', localRowsBehind: 20 });
});

test('malformed counters fail closed instead of manufacturing latest truth', () => {
  for (const value of [NaN, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const readiness = deriveTerminalTailReadiness({
      ...input(),
      sourceHwm: value,
    });
    assert.deepEqual(readiness, { state: 'syncing', reason: 'invalid-input', sourceLag: 0 });
    assert.equal(terminalTailPresentation(readiness).visible, false);
  }
});

// =============================================================================================
// An attribute-only highlight move must reach the phone as a frame: the server tail
// flush keys a screen-only frame on `_screenChangeKey`, which must fold the screen's `validator`
// -- the SAME value the phone echoes back as `seen_validator`
// (`public/m/prompt-card.js` `onTailFrame`: `state.baselineValidator = String(screen.validator)`).
// A menu row that moves ONLY by SGR attributes (inverse video) leaves the mirror TEXT and the
// caret identical, so `fingerprint` + `cursor` alone cannot see it; the server's own validator
// can (`lib/terminal-screen-wire.js` `screenValidator` folds the menu's selected row). Without the
// fold the phone's `seen_validator` goes stale and its next input is refused `screen_changed`
// (`lib/api/remote-screen-input.js` step 5d) with no frame to recover from.
//
// An emit-path harness for `_screenChangeKey` also lives in tests/screen-keys.test.js and
// tests/queue-autosend-truth.test.js (the latter already at its 1500-line cap); the cases below
// keep their own copy of the minimal tail surface so this file owns the screen-frame emit path
// for the phone.
// =============================================================================================
const terminalTail = require('../server/parts/28-terminal-tail');
const serverS = require('../server/state');
const wsOutbound = require('../server/parts/01-ws-outbound');
const getHeadless = require('../server/parts/08-get-headless');
const screenWire = require('../lib/terminal-screen-wire');
const { waitFor } = require('../../../tools/wait-for');

const TAIL_ROWS = [{ text: 'tail line', wrapped: false, dim: false }];

// A three-row option block whose SELECTED row differs only by its SGR attributes: identical row
// text, identical cursor, identical `fingerprint` -- exactly the highlight move the mirror's
// text-only fingerprint cannot see. attrs 16 = inverse video, 0 = default.
function menuSnapshot(selectedRow) {
  const rows = ['claude-fake-opus-4', 'claude-fake-sonnet-4', 'claude-fake-haiku-4'];
  return {
    cols: 40, rows: 3, buffer: 'normal',
    cursor: { x: 0, y: 0, visible: true },
    modes: { bracketedPaste: false, appCursor: false },
    lines: rows.map((text, i) => [[text, i === selectedRow ? 16 : 0, null, null]]),
    wrapped: [false, false, false], oscLinks: [],
    fingerprint: 'fp-menu', // text-only by construction: EQUAL across both highlight positions
  };
}

// The same minimal tail surface screen-keys.test.js's own block installs: the per-session
// maps, the frame sink and the three headless reads `_flushTerminalTail` makes.
function tailHarness(screenSnapshot) {
  serverS.sessions = new Map();
  serverS._terminalTailSubscribers = new Map();
  serverS._terminalTailState = new Map();
  serverS._terminalTailScreenSockets = undefined;
  serverS.buildTailExtras = require('../lib/terminal-tail-payload').buildTailExtras;
  serverS.TERMINAL_TAIL_MAX_CHARS = 14 * 1024;
  serverS.WS_SEND_BUFFER_HIGH_WATER_BYTES = 1024 * 1024;
  serverS.ADMISSION_RESULTS = { SENT: 'sent', DROPPED: 'dropped' };
  serverS.approvalHook = { questionFormFor: () => null };
  serverS._stripAnsiMemo = new Map();
  serverS.stripTerminalReplies = (value) => String(value == null ? '' : value);
  serverS.sessions.set('sess-tail', { cmd: 'bash', type: 'pty', _providerId: 'shell' });

  const frames = [];
  wsOutbound._wsSend = (ws, payload) => {
    frames.push({ ws, payload });
    return serverS.ADMISSION_RESULTS.SENT;
  };
  getHeadless._getHeadlessRows = async () => TAIL_ROWS;
  getHeadless._getHeadlessText = async () => 'tail line';
  getHeadless._getHeadlessScreen = async () => screenSnapshot;
  return frames;
}

// `_subscribeTerminalTail` floats its init chain (`void …then(…)`), so the tests wait on the
// CONDITION they need rather than on a sleep (tools/test-timing-lint.js TM-1).
const tailSocket = () => ({ readyState: 1, bufferedAmount: 0 });
const waitForFrames = (frames, ws, count, label) =>
  waitFor(() => frames.filter((f) => f.ws === ws).length >= count, { label });
// The validator the wire ships for that snapshot -- read from the real transform, never hard-coded.
const menuValidator = (selectedRow) => screenWire.buildScreenWire(menuSnapshot(selectedRow), {}).validator;
const screenFramesFor = (frames, ws) => frames.filter((f) => f.ws === ws && f.payload && f.payload.screen);

test('the menu snapshot carries a prompt validator that moves with the highlighted row', () => {
  const first = menuValidator(0);
  const second = menuValidator(1);
  assert.match(first, /^prompt:/, 'a three-row block with one styled row is a prompt-class validator');
  assert.notEqual(first, second, 'the highlighted row is part of the validator');
  assert.equal(menuValidator(0), first, 'the same screen yields the SAME validator (no per-read churn)');
});

test('an attribute-only highlight move emits a screen frame to an opted-in socket, and only to it', async () => {
  const frames = tailHarness(menuSnapshot(0));
  const plain = tailSocket();
  const withScreen = tailSocket();
  terminalTail._subscribeTerminalTail(plain, 'sess-tail');
  terminalTail._subscribeTerminalTail(withScreen, 'sess-tail', { screen: true });
  await waitForFrames(frames, plain, 2, 'the plain socket\'s init frames');
  await waitForFrames(frames, withScreen, 2, 'the opted-in socket\'s init frames');

  const initScreen = screenFramesFor(frames, withScreen).pop();
  assert.equal(initScreen.payload.screen.validator, menuValidator(0),
    'the opted-in socket first sees the row-0 highlight');
  const plainCountBefore = frames.filter((f) => f.ws === plain).length;
  const screenCountBefore = screenFramesFor(frames, withScreen).length;

  // The highlight moves to row 1. SAME text, SAME cursor, SAME fingerprint -- only the SGR
  // attributes differ, so nothing but the validator (and the key that now folds it) can see it.
  getHeadless._getHeadlessScreen = async () => menuSnapshot(1);
  await terminalTail._flushTerminalTail('sess-tail', 'output');

  const afterMove = screenFramesFor(frames, withScreen);
  assert.equal(afterMove.length, screenCountBefore + 1,
    'the attribute-only highlight move produced exactly ONE screen frame');
  const moved = afterMove[afterMove.length - 1].payload;
  assert.equal(moved.screen.validator, menuValidator(1), 'the frame carries the NEW validator');
  assert.notEqual(moved.screen.validator, initScreen.payload.screen.validator);
  assert.equal(frames.filter((f) => f.ws === plain).length, plainCountBefore,
    'the plain socket received NO frame for a change it cannot render');

  // An UNCHANGED screen keeps the same key, so a second flush adds no frame (no per-tick churn).
  await terminalTail._flushTerminalTail('sess-tail', 'output');
  assert.equal(screenFramesFor(frames, withScreen).length, screenCountBefore + 1,
    'an unchanged screen adds no frame: the validator is stable');
  assert.equal(frames.filter((f) => f.ws === plain).length, plainCountBefore,
    'the plain socket is still untouched by screen-only flushes');
});
