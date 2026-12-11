'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createFreshStackRefresh } = require('../lib/fresh-stack-refresh');

function harness(run, extra = {}) {
  const queued = [];
  const lines = [];
  let clock = 1_000;
  const refresh = createFreshStackRefresh({
    run,
    label: 'test',
    backoffMs: 500,
    schedule: (fn) => { queued.push(fn); },
    now: () => clock,
    warn: (line) => { lines.push(line); },
    ...extra,
  });
  return {
    refresh,
    lines,
    advance: (ms) => { clock += ms; },
    flush: async () => {
      while (queued.length) queued.shift()();
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test('kick schedules the work and never runs it on the caller stack', async () => {
  let runs = 0;
  const h = harness(async () => { runs += 1; });
  assert.equal(h.refresh.kick(), true);
  assert.equal(runs, 0, 'run must not start synchronously inside kick()');
  assert.equal(h.refresh.kick(), false, 'single-flight while scheduled');
  await h.flush();
  assert.equal(runs, 1);
  assert.equal(h.refresh.isRunning(), false);
});

test('a rejected or throwing run is reported once and backs off', async () => {
  let runs = 0;
  const h = harness(() => { runs += 1; if (runs === 1) throw new RangeError('Maximum call stack size exceeded'); return Promise.reject(new Error('boom')); });
  h.refresh.kick();
  await h.flush();
  assert.equal(h.lines.length, 1);
  assert.match(h.lines[0], /Maximum call stack size exceeded/);
  assert.equal(h.refresh.kick(), false, 'inside the backoff window nothing is scheduled');
  h.advance(500);
  assert.equal(h.refresh.kick(), true, 'after the window the next kick retries');
  await h.flush();
  assert.equal(runs, 2);
  assert.equal(h.lines.length, 2);
});

test('a scheduling failure clears the flag and surfaces to the caller', () => {
  const refresh = createFreshStackRefresh({ run: async () => {}, schedule: () => { throw new RangeError('stack'); } });
  assert.throws(() => refresh.kick(), RangeError);
  assert.equal(refresh.isRunning(), false, 'a later kick may retry');
});
