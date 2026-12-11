'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { JobBreakerRegistry, isTerminalTimeoutError, isChildSelfCrashError, resolveJobBreakerEnabled } = require('../lib/job-breaker');
const { Scheduler } = require('../lib/scheduler');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Small, fast cooldowns for unit tests — the *shape* of the state machine is
// what's under test, not the literal 15min/6h production values (those are
// exercised separately by the doubling/clamp assertions below using the
// real JOB_BREAKER constants).
function makeRegistry(overrides = {}) {
  const logs = [];
  let now = 1_000_000;
  const registry = new JobBreakerRegistry({
    now: () => now,
    logger: (line) => logs.push(line),
    config: {
      consecutiveFailuresToOpen: 3,
      baseCooldownMs: 1000,
      maxCooldownMs: 8000,
      backoffFactor: 2,
      halfOpenProbes: 1,
      ...overrides,
    },
  });
  return { registry, logs, advance: (ms) => { now += ms; }, getNow: () => now };
}

describe('job-breaker: isTerminalTimeoutError', () => {
  it('matches only the terminal-timeout codes', () => {
    assert.equal(isTerminalTimeoutError({ code: 'MEMDA_RUNTIME_PROCESS_TIMEOUT' }), true);
    assert.equal(isTerminalTimeoutError({ code: 'MEMDA_WORKER_REQUEST_TIMEOUT' }), true);
    assert.equal(isTerminalTimeoutError({ code: 'MEMDA_SCHEDULER_WATCHDOG_TIMEOUT' }), true);
    // Admission/capacity rejections must NOT count as terminal timeouts —
    // the job's own work never ran.
    assert.equal(isTerminalTimeoutError({ code: 'MEMDA_RUNTIME_PROCESS_QUEUE_FULL' }), false);
    assert.equal(isTerminalTimeoutError({ code: 'MEMDA_WORKER_QUEUE_FULL' }), false);
    assert.equal(isTerminalTimeoutError({ code: 'MEMDA_RUNTIME_PROCESS_START_TIMEOUT' }), false);
    assert.equal(isTerminalTimeoutError({ code: 'MEMDA_SQLITE_CONNECTION_BUDGET' }), false);
    assert.equal(isTerminalTimeoutError({ code: 'MEMDA_RESOURCE_DEFERRED' }), false);
    // Message text alone ("timed out") must not trigger a match — exact-code
    // allowlist only, per the conservative-direction instruction.
    assert.equal(isTerminalTimeoutError({ code: 'SOME_OTHER_CODE', message: 'it timed out' }), false);
    assert.equal(isTerminalTimeoutError(null), false);
  });
});

// isChildSelfCrashError — only a self-inflicted signal crash on the
// runtime-process exit code counts. External kills (SIGKILL/SIGTERM) never do.
describe('job-breaker: isChildSelfCrashError', () => {
  it('matches each self-crash signal only with the runtime-process exit code', () => {
    for (const signal of ['SIGABRT', 'SIGSEGV', 'SIGBUS', 'SIGILL', 'SIGFPE']) {
      assert.equal(
        isChildSelfCrashError({ code: 'MEMDA_RUNTIME_PROCESS_EXITED', signal }),
        true,
        `${signal} with MEMDA_RUNTIME_PROCESS_EXITED must count as a self-crash`,
      );
    }
  });

  it('rejects external kills, missing/null signals, and unrelated codes', () => {
    assert.equal(isChildSelfCrashError({ code: 'MEMDA_RUNTIME_PROCESS_EXITED', signal: 'SIGKILL' }), false);
    assert.equal(isChildSelfCrashError({ code: 'MEMDA_RUNTIME_PROCESS_EXITED', signal: 'SIGTERM' }), false);
    assert.equal(isChildSelfCrashError({ code: 'MEMDA_RUNTIME_PROCESS_EXITED', signal: null }), false);
    assert.equal(isChildSelfCrashError({ code: 'MEMDA_RUNTIME_PROCESS_EXITED' }), false);
    assert.equal(isChildSelfCrashError({ code: 'SOME_OTHER_CODE', signal: 'SIGABRT' }), false);
    assert.equal(isChildSelfCrashError(null), false);
  });
});

// 1. Opens on 3 consecutive timeouts; 4th run skipped and logged.
// Exercised end-to-end through a real Scheduler, hitting the actual
// _forceReset code path (the one `backfill` takes in production — see
// report), not just the JobBreakerRegistry in isolation.
describe('job-breaker: opens on 3 consecutive timeouts, 4th skipped+logged', () => {
  it('force-resets 3 times then skips the 4th scheduled attempt', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    const logs = [];
    let fakeNow = 1_000_000;
    let runCount = 0;
    const scheduler = new Scheduler({
      tickMs: 1_000_000, // never auto-ticks — the test drives _tick() manually
      minRefireGapMs: 0,
      slowRunBackoffEnabled: false,   // neutralize unrelated adaptive backoff
      timeoutBackoffBaseMs: 0,        // neutralize the existing per-job
      timeoutBackoffMaxMs: 0,         // timeout-cooldown mechanism
      jobBreakerNow: () => fakeNow,
      jobBreakerLogger: (line) => logs.push(line),
      jobBreakerConfig: { consecutiveFailuresToOpen: 3, baseCooldownMs: 900000, maxCooldownMs: 21600000, backoffFactor: 2, halfOpenProbes: 1 },
    });
    try {
      scheduler.register({
        name: 'stuck',
        intervalMs: 10,
        timeoutMs: 15,
        // The run stays in flight on a fake timer, so the watchdog (not the job
        // body) decides the outcome.
        run: async () => { runCount++; await wait(500); return { ok: true }; },
      });

      // Three dispatch -> watchdog-timeout cycles. FAKE: the watchdog
      // compares Date.now() - lastRunAt with the job's 15 ms budget, so advance the
      // fake clock past it instead of sleeping out real time.
      for (let i = 0; i < 3; i++) {
        scheduler._tick();               // dispatches (job starts, status=running)
        assert.equal(scheduler.getState('stuck').status, 'running');
        t.mock.timers.tick(30);          // exceed timeoutMs=15
        scheduler._tick();               // step-1 watchdog fires -> _forceReset
        assert.equal(scheduler.getState('stuck').status, 'idle');
        t.mock.timers.tick(15);          // let nextEligibleAt (same fake clock) pass
      }
      assert.equal(runCount, 3, 'job should have actually run 3 times before the breaker opens');
      // The OPEN line gained a trailing ` kind=timeout` (or ` kind=crash signal=<sig>`)
      // suffix; assert the exact new line (kind= appended at the end).
      assert.ok(
        logs.some((l) => l === '[job-breaker] job=stuck OPEN consecutiveTimeouts=3 cooldownMs=900000 kind=timeout'),
        `expected OPEN log, got: ${JSON.stringify(logs)}`,
      );

      // 4th scheduled attempt: breaker is open, cooldown (fake clock) hasn't moved.
      scheduler._tick();
      assert.equal(runCount, 3, 'the 4th scheduled run must not have actually executed the job body');
      assert.equal(scheduler.getState('stuck').status, 'idle');
      assert.ok(
        logs.some((l) => /^\[job-breaker\] job=stuck SKIPPED remainingMs=\d+ totalSkips=1$/.test(l)),
        `expected SKIPPED log, got: ${JSON.stringify(logs)}`,
      );
    } finally {
      await scheduler.shutdown();
    }
  });
});

// 2. Fast/non-timeout failures never open it.
describe('job-breaker: fast/non-timeout failures never open the breaker', () => {
  it('does not open after any number of non-timeout failures', () => {
    const { registry, logs } = makeRegistry();
    for (let i = 0; i < 10; i++) {
      const admission = registry.admit('flaky-bug');
      assert.equal(admission.allowed, true);
      registry.recordOutcome('flaky-bug', { success: false, isTimeout: false });
    }
    assert.equal(registry.getState('flaky-bug').state, 'closed');
    assert.equal(registry.admit('flaky-bug').allowed, true);
    assert.ok(!logs.some((l) => l.includes('OPEN')), `must never log OPEN for non-timeout failures, got: ${JSON.stringify(logs)}`);
  });

  it('a non-timeout failure does not itself count toward the timeout streak', () => {
    const { registry } = makeRegistry();
    registry.recordOutcome('mixed', { success: false, isTimeout: true });
    registry.recordOutcome('mixed', { success: false, isTimeout: false }); // real bug, unrelated
    registry.recordOutcome('mixed', { success: false, isTimeout: true });
    // Only 2 genuine timeouts recorded — must still be closed.
    assert.equal(registry.getState('mixed').state, 'closed');
    assert.equal(registry.getState('mixed').consecutiveTimeouts, 2);
  });

  // An explicit non-timeout/non-crash failure is the plain
  // failure default (`isCrash` omitted) and must never accumulate toward opening.
  it('three {isTimeout:false, isCrash:false} failures leave the breaker closed', () => {
    const { registry, logs } = makeRegistry();
    for (let i = 0; i < 3; i++) {
      registry.recordOutcome('plain-bug', { success: false, isTimeout: false, isCrash: false });
    }
    assert.equal(registry.getState('plain-bug').state, 'closed');
    assert.equal(registry.getState('plain-bug').consecutiveTimeouts, 0);
    assert.ok(!logs.some((l) => l.includes('OPEN')), `must never log OPEN, got: ${JSON.stringify(logs)}`);
  });
});

// 3. Backoff doubles and clamps at 6h.
describe('job-breaker: cooldown doubles per re-open, clamped at maxCooldownMs', () => {
  it('doubles the cooldown on each re-open and clamps at the ceiling', () => {
    const { registry, logs, advance } = makeRegistry({
      baseCooldownMs: 15 * 60 * 1000,
      maxCooldownMs: 6 * 60 * 60 * 1000,
      backoffFactor: 2,
    });
    const job = 'backfill';

    // Open (1st time): 3 consecutive timeouts.
    registry.recordOutcome(job, { success: false, isTimeout: true });
    registry.recordOutcome(job, { success: false, isTimeout: true });
    registry.recordOutcome(job, { success: false, isTimeout: true });
    assert.equal(registry.getState(job).state, 'open');
    assert.equal(registry.getState(job).cooldownMs, 15 * 60 * 1000);

    // Re-open steps: each time, advance past cooldown -> half-open -> probe
    // fails with a timeout -> re-opens at cooldownMs * 2, clamped at 6h.
    const expected = [30, 60, 120, 240, 360, 360].map((min) => min * 60 * 1000);
    for (const expectedCooldownMs of expected) {
      advance(registry.getState(job).cooldownMs + 1);
      const admission = registry.admit(job);
      assert.equal(admission.allowed, true);
      assert.equal(admission.isProbe, true);
      registry.recordOutcome(job, { success: false, isTimeout: true });
      assert.equal(registry.getState(job).state, 'open');
      assert.equal(registry.getState(job).cooldownMs, expectedCooldownMs);
    }
    assert.ok(logs.filter((l) => l.includes('OPEN')).length >= 6);
  });
});

// 4. Half-open admits exactly one probe; success closes and resets.
describe('job-breaker: half-open admits exactly one probe; success closes+resets', () => {
  it('admits exactly one probe while half-open, and a second concurrent attempt is skipped', () => {
    const { registry, logs, advance } = makeRegistry();
    const job = 'probe-job';
    registry.recordOutcome(job, { success: false, isTimeout: true });
    registry.recordOutcome(job, { success: false, isTimeout: true });
    registry.recordOutcome(job, { success: false, isTimeout: true });
    assert.equal(registry.getState(job).state, 'open');

    advance(registry.getState(job).cooldownMs + 1);
    const probe1 = registry.admit(job);
    assert.equal(probe1.allowed, true);
    assert.equal(probe1.isProbe, true);
    assert.equal(registry.getState(job).state, 'half_open');

    // A second admission attempt while the probe is still in flight (state
    // stays half_open until recordOutcome settles it) must be denied.
    const probe2 = registry.admit(job);
    assert.equal(probe2.allowed, false);
    assert.ok(logs.some((l) => l.includes('HALF_OPEN probe=1')));

    registry.recordOutcome(job, { success: true });
    const finalState = registry.getState(job);
    assert.equal(finalState.state, 'closed');
    assert.equal(finalState.consecutiveTimeouts, 0);
    assert.ok(logs.some((l) => /^\[job-breaker\] job=probe-job CLOSED afterMs=\d+$/.test(l)));

    // Fully reset: next run is admitted normally, not as a probe.
    const next = registry.admit(job);
    assert.equal(next.allowed, true);
    assert.equal(next.isProbe, false);
  });
});

// 5. META — the breaker cannot hide a healthy job: succeeds, times out
// twice, then succeeds — must NEVER open. This is the anti-goal the breaker
// exists to guard against: a merely flaky job silently going dark.
describe('job-breaker: META anti-goal — a flaky-but-healthy job never trips the breaker', () => {
  it('success, timeout, timeout, success never opens the breaker', () => {
    const { registry, logs } = makeRegistry();
    const job = 'flaky-healthy';

    registry.recordOutcome(job, { success: true });
    assert.equal(registry.getState(job).state, 'closed');

    registry.recordOutcome(job, { success: false, isTimeout: true });
    assert.equal(registry.getState(job).consecutiveTimeouts, 1);
    assert.equal(registry.getState(job).state, 'closed');

    registry.recordOutcome(job, { success: false, isTimeout: true });
    assert.equal(registry.getState(job).consecutiveTimeouts, 2);
    assert.equal(registry.getState(job).state, 'closed', 'must still be closed at 2 consecutive timeouts (threshold is 3)');

    registry.recordOutcome(job, { success: true });
    const finalState = registry.getState(job);
    assert.equal(finalState.state, 'closed');
    assert.equal(finalState.consecutiveTimeouts, 0, 'success must reset the consecutive-timeout counter');

    // Repeat the same pattern indefinitely — it must never accumulate across
    // successes, however many cycles run.
    for (let i = 0; i < 20; i++) {
      registry.recordOutcome(job, { success: false, isTimeout: true });
      registry.recordOutcome(job, { success: false, isTimeout: true });
      registry.recordOutcome(job, { success: true });
    }
    assert.equal(registry.getState(job).state, 'closed');
    assert.equal(registry.admit(job).allowed, true);
    assert.ok(!logs.some((l) => l.includes('OPEN')), `breaker must never open for this pattern, got: ${JSON.stringify(logs)}`);
  });
});

// 6. MEMDA_JOB_BREAKER=0 disables.
describe('job-breaker: MEMDA_JOB_BREAKER=0 fully disables the breaker', () => {
  it('resolveJobBreakerEnabled() reads the env var; default (unset) is ON', () => {
    assert.equal(resolveJobBreakerEnabled({}), true, 'default (no env set) must be ON in source');
    assert.equal(resolveJobBreakerEnabled({ MEMDA_JOB_BREAKER: '0' }), false);
    assert.equal(resolveJobBreakerEnabled({ MEMDA_JOB_BREAKER: '1' }), true);
    assert.equal(resolveJobBreakerEnabled({ MEMDA_JOB_BREAKER: 'false' }), true, 'only the literal "0" disables');
  });

  it('a disabled registry never blocks admission and never records state, regardless of outcomes', () => {
    const logs = [];
    let now = 1_000_000;
    const registry = new JobBreakerRegistry({
      enabled: false,
      now: () => now,
      logger: (line) => logs.push(line),
      config: { consecutiveFailuresToOpen: 1, baseCooldownMs: 1000, maxCooldownMs: 1000, backoffFactor: 2, halfOpenProbes: 1 },
    });
    const job = 'disabled-job';
    for (let i = 0; i < 10; i++) {
      const admission = registry.admit(job);
      assert.equal(admission.allowed, true);
      registry.recordOutcome(job, { success: false, isTimeout: true });
    }
    assert.equal(logs.length, 0, 'a disabled breaker must never log');
  });

  it('MEMDA_JOB_BREAKER=0 disables the breaker end-to-end through the Scheduler', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    const logs = [];
    let runCount = 0;
    const scheduler = new Scheduler({
      tickMs: 1_000_000,
      minRefireGapMs: 0,
      slowRunBackoffEnabled: false,
      timeoutBackoffBaseMs: 0,
      timeoutBackoffMaxMs: 0,
      jobBreakerEnabled: false, // equivalent to MEMDA_JOB_BREAKER=0
      jobBreakerLogger: (line) => logs.push(line),
    });
    try {
      scheduler.register({
        name: 'stuck2',
        intervalMs: 10,
        timeoutMs: 15,
        run: async () => { runCount++; await wait(500); return {}; },
      });
      // FAKE: each cycle is one dispatch plus the watchdog's 15 ms budget,
      // advanced on the fake clock instead of slept out.
      for (let i = 0; i < 5; i++) {
        scheduler._tick();
        t.mock.timers.tick(30);
        scheduler._tick();
        t.mock.timers.tick(15);
      }
      // With the breaker disabled, every scheduled attempt actually runs the
      // job body — nothing gets silently skipped.
      assert.equal(runCount, 5);
      assert.equal(logs.length, 0, 'a disabled breaker must never log');
    } finally {
      await scheduler.shutdown();
    }
  });
});

// 7. A self-inflicted child crash counts exactly like a terminal
// timeout — same counter, same threshold, same OPEN line (plus kind/signal).
describe('job-breaker: self-crash outcomes open the breaker like timeouts', () => {
  it('three consecutive crashes open the breaker and the OPEN line carries kind=crash signal=SIGABRT', () => {
    const { registry, logs } = makeRegistry({ baseCooldownMs: 900000 });
    const job = 'backfill';

    registry.recordOutcome(job, { success: false, isTimeout: false, isCrash: true, signal: 'SIGABRT' });
    registry.recordOutcome(job, { success: false, isTimeout: false, isCrash: true, signal: 'SIGABRT' });
    assert.equal(registry.getState(job).state, 'closed', 'must stay closed below the 3-failure threshold');
    assert.equal(registry.getState(job).consecutiveTimeouts, 2);

    registry.recordOutcome(job, { success: false, isTimeout: false, isCrash: true, signal: 'SIGABRT' });
    const state = registry.getState(job);
    assert.equal(state.state, 'open');
    assert.equal(state.consecutiveTimeouts, 3, 'crashes reuse the consecutiveTimeouts counter (field name is stable)');
    assert.equal(state.cooldownMs, 900000);

    const openLine = logs.find((l) => l.includes('OPEN'));
    assert.ok(openLine, `expected an OPEN log line, got: ${JSON.stringify(logs)}`);
    assert.equal(openLine, '[job-breaker] job=backfill OPEN consecutiveTimeouts=3 cooldownMs=900000 kind=crash signal=SIGABRT');
  });

  it('a timeout OPEN line carries kind=timeout (no signal)', () => {
    const { registry, logs } = makeRegistry();
    const job = 'timeout-job';
    for (let i = 0; i < 3; i++) registry.recordOutcome(job, { success: false, isTimeout: true });
    const openLine = logs.find((l) => l.includes('OPEN'));
    assert.ok(openLine.includes('kind=timeout'), openLine);
    assert.ok(!openLine.includes('signal='), `a timeout has no signal to report: ${openLine}`);
  });

  it('a half-open probe that crashes re-opens with an escalated ladder step, like a timeout', () => {
    const { registry, logs, advance } = makeRegistry();
    const job = 'probe-crash';
    for (let i = 0; i < 3; i++) registry.recordOutcome(job, { success: false, isTimeout: true });
    assert.equal(registry.getState(job).state, 'open');
    const firstCooldownMs = registry.getState(job).cooldownMs;
    assert.equal(registry.getState(job).ladderStep, 1);

    advance(firstCooldownMs + 1);
    const admission = registry.admit(job);
    assert.equal(admission.allowed, true);
    assert.equal(admission.isProbe, true);

    // The probe crashes (SIGSEGV) — must re-open one rung up, exactly as a timeout probe would.
    registry.recordOutcome(job, { success: false, isTimeout: false, isCrash: true, signal: 'SIGSEGV' });
    const state = registry.getState(job);
    assert.equal(state.state, 'open');
    assert.equal(state.ladderStep, 2, 'crash probe must escalate the ladder like a timeout probe');
    assert.equal(state.cooldownMs, firstCooldownMs * 2);
    // The re-open line is exact: one rung up (cooldownMs doubles from 1000 to 2000),
    // with kind=crash and the signal appended at the end.
    assert.equal(
      logs.find((l) => l.includes('kind=crash')),
      '[job-breaker] job=probe-crash OPEN consecutiveTimeouts=4 cooldownMs=2000 kind=crash signal=SIGSEGV',
    );
  });

  it('records the crash retry against the cooldown policy with MEMDA_JOB_BREAKER_CRASH', () => {
    const { registry } = makeRegistry();
    const recorded = [];
    const original = registry._cooldownPolicy.recordRetry.bind(registry._cooldownPolicy);
    registry._cooldownPolicy.recordRetry = (entry) => { recorded.push(entry); return original(entry); };
    const job = 'crash-code';
    for (let i = 0; i < 3; i++) registry.recordOutcome(job, { success: false, isTimeout: false, isCrash: true, signal: 'SIGABRT' });
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].error.code, 'MEMDA_JOB_BREAKER_CRASH');
  });
});

// 8. A success after crash outcomes resets the counter (existing
// semantics, re-checked on the crash path).
describe('job-breaker: success after crashes resets the counter', () => {
  it('a success after two crashes zeroes the streak and keeps the breaker closed', () => {
    const { registry } = makeRegistry();
    const job = 'crash-then-ok';
    registry.recordOutcome(job, { success: false, isTimeout: false, isCrash: true, signal: 'SIGABRT' });
    registry.recordOutcome(job, { success: false, isTimeout: false, isCrash: true, signal: 'SIGABRT' });
    assert.equal(registry.getState(job).consecutiveTimeouts, 2);

    registry.recordOutcome(job, { success: true });
    const state = registry.getState(job);
    assert.equal(state.state, 'closed');
    assert.equal(state.consecutiveTimeouts, 0);
  });
});
