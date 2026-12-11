'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  deadlineBudgetMs,
  runWithAsyncDeadline,
} = require('../lib/db-owner-op-deadline');

test('R3-B2 DB-owner async deadlines use an operation-class floor', () => {
  assert.equal(deadlineBudgetMs(500, { opClass: 'bulk' }), 10_000);
  assert.equal(deadlineBudgetMs(500, { opClass: 'background' }), 30_000);
  assert.equal(deadlineBudgetMs(500, { opClass: 'interactive' }), 60_000);
  assert.equal(deadlineBudgetMs(10_000, { opClass: 'bulk' }), 80_000);
});

test('R3-B2 async deadline runner applies the bulk floor when no override is supplied', async () => {
  let armedFor = 0;
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const running = runWithAsyncDeadline({
    op: 'bulk-op', expectedMs: 500, opClass: 'bulk', body: () => blocked,
    setTimer: (_callback, delay) => { armedFor = delay; return { unref() {} }; },
    clearTimer() {},
  });
  assert.equal(armedFor, 10_000);
  release('ok');
  assert.equal(await running, 'ok');
});

test('a never-settling async body rejects with attributed OP_DEADLINE', async () => {
  await assert.rejects(
    runWithAsyncDeadline({
      op: 'neverSettles',
      expectedMs: 1,
      minimumMs: 5,
      dispatchStack: 'dispatch stack',
      body: () => new Promise(() => {}),
    }),
    (error) => error
      && error.code === 'OP_DEADLINE'
      && error.op === 'neverSettles'
      && error.dispatchStack === 'dispatch stack'
      && error.budgetMs === 8,
  );
});

test('sync bodies are not needlessly armed with a deadline timer', async () => {
  let timers = 0;
  const result = await runWithAsyncDeadline({
    op: 'sync',
    expectedMs: 1,
    body: () => 42,
    setTimer: () => { timers += 1; },
  });
  assert.equal(result, 42);
  assert.equal(timers, 0);
});

test('deadline revokes the operation lease before a late continuation resumes', async () => {
  let leaseLive = true;
  let release;
  let mutations = 0;
  const blocked = new Promise((resolve) => { release = resolve; });
  const running = runWithAsyncDeadline({
    op: 'lateContinuation',
    expectedMs: 1,
    minimumMs: 5,
    onDeadline: () => { leaseLive = false; },
    body: async () => {
      await blocked;
      if (leaseLive) mutations += 1;
    },
  });

  await assert.rejects(running, { code: 'OP_DEADLINE' });
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(mutations, 0, 'the abandoned continuation observes a revoked lease');
});
