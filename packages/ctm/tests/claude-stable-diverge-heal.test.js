'use strict';
// Unit tests for TerminalReconciler.claudeStableDivergeAction — the pure arm/wait/fire/clear
// policy that drives the draft-preserving SIGWINCH redraw for a confirmed-STABLE authoritative
// composer/frame divergence (the "wired state" the narrow stranded-fragment detector misses).
// The critical property: it must FIRE only on a STABLE mismatch (both fingerprints unchanged
// across the window) and RE-ARM on any change — so active typing (clientFp moves every
// keystroke) and the keystroke->echo roundtrip (serverFp moves) never trip it.
const { test } = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function loadReconciler() {
  const code = fs.readFileSync(path.join(__dirname, '../public/js/terminal-reconciler.js'), 'utf8');
  const sandbox = { window: {} };
  vm.runInNewContext(code, sandbox);
  return sandbox.window.TerminalReconciler;
}

const WINDOW = 1800;
function call(R, over) {
  return R.claudeStableDivergeAction(Object.assign(
    { now: 0, clientFp: 'C', serverFp: 'S', dimsMatch: true, prev: null, windowMs: WINDOW },
    over,
  ));
}
// The helper builds its result object inside the vm realm, so deepStrictEqual would fail on
// the cross-realm prototype. Assert the fields directly.
function expect(r, action, since) {
  assert.strictEqual(r.action, action, `action: got ${r.action}, want ${action}`);
  assert.strictEqual(r.since, since, `since: got ${r.since}, want ${since}`);
}

test('clear: fingerprints equal -> no actionable divergence', () => {
  const R = loadReconciler();
  expect(call(R, { clientFp: 'X', serverFp: 'X' }), 'clear', 0);
});

test('clear: missing fingerprint -> clear (no false positive before a server fp lands)', () => {
  const R = loadReconciler();
  expect(call(R, { clientFp: null }), 'clear', 0);
  expect(call(R, { serverFp: undefined }), 'clear', 0);
});

test('clear: dims mismatch -> clear (a width mismatch is expected, not garble)', () => {
  const R = loadReconciler();
  expect(call(R, { dimsMatch: false }), 'clear', 0);
});

test('arm: first sighting of a stable mismatch records the pair + since', () => {
  const R = loadReconciler();
  expect(call(R, { now: 100, prev: null }), 'arm', 100);
});

test('wait: same pair before the window has elapsed', () => {
  const R = loadReconciler();
  const prev = { client: 'C', server: 'S', since: 100 };
  expect(call(R, { now: 100 + WINDOW - 1, prev }), 'wait', 100);
});

test('fire: same pair persisted past the window', () => {
  const R = loadReconciler();
  const prev = { client: 'C', server: 'S', since: 100 };
  expect(call(R, { now: 100 + WINDOW, prev }), 'fire', 100);
  expect(call(R, { now: 100 + WINDOW + 5000, prev }), 'fire', 100);
});

test('re-arm: clientFp moved (a keystroke) -> arm, NOT fire (active-typing churn guard)', () => {
  const R = loadReconciler();
  const prev = { client: 'C', server: 'S', since: 100 };
  // Even well past the window, a changed clientFp resets the clock.
  expect(call(R, { now: 100 + WINDOW + 1, clientFp: 'C2', prev }), 'arm', 100 + WINDOW + 1);
});

test('re-arm: serverFp moved (echo landed -> fresh heartbeat) -> arm, NOT fire (roundtrip guard)', () => {
  const R = loadReconciler();
  const prev = { client: 'C', server: 'S', since: 100 };
  expect(call(R, { now: 100 + WINDOW + 1, serverFp: 'S2', prev }), 'arm', 100 + WINDOW + 1);
});

test('re-arm: a prev with no since is treated as a fresh arm (defensive)', () => {
  const R = loadReconciler();
  const prev = { client: 'C', server: 'S', since: 0 };
  expect(call(R, { now: 250, prev }), 'arm', 250);
});

test('default window is 1800ms when windowMs omitted', () => {
  const R = loadReconciler();
  const armed = { client: 'C', server: 'S', since: 1000 };
  // 1000 + 1799 < window -> wait; 1000 + 1800 -> fire
  assert.strictEqual(R.claudeStableDivergeAction({ now: 2799, clientFp: 'C', serverFp: 'S', dimsMatch: true, prev: armed }).action, 'wait');
  assert.strictEqual(R.claudeStableDivergeAction({ now: 2800, clientFp: 'C', serverFp: 'S', dimsMatch: true, prev: armed }).action, 'fire');
});
