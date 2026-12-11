'use strict';

// A coding turn had NO cancellation path.
//
// The only AbortController lived in api-memda.js's /api/memda/coding/turn
// handler and nothing ever called abort() on it — no req/res close handler, no
// stop route. Runs are dispatched through runDetached by design (a dropped
// socket must not kill a long turn), so closing the stream cancelled nothing.
//
// CTM's Stop therefore closed its own stream, marked its turn ledger
// `cancelled`, and rendered "You stopped this run. Nothing is running now."
// while the run kept executing: a cancelled turn kept writing and overlapped
// the next prompt's run — two coding runs at once in one session.
//
// These tests drive the REAL CodingRunController. Only the agent loop is
// stubbed, and it reports back whether the abort actually reached it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { CodingRunController } = require('../coding/coding-run-controller');

// Each test needs its own registries: the module-level ones are shared across
// controller instances on purpose (api-memda.js builds a new controller per
// request), which would otherwise leak state between tests.
function makeController(runAgentLoop, overrides = {}) {
  return new CodingRunController({
    runAgentLoop,
    durableGoalsEnabled: false,
    idFactory: () => `id-${crypto.randomUUID()}`,
    inputQueues: new Map(),
    activeRuns: new Set(),
    runAborts: new Map(),
    steeringMessageIds: new Set(),
    ...overrides,
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

test('stop() aborts the in-flight run it names', async () => {
  const started = deferred();
  let abortedWith = null;
  const controller = makeController(async (_prompt, opts) => {
    started.resolve();
    await new Promise((resolve) => {
      opts.abortSignal.addEventListener('abort', () => {
        abortedWith = opts.abortSignal.reason;
        resolve();
      }, { once: true });
    });
    return { output: 'stopped', log: [] };
  });

  const turn = controller.runTurn(
    { message: 'do the thing', codingRunId: 'run-1', cwd: process.cwd() },
    { onEvent: () => {} },
  );
  await started.promise;

  const result = controller.stop('run-1', 'user_stop');
  assert.equal(result.ok, true);
  assert.equal(result.running, true);
  assert.equal(result.codingRunId, 'run-1');

  await turn;
  // The defect: nothing ever reached the run, so this stayed null and the turn
  // kept going while the user was told it had stopped.
  assert.ok(abortedWith, 'the abort must reach the run, not just the transport');
});

test('stop() reports a run that is not active instead of claiming success', async () => {
  const controller = makeController(async () => ({ output: 'done', log: [] }));
  const missing = controller.stop('run-that-never-ran');
  assert.equal(missing.ok, false);
  assert.equal(missing.running, false);

  assert.equal(controller.stop('').ok, false, 'an empty id is rejected');
});

test('a finished run is deregistered, so a late stop cannot claim it is running', async () => {
  const controller = makeController(async () => ({ output: 'done', log: [] }));
  await controller.runTurn(
    { message: 'quick', codingRunId: 'run-2', cwd: process.cwd() },
    { onEvent: () => {} },
  );
  const late = controller.stop('run-2');
  assert.equal(late.running, false,
    'the click landed after the run finished — say so rather than report a stop we did not cause');
});

test('stop() cancels one run without touching a concurrent one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const startedA = deferred();
  const startedB = deferred();
  const aborts = {};
  const controller = makeController(async (_prompt, opts) => {
    const id = opts.runId;
    (id === 'run-a' ? startedA : startedB).resolve();
    await new Promise((resolve) => {
      opts.abortSignal.addEventListener('abort', () => { aborts[id] = true; resolve(); }, { once: true });
      // run-b is released by the test rather than by an abort.
      if (id === 'run-b') setTimeout(resolve, 50);
    });
    return { output: id, log: [] };
  });

  const a = controller.runTurn({ message: 'a', codingRunId: 'run-a', cwd: process.cwd() }, { onEvent: () => {} });
  const b = controller.runTurn({ message: 'b', codingRunId: 'run-b', cwd: process.cwd() }, { onEvent: () => {} });
  await Promise.all([startedA.promise, startedB.promise]);

  controller.stop('run-a');
  t.mock.timers.tick(50);
  await Promise.all([a, b]);

  assert.equal(aborts['run-a'], true, 'the named run is cancelled');
  assert.notEqual(aborts['run-b'], true, 'the concurrent run is left alone');
});

test('a caller-supplied signal still cancels the run', async () => {
  const started = deferred();
  let aborted = false;
  const controller = makeController(async (_prompt, opts) => {
    started.resolve();
    await new Promise((resolve) => {
      opts.abortSignal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true });
    });
    return { output: 'x', log: [] };
  });

  const outer = new AbortController();
  const turn = controller.runTurn(
    { message: 'a', codingRunId: 'run-3', cwd: process.cwd() },
    { onEvent: () => {}, signal: outer.signal },
  );
  await started.promise;
  outer.abort(new Error('caller went away'));
  await turn;

  assert.equal(aborted, true, 'the existing abort path must keep working');
});

test('an already-aborted caller signal is honoured immediately', async () => {
  let sawAborted = null;
  const controller = makeController(async (_prompt, opts) => {
    sawAborted = opts.abortSignal.aborted;
    return { output: 'x', log: [] };
  });
  const outer = new AbortController();
  outer.abort(new Error('gone before we started'));
  await controller.runTurn(
    { message: 'a', codingRunId: 'run-4', cwd: process.cwd() },
    { onEvent: () => {}, signal: outer.signal },
  );
  assert.equal(sawAborted, true, 'a signal that aborted before the turn began is not lost');
});
