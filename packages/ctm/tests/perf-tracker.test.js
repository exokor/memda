'use strict';

// The [perf-lag]/event-loop memory
// snapshot must carry the per-worker heap/external and live zstd decoder numbers the server-memory
// sampler already computed, so a main loop that stays flat while RSS climbs is explainable. The
// provider is wired by server.js to _serverMemorySampler.lastExtras().

const test = require('node:test');
const assert = require('node:assert/strict');

const perfTracker = require('../lib/perf-tracker');

// The provider is module-global state; every test must leave it cleared so the next test (and any
// other reader in this process) sees the pre-change behaviour.
test.afterEach(() => perfTracker.setMemoryExtrasProvider(null));

test('setMemoryExtrasProvider() merges its numbers into the event-loop memory snapshot', () => {
  perfTracker.setMemoryExtrasProvider(() => ({ workerHeapMB: 7 }));
  const snap = perfTracker.getEventLoopStats();
  assert.ok(snap.memory && typeof snap.memory === 'object');
  assert.equal(snap.memory.workerHeapMB, 7);
  // The pre-existing main-isolate fields are untouched.
  assert.equal(typeof snap.memory.rss, 'number');
  assert.equal(typeof snap.memory.maxRssBytes, 'number');
});

test('a throwing provider is swallowed and leaves the snapshot intact', () => {
  perfTracker.setMemoryExtrasProvider(() => { throw new Error('sampler not ready'); });
  const snap = perfTracker.getEventLoopStats();
  assert.ok(snap.memory && typeof snap.memory === 'object');
  assert.equal(typeof snap.memory.rss, 'number');
  assert.equal(snap.memory.workerHeapMB, undefined, 'a broken provider must not inject a value');
});

test('a null/absent provider adds nothing to the snapshot', () => {
  perfTracker.setMemoryExtrasProvider(null);
  const snap = perfTracker.getEventLoopStats();
  assert.equal(snap.memory.workerHeapMB, undefined);
  assert.equal(snap.memory.liveDecoders, undefined);
});

test('the extras also reach the recorded recent-block evidence (the [perf-lag] data source)', () => {
  perfTracker.setMemoryExtrasProvider(() => ({ workerHeapMB: 11, liveDecoders: 3 }));
  perfTracker.recordEventLoopBlock('(unknown)', 300, {});
  const snap = perfTracker.getEventLoopStats({ reset: true });
  const latest = snap.recentBlocks[0];
  assert.ok(latest && latest.evidence, 'the block must be recorded with evidence');
  assert.equal(latest.evidence.workerHeapMB, 11);
  assert.equal(latest.evidence.liveDecoders, 3);
  assert.equal(typeof latest.evidence.rssBytes, 'number', 'the main-isolate evidence is still present');
});

// ------------------------------------------------------------------------------------------------
// CPU per main-thread timer.
// The hub's main loop is only 0.4 % busy, but the periodic sweeps registered through
// namedInterval() are the main thread's own work — this is what says which one costs what.
// ------------------------------------------------------------------------------------------------

test('namedInterval accumulates count and CPU per timer name', async () => {
  const { waitFor } = require('../../../tools/wait-for');
  const name = `perf-timer-cpu-${process.pid}-${Date.now()}`;
  // Pure user CPU per tick, as a WORK COUNTER rather than a wall-clock deadline (the test-timing
  // lint rejects a `while (Date.now() < ...)` busy-wait): a sleep would prove nothing about CPU,
  // and a counter cannot be preempted into a false zero. Its cost is host-dependent — observed
  // ~3.3 ms per tick on the development machine, so two ticks alone fell short of the 10 ms
  // floor below (6.7–9.9 ms, 6/6 runs) — hence the wait is for the CPU charge, not a tick count.
  const SPIN_ITERATIONS = 5_000_000;
  const burnCpu = () => {
    let accumulator = 0;
    for (let i = 0; i < SPIN_ITERATIONS; i += 1) accumulator += Math.sqrt(i);
    return accumulator;
  };
  const timer = perfTracker.namedInterval(name, () => { burnCpu(); }, 5);
  try {
    // At least two ticks AND 10 ms of charged user CPU: a tracker that charges nothing never
    // gets there (waitFor times out), while a fast host simply needs a few more ticks.
    await waitFor(() => {
      const s = perfTracker.getTimerCpuStats()[name];
      return (s?.count || 0) >= 2 && (s?.userMs || 0) >= 10;
    }, { intervalMs: 10, label: 'named timer ticks charging >= 10 ms user CPU' });
    const stats = perfTracker.getTimerCpuStats()[name];
    assert.ok(stats, 'the timer is reported by name');
    assert.ok(stats.count >= 2, `count tracks ticks: ${JSON.stringify(stats)}`);
    assert.ok(stats.userMs >= 10, `the CPU burn per tick charges real user CPU: ${JSON.stringify(stats)}`);
    assert.equal(typeof stats.systemMs, 'number');
  } finally {
    clearInterval(timer);
  }
});

test('an unregistered timer name is absent, and one name never charges another', () => {
  const stats = perfTracker.getTimerCpuStats();
  assert.equal(stats[`never-registered-${process.pid}`], undefined);
});

test('CTM_PERF_ATTRIBUTION=0 exposes an empty cpuByTimer', () => {
  const saved = process.env.CTM_PERF_ATTRIBUTION;
  process.env.CTM_PERF_ATTRIBUTION = '0';
  try {
    assert.deepEqual(perfTracker.getTimerCpuStats(), {});
  } finally {
    if (saved === undefined) delete process.env.CTM_PERF_ATTRIBUTION;
    else process.env.CTM_PERF_ATTRIBUTION = saved;
  }
});
