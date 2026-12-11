'use strict';

// Regression: `waitFor(predicate, { timeoutMs: hangGuardMsFor() })` is the documented
// call shape at ~76 call sites. hangGuardMsFor() returns null when process.argv[1] is
// not a test file -- which is exactly the bundled gate runner, where argv[1] is
// tools/test-bundle-entry.js. A destructuring default only applies to `undefined`, so
// `null` reached `Math.floor(null / intervalMs) + 1 == 1`: one poll, then
// `waitFor: <label> one machine sweep not satisfied within nullms; last=false`.
//
// These tests pin the normalization rule: null / undefined / non-finite / <= 0 use the
// documented default (hangGuardMsFor() ?? 10_000); a positive finite number is unchanged.

const test = require('node:test');
const assert = require('node:assert/strict');
const { waitFor } = require('../tools/wait-for');

// Make the "documented default" deterministic: a non-test argv[1] means
// hangGuardMsFor() === null -> 10_000, exactly the bundled-runner case.
function stubArgv1(t, file) {
  const original = process.argv[1];
  process.argv[1] = file;
  t.after(() => { process.argv[1] = original; });
}

// Drive waitFor with an injected scheduler (no real clock): each scheduled tick is run
// synchronously after a microtask flush, so the poll loop advances deterministically.
async function driveWaitFor(predicate, opts) {
  const scheduled = [];
  let settled = false;
  let value;
  let error;
  const pending = waitFor(predicate, {
    ...opts,
    setTimeoutFn: (fn) => { scheduled.push(fn); },
  });
  pending.then((v) => { settled = true; value = v; }, (e) => { settled = true; error = e; });
  let guard = 0;
  while (!settled) {
    await new Promise((r) => setImmediate(r));
    if (settled) break;
    if (scheduled.length === 0) throw new Error('waitFor stalled: no timer scheduled and not settled');
    scheduled.shift()();
    guard += 1;
    assert.ok(guard <= 5000, 'waitFor did not settle within 5000 scheduled ticks');
  }
  return { value, error };
}

// Predicate that becomes truthy on the nth call, falsy before.
function truthyOnNth(n) {
  const state = { calls: 0 };
  return {
    state,
    predicate: () => {
      state.calls += 1;
      return state.calls >= n ? `ready-${state.calls}` : false;
    },
  };
}

test('null timeoutMs resolves: the default hang guard, not a one-poll collapse', async (t) => {
  stubArgv1(t, '/x/bundle-entry-stub.js');
  const { state, predicate } = truthyOnNth(5);
  const { value, error } = await driveWaitFor(predicate, {
    timeoutMs: null, intervalMs: 25, label: 'null-timeout',
  });
  assert.equal(error, undefined, error && error.message);
  assert.equal(value, 'ready-5');
  assert.equal(state.calls, 5, 'expected five polls before the predicate turned truthy');
});

test('undefined timeoutMs resolves the same way (signature default)', async (t) => {
  stubArgv1(t, '/x/bundle-entry-stub.js');
  const { state, predicate } = truthyOnNth(5);
  const { value, error } = await driveWaitFor(predicate, {
    timeoutMs: undefined, intervalMs: 25, label: 'undefined-timeout',
  });
  assert.equal(error, undefined, error && error.message);
  assert.equal(value, 'ready-5');
  assert.equal(state.calls, 5);
});

test('non-finite and non-positive timeoutMs normalize to the default too', async (t) => {
  stubArgv1(t, '/x/bundle-entry-stub.js');
  for (const timeoutMs of [0, -5, NaN, Infinity]) {
    const { state, predicate } = truthyOnNth(5);
    const { value, error } = await driveWaitFor(predicate, {
      timeoutMs, intervalMs: 25, label: `normalized-${String(timeoutMs)}`,
    });
    assert.equal(error, undefined, `${String(timeoutMs)}: ${error && error.message}`);
    assert.equal(value, 'ready-5', `String(timeoutMs)=${String(timeoutMs)}`);
    assert.equal(state.calls, 5, `String(timeoutMs)=${String(timeoutMs)}`);
  }
});

test('an explicit small positive timeout still rejects after floor(t/interval)+1 polls', async () => {
  const timeoutMs = 100;
  const intervalMs = 25;
  const maxAttempts = Math.floor(timeoutMs / intervalMs) + 1; // 5
  let calls = 0;
  const { error } = await driveWaitFor(() => { calls += 1; return false; }, {
    timeoutMs, intervalMs, label: 'never-true',
  });
  assert.ok(error instanceof Error, 'expected a rejection');
  assert.equal(
    error.message,
    'waitFor: never-true not satisfied within 100ms; last=false',
  );
  assert.equal(calls, maxAttempts);
});

test('the rejection message never prints nullms, even for a normalized null timeout', async (t) => {
  stubArgv1(t, '/x/bundle-entry-stub.js');
  let calls = 0;
  const { error } = await driveWaitFor(() => { calls += 1; return false; }, {
    timeoutMs: null, intervalMs: 25, label: 'normalized-null',
  });
  assert.ok(error instanceof Error, 'expected a rejection');
  assert.ok(!/nullms/.test(error.message), `message must not print nullms: ${error.message}`);
  assert.equal(
    error.message,
    'waitFor: normalized-null not satisfied within 10000ms; last=false',
  );
  // 10_000 / 25 + 1 poll attempts: the whole normalized budget, not one sweep.
  assert.equal(calls, Math.floor(10_000 / 25) + 1);
});
