'use strict';
// A REVIEW worker's lease renews on REPORT GROWTH only. A bare
// writer-action count -- the implementation/legacy evidence -- no longer renews a review worker
// and neither does the owned-path fingerprint branch (a review worker owns no files). This file
// drives `createProgressGuard` directly, with the same fake observer / budget snapshot / clock
// seams the renewal cases in worker-turn-count.03.test.js use, plus an injected `readReportBytes`.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createProgressGuard, RENEW_AT } = require('../lib/session-create/worker-progress-guard');
const { WorkerStreamObserver } = require('../lib/worker-turn-counter');

const flush = () => new Promise((resolve) => setImmediate(resolve));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A 75 %-of-128 budget snapshot (96/128 requests), matching the shape worker-turn-count.03 uses.
const snap = (over = {}) => ({
  stop: null, lease: 1, leaseCeiling: 4, startedAt: 0, requestCount: 0, knownOutputTokens: 0, reservedOutputTokens: 0,
  limits: { maxProviderRequests: 128, maxOutputTokensTotal: 256000, deadlineMs: 1800000 }, ...over,
});

// `reportBytes` is a shared mutable fake the injected reader reads at call time; set `.n` to move
// the report's measured size. `reportPath` (with no injected reader) exercises the guard's own
// default `fs.promises.stat` reader instead -- the real ENOENT/growth behaviour.
function guardFixture({ profile = 'review', snapshots, writes = { n: 0 }, bash = { n: 0 }, renewResult = { accepted: true }, reportPath, injectReader = true, settleMs = 0 }) {
  const reportBytes = { n: 0 };
  const observer = new WorkerStreamObserver({ agent: 'claude' });
  const timers = [];
  const renewals = [];
  const renewed = [];
  let i = 0;
  const guard = createProgressGuard({
    session: {}, observer, now: () => 1000, proxied: true, generation: 1,
    recipe: { workerProfile: profile }, profile, reportPath,
    ...(injectReader ? { readReportBytes: async () => reportBytes.n } : {}),
    setTimer: (fn, ms) => { const handle = { fn, ms, cleared: false, unref() {} }; timers.push(handle); return handle; },
    clearTimer: (handle) => { handle.cleared = true; },
    writeToolCalls: () => writes.n,
    bashCalls: () => bash.n,
    readBudget: async () => snapshots[Math.min(i++, snapshots.length - 1)],
    renewLease: async (req) => { renewals.push(req); return renewResult; },
    onRenew: (entry) => renewed.push(entry),
  });
  guard.start(1000);
  // `settleMs` lets a real `fs.promises.stat` land between ticks (otherwise the guard's
  // budgetReading re-entrancy guard skips the next tick while a read is still in flight).
  const tick = async () => { timers[timers.length - 1].fn(); await flush(); if (settleMs) await wait(settleMs); await flush(); };
  return { guard, renewals, renewed, tick, writes, bash, reportBytes };
}

test('RENEW_AT is 0.75', () => assert.equal(RENEW_AT, 0.75));

test('a review guard with writer actions +3 and an unchanged report does not renew', async () => {
  const f = guardFixture({ snapshots: [snap({ requestCount: 96 })] });
  await flush();
  f.writes.n = 3;
  f.reportBytes.n = 0; // report never grew since the seed
  await f.tick();
  assert.deepEqual(f.renewals, [], 'a writer-action count is not a review worker\'s evidence');
  assert.deepEqual(f.renewed, []);
});

test('the same review setup renews once when the report grows, with evidence report_growth', async () => {
  const f = guardFixture({ snapshots: [snap({ requestCount: 96 })] });
  await flush();
  f.writes.n = 3; // irrelevant for review
  f.reportBytes.n = 1; // the report grew by one byte since the seed
  await f.tick();
  assert.deepEqual(f.renewals, [{ generation: 1, lease: 2 }], 'exactly one renewal');
  assert.equal(f.renewed.length, 1);
  assert.equal(f.renewed[0].evidence, 'report_growth');
  assert.equal(f.renewed[0].trigger, 'requests');
});

test('after an accepted renewal a second 75 % tick with no further growth does not renew', async () => {
  const f = guardFixture({ snapshots: [
    snap({ requestCount: 96 }),
    snap({ lease: 2, requestCount: 200, limits: { maxProviderRequests: 256, maxOutputTokensTotal: 512000, deadlineMs: 3600000 } }),
    snap({ lease: 2, requestCount: 200, limits: { maxProviderRequests: 256, maxOutputTokensTotal: 512000, deadlineMs: 3600000 } }),
  ] });
  await flush();
  f.reportBytes.n = 5;
  await f.tick();
  assert.deepEqual(f.renewals.map((r) => r.lease), [2], 'first growth renews');
  await f.tick();
  assert.deepEqual(f.renewals.map((r) => r.lease), [2], 'no further growth: the checkpoint moved, so no second renewal');
  f.reportBytes.n = 9;
  await f.tick();
  assert.deepEqual(f.renewals.map((r) => r.lease), [2, 3], 'growth past the checkpoint renews again');
});

test('ENOENT is 0 bytes -- a report created after the guard starts counts as growth (default reader)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-renew-'));
  const reportPath = path.join(dir, 'report.md'); // not created yet
  try {
    const f = guardFixture({ snapshots: [snap({ requestCount: 96 })], reportPath, injectReader: false, settleMs: 25 });
    await flush(); // the start() seed stats a missing report -> 0
    await f.tick();
    assert.deepEqual(f.renewals, [], 'a still-missing report (0 bytes) does not renew');

    fs.writeFileSync(reportPath, 'finding\n'); // created AFTER the guard started
    await f.tick();
    assert.equal(f.renewals.length, 1, 'a report created after start is growth from 0');
    assert.equal(f.renewed[0].evidence, 'report_growth');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an implementation guard is unchanged -- writer actions +1 renews with evidence writer_actions', async () => {
  const f = guardFixture({ profile: 'implementation', snapshots: [snap({ requestCount: 96 })] });
  await flush();
  f.writes.n = 1;
  await f.tick();
  assert.deepEqual(f.renewals, [{ generation: 1, lease: 2 }]);
  assert.equal(f.renewed.length, 1);
  assert.equal(f.renewed[0].evidence, 'writer_actions');
});
