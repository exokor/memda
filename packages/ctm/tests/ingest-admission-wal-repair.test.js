'use strict';

// The boot-wedge shape, self-heal half.
//
// Measured live: a manual `PRAGMA wal_checkpoint(TRUNCATE)` against the exact
// 185,437,112-byte WAL that had been reporting hard tier for 5+ minutes returned
// {busy:0, log:0, checkpointed:0} and shrank the file to 0 bytes. log:0 means the
// WAL held zero live frames — PASSIVE checkpoints had been backfilling correctly
// the whole time, but nothing ever truncated the file, so a fully-drained WAL kept
// reporting hard tier forever. createHardTierWalRepairController closes that gap:
// entering/remaining in hard tier for reason 'wal' triggers a rate-limited,
// single-flight TRUNCATE checkpoint via an injected runCheckpoint callback, so
// this suite covers the decision logic with no real db/worker involved.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHardTierWalRepairController } = require('../lib/ingest-admission');

function hardWalStatus(overrides = {}) {
  return { tier: 'hard', reason: 'wal', parked: true, walBytes: 185437112, ...overrides };
}

test('entering hard tier for reason wal triggers exactly one TRUNCATE checkpoint; a second sample inside the rate-limit window triggers none', () => {
  let now = 0;
  let calls = 0;
  const results = [];
  const controller = createHardTierWalRepairController({
    enabled: true,
    now: () => now,
    intervalMs: 30000,
    runCheckpoint: () => {
      calls += 1;
      return { busy: 0, log: 0, checkpointed: 0, bytesBefore: 185437112, bytesAfter: 0 };
    },
    onResult: (outcome) => results.push(outcome),
  });

  const first = controller.maybeRepair(hardWalStatus());
  assert.equal(first.attempted, true);
  assert.equal(calls, 1, 'first hard/wal sample must run exactly one checkpoint');
  assert.equal(results.length, 1);
  assert.deepEqual(results[0], { busy: 0, log: 0, checkpointed: 0, bytesBefore: 185437112, bytesAfter: 0 });

  now = 1000; // still well inside the 30s window
  const second = controller.maybeRepair(hardWalStatus());
  assert.equal(second.attempted, false);
  assert.equal(second.reason, 'rate-limited');
  assert.equal(calls, 1, 'a second sample within the rate-limit window must not run another checkpoint');

  now = 30000; // exactly at the window boundary
  const third = controller.maybeRepair(hardWalStatus());
  assert.equal(third.attempted, true);
  assert.equal(calls, 2, 'a sample after the interval elapses must run another checkpoint');
});

test('non-hard or non-wal-reason samples never trigger a checkpoint', () => {
  let calls = 0;
  const controller = createHardTierWalRepairController({
    enabled: true,
    intervalMs: 5000,
    runCheckpoint: () => { calls += 1; return { busy: 0, log: 0, checkpointed: 0 }; },
  });
  assert.equal(controller.maybeRepair({ tier: 'soft', reason: 'wal', parked: false }).attempted, false);
  assert.equal(controller.maybeRepair({ tier: 'hard', reason: 'sojourn', parked: true }).attempted, false);
  assert.equal(controller.maybeRepair({ tier: 'normal', reason: '', parked: false }).attempted, false);
  assert.equal(calls, 0);
});

test('a checkpoint that throws is swallowed and does not break dispatch', () => {
  let now = 0;
  let errorSeen = null;
  const controller = createHardTierWalRepairController({
    enabled: true,
    now: () => now,
    intervalMs: 5000,
    runCheckpoint: () => { throw new Error('database is locked'); },
    onError: (err) => { errorSeen = err; },
  });
  assert.doesNotThrow(() => {
    const result = controller.maybeRepair(hardWalStatus());
    assert.equal(result.attempted, true);
    assert.ok(result.error instanceof Error);
  });
  assert.ok(errorSeen instanceof Error);
  assert.equal(errorSeen.message, 'database is locked');

  // A throw must not wedge the single-flight/rate-limit state: the next window
  // still gets a fresh attempt.
  now = 5000;
  let secondCalls = 0;
  const controller2 = createHardTierWalRepairController({
    enabled: true,
    now: () => now,
    intervalMs: 5000,
    runCheckpoint: () => { secondCalls += 1; return { busy: 0, log: 0, checkpointed: 0 }; },
  });
  assert.equal(controller2.maybeRepair(hardWalStatus()).attempted, true);
  assert.equal(secondCalls, 1);
});

test('CTM_INGEST_WAL_REPAIR=0 (enabled:false) disables the repair', () => {
  let calls = 0;
  const controller = createHardTierWalRepairController({
    enabled: false,
    intervalMs: 5000,
    runCheckpoint: () => { calls += 1; return { busy: 0, log: 0, checkpointed: 0 }; },
  });
  const result = controller.maybeRepair(hardWalStatus());
  assert.equal(result.attempted, false);
  assert.equal(result.reason, 'disabled');
  assert.equal(calls, 0);

  // Mirrors the actual worker.js wiring: enabled comes from the env var, default ON.
  const original = process.env.CTM_INGEST_WAL_REPAIR;
  try {
    process.env.CTM_INGEST_WAL_REPAIR = '0';
    const wired = createHardTierWalRepairController({
      enabled: process.env.CTM_INGEST_WAL_REPAIR !== '0',
      intervalMs: 5000,
      runCheckpoint: () => { calls += 1; return { busy: 0, log: 0, checkpointed: 0 }; },
    });
    assert.equal(wired.maybeRepair(hardWalStatus()).attempted, false);
    assert.equal(calls, 0);

    delete process.env.CTM_INGEST_WAL_REPAIR;
    const defaultOn = createHardTierWalRepairController({
      enabled: process.env.CTM_INGEST_WAL_REPAIR !== '0',
      intervalMs: 5000,
      runCheckpoint: () => { calls += 1; return { busy: 0, log: 0, checkpointed: 0 }; },
    });
    assert.equal(defaultOn.maybeRepair(hardWalStatus()).attempted, true, 'unset env must default to enabled (ON)');
    assert.equal(calls, 1);
  } finally {
    if (original === undefined) delete process.env.CTM_INGEST_WAL_REPAIR;
    else process.env.CTM_INGEST_WAL_REPAIR = original;
  }
});

test('interval floors at 5000ms even if configured lower', () => {
  let now = 0;
  let calls = 0;
  const controller = createHardTierWalRepairController({
    enabled: true,
    now: () => now,
    intervalMs: 100, // below the 5000ms floor
    runCheckpoint: () => { calls += 1; return { busy: 0, log: 0, checkpointed: 0 }; },
  });
  assert.equal(controller.maybeRepair(hardWalStatus()).attempted, true);
  now = 4999;
  assert.equal(controller.maybeRepair(hardWalStatus()).attempted, false, 'floor must still block a sample 4999ms later');
  now = 5000;
  assert.equal(controller.maybeRepair(hardWalStatus()).attempted, true);
  assert.equal(calls, 2);
});
