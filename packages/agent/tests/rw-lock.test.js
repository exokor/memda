'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { RwLock, lockModeForTool } = require('../coding/rw-lock');

test('RwLock allows parallel readers and serializes waiting writer before later readers', async () => {
  const lock = new RwLock();
  const order = [];
  const releaseRead1 = await lock.acquire('read');
  const releaseRead2 = await lock.acquire('read');

  const writer = lock.acquire('exclusive').then((release) => {
    order.push('writer');
    return release;
  });
  const lateReader = lock.acquire('read').then((release) => {
    order.push('late-reader');
    return release;
  });

  await Promise.resolve();
  assert.deepEqual(order, []);
  releaseRead1();
  await Promise.resolve();
  assert.deepEqual(order, []);
  releaseRead2();
  const releaseWriter = await writer;
  assert.deepEqual(order, ['writer']);
  releaseWriter();
  const releaseLateReader = await lateReader;
  assert.deepEqual(order, ['writer', 'late-reader']);
  releaseLateReader();
});

test('lockModeForTool classifies reads and writes', () => {
  assert.equal(lockModeForTool('read_file'), 'read');
  assert.equal(lockModeForTool('grep_files'), 'read');
  assert.equal(lockModeForTool('edit_file'), 'exclusive');
  assert.equal(lockModeForTool('run_shell'), 'exclusive');
});

test('RwLock removes an aborted exclusive waiter without granting it later', async () => {
  const lock = new RwLock();
  const releaseActive = await lock.acquire('exclusive');
  const abortController = new AbortController();
  const waiting = lock.acquire('exclusive', { signal: abortController.signal }).then(
    () => 'granted',
    (error) => error.message,
  );

  abortController.abort(new Error('turn tool abort'));
  // No "Promise.race with a timer" here: the abort rejection is the terminal
  // event, so awaiting the waiter waits on exactly the state asserted next, with
  // the unit tier's file timeout bounding an abort that never arrives. The
  // fake "still waiting" timer that used to race it only ever proved the host
  // delivered a 30 ms sleep.
  const outcome = await waiting;
  assert.equal(outcome, 'turn tool abort');
  assert.equal(lock.state.pending, 0);

  releaseActive();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await Promise.race([waiting, Promise.resolve('not granted')]), 'turn tool abort');
});

test('RwLock never drains another waiter whose shared signal is already aborted', async () => {
  const lock = new RwLock();
  const releaseActiveReader = await lock.acquire('read');
  const abortController = new AbortController();
  const writer = lock.acquire('exclusive', { signal: abortController.signal }).then(
    () => 'writer granted',
    (error) => error.message,
  );
  const readerBehindWriter = lock.acquire('read', { signal: abortController.signal }).then(
    () => 'reader granted',
    (error) => error.message,
  );

  abortController.abort(new Error('shared turn abort'));
  assert.equal(await writer, 'shared turn abort');
  assert.equal(await readerBehindWriter, 'shared turn abort');
  assert.deepEqual(lock.state, { activeReaders: 1, activeWriter: false, pending: 0 });
  releaseActiveReader();
});
