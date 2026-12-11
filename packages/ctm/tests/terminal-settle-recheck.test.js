// Coverage for the event-driven "settle re-check" fast-confirm (bad-frame detection
// latency fix). The divergence/garble confirm gates need a SECOND sighting before acting;
// previously that sighting only came from the 3s self-check, so detection took ~10s. When
// a heartbeat (server output-quiet signal) ARMS a divergence/garble, _scheduleSettleRecheck
// arms one short one-shot that re-runs BOTH detectors just past the 1s confirm window —
// supplying the second sighting in ~1s instead of ~3-6s.
//
// We extract the REAL helper + constant from index.html and drive it with mock timers and
// injected detector stubs, asserting: (a) the delay sits just past the confirm window,
// (b) firing re-runs both detectors with reason 'settle-recheck', (c) the in-flight guard
// suppresses scheduling, (d) rapid re-arms coalesce to a single fire, (e) exited/hidden
// sessions never fire.

'use strict';

const { test, mock } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function slice(startAnchor, endAnchor) {
  const start = html.indexOf(startAnchor);
  const end = html.indexOf(endAnchor, start);
  assert.ok(start >= 0 && end > start, `anchors must be present: ${startAnchor} .. ${endAnchor}`);
  return html.slice(start, end);
}

// The slice references RECONCILE_DIVERGENCE_CONFIRM_MS, state, isSessionVisibleInSplit and
// the two detectors — all defined elsewhere in index.html, so inject them as params.
const src = slice('const SETTLE_RECHECK_DELAY_MS', '\n// Exposed so the fast-confirm');
function build(deps) {
  // eslint-disable-next-line no-new-func — evaluating our OWN trusted source slice (no interpolation)
  const factory = new Function(
    'RECONCILE_DIVERGENCE_CONFIRM_MS', 'state', 'isSessionVisibleInSplit',
    '_maybeReconcile', '_maybeRecoverClaudeStaleWidthRender',
    src + '\n; return { SETTLE_RECHECK_DELAY_MS, _scheduleSettleRecheck };'
  );
  return factory(
    deps.RECONCILE_DIVERGENCE_CONFIRM_MS,
    deps.state,
    deps.isSessionVisibleInSplit,
    deps._maybeReconcile,
    deps._maybeRecoverClaudeStaleWidthRender,
  );
}

function harness(overrides = {}) {
  const calls = { reconcile: [], garble: [] };
  const deps = {
    RECONCILE_DIVERGENCE_CONFIRM_MS: 1000,
    state: { activeTab: 'sess1' },
    isSessionVisibleInSplit: () => false,
    _maybeReconcile: (s, id, reason) => calls.reconcile.push({ id, reason }),
    _maybeRecoverClaudeStaleWidthRender: (id, reason) => calls.garble.push({ id, reason }),
    ...overrides,
  };
  return { calls, mod: build(deps), deps };
}

test('SETTLE_RECHECK_DELAY_MS sits just past the 1s confirm window', () => {
  const { mod } = harness();
  assert.strictEqual(mod.SETTLE_RECHECK_DELAY_MS, 1000 + 150);
  assert.ok(mod.SETTLE_RECHECK_DELAY_MS >= 1000 && mod.SETTLE_RECHECK_DELAY_MS <= 2000);
});

test('firing re-runs BOTH detectors with reason "settle-recheck"', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { calls, mod } = harness();
    const s = { id: 'sess1' };
    mod._scheduleSettleRecheck(s, 'sess1');
    assert.deepStrictEqual(calls.reconcile, [], 'not fired before delay');
    mock.timers.tick(mod.SETTLE_RECHECK_DELAY_MS + 1);
    assert.deepStrictEqual(calls.reconcile, [{ id: 'sess1', reason: 'settle-recheck' }]);
    assert.deepStrictEqual(calls.garble, [{ id: 'sess1', reason: 'settle-recheck' }]);
  } finally { mock.timers.reset(); }
});

test('in-flight reconcile suppresses scheduling (stay quiet)', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { calls, mod } = harness();
    const s = { id: 'sess1', _reconcileInFlightUntil: Date.now() + 5000 };
    mod._scheduleSettleRecheck(s, 'sess1');
    assert.strictEqual(s._settleRecheckTimer, undefined, 'no timer armed while in flight');
    mock.timers.tick(5000);
    assert.deepStrictEqual(calls.reconcile, [], 'detectors never run');
  } finally { mock.timers.reset(); }
});

test('rapid re-arms coalesce to a single fire', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { calls, mod } = harness();
    const s = { id: 'sess1' };
    mod._scheduleSettleRecheck(s, 'sess1');
    mock.timers.tick(200);
    mod._scheduleSettleRecheck(s, 'sess1'); // re-arm before the first fired
    mock.timers.tick(mod.SETTLE_RECHECK_DELAY_MS + 1);
    assert.strictEqual(calls.reconcile.length, 1, 'coalesced to one fire');
  } finally { mock.timers.reset(); }
});

test('exited session never fires', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { calls, mod } = harness();
    const s = { id: 'sess1', _exited: true };
    mod._scheduleSettleRecheck(s, 'sess1');
    mock.timers.tick(5000);
    assert.deepStrictEqual(calls.reconcile, []);
  } finally { mock.timers.reset(); }
});

test('hidden/inactive session does not run detectors when the timer fires', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { calls, mod } = harness({ state: { activeTab: 'other' }, isSessionVisibleInSplit: () => false });
    const s = { id: 'sess1' };
    mod._scheduleSettleRecheck(s, 'sess1');
    mock.timers.tick(mod.SETTLE_RECHECK_DELAY_MS + 1);
    assert.deepStrictEqual(calls.reconcile, [], 'inactive + not-in-split → guarded out');
  } finally { mock.timers.reset(); }
});
