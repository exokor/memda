'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { waitFor } = require('../tools/wait-for');
// The export layout's CTM directory, built from its parts (no layout literal in test fixtures).
const CTM_DIR = ['packages', 'ctm'].join('/');

test('waitFor resolves on the first truthy predicate result', async () => {
  let calls = 0;
  const result = await waitFor(() => {
    calls += 1;
    return 'yes';
  }, { intervalMs: 10, label: 'first-truthy' });
  assert.equal(result, 'yes');
  assert.equal(calls, 1);
});

test('waitFor uses an injected scheduler for the next real-condition poll', async () => {
  const scheduled = [];
  let calls = 0;
  const pending = waitFor(() => ++calls === 2 && 'ready', {
    intervalMs: 25, label: 'injected-scheduler',
    setTimeoutFn: (fn, ms) => { scheduled.push({ fn, ms }); },
  });
  await Promise.resolve();
  assert.deepEqual(scheduled.map(({ ms }) => ms), [25]);
  scheduled.shift().fn();
  assert.equal(await pending, 'ready');
});

test('waitFor rejects a scheduler exception', async () => {
  await assert.rejects(
    waitFor(() => false, { setTimeoutFn: () => { throw new Error('scheduler unavailable'); } }),
    /scheduler unavailable/,
  );
});

test('waitFor rejects with the condition label and last value after the deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const timeoutMs = 100;
  const intervalMs = 25;
  const maxAttempts = Math.floor(timeoutMs / intervalMs) + 1; // 5
  let calls = 0;
  const pending = waitFor(() => {
    calls += 1;
    return false;
  }, { timeoutMs, intervalMs, label: 'never-true' });

  // waitFor is attempt-count-bounded via setTimeout only (no Date.now()
  // deadline), so each cycle needs: a microtask flush for the predicate's
  // Promise.resolve().then(...) to register the next setTimeout, THEN a fake
  // clock tick to fire it. Pump one extra cycle past maxAttempts to make sure
  // the rejection's own microtask has also flushed before we assert on it.
  for (let i = 0; i < maxAttempts + 1; i += 1) {
    await Promise.resolve();
    t.mock.timers.tick(intervalMs);
  }
  await Promise.resolve();

  await assert.rejects(
    pending,
    (err) => {
      assert.match(err.message, /^waitFor: never-true not satisfied within 100ms; last=false$/);
      return true;
    },
  );

  // Bounded poll count: timeoutMs/intervalMs + 1 == 100/25 + 1 == 5 max calls.
  assert.ok(calls <= maxAttempts, `expected at most ${maxAttempts} predicate calls, got ${calls}`);
});

// ---- hang-guard default + signal (clock-and-load-independent tests) ----
const { hangGuardMsFor, HANG_GUARD_FRACTION, POST_TEST_STALL_GRACE_FLOOR_MS, TIER_FILE_TIMEOUT_MS } = require('../tools/wait-for');

// Drive waitFor with an injected scheduler and count predicate calls until it
// settles. Every scheduled tick is run synchronously after a microtask flush,
// so no real or mocked clock is involved.
async function countAttempts(opts) {
  const scheduled = [];
  let calls = 0;
  const pending = waitFor(() => { calls += 1; return false; }, {
    ...opts, setTimeoutFn: (fn) => { scheduled.push(fn); },
  });
  let settled = false;
  pending.then(() => { settled = true; }, () => { settled = true; });
  while (!settled) {
    await new Promise((r) => setImmediate(r));
    if (scheduled.length) scheduled.shift()();
  }
  await assert.rejects(pending, /not satisfied within/);
  return calls;
}

function stubArgv1(t, file) {
  const original = process.argv[1];
  process.argv[1] = file;
  t.after(() => { process.argv[1] = original; });
}

test('integration file hang guard is 135000 and drives the default attempt budget', async (t) => {
  assert.equal(HANG_GUARD_FRACTION, 0.9);
  const file = `/a/b/${CTM_DIR}/tests-integration/x.test.js`;
  assert.equal(hangGuardMsFor(file, { env: {} }), 135000);
  stubArgv1(t, file);
  // The default reads process.env; neutralize runner-provided overrides for this test only.
  for (const key of ['CTM_TEST_FILE_TIMEOUT_MS', 'MEMDA_TEST_FILE_TIMEOUT_MS']) {
    const had = Object.prototype.hasOwnProperty.call(process.env, key);
    const value = process.env[key];
    delete process.env[key];
    t.after(() => { if (had) process.env[key] = value; });
  }
  const calls = await countAttempts({ intervalMs: 1000, label: 'integration-default' });
  assert.equal(calls, Math.floor(135000 / 1000) + 1);
});

test('unit, rendering, slow and e2e hang guards', () => {
  const env = {};
  assert.equal(hangGuardMsFor(`/r/${CTM_DIR}/tests/foo.test.js`, { env }), 27000);
  assert.equal(hangGuardMsFor(`/r/${CTM_DIR}/tests/rendering/foo.spec.js`, { env }), 405000);
  assert.equal(hangGuardMsFor('/r/memda/tests-slow/foo.test.js', { env }), 405000);
  assert.equal(hangGuardMsFor('/r/memda/tests-e2e/foo.test.js', { env }), 405000);
  // The LAST tier-root segment in the path wins.
  assert.equal(hangGuardMsFor('/x/tests/foo/tests-integration/a.test.js', { env }), 135000);
  assert.equal(hangGuardMsFor('C:\\r\\tests-e2e\\a.test.js', { env }), 405000);
});

test('non-test file has no hang guard and waitFor keeps the 10_000 default', async (t) => {
  assert.equal(hangGuardMsFor(`/x/${CTM_DIR}/server.js`), null);
  assert.equal(hangGuardMsFor(''), null);
  assert.equal(hangGuardMsFor(42), null);
  stubArgv1(t, `/x/${CTM_DIR}/server.js`);
  // `undefined` takes the default parameter, i.e. process.argv[1].
  assert.equal(hangGuardMsFor(undefined), null);
  const calls = await countAttempts({ intervalMs: 1000, label: 'non-test-default' });
  assert.equal(calls, 11);
});

test('a pre-aborted signal rejects without calling the predicate', async () => {
  const reason = new Error('stop now');
  const ac = new AbortController();
  ac.abort(reason);
  let calls = 0;
  await assert.rejects(
    waitFor(() => { calls += 1; return false; }, { label: 'lbl', signal: ac.signal, setTimeoutFn: () => {} }),
    (err) => {
      assert.match(err.message, /waitFor: lbl aborted/);
      assert.equal(err.cause, reason);
      return true;
    },
  );
  assert.equal(calls, 0);
});

test('an abort mid-poll rejects, clears the timer, and stops predicate calls', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reason = { why: 'mid-poll' };
  const ac = new AbortController();
  let calls = 0;
  const pending = waitFor(() => { calls += 1; return false; }, {
    intervalMs: 25, label: 'lbl', signal: ac.signal,
  });
  for (let i = 0; i < 3; i += 1) {
    await Promise.resolve();
    t.mock.timers.tick(25);
  }
  await Promise.resolve();
  const before = calls;
  assert.ok(before >= 2, `expected some polling before abort, got ${before}`);
  ac.abort(reason);
  await assert.rejects(pending, (err) => {
    assert.match(err.message, /waitFor: lbl aborted/);
    assert.equal(err.cause, reason);
    return true;
  });
  for (let i = 0; i < 5; i += 1) {
    t.mock.timers.tick(25);
    await Promise.resolve();
  }
  assert.equal(calls, before);
});

test('an abort mid-poll with an injected scheduler stops rescheduling', async () => {
  const scheduled = [];
  const ac = new AbortController();
  let calls = 0;
  const pending = waitFor(() => { calls += 1; return false; }, {
    intervalMs: 25, label: 'lbl', signal: ac.signal,
    setTimeoutFn: (fn) => { scheduled.push(fn); },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(scheduled.length, 1);
  ac.abort('reason-string');
  await assert.rejects(pending, (err) => {
    assert.match(err.message, /waitFor: lbl aborted/);
    assert.equal(err.cause, 'reason-string');
    return true;
  });
  scheduled.shift()(); // a stale tick fires after abort: must not poll again
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1);
  assert.equal(scheduled.length, 0);
});

test('file-timeout overrides scale the hang guard', () => {
  const file = `/r/${CTM_DIR}/tests/foo.test.js`;
  assert.equal(hangGuardMsFor(file, { env: { CTM_TEST_FILE_TIMEOUT_MS: '1000' } }), 900);
  assert.equal(hangGuardMsFor(file, { env: { MEMDA_TEST_FILE_TIMEOUT_MS: '2000' } }), 1800);
});

// ---- tools/wait-for.js ships in the public runtime payload, so it cannot
// require test-only tools/lib-test-env.js; it duplicates the tier table and the
// override rule. This parity test makes that duplicate drift-proof.
test('hangGuardMsFor matches lib-test-env fileTimeoutMsFor under the ceiling rule (no require of lib-test-env)', () => {
  const libTestEnv = require('../tools/lib-test-env');
  const waitForModule = require('../tools/wait-for');
  assert.deepEqual(waitForModule.TIER_FILE_TIMEOUT_MS, libTestEnv.TIER_FILE_TIMEOUT_MS);
  assert.ok(Object.isFrozen(waitForModule.TIER_FILE_TIMEOUT_MS));

  // `rel` is what the runner hands lib-test-env for the same file (hand-written,
  // not derived from wait-for's own regex).
  const paths = [
    { file: '/r/tests/a.test.js', rel: 'tests/a.test.js' },
    { file: '/r/tests/rendering/x.spec.js', rel: 'tests/rendering/x.spec.js' },
    { file: '/r/tests-integration/a.test.js', rel: 'tests-integration/a.test.js' },
    { file: '/r/tests-e2e/a.test.js', rel: 'tests-e2e/a.test.js' },
    { file: '/r/tests-slow/a.test.js', rel: 'tests-slow/a.test.js' },
    { file: 'packages/ctm/tests-integration/a.test.js', rel: 'packages/ctm/tests-integration/a.test.js' },
    { file: 'packages/agent/tests/rendering/x.spec.js', rel: 'packages/agent/tests/rendering/x.spec.js' },
    { file: '/x/tests/foo/tests-integration/a.test.js', rel: 'tests-integration/a.test.js' },
  ];
  const envs = [
    {},
    { CTM_TEST_FILE_TIMEOUT_MS: '1000' },
    { MEMDA_TEST_FILE_TIMEOUT_MS: '2000' },
    { CTM_TEST_FILE_TIMEOUT_MS: '3000', MEMDA_TEST_FILE_TIMEOUT_MS: '2000' },
    // Invalid overrides fall back to the tier default.
    { CTM_TEST_FILE_TIMEOUT_MS: '0' },
    { CTM_TEST_FILE_TIMEOUT_MS: '-5' },
    { MEMDA_TEST_FILE_TIMEOUT_MS: 'abc' },
    { MEMDA_TEST_FILE_TIMEOUT_MS: '1.5' },
    { MEMDA_TEST_FILE_TIMEOUT_MS: '' },
    // CTM key present (even invalid) selects the CTM key; MEMDA is then ignored.
    { CTM_TEST_FILE_TIMEOUT_MS: 'bad', MEMDA_TEST_FILE_TIMEOUT_MS: '2000' },
  ];
  for (const { file, rel } of paths) {
    for (const env of envs) {
      const envKey = env.CTM_TEST_FILE_TIMEOUT_MS !== undefined ? 'CTM_TEST_FILE_TIMEOUT_MS' : 'MEMDA_TEST_FILE_TIMEOUT_MS';
      const budget = libTestEnv.fileTimeoutMsFor(rel, { env, envKey });
      // The guard is min(budget, launcher stall grace) x 0.9 -- see tools/wait-for.js.
      const expected = Math.floor(HANG_GUARD_FRACTION * Math.min(budget, Math.max(POST_TEST_STALL_GRACE_FLOOR_MS, Math.floor(budget / 2))));
      assert.equal(hangGuardMsFor(file, { env }), expected, `${file} ${JSON.stringify(env)}`);
    }
  }

  const source = require('node:fs').readFileSync(require.resolve('../tools/wait-for'), 'utf8');
  const requires = [...source.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
  assert.deepEqual(requires.filter((spec) => !spec.startsWith('node:')), []);
});

// ---- The guard must fire before the launcher's silent-file stall kill ----
test('the hang guard sits under the launcher post-test-stall grace (unit 27000, integration 135000, e2e/slow 405000)', () => {
  const env = {};
  assert.equal(hangGuardMsFor(`/x/${CTM_DIR}/tests-integration/a.test.js`, { env }), 135000);
  assert.equal(hangGuardMsFor(`/x/${CTM_DIR}/tests/a.test.js`, { env }), 27000);
  assert.equal(hangGuardMsFor(`/x/${CTM_DIR}/tests-e2e/a.test.js`, { env }), 405000);
  assert.equal(hangGuardMsFor('/x/memda/tests-slow/a.test.js', { env }), 405000);
  // An env budget override runs through the same formula:
  // min(100000, max(30000, floor(100000 / 2))) * 0.9 == 45000.
  assert.equal(hangGuardMsFor(`/x/${CTM_DIR}/tests/a.test.js`, { env: { CTM_TEST_FILE_TIMEOUT_MS: '100000' } }), 45000);
});

// parity: hangGuardMsFor ships in the create-memda runtime payload, so it cannot
// require tools/test-process-launcher.js -- it duplicates the launcher's stall-grace floor
// (DEFAULT_POST_TEST_STALL_GRACE_MS). This test holds the duplicate against the launcher's
// REAL code: TestProcessLauncher is exported, so construct it with no postTestStallGraceMs
// (the production shape) and read effectivePostTestStallGraceMs -- the exact function that
// decides when a silent file is killed.
test('hangGuardMsFor < the launcher effective post-test-stall grace for every tier budget', () => {
  const { TestProcessLauncher } = require('../tools/test-process-launcher');
  const launcher = new TestProcessLauncher();
  assert.equal(launcher.postTestStallGraceMsExplicit, false, 'no explicit grace -> tier-scaled path');

  // The duplicated floor must equal the launcher's real default: with no explicit grace and
  // a zero budget, effectivePostTestStallGraceMs returns exactly DEFAULT_POST_TEST_STALL_GRACE_MS.
  assert.equal(POST_TEST_STALL_GRACE_FLOOR_MS, launcher.effectivePostTestStallGraceMs(0));

  const TIER_PATH = {
    unit: 'tests/a.test.js',
    integration: 'tests-integration/a.test.js',
    e2e: 'tests-e2e/a.test.js',
    slow: 'tests-slow/a.test.js',
  };
  for (const [tier, budget] of Object.entries(TIER_FILE_TIMEOUT_MS)) {
    const grace = launcher.effectivePostTestStallGraceMs(budget);
    const guard = hangGuardMsFor(`/x/proj/${TIER_PATH[tier]}`, { env: {} });
    assert.ok(guard < grace, `${tier}: guard ${guard} must be under launcher grace ${grace}`);
    assert.equal(guard, Math.floor(HANG_GUARD_FRACTION * Math.min(budget, grace)), `${tier} formula`);
  }
});

test('an explicit null/NaN timeoutMs (hangGuardMsFor() under a bundle runner) takes the default budget, not one attempt', async () => {
  // Regression: `{ timeoutMs: hangGuardMsFor() }` is null when process.argv[1] is not a test file;
  // floor(null / 25) + 1 === 1 made it a single-attempt wait that failed whenever the first poll
  // was slow (tests/hosted-sync-worker-session-scope.test.js "not satisfied within nullms").
  for (const timeoutMs of [null, Number.NaN]) {
    let calls = 0;
    const value = await waitFor(() => { calls += 1; return calls >= 3 ? 'ready' : false; }, {
      timeoutMs,
      label: `third poll (${timeoutMs})`,
      setTimeoutFn: (fn) => setImmediate(fn),
    });
    assert.equal(value, 'ready');
    assert.equal(calls, 3);
  }
});
