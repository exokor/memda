'use strict';

// The worktree worker's two queue bounds, driven through the REAL worker file and the REAL client.
//
// Why this exists: `projectRows` decodes `~/.claude/projects` (thousands of entries on a long-lived
// box) on the worker's single serial lane. Every waiting request holds its own copy of the entry
// list, and the worker runs under a fixed `--max-old-space-size`
// (packages/shared/memory-profile.js 'ctm.worktreeWorker'), so a queue that grows with the arrival
// rate ends in "FATAL ERROR: Reached heap limit" -- which takes down every in-flight request on the
// lane with CTM_WORKTREE_WORKER_EXIT. Two bounds stop that:
//   * a request whose caller is already gone is dropped AT DEQUEUE (the client's `cancel` normally
//     removes it first, but a lost cancel must not make the lane run work nobody is waiting for), and
//   * the queue refuses new requests past CTM_WORKTREE_WORKER_MAX_INTERACTIVE_QUEUE with a typed error instead of
//     growing without bound.
// Both are observed off the worker's OWN messages and status (the same port-order technique
// tests/worktree-worker-queue.test.js uses), never a wall-clock comparison.
//
// The op used is the test-only `__testSleep` (workers/worktree-worker.js), so no git and no repo are
// involved; `projectRows` is classified interactive, which is what these requests simulate.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createWorktreeWorkerClient } = require('../lib/worktree-worker-client');
const { waitFor } = require('../../../tools/wait-for');

const GENEROUS_TIMEOUT_MS = 60_000;
const WAIT_TIMEOUT_MS = 10_000;

let savedEnv;
before(() => {
  savedEnv = {
    NODE_ENV: process.env.NODE_ENV,
    CTM_WORKTREE_WORKER_TEST_OPS: process.env.CTM_WORKTREE_WORKER_TEST_OPS,
    CTM_WORKTREE_WORKER_MAX_INTERACTIVE_QUEUE: process.env.CTM_WORKTREE_WORKER_MAX_INTERACTIVE_QUEUE,
  };
  process.env.NODE_ENV = 'test';
  process.env.CTM_WORKTREE_WORKER_TEST_OPS = '1';
});
after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// A snapshot produced by the worker itself (`{type:'status'}` -> `{type:'status'}` reply).
function statusProbe(client) {
  return new Promise((resolve) => {
    const onMessage = (message) => {
      if (message?.type !== 'status') return;
      client.worker.off('message', onMessage);
      resolve(message.status);
    };
    client.worker.on('message', onMessage);
    client.worker.postMessage({ type: 'status' });
  });
}

// Every `{stage:'test-start'}` the worker itself emits, straight off its port. A task that never
// started is only observable here.
function watchTestStarts(client) {
  const tags = [];
  const onMessage = (message) => {
    if (message?.type === 'progress' && message?.event?.stage === 'test-start') tags.push(message.event.tag);
  };
  client.worker.on('message', onMessage);
  return { tags, stop: () => client.worker.off('message', onMessage) };
}

function watchErrorCodes(client) {
  const codes = [];
  const onMessage = (message) => {
    if (message?.type === 'response' && message.error?.code) codes.push(message.error.code);
  };
  client.worker.on('message', onMessage);
  return { codes, stop: () => client.worker.off('message', onMessage) };
}

function startProbe() {
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, onProgress: (event) => { if (event?.stage === 'test-start') resolve(event); } };
}

// A request posted STRAIGHT onto the worker's port: no client-side pending entry, so no client
// timeout ever fires and no `cancel` ever follows. That is exactly the caller these bounds exist
// for -- one that is already gone.
function postRaw(client, requestId, payload, extra = {}) {
  client.worker.postMessage({ type: 'request', requestId, op: '__testSleep', payload, ...extra });
}

test('a request whose caller deadline passed is dropped at dequeue, never run', async (t) => {
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  await client.start();
  const watch = watchTestStarts(client);
  try {
    const blocker = startProbe();
    const running = client.request('__testSleep', { ms: 400, tag: 'blocker', interactive: true }, {
      timeoutMs: GENEROUS_TIMEOUT_MS, onProgress: blocker.onProgress,
    });
    await blocker.promise; // the lane is busy from here on

    // Enqueued behind the blocker with a deadline that passed a minute ago.
    postRaw(client, 99000001, { ms: 5, tag: 'orphan' }, { deadlineMs: Date.now() - 60_000 });
    await running;

    await waitFor(async () => (await statusProbe(client)).expired >= 1, {
      timeoutMs: WAIT_TIMEOUT_MS, label: 'the orphaned request was dropped as expired',
    });
    const status = await statusProbe(client);
    t.diagnostic(`expired=${status.expired} dropped=${status.dropped} refused=${status.refused} queued=${status.queued}`);
    assert.deepEqual(watch.tags.filter((tag) => tag === 'orphan'), [],
      'a request nobody is waiting for must never reach runOp');
    assert.equal(status.dropped, 0, 'this was not a caller cancel -- nothing asked for it');
    assert.equal(status.queued, 0, 'neither queue keeps it');
  } finally {
    watch.stop();
    await client.close();
  }
});

test('a request with no deadline (an older caller) is still run', async (t) => {
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  await client.start();
  const watch = watchTestStarts(client);
  try {
    postRaw(client, 99000002, { ms: 5, tag: 'no-deadline' });
    await waitFor(() => watch.tags.includes('no-deadline'), {
      timeoutMs: WAIT_TIMEOUT_MS, label: 'a request without deadlineMs still runs',
    });
    const status = await statusProbe(client);
    assert.equal(status.expired, 0, 'nothing is expired when no deadline travelled with the request');
  } finally {
    watch.stop();
    await client.close();
  }
});

test('the queue refuses past CTM_WORKTREE_WORKER_MAX_INTERACTIVE_QUEUE with a typed error', async (t) => {
  const limit = 4;
  process.env.CTM_WORKTREE_WORKER_MAX_INTERACTIVE_QUEUE = String(limit);
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  const flood = 10;
  let errors = null;
  try {
    await client.start(); // the worker port exists only once the client is ready
    errors = watchErrorCodes(client);
    const blocker = startProbe();
    const running = client.request('__testSleep', { ms: 600, tag: 'blocker', interactive: true }, {
      timeoutMs: GENEROUS_TIMEOUT_MS, onProgress: blocker.onProgress,
    });
    await blocker.promise; // the lane is busy, so the flood can only queue

    for (let index = 0; index < flood; index += 1) {
      postRaw(client, 99100000 + index, { ms: 5, tag: `flood-${index}`, interactive: true }, { deadlineMs: Date.now() + GENEROUS_TIMEOUT_MS });
    }

    await waitFor(async () => (await statusProbe(client)).refused >= flood - limit, {
      timeoutMs: WAIT_TIMEOUT_MS, label: 'the flood was refused past the bound',
    });
    const status = await statusProbe(client);
    t.diagnostic(`refused=${status.refused} queued=${status.queued} maxQueue=${status.maxInteractiveQueue}`);
    assert.equal(status.maxInteractiveQueue, limit, 'the worker reports the bound it is enforcing');
    assert.ok(status.queued <= limit, `the queue must stay at or under ${limit}, saw ${status.queued}`);
    assert.ok(errors.codes.filter((code) => code === 'CTM_WORKTREE_WORKER_QUEUE_FULL').length >= flood - limit,
      `every refusal is typed, saw ${JSON.stringify(errors.codes)}`);
    assert.equal(errors.codes.filter((code) => code !== 'CTM_WORKTREE_WORKER_QUEUE_FULL').length, 0,
      'a refusal is the only failure the flood produces');
    await running;
  } finally {
    if (errors) errors.stop();
    await client.close();
  }
});

test('an empty queue accepts up to the bound (the refusal is not off-by-one)', async (t) => {
  const limit = 3;
  process.env.CTM_WORKTREE_WORKER_MAX_INTERACTIVE_QUEUE = String(limit);
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  let watch = null;
  try {
    await client.start();
    watch = watchTestStarts(client);
    const blocker = startProbe();
    const running = client.request('__testSleep', { ms: 400, tag: 'blocker', interactive: true }, {
      timeoutMs: GENEROUS_TIMEOUT_MS, onProgress: blocker.onProgress,
    });
    await blocker.promise;
    for (let index = 0; index < limit; index += 1) {
      postRaw(client, 99200000 + index, { ms: 5, tag: `fill-${index}`, interactive: true });
    }
    await waitFor(async () => (await statusProbe(client)).queued === limit, {
      timeoutMs: WAIT_TIMEOUT_MS, label: `exactly ${limit} requests wait`,
    });
    const status = await statusProbe(client);
    assert.equal(status.refused, 0, 'the bound itself is accepted');
    await running;
    await waitFor(() => watch.tags.filter((tag) => tag.startsWith('fill-')).length === limit, {
      timeoutMs: WAIT_TIMEOUT_MS, label: 'every accepted request ran',
    });
    t.diagnostic(`accepted=${limit} refused=0 maxQueue=${status.maxInteractiveQueue}`);
  } finally {
    if (watch) watch.stop();
    await client.close();
  }
});

test('a bound of 0 keeps the pre-bound behaviour (no refusals)', async (t) => {
  process.env.CTM_WORKTREE_WORKER_MAX_INTERACTIVE_QUEUE = '0';
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  let errors = null;
  try {
    await client.start();
    errors = watchErrorCodes(client);
    const blocker = startProbe();
    const running = client.request('__testSleep', { ms: 400, tag: 'blocker', interactive: true }, {
      timeoutMs: GENEROUS_TIMEOUT_MS, onProgress: blocker.onProgress,
    });
    await blocker.promise;
    for (let index = 0; index < 12; index += 1) {
      postRaw(client, 99300000 + index, { ms: 5, tag: `open-${index}`, interactive: true });
    }
    await waitFor(async () => (await statusProbe(client)).queued === 12, {
      timeoutMs: WAIT_TIMEOUT_MS, label: 'all twelve wait -- 0 disables the bound',
    });
    const status = await statusProbe(client);
    t.diagnostic(`queued=${status.queued} maxQueue=${status.maxInteractiveQueue} refused=${status.refused}`);
    assert.equal(status.maxInteractiveQueue, 0);
    assert.equal(status.refused, 0);
    await running;
  } finally {
    if (errors) errors.stop();
    await client.close();
  }
});

// The bound must not cost the lane its liveness: after the queue is refused and drains, an ordinary
// client request still works. (`client.close()` in the tests above clears both queues, so this is
// the one that proves the refusals left no stale state on the pump.)
test('the lane still serves a normal request after a flood was refused', async (t) => {
  process.env.CTM_WORKTREE_WORKER_MAX_INTERACTIVE_QUEUE = '2';
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  try {
    await client.start();
    for (let index = 0; index < 8; index += 1) {
      postRaw(client, 99400000 + index, { ms: 1, tag: `noise-${index}`, interactive: true });
    }
    await waitFor(async () => (await statusProbe(client)).refused >= 1, {
      timeoutMs: WAIT_TIMEOUT_MS, label: 'the flood was refused',
    });
    const result = await client.request('__testSleep', { ms: 1, tag: 'after' }, { timeoutMs: GENEROUS_TIMEOUT_MS });
    assert.equal(result.tag, 'after');
    t.diagnostic('the lane answered a normal request after refusing the flood');
  } finally {
    await client.close();
  }
});

// The worker module itself is loadable from the main thread (the queue tests read its tables).
test('meta: the worker exposes the bound tables', () => {
  const worker = require('../workers/worktree-worker.js');
  assert.deepEqual(Object.keys(worker).sort(), ['BACKGROUND_OPS_ACK', 'INTERACTIVE_OPS', 'opClass']);
  assert.ok(worker.INTERACTIVE_OPS.has('projectRows'), 'projectRows is the interactive op this bound exists for');
});
