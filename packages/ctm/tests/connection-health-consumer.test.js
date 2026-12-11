'use strict';

// A transition is an EDGE, and an edge belongs to the reader that observed it.
//
// `lib/connection-health.js` kept ONE module-level transition cache, and `_applyTransitions`
// computed `transitions` by diffing it. Two readers call it: the 60 s connection-alerts watcher
// (server/init/05.js) and the Access page's poll (public/js/setup.js keys its reconnect toast on
// `health.transitions`, via `/api/setup/connection-health` -> `_connectionHealthForPairing`).
// Whichever ran first consumed the edge, so a phone polling in the same minute silently robbed the
// owner of the toast — and the watcher robbed the phone. Each named consumer now owns a cache, so
// every consumer sees every edge exactly once.
//
// Pure unit tier: no port, no server, no real probe cache. `_applyTransitions` is the function
// `getConnectionHealth` itself calls, and the two `getConnectionHealth` cases below exercise the
// `consumer` option end to end (the built-in probes on a bare test process are read-only).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ch = require('../lib/connection-health');

const { _applyTransitions } = ch._internal;

const T0 = '2026-11-15T10:00:00.000Z';
const T1 = '2026-11-15T10:01:00.000Z';
const T2 = '2026-11-15T10:02:00.000Z';

/** A minimal record in the shape `_applyTransitions` mutates. */
function rec(method, state) {
  return { method, state, detail: '', origin: '', action: null };
}

const A = 'consumer-a';
const B = 'consumer-b';

function cacheFor(name) {
  return ch._transitionCacheFor(name);
}

test('two consumers each observe the same ok→error edge exactly once', () => {
  // Start both consumers from a known state: both have seen the method healthy.
  cacheFor(A).clear();
  cacheFor(B).clear();
  assert.deepStrictEqual(_applyTransitions([rec('memda', 'ok')], T0, A), [], 'first observation is not an edge');
  assert.deepStrictEqual(_applyTransitions([rec('memda', 'ok')], T0, B), [], 'first observation is not an edge');

  // The break happens. The watcher runs FIRST, as it does every 60 s in production...
  assert.deepStrictEqual(
    _applyTransitions([rec('memda', 'error')], T1, A),
    [{ method: 'memda', from: 'ok', to: 'error' }],
    'the first consumer to run sees the edge',
  );
  // ...and the Access page's poll, arriving in the same window, still sees it.
  assert.deepStrictEqual(
    _applyTransitions([rec('memda', 'error')], T1, B),
    [{ method: 'memda', from: 'ok', to: 'error' }],
    'the second consumer is not robbed of the edge',
  );

  // Exactly once each: while the state stays broken, neither consumer re-fires.
  assert.deepStrictEqual(_applyTransitions([rec('memda', 'error')], T2, A), []);
  assert.deepStrictEqual(_applyTransitions([rec('memda', 'error')], T2, B), []);
});

test('recovery is not an edge, and it clears only the consumer that saw it', () => {
  cacheFor(A).clear();
  cacheFor(B).clear();
  _applyTransitions([rec('memda', 'ok')], T0, A);
  _applyTransitions([rec('memda', 'ok')], T0, B);
  _applyTransitions([rec('memda', 'error')], T1, A);
  _applyTransitions([rec('memda', 'error')], T1, B);

  assert.deepStrictEqual(_applyTransitions([rec('memda', 'ok')], T2, A), [], 'recovering is not a broken edge');
  // B has not observed the recovery yet, so B has still seen the method broken.
  assert.equal(cacheFor(B).get('memda').state, 'error', 'a consumer only advances on its own reads');
  assert.deepStrictEqual(_applyTransitions([rec('memda', 'ok')], T2, B), [], 'recovering is not a broken edge');
  assert.equal(cacheFor(B).get('memda').state, 'ok');

  // A second break after recovery is a NEW edge for both.
  assert.deepStrictEqual(
    _applyTransitions([rec('memda', 'error')], T2, A),
    [{ method: 'memda', from: 'ok', to: 'error' }],
  );
  assert.deepStrictEqual(
    _applyTransitions([rec('memda', 'error')], T2, B),
    [{ method: 'memda', from: 'ok', to: 'error' }],
  );
});

test('the default consumer is unchanged — the same sequence, the pre-change answers', () => {
  // What `_applyTransitions(records, iso)` did before this change, byte for byte: one map, edges only on the
  // transition into BROKEN, `since` stamped once per state change and carried forward while the
  // state holds.
  ch._stateCache.clear();
  const first = [rec('microsoft', 'ok')];
  assert.deepStrictEqual(_applyTransitions(first, T0), []);
  assert.equal(first[0].since, T0);

  const broken = [rec('microsoft', 'offline')];
  assert.deepStrictEqual(_applyTransitions(broken, T1), [{ method: 'microsoft', from: 'ok', to: 'offline' }]);
  assert.equal(broken[0].since, T1);

  const still = [rec('microsoft', 'offline')];
  assert.deepStrictEqual(_applyTransitions(still, T2), [], 'no new edge while it stays broken');
  assert.equal(still[0].since, T1, 'since stays at when the break started');
  assert.equal(still[0].checked_at, T2, 'checked_at is always the read time');

  // No argument, `'default'` and `''` are the SAME map (the exported `_stateCache`).
  ch._stateCache.clear();
  _applyTransitions([rec('memda', 'error')], T0);
  assert.equal(ch._stateCache.get('memda').since, T0);
  ch._stateCache.clear();
  _applyTransitions([rec('memda', 'error')], T1, 'default');
  assert.equal(ch._stateCache.get('memda').since, T1);
  ch._stateCache.clear();
  _applyTransitions([rec('memda', 'error')], T2, '');
  assert.equal(ch._stateCache.get('memda').since, T2);
  assert.equal(ch.DEFAULT_TRANSITION_CONSUMER, 'default');
});

test('getConnectionHealth writes the records into the cache its `consumer` names', async () => {
  const name = 'consumer-end-to-end';
  cacheFor(name).clear();
  ch._stateCache.clear();

  const payload = await ch.getConnectionHealth({ consumer: name });
  assert.strictEqual(payload.ok, true);
  assert.ok(payload.methods.length > 0, 'the built-in probes always answer');

  for (const record of payload.methods) {
    assert.strictEqual(
      cacheFor(name).get(record.method).state,
      record.state,
      `${record.method} was recorded for the named consumer`,
    );
  }
  assert.strictEqual(ch._stateCache.size, 0, 'the default consumer is untouched by a named one');

  // A second read by the same consumer is not a new edge, and it preserves `since`.
  const firstSince = payload.methods[0].since;
  const again = await ch.getConnectionHealth({ consumer: name });
  assert.deepStrictEqual(again.transitions, []);
  assert.strictEqual(again.methods[0].since, firstSince);
});

test('wiring: the watcher asks as its own consumer, not as the Access page', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '05.js'), 'utf8');
  const at = source.indexOf('S.connectionAlerts = require');
  assert.ok(at > 0, 'the connection watcher is constructed in server/init/05.js');
  const block = source.slice(at, at + 1600);
  assert.match(block, /getHealth: \(\) => S\.connectionHealth\.getConnectionHealth\(\{/);
  assert.match(block, /consumer: 'connection-alerts'/, 'the watcher owns its own transition cache');
});
