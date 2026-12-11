'use strict';
// Progress-aware circuit breaker in the cooperative
// scheduler. Distinct from the pre-existing exception-only `quarantined` (tested in
// tests/db-owner-cooperative-scheduler.test.js) and the recoverable cooldown/probation cycle,
// which always expires and retries — even for a job that is breaching the ceiling AND making
// zero net progress every slice (conversation-import re-scanning a byte-complete giant
// forever). See lib/db-owner-cooperative-scheduler.js `_drive`'s breach block.
const { test } = require('node:test');
const assert = require('node:assert');
const { createCoopScheduler } = require('../lib/db-owner-cooperative-scheduler');

// Minimal fake scheduler: records register() descriptors and wake() calls (same shape used by
// tests/db-owner-cooperative-scheduler.test.js).
function fakeScheduler() {
  const registered = new Map();
  const wakes = [];
  return {
    registered, wakes,
    register(desc) { registered.set(desc.name, desc); return this; },
    wake(name, reason) { wakes.push({ name, reason }); },
  };
}

// Drives are otherwise gated by cooldown/probation/soft-quarantine (all fixed-clock windows).
// These tests care about repeated BREACH behavior across many slices, not the cooldown timing
// itself (covered by tests/db-owner-cooperative-scheduler.test.js), so jump the fake clock past
// whichever gate the previous slice set before driving again — same idiom as the existing
// "repeated ceiling breaches enter probation" test (`t += 10_000_000`), just generalized.
function pastGates(coop, name, currentT) {
  const status = coop.statusReport().find((s) => s.name === name);
  return Math.max(currentT, status.cooldownUntil, status.probationUntil, status.softQuarantineUntil, status.backoffUntil) + 1;
}

test('a job that always breaches and never progresses reaches soft-quarantine within N and stops being re-driven', async () => {
  let t = 0;
  const sched = fakeScheduler();
  const lines = [];
  const coop = createCoopScheduler({
    scheduler: sched,
    now: () => t,
    log: { error: (line) => lines.push(line) },
    breachBreakerN: 3,
    // Keep maxBreaches high so the existing probation path never fires first — isolates the
    // breach-without-progress mechanism from the pre-existing cooldown/probation cycle.
    maxBreaches: 1000,
  });
  let calls = 0;
  coop.register({
    name: 'never-progresses',
    intervalMs: 1000,
    hardCeilingMs: 50,
    // Every slice breaches (120ms > 50ms) and returns items:0 (zero progress) with hasMore:true —
    // exactly the same shape (a byte-complete giant re-scanned forever).
    step: async () => { calls += 1; t += 120; return { hasMore: true, items: 0 }; },
  });

  let lastResult;
  let status;
  for (let i = 0; i < 3; i++) {
    lastResult = await coop._drive('never-progresses');
    status = coop.statusReport()[0];
    if (i < 2) t = pastGates(coop, 'never-progresses', t); // only hop past cooldown for slices before entry
  }
  assert.strictEqual(status.consecutiveBreachesWithoutProgress, 3, 'breach-without-progress streak reached N');
  assert.strictEqual(lastResult.softQuarantine, true, 'third breach enters soft-quarantine');
  assert.ok(status.softQuarantineUntil > t, 'soft-quarantine deadline set into the future');
  assert.strictEqual(status.quarantined, false, 'distinct from the exception-only sticky quarantine');
  assert.ok(
    lines.some((line) => line.includes('[coop-watchdog]') && line.includes('action=soft-quarantine') && line.includes('reason=breach-without-progress')),
    'soft-quarantine log line emitted',
  );
  // No re-wake was ever issued: every slice breached, so `hasMore` was never reached in the
  // healthy/cooldown/probation return paths that call scheduler.wake().
  assert.deepStrictEqual(sched.wakes, [], 'never woken while every slice breaches');

  // Stops being re-driven: while in soft-quarantine the SAME registered job is skipped before
  // `step` ever runs again (re-registering would reset status, so drive the existing job, with
  // the clock still inside the soft-quarantine window).
  assert.strictEqual(calls, 3, 'sanity: step ran exactly 3 times so far');
  const skipResult = await coop._drive('never-progresses');
  assert.strictEqual(skipResult.skipped, 'soft-quarantine');
  assert.strictEqual(calls, 3, 'step did not run again while soft-quarantined');
  assert.strictEqual(coop.statusReport()[0].skips['soft-quarantine'], 1);
});

test('a job that breaches but DOES progress is never soft-quarantined', async () => {
  let t = 0;
  const sched = fakeScheduler();
  const coop = createCoopScheduler({
    scheduler: sched,
    now: () => t,
    log: { error() {} },
    breachBreakerN: 3,
    maxBreaches: 1000,
  });
  coop.register({
    name: 'slow-but-productive',
    intervalMs: 1000,
    hardCeilingMs: 50,
    // Every slice still breaches the ceiling (120ms > 50ms) but makes real progress each time
    // (items > 0) — e.g. a giant backlog that is slow per-slice but genuinely draining.
    step: async () => { t += 120; return { hasMore: true, items: 5 }; },
  });

  for (let i = 0; i < 10; i++) {
    const r = await coop._drive('slow-but-productive');
    assert.notStrictEqual(r.softQuarantine, true, `slice ${i} must not soft-quarantine a progressing job`);
    t = pastGates(coop, 'slow-but-productive', t);
  }
  const status = coop.statusReport()[0];
  assert.strictEqual(status.consecutiveBreachesWithoutProgress, 0, 'progress clears the streak every slice');
  assert.strictEqual(status.softQuarantineUntil, 0, 'never soft-quarantined');
  assert.strictEqual(status.productiveSteps, 10);
});

test('a slice that only advances the BYTE cursor (items:0, progressBytes>0) is progress — cooldown, never soft-quarantine', async () => {
  let t = 0;
  const sched = fakeScheduler();
  const lines = [];
  const coop = createCoopScheduler({
    scheduler: sched,
    now: () => t,
    log: { error: (line) => lines.push(line) },
    breachBreakerN: 3,
    maxBreaches: 1000, // isolate the byte-progress signal from the probation cycle
  });
  coop.register({
    name: 'byte-progress',
    intervalMs: 1000,
    hardCeilingMs: 50,
    // Shape: an oversized Codex line skip advances the committed byte cursor but imports 0
    // rows. This job breaches the ceiling every slice yet moves 2.2MB of bytes each time.
    step: async () => { t += 120; return { hasMore: true, items: 0, progressBytes: 2_200_000 }; },
  });

  // Drive well past breachBreakerN (3): a job moving bytes must never accumulate the
  // breach-without-progress streak, so it always takes the recoverable cooldown path.
  for (let i = 0; i < 10; i++) {
    const r = await coop._drive('byte-progress');
    assert.notStrictEqual(r.softQuarantine, true, `slice ${i} must not soft-quarantine a byte-moving job`);
    assert.strictEqual(r.cooldown, true, `slice ${i} takes the recoverable cooldown path`);
    t = pastGates(coop, 'byte-progress', t);
  }
  const status = coop.statusReport()[0];
  assert.strictEqual(status.consecutiveBreachesWithoutProgress, 0, 'byte progress clears the streak every slice');
  assert.strictEqual(status.softQuarantineUntil, 0, 'never soft-quarantined');
  assert.strictEqual(status.productiveSteps, 10, 'each byte-moving slice counts as productive');
  assert.strictEqual(
    lines.some((line) => line.includes('action=soft-quarantine')),
    false,
    'no soft-quarantine log line for a byte-moving job',
  );
});

test('items:0 and progressBytes:0 (zero bytes moved) still soft-quarantines after the breaker count', async () => {
  let t = 0;
  const coop = createCoopScheduler({
    scheduler: fakeScheduler(),
    now: () => t,
    log: { error() {} },
    breachBreakerN: 3,
    maxBreaches: 1000,
  });
  coop.register({
    name: 'no-progress-explicit',
    intervalMs: 1000,
    hardCeilingMs: 50,
    // Same shape as the byte-moving job but with an explicit zero byte advance.
    step: async () => { t += 120; return { hasMore: true, items: 0, progressBytes: 0 }; },
  });

  let lastResult;
  for (let i = 0; i < 3; i++) {
    lastResult = await coop._drive('no-progress-explicit');
    if (i < 2) t = pastGates(coop, 'no-progress-explicit', t);
  }
  assert.strictEqual(lastResult.softQuarantine, true, 'zero byte advance still enters soft-quarantine at N');
  assert.strictEqual(coop.statusReport()[0].consecutiveBreachesWithoutProgress, 3);
});

test('kill switch CTM_COOP_PROGRESS_BREAKER=0 restores infinite-retry behavior (never soft-quarantines)', async () => {
  let t = 0;
  const sched = fakeScheduler();
  const coop = createCoopScheduler({
    scheduler: sched,
    now: () => t,
    log: { error() {} },
    progressBreakerEnabled: false, // mirrors process.env.CTM_COOP_PROGRESS_BREAKER === '0'
    breachBreakerN: 3,
    maxBreaches: 1000,
  });
  coop.register({
    name: 'never-progresses-legacy',
    intervalMs: 1000,
    hardCeilingMs: 50,
    step: async () => { t += 120; return { hasMore: true, items: 0 }; },
  });

  for (let i = 0; i < 20; i++) {
    const r = await coop._drive('never-progresses-legacy');
    assert.notStrictEqual(r.softQuarantine, true, 'breaker disabled: never enters soft-quarantine');
    t = pastGates(coop, 'never-progresses-legacy', t);
  }
  const status = coop.statusReport()[0];
  assert.strictEqual(status.consecutiveBreachesWithoutProgress, 0, 'counter never tracked while disabled');
  assert.strictEqual(status.softQuarantineUntil, 0);
  assert.strictEqual(status.skips['soft-quarantine'], 0);
  assert.ok(status.ceilingBreaches > 0, 'sanity: it really was breaching the whole time');
});

test('releaseQuarantine also clears soft-quarantine state (single operator lever)', async () => {
  let t = 0;
  const coop = createCoopScheduler({
    scheduler: fakeScheduler(),
    now: () => t,
    log: { error() {} },
    breachBreakerN: 2,
    maxBreaches: 1000,
  });
  coop.register({
    name: 'stuck',
    intervalMs: 1000,
    hardCeilingMs: 50,
    step: async () => { t += 120; return { hasMore: true, items: 0 }; },
  });
  await coop._drive('stuck');
  t = pastGates(coop, 'stuck', t);
  const r = await coop._drive('stuck');
  assert.strictEqual(r.softQuarantine, true);
  assert.ok(coop.statusReport()[0].softQuarantineUntil > t - 1);

  coop.releaseQuarantine('stuck', 'operator-cleared');
  const status = coop.statusReport()[0];
  assert.strictEqual(status.softQuarantineUntil, 0);
  assert.strictEqual(status.softQuarantineCount, 0);
  assert.strictEqual(status.consecutiveBreachesWithoutProgress, 0);
});

test('soft-quarantine wait grows exponentially (capped) across repeated re-offenses', async () => {
  let t = 0;
  const coop = createCoopScheduler({
    scheduler: fakeScheduler(),
    now: () => t,
    log: { error() {} },
    breachBreakerN: 1, // enter soft-quarantine on the very first breach-without-progress
    maxBreaches: 1000,
    softQuarantineBaseMs: 1000,
    softQuarantineMaxMs: 5000,
  });
  coop.register({
    name: 'repeat-offender',
    intervalMs: 1000,
    hardCeilingMs: 50,
    step: async () => { t += 120; return { hasMore: true, items: 0 }; },
  });

  const waits = [];
  for (let i = 0; i < 4; i++) {
    const r = await coop._drive('repeat-offender');
    assert.strictEqual(r.softQuarantine, true);
    // `t` here is exactly the `now()` the implementation used to compute softQuarantineUntil
    // (the step already advanced it; nothing advances it further until the next loop iteration).
    waits.push(coop.statusReport()[0].softQuarantineUntil - t);
    t = pastGates(coop, 'repeat-offender', t); // hop past the soft-quarantine window for the next offense
  }
  assert.deepStrictEqual(waits, [1000, 2000, 4000, 5000], 'doubles each re-offense, capped at softQuarantineMaxMs');
});
