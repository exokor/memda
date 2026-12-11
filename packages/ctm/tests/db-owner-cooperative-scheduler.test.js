'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { createCoopScheduler, coopSchedulerEnabled } = require('../lib/db-owner-cooperative-scheduler');

test('coopSchedulerEnabled defaults ON; CTM_COOP_SCHEDULER=0/false/off/no disables', () => {
  // Default ON: unset or empty → enabled.
  assert.strictEqual(coopSchedulerEnabled({}), true, 'unset → enabled by default');
  assert.strictEqual(coopSchedulerEnabled({ CTM_COOP_SCHEDULER: '' }), true, 'empty → enabled');
  assert.strictEqual(coopSchedulerEnabled({ CTM_COOP_SCHEDULER: '1' }), true, 'explicit 1 → enabled');
  // Kill switch: only explicit disable values turn it off (case-insensitive, trimmed).
  for (const v of ['0', 'false', 'off', 'no', 'FALSE', ' Off ', 'No']) {
    assert.strictEqual(coopSchedulerEnabled({ CTM_COOP_SCHEDULER: v }), false, `${JSON.stringify(v)} → disabled`);
  }
  // Any other truthy-ish value stays enabled (default ON, not a strict allowlist).
  assert.strictEqual(coopSchedulerEnabled({ CTM_COOP_SCHEDULER: 'yes' }), true, 'unrecognized → stays enabled');
});

// Minimal fake scheduler: records register() descriptors and wake() calls.
function fakeScheduler() {
  const registered = new Map();
  const wakes = [];
  return {
    registered, wakes,
    register(desc) { registered.set(desc.name, desc); return this; },
    wake(name, reason) { wakes.push({ name, reason }); },
  };
}

test('register() wires a scheduler job that runs one slice via _drive', async () => {
  const sched = fakeScheduler();
  const coop = createCoopScheduler({ scheduler: sched, now: () => 1000 });
  let calls = 0;
  coop.register({ name: 'job-a', intervalMs: 1000, step: async () => { calls++; return { hasMore: false }; } });
  assert.ok(sched.registered.has('job-a'), 'job registered with scheduler');
  await sched.registered.get('job-a').run();   // scheduler would call this each tick
  assert.strictEqual(calls, 1, 'step ran exactly once');
  // Outer scheduler sorts numerically — priority must be a number (not a string like 'low')
  assert.strictEqual(typeof sched.registered.get('job-a').priority, 'number', 'descriptor priority is numeric');
});

test('statusReport retains compact last result and attribution for diagnostics', async () => {
  const sched = fakeScheduler();
  const coop = createCoopScheduler({ scheduler: sched, now: () => 1000 });
  coop.register({
    name: 'importer',
    intervalMs: 1000,
    step: async () => ({
      hasMore: true,
      imported: 1,
      scanned: 1,
      lastImportReason: 'cache_behind',
      lastImportPriority: 0,
      attribution: {
        file: 'rollout.jsonl',
        sessionId: 'abcdef12',
        reason: 'cache_behind',
        priority: 0,
        staleBytes: 150,
        durationMs: 42,
      },
    }),
  });
  await coop._drive('importer');
  const status = coop.statusReport()[0];
  assert.deepEqual(status.lastResult, {
    hasMore: true,
    imported: 1,
    scanned: 1,
    lastImportReason: 'cache_behind',
    lastImportPriority: 0,
  });
  assert.deepEqual(status.lastAttribution, {
    file: 'rollout.jsonl',
    sessionId: 'abcdef12',
    reason: 'cache_behind',
    priority: 0,
    staleBytes: 150,
    durationMs: 42,
  });
});

test('hasMore re-wakes the job; done does not', async () => {
  const sched = fakeScheduler();
  const coop = createCoopScheduler({ scheduler: sched, now: () => 1000 });
  let n = 0;
  coop.register({ name: 'j', intervalMs: 1000, step: async () => ({ hasMore: (++n) < 2 }) });
  await coop._drive('j');                       // n=1 -> hasMore true
  await coop._drive('j');                       // n=2 -> hasMore false
  assert.deepStrictEqual(sched.wakes, [{ name: 'j', reason: 'coop-redrive' }], 'woke once, only while hasMore');
});

test('repeated ceiling breaches enter probation instead of sticky quarantine', async () => {
  // A pathological source should not freeze the job until restart. Drive past each cooldown
  // until maxBreaches and confirm the job enters probation, then can run again afterward.
  let t = 0;
  const sched = fakeScheduler();
  const coop = createCoopScheduler({ scheduler: sched, now: () => t, log: { error() {} } }); // default maxBreaches=5
  coop.register({ name: 'slow', intervalMs: 1000, hardCeilingMs: 100,
    step: async () => { t += 500; return { hasMore: true }; } });   // each slice 500ms > 100ms ceiling
  for (let i = 0; i < 5; i++) {
    await coop._drive('slow');
    if (i < 4) t += 10_000_000; // jump past cooldowns before the final probation assertion
  }
  assert.strictEqual(coop.statusReport()[0].quarantined, false, 'never sticky-quarantined after repeated breaches');
  assert.ok(coop.statusReport()[0].probationUntil > t, 'probation set after maxBreaches');
  assert.deepStrictEqual(sched.wakes, [], 'never re-drove (every slice breached)');
  const r = await coop._drive('slow');
  assert.strictEqual(r.skipped, 'probation', 'subsequent drives skip only during probation');
  t += 10_000_000;
  const r2 = await coop._drive('slow');
  assert.strictEqual(r2.probation, true, 'job can retry after probation without process restart');
});

test('startGate=false skips the slice without running step', async () => {
  const sched = fakeScheduler();
  const coop = createCoopScheduler({ scheduler: sched, now: () => 1 });
  let ran = false;
  coop.register({ name: 'g', intervalMs: 1000, startGate: () => false, step: async () => { ran = true; return {}; } });
  const r = await coop._drive('g');
  assert.strictEqual(ran, false);
  assert.strictEqual(r.skipped, 'gated');
  assert.strictEqual(coop.statusReport()[0].skips.gated, 1);
});

test('structured gates pass a degraded slice budget and surface starvation admission', async () => {
  let t = 10_000;
  const lines = [];
  const degraded = [];
  const sched = fakeScheduler();
  const coop = createCoopScheduler({
    scheduler: sched,
    now: () => t,
    log: { error: (line) => lines.push(line) },
    onDegraded: (event) => degraded.push(event),
  });
  let receivedBudget = 0;
  coop.register({
    name: 'recovery', intervalMs: 1000, sliceBudgetMs: 200,
    startGate: () => ({
      allowed: true, reason: 'starvation-deadline', forced: true,
      sliceBudgetScale: 0.5, reasonBreakdown: { activeThrash: true },
    }),
    step: async ({ sliceBudgetMs }) => {
      receivedBudget = sliceBudgetMs;
      return { items: 1, remaining: 9, hasMore: true };
    },
  });

  await coop._drive('recovery');
  assert.equal(receivedBudget, 100);
  assert.equal(coop.statusReport()[0].starvationAlarms, 1);
  assert.equal(coop.statusReport()[0].lastStarvationAt, 10_000);
  assert.equal(coop.statusReport()[0].productiveSteps, 1);
  assert.equal(coop.statusReport()[0].lastProductiveAt, 10_000);
  assert.ok(lines.some((line) => line.includes('[coop-starvation] job=recovery')));
  assert.deepEqual(degraded, [{ job: 'recovery', reason: 'starvation-deadline' }]);
});

test('skip counters are reasoned and gated logs are throttled to ten minutes', async () => {
  let t = 1;
  const lines = [];
  const sched = fakeScheduler();
  const coop = createCoopScheduler({ scheduler: sched, now: () => t, log: { error: (line) => lines.push(line) } });
  coop.register({
    name: 'gated-job', intervalMs: 1000,
    startGate: () => ({ allowed: false, reason: 'active-thrash' }),
    step: async () => ({ items: 0 }),
  });

  await coop._drive('gated-job');
  t += 60_000;
  await coop._drive('gated-job');
  assert.equal(coop.statusReport()[0].skips.gated, 2);
  assert.equal(lines.filter((line) => line.includes('job=gated-job gated')).length, 1);

  t += 600_001;
  await coop._drive('gated-job');
  assert.equal(lines.filter((line) => line.includes('job=gated-job gated')).length, 2);
});

test('a successful no-op slice starts a new gated logging interval', async () => {
  let t = 1;
  let allowed = false;
  const lines = [];
  const coop = createCoopScheduler({
    scheduler: fakeScheduler(),
    now: () => t,
    log: { error: (line) => lines.push(line) },
  });
  coop.register({
    name: 'gated-after-noop', intervalMs: 1000,
    startGate: () => ({ allowed, reason: allowed ? 'ready' : 'active-thrash' }),
    step: async () => ({ items: 0, hasMore: true }),
  });

  await coop._drive('gated-after-noop');
  allowed = true;
  t += 1_000;
  await coop._drive('gated-after-noop');
  allowed = false;
  t += 1_000;
  await coop._drive('gated-after-noop');

  assert.equal(lines.filter((line) => line.includes('job=gated-after-noop gated')).length, 2);
  assert.equal(coop.statusReport()[0].productiveSteps, 0);
});

test('no-op successes do not reset identical failure count and ten failures quarantine', async () => {
  let t = 0;
  let calls = 0;
  const sched = fakeScheduler();
  const degraded = [];
  const coop = createCoopScheduler({
    scheduler: sched,
    now: () => t,
    log: { error() {} },
    maxIdenticalFailures: 10,
    onDegraded: (event) => degraded.push(event),
  });
  coop.register({
    name: 'flapping', intervalMs: 1000,
    step: async () => {
      calls += 1;
      if (calls === 2) return { items: 0, hasMore: true };
      throw new Error('same invariant failure');
    },
  });

  await coop._drive('flapping');
  t += 100_000;
  await coop._drive('flapping');
  assert.equal(coop.statusReport()[0].errorCount, 1, 'a zero-work slice does not erase failure history');
  for (let i = 0; i < 9; i++) {
    t += 100_000;
    await coop._drive('flapping');
  }
  const status = coop.statusReport()[0];
  assert.equal(status.errorCount, 10);
  assert.equal(status.quarantined, true);
  assert.equal(status.skips.quarantined, 0);
  assert.equal((await coop._drive('flapping')).skipped, 'quarantined');
  assert.equal(coop.statusReport()[0].skips.quarantined, 1);
  assert.deepEqual(degraded, [{ job: 'flapping', reason: 'identical-failure-quarantine' }]);
});

test('a throwing step backs off (does not re-wake) and is not quarantined', async () => {
  let t = 0;
  const sched = fakeScheduler();
  const coop = createCoopScheduler({ scheduler: sched, now: () => t, log: { error() {} } });
  coop.register({ name: 'boom', intervalMs: 1000, step: async () => { throw new Error('nope'); } });
  const r = await coop._drive('boom');
  assert.strictEqual(r.error, 'nope');
  assert.strictEqual(coop.statusReport()[0].quarantined, false, 'an error is not a quarantine');
  assert.deepStrictEqual(sched.wakes, [], 'no immediate re-wake after an error (backoff)');
});

test('ceiling breach sets a recoverable cooldown, not permanent quarantine', async () => {
  let t = 0;
  const sched = fakeScheduler();
  const coop = createCoopScheduler({ scheduler: sched, now: () => t, log: { error() {} } });
  coop.register({ name: 'slow', intervalMs: 1000, hardCeilingMs: 100, step: async () => { t += 500; return { hasMore: true }; } });
  await coop._drive('slow');                       // 500ms slice > 100ms ceiling → cooldown
  const s1 = coop.statusReport()[0];
  assert.strictEqual(s1.quarantined, false, 'not permanently quarantined on first breach');
  assert.ok(s1.cooldownUntil > t, 'cooldown set into the future');
  assert.strictEqual(s1.ceilingBreaches, 1);
  assert.deepStrictEqual(sched.wakes, [], 'no re-wake while in cooldown');
  const r = await coop._drive('slow');             // still in cooldown window (t unchanged)
  assert.strictEqual(r.skipped, 'cooldown');
});

test('N consecutive ceiling breaches enter probation, not sticky quarantine', async () => {
  let t = 0;
  const sched = fakeScheduler();
  const coop = createCoopScheduler({ scheduler: sched, now: () => t, log: { error() {} }, maxBreaches: 2 });
  coop.register({ name: 'bad', intervalMs: 1000, hardCeilingMs: 100, step: async () => { t += 500; return { hasMore: true }; } });
  await coop._drive('bad'); t += 10_000_000;       // breach 1 → cooldown, then jump past cooldown
  const r = await coop._drive('bad');               // breach 2 → probation (>= maxBreaches)
  assert.strictEqual(r.probation, true);
  assert.strictEqual(coop.statusReport()[0].quarantined, false, 'no sticky quarantine after maxBreaches');
  assert.ok(coop.statusReport()[0].probationUntil > t, 'probation deadline is set');
});

// The coop watchdog must charge a job for the worker
// SERVICE time its op actually consumed, not the wall time it spent WAITING in the single serial
// db-owner worker queue behind other jobs' ops. Before this, `_drive` compared the whole-slice
// wall time to `hardCeilingMs`, so a job that politely queued behind a 10s unrelated op was
// cooldown/probation/soft-quarantined for something it did not do (a job that
// queued behind one slow op breached, and conversation-import's 50ms ceiling
// soft-quarantined it for up to an hour from such waits).
//
// The worker client stamps every successful op result with a non-enumerable
// `__ctmOwnerTiming = { enqueuedAt, startedAt, completedAt, queueMs }`
// (lib/db-owner-worker-client.js); the three server.js coop steps forward it as `res.ownerTiming`.
// These tests drive the scheduler directly with a synthetic `ownerTiming`.
{
  const fs = require('node:fs');
  const path = require('node:path');

  // Minimal fake scheduler: records register() descriptors and wake() calls (same shape used by
  // tests/db-owner-cooperative-scheduler.test.js and tests/coop-progress-breaker.test.js).
  function fakeScheduler() {
    const registered = new Map();
    const wakes = [];
    return {
      registered, wakes,
      register(desc) { registered.set(desc.name, desc); return this; },
      wake(name, reason) { wakes.push({ name, reason }); },
    };
  }

  // Drives are gated by cooldown/probation/soft-quarantine (all fixed-clock windows). These tests
  // care about repeated BREACH behavior, not cooldown timing, so jump the fake clock past whichever
  // gate the previous slice set before driving again (same idiom as tests/coop-progress-breaker.test.js).
  function pastGates(coop, name, currentT) {
    const status = coop.statusReport().find((s) => s.name === name);
    return Math.max(currentT, status.cooldownUntil, status.probationUntil, status.softQuarantineUntil, status.backoffUntil) + 1;
  }

  test('a slice whose wall time is almost all QUEUE wait never breaches the ceiling', async () => {
    let t = 0;
    const lines = [];
    const sched = fakeScheduler();
    const coop = createCoopScheduler({ scheduler: sched, now: () => t, log: { error: (line) => lines.push(line) } });
    coop.register({
      name: 'queued',
      intervalMs: 1000,
      hardCeilingMs: 50,
      // 3,000ms of wall time, but 2,990ms of it was queue wait → 10ms of real worker service.
      step: async () => {
        const base = t;
        t += 3000;
        return {
          hasMore: true,
          items: 0,
          ownerTiming: { enqueuedAt: base, startedAt: base + 2990, completedAt: base + 3000, queueMs: 2990 },
        };
      },
    });

    for (let i = 0; i < 20; i++) {
      const r = await coop._drive('queued');
      assert.notStrictEqual(r.cooldown, true, `drive ${i} must not cool down on queue wait alone`);
      assert.notStrictEqual(r.probation, true, `drive ${i} must not enter probation`);
      assert.notStrictEqual(r.softQuarantine, true, `drive ${i} must not soft-quarantine`);
    }
    const status = coop.statusReport()[0];
    assert.strictEqual(status.ceilingBreaches, 0, 'no ceiling breach recorded');
    assert.strictEqual(status.cooldownUntil, 0, 'never cooled down');
    assert.strictEqual(status.softQuarantineUntil, 0, 'never soft-quarantined');
    assert.strictEqual(status.lastSliceMs, 3000, 'slice wall time is still reported');
    assert.strictEqual(status.lastServiceMs, 10, 'service time excludes the queue wait');
    assert.strictEqual(status.lastQueueMs, 2990, 'queue wait is attributed separately');
    assert.strictEqual(status.maxQueueMs, 2990);
    assert.deepStrictEqual(lines.filter((line) => line.includes('[coop-watchdog]')), [], 'no watchdog line for a non-breach');
  });

  test('real worker SERVICE time over the ceiling still breaches (cooldown → soft-quarantine)', async () => {
    let t = 0;
    const lines = [];
    const coop = createCoopScheduler({
      scheduler: fakeScheduler(),
      now: () => t,
      log: { error: (line) => lines.push(line) },
      breachBreakerN: 3,
      // Keep the pre-existing probation path from firing first — this isolates the breach behavior.
      maxBreaches: 1000,
    });
    coop.register({
      name: 'slow-service',
      intervalMs: 1000,
      hardCeilingMs: 50,
      // 10ms queue wait, then 2,990ms of genuine worker service — a real runaway slice.
      step: async () => {
        const base = t;
        t += 3000;
        return {
          hasMore: true,
          items: 0,
          ownerTiming: { enqueuedAt: base, startedAt: base + 10, completedAt: base + 3000, queueMs: 10 },
        };
      },
    });

    const first = await coop._drive('slow-service');
    assert.strictEqual(first.cooldown, true, 'first real-service breach enters cooldown');
    assert.strictEqual(coop.statusReport()[0].lastReason, 'ceiling 2990ms>50ms', 'breach reason uses serviceMs');

    let last;
    let status;
    for (let i = 0; i < 2; i++) { // drives 2 and 3 reach the breaker threshold
      t = pastGates(coop, 'slow-service', t);
      last = await coop._drive('slow-service');
      status = coop.statusReport()[0];
    }
    assert.strictEqual(status.consecutiveBreachesWithoutProgress, 3, 'breach-without-progress streak reached breachBreakerN');
    assert.strictEqual(last.softQuarantine, true, 'third breach-without-progress soft-quarantines');
    assert.ok(status.softQuarantineUntil > t, 'soft-quarantine deadline set into the future');
    assert.strictEqual(status.quarantined, false, 'distinct from the exception-only sticky quarantine');
    assert.ok(
      lines.some((line) => line.includes('[coop-watchdog]') && line.includes('action=soft-quarantine') && line.includes('serviceMs=2990')),
      'soft-quarantine line carries serviceMs',
    );
  });

  test('no ownerTiming → identical to before (whole slice is the charge)', async () => {
    let t = 0;
    const coop = createCoopScheduler({ scheduler: fakeScheduler(), now: () => t, log: { error() {} } });
    coop.register({
      name: 'no-timing',
      intervalMs: 1000,
      hardCeilingMs: 100,
      step: async () => { t += 500; return { hasMore: true }; }, // 500ms wall, no ownerTiming
    });
    const r = await coop._drive('no-timing');
    assert.strictEqual(r.cooldown, true, 'falls back to sliceMs → breaches as before');
    const status = coop.statusReport()[0];
    assert.strictEqual(status.lastServiceMs, 500, 'serviceMs falls back to sliceMs');
    assert.strictEqual(status.lastQueueMs, 0, 'no queue wait attributed without timing');
    assert.strictEqual(status.ceilingBreaches, 1);
  });

  test('watchdog lines expose serviceMs/queueMs and status exposes the split', async () => {
    let t = 0;
    const lines = [];
    const coop = createCoopScheduler({ scheduler: fakeScheduler(), now: () => t, log: { error: (line) => lines.push(line) } });
    coop.register({
      name: 'wd',
      intervalMs: 1000,
      hardCeilingMs: 50,
      step: async () => {
        const base = t;
        t += 3000;
        return { hasMore: false, items: 0, ownerTiming: { enqueuedAt: base, startedAt: base + 10, completedAt: base + 3000, queueMs: 10 } };
      },
    });
    await coop._drive('wd');
    const line = lines.find((l) => l.includes('[coop-watchdog]'));
    assert.ok(line, 'watchdog line emitted');
    assert.match(line, /sliceMs=3000 /, 'sliceMs still present');
    assert.match(line, /serviceMs=2990 /, 'serviceMs present right after sliceMs');
    assert.match(line, /queueMs=10 /, 'queueMs present right after serviceMs');
    const status = coop.statusReport()[0];
    assert.strictEqual(status.lastServiceMs, 2990);
    assert.strictEqual(status.lastQueueMs, 10);
    assert.strictEqual(status.maxQueueMs, 10);
  });

  test('the three server.js coop steps forward __ctmOwnerTiming', () => {
    const src = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
    const blocks = src.split('_coopScheduler.register(').slice(1);
    for (const job of ['conversation-byte-backfill', 'conversation-import', 'transcript-fts-debt']) {
      const block = blocks.find((b) => b.includes(`name: '${job}'`));
      assert.ok(block, `${job} registration located`);
      // The split already bounds the slice at the next `_coopScheduler.register(`; cap it so a
      // missing/renamed neighbour can't silently widen the assertion to the whole file.
      const body = block.slice(0, 4000);
      assert.ok(body.includes('ownerTiming'), `${job} returns ownerTiming`);
      assert.ok(body.includes('__ctmOwnerTiming'), `${job} reads the worker's __ctmOwnerTiming`);
    }
  });

  test('Meta: a 10s queue hold never cooldowns or soft-quarantines the waiting jobs', async () => {
    let t = 0;
    const coop = createCoopScheduler({ scheduler: fakeScheduler(), now: () => t, log: { error() {} } });
    const names = ['job-a', 'job-b', 'job-c'];
    for (const name of names) {
      coop.register({
        name,
        intervalMs: 1000,
        hardCeilingMs: 50,
        // ~10s queued behind another job's op, then 10ms of real service — under the ceiling.
        step: async () => {
          const base = t;
          t += 10_010;
          return {
            hasMore: true,
            items: 0,
            ownerTiming: { enqueuedAt: base, startedAt: base + 10_000, completedAt: base + 10_010, queueMs: 10_000 },
          };
        },
      });
    }

    let ticks = 0;
    while (t < 60_000) {
      for (const name of names) { await coop._drive(name); ticks++; }
    }
    assert.ok(ticks >= 3, `jobs ticked repeatedly over 60 simulated seconds (ticks=${ticks})`);
    for (const s of coop.statusReport()) {
      assert.strictEqual(s.ceilingBreaches, 0, `${s.name} never breached on queue wait`);
      assert.strictEqual(s.cooldownUntil, 0, `${s.name} never cooled down`);
      assert.strictEqual(s.softQuarantineUntil, 0, `${s.name} never soft-quarantined`);
      assert.ok(s.maxQueueMs >= 10_000, `${s.name} reports maxQueueMs>=10000 (${s.maxQueueMs})`);
      assert.ok(s.lastServiceMs <= 50, `${s.name} service time stays under the ceiling (${s.lastServiceMs})`);
    }
  });
}

// The cooperative scheduler
// metered conversation-import against `hardCeilingMs: 50`, but the smallest unit of work a slice
// can do is ONE discovery page + at least one WHOLE file (the budget is checked only between
// files), which costs well over the 50ms ceiling of worker service time. Every slice therefore
// "breached", cooldowned, and after 8 breach-without-progress slices soft-quarantined the job
// for up to an hour. The ceiling is raised to fit the
// unit; the per-job soft-quarantine wait is capped at the repo's longest acceptable wait for
// recovery work; and the watchdog line says `serviceMs=unknown timedOut=1` when the worker
// op timed out (a 15s timeout is not measured service time).
//
// Fixture (read-only): tests/fixtures/coop/conversation-import-service-ms.json
// synthetic `serviceMs=` samples shaped like [coop-watchdog] lines, plus a small
// single-file slice. Replaying them is the calibration check for the conversation-import ceiling.
{
  const fs = require('node:fs');
  const path = require('node:path');

  const FIXTURE = require('./fixtures/coop/conversation-import-service-ms.json');
  const SERVER_SRC = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

  function fakeScheduler() {
    const registered = new Map();
    const wakes = [];
    return {
      registered, wakes,
      register(desc) { registered.set(desc.name, desc); return this; },
      wake(name, reason) { wakes.push({ name, reason }); },
    };
  }

  // Cooldown / probation / soft-quarantine are all fixed-clock windows; these tests care about
  // repeated BREACH behavior, not gate timing, so jump the fake clock past whichever gate the
  // previous slice set (same idiom as tests/coop-progress-breaker.test.js).
  function pastGates(coop, name, currentT) {
    const status = coop.statusReport().find((s) => s.name === name);
    return Math.max(currentT, status.cooldownUntil, status.probationUntil, status.softQuarantineUntil, status.backoffUntil) + 1;
  }

  // The conversation-import coop registration text in server.js: the split on
  // `_coopScheduler.register(` already bounds it at the next registration; then the first
  // `\n      });` closes this register() call.
  function conversationImportRegistration() {
    const block = SERVER_SRC.split('_coopScheduler.register(').slice(1)
      .find((b) => b.includes("name: 'conversation-import'"));
    assert.ok(block, 'conversation-import coop registration located in server.js');
    const end = block.indexOf('\n      });');
    return end >= 0 ? block.slice(0, end) : block.slice(0, 4000);
  }

  // One-job harness: the step "takes" a per-slice service time (ownerTiming started→completed
  // delta, matching what the db-owner worker client stamps) and advances the injected clock by the
  // same amount, so sliceMs == serviceMs unless a test says otherwise.
  function harness({ name = 'job', hardCeilingMs, softQuarantineMaxMs, scheduler = {}, logLines = [] }) {
    let t = 0;
    let nextServiceMs = 0;
    let nextItems = 0;
    let nextExtra = {};
    const sched = fakeScheduler();
    const coop = createCoopScheduler({
      scheduler: sched,
      now: () => t,
      log: { error: (line) => logLines.push(line) },
      ...scheduler,
    });
    coop.register({
      name,
      intervalMs: 1000,
      hardCeilingMs,
      ...(softQuarantineMaxMs !== undefined ? { softQuarantineMaxMs } : {}),
      step: async () => {
        const base = t;
        t += nextServiceMs;
        const extra = { hasMore: true, items: nextItems, ...nextExtra };
        if (nextExtra.noOwnerTiming) {
          delete extra.noOwnerTiming;
          return extra;
        }
        return { ...extra, ownerTiming: { enqueuedAt: base, startedAt: base, completedAt: base + nextServiceMs, queueMs: 0 } };
      },
    });
    return {
      sched, coop, lines: logLines,
      now: () => t,
      setT: (v) => { t = v; },
      slice: (serviceMs, items = 0, extra = {}) => { nextServiceMs = serviceMs; nextItems = items; nextExtra = extra; },
      // Run one slice, hopping past any gate the previous slice set.
      async drive() {
        t = pastGates(coop, name, t);
        await coop._drive(name);
      },
    };
  }

  function breachLines(lines) { return lines.filter((l) => l.includes('[coop-watchdog]')); }
  function retryInMsOf(line) { const m = /retryInMs=(\d+)/.exec(line); return m ? Number(m[1]) : null; }

  test('the conversation-import coop registration raises hardCeilingMs to fit one file', () => {
    const body = conversationImportRegistration();
    assert.ok(
      body.includes('hardCeilingMs: Math.max(250, Number(process.env.CTM_COOP_HARD_CEILING_MS) || 1000)'),
      'hardCeilingMs must be a 250ms floor with a 1000ms default (one discovery page + one whole file)',
    );
    assert.doesNotMatch(body, /hardCeilingMs:\s*Math\.min\(50/, 'the old 50ms cap must be gone');
  });

  test('softQuarantineMaxMs caps the per-job soft-quarantine wait under repeated no-progress breaches', async () => {
    const h = harness({
      name: 'capped',
      hardCeilingMs: 100,
      softQuarantineMaxMs: 600_000,
      // Deterministic base cap and immediate soft-quarantine so 20 drives reach the cap.
      scheduler: { breachBreakerN: 1, maxBreaches: 1000, softQuarantineBaseMs: 120_000, softQuarantineMaxMs: 3_600_000 },
    });
    for (let i = 0; i < 20; i++) {
      h.slice(300, 0); // 300ms of service on a zero-progress slice → breach + soft-quarantine
      await h.drive();
    }
    const waits = breachLines(h.lines).filter((l) => l.includes('action=soft-quarantine')).map(retryInMsOf);
    assert.equal(waits.length, 20, `one soft-quarantine line per drive (${waits.length})`);
    assert.ok(waits.every((w) => w <= 600_000), `every soft-quarantine wait is capped at 600000ms (${waits.join(',')})`);
    assert.equal(Math.max(...waits), 600_000, 'the cap is actually reached (job-level, not the 3600000ms scheduler-wide cap)');
    const status = h.coop.statusReport()[0];
    assert.ok(status.softQuarantineUntil - h.now() <= 600_000, 'state agrees with the logs');
  });

  test('replaying the synthetic slices breaches only the samples over the new ceiling', async () => {
    const h = harness({
      name: 'conversation-import',
      hardCeilingMs: 1000, // the pinned value
      // maxBreaches high so the pre-existing probation path cannot interfere; every replayed slice
      // makes progress (items: 1), so the breach-without-progress breaker can never fire either.
      scheduler: { maxBreaches: 1000 },
    });

    const samples = FIXTURE.serviceMs;
    assert.equal(samples.length, 120, 'fixture holds 120 synthetic slices');
    const overCeiling = samples.filter((ms) => ms > 1000).length;
    assert.equal(overCeiling, 12, '12 slices are over the 1000ms ceiling');

    for (const ms of samples) {
      h.slice(ms, 1); // one whole file imported → productive, so no soft-quarantine can interfere
      await h.drive();
    }
    assert.equal(breachLines(h.lines).length, overCeiling, `one watchdog breach line per >1000ms sample (${breachLines(h.lines).length} vs ${overCeiling})`);

    // Dev single-file slices (one page + one file on an idle box) must never breach the new ceiling.
    const dev = harness({ name: 'conversation-import-dev', hardCeilingMs: 1000, scheduler: { maxBreaches: 1000 } });
    for (const ms of FIXTURE.devOneFileServiceMs) {
      dev.slice(ms, 1);
      await dev.drive();
    }
    assert.equal(breachLines(dev.lines).length, 0, `dev single-file slices never breach (${JSON.stringify(FIXTURE.devOneFileServiceMs)})`);
    assert.equal(dev.coop.statusReport()[0].cooldownUntil, 0, 'no cooldown for a dev single-file slice');
  });

  test('a job WITHOUT softQuarantineMaxMs still reaches the scheduler-wide 3600000ms cap', async () => {
    const h = harness({
      name: 'uncapped',
      hardCeilingMs: 100,
      // No def-level cap: the scheduler-wide value (default 3600000ms) applies, exactly as before.
      scheduler: { breachBreakerN: 1, maxBreaches: 1000, softQuarantineBaseMs: 120_000, softQuarantineMaxMs: 3_600_000 },
    });
    for (let i = 0; i < 20; i++) {
      h.slice(300, 0);
      await h.drive();
    }
    const waits = breachLines(h.lines).filter((l) => l.includes('action=soft-quarantine')).map(retryInMsOf);
    assert.equal(waits.length, 20, `one soft-quarantine line per drive (${waits.length})`);
    assert.equal(Math.max(...waits), 3_600_000, `other jobs are unchanged: the scheduler-wide cap still applies (${waits.join(',')})`);
  });

  test('softQuarantineMaxMs is not a new statusReport() field', async () => {
    const withCap = harness({ name: 'with-cap', hardCeilingMs: 100, softQuarantineMaxMs: 600_000 });
    const withoutCap = harness({ name: 'without-cap', hardCeilingMs: 100 });
    withCap.slice(300, 0);
    await withCap.drive();
    withoutCap.slice(300, 0);
    await withoutCap.drive();
    assert.deepEqual(
      Object.keys(withCap.coop.statusReport()[0]).sort(),
      Object.keys(withoutCap.coop.statusReport()[0]).sort(),
      'statusReport() key set is identical with and without the field',
    );
  });

  test('a timed-out slice logs serviceMs=unknown timedOut=1 instead of a fake service time', async () => {
    const h = harness({ name: 'timed-out', hardCeilingMs: 100 });
    // No ownerTiming: the worker op was killed by its timeout, so there is no measured service time.
    h.slice(500, 0, { noOwnerTiming: true, timedOut: true });
    await h.drive();
    const line = breachLines(h.lines).find((l) => l.includes('action=cooldown'));
    assert.ok(line, 'the breach still logs a watchdog line');
    assert.ok(line.includes('serviceMs=unknown timedOut=1'), `log says the service time is unknown (${line})`);
    assert.doesNotMatch(line, /serviceMs=500\b/, 'the slice wall time is not presented as service time');
  });

  test('without timedOut the same slice takes the same action with the same wait — only the serviceMs text differs', async () => {
    const timed = harness({ name: 'j', hardCeilingMs: 100 });
    timed.slice(500, 0, { noOwnerTiming: true, timedOut: true });
    await timed.drive();
    const plain = harness({ name: 'j', hardCeilingMs: 100 });
    plain.slice(500, 0, { noOwnerTiming: true });
    await plain.drive();

    const lineOf = (h) => breachLines(h.lines).find((l) => l.includes('[coop-watchdog]'));
    const a = lineOf(timed);
    const b = lineOf(plain);
    const actionOf = (l) => /action=([a-z-]+)/.exec(l)[1];
    assert.equal(actionOf(a), 'cooldown', 'timed-out slice: cooldown');
    assert.equal(actionOf(b), actionOf(a), 'same action with and without timedOut');
    assert.equal(retryInMsOf(a), retryInMsOf(b), 'same retryInMs with and without timedOut');
    assert.ok(b.includes('serviceMs=500 '), `without timedOut the slice wall time is still reported (${b})`);
    assert.doesNotMatch(b, /timedOut=1/, 'no timeout label without the flag');
    // The breach decision itself is unchanged in both cases (serviceMs falls back to sliceMs).
    assert.equal(timed.coop.statusReport()[0].lastServiceMs, 500);
    assert.equal(plain.coop.statusReport()[0].lastServiceMs, 500);
    assert.equal(timed.coop.statusReport()[0].ceilingBreaches, 1);
    assert.equal(plain.coop.statusReport()[0].ceilingBreaches, 1);
  });

  test('server.js forwards timedOut from the step and the worker-timeout fallback', () => {
    const reg = conversationImportRegistration();
    assert.ok(reg.includes('timedOut: r.timedOut === true'), 'the conversation-import step reports timedOut');
    const fnStart = SERVER_SRC.indexOf('async function runConversationImportOnDbOwner');
    assert.ok(fnStart >= 0, 'runConversationImportOnDbOwner located');
    const body = SERVER_SRC.slice(fnStart, fnStart + 6000);
    assert.match(body, /\/\^DB owner worker request timed out:\//, 'the fallback classifies the worker-client timeout message');
  });

  test('Meta: 1000 alternating slices never skip for more than 600000ms and every productive slice re-wakes', async () => {
    const h = harness({
      name: 'alternating',
      hardCeilingMs: 1000,
      softQuarantineMaxMs: 600_000,
      // breachBreakerN 1 so the alternating no-progress slices really do hit the soft-quarantine
      // path (and its cap) 500 times, instead of never reaching the default streak of 8.
      scheduler: { breachBreakerN: 1, maxBreaches: 1000 },
    });
    let productiveSlices = 0;
    for (let i = 0; i < 1000; i++) {
      const productive = i % 2 === 0;
      h.slice(productive ? 200 : 1500, productive ? 1 : 0);
      await h.drive();
      if (productive) productiveSlices += 1;
    }

    const waits = breachLines(h.lines).map(retryInMsOf);
    assert.ok(waits.length > 0, 'watchdog lines were emitted');
    assert.ok(waits.every((w) => w !== null && w <= 600_000), `no skip wait exceeds 600000ms (max ${Math.max(...waits)})`);
    assert.equal(Math.max(...waits), 600_000, 'the job-level cap is reached, so the bound is real and not vacuous');
    const status = h.coop.statusReport()[0];
    assert.ok(status.softQuarantineUntil - h.now() <= 600_000, 'soft-quarantine state never exceeds the cap either');
    assert.equal(status.ceilingBreaches > 0, true, 'sanity: the no-progress slices really did breach');
    assert.equal(h.sched.wakes.length, productiveSlices, `every productive slice with hasMore re-woke the job (${h.sched.wakes.length} vs ${productiveSlices})`);
    assert.ok(h.sched.wakes.every((w) => w.name === 'alternating' && w.reason === 'coop-redrive'), 'wakes are all coop redrives');
    assert.equal(h.lines.filter((l) => l.includes('action=soft-quarantine') && l.includes('timedOut=1')).length, 0, 'no timedOut label on measured slices');
  });
}
