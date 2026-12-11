'use strict';

// The one serial git lane drops dead work and serves the waiting human first.
// These tests drive the REAL worker file through the REAL client
// (lib/worktree-worker-client.js, deliberately unchanged) using the test-only `__testSleep` op, so
// they exercise the queue itself and never touch git. Real timers are used only where unavoidable
// and every bound is generous: the host runs other gates at the same time.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWorktreeWorkerClient } = require('../lib/worktree-worker-client');
const { waitFor } = require('../../../tools/wait-for');

const WORKER_PATH = path.join(__dirname, '..', 'workers', 'worktree-worker.js');
// lib/worktree-worker-client.js:9 clamps every per-request deadline to >= 1000 ms, so this is the
// shortest client-side timeout a test can ask for.
const SHORT_TIMEOUT_MS = 1000;
const GENEROUS_TIMEOUT_MS = 60_000;

let savedEnv;
before(() => {
  savedEnv = {
    NODE_ENV: process.env.NODE_ENV,
    CTM_WORKTREE_WORKER_TEST_OPS: process.env.CTM_WORKTREE_WORKER_TEST_OPS,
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

function sleep(client, { ms, tag, interactive = false, timeoutMs = GENEROUS_TIMEOUT_MS, onProgress, signal }) {
  return client.request('__testSleep', { ms, tag, interactive }, { timeoutMs, onProgress, signal });
}

// Records start order/timestamps from a request's own progress stream (`{stage:'test-start'}`).
function startProbe() {
  const record = [];
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return {
    promise,
    started: record,
    onProgress: (event) => {
      if (event?.stage !== 'test-start') return;
      record.push({ tag: event.tag, at: Date.now() });
      resolve(event);
    },
  };
}

function startedTags(probe) {
  return probe.started.map(row => row.tag);
}

// A snapshot produced by the worker itself (`{type:'status'}` -> `{type:'status'}` reply). The
// pushed status is not enough: enqueuing behind a busy lane pushes nothing.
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

// One macrotask turn: guarantees the request messages handed to `client.request` are already on the
// worker's port before a probe message is appended behind them (ports are FIFO).
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

// A causal barrier with no clock: a probe round trip, then two macrotask turns — every message the
// worker had already posted is ahead of the probe's reply and is therefore dispatched by the time
// this resolves. A snapshot taken afterwards cannot be an older in-flight one.
async function drain(client) {
  await statusProbe(client);
  await flush();
  await flush();
}

async function freshStatus(client) {
  await drain(client);
  return await statusProbe(client);
}

// Every `{stage:'test-start'}` the worker itself emits, straight off its port. The client drops
// progress for a request whose pending entry is gone (lib/worktree-worker-client.js:41-45), so
// "this task never started" is only observable here — not through a per-request callback.
function watchTestStarts(client) {
  const tags = [];
  const onMessage = (message) => {
    if (message?.type === 'progress' && message?.event?.stage === 'test-start') tags.push(message.event.tag);
  };
  client.worker.on('message', onMessage);
  return { tags, stop: () => client.worker.off('message', onMessage) };
}

test('a task that times out while queued is dropped and never starts', async (t) => {
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  await client.start();
  const watch = watchTestStarts(client);
  const probe = startProbe();
  try {
    const running = sleep(client, { ms: 3000, tag: 'blocker', interactive: true, onProgress: probe.onProgress });
    await probe.promise; // the lane is busy from here on

    const queued = Array.from({ length: 50 }, (_, index) => sleep(client, {
      ms: 250,
      tag: `dead-${index}`,
      timeoutMs: SHORT_TIMEOUT_MS,
    }).then(() => 'resolved', (error) => error.code));

    const outcomes = await Promise.all(queued);
    assert.deepEqual([...new Set(outcomes)], ['CTM_WORKTREE_WORKER_TIMEOUT'],
      'every caller gives up with the typed timeout');
    await waitFor(async () => (await statusProbe(client)).dropped === 50, {
      label: 'status().dropped equals the 50 dropped tasks',
    });

    // The lane must never pick any of them up, not even once the running op has settled. The drain
    // is the causal barrier (no sleep): the worker answers it strictly after every message it
    // already posted, so a task it wrongly started is observed before this resolves.
    await running;
    const idle = await freshStatus(client);
    const deadStarts = watch.tags.filter(tag => tag.startsWith('dead-'));
    t.diagnostic(`dropped=${idle.dropped} queued=${idle.queued} abandonedTasksThatStarted=${deadStarts.length}`);
    assert.deepEqual(deadStarts, [], 'no abandoned task ever started');
    assert.equal(idle.active, '', 'the lane is idle once the running op settled');
    assert.equal(idle.queued, 0, 'nothing is left in either queue');
  } finally {
    watch.stop();
    await client.close();
  }
});

test('a cancel of the running op frees the lane only when that op settles', async () => {
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  const controller = new AbortController();
  const running = startProbe();
  const next = startProbe();
  let runningSettledAt = 0;
  try {
    const runningRequest = sleep(client, {
      ms: 1500, tag: 'running', signal: controller.signal, onProgress: running.onProgress,
    });
    const runningOutcome = runningRequest.then(() => 'resolved', (error) => {
      runningSettledAt = Date.now();
      return error.code;
    });
    await running.promise;
    // The ORDER the worker sent things in, read off its port as each message arrives. The worker's
    // own send order is the invariant: it answers the cancelled op, and only then frees the lane and
    // starts the next one. A wall-clock comparison cannot see that: the default transport is a forked
    // child's IPC channel, whose messages are emitted before any promise reaction runs, so the next
    // op's synchronous start stamp could precede the cancelled op's rejection-handler stamp by 1 ms
    // ("the next op started 1 ms before the running one settled" -- an observed flaky ordering,
    // not a real violation).
    const portOrder = [];
    const onPortMessage = (message) => {
      if (message?.type === 'response' && message.error?.code === 'CTM_WORKTREE_WORKER_CANCELLED') portOrder.push('running-settled');
      if (message?.type === 'progress' && message.event?.stage === 'test-start' && message.event?.tag === 'next') portOrder.push('next-started');
    };
    client.worker.on('message', onPortMessage);
    const nextRequest = sleep(client, { ms: 5, tag: 'next', onProgress: next.onProgress }).catch(() => {});
    await flush(); // the waiting op is on the worker's port before the running one is cancelled
    const abortedAt = Date.now();
    controller.abort();

    await next.promise;
    assert.equal(await runningOutcome, 'CTM_WORKTREE_WORKER_CANCELLED',
      'the cancel reaches the op that is actually running');
    assert.ok(runningSettledAt >= abortedAt, 'the running op settled through its own cancellation');
    assert.deepEqual(portOrder, ['running-settled', 'next-started'],
      'the worker answered the cancelled op before it started the next one');
    client.worker.off('message', onPortMessage);
    await nextRequest;
  } finally {
    await client.close();
  }
});

test('an interactive op starts ahead of a 200-deep background backlog', async (t) => {
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  const background = startProbe();
  const interactive = startProbe();
  const pending = [];
  try {
    pending.push(sleep(client, { ms: 200, tag: 'bg-first', onProgress: background.onProgress }).catch(() => {}));
    await background.promise;
    for (let index = 0; index < 200; index += 1) {
      pending.push(sleep(client, { ms: 25, tag: `bg-${index}`, onProgress: background.onProgress }).catch(() => {}));
    }
    pending.push(sleep(client, {
      ms: 5, tag: 'human', interactive: true, onProgress: interactive.onProgress,
    }).catch(() => {}));
    const enqueuedAt = Date.now();
    await interactive.promise;

    // A work counter, not a clock budget: every background op costs 25 ms, so "at most one
    // background op started first" IS the "one op duration + 50 ms" bound, without the host's clock.
    const jumped = startedTags(background).filter(tag => tag !== 'bg-first').length;
    t.diagnostic(`interactive start delay ${interactive.started[0].at - enqueuedAt} ms; `
      + `background ops that started first: ${jumped}/200 (FIFO would be 200, ~5 s)`);
    assert.ok(jumped <= 3,
      `the interactive op jumped ahead of the backlog (${jumped} of 200 background ops started first)`);
  } finally {
    // The 200-op backlog is abandoned here on purpose: closing the lane clears both queues.
    await client.close();
  }
});

test('FIFO within each class, interactive dequeues first', async () => {
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  const probe = startProbe();
  const pending = [];
  try {
    pending.push(sleep(client, { ms: 300, tag: 'blocker', onProgress: probe.onProgress }).catch(() => {}));
    await probe.promise;
    const backgroundTags = ['b1', 'b2', 'b3', 'b4', 'b5'];
    const interactiveTags = ['i1', 'i2', 'i3'];
    for (const tag of backgroundTags) {
      pending.push(sleep(client, { ms: 5, tag, onProgress: probe.onProgress }).catch(() => {}));
    }
    for (const tag of interactiveTags) {
      pending.push(sleep(client, { ms: 5, tag, interactive: true, onProgress: probe.onProgress }).catch(() => {}));
    }
    await Promise.all(pending);

    const order = startedTags(probe);
    assert.deepEqual(order.filter(tag => backgroundTags.includes(tag)), backgroundTags,
      'background work stays FIFO');
    assert.deepEqual(order.filter(tag => interactiveTags.includes(tag)), interactiveTags,
      'interactive work stays FIFO');
    assert.ok(order.indexOf('i1') < order.indexOf('b1'),
      'interactive work is not queued behind earlier background work');
  } finally {
    await client.close();
  }
});

test('status() reports the class split, the oldest wait and the dropped counter', async () => {
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  const blocker = startProbe();
  const pending = [];
  try {
    pending.push(sleep(client, { ms: 400, tag: 'blocker', interactive: true, onProgress: blocker.onProgress }).catch(() => {}));
    await blocker.promise;
    pending.push(sleep(client, { ms: 5, tag: 'bg-a' }).catch(() => {}));
    pending.push(sleep(client, { ms: 5, tag: 'bg-b' }).catch(() => {}));
    pending.push(sleep(client, { ms: 5, tag: 'human', interactive: true }).catch(() => {}));
    const snapshot = await freshStatus(client);
    assert.equal(snapshot.active, '__testSleep');
    assert.equal(snapshot.activeClass, 'interactive');
    assert.equal(snapshot.queuedInteractive, 1);
    assert.equal(snapshot.queuedBackground, 2);
    assert.equal(snapshot.queued, 3);
    assert.equal(snapshot.dropped, 0);
    assert.ok(snapshot.oldestQueuedMs >= 0 && snapshot.oldestQueuedMs < 400,
      `oldestQueuedMs was ${snapshot.oldestQueuedMs}`);
    await Promise.all(pending);
  } finally {
    await client.close();
  }
});

test('every runOp case label is classified in exactly one table', () => {
  const { INTERACTIVE_OPS, BACKGROUND_OPS_ACK, opClass } = require('../workers/worktree-worker.js');
  const source = fs.readFileSync(WORKER_PATH, 'utf8');
  const labels = new Set([...source.matchAll(/\bcase '([^']+)':/g)].map(match => match[1]));
  assert.ok(labels.size > 20, `parsed only ${labels.size} runOp case labels`);

  for (const label of labels) {
    if (label === '__testSleep') continue; // test-only op, classified by opClass/its own gate
    const interactive = INTERACTIVE_OPS.has(label);
    const background = BACKGROUND_OPS_ACK.has(label);
    assert.notEqual(interactive, background,
      `runOp case '${label}' must be in INTERACTIVE_OPS or BACKGROUND_OPS_ACK, never both/neither`);
  }
  for (const op of [...INTERACTIVE_OPS, ...BACKGROUND_OPS_ACK]) {
    if (op === '__testSleep') continue;
    assert.ok(labels.has(op), `${op} is classified but has no runOp case`);
  }
  assert.equal(opClass('createWorktree', {}), 'interactive');
  assert.equal(opClass('statusV2', {}), 'background');
  assert.equal(opClass('__testSleep', {}), 'background');
  assert.equal(opClass('__testSleep', { interactive: true }), 'interactive');
});

test('meta: a 2,500-op storm of dead background work does not delay the next interactive op', async (t) => {
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  await client.start();
  const interactive = startProbe();
  const pending = [];
  try {
    // Replay of the storm: thousands of background probes, torn down client-side in
    // bursts, all of which used to run anyway and hold the single lane for minutes.
    for (let burst = 0; burst < 7; burst += 1) {
      const size = burst === 6 ? 100 : 400;
      for (let index = 0; index < size; index += 1) {
        pending.push(sleep(client, {
          ms: 5, tag: `storm-${burst}-${index}`, timeoutMs: SHORT_TIMEOUT_MS,
        }).then(() => 'resolved', (error) => error.code));
      }
    }
    pending.push(sleep(client, {
      ms: 5, tag: 'human', interactive: true, onProgress: interactive.onProgress,
    }).catch(() => {}));
    const enqueuedAt = Date.now();
    await interactive.promise;

    // Load-independent form of the "< 100 ms after enqueue" bound: the interactive op must run
    // while the storm is still queued behind it — a FIFO lane only reaches it after the backlog
    // drains (2,500 x 5 ms), so its queue depth there is 0, not thousands.
    const snapshot = await freshStatus(client);
    t.diagnostic(`interactive start delay ${interactive.started[0].at - enqueuedAt} ms; `
      + `background ops still queued behind it: ${snapshot.queuedBackground}`);
    assert.ok(snapshot.queuedBackground > 100,
      `the interactive op started ahead of the storm (only ${snapshot.queuedBackground} background ops were still queued)`);

    const outcomes = await Promise.all(pending);
    assert.ok(outcomes.filter(code => code === 'CTM_WORKTREE_WORKER_TIMEOUT').length > 0,
      'the storm really was torn down client-side');
  } finally {
    await client.close();
  }
});

// --- the worktree inventory and delete lane

// "The inventory is well under way, and still running" — expressed causally, off the mapper's own
// job events, never as a sleep: the promise resolves once `count` jobs have started. At 4-way
// concurrency that is 10 completed rounds of the 50 x 4-item rounds, so the human op below
// is always enqueued mid-inventory with jobs genuinely in flight.
function midInventory(count) {
  const state = { jobs: 0 };
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return {
    promise,
    get jobs() { return state.jobs; },
    onProgress: (event) => {
      if (event?.stage !== 'job-start') return;
      state.jobs += 1;
      if (state.jobs >= count) resolve();
    },
  };
}

// A fake inventory through the REAL bounded mapper and the REAL yield hook (the __testSleep test
// seam in workers/worktree-worker.js) — 200 items x 50 ms at concurrency 4 is the measured shape of
// listRichWorktrees, with no repo and no git spawn.
function inventory(client, { tag, items = 200, ms = 50, concurrency = 4, yieldHook = true, onProgress, timeoutMs = GENEROUS_TIMEOUT_MS } = {}) {
  return client.request('__testSleep', { tag, inventory: { items, ms, concurrency, yield: yieldHook } }, { timeoutMs, onProgress });
}

// Everything the worker itself says about what it is doing, in port order: a status push while the
// lane takes a task (`active`/`activeInline`) and every __testSleep's own start progress.
function watchWorkerEvents(client) {
  const events = [];
  const onMessage = (message) => {
    if (message?.type === 'progress' && message.event?.stage === 'test-start') {
      events.push({ kind: 'start', tag: message.event.tag });
    } else if (message?.type === 'status') {
      events.push({ kind: 'active', op: message.status?.active || '', inline: message.status?.activeInline || '' });
    }
  };
  client.worker.on('message', onMessage);
  return { events, stop: () => client.worker.off('message', onMessage) };
}

// A directory that does not exist: git-utils fails the op at _requireGitCwd/missingGitCwdError, so
// this is a real (interactive) prepareWorktreeRemoval round trip with no git spawn at all.
function missingCwd() {
  return path.join(os.tmpdir(), `ctm-queue-no-such-repo-${process.pid}-${Date.now()}`);
}

test('the delete pre-check starts ahead of queued background work', async (t) => {
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  const blocker = startProbe();
  await client.start(); // client.worker exists only once the worker is ready
  const watch = watchWorkerEvents(client);
  try {
    // The lane is busy, then three 2 s background ops are queued behind it — the state a real
    // DELETE arrives in (the live server had listRichWorktrees and the registry in front).
    const running = sleep(client, { ms: 400, tag: 'blocker', interactive: true, onProgress: blocker.onProgress });
    await blocker.promise;
    const background = ['bg-1', 'bg-2', 'bg-3'].map(tag => sleep(client, { ms: 2000, tag }).catch(() => {}));
    assert.equal(background.length, 3, 'three background ops are queued behind the blocker');

    const preCheck = client.request('prepareWorktreeRemoval', { cwd: missingCwd(), name: 'anything' }, {
      timeoutMs: GENEROUS_TIMEOUT_MS,
    }).then(() => 'resolved', (error) => error);
    const outcome = await preCheck;
    await running;

    // Observed start order, read off the worker's own messages: no background op started before the
    // lane took prepareWorktreeRemoval. (Asserting after the response would race the next pump.)
    const preCheckStart = watch.events.findIndex(event => event.kind === 'active' && event.op === 'prepareWorktreeRemoval');
    assert.ok(preCheckStart !== -1, 'the pre-check op was taken by the lane');
    const backgroundStartsFirst = watch.events.slice(0, preCheckStart).filter(event => event.kind === 'start' && event.tag.startsWith('bg-'));
    t.diagnostic(`pre-check took the lane ${backgroundStartsFirst.length} background starts ahead of it`);
    assert.deepEqual(backgroundStartsFirst, [], 'nothing background ran before the human op');
    assert.equal(outcome.step, 'inventory', 'the op tags its failing step across the worker boundary');
    assert.match(outcome.message, /ENOENT/, 'the op really ran its inventory read');
  } finally {
    watch.stop();
    await client.close(); // the 3 background ops are abandoned on purpose (close clears both queues)
  }
});

test('every op apiRemoveWorktree dispatches is interactive (static parse)', () => {
  const { INTERACTIVE_OPS } = require('../workers/worktree-worker.js');
  const source = fs.readFileSync(path.join(__dirname, '..', 'server/parts/51-compute-worktree.js'), 'utf8');
  const start = source.indexOf('async function apiRemoveWorktree(');
  assert.ok(start !== -1, 'apiRemoveWorktree exists');
  const rest = source.slice(start + 1);
  const nextTopLevel = rest.search(/\n(?:async )?function [A-Za-z_$]/);
  const handler = nextTopLevel === -1 ? rest : rest.slice(0, nextTopLevel);
  const ops = [...handler.matchAll(/_runWorktreeWorkerOp\('([^']+)'/g)].map(match => match[1]);
  assert.ok(ops.includes('prepareWorktreeRemoval'), `parsed the handler's ops: ${ops.join(', ')}`);
  for (const op of ops) {
    assert.ok(INTERACTIVE_OPS.has(op), `apiRemoveWorktree dispatches '${op}', which must be in INTERACTIVE_OPS`);
  }
});

// The human op waits for the in-flight jobs only, not for the whole inventory — and the same
// measurement with the hook removed shows what it waited for before.
async function midInventoryStartDelay(t, yieldHook) {
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  const jobs = startProbe();
  const human = startProbe();
  const mid = midInventory(40);
  try {
    const running = inventory(client, {
      tag: 'inv',
      yieldHook,
      onProgress: (event) => { jobs.onProgress(event); mid.onProgress(event); },
    });
    await jobs.promise;   // the inventory is under way
    await mid.promise;    // ... and 40 jobs in (~0.5 s of the 2.5 s inventory)
    const enqueuedAt = Date.now();
    const request = sleep(client, { ms: 5, tag: 'human', interactive: true, onProgress: human.onProgress });
    await human.promise;
    const startedInMs = human.started[0].at - enqueuedAt;
    await request;
    const result = await running;
    assert.equal(result.rows.length, 200, 'the inventory still ran to completion');
    t.diagnostic(`${yieldHook ? 'with' : 'without'} the yield: interactive start delay ${startedInMs} ms`);
    return startedInMs;
  } finally {
    await client.close();
  }
}

test('an interactive op enqueued mid-inventory starts in the in-flight window, not after it', async (t) => {
  const withYield = await midInventoryStartDelay(t, true);
  const withoutYield = await midInventoryStartDelay(t, false);
  assert.ok(withYield < 300,
    `the yielding inventory released the human op after ${withYield} ms (in-flight jobs are 50 ms)`);
  assert.ok(withoutYield > 1000,
    `the non-yielding inventory held it for ${withoutYield} ms — the whole remainder of the inventory`);
});

test('no inventory job is in flight while the yielded interactive op runs', async (t) => {
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  const jobs = startProbe();
  const human = startProbe();
  const timeline = [];
  const onMessage = (message) => {
    if (message?.type !== 'progress') return;
    const stage = message.event?.stage;
    if (stage === 'job-start' || stage === 'job-end' || stage === 'test-start' || stage === 'test-end') {
      timeline.push({ stage, tag: message.event.tag });
    }
  };
  const mid = midInventory(40);
  try {
    await client.start();
    client.worker.on('message', onMessage);
    const running = inventory(client, {
      tag: 'inv',
      onProgress: (event) => { jobs.onProgress(event); mid.onProgress(event); },
    });
    await jobs.promise;
    await mid.promise;
    const request = sleep(client, { ms: 300, tag: 'human', interactive: true, onProgress: human.onProgress });
    await human.promise;

    // While the human op runs inline the lane still belongs to the inventory: activeTask is the
    // outer background op, and the inline task is reported separately.
    const snapshot = await statusProbe(client);
    assert.equal(snapshot.activeClass, 'background');
    assert.equal(snapshot.activeInline, '__testSleep');
    assert.equal(snapshot.queued, 0);

    await request;
    await flush();

    // The window is the human op's own `test-start`..`test-end` pair, read off the worker's port
    // (both are posted from inside the op, so nothing the lane does before it starts or resumes
    // afterwards can land in between). The inventory's job-start/job-end events bracket it if and
    // only if a job overlapped it.
    const humanStart = timeline.findIndex(entry => entry.stage === 'test-start' && entry.tag === 'human');
    const humanEnd = timeline.findIndex(entry => entry.stage === 'test-end' && entry.tag === 'human');
    assert.ok(humanStart !== -1 && humanEnd > humanStart, 'the human op ran to completion inline');
    const window = timeline.slice(humanStart + 1, humanEnd);
    const openBefore = timeline.slice(0, humanStart)
      .reduce((count, entry) => count + (entry.stage === 'job-start' ? 1 : entry.stage === 'job-end' ? -1 : 0), 0);
    const overlapped = window.filter(entry => entry.stage === 'job-start').length;
    t.diagnostic(`jobs in flight when the human op started: ${openBefore}; jobs started during it: ${overlapped}`);
    assert.equal(openBefore, 0, 'the yield waited for the in-flight jobs before running the human op');
    assert.equal(overlapped, 0, 'no enrichment job started while the human op ran');
    const result = await running;
    assert.equal(result.rows.length, 200);
  } finally {
    client.worker.off('message', onMessage);
    await client.close();
  }
});

test('the inventory yields to a human op and still returns the same rows in the same order', async () => {
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  const jobs = startProbe();
  try {
    const plain = await inventory(client, { tag: 'plain', items: 40, ms: 20, yieldHook: false });
    assert.deepEqual(plain.rows, Array.from({ length: 40 }, (_, index) => index));

    const yielded = inventory(client, { tag: 'yielded', items: 40, ms: 20, onProgress: jobs.onProgress });
    await jobs.promise;
    await sleep(client, { ms: 5, tag: 'human', interactive: true });
    const withYield = await yielded;
    assert.deepEqual(withYield.rows, plain.rows, 'the yield changes neither the rows nor their order');
  } finally {
    await client.close();
  }
});

test('a human op cancelled while the inventory runs is answered cancelled and never starts', async (t) => {
  const client = createWorktreeWorkerClient({ requestTimeoutMs: GENEROUS_TIMEOUT_MS });
  const jobs = startProbe();
  const controller = new AbortController();
  await client.start();
  const watch = watchTestStarts(client);
  try {
    const running = inventory(client, { tag: 'inv', onProgress: jobs.onProgress });
    await jobs.promise;
    const cancelled = client.request('__testSleep', { ms: 5, tag: 'abandoned', interactive: true }, {
      timeoutMs: GENEROUS_TIMEOUT_MS, signal: controller.signal,
    }).then(() => 'resolved', (error) => error.code);
    await flush(); // the request is on the worker's port before the abort follows it
    controller.abort();
    assert.equal(await cancelled, 'CTM_WORKTREE_WORKER_CANCELLED', 'the caller is answered as cancelled');
    // On the same takeRunnable() path the inline yield drains with: an abandoned task is
    // dropped, never run — even though the inventory is still holding the lane.
    assert.deepEqual(watch.tags.filter(tag => tag === 'abandoned'), [], 'the abandoned op never started');
    await waitFor(async () => (await statusProbe(client)).dropped >= 1, {
      label: 'status().dropped counts the abandoned op',
    });
    const result = await running;
    t.diagnostic(`the inventory survived the cancel and returned ${result.rows.length} rows`);
    assert.equal(result.rows.length, 200, 'the inventory ran to completion');
  } finally {
    watch.stop();
    await client.close();
  }
});
