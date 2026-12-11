'use strict';

// _ensureTerminalRestoreForVisibleView (runtime-13.js) used to
// pass decideTerminalSurfaceResume hardcoded literals (hasLiveSurface: true,
// explicitRecovery: true). Those are now real facts (hasLiveSurface from the
// surface runtime's hasWarm(id); explicitRecovery from opts.explicit === true), which
// changes the visible-attach fallback's policy outcome for a warm-but-not-current or a
// cold surface. This pins the caller-level outcome for the four scenarios the review
// asked for, exercising the actual wiring (not just the pure policy function already
// covered by tests/terminal-surface-resume-policy.test.js).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { decideTerminalSurfaceResume } = require('../public/js/terminal-surface-resume-policy');

const RUNTIME_13_PATH = path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-13.js');
const RUNTIME_13_B_PATH = path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-13-b.js');
const runtime13Source = fs.readFileSync(RUNTIME_13_PATH, 'utf8')
  + fs.readFileSync(RUNTIME_13_B_PATH, 'utf8');

function functionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  const brace = source.indexOf('{', start);
  let depth = 0;
  for (let index = brace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

const ENSURE_RESTORE_SOURCE = functionSource(runtime13Source, '_ensureTerminalRestoreForVisibleView');

function runEnsureRestore({ hasWarm, stateSyncCurrent, bootstrapRequired, explicit }) {
  const calls = { keyframe: [], bootstrap: [] };
  const s = {
    term: {},
    meta: {},
    _exited: false,
    _stateSyncSequenceSocketGeneration: stateSyncCurrent ? 1 : 2,
    writer: {},
  };
  const context = {
    state: {
      sessions: new Map([['sid', s]]),
      activeTab: 'sid',
      splitRoot: null,
      _socketGeneration: 1,
    },
    isSessionVisibleInSplit() { return false; },
    window: { TerminalSurfaceResumePolicy: { decideTerminalSurfaceResume } },
    _getSessionSurfaceRuntime() { return { hasWarm: () => hasWarm }; },
    _terminalBootstrapRequired() { return bootstrapRequired; },
    _requestStateSyncKeyframe(id, opts) { calls.keyframe.push([id, opts]); return 'keyframe-result'; },
    _requestTerminalBootstrap(session, id) { calls.bootstrap.push([session, id]); return 'bootstrap-result'; },
    _terminalUserScrollHoldActive() { return true; },
    _sendTerminalResizeIfChanged() {},
    _sendTerminalRestoreRequest() {},
  };
  // eslint-disable-next-line no-new-func
  const fn = new Function('context', `with (context) { return (${ENSURE_RESTORE_SOURCE}); }`)(context);
  const result = fn('sid', explicit === undefined ? undefined : { explicit });
  return { result, calls };
}

test('warm surface + state-sync current -> none (no side effect)', () => {
  const { result, calls } = runEnsureRestore({ hasWarm: true, stateSyncCurrent: true, bootstrapRequired: false });
  assert.equal(result, true);
  assert.deepEqual(calls.keyframe, []);
  assert.deepEqual(calls.bootstrap, []);
});

test('warm surface + state-sync NOT current -> keyframe (self-repairs a stale warm pane)', () => {
  const { result, calls } = runEnsureRestore({ hasWarm: true, stateSyncCurrent: false, bootstrapRequired: false });
  assert.equal(result, 'keyframe-result');
  assert.equal(calls.keyframe.length, 1);
  assert.equal(calls.keyframe[0][0], 'sid');
  assert.deepEqual(calls.bootstrap, []);
});

test('not-warm surface + bootstrapRequired -> bootstrap', () => {
  const { result, calls } = runEnsureRestore({ hasWarm: false, stateSyncCurrent: false, bootstrapRequired: true });
  assert.equal(result, 'bootstrap-result');
  assert.equal(calls.bootstrap.length, 1);
  assert.equal(calls.bootstrap[0][1], 'sid');
  assert.deepEqual(calls.keyframe, []);
});

test('not-warm surface + bootstrap NOT required -> none (no side effect)', () => {
  const { result, calls } = runEnsureRestore({ hasWarm: false, stateSyncCurrent: false, bootstrapRequired: false });
  assert.equal(result, true);
  assert.deepEqual(calls.keyframe, []);
  assert.deepEqual(calls.bootstrap, []);
});

test('explicit:true on a warm surface still resolves through the policy, not a hardcoded true', () => {
  // This call site used to hardcode explicitRecovery:true unconditionally, so a
  // warm+current surface would ever only reach 'keyframe' (hasLiveSurface&&explicitRecovery
  // is checked before hasLiveSurface&&stateSyncCurrent). Confirm the opt-in path still
  // works for a caller that legitimately passes { explicit: true }.
  const { result, calls } = runEnsureRestore({
    hasWarm: true, stateSyncCurrent: true, bootstrapRequired: false, explicit: true,
  });
  assert.equal(result, 'keyframe-result');
  assert.equal(calls.keyframe.length, 1);
});

test('the sole current caller (index.html visible-attach fallback) never passes opts.explicit', () => {
  const indexHtmlPath = path.join(__dirname, '..', 'public', 'index.html');
  const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
  const callSites = [...indexHtml.matchAll(/_ensureTerminalRestoreForVisibleView\(([^)]*)\)/g)];
  assert.equal(callSites.length, 1, 'expected exactly one caller in index.html — update this test if a new caller is added deliberately');
  assert.doesNotMatch(callSites[0][1], /explicit/,
    'the visible-attach fallback is not a user-initiated recovery action; it must not pass { explicit: true }');
});

// A parked (deferred-PTY) session was selected while its
// conversation view was active (selection-time bootstrap correctly deferred), then the user switched
// Conv -> Term. setSessionView routed through _ensureTerminalRestoreForVisibleView, which fed the
// policy `bootstrapRequired: _terminalBootstrapRequired(s, { hasReusableHotTerminal: true })` -- a
// literal, not a fact. The REAL gate returns false for hasReusableHotTerminal === true, so the policy
// could never choose 'bootstrap' and fell to 'keyframe', which the headless worker answers without
// ever starting the deferred restore. The pane stayed black; the server saw no bootstrap/attach.
const INDEX_PATH = path.join(__dirname, '..', 'public', 'index.html');
const BOOTSTRAP_REQUIRED_SOURCE = functionSource(fs.readFileSync(INDEX_PATH, 'utf8'), '_terminalBootstrapRequired');

function runEnsureRestoreWithRealGate(session) {
  const calls = { keyframe: [], bootstrap: [] };
  const realGate = new Function(`return (${BOOTSTRAP_REQUIRED_SOURCE});`)();
  const context = {
    state: { sessions: new Map([['sid', session]]), activeTab: 'sid', splitRoot: null, _socketGeneration: 7 },
    isSessionVisibleInSplit() { return false; },
    window: { TerminalSurfaceResumePolicy: { decideTerminalSurfaceResume } },
    _getSessionSurfaceRuntime() { return { hasWarm: () => true }; },
    _terminalBootstrapRequired: realGate,
    _requestStateSyncKeyframe(id, opts) { calls.keyframe.push([id, opts]); return 'keyframe-result'; },
    _requestTerminalBootstrap(s, id) { calls.bootstrap.push([s, id]); return 'bootstrap-result'; },
    _terminalUserScrollHoldActive() { return true; },
    _sendTerminalResizeIfChanged() {},
    _sendTerminalRestoreRequest() {},
  };
  const fn = new Function('context', `with (context) { return (${ENSURE_RESTORE_SOURCE}); }`)(context);
  return { result: fn('sid', { reason: 'switch-to-terminal-view' }), calls };
}

test('switch-to-terminal-view on a parked session with no route proof -> bootstrap, never keyframe', () => {
  const parked = {
    term: {}, meta: {}, writer: {}, _exited: false,
    needsAttach: true,                       // the deferred selection left the cold marker set
    _terminalBootstrapPending: false,
    _stateSyncSequenceSocketGeneration: 0,   // no state-sync route on this socket generation
    _terminalRouteBootstrapSocketGeneration: 0,
    _stateSyncLastReceivedSeq: 0,
  };
  const { result, calls } = runEnsureRestoreWithRealGate(parked);
  assert.equal(result, 'bootstrap-result');
  assert.equal(calls.bootstrap.length, 1);
  assert.deepEqual(calls.keyframe, []);
});

test('switch-to-terminal-view on a warm session WITH route proof and cold marker -> none (state-sync current), not a cold bootstrap', () => {
  const warm = {
    term: {}, meta: {}, writer: {}, _exited: false,
    needsAttach: true,
    _terminalBootstrapPending: false,
    _stateSyncSequenceSocketGeneration: 7,
    _terminalRouteBootstrapSocketGeneration: 7,
    _stateSyncLastReceivedSeq: 42,
  };
  const { result, calls } = runEnsureRestoreWithRealGate(warm);
  assert.equal(result, true);              // route proof + state-sync current -> 'none'
  assert.deepEqual(calls.bootstrap, []);
  assert.deepEqual(calls.keyframe, []);
});
