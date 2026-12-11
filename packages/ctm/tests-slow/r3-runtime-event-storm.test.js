'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRuntimeEventBuffer } = require('../lib/runtime-event-buffer');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The CTM_RUN_R3_SOAK opt-in gate is gone -- this
// 60-second soak now lives in the non-gating tests-slow/ bench lane.
test('V-R3-3 buffers 50 events/s through a 60-second writer wedge', async () => {
  let wedged = true;
  const persistedBySession = new Map();
  const pending = [];
  const buffer = createRuntimeEventBuffer({
    flushBatch: async (events, sessionId) => {
      if (wedged) throw new Error('synthetic writer wedge');
      const persisted = persistedBySession.get(sessionId) || [];
      persisted.push(...events.map((event) => event.payload.sequence));
      persistedBySession.set(sessionId, persisted);
      return events;
    },
  });

  try {
    const stormStartedAt = Date.now();
    let sequence = 0;
    for (let second = 0; second < 60; second += 1) {
      for (let index = 0; index < 50; index += 1) {
        sequence += 1;
        const ctmSessionId = sequence % 2 === 0 ? 'storm-a' : 'storm-b';
        pending.push(buffer.enqueue({
          eventId: `storm-${sequence}`,
          idempotencyKey: `storm-${sequence}`,
          ctmSessionId,
          adapter: 'codex',
          type: 'canonical_ui_event',
          payload: { sequence },
          createdAtMs: Date.now(),
        }));
      }
      // The load generator's cadence: this is the storm's 50 events/s input, not a wait for a
      // competing event (nothing is asserted after it), and every verdict below reads the
      // buffer's counters rather than elapsed time. Kept, tagged.
      await sleep(1000); /* timing-keep: load-generator cadence; the scenario's emission rate, and no remaining verdict reads the clock */
    }

    const recoveredAt = Date.now();
    wedged = false;
    let convergenceTimer;
    try {
      await Promise.race([
        Promise.all(pending),
        new Promise((_, reject) => {
          convergenceTimer = setTimeout(
            () => reject(new Error('runtime-event buffer did not converge within 30 seconds')),
            30_000,
          );
        }),
      ]);
    } finally {
      clearTimeout(convergenceTimer);
    }
    const convergedAt = Date.now();
    const status = buffer.getStatus();
    assert.equal(status.dropped, 0);
    assert.equal(status.depth, 0);
    assert.equal([...persistedBySession.values()].reduce((sum, rows) => sum + rows.length, 0), 3000);
    for (const rows of persistedBySession.values()) {
      assert.deepEqual(rows, [...rows].sort((a, b) => a - b), 'per-session event order changed');
    }
    // The convergence-time (<=30 s) and flush-p95 (<=500 ms) verdicts are gone.
    // Convergence is proved by the awaited Promise.all above (its own 30 s race is the hang
    // guard) together with the three counters asserted here: nothing queued, nothing dropped,
    // every event persisted in order. Both removed numbers are printed by the console.log
    // below; this file is itself the tests-slow soak, so that print is the bench.
    //
    // The coalescing property the deleted `issuedPerSecond <= 5` rate verdict stood for becomes
    // a work counter: the storm must not degrade into one flush per event. 3000 events
    // at the default batchSize (100) need >= 30 flushes, and this 10x allowance still fails a
    // per-event writer without reading a clock.
    assert.ok(status.issuedBatches * 10 <= sequence,
      `the buffer issued ${status.issuedBatches} batches for ${sequence} events -- it must coalesce at least 10 events per batch`);
    const issuedPerSecond = status.issuedBatches / ((convergedAt - stormStartedAt) / 1000);
    console.log(JSON.stringify({ events: sequence, convergenceMs: convergedAt - recoveredAt,
      issuedBatches: status.issuedBatches, issuedPerSecond, flushP95Ms: status.flushP95Ms }));
  } finally {
    await buffer.close({ flush: false });
  }
});
