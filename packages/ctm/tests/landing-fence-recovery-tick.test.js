'use strict';
// A stale-fence timer gains a RECOVERY half — "nothing landed" must not mean "nothing verifies".
// A stale-fence alarm alone does not act, because there is no verdict daemon — the runner is spawned on
// demand by `land submit` and exits when the queue is empty (`bin/land.js:1083-1101`). A quiet queue with
// a stale fence can therefore go long stretches with NO runner at all. Even when the alarm was already
// delivered, a second half must START the missing runner, on the SAME tick and the SAME dedupe.
// stale fence + empty queue + no live lease ⇒ the launcher is called EXACTLY once;
// a live runner lease OR a live verifier claim ⇒ nothing is launched;
// repeated ticks inside the alarm interval launch once — the alarm's dedupe is the launch's.
// The launch is INJECTED (`launcher`/`launchOptions`), never real: this module must never invent a script
// path, a log path or a cwd, and a test must never spawn a runner. Clocks are injected, never slept; the
// scratch world comes from the shared fixture; every env flag a case sets is restored in its own `finally`.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const fence = require('../lib/landing/fence');
const fenceStatus = require('../lib/landing/fence-status');
const lease = require('../lib/landing/lease');
const verifierClaim = require('../lib/landing/verifier-claim');
const {
  createFenceAlarmTick, fenceRecoveryTick, fenceRecoveryEnabled, FENCE_TICK_MS, fenceTickMs,
} = require('../lib/landing/fence-alarm-tick');
const {
  mkWorld, advanceTarget, cleanup, killChildren, landingDir, holdLease, queueOrder,
} = require('./helpers/landing-world').createWorldRegistry();

const HOUR = 3600000;
const INTERVAL = 3600000;
// A pid that has certainly never existed on this host, so `kill(pid, 0)` answers ESRCH — a crashed
// runner's leftover lease, which must NOT be mistaken for a live one.
const DEAD_PID = 4000001;

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// The switches are read from the environment on every call, so a case saves and restores them itself
// (nothing at module scope). Async-aware: the call under test is a Promise.
async function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

function readMetrics(root) {
  const dir = path.join(root, 'metrics');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .flatMap((name) => fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)));
}

function alarmRows(root) {
  return readMetrics(root).filter((row) => row.event === 'fence_stale');
}

// A world whose `main` has moved past `v`, with one observation of `v` stamped `ageMs` ago, plus the
// `fenceStaleness` result for NOW — the exact input the alarm half is handed in production.
function staleWorld(ageMs = 3 * HOUR) {
  const world = mkWorld();
  const root = landingDir(world);
  const v = world.base;
  const now = Date.now();
  const tip = advanceTarget(world, 'landed.txt', 'landed\n', 'main: one landing past V');
  fenceStatus.noteFenceObservation(root, {
    validated: v, tip, verdict: 'FAIL', identities: ['t1\u0000phase\u0000tests/a.test.js'], now: now - ageMs,
  });
  const stale = fence.fenceStaleness(root, world.repo, 'main', now);
  assert.ok(stale, 'the fixture must produce a stale fence');
  return { world, root, v, now, stale };
}

// The launch is a SPY, never a runner: `fenceRecoveryTick` is total and hands the launcher its options
// verbatim, so recording the argument is the whole assertion.
function launcherSpy(result = { mode: 'spy', pid: 4242 }) {
  const calls = [];
  const launcher = (options) => {
    calls.push(options);
    return Promise.resolve(result);
  };
  return { calls, launcher };
}

// A leftover lease from a runner that crashed: well-formed, but naming a pid that is not alive.
function writeDeadLease(root) {
  const file = lease.leasePath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({
    contract: 1, pid: DEAD_PID, token: 'dead-hold', host: 'test', jobId: null, startedAt: null, heartbeatAt: null, caps: ['stop'],
  })}\n`);
}

describe('stale fence, empty queue, no live lease ⇒ one runner started', () => {
  test('the real predicate on a stale world calls the launcher exactly once, with reason fence_stale', async () => {
    const { world, root } = staleWorld();
    assert.deepStrictEqual(queueOrder(world), [], 'the queue is empty — the recovered state');
    assert.strictEqual(lease.read(root), null, 'and no runner lease exists');
    const { calls, launcher } = launcherSpy();

    const result = await fenceRecoveryTick({
      root, workdir: world.repo, target: 'main', launcher, launchOptions: { cwd: world.repo, logPath: null },
    });

    assert.deepStrictEqual(result, { acted: true, reason: 'launched', launched: { mode: 'spy', pid: 4242 } },
      'the launch result is returned verbatim');
    assert.strictEqual(calls.length, 1, 'launchRunner is called EXACTLY once');
    assert.deepStrictEqual(calls[0], { cwd: world.repo, logPath: null, reason: 'fence_stale' },
      'the launcher’s own options, untouched apart from the reason stamp');
  });

  test('a DEAD runner lease does not block the recovery — a crashed runner is not a live one', async () => {
    const { world, root } = staleWorld();
    writeDeadLease(root);
    assert.ok(lease.read(root), 'the leftover lease reads as a well-formed record');
    assert.strictEqual(lease.isDead(lease.read(root)), true, 'but its pid is dead');

    const { calls, launcher } = launcherSpy();
    const result = await fenceRecoveryTick({ root, workdir: world.repo, target: 'main', launcher, launchOptions: {} });
    assert.deepStrictEqual(result, { acted: true, reason: 'launched', launched: { mode: 'spy', pid: 4242 } });
    assert.strictEqual(calls.length, 1, 'a lease nobody holds cannot keep the repository un-verified');
  });

  test('a stale fence that is NOT behind (V not an ancestor of the tip) is not_stale', async () => {
    const { world, root, stale } = staleWorld();
    const { calls, launcher } = launcherSpy();
    const result = await fenceRecoveryTick({
      root, workdir: world.repo, target: 'main', staleness: () => ({ ...stale, behind: null }), launcher, launchOptions: {},
    });
    assert.deepStrictEqual(result, { acted: false, reason: 'not_stale' });
    assert.strictEqual(calls.length, 0, 'a broken fence is the alarm’s business, never a launch’s');
  });
});

describe('a live runner or a live verifier run blocks the launch', () => {
  test('a LIVE runner lease ⇒ runner_live, nothing launched', async () => {
    const { world, root } = staleWorld();
    holdLease(world); // the test process’s own pid: live by construction
    assert.strictEqual(lease.isDead(lease.read(root)), false, 'the held lease is live');
    const { calls, launcher } = launcherSpy();

    const result = await fenceRecoveryTick({ root, workdir: world.repo, target: 'main', launcher, launchOptions: {} });
    assert.deepStrictEqual(result, { acted: false, reason: 'runner_live' });
    assert.strictEqual(calls.length, 0, 'a second runner must never be started beside a live one');
  });

  test('a LIVE foreign verifier claim ⇒ verifier_live, nothing launched', async () => {
    const { world, root } = staleWorld();
    // The claim names a pid that is alive and is not ours — the handoff successor mid-gate.
    const claimPid = process.ppid;
    assert.ok(verifierClaim.acquire(root, { tip: world.base, pid: claimPid }), 'the foreign claim is written');
    assert.ok(verifierClaim.foreignLive(root, process.pid), 'and reads as a foreign live run');
    const { calls, launcher } = launcherSpy();

    const result = await fenceRecoveryTick({ root, workdir: world.repo, target: 'main', launcher, launchOptions: {} });
    assert.deepStrictEqual(result, { acted: false, reason: 'verifier_live' });
    assert.strictEqual(calls.length, 0, 'a run already in flight is the work this would have started');
  });

  test('a DEAD verifier claim is absent, not foreign — the launch proceeds', async () => {
    const { world, root } = staleWorld();
    fs.writeFileSync(verifierClaim.claimPath(root), `${JSON.stringify({ pid: DEAD_PID, tip: world.base, since: null })}\n`);
    assert.strictEqual(verifierClaim.foreignLive(root, process.pid), null, 'a claim naming a dead pid is stale');
    const { calls, launcher } = launcherSpy();

    const result = await fenceRecoveryTick({ root, workdir: world.repo, target: 'main', launcher, launchOptions: {} });
    assert.deepStrictEqual(result, { acted: true, reason: 'launched', launched: { mode: 'spy', pid: 4242 } });
    assert.strictEqual(calls.length, 1);
  });
});

describe('the alarm’s dedupe is the launch’s dedupe', () => {
  test('repeated ticks inside the alarm interval start ONE runner', async () => {
    const { world, root, v } = staleWorld();
    const { calls, launcher } = launcherSpy();
    const tick = createFenceAlarmTick({
      root, workdir: world.repo, target: 'main', notify: () => {}, launcher, launchOptions: { cwd: world.repo }, tickMs: 50,
    });

    const first = tick.tickOnce();
    assert.ok(first, 'the first tick raises the alarm');
    assert.strictEqual(first.validated, v);
    await tick.settle();
    assert.strictEqual(calls.length, 1, 'and starts exactly one runner');
    assert.strictEqual(alarmRows(root).length, 1);

    assert.strictEqual(tick.tickOnce(), null, 'the next tick inside the interval raises nothing (./fence dedupes)');
    assert.strictEqual(tick.tickOnce(), null, 'however often the timer fires');
    await tick.settle();
    assert.strictEqual(calls.length, 1, 'so one interval is one launch, not one launch per tick');
    assert.strictEqual(alarmRows(root).length, 1, 'and one alarm row');
  });

  test('a NEW V inside the first V’s interval starts a runner again — the guard is per V, not "once ever"', async () => {
    const { world, root, now } = staleWorld();
    const { calls, launcher } = launcherSpy();
    const tick = createFenceAlarmTick({
      root, workdir: world.repo, target: 'main', notify: () => {}, launcher, launchOptions: {}, tickMs: 50,
    });
    tick.tickOnce();
    await tick.settle();
    assert.strictEqual(calls.length, 1);

    // A NEW validated fence, just as far behind, inside the FIRST V’s interval: it has never been
    // recovered, so it must start work now (the guard keys on V, not on "a runner is out").
    const nextV = advanceTarget(world, 'next.txt', 'next\n', 'main: landing A');
    const tip2 = advanceTarget(world, 'next2.txt', 'next2\n', 'main: landing B');
    fenceStatus.noteFenceObservation(root, { validated: nextV, tip: tip2, verdict: 'FAIL', identities: [], now: now - 3 * HOUR });
    assert.ok(tick.tickOnce(), 'a new V alarms without waiting an interval');
    await tick.settle();
    assert.strictEqual(calls.length, 2, 'and starts its own recovery');
    assert.strictEqual(alarmRows(root).length, 2);
  });

  test('a launch that throws is REPORTed and answered launch_failed, never escaping the timer', async () => {
    const { world, root, stale } = staleWorld();
    const warns = [];
    const result = await fenceRecoveryTick({
      root,
      workdir: world.repo,
      target: 'main',
      staleness: () => stale,
      launcher: () => { throw new Error('spawn exploded'); },
      launchOptions: {},
      logger: { warn: (message) => warns.push(message) },
    });
    assert.deepStrictEqual(result, { acted: false, reason: 'launch_failed' });
    assert.strictEqual(warns.length, 1);
    assert.match(warns[0], /recovery launch failed: spawn exploded/);
  });
});

// (the landing store's fence-state.json): the DELIVERY dedupe must not become
// the LAUNCH dedupe. `tickOnce` only ran the recovery `if (alarm)`, and `alarmFenceStale` writes its
// `alarmed`/`alarmAt` stamp for ANY caller — `land status` (merge-first.js#statusReport) is the same
// writer, and CTM runs it constantly through the per-session landing probe. So an alarm delivered
// out-of-band can silence the launch for a whole interval. The recovery gets its OWN clock here,
// keyed on V and bounded by the verify period — the same clock `land status` cannot touch.
describe('a red fence with an idle queue launches even when the alarm was already delivered', () => {
  test('an out-of-band alarm (a `land status` probe) does not silence the launch', async () => {
    const { world, root, v } = staleWorld();
    // SOMETHING ELSE raises the alarm for this V — exactly what `land status`/`statusReport` does —
    // so the tick's own `alarmFenceStale` is deduped for the whole interval and returns null.
    const now = Date.now();
    assert.ok(fence.alarmFenceStale(root, fence.fenceStaleness(root, world.repo, 'main', now), { now }),
      'the out-of-band call writes the alarm row and the stamp');
    assert.strictEqual(fence.readFenceState(root).alarmed, v, 'and the alarm for V is on the record');

    const { calls, launcher } = launcherSpy();
    const tick = createFenceAlarmTick({
      root, workdir: world.repo, target: 'main', notify: () => {}, launcher, launchOptions: {}, tickMs: 60000,
    });
    assert.strictEqual(tick.tickOnce(), null, 'the tick delivers nothing — the alarm is inside its interval');
    const results = await tick.settle();
    tick.stop();
    assert.deepStrictEqual(results.map((r) => r.reason), ['launched'],
      'the red fence + idle queue still starts a runner (delivery is not the launch bound)');
    assert.strictEqual(calls.length, 1);
  });

  test('d2: an INCONCLUSIVE hold (a phase root vanished mid-run) is re-verified like a FAIL hold', async () => {
    const world = mkWorld();
    const root = landingDir(world);
    const tip = advanceTarget(world, 'infra.txt', 'infra\n', 'main: one landing past V');
    // The export-layout phase lost its root and the gate answered INCONCLUSIVE (rc 3): nothing about the
    // code was measured, the fence holds `inconclusive`, and the runner that produced it has exited.
    fenceStatus.noteFenceObservation(root, {
      validated: world.base, tip, verdict: 'INCONCLUSIVE', identities: [],
      holdReason: 'inconclusive', holdJobId: 'verify-main-deadbeef', now: Date.now() - 60000,
    });
    assert.ok(fence.fenceRedHold(root, world.repo, 'main'), 'an unmeasured hold on a tip main moved past is due a verify');
    const { calls, launcher } = launcherSpy();
    const tick = createFenceAlarmTick({
      root, workdir: world.repo, target: 'main', notify: () => {}, launcher, launchOptions: {}, tickMs: 60000,
    });
    tick.tickOnce();
    const results = await tick.settle();
    tick.stop();
    assert.deepStrictEqual(results.map((r) => r.reason), ['launched'], 'the inconclusive hold starts the re-verify');
    assert.strictEqual(calls.length, 1);
  });

  test('a FRESH red hold (inside the 2 h staleness window) still starts the runner', async () => {
    const world = mkWorld();
    const root = landingDir(world);
    const tip = advanceTarget(world, 'held.txt', 'held\n', 'main: one landing past V');
    // The hold is 60 s old — far inside `LAND_FENCE_STALE_MS`, so `fenceStaleness` is null and the
    // alarm says nothing. The runner that produced this FAIL has exited and the queue is empty: the
    // exact "nothing landed, and now nothing verifies either" state, one hour early.
    const now = Date.now();
    fenceStatus.noteFenceObservation(root, {
      validated: world.base, tip, verdict: 'FAIL', identities: ['t1\u0000phase\u0000tests/a.test.js'],
      holdReason: 'unclassified_fail', holdJobId: 'verify-main-deadbeef', now: now - 60000,
    });
    assert.strictEqual(fence.fenceStaleness(root, world.repo, 'main', now), null, 'not stale yet — the alarm is silent');
    assert.ok(fence.fenceRedHold(root, world.repo, 'main'), 'but the fence IS red on a tip main moved past');

    const { calls, launcher } = launcherSpy();
    const tick = createFenceAlarmTick({
      root, workdir: world.repo, target: 'main', notify: () => {}, launcher, launchOptions: {}, tickMs: 60000,
    });
    assert.strictEqual(tick.tickOnce(), null, 'no alarm is due');
    const results = await tick.settle();
    tick.stop();
    assert.deepStrictEqual(results.map((r) => r.reason), ['launched'], 'the red hold still starts the verify');
    assert.strictEqual(calls.length, 1);
  });

  test('the recovery has its own V-keyed clock: one launch per measured verify period', async () => {
    const { world, root, stale } = staleWorld();
    const { calls, launcher } = launcherSpy();
    const t0 = Date.now();
    const seams = {
      root, workdir: world.repo, target: 'main', staleness: () => stale, launcher, launchOptions: {},
      readMetrics: () => ({ rows: [{ event: 'verify', seconds: 10 }] }),
    };
    // Nothing has been launched for this V yet: it launches and stamps the recovery clock.
    const first = await fenceRecoveryTick({ ...seams, now: t0 });
    assert.strictEqual(first.acted, true, 'the first red-fence tick launches');
    assert.strictEqual(calls.length, 1);
    const held = fence.readFenceState(root);
    assert.strictEqual(held.recovered, world.base, 'the launch is stamped against V');
    // Inside the MEASURED verify period (10 s) a second launch is refused — never a loop faster than
    // the work it starts.
    const inside = await fenceRecoveryTick({ ...seams, now: t0 + 5000 });
    assert.deepStrictEqual(inside, { acted: false, reason: 'recent_recovery' });
    assert.strictEqual(calls.length, 1);
    // Past it, the same held tip is re-verified — a quarantined/flaky FAIL may pass on the next run.
    const past = await fenceRecoveryTick({ ...seams, now: t0 + 11000 });
    assert.strictEqual(past.acted, true, 'a launch older than the measured period re-arms');
    assert.strictEqual(calls.length, 2);
  });
});

describe('a tick with no launcher, and a bad read, are named rather than silent', () => {
  test('no launcher ⇒ no_launcher, reported at most once per process', async () => {
    const { world, root, stale } = staleWorld();
    const warns = [];
    const logger = { warn: (message) => warns.push(message) };
    const first = await fenceRecoveryTick({ root, workdir: world.repo, target: 'main', staleness: () => stale, logger });
    const second = await fenceRecoveryTick({ root, workdir: world.repo, target: 'main', staleness: () => stale, logger });
    assert.deepStrictEqual(first, { acted: false, reason: 'no_launcher' });
    assert.deepStrictEqual(second, { acted: false, reason: 'no_launcher' });
    assert.ok(warns.filter((message) => /no launcher/.test(message)).length <= 1,
      'a wiring fact is reported once per process, not once per 5-min tick');
  });

  test('a throwing staleness read is REPORTed as read_failed', async () => {
    const { world, root } = staleWorld();
    const warns = [];
    const result = await fenceRecoveryTick({
      root,
      workdir: world.repo,
      target: 'main',
      staleness: () => { throw new Error('observation unreadable'); },
      launcher: () => Promise.resolve({}),
      launchOptions: {},
      logger: { warn: (message) => warns.push(message) },
    });
    assert.deepStrictEqual(result, { acted: false, reason: 'read_failed' });
    assert.match(warns[0], /recovery staleness read failed: observation unreadable/);
  });

  test('an unreadable lease is unknown, never “dead”: the launch still proceeds', async () => {
    const { world, root, stale } = staleWorld();
    const warns = [];
    const { calls, launcher } = launcherSpy();
    const result = await fenceRecoveryTick({
      root,
      workdir: world.repo,
      target: 'main',
      staleness: () => stale,
      leaseRead: () => { throw new Error('lease unreadable'); },
      launcher,
      launchOptions: {},
      logger: { warn: (message) => warns.push(message) },
    });
    assert.deepStrictEqual(result, { acted: true, reason: 'launched', launched: { mode: 'spy', pid: 4242 } });
    assert.strictEqual(calls.length, 1);
    assert.match(warns[0], /recovery lease read failed/);
  });
});

describe('both switches default ON in source, read through lib/env-flags.js', () => {
  test('LAND_FENCE_RECOVER defaults to on and honours the env override', async () => {
    await withEnv('LAND_FENCE_RECOVER', null, () => {
      assert.strictEqual(fenceRecoveryEnabled(), true, 'the recovery half is on in source');
    });
    await withEnv('LAND_FENCE_RECOVER', '0', () => {
      assert.strictEqual(fenceRecoveryEnabled(), false, 'a literal 0 is the one way to keep the alarm but forbid the launch');
    });
    await withEnv('LAND_FENCE_RECOVER', '1', () => {
      assert.strictEqual(fenceRecoveryEnabled(), true);
    });
    assert.strictEqual(process.env.LAND_FENCE_RECOVER, undefined, 'and the flag is not left set');
  });

  test('LAND_FENCE_RECOVER=0 keeps the run from starting anything', async () => {
    const { world, root, stale } = staleWorld();
    const { calls, launcher } = launcherSpy();
    const result = await withEnv('LAND_FENCE_RECOVER', '0', () => fenceRecoveryTick({
      root, workdir: world.repo, target: 'main', staleness: () => stale, launcher, launchOptions: {},
    }));
    assert.deepStrictEqual(result, { acted: false, reason: 'recovery_disabled' });
    assert.strictEqual(calls.length, 0);
  });

  test('the tick period is unchanged (five minutes, intFlag) and no switch is read raw', () => {
    assert.strictEqual(FENCE_TICK_MS, 300000, 'the default is in source');
    assert.strictEqual(fenceTickMs(), 300000, 'and reads through intFlag when the env is silent');
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'landing', 'fence-alarm-tick.js'), 'utf8');
    assert.ok(!/process\.env\.LAND_FENCE/.test(source), 'no raw env read in the module');
    assert.match(source, /boolFlag\('LAND_FENCE_RECOVER'/, 'the recovery switch goes through boolFlag');
    assert.match(source, /intFlag\('LAND_FENCE_TICK_MS'/, 'and the tick period through intFlag');
  });

  test('the timer is unref’d, idempotent and stoppable — the launch half changes none of that', () => {
    const world = mkWorld();
    const tick = createFenceAlarmTick({ root: landingDir(world), workdir: world.repo, target: 'main', tickMs: 60000 });
    const timer = tick.start();
    assert.ok(timer, 'a timer is armed');
    assert.strictEqual(tick.start(), timer, 'a second start() arms nothing new');
    assert.strictEqual(typeof timer.hasRef === 'function' ? timer.hasRef() : false, false, 'unref’d, like every CTM tick');
    assert.strictEqual(tick.stop(), true, 'stop() clears it');
    assert.strictEqual(tick.stop(), false, 'and is idempotent too');
    assert.strictEqual(typeof tick.settle, 'function', 'the test seam exists and is never used by production');
  });
});
