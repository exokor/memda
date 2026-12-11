'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

// Coverage for the deferred outgoing-terminal-capture scheduler
// (_scheduleOutgoingTerminalCapture) and the deferred hot-cache eviction scheduler
// (_scheduleTerminalHotCacheEviction). Both move an expensive click-tick operation
// (whole-buffer scrollback capture, and capture+dispose) to the next
// requestAnimationFrame -> requestIdleCallback slot after paint.
//
// Client code lives in public/index.html and cannot be require()'d under Node — this
// follows the sliceFn + vm.runInNewContext technique used by
// tests/codex-latest-prompt-affordance.test.js to extract and run the real function
// bodies with the browser globals (rAF/rIC/window/state) stubbed out and manually
// flushable, so a test can assert "nothing ran synchronously" vs "ran after flush".

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const html = readDashboardClientSource(path.join(__dirname, '..'));


const SCHEDULER_SOURCE = [
  extractFunctionSource(html, '_deferOutgoingCaptureEnabled', { kind: 'function' }).text,
  extractFunctionSource(html, '_runOnNextIdleAfterPaint', { kind: 'function' }).text,
  extractFunctionSource(html, '_scheduleOutgoingTerminalCapture', { kind: 'function' }).text,
  extractFunctionSource(html, '_scheduleTerminalHotCacheEviction', { kind: 'function' }).text,
].join('\n');

// Builds a fresh vm context with manually-flushable rAF/rIC queues so a test can
// assert nothing ran synchronously, then drive the deferred work forward one stage at
// a time (paint, then idle).
function makeHarness() {
  const rafQueue = [];
  const idleQueue = [];
  const timeoutQueue = [];
  const captureCalls = [];
  const disposeCalls = [];

  const ctx = {
    window: {
      CTM_DEFER_OUTGOING_CAPTURE: undefined, // default: not === false -> deferred mode
      CTM_APPLY_SPAN: undefined,
      CTMApplySpan: undefined,
    },
    state: { sessions: new Map() },
    requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length; },
    requestIdleCallback: (fn) => { idleQueue.push(fn); return idleQueue.length; },
    setTimeout: (fn) => { timeoutQueue.push(fn); return timeoutQueue.length; },
    clearTimeout: () => {},
    console,
    _captureTerminalScrollbackForRestore: (s) => {
      captureCalls.push(s && s._id);
      if (s) s._savedScrollbackText = 'captured-scrollback-for-' + s._id;
    },
    _disposeTerminalForHotCache: (id) => {
      disposeCalls.push(id);
      const s = ctx.state.sessions.get(id);
      if (s) { s.term = null; }
      return true;
    },
  };
  vm.createContext(ctx);
  vm.runInContext(SCHEDULER_SOURCE, ctx);

  return {
    ctx,
    captureCalls,
    disposeCalls,
    flushRaf() {
      const batch = rafQueue.splice(0, rafQueue.length);
      batch.forEach((fn) => fn());
    },
    flushIdle() {
      const batch = idleQueue.splice(0, idleQueue.length);
      batch.forEach((fn) => fn());
    },
    flushTimeouts() {
      const batch = timeoutQueue.splice(0, timeoutQueue.length);
      batch.forEach((fn) => fn());
    },
    flushAll() {
      this.flushRaf();
      this.flushIdle();
      this.flushTimeouts();
    },
  };
}

function fakeSession(id) {
  return { _id: id, term: { id }, _outgoingCapturePending: false };
}

test('(a): outgoing capture is NOT synchronous on the click tick, runs after rAF+idle flush', () => {
  const h = makeHarness();
  const s = fakeSession('s1');
  h.ctx.state.sessions.set('s1', s);

  h.ctx._scheduleOutgoingTerminalCapture(s, 'tab-hidden');
  assert.equal(h.captureCalls.length, 0,
    'capture must not run synchronously within the scheduling call (the click tick)');

  h.flushRaf();
  assert.equal(h.captureCalls.length, 0,
    'capture must not run merely because the frame painted — it waits for the idle slot too');

  h.flushIdle();
  assert.deepEqual(h.captureCalls, ['s1'], 'capture must run once the idle callback fires');
});

test('(b): the deferred capture completes and populates _savedScrollbackText', () => {
  const h = makeHarness();
  const s = fakeSession('s2');
  h.ctx.state.sessions.set('s2', s);

  h.ctx._scheduleOutgoingTerminalCapture(s, 'tab-hidden');
  assert.equal(s._savedScrollbackText, undefined);
  h.flushAll();
  assert.equal(s._savedScrollbackText, 'captured-scrollback-for-s2');
});

test('pending-guard: scheduling twice before the callback fires coalesces to one deferred capture', () => {
  const h = makeHarness();
  const s = fakeSession('s3');
  h.ctx.state.sessions.set('s3', s);

  h.ctx._scheduleOutgoingTerminalCapture(s, 'tab-hidden');
  assert.equal(s._outgoingCapturePending, true, 'the first schedule call must set the pending guard');
  h.ctx._scheduleOutgoingTerminalCapture(s, 'tab-hidden');
  h.ctx._scheduleOutgoingTerminalCapture(s, 'tab-hidden');

  h.flushAll();
  assert.deepEqual(h.captureCalls, ['s3'], 'only one deferred capture must actually run despite three schedule calls');
  assert.equal(s._outgoingCapturePending, false, 'the guard must clear once the deferred run completes');
});

test('disposal guard: term gone before idle callback fires — capture is skipped, no throw', () => {
  const h = makeHarness();
  const s = fakeSession('s4');
  h.ctx.state.sessions.set('s4', s);

  h.ctx._scheduleOutgoingTerminalCapture(s, 'tab-hidden');
  h.flushRaf();
  s.term = null; // session's terminal disposed between click and idle firing
  assert.doesNotThrow(() => h.flushIdle());
  assert.deepEqual(h.captureCalls, [], 'capture must be skipped once term is gone');
});

test('disposal guard: session removed from state.sessions before idle callback fires — skipped, no throw', () => {
  const h = makeHarness();
  const s = fakeSession('s5');
  h.ctx.state.sessions.set('s5', s);

  h.ctx._scheduleOutgoingTerminalCapture(s, 'tab-hidden');
  h.flushRaf();
  h.ctx.state.sessions.delete('s5'); // session removed/replaced before idle fires
  assert.doesNotThrow(() => h.flushIdle());
  assert.deepEqual(h.captureCalls, [], 'capture must be skipped once the session is no longer current');
});

test('eviction re-check: session with term already gone at idle time is not disposed again', () => {
  const h = makeHarness();
  const s = fakeSession('h1');
  h.ctx.state.sessions.set('h1', s);

  const scheduled = h.ctx._scheduleTerminalHotCacheEviction('h1', 'hot-evict');
  assert.equal(scheduled, true, 'scheduling must report true so the prune-pass budget accounting matches sync behavior');
  assert.equal(h.disposeCalls.length, 0, 'dispose must not run synchronously');

  h.flushAll();
  assert.deepEqual(h.disposeCalls, ['h1'], 'dispose must run once the idle callback fires');
});

test('eviction re-check: session removed from state.sessions before idle fires is not disposed', () => {
  const h = makeHarness();
  const s = fakeSession('h2');
  h.ctx.state.sessions.set('h2', s);

  h.ctx._scheduleTerminalHotCacheEviction('h2', 'hot-evict');
  h.flushRaf();
  h.ctx.state.sessions.delete('h2'); // e.g. session became active/re-hot again and was replaced
  assert.doesNotThrow(() => h.flushIdle());
  assert.deepEqual(h.disposeCalls, [], 'dispose must be skipped once the session is no longer current at h2');
});

test('legacy mode: CTM_DEFER_OUTGOING_CAPTURE === false runs capture synchronously (old behavior)', () => {
  const h = makeHarness();
  h.ctx.window.CTM_DEFER_OUTGOING_CAPTURE = false;
  const s = fakeSession('legacy1');
  h.ctx.state.sessions.set('legacy1', s);

  h.ctx._scheduleOutgoingTerminalCapture(s, 'tab-hidden');
  assert.deepEqual(h.captureCalls, ['legacy1'],
    'with the flag forced to legacy mode, capture must run synchronously, proving the '
    + 'default (non-legacy) path above is the one actually deferring');
});

test('legacy mode: CTM_DEFER_OUTGOING_CAPTURE === false disposes synchronously for hot-cache eviction too', () => {
  const h = makeHarness();
  h.ctx.window.CTM_DEFER_OUTGOING_CAPTURE = false;
  const s = fakeSession('legacy2');
  h.ctx.state.sessions.set('legacy2', s);

  const result = h.ctx._scheduleTerminalHotCacheEviction('legacy2', 'hot-evict');
  assert.equal(result, true);
  assert.deepEqual(h.disposeCalls, ['legacy2']);
});
