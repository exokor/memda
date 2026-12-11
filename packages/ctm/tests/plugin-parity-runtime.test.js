'use strict';

// @test-inputs: ../lib/plugin-parity/runtime.js

// Part B: the parity RUNTIME — single-flight reconcile runs, the sticky restart-pending
// bit, the two automatic triggers gated by CTM_PLUGIN_PARITY, and the owner's Fix (which alone may
// ask for a restart, and only when something was installed).
//
// Tier: UNIT. `reconcileFn`, `scheduleRestart`, `readExpected`, `inventory` and the clock are all
// injected, so this file spawns no process, opens no socket and slews no real time. Ids are neutral
// placeholders (`example-alpha`), never a real plugin, repo, machine or company.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const runtime = require('../lib/plugin-parity/runtime');

function summaryOf(over = {}) {
  return {
    at: 1,
    trigger: 'register',
    installed: [],
    failed: [],
    needsSource: [],
    disabledExtras: [],
    pendingRestart: false,
    ...over,
  };
}

/** A controllable promise, so a run can be held open while a second call arrives. */
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

/** A runtime whose reconcileFn records every call and answers the summaries fed to `feed`. */
function makeRuntime(over = {}) {
  const calls = [];
  const restartCalls = [];
  const feed = [];
  const runtimeUnderTest = runtime.createParityRuntime({
    readExpected: () => ({ v: 1, plugins: [{ id: 'example-alpha', version: '1.0.0' }] }),
    inventory: () => ({ host: 'ctm', bootedAt: 1, plugins: [] }),
    reconcileFn: (options) => {
      calls.push(options);
      const next = feed.length ? feed.shift() : null;
      if (next && typeof next.then === 'function') return next;
      return Promise.resolve(next || summaryOf({ trigger: options.trigger }));
    },
    scheduleRestart: (args) => { restartCalls.push(args); return Promise.resolve({ status: 'scheduled' }); },
    now: () => 42,
    ...over,
  });
  return { runtime: runtimeUnderTest, calls, restartCalls, feed };
}

// ---- the run contract ---------------------------------------------------------------------------

describe('runtime — what a run passes to reconcile', () => {
  test('run passes the expected set, the inventory, the trigger and the clock', async () => {
    const { runtime: r, calls } = makeRuntime();
    const out = await r.run('register');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].expected, { v: 1, plugins: [{ id: 'example-alpha', version: '1.0.0' }] });
    assert.deepEqual(calls[0].inventory, { host: 'ctm', bootedAt: 1, plugins: [] });
    assert.equal(calls[0].trigger, 'register');
    assert.equal(calls[0].now(), 42);
    assert.equal(out.trigger, 'register');
    assert.equal(r.lastSummary(), out);
  });

  test('an unreadable readExpected/inventory is null, never a throw', async () => {
    const { runtime: r, calls } = makeRuntime({
      readExpected: () => { throw new Error('no store'); },
      inventory: () => { throw new Error('no host'); },
    });
    await r.run('boot');
    assert.equal(calls[0].expected, null);
    assert.equal(calls[0].inventory, null);
  });

  test('no run yet: lastSummary() is null and pendingRestart() is false', () => {
    const { runtime: r } = makeRuntime();
    assert.equal(r.lastSummary(), null);
    assert.equal(r.pendingRestart(), false);
  });

  test('run defaults to the register trigger', async () => {
    const { runtime: r, calls } = makeRuntime();
    await r.run();
    assert.equal(calls[0].trigger, 'register');
  });
});

// ---- single-flight ------------------------------------------------------------------------------

describe('runtime — single-flight', () => {
  test('two concurrent runs reconcile once, plus exactly ONE follow-up for the mid-run call', async () => {
    const { runtime: r, calls, feed } = makeRuntime();
    const first = deferred();
    const second = deferred();
    feed.push(first.promise, second.promise);

    const p1 = r.run('register');
    const p2 = r.run('register');
    assert.strictEqual(p1, p2, 'a second call while one runs returns the RUNNING promise');
    assert.equal(calls.length, 1, 'the second call does not start a second reconcile');

    first.resolve(summaryOf({ trigger: 'register', mark: 'first' }));
    await tick();
    assert.equal(calls.length, 2, 'the mid-run call scheduled exactly one follow-up');

    second.resolve(summaryOf({ trigger: 'register', mark: 'second' }));
    const out = await p1;
    assert.equal(out.mark, 'second', 'the running promise resolves to the last summary run');
    assert.equal(r.lastSummary().mark, 'second');
  });

  test('three calls mid-run still schedule only ONE follow-up', async () => {
    const { runtime: r, calls, feed } = makeRuntime();
    const first = deferred();
    const second = deferred();
    feed.push(first.promise, second.promise);

    const p1 = r.run('boot');
    r.run('register');
    r.run('register');
    first.resolve(summaryOf({ trigger: 'boot' }));
    await tick();
    assert.equal(calls.length, 2, 'exactly one follow-up, not two');
    second.resolve(summaryOf({ trigger: 'register' }));
    await p1;
  });

  test('the follow-up runs the LATEST requested trigger', async () => {
    const { runtime: r, calls, feed } = makeRuntime();
    const first = deferred();
    const second = deferred();
    feed.push(first.promise, second.promise);

    const p1 = r.run('boot');
    r.run('register');
    r.run('fix');
    first.resolve(summaryOf({ trigger: 'boot' }));
    await tick();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].trigger, 'fix', 'the last mid-run trigger wins');
    second.resolve(summaryOf({ trigger: 'fix' }));
    await p1;
  });

  test('a run that rejects releases the lock, so the next call runs', async () => {
    const { runtime: r, calls } = makeRuntime({
      reconcileFn: (options) => {
        calls.push(options);
        return calls.length === 1 ? Promise.reject(new Error('boom')) : Promise.resolve(summaryOf());
      },
    });
    await assert.rejects(() => r.run('boot'), /boom/);
    await r.run('boot');
    assert.equal(calls.length, 2);
  });
});

// ---- The flag gates the automatic triggers, never Fix ------------------------------------

describe('runtime — CTM_PLUGIN_PARITY', () => {
  test('disabled: boot and register resolve null WITHOUT reconciling', async () => {
    const { runtime: r, calls } = makeRuntime({ enabled: () => false });
    assert.equal(await r.run('boot'), null);
    assert.equal(await r.run('register'), null);
    assert.equal(calls.length, 0);
    assert.equal(r.lastSummary(), null);
  });

  test('disabled: fix STILL reconciles (the owner asked)', async () => {
    const { runtime: r, calls } = makeRuntime({ enabled: () => false });
    await r.fix();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].trigger, 'fix');
  });

  test('an enabled() that throws is treated as ON', async () => {
    const { runtime: r, calls } = makeRuntime({ enabled: () => { throw new Error('unreadable'); } });
    await r.run('boot');
    assert.equal(calls.length, 1);
  });
});

// ---- pendingRestart is sticky; only Fix schedules a restart -------------------------------

describe('runtime — restart', () => {
  test('an install sets pendingRestart() true and it stays true', async () => {
    const { runtime: r, feed } = makeRuntime();
    feed.push(summaryOf({ installed: ['example-alpha'] }), summaryOf({ installed: [] }));
    await r.run('register');
    assert.equal(r.pendingRestart(), true);
    await r.run('register');
    assert.equal(r.pendingRestart(), true, 'sticky: a later empty run does not clear it');
  });

  test('boot and register NEVER call scheduleRestart, even after an install', async () => {
    const { runtime: r, restartCalls, feed } = makeRuntime();
    feed.push(summaryOf({ installed: ['example-alpha'] }), summaryOf({ installed: ['example-alpha'] }));
    await r.run('boot');
    await r.run('register');
    assert.equal(restartCalls.length, 0);
    assert.equal(r.pendingRestart(), true);
  });

  test('fix with an install schedules exactly ONE restart with reason plugin_parity', async () => {
    const { runtime: r, restartCalls, feed } = makeRuntime();
    feed.push(summaryOf({ trigger: 'fix', installed: ['example-alpha'] }));
    const out = await r.fix();
    assert.equal(restartCalls.length, 1);
    assert.deepEqual(restartCalls[0], { reason: 'plugin_parity' });
    assert.equal(out.summary.installed[0], 'example-alpha');
    assert.deepEqual(out.restart, { status: 'scheduled' });
  });

  test('fix with nothing to install schedules NOTHING and reports restart: null', async () => {
    const { runtime: r, restartCalls, feed } = makeRuntime();
    feed.push(summaryOf({ trigger: 'fix', installed: [] }));
    const out = await r.fix();
    assert.equal(restartCalls.length, 0);
    assert.equal(out.restart, null);
  });

  test('fix reports a scheduler that throws rather than losing the summary', async () => {
    const { runtime: r, feed } = makeRuntime({
      scheduleRestart: () => { throw new Error('no idle slot'); },
    });
    feed.push(summaryOf({ trigger: 'fix', installed: ['example-alpha'] }));
    const out = await r.fix();
    assert.equal(out.summary.installed[0], 'example-alpha');
    assert.equal(out.restart.scheduled, false);
    assert.equal(out.restart.reason, 'schedule_failed');
    assert.match(out.restart.detail, /no idle slot/);
  });
});

// ---- the process singleton ----------------------------------------------------------------------

describe('runtime — process singleton', () => {
  test('setSharedRuntime publishes a usable runtime; an unusable one reads null', () => {
    runtime._resetSharedForTests();
    assert.equal(runtime.sharedRuntime(), null);
    const good = makeRuntime().runtime;
    assert.equal(runtime.setSharedRuntime(good), good);
    assert.equal(runtime.sharedRuntime(), good);
    assert.equal(runtime.setSharedRuntime({}), null, 'a non-runtime is not published');
    assert.equal(runtime.sharedRuntime(), null);
    runtime._resetSharedForTests();
  });

  test('createParityRuntime works with NO deps (defaults reconcile against a null expectation)', async () => {
    const r = runtime.createParityRuntime();
    // The built-in default reconcileFn runs the real reconcile, whose null/absent expectation is a
    // no-op summary — never a throw and never an install.
    const out = await r.run('boot');
    assert.equal(out.trigger, 'boot');
    assert.deepEqual(out.installed, []);
    assert.equal(r.lastSummary(), out);
    assert.equal(r.pendingRestart(), false);
  });
});
