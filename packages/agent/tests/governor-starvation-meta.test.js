'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ResourceGovernor } = require('../lib/resource-governor');
const { Scheduler } = require('../lib/scheduler');

test('an hour of hard pressure still admits the floor and raises one starvation incident', () => {
  let now = 0;
  const incidents = [];
  const governor = new ResourceGovernor({
    now: () => now,
    admitFloorMs: 60_000,
    starvationMs: 15 * 60_000,
    pressureProvider: () => ({ rssBytes: 100 }),
    hostPressureProvider: () => ({ level: 'hard', sampledAt: now }),
    incidentLog: {
      recordDeduplicated(event, options) {
        incidents.push({ event, options });
      },
    },
    logger: { warn() {} },
  });

  let completions = 0;
  for (let minute = 0; minute < 60; minute += 1) {
    const lease = governor.acquire({
      name: `background-${minute}`,
      criticality: 'background',
      heavy: true,
    });
    completions += 1;
    lease.release();
    now += 60_000;
  }

  const status = governor.getStatus();
  assert.equal(completions, 60);
  assert.equal(status.floor.admits, 60);
  assert.equal(status.floor.starved, true);
  assert.equal(status.floor.only_for_ms >= 15 * 60_000, true);
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].event.type, 'memda_background_starved');
  assert.equal(incidents[0].options.fingerprint, 'memda_background_starved');
});

// The fairness meta-test. Three background jobs
// dispatch through a fake worker pool whose request() acquires a REAL
// ResourceGovernor held at 'hard' with a one-per-60s admit floor for 10
// simulated minutes. If dispatch order still ignored overdue-ness (the old
// lane→priority→name sort: lane 1/prio 4, then lane 2/prio 8, then lane
// 2/prio 9), the first job would win every floor slot and the last would
// starve. The fair comparator rotates the single slot, so every job
// runs at least twice and no job waits more than 3 floor intervals + one tick
// between successes. The old order is NOT asserted — only that the new
// one bounds the wait.
test('a one-per-60s hard floor rotates across three background jobs (bounded wait, no starvation)', async (t) => {
  const BASE = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now: BASE });

  const governor = new ResourceGovernor({
    now: () => Date.now(),
    admitFloorMs: 60_000,
    hostPressureProvider: () => ({ level: 'hard', sampledAt: Date.now() }),
    pressureProvider: () => ({}),
    // Keep the meta-test hermetic: no real memory-inventory pressure application.
    applyPressure: () => {},
    propagatePressure: () => ({}),
    logger: { warn() {}, error() {}, info() {} },
  });
  // Prime currentLevel='hard' before the first tick (production samples it on
  // every acquire; the first tick would otherwise sort under the initial 'ok').
  governor.getStatus();

  const pool = {
    resourceGovernor: governor,
    getCapacityFor: () => Number.POSITIVE_INFINITY,
    getStatus: () => ({ name: 'fake-pool', size: 8, workers: [] }),
    async request(_op, payload) {
      // Real governor admission: throws the MEMDA_RESOURCE_DEFERRED deferral
      // error when the floor is not due, exactly as RuntimeWorkerPool.start()
      // -> acquire() does in production.
      const lease = governor.acquire({ name: payload.jobName, criticality: 'background', heavy: true });
      lease.release(); // trivial job body — hold the heavy token for zero time
      return { ok: true };
    },
    async close() {},
  };

  const scheduler = new Scheduler({
    tickMs: 1000,
    minRefireGapMs: 0,
    workerPool: pool,
    governorLevelProvider: () => governor.currentLevel,
    jobBreakerEnabled: false,
  });
  // start() would set this; set it directly so a job with no success yet is
  // "overdue since boot" (a real ratio) rather than the now-fallback (ratio 0).
  scheduler._startedAt = BASE;

  const specs = [
    { name: 'lane1-p4', lane: 1, priority: 4 },
    { name: 'lane2-p8', lane: 2, priority: 8 },
    { name: 'lane2-p9', lane: 2, priority: 9 },
  ];
  for (const s of specs) {
    scheduler.register({
      name: s.name,
      run: async () => ({ ok: true }),
      intervalMs: 30_000,
      worker: true,
      lane: s.lane,
      priority: s.priority,
    });
  }
  const names = specs.map((s) => s.name);
  const successTimes = new Map(names.map((n) => [n, []]));

  const TICKS = 600; // 10 simulated minutes at 1 s/tick
  for (let i = 0; i < TICKS; i += 1) {
    scheduler._tick();
    const pending = names
      .map((n) => scheduler._jobs.get(n).runPromise)
      .filter(Boolean);
    // eslint-disable-next-line no-await-in-loop
    await Promise.allSettled(pending);
    for (const n of names) {
      const st = scheduler._jobs.get(n).state;
      const times = successTimes.get(n);
      if (st.lastSuccessAt != null && times[times.length - 1] !== st.lastSuccessAt) {
        times.push(st.lastSuccessAt);
      }
    }
    t.mock.timers.tick(1000);
  }

  const measured = {};
  for (const n of names) {
    const times = successTimes.get(n);
    let maxGapMs = 0;
    for (let k = 1; k < times.length; k += 1) maxGapMs = Math.max(maxGapMs, times[k] - times[k - 1]);
    measured[n] = {
      runCount: scheduler._jobs.get(n).state.runCount,
      successes: times.length,
      maxGapMs,
    };
  }
  // Evidence for the report / manual inspection (node:test captures stdout).
  console.log(`per-job ${JSON.stringify(measured)}`);

  const budgetMs = 3 * 60_000 + 1000; // 3 floor intervals + one tick
  for (const n of names) {
    assert.ok(measured[n].runCount >= 2, `${n} ran only ${measured[n].runCount} time(s) in 10 min`);
    assert.ok(
      measured[n].maxGapMs <= budgetMs,
      `${n} max gap between successes ${measured[n].maxGapMs}ms > ${budgetMs}ms`,
    );
  }
});

