'use strict';

// meta-test: the retire/respawn oscillation,
// end to end, under an ABUSIVE caller. Before the fix the pressure timer retired
// every idle service worker down to keep=2 every 30 s whenever the verdict said
// capacityConstrained, with no idle floor and no lifetime floor; the next routed
// request respawned the worker; tens of thousands of respawns accumulated.
//
// Shape: a REAL pool of 6 (real worker_threads, real requests) plus a FAKE clock
// that drives ONLY the trim cadence (lib/trim-cadence.js is clock-injectable for
// exactly this). The cadence is offered a trim every 5 s for 10 SIMULATED minutes
// -- the previous shape would run ~20 trims and retire on every one; the
// shared cadence backs off 30->60->120->...->900 s as each trim reclaims nothing,
// so only a handful of rounds run at all. A service read every 2 s (real request,
// 10 simulated minutes of reads) proves the pool stays available the whole time.
//
// Worker timestamps (lastActiveAt/startedAt) are REAL: the point under test is
// that recently-ACTIVE workers are never retired. To make the 5-min lifetime
// floor pass within a short wall-clock test, startedAt is aged to 10 min ago ONCE
// at the start (documented test-only stamp); lastActiveAt is then refreshed by
// the real reads, exactly as in production.
//
// Wall-clock budget: < 60 s total (the 10 minutes are simulated cadence time;
// the real-time loop advances wall-clock in small sleeps only as long as the
// cadence still has simulated time to run).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createReadPoolClient } = require('../lib/read-pool-client');
const { createTrimCadence } = require('../lib/trim-cadence');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('10 simulated minutes of capacity-pressure trims never oscillate the pool', async () => {
  const pool = createReadPoolClient({ size: 6, requestTimeoutMs: 10_000 });
  await pool.start();
  try {
    // Test-only age (see header): the lifetime floor reads real startedAt, so
    // make every worker lifetime-mature up front; the idle floor reads the
    // lastActiveAt the real reads keep refreshing.
    for (const w of pool._workers) w.startedAt = Date.now() - 600_000;

    // The cadence runs on a fake clock; the pool runs on the real one.
    let simNow = Date.now();
    const cadence = createTrimCadence({ now: () => simNow });

    const SIM_END = simNow + 10 * 60_000; // 10 simulated minutes
    const STEP_MS = 5_000; // the pressure timer's cadence
    let retireRounds = 0; // rounds that actually called retireIdleWorkers
    let retiringRounds = 0; // rounds that retired >= 1 worker
    let reads = 0;

    // One service read every 2 s of simulated time -- overlapping with the
    // cadence loop below, driven by the same fake clock with real awaits so
    // each ping actually round-trips through a live worker.
    const readPings = (async () => {
      for (let readAt = simNow; readAt < SIM_END; readAt += 2_000) {
        const res = await pool.request('ping', { ts: reads }, { requestClass: 'service', timeoutMs: 5000 });
        assert.equal(res.pong, true, `service read ${reads} must resolve`);
        assert.equal(res.ts, reads);
        reads += 1;
      }
    })();

    for (; simNow < SIM_END; simNow += STEP_MS) {
      const gate = cadence.shouldRun();
      if (gate.run) {
        retireRounds += 1;
        const result = await pool.retireIdleWorkers({ keep: 2, reason: 'capacity-pressure' });
        if (result.retired >= 1) retiringRounds += 1;
        // The pressure trim reclaimed nothing (freedMB 0 is the observed
        // incident shape: thousands of warn trims freed 0 bytes each).
        cadence.record({ freedMB: 0 });
      }
      // Small real sleep so real requests/pool state can progress while the
      // simulated clock advances in steps (keeps wall-clock well under 60 s:
      // 120 simulated steps x ~10 ms of real time each).
      await sleep(10);
    }

    await readPings;

    const status = pool.getStatus();
    // The previous shape retired ~9 workers every 30 s for 10 min and respawned
    // them on the next read -- hundreds of respawns. The cadence runs a
    // handful of rounds and its floors keep every recently-active worker.
    assert.ok(status.respawns <= 6, `respawns=${status.respawns} must be <= pool size 6`);
    assert.ok(retireRounds <= 6, `trim rounds that ran=${retireRounds} (the cadence backs off to 900 s)`);
    assert.ok(retiringRounds <= 2, `retire rounds that retired >=1 worker=${retiringRounds}`);
    assert.ok(status.respawnsLast10Min < 20, `respawnsLast10Min=${status.respawnsLast10Min} (no storm)`);
    assert.ok(reads >= 280, `service reads completed=${reads} (one per 2 s of the 10 simulated minutes)`);
    assert.ok(status.retireSkippedBusy + status.retireSkippedYoung >= 1,
      `floor protections recorded: busy=${status.retireSkippedBusy} young=${status.retireSkippedYoung}`);
  } finally {
    await pool.close();
  }
});
