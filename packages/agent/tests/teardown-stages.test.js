'use strict';

// Unit tests for the generic stage runner + deadline resolver that
// back agent.js's graceful teardown sequence (see lib/teardown-stages.js and
// the shutdown() wiring in agent.js). The full teardown path (real scheduler,
// real brain, real channels) is not hermetically testable here — this file
// covers the extracted helper directly, and the agent.js wiring is reviewed
// by inspection.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_DEADLINE_MS,
  MAX_DEADLINE_MS,
  MIN_DEADLINE_MS,
  resolveShutdownDeadlineMs,
  runShutdownStages,
} = require('../lib/teardown-stages');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('teardown-stages: resolveShutdownDeadlineMs', () => {
  it('defaults to 15000ms when MEMDA_SHUTDOWN_DEADLINE_MS is unset', () => {
    assert.equal(resolveShutdownDeadlineMs({}), DEFAULT_DEADLINE_MS);
    assert.equal(DEFAULT_DEADLINE_MS, 15000);
  });

  it('passes through an in-range value unchanged', () => {
    assert.equal(resolveShutdownDeadlineMs({ MEMDA_SHUTDOWN_DEADLINE_MS: '20000' }), 20000);
  });

  it('clamps below the 5000ms floor', () => {
    assert.equal(resolveShutdownDeadlineMs({ MEMDA_SHUTDOWN_DEADLINE_MS: '100' }), MIN_DEADLINE_MS);
    assert.equal(MIN_DEADLINE_MS, 5000);
  });

  it('clamps above the 120000ms ceiling', () => {
    assert.equal(resolveShutdownDeadlineMs({ MEMDA_SHUTDOWN_DEADLINE_MS: '999999' }), MAX_DEADLINE_MS);
    assert.equal(MAX_DEADLINE_MS, 120000);
  });

  it('falls back to the default for non-numeric or non-positive input', () => {
    assert.equal(resolveShutdownDeadlineMs({ MEMDA_SHUTDOWN_DEADLINE_MS: 'not-a-number' }), DEFAULT_DEADLINE_MS);
    assert.equal(resolveShutdownDeadlineMs({ MEMDA_SHUTDOWN_DEADLINE_MS: '0' }), DEFAULT_DEADLINE_MS);
    assert.equal(resolveShutdownDeadlineMs({ MEMDA_SHUTDOWN_DEADLINE_MS: '-500' }), DEFAULT_DEADLINE_MS);
  });
});

describe('teardown-stages: runShutdownStages', () => {
  it('a stage that hangs past its own budget times out and later stages still run', async () => {
    const order = [];
    const logs = [];

    const stages = [
      {
        name: 'hangs-forever',
        budgetMs: 40,
        run: () => new Promise(() => { order.push('hangs-forever:started'); }),
      },
      {
        name: 'runs-fine',
        budgetMs: 1000,
        run: async () => {
          order.push('runs-fine:ran');
          return 'ok';
        },
      },
    ];

    const results = await runShutdownStages(stages, { log: (msg) => logs.push(msg) });

    assert.deepEqual(order, ['hangs-forever:started', 'runs-fine:ran'], 'both stages must run in order despite the first hanging');
    assert.equal(results.length, 2);
    assert.equal(results[0].name, 'hangs-forever');
    assert.equal(results[0].timedOut, true);
    assert.equal(results[1].name, 'runs-fine');
    assert.equal(results[1].timedOut, false);

    assert.ok(logs.some((l) => /shutdown stage hangs-forever timed out after 40ms/.test(l)), `expected a timeout log, got: ${JSON.stringify(logs)}`);
    // "Does not block forever on a hung stage" is proved by `results[0].timedOut === true`
    // and both stages having run above, not by a wall-clock upper bound; a real hang is
    // caught by the runner's per-file timeout.
  });

  it('a stage that rejects is logged and does not stop later stages from running', async () => {
    const order = [];
    const logs = [];

    const stages = [
      {
        name: 'throws',
        budgetMs: 1000,
        run: async () => {
          order.push('throws:ran');
          throw new Error('boom');
        },
      },
      {
        name: 'after-throw',
        budgetMs: 1000,
        run: async () => {
          order.push('after-throw:ran');
        },
      },
    ];

    const results = await runShutdownStages(stages, { log: (msg) => logs.push(msg) });

    assert.deepEqual(order, ['throws:ran', 'after-throw:ran']);
    assert.equal(results[0].timedOut, false);
    assert.ok(results[0].error instanceof Error);
    assert.equal(results[0].error.message, 'boom');
    assert.equal(results[1].timedOut, false);
    assert.equal(results[1].error, null);
    assert.ok(logs.some((l) => /shutdown stage throws failed after/.test(l) && l.includes('boom')));
  });

  it('runs every stage in order and does not wait for the per-stage budgets when nothing hangs', async (t) => {
    const order = [];
    const stages = [1, 2, 3, 4, 5].map((n) => ({
      name: `stage-${n}`,
      budgetMs: 5000,
      run: async () => { order.push(n); },
    }));

    // "Does not wait for the budget" is proved causally: mock the timer so the 5000ms
    // per-stage race timer never fires, and never tick it. If runShutdownStages resolves
    // anyway (racing the stage's own promise, not the mocked setTimeout), the budget timer
    // was never the thing it waited on.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const results = await runShutdownStages(stages);

    assert.deepEqual(order, [1, 2, 3, 4, 5]);
    assert.equal(results.length, 5);
    assert.ok(results.every((r) => !r.timedOut && !r.error));
  });

  it('a malformed stage (no run function) is skipped without aborting the rest', async () => {
    const order = [];
    const stages = [
      { name: 'no-run-fn' },
      null,
      {
        name: 'valid',
        budgetMs: 100,
        run: async () => { order.push('valid:ran'); },
      },
    ];

    const results = await runShutdownStages(stages);
    assert.deepEqual(order, ['valid:ran']);
    assert.equal(results.length, 1);
    assert.equal(results[0].name, 'valid');
  });

  it('a synchronously-throwing run() is treated the same as a rejected async stage', async () => {
    const logs = [];
    const stages = [
      {
        name: 'sync-throw',
        budgetMs: 1000,
        run: () => { throw new Error('sync boom'); },
      },
      {
        name: 'after',
        budgetMs: 1000,
        run: async () => 'ran',
      },
    ];

    const results = await runShutdownStages(stages, { log: (msg) => logs.push(msg) });
    assert.equal(results[0].error?.message, 'sync boom');
    assert.equal(results[1].error, null);
  });

  it('empty/undefined stage list resolves immediately with no results', async () => {
    assert.deepEqual(await runShutdownStages([]), []);
    assert.deepEqual(await runShutdownStages(undefined), []);
  });
});

// Sanity check that a "hung then eventually settles" stage never surfaces as
// an unhandled rejection once its late promise finally rejects — this test
// passing (and the whole file not crashing under --test) is the assertion.
describe('teardown-stages: late settlement after timeout is swallowed', () => {
  it('a stage that times out and later rejects does not produce an unhandled rejection', async () => {
    let rejectLate;
    const latePromise = new Promise((_resolve, reject) => { rejectLate = reject; });

    const results = await runShutdownStages([
      {
        name: 'late-reject',
        budgetMs: 20,
        run: () => latePromise,
      },
    ], { log: () => {} });

    assert.equal(results[0].timedOut, true);
    rejectLate(new Error('late failure, after the runner already moved on'));
    // Give the swallowed rejection's .catch(() => {}) a turn to run.
    await sleep(10);
  });
});
