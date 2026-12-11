'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { BackgroundLane, createBackgroundLanes } = require('../lib/background-lanes');

test('BackgroundLane enforces concurrency and drains queued work', async () => {
  const lane = new BackgroundLane('cpu', { concurrency: 1, maxDepth: 5 });
  const order = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });

  const first = lane.run('first', async () => {
    order.push('first:start');
    await firstGate;
    order.push('first:end');
    return 1;
  });
  const second = lane.run('second', async () => {
    order.push('second');
    return 2;
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['first:start']);
  releaseFirst();
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
  assert.deepEqual(order, ['first:start', 'first:end', 'second']);
  assert.equal(lane.getStatus().idle, true);
  assert.equal(lane.getStatus().completed, 2);
});

test('BackgroundLane rejects when max depth is exceeded', async () => {
  const lane = new BackgroundLane('bounded', { concurrency: 1, maxDepth: 1 });
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const first = lane.run('first', () => firstGate);
  const queued = lane.run('queued', () => 'queued');
  await assert.rejects(
    () => lane.run('overflow', () => 'overflow'),
    (err) => err && err.code === 'MEMDA_BACKGROUND_LANE_FULL'
  );
  releaseFirst();
  await first;
  assert.equal(await queued, 'queued');
});

test('BackgroundLaneSet creates named lanes lazily', async () => {
  const lanes = createBackgroundLanes({ light: { concurrency: 2 } });
  const value = await lanes.run('heavy', 'probe', () => 42, { lane: { concurrency: 1 } });
  assert.equal(value, 42);
  const status = lanes.getStatus();
  assert.ok(status.some((lane) => lane.name === 'light'));
  assert.ok(status.some((lane) => lane.name === 'heavy'));
  lanes.close();
});
