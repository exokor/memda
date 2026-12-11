'use strict';
/**
 * Immediate-tick-on-wake responsiveness.
 *
 * Memda's analog of OpenClaw's nextWakeAtMs() setTimeout re-arm
 * (src/cron/service/timer.ts:627-695). When an external caller invokes
 * scheduler.wake(name), the affected job should fire on the next event-loop
 * turn rather than waiting up to tickMs (5s in production) for the next
 * setInterval tick.
 *
 * Without this, an event bus poke (e.g. "ingest finished, wake initiative")
 * has up-to-5s latency on a long-tickMs scheduler. With it, the job runs
 * without waiting for a tick.
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Scheduler } = require('../lib/scheduler');
const { waitFor } = require('../../../tools/wait-for');

describe('Scheduler immediate-tick-on-wake', () => {
  let previousNetworkClassEnforce;

  // These tests exercise wake()/tick responsiveness, not networkClass
  // admission. run-hermetic.js sets CTM_NETWORK_MODE=local-only for
  // every test process, and Scheduler#start() pauses any job whose
  // networkClass isn't 'local' under that mode (default 'llm' — see
  // _applyNetworkClassGate in lib/scheduler.js). None of the jobs below set
  // networkClass, so without this they'd never run. That gate is covered
  // separately by tests/scheduler-network-class.test.js.
  before(() => {
    previousNetworkClassEnforce = process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;
    process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE = '0';
  });

  after(() => {
    if (previousNetworkClassEnforce === undefined) delete process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;
    else process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE = previousNetworkClassEnforce;
  });

  test('wake() triggers a job before the next tick even with tickMs=2000', async (t) => {
    // Structural proof that the job ran before the next tick: the
    // scheduler's own tick interval is faked here and never advanced, so the
    // job below can only run through wake()'s setImmediate path. No wall-clock
    // latency bound is read, so the verdict is the same at any host speed.
    t.mock.timers.enable({ apis: ['setInterval'] });
    const s = new Scheduler({ tickMs: 2000, minRefireGapMs: 0 });
    let runs = 0;
    s.register({
      name: 'wake-target',
      run: () => { runs += 1; },
      intervalMs: 60000, // long natural interval — only wake() fires it
      pool: 'io',
      priority: 1,
    });
    s.start();
    s.wake('wake-target', 'event-bus');
    await waitFor(() => runs > 0, { label: 'wake-target ran' });
    await s.shutdown();
    assert.equal(runs, 1, 'wake() alone fires the job — the faked 2000ms tick interval never ran');
  });

  test('wake() does not double-tick — multiple wakes within the same turn coalesce', async () => {
    const s = new Scheduler({ tickMs: 2000, minRefireGapMs: 0 });
    let runs = 0;
    s.register({
      name: 'coalesce',
      run: () => { runs++; },
      intervalMs: 60000,
      pool: 'io',
      priority: 1,
    });
    s.start();
    s.wake('coalesce', 'first');
    s.wake('coalesce', 'second');
    s.wake('coalesce', 'third');
    await waitFor(() => runs > 0, { label: 'coalesced job ran' });
    await s.shutdown();
    // The job should still only have run once — even though wake was called
    // 3 times in the same tick window.
    assert.equal(runs, 1, `runs=${runs} — three rapid wakes should coalesce into one fire`);
  });

  test('wake() before start() is a no-op (no setImmediate scheduled)', async () => {
    // tickMs is shrunk from the file's usual 2000 to keep this fast — the
    // property under test ("fires on the first tick, not immediately, from a
    // pre-start wake") does not depend on the tick period's magnitude, unlike
    // the tickMs=2000 test above which is specifically about outrunning a
    // slow tick. Scheduler owns its own real setInterval/Date.now() bookkeeping,
    // so this stays on real timers rather than faking globals underneath it.
    const s = new Scheduler({ tickMs: 80, minRefireGapMs: 0 });
    let runs = 0;
    s.register({
      name: 'pre-start',
      run: () => { runs++; },
      intervalMs: 60000,
      pool: 'io',
      priority: 1,
    });
    // Don't call start() yet
    s.wake('pre-start', 'too-early');
    // Causal barrier instead of waiting out a window: the deferred
    // evaluation wake() would arm is a setImmediate, so flushing that same
    // ordered channel runs any callback it armed, and the scheduler's own
    // "no tick has run yet" state is the later fact such a run would have
    // contradicted.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(s.getLastTickAt().atMs, null, 'the pre-start wake must not arm a tick');
    assert.equal(runs, 0, 'wake before start must not fire');
    // Now start — it should fire on the first tick (intervalMs=60000 won't
    // matter because nextEligibleAt was set by the wake call to now).
    const completed = new Promise((resolve) => {
      s.on('jobComplete', (name) => { if (name === 'pre-start') resolve(); });
    });
    s.start();
    // Await the tick's completion event instead of a fixed sleep past the
    // tickMs=2000 interval: a hang is caught by the runner's per-file timeout
    // instead of a load-dependent race against setInterval's own real-clock jitter.
    await completed;
    await s.shutdown();
    assert.equal(runs, 1, 'wake target fires on first tick after start');
  });

  test('wake() while shutting down does not schedule', async () => {
    const s = new Scheduler({ tickMs: 2000, minRefireGapMs: 0 });
    let runs = 0;
    s.register({
      name: 'shutdown-wake',
      run: () => { runs++; },
      intervalMs: 60000,
      pool: 'io',
      priority: 1,
    });
    s.start();
    const shutdownPromise = s.shutdown();
    s.wake('shutdown-wake', 'too-late');
    // Causal barrier: the scheduler's own shutdown completion is the
    // later event on the channel a run scheduled by the wake would have
    // preceded, and the setImmediate flush then runs any callback the wake
    // could still have armed. Nothing here waits out a window.
    await shutdownPromise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(runs, 0, 'wake during shutdown must not fire');
  });
});
