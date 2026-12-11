'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createReclaimRecorder } = require('../lib/reclaim-evidence');

// Fake scheduler: captures scheduled callbacks instead of using real timers so the 5s
// coalescing window can be driven deterministically (fire once, synchronously, on demand).
function fakeScheduler() {
  const scheduled = [];
  return {
    scheduleTimer: (fn, delay) => {
      const handle = { fn, delay, unref() { return handle; } };
      scheduled.push(handle);
      return handle;
    },
    fireAll: async () => {
      const pending = scheduled.splice(0);
      for (const handle of pending) await handle.fn();
    },
  };
}

test('reclaim-evidence: coalesces 3 reclaims inside the window into exactly one after-sample call', async () => {
  const { scheduleTimer, fireAll } = fakeScheduler();
  const appended = [];
  let sampleCalls = 0;
  const recorder = createReclaimRecorder({
    appendParkRecord: (record) => appended.push(record),
    sampleFootprintMB: async () => { sampleCalls += 1; return 100; },
    scheduleTimer,
    now: () => 12345,
  });

  recorder.recordReclaim({ action: 'retire', detail: { heapUsedBefore: 10 * 1024 * 1024, workersRetired: 1 }, beforeFootprintMB: 200 });
  recorder.recordReclaim({ action: 'retire', detail: { heapUsedBefore: 10 * 1024 * 1024, workersRetired: 1 }, beforeFootprintMB: 200 });
  recorder.recordReclaim({ action: 'trim', detail: { freedMB: 0 }, beforeFootprintMB: 200 });

  await fireAll();

  assert.equal(sampleCalls, 1, 'one after-sample call must serve all 3 reclaims in the window');
  assert.equal(recorder._getAfterSampleCallCountForTests(), 1);
  assert.equal(appended.length, 3);
  for (const record of appended) {
    assert.equal(record.event, 'reclaim');
    assert.deepEqual(record.after, { footprintMB: 100, atMs: 12345 });
  }
  assert.equal(appended[0].action, 'retire');
  assert.equal(appended[2].action, 'trim');
});

test('reclaim-evidence: retireNoReclaim flips true after 3 low-delta retirements, false after a high-delta one', async () => {
  const { scheduleTimer, fireAll } = fakeScheduler();
  let afterMB = 199; // before(200) - after(199) = 1MB delta; heapUsedBefore 10MB -> threshold 5MB -> below
  const recorder = createReclaimRecorder({
    appendParkRecord: () => {},
    sampleFootprintMB: async () => afterMB,
    scheduleTimer,
    now: () => Date.now(),
  });

  const heapUsedBefore = 10 * 1024 * 1024; // 10 MiB -> threshold 5 MiB
  for (let i = 0; i < 3; i += 1) {
    recorder.recordReclaim({ action: 'retire', detail: { heapUsedBefore, workersRetired: 1 }, beforeFootprintMB: 200 });
    await fireAll();
    if (i < 2) assert.equal(recorder.getRetireNoReclaim(), false, `flag should not be true before 3 retirements (i=${i})`);
  }
  assert.equal(recorder.getRetireNoReclaim(), true, 'all 3 below the 50% threshold -> flag true');
  assert.equal(recorder.getReclaimRing().length, 3);

  // Now one retirement with Δ >= 50% of heapUsedBefore (200 - 90 = 110MB >= 5MB threshold).
  afterMB = 90;
  recorder.recordReclaim({ action: 'retire', detail: { heapUsedBefore, workersRetired: 1 }, beforeFootprintMB: 200 });
  await fireAll();
  assert.equal(recorder.getRetireNoReclaim(), false, 'a >=50% reclaim resets the flag');
});

test('reclaim-evidence: trim reclaims never affect the retire ring/flag', async () => {
  const { scheduleTimer, fireAll } = fakeScheduler();
  const recorder = createReclaimRecorder({
    appendParkRecord: () => {},
    sampleFootprintMB: async () => 200, // no delta at all
    scheduleTimer,
    now: () => Date.now(),
  });
  for (let i = 0; i < 5; i += 1) {
    recorder.recordReclaim({ action: 'trim', detail: { freedMB: 0 }, beforeFootprintMB: 200 });
    await fireAll();
  }
  assert.equal(recorder.getReclaimRing().length, 0);
  assert.equal(recorder.getRetireNoReclaim(), false);
});

test('reclaim-evidence: a broken appendParkRecord/sampleFootprintMB never throws out of the flush', async () => {
  const { scheduleTimer, fireAll } = fakeScheduler();
  const recorder = createReclaimRecorder({
    appendParkRecord: () => { throw new Error('disk full'); },
    sampleFootprintMB: async () => { throw new Error('footprint missing'); },
    scheduleTimer,
    now: () => Date.now(),
    logger: { warn: () => {} },
  });
  recorder.recordReclaim({ action: 'retire', detail: { heapUsedBefore: 1024 * 1024, workersRetired: 1 }, beforeFootprintMB: 100 });
  await assert.doesNotReject(fireAll());
});

test('retire hook carries the RETIRED workers\' heapUsed, not the main thread\'s', async () => {
  const { createReadPoolClient } = require('../lib/read-pool-client');
  const calls = [];
  // size=6: reservedInteractiveWorkers=2, serviceWorkers=4 -> keep:2 retires 2 service workers.
  const pool = createReadPoolClient({ size: 6, requestTimeoutMs: 10_000, onWorkerRetired: (payload) => calls.push(payload) });
  try {
    await pool.start();
    for (const w of pool._workers) w.memory = { ...w.memory, heapUsed: 7 * 1024 * 1024 };
    // floors: age past the 5-min lifetime / 60-s idle floor (test-only)
    for (const w of pool._workers) { w.startedAt = Date.now() - 600_000; w.lastActiveAt = Date.now() - 90_000; }
    const result = await pool.retireIdleWorkers({ keep: 2, reason: 'test' });
    assert.ok(result.retired >= 1, 'at least one service worker retired');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].count, result.retired);
    assert.equal(calls[0].heapUsedBefore, result.retired * 7 * 1024 * 1024,
      'heapUsedBefore = Σ retired workers\' last-known heapUsed (captured before close() zeroes it)');
  } finally {
    await pool.close();
  }
});
