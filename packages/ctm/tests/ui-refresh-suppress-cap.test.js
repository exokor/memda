'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { shouldRecordProviderBusyStatusEvidence } = require('../lib/terminal-activity-evidence');
const { createSuppressionReplay } = require('../lib/ui-refresh-suppression-replay');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/")
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/");

function suppressionSource() {
  const start = server.indexOf('const CTM_UI_REFRESH_ACTIVITY_SUPPRESS_MS');
  const end = server.indexOf('const NON_BLOCKING_WAITING_INPUT_STALE_MS', start);
  assert.ok(start >= 0 && end > start, 'suppression state machine source must be present');
  return server.slice(start, end);
}

function loadSuppression(env = {}) {
  let now = 0;
  const diagnostics = [];
  const context = {
    process: { env },
    Date: { now: () => now },
    recordSessionDiagnostic(id, event, details) { diagnostics.push({ id, event, details }); },
  };
  vm.runInNewContext(
    suppressionSource()
      + '\nthis.mark = _markCtmUiRefreshActivitySuppression;'
      + '\nthis.suppress = _suppressCtmUiRefreshActivity;',
    context,
  );
  return {
    mark: context.mark,
    suppress: context.suppress,
    diagnostics,
    setNow(value) { now = value; },
  };
}

test('continuous two-second rearms are capped, cool down, and start a new bounded stretch', () => {
  const clock = loadSuppression();
  const session = { id: 'e14' };
  const verdicts = [];
  for (let now = 0; now <= 60_000; now += 2_000) {
    clock.setNow(now);
    clock.mark(session, now % 4_000 ? 'resize' : 'reflow');
    verdicts.push([now, clock.suppress(session)]);
  }

  assert.deepEqual(verdicts.slice(0, 8).map(([, value]) => value),
    [true, true, true, true, true, true, true, true]);
  assert.equal(verdicts.find(([now]) => now === 16_000)[1], false);
  assert.equal(verdicts.find(([now]) => now === 18_000)[1], false);
  assert.equal(verdicts.find(([now]) => now === 20_000)[1], false);
  assert.equal(verdicts.find(([now]) => now === 22_000)[1], true,
    'the first arm after the five-second unsuppressed cooldown starts a new stretch');
  assert.ok(clock.diagnostics.length >= 2, 'each capped stretch emits one diagnostic');
  assert.ok(clock.diagnostics.every((row) => row.event === 'ui-refresh-suppress-capped'));
});

test('a single legitimate arm keeps the existing seven-second window', () => {
  const clock = loadSuppression();
  const session = { id: 'single' };
  clock.setNow(1000);
  clock.mark(session, 'activation');
  clock.setNow(7999);
  assert.equal(clock.suppress(session), true);
  clock.setNow(8000);
  assert.equal(clock.suppress(session), false);
});

test('kill switch preserves the legacy indefinitely rearmable deadline', () => {
  const clock = loadSuppression({ CTM_UI_REFRESH_SUPPRESS_CAP: '0' });
  const session = { id: 'legacy' };
  for (let now = 0; now <= 60_000; now += 2_000) {
    clock.setNow(now);
    clock.mark(session, 'resize');
    assert.equal(clock.suppress(session), true);
  }
  assert.equal(clock.diagnostics.length, 0);
});

test('resize suppression is armed only after primary-viewer arbitration', () => {
  const start = server.indexOf('function handleResize(ws, msg)');
  const end = server.indexOf('// Reconcile:', start);
  const body = server.slice(start, end);
  const arm = body.indexOf("_markCtmUiRefreshActivitySuppression(session, 'resize')");
  const primary = body.indexOf('const isPrimary =');
  const branch = body.indexOf('if (isPrimary)', primary);
  assert.ok(primary >= 0 && branch > primary && arm > branch,
    'secondary-viewer resize must return to snapshot handling without arming suppression');
});

// The suppression window has no consumer other than the mark/check
// pair — nothing re-evaluated what it swallowed when it closed. The fix extracted the
// two replay behaviors into lib/ui-refresh-suppression-replay.js's `createSuppressionReplay`
// factory; these tests drive that MODULE directly (behavior, not source presence) with a
// controllable clock (a `now` injector + manual timer capture — no real waits, no VM slicing).

function makeClock(startAt = 0) {
  let current = startAt;
  const timers = new Map();
  let nextId = 1;
  return {
    now: () => current,
    setTimeout(fn, delay) {
      const id = nextId++;
      timers.set(id, { fn, at: current + Math.max(0, Number(delay) || 0) });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    // Advance the clock to `at` and fire every timer due by then (id order).
    // Returns each fired fn's return value so async (busy-replay) handlers
    // can be awaited by the caller.
    advanceTo(at) {
      current = at;
      const due = [...timers.entries()].filter(([, t]) => t.at <= current);
      const fired = [];
      for (const [id, t] of due) { timers.delete(id); fired.push(t.fn()); }
      return fired;
    },
  };
}

function loadPromptReplay({ suppressedAtReplay = false, restoreSuppressed = false } = {}) {
  const clock = makeClock();
  const calls = { checkIdleNotify: [], diagnostics: [] };
  const sessions = new Map();
  const idleNotifyState = new Map();
  const savedSetTimeout = global.setTimeout;
  const savedClearTimeout = global.clearTimeout;
  global.setTimeout = clock.setTimeout;
  global.clearTimeout = clock.clearTimeout;
  const replay = createSuppressionReplay({
    getSession: (sessionId) => sessions.get(sessionId),
    idleNotifyState,
    checkIdleNotify: (...args) => calls.checkIdleNotify.push(args),
    suppressUiRefreshActivity: () => suppressedAtReplay,
    restoreActivitySuppressed: () => restoreSuppressed,
    recordSessionDiagnostic: (id, event, details) => calls.diagnostics.push({ id, event, details }),
    now: clock.now,
  });
  return {
    clock, sessions, idleNotifyState, calls, arm: replay.armPromptReplay,
    restore() { global.setTimeout = savedSetTimeout; global.clearTimeout = savedClearTimeout; },
  };
}

test('a prompt swallowed by the suppression window arms no immediate detection but replays once at window end', () => {
  const { clock, sessions, idleNotifyState, calls, arm, restore } = loadPromptReplay();
  try {
    const session = { id: 's1', _ctmUiRefreshActivitySuppressUntil: 40 };
    sessions.set('s1', session);
    const st = { suppressedFresh: '', suppressReplayTimer: null, freshBuf: '', _lastCheck: 123 };
    idleNotifyState.set('s1', st);

    arm('s1', session, st, 'Which option? 1) A 2) B');
    assert.equal(calls.checkIdleNotify.length, 0, 'no detection pass fires immediately');

    clock.advanceTo(89); // deadline (40) + 50ms fudge - 1: not due yet
    assert.equal(calls.checkIdleNotify.length, 0);

    clock.advanceTo(90); // deadline + 50ms exactly
    assert.equal(calls.checkIdleNotify.length, 1, 'the replay runs the SAME detection path once');
    assert.deepEqual(calls.checkIdleNotify[0], ['s1', session, '']);
    assert.equal(calls.diagnostics.length, 1);
    assert.equal(calls.diagnostics[0].event, 'ui-refresh-suppressed-replay');
    assert.ok(st.freshBuf.includes('Which option?'), 'the swallowed text is replayed into freshBuf');
    assert.equal(st.suppressedFresh, '', 'the shelf is cleared after replay');
    assert.equal(st._lastCheck, 0, 'the throttle is reset so the replay is actually processed');
  } finally { restore(); }
});

test('a replay that lands while still suppressed (re-armed window) replays nothing', () => {
  const { clock, sessions, idleNotifyState, calls, arm, restore } = loadPromptReplay({ suppressedAtReplay: true });
  try {
    const session = { id: 's2', _ctmUiRefreshActivitySuppressUntil: 30 };
    sessions.set('s2', session);
    const st = { suppressedFresh: '', suppressReplayTimer: null, freshBuf: '', _lastCheck: 0 };
    idleNotifyState.set('s2', st);

    arm('s2', session, st, 'some swallowed text');
    clock.advanceTo(80);

    assert.equal(calls.checkIdleNotify.length, 0, 'still-suppressed at the deadline replays nothing');
    assert.equal(calls.diagnostics.length, 0);
  } finally { restore(); }
});

test('a replay whose session/state-row identity changed before the deadline replays nothing', () => {
  const { clock, sessions, idleNotifyState, calls, arm, restore } = loadPromptReplay();
  try {
    const session = { id: 's3', _ctmUiRefreshActivitySuppressUntil: 20 };
    sessions.set('s3', session);
    const st = { suppressedFresh: '', suppressReplayTimer: null, freshBuf: '', _lastCheck: 0 };
    idleNotifyState.set('s3', st);

    arm('s3', session, st, 'stale text');
    idleNotifyState.set('s3', { suppressedFresh: '', suppressReplayTimer: null, freshBuf: '', _lastCheck: 0 }); // replaced (e.g. cleanIdleNotify)
    clock.advanceTo(80);

    assert.equal(calls.checkIdleNotify.length, 0, 'a replaced state row is not this replay\'s to act on');
    assert.equal(calls.diagnostics.length, 0);
  } finally { restore(); }
});

test('pty-window-end is a source shouldRecordProviderBusyStatusEvidence accepts', () => {
  assert.equal(shouldRecordProviderBusyStatusEvidence('pty-window-end'), true);
  assert.equal(shouldRecordProviderBusyStatusEvidence('pty-ui-refresh'), false);
});

// The busy-status replay (`armBusyReplay`, promoting from a live-screen
// re-read at window end) is deleted — it re-promoted a stale busy status (see the module's header).
// This guards the principle: the factory must never grow that export back.
test('createSuppressionReplay exposes no armBusyReplay', () => {
  const replay = createSuppressionReplay({
    getSession: () => undefined,
    idleNotifyState: new Map(),
    checkIdleNotify: () => {},
    suppressUiRefreshActivity: () => false,
    restoreActivitySuppressed: () => false,
    recordSessionDiagnostic: () => {},
  });
  assert.equal(replay.armBusyReplay, undefined, 'a busy-status screen-content replay must not come back');
  assert.deepEqual(Object.keys(replay), ['armPromptReplay']);
});

test('storm abuse: suppression never starves more than the cap in one stretch', () => {
  const clock = loadSuppression();
  const session = { id: 'storm' };
  let longest = 0;
  let current = 0;
  for (let now = 0; now < 120_000; now += 1_000) {
    clock.setNow(now);
    if (now % 2_000 === 0) clock.mark(session, 'resize');
    if (clock.suppress(session)) {
      current += 1_000;
      longest = Math.max(longest, current);
    } else {
      current = 0;
    }
  }
  assert.ok(longest <= 15_000, `longest continuously suppressed stretch was ${longest}ms`);
});
