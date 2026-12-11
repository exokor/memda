'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createRuntimeGoalContinuationDispatcher,
  resolveStartupTaskContext,
} = require('../lib/runtime-goal-continuation-dispatcher');

function registry() {
  const pending = new Map();
  return {
    pending,
    enqueueGoalContinuation(goalId, context) {
      if (pending.has(goalId)) return false;
      pending.set(goalId, context);
      return true;
    },
    takeGoalContinuation(goalId) { const value = pending.get(goalId); pending.delete(goalId); return value; },
  };
}

test('startup recovery context comes from the persisted session cwd, including parked sessions', () => {
  const calls = [];
  const resolved = resolveStartupTaskContext({
    getStartupTask(sessionId, options) {
      calls.push({ sessionId, options });
      return { cwd: ' /workspace/external ' };
    },
  }, { sessionId: 'session-1', reason: 'startup_recovery' });

  assert.deepEqual(calls, [{ sessionId: 'session-1', options: { includeParked: true } }]);
  assert.deepEqual(resolved, {
    sessionId: 'session-1', reason: 'startup_recovery', cwd: '/workspace/external',
  });
});

test('dispatcher authenticates through fixed Memda request seam, dedupes in-flight, and consumes only after success', async () => {
  const work = registry();
  const calls = [];
  let release;
  const delivered = new Promise((resolve) => { release = resolve; });
  const dispatcher = createRuntimeGoalContinuationDispatcher({
    registry: work,
    resolveContext: async (context) => ({ ...context, cwd: '/workspace/external' }),
    requestMemdaData: async (...args) => { calls.push(args); await delivered; },
    schedule: () => { throw new Error('unexpected retry'); },
  });

  assert.equal(dispatcher.dispatch('goal-1', { sessionId: 'session-1', reason: 'startup_recovery' }), true);
  assert.equal(dispatcher.dispatch('goal-1', { sessionId: 'session-1' }), false);
  await new Promise(setImmediate);
  assert.equal(work.pending.has('goal-1'), true);
  assert.deepEqual(calls[0], [
    '/api/memda/coding/goals/goal-1/recover',
    { method: 'POST', body: {
      ctmSessionId: 'session-1', reason: 'startup_recovery', cwd: '/workspace/external',
    } },
    10_000,
  ]);
  release();
  await dispatcher.drain();
  assert.equal(work.pending.has('goal-1'), false);
});

test('dispatcher uses bounded exponential retry, releases exhausted delivery claims for a later recovery scan, and cleanup cancels unref timers', async () => {
  const work = registry();
  const delays = [];
  const timers = [];
  const dispatcher = createRuntimeGoalContinuationDispatcher({
    registry: work,
    requestMemdaData: async () => { throw new Error('offline'); },
    maxAttempts: 3,
    retryBaseMs: 100,
    retryMaxMs: 150,
    schedule(fn, delay) {
      const timer = { fn, delay, unrefCalled: false, cleared: false, unref() { this.unrefCalled = true; } };
      delays.push(delay);
      timers.push(timer);
      return timer;
    },
    clearSchedule(timer) { timer.cleared = true; },
  });

  dispatcher.dispatch('goal-2', { sessionId: 'session-2' });
  await new Promise(setImmediate);
  assert.deepEqual(delays, [100]);
  assert.equal(timers[0].unrefCalled, true);
  timers[0].fn();
  await new Promise(setImmediate);
  assert.deepEqual(delays, [100, 150]);
  timers[1].fn();
  await dispatcher.drain();
  assert.equal(work.pending.has('goal-2'), false);
  assert.equal(dispatcher.dispatch('goal-2', { sessionId: 'session-2' }), true,
    'a later durable recovery scan must be able to admit a fresh delivery generation');

  dispatcher.dispatch('goal-3', { sessionId: 'session-3' });
  await new Promise(setImmediate);
  dispatcher.close();
  assert.equal(timers.at(-1).cleared, true);
});
