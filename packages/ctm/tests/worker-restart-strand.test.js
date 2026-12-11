'use strict';

// The restart-strand
// step (lib/worker-restart-strand.js). Unit-level with injected stubs and clock.
//
// The stranded-worker index-read tests live in migration-schema-ahead.test.js,
// which already loads the DB fixture (keeps the test-reach graph unchanged).

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createWorkerRestartStrandStep, WORKER_RESTART_STALL_MS, RESTART_LOST_CLASS,
} = require('../lib/worker-restart-strand');

const BOOT_MS = 1_000_000;
const OFF_FLAGS = { boolFlag: () => true };

function worker(over = {}) {
  return { ctmSessionId: 'w1', parentCtmSessionId: 'lead1', title: 'Fix the thing', generation: 1, ...over };
}

function step(over = {}) {
  const calls = { stamped: [], nudged: [], noticed: [] };
  const deps = {
    listStrandedWorkers: () => [worker()],
    workerLiveness: () => 'live',
    stampTerminal: (w, failure) => { calls.stamped.push({ w, failure }); },
    nudgeWorker: (w, text) => { calls.nudged.push({ w, text }); },
    noticeLead: (w, text) => { calls.noticed.push({ w, text }); },
    lastProgressMs: () => 0,
    now: () => BOOT_MS + 999_999_999,
    log: () => {},
    bootRestoreSettled: () => true,
    bootMs: BOOT_MS,
    bootAt: '2026-12-05T00:00:00.000Z',
    bootCause: { kind: 'crash' },
    stallMs: 600_000,
    flags: OFF_FLAGS,
    ...over,
  };
  return { s: createWorkerRestartStrandStep(deps), calls };
}

test('an absent worker session is stamped failed/restart_lost with the boot cause', async () => {
  const { s, calls } = step({ workerLiveness: () => 'absent' });
  const out = await s.run(BOOT_MS + 50_000);
  assert.deepEqual(out.stamped, ['w1']);
  assert.equal(calls.stamped[0].failure.class, RESTART_LOST_CLASS);
  assert.deepEqual(calls.stamped[0].failure.startedBecause, { kind: 'crash' });
  assert.equal(calls.nudged.length, 0);
});

test('an exited worker session is stamped too', async () => {
  const { s, calls } = step({ workerLiveness: () => 'exited' });
  await s.run(BOOT_MS + 50_000);
  assert.equal(calls.stamped.length, 1);
});

test('a live worker with no progress gets one nudge, then one lead notice after 2 windows', async () => {
  const { s, calls } = step();
  await s.run(BOOT_MS + 600_001);            // first window: nudge
  assert.equal(calls.nudged.length, 1);
  assert.equal(calls.noticed.length, 0);
  await s.run(BOOT_MS + 600_060);            // still the first window: no second nudge
  assert.equal(calls.nudged.length, 1);
  await s.run(BOOT_MS + 2 * 600_001);        // second window: one lead notice
  assert.equal(calls.noticed.length, 1);
  assert.match(calls.noticed[0].text, /has made no progress since CTM restarted at 2026-12-05T00:00:00\.000Z \(crash\)/);
  assert.match(calls.noticed[0].text, /Resume it with memda_resume_worker or stop it\./);
  await s.run(BOOT_MS + 3 * 600_001);        // at most one notice per boot
  assert.equal(calls.noticed.length, 1);
});

test('a worker that resumed progress gets neither nudge nor notice', async () => {
  const { s, calls } = step({ lastProgressMs: () => BOOT_MS + 1000 });
  await s.run(BOOT_MS + 2 * 600_001);
  assert.equal(calls.nudged.length, 0);
  assert.equal(calls.noticed.length, 0);
});

test('nothing runs before bootRestoreSettled()', async () => {
  const { s, calls } = step({ bootRestoreSettled: () => false });
  const out = await s.run(BOOT_MS + 10_000_000);
  assert.equal(out.ran, false);
  assert.equal(calls.stamped.length + calls.nudged.length + calls.noticed.length, 0);
});

test('flag off disables the step', async () => {
  const { s } = step({ flags: { boolFlag: () => false } });
  const out = await s.run(BOOT_MS + 10_000_000);
  assert.equal(out.reason, 'flag_off');
});

test('a workerLiveness that throws skips that worker and never aborts the tick', async () => {
  const { s, calls } = step({
    listStrandedWorkers: () => [worker({ ctmSessionId: 'w-boom' }), worker({ ctmSessionId: 'w-ok' })],
    workerLiveness: (id) => { if (id === 'w-boom') throw new Error('liveness down'); return 'absent'; },
  });
  const out = await s.run(BOOT_MS + 50_000);
  assert.equal(out.ran, true);
  assert.deepEqual(calls.stamped.map((c) => c.w.ctmSessionId), ['w-ok']);
});

test('the source default stall window is 600 000 ms', () => {
  assert.equal(WORKER_RESTART_STALL_MS, 600_000);
});
