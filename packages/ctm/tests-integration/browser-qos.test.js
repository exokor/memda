'use strict';
const assert = require('node:assert');
const test = require('node:test');
const { createBrowserQosScheduler, createPriorityDefer } = require('../public/js/browser-qos');

test('priority defer fallback always crosses a browser task boundary', () => {
  const tasks = [];
  const calls = [];
  const defer = createPriorityDefer({
    scheduler: null,
    setTimeout: fn => { tasks.push(fn); return tasks.length; },
  });
  defer(() => calls.push('visible'), 'visible');
  assert.deepEqual(calls, []);
  assert.equal(tasks.length, 1);
  tasks.shift()();
  assert.deepEqual(calls, ['visible']);
});

test('prioritizes input work and supersedes stale keyed work', async () => {
  const deferred = []; const calls = []; let clock = 0;
  const qos = createBrowserQosScheduler({ now: () => clock++, budgetMs: 8, defer: (fn) => deferred.push(fn) });
  qos.schedule('order', 'background', () => calls.push('old'));
  qos.schedule('order', 'background', () => calls.push('new'));
  qos.schedule('input', 'user-blocking', () => calls.push('input'));
  while (deferred.length) await deferred.shift()();
  assert.deepStrictEqual(calls, ['input', 'new']);
  assert.strictEqual(qos.snapshot().queueDepth, 0);
  assert.strictEqual(qos.snapshot().keyedJobs, 0);
  assert.deepStrictEqual(qos.snapshot().totals, {
    scheduled: 3,
    completed: 2,
    superseded: 1,
    aborted: 0,
    failed: 0,
    slices: 2,
    overBudget: 0,
  });
  assert.strictEqual(qos.snapshot().maxQueueDepth, 2);
});

test('continuations yield cooperatively without losing the job', async () => {
  const deferred = []; const calls = []; let clock = 0;
  const qos = createBrowserQosScheduler({ now: () => clock += 5, budgetMs: 8, defer: (fn) => deferred.push(fn) });
  qos.schedule('slice', 'visible', () => { calls.push(1); return () => calls.push(2); });
  while (deferred.length) await deferred.shift()();
  assert.deepStrictEqual(calls, [1, 2]);
});

test('a continuation can force a new browser task even before the time budget expires', async () => {
  const deferred = []; const calls = [];
  const qos = createBrowserQosScheduler({ now: () => 1, budgetMs: 8, defer: (fn) => deferred.push(fn) });
  qos.schedule('repair', 'visible', ({ yieldNow }) => {
    calls.push('first');
    yieldNow();
    return () => calls.push('second');
  });
  assert.equal(deferred.length, 1);
  await deferred.shift()();
  assert.deepStrictEqual(calls, ['first']);
  assert.equal(deferred.length, 1, 'continuation must run in a fresh browser task');
  await deferred.shift()();
  assert.deepStrictEqual(calls, ['first', 'second']);
});

test('each synchronous leaf runs in its own browser task even under budget', async () => {
  const deferred = [];
  const calls = [];
  const qos = createBrowserQosScheduler({
    now: () => 1,
    budgetMs: 8,
    defer: (fn) => deferred.push(fn),
  });
  qos.schedule('first', 'visible', () => calls.push('first'));
  qos.schedule('second', 'visible', () => calls.push('second'));
  assert.equal(deferred.length, 1);
  await deferred.shift()();
  assert.deepEqual(calls, ['first']);
  assert.equal(deferred.length, 1, 'second leaf must be deferred to a fresh task');
  await deferred.shift()();
  assert.deepEqual(calls, ['first', 'second']);
});

test('reports a non-cooperative synchronous leaf that exceeds the budget', async () => {
  const deferred = [];
  const overBudget = [];
  let clock = 0;
  const qos = createBrowserQosScheduler({
    now: () => clock,
    budgetMs: 8,
    defer: (fn) => deferred.push(fn),
    onOverBudget: row => overBudget.push(row),
  });
  qos.schedule('slow-leaf', 'visible', ({ setLabel }) => { setLabel('viewport-scan'); clock += 20; });
  await deferred.shift()();
  assert.deepEqual(overBudget, [{
    key: 'slow-leaf',
    priority: 'visible',
    label: 'viewport-scan',
    elapsedMs: 20,
    budgetMs: 8,
  }]);
  assert.equal(qos.snapshot().totals.overBudget, 1);
  assert.equal(qos.snapshot().maxLeafMs, 20);
});

test('a keyed continuation remains supersedable between slices', async () => {
  const deferred = []; const calls = []; let clock = 0;
  const qos = createBrowserQosScheduler({ now: () => clock += 5, budgetMs: 8, defer: (fn) => deferred.push(fn) });
  const stale = qos.schedule('status', 'background', () => {
    calls.push('stale-first');
    return () => calls.push('stale-second');
  });

  await deferred.shift()();
  const current = qos.schedule('status', 'background', () => calls.push('current'));
  while (deferred.length) await deferred.shift()();

  assert.deepStrictEqual(calls, ['stale-first', 'current']);
  assert.deepStrictEqual(await stale.done, { aborted: true });
  assert.deepStrictEqual(await current.done, { aborted: false });
  assert.strictEqual(qos.snapshot().totals.superseded, 1);
  assert.strictEqual(qos.snapshot().totals.slices, 2);
});

test('a failed job reports its error without wedging later work', async () => {
  const deferred = []; const calls = []; const errors = []; let clock = 0;
  const qos = createBrowserQosScheduler({
    now: () => clock++,
    budgetMs: 8,
    defer: (fn) => deferred.push(fn),
    onError: (error, metadata) => errors.push([error.message, metadata.key]),
  });
  const failed = qos.schedule('bad', 'visible', () => { throw new Error('broken'); });
  qos.schedule('good', 'visible', () => calls.push('good'));
  while (deferred.length) await deferred.shift()();

  assert.deepStrictEqual(errors, [['broken', 'bad']]);
  assert.strictEqual((await failed.done).error.message, 'broken');
  assert.deepStrictEqual(calls, ['good']);
  assert.strictEqual(qos.snapshot().running, false);
  assert.strictEqual(qos.snapshot().totals.failed, 1);
  assert.strictEqual(qos.snapshot().totals.completed, 1);
});

test('manual abort releases keyed ownership before the queue drains', async () => {
  const deferred = [];
  const qos = createBrowserQosScheduler({ defer: (fn) => deferred.push(fn) });
  const job = qos.schedule('status', 'background', () => assert.fail('aborted work must not run'));
  job.abort();
  assert.strictEqual(qos.snapshot().keyedJobs, 0);
  while (deferred.length) await deferred.shift()();
  assert.deepStrictEqual(await job.done, { aborted: true });
  assert.strictEqual(qos.snapshot().totals.aborted, 1);
});

test('sustained keyed supersession keeps the physical queue bounded', async () => {
  const deferred = [];
  const calls = [];
  const qos = createBrowserQosScheduler({ defer: (fn) => deferred.push(fn) });
  for (let revision = 1; revision <= 10_000; revision += 1) {
    qos.schedule('codex-repair', 'background', () => calls.push(revision));
  }
  const before = qos.snapshot();
  assert.equal(before.queueDepth, 1);
  assert.equal(before.physicalQueueDepth, 1);
  assert.equal(before.maxPhysicalQueueDepth, 1);
  while (deferred.length) await deferred.shift()();
  assert.deepEqual(calls, [10_000]);
  assert.equal(qos.snapshot().physicalQueueDepth, 0);
});
