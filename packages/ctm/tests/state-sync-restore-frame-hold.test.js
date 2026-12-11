'use strict';
// Option B state-sync — restore frame-hold backstop. Regression cover for the "input box freezes
// until you switch tabs and back" bug: a session resumed IDLE at its prompt emits no post-restore
// PTY output, so the output-driven settle timer is never armed. Without a SET-TIME backstop the
// hold sticks forever, every render frame is dropped, and the terminal looks frozen. The backstop
// must guarantee release within maxMs regardless of whether any output follows.
const { test } = require('node:test');
const assert = require('node:assert');
const { createRestoreHold, armRestoreHoldBackstop } = require('../lib/state-sync/restore-frame-hold');

// Fake injected timer: records the (cb, delay) and returns a handle; the test fires it manually.
function fakeTimer() {
  const armed = [];
  const setTimeoutFn = (cb, ms) => {
    const handle = { cb, ms, unref() { this.unrefed = true; return this; } };
    armed.push(handle);
    return handle;
  };
  return { armed, setTimeoutFn };
}

test('createRestoreHold: shape carries reason/at and zero dropped, no timer yet', () => {
  const hold = createRestoreHold('deferred-restore-start', 1000);
  assert.deepStrictEqual(hold, { reason: 'deferred-restore-start', at: 1000, dropped: 0 });
  assert.strictEqual(hold._maxTimer, undefined);
});

test('createRestoreHold: falls back to restore-hydration reason and 0 at', () => {
  assert.deepStrictEqual(createRestoreHold(undefined, undefined), { reason: 'restore-hydration', at: 0, dropped: 0 });
});

test('backstop arms a maxMs timer that releases with a <reason>-backstop label (no output needed)', () => {
  const { armed, setTimeoutFn } = fakeTimer();
  const hold = createRestoreHold('deferred-restore-start', 1000);
  const released = [];
  const ok = armRestoreHoldBackstop(hold, { maxMs: 2500, setTimeoutFn, onRelease: (r) => released.push(r) });

  assert.strictEqual(ok, true);
  assert.strictEqual(armed.length, 1);
  assert.strictEqual(armed[0].ms, 2500);
  assert.strictEqual(armed[0].unrefed, true, 'timer is unref-ed so it never keeps the process alive');
  assert.deepStrictEqual(released, [], 'not released until the timer actually fires');

  armed[0].cb(); // simulate the 2.5s cap elapsing with NO intervening PTY output
  assert.deepStrictEqual(released, ['deferred-restore-start-backstop']);
});

test('backstop is idempotent: a second arm while _maxTimer is live is a no-op', () => {
  const { armed, setTimeoutFn } = fakeTimer();
  const hold = createRestoreHold('restore-hydration', 1000);
  assert.strictEqual(armRestoreHoldBackstop(hold, { maxMs: 2500, setTimeoutFn }), true);
  assert.strictEqual(armRestoreHoldBackstop(hold, { maxMs: 2500, setTimeoutFn }), false);
  assert.strictEqual(armed.length, 1, 'only one backstop timer is ever armed per hold');
});

test('backstop on a missing/cleared hold is a safe no-op', () => {
  const { armed, setTimeoutFn } = fakeTimer();
  assert.strictEqual(armRestoreHoldBackstop(null, { maxMs: 2500, setTimeoutFn }), false);
  assert.strictEqual(armRestoreHoldBackstop(undefined, { maxMs: 2500, setTimeoutFn }), false);
  assert.strictEqual(armed.length, 0);
});

test('default reason: a hold without a reason still releases with a -backstop label', () => {
  const { armed, setTimeoutFn } = fakeTimer();
  const hold = { dropped: 0 }; // no reason field
  const released = [];
  armRestoreHoldBackstop(hold, { maxMs: 100, setTimeoutFn, onRelease: (r) => released.push(r) });
  armed[0].cb();
  assert.deepStrictEqual(released, ['restore-backstop']);
});
