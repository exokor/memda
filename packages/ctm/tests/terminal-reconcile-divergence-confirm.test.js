// Regression coverage for the idle/redraw-flash fix: a caught-up render divergence must
// PERSIST before _maybeReconcile paints a snapshot over the live terminal.
//
// Streaming/settle briefly diverges the client from the server at moments the client is
// momentarily caught up but mid-applying a frame. Snapshotting on first sight is a
// visible redraw flash for a divergence that self-heals within a tick. The persistence
// gate (_reconcileConfirmAction) arms a timer on first sight, waits out a confirm window,
// and only fires the snapshot if the divergence is still present — so genuine, lasting
// corruption STILL heals (~1 self-check tick later), but transient flicker does not paint.
//
// We extract the real pure helper + constant from index.html and assert the three-way
// decision plus the timing boundary.

'use strict';

const { test } = require('node:test');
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

const src = slice('const RECONCILE_DIVERGENCE_CONFIRM_MS', '\nfunction _maybeReconcile');
// eslint-disable-next-line no-new-func — evaluating our OWN trusted source slice (no interpolation)
const mod = new Function(src + '\n; return { RECONCILE_DIVERGENCE_CONFIRM_MS, _reconcileConfirmAction };')();

const WIN = mod.RECONCILE_DIVERGENCE_CONFIRM_MS;
const act = mod._reconcileConfirmAction;

test('confirm window is a sane positive duration', () => {
  assert.ok(Number.isFinite(WIN) && WIN >= 500 && WIN <= 5000, `window=${WIN}`);
});

test('first sight of a divergence ARMS the timer (no snapshot)', () => {
  assert.equal(act(0, 1_000_000), 'arm');
  assert.equal(act(undefined, 1_000_000), 'arm');
});

test('armed but within the window -> WAIT (no snapshot = no flash on transient)', () => {
  const now = 1_000_000;
  assert.equal(act(now - 1, now), 'wait');
  assert.equal(act(now - (WIN - 1), now), 'wait');
});

test('persisted past the window -> FIRE (genuine corruption still heals)', () => {
  const now = 1_000_000;
  assert.equal(act(now - WIN, now), 'fire');
  assert.equal(act(now - (WIN + 5000), now), 'fire');
});

test('exact boundary: < window waits, >= window fires', () => {
  const now = 5_000_000;
  assert.equal(act(now - (WIN - 1), now), 'wait');
  assert.equal(act(now - WIN, now), 'fire');
});

test('changed fingerprint pair re-arms instead of inheriting the old timestamp', () => {
  const now = 5_000_000;
  assert.equal(act({ since: now - WIN - 5000, key: 'client-a\nserver-a' }, now, 'client-b\nserver-a'), 'arm');
  assert.equal(act({ since: now - WIN - 5000, key: 'client-a\nserver-a' }, now, 'client-a\nserver-b'), 'arm');
});

test('same fingerprint pair preserves the original timing semantics', () => {
  const now = 5_000_000;
  assert.equal(act({ since: now - (WIN - 1), key: 'client-a\nserver-a' }, now, 'client-a\nserver-a'), 'wait');
  assert.equal(act({ since: now - WIN, key: 'client-a\nserver-a' }, now, 'client-a\nserver-a'), 'fire');
});
