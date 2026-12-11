'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  TaskConcurrencyLimiter,
  sliceForkTurns,
  taskResidencyForAgent,
} = require('../coding/task-tool');

test('TaskConcurrencyLimiter lets readers overlap and keeps writer exclusive', async () => {
  const limiter = new TaskConcurrencyLimiter({ maxConcurrent: 2, maxTotal: 10 });
  const releaseReader = await limiter.acquire({ taskId: 'r1', writer: false });
  const writerPromise = limiter.acquire({ taskId: 'w1', writer: true });
  let writerStarted = false;
  writerPromise.then(() => { writerStarted = true; });
  await Promise.resolve();
  assert.equal(writerStarted, false);
  releaseReader();
  const releaseWriter = await writerPromise;
  assert.equal(writerStarted, true);
  releaseWriter();
});

test('TaskConcurrencyLimiter gives queued writers priority over later readers', async () => {
  const limiter = new TaskConcurrencyLimiter({ maxConcurrent: 2, maxTotal: 10 });
  const order = [];
  const releaseReader = await limiter.acquire({ taskId: 'r1', writer: false });
  const writerPromise = limiter.acquire({ taskId: 'w1', writer: true }).then((release) => {
    order.push('writer');
    return release;
  });
  const laterReaderPromise = limiter.acquire({ taskId: 'r2', writer: false }).then((release) => {
    order.push('later-reader');
    return release;
  });

  await Promise.resolve();
  assert.deepEqual(order, []);
  releaseReader();

  const releaseWriter = await writerPromise;
  assert.deepEqual(order, ['writer']);
  releaseWriter();

  const releaseLaterReader = await laterReaderPromise;
  assert.deepEqual(order, ['writer', 'later-reader']);
  releaseLaterReader();
});

test('TaskConcurrencyLimiter enforces maxTotal', async () => {
  const limiter = new TaskConcurrencyLimiter({ maxConcurrent: 1, maxTotal: 1 });
  const release = await limiter.acquire({ taskId: 'one' });
  await assert.rejects(() => limiter.acquire({ taskId: 'two' }), /Task limit exceeded/);
  release();
});

test('sliceForkTurns repairs orphaned tool result/use boundaries', () => {
  const messages = [
    { role: 'tool', content: 'orphan result' },
    { role: 'user', content: 'keep' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'dangling' }] },
  ];
  assert.deepEqual(sliceForkTurns(messages, 'all'), [{ role: 'user', content: 'keep' }]);
  assert.equal(taskResidencyForAgent({ mode: 'review' }), 'reader');
  assert.equal(taskResidencyForAgent({ mode: 'build' }), 'writer');
});
