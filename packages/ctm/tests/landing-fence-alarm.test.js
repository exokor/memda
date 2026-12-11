'use strict';
// The stale-fence alarm is DELIVERED, and re-fires.
//
// Historically the alarm was written to `config.metrics` (`queue.appendMetric`) by
// `lib/landing/fence.js#alarmFenceStale`, deduped on the V it named ("ONE alarm per V"): an
// append-only file with NO READER anywhere in the repo, and — because the clock was keyed on `(V, tip)`
// — one alarm ever. The change here is only WHEN it is raised and HOW it is delivered:
//   * `notify` is called exactly once per (V, LAND_FENCE_ALARM_INTERVAL_MS) — two calls inside one
//     interval are one push, a call one interval later is a second;
//   * the CTM timer is armed only on the INTEGRATOR role (the same `fixTickArmable` gate the
//     red-fixer tick uses), so a mirror never double-pushes;
//   * the `fence_stale` metrics row keeps today's exact key set;
//   * both new switches default ON in source via `intFlag`, with no raw `process.env.LAND_FENCE_*`
//     read and no plist/.env/.ctm.json entry.
//
// Clocks are injected (`now`), never slept; the scratch world comes from the shared fixture, and every
// env flag a case sets is restored in its own `finally` (nothing at module scope).

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const fence = require('../lib/landing/fence');
const fenceStatus = require('../lib/landing/fence-status');
const { createFenceAlarmTick, FENCE_TICK_MS, fenceTickMs } = require('../lib/landing/fence-alarm-tick');
const { fixTickArmable } = require('../lib/landing-fix-sessions');
const { mkWorld, mkTmp, advanceTarget, cleanup, killChildren, landingDir } = require('./helpers/landing-world')
  .createWorldRegistry();

const HOUR = 3600000;
const INTERVAL = 3600000;
// The shape the `fence_stale` metrics rows carry. This list may not change.
const ROW_KEYS = ['contract', 'event', 'validated', 'behind', 'since', 'reason', 'lastVerdict', 'identities', 'at'];

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// The switch is read from the environment on every call, so a case saves and restores it itself.
function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return fn();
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
// `fenceStaleness` result for NOW — the exact input `alarmFenceStale` is handed in production.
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

describe('one alarm per (V, interval), delivered', () => {
  test('two calls inside one interval push once; the next interval pushes again', () => {
    const { root, v, now, stale } = staleWorld();
    const pushed = [];
    const notify = (alarm) => pushed.push(alarm);

    const first = fence.alarmFenceStale(root, stale, { notify, now });
    assert.ok(first, 'a stale fence raises the alarm');
    assert.strictEqual(first.at, fenceStatus.readFenceState(root).alarmAt, 'the alarm stamps WHEN it was raised');
    assert.strictEqual(pushed.length, 1, 'the first alarm is delivered');
    assert.deepStrictEqual(pushed[0], {
      category: 'landing_fence_stale',
      severity: 'high',
      validated: v,
      behind: 1,
      since: stale.since,
      ageMs: 3 * HOUR,
      reason: 'window',
      lastVerdict: 'FAIL',
      identities: ['t1\u0000phase\u0000tests/a.test.js'],
    }, 'the alarm payload — nothing more, nothing less');
    assert.strictEqual(alarmRows(root).length, 1, 'and recorded once');

    const second = fence.alarmFenceStale(root, stale, { notify, now: now + 1000 });
    assert.strictEqual(second, null, 'inside the interval the alarm is NOT raised again');
    assert.strictEqual(pushed.length, 1, 'and not delivered again');
    assert.strictEqual(alarmRows(root).length, 1, 'and not recorded again');

    const third = fence.alarmFenceStale(root, stale, { notify, now: now + INTERVAL + 1000 });
    assert.ok(third, 'one interval later the alarm stands again — it was never acted on');
    assert.strictEqual(pushed.length, 2, 'a second push');
    assert.strictEqual(alarmRows(root).length, 2, 'and a second metrics row');
  });

  test('a NEW V is a new alarm, immediately — the interval keys on V, not on the clock', () => {
    const { world, root, v, now, stale } = staleWorld();
    const pushed = [];
    const notify = (alarm) => pushed.push(alarm);
    fence.alarmFenceStale(root, stale, { notify, now });
    assert.strictEqual(pushed.length, 1);

    // A different V, observed just as far behind, inside the FIRST V's interval: it has never been
    // alarmed, so it must reach the owner now (the guard is per V, not "an alarm is out").
    const nextV = advanceTarget(world, 'next.txt', 'next\n', 'main: landing A');
    const tip2 = advanceTarget(world, 'next2.txt', 'next2\n', 'main: landing B');
    fenceStatus.noteFenceObservation(root, { validated: nextV, tip: tip2, verdict: 'FAIL', identities: [], now: now - 3 * HOUR });
    const staleAgain = fence.fenceStaleness(root, world.repo, 'main', now);
    assert.ok(staleAgain, 'the new V is stale too');
    assert.strictEqual(staleAgain.validated, nextV);
    assert.notStrictEqual(nextV, v, 'and it is a different V');
    assert.ok(fence.alarmFenceStale(root, staleAgain, { notify, now }), 'a new V alarms without waiting an interval');
    assert.strictEqual(pushed.length, 2);
    assert.strictEqual(alarmRows(root).length, 2);
  });

  test('an alarm with no observation, and a stale that names another V, raise nothing', () => {
    const world = mkWorld();
    const root = landingDir(world);
    assert.strictEqual(fence.alarmFenceStale(root, null, {}), null, 'nothing stale: nothing to raise');
    assert.strictEqual(fence.alarmFenceStale(root, { validated: world.base }, {}), null, 'no observation yet');
    fenceStatus.noteFenceObservation(root, { validated: world.base, tip: world.base, verdict: 'FAIL', identities: [], now: Date.now() });
    assert.strictEqual(fence.alarmFenceStale(root, { validated: 'f'.repeat(40) }, {}), null, 'the observation names another V');
    assert.deepStrictEqual(alarmRows(root), [], 'and nothing was recorded');
  });

  test('a throwing notify cannot lose the alarm', () => {
    const { root, stale, now } = staleWorld();
    const raised = fence.alarmFenceStale(root, stale, { notify: () => { throw new Error('push exploded'); }, now });
    assert.ok(raised, 'the alarm is still raised');
    assert.strictEqual(alarmRows(root).length, 1, 'the metrics row is the record, and it stands');
  });
});

describe('the metrics row keeps today’s shape', () => {
  test('the row is the 9-key event, byte-identical in shape', () => {
    const { root, v, now, stale } = staleWorld();
    fence.alarmFenceStale(root, stale, { notify: () => {}, now });
    const [row] = alarmRows(root);
    assert.deepStrictEqual(Object.keys(row), ROW_KEYS, 'no field added, renamed or reordered');
    assert.strictEqual(row.contract, 2, 'the EVENT contract');
    assert.strictEqual(row.event, 'fence_stale');
    assert.strictEqual(row.validated, v);
    assert.strictEqual(row.behind, 1);
    assert.strictEqual(row.since, stale.since);
    assert.strictEqual(row.reason, 'window');
    assert.strictEqual(row.lastVerdict, 'FAIL');
    assert.deepStrictEqual(row.identities, ['t1\u0000phase\u0000tests/a.test.js']);
    assert.strictEqual(typeof row.at, 'string');
  });
});

describe('the timer is armed on the integrator role only', () => {
  test('the gate is the fix tick’s own predicate: a mirror arms nothing', () => {
    assert.strictEqual(fixTickArmable(undefined, { role: { role: 'mirror' }, instanceRole: 'primary' }), false, 'a mirror never pushes');
    assert.strictEqual(fixTickArmable(undefined, { role: { role: 'integrator' }, instanceRole: 'primary' }), true, 'the integrator does');
    assert.strictEqual(fixTickArmable(undefined, { role: { role: 'integrator' }, instanceRole: 'primary' }) !== fixTickArmable(undefined, { role: { role: 'mirror' }, instanceRole: 'primary' }), true);
    // …and a dev instance (which shares the primary's landing root) is never armed either.
    assert.strictEqual(fixTickArmable('dev-1', { role: { role: 'integrator' }, instanceRole: 'primary' }), false);
    // A non-writer INSTANCE role arms nothing, even with an integrator box role.
    assert.strictEqual(fixTickArmable(undefined, { role: { role: 'integrator' }, instanceRole: 'test' }), false);
  });

  // The gate needs a POSITIVE instance role. A test-booted CTM
  // server has a mkdtemp data dir and inherits NODE_TEST_CONTEXT, so it resolves `test` and must never
  // arm a landing writer — its repoRoot is the checkout itself, so `<common>/landing` is the REAL store.
  test('a positive instance role is required: test/dev/unknown refuse, primary/installed arm', () => {
    assert.strictEqual(fixTickArmable('primary', { instanceRole: 'test' }), false, 'a test server never writes the shared store');
    assert.strictEqual(fixTickArmable('primary', { instanceRole: 'dev' }), false);
    assert.strictEqual(fixTickArmable('primary', { instanceRole: 'unknown' }), false, 'fail closed');
    assert.strictEqual(fixTickArmable('primary', { instanceRole: 'primary' }), true);
    assert.strictEqual(fixTickArmable('primary', { instanceRole: 'installed' }), true);
  });

  test('the ONE opt-in (CTM_LANDING_WRITER=1) arms an `unknown` real primary, but never test/dev', () => {
    withEnv('CTM_LANDING_WRITER', '1', () => {
      assert.strictEqual(fixTickArmable('primary', { instanceRole: 'unknown' }), true);
      assert.strictEqual(fixTickArmable('primary', { instanceRole: 'test' }), false, 'the opt-in never arms a test server');
      assert.strictEqual(fixTickArmable('primary', { instanceRole: 'dev' }), false, 'the opt-in never arms a dev instance');
    });
    assert.strictEqual(fixTickArmable('primary', { instanceRole: 'unknown' }), false, 'and with the flag unset, `unknown` fails closed again');
  });

  test('the DEFAULT instance role resolves the process env and fails closed under node --test', () => {
    withEnv('NODE_TEST_CONTEXT', '1', () => {
      assert.strictEqual(fixTickArmable('primary'), false, 'a caller that passes no role on a test server is refused');
    });
  });

  test('lib/api/fleet.js arms the fence alarm INSIDE the same fixTickArmable branch', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'fleet.js'), 'utf8');
    const gate = source.indexOf('fixTickArmable(undefined, { role: boxRole, instanceRole: resolvedInstanceRole })');
    // Anchor on the reaper's own flag name, not on a comment: a comment can be reworded,
    // and the span this test measures is exactly "the integrator branch, up to the reaper".
    const next = source.indexOf("CTM_ONEOFF_REAPER", gate);
    assert.ok(gate >= 0, 'the integrator gate is spelled in configure()');
    assert.ok(next > gate, 'and the reaper block follows it');
    const branch = source.slice(gate, next);
    assert.ok(branch.includes('createFenceAlarmTick({'), 'the fence alarm tick is constructed inside that branch');
    assert.ok(branch.includes('_fenceAlarmTick.start()'), 'and started there');
    assert.ok(branch.includes('buildFenceAlarmNotifier(resolverEffects)'),
      'with the phone/desktop notifier the code-red path already uses');
    assert.strictEqual(source.match(/_fenceAlarmTick\.stop\(\)/g).length, 1,
      'and a re-configure stops it exactly once (the module-local handle is reset)');
    assert.ok(source.indexOf('_fenceAlarmTick.stop()') < gate, 'the stop runs before the arm, at the top of configure()');
  });

  test('tickOnce() raises and delivers through the injected notify; never once per tick', () => {
    const { world, root, v } = staleWorld();
    const pushed = [];
    const tick = createFenceAlarmTick({
      root, workdir: world.repo, target: 'main', notify: (alarm) => pushed.push(alarm), tickMs: 50,
    });
    const first = tick.tickOnce();
    assert.ok(first, 'a stale fence is raised by the tick');
    assert.strictEqual(first.validated, v);
    assert.strictEqual(pushed.length, 1);
    assert.strictEqual(tick.tickOnce(), null, 'the next tick inside the interval raises nothing (./fence dedupes)');
    assert.strictEqual(pushed.length, 1, 'so one interval is one push, however often the timer fires');
    assert.strictEqual(alarmRows(root).length, 1);
  });

  test('start() is idempotent, unref’d, and stop() clears the timer', () => {
    const world = mkWorld();
    const tick = createFenceAlarmTick({ root: landingDir(world), workdir: world.repo, target: 'main', tickMs: 60000 });
    const timer = tick.start();
    assert.ok(timer, 'a timer is armed');
    assert.strictEqual(tick.start(), timer, 'a second start() arms nothing new');
    assert.strictEqual(typeof timer.hasRef === 'function' ? timer.hasRef() : false, false, 'unref’d, like every CTM tick');
    assert.strictEqual(tick.stop(), true, 'stop() clears it');
    assert.strictEqual(tick.stop(), false, 'and is idempotent too');
  });

  test('a failing read is REPORTed, never thrown out of tickOnce()', () => {
    const dir = mkTmp('landing-fence-alarm-');
    const root = path.join(dir, 'landing');
    const v = 'a'.repeat(40);
    fenceStatus.noteFenceObservation(root, { validated: v, tip: v, verdict: 'FAIL', identities: [], now: Date.now() });
    const warns = [];
    const tick = createFenceAlarmTick({
      root,
      workdir: path.join(os.tmpdir(), 'ctm-fence-alarm-no-such-checkout'),
      target: 'main',
      logger: { warn: (message) => warns.push(message) },
      tickMs: 50,
    });
    assert.strictEqual(tick.tickOnce(), null, 'a bad workdir is a missed tick, not a dead timer');
    assert.strictEqual(warns.length, 1);
    assert.match(warns[0], /stale-fence check failed/);
  });
});

describe('both switches default ON in source', () => {
  test('the alarm interval defaults to one hour and honours the env override', () => {
    assert.strictEqual(fence.FENCE_ALARM_INTERVAL_MS, INTERVAL, 'the default is in source');
    withEnv('LAND_FENCE_ALARM_INTERVAL_MS', null, () => {
      assert.strictEqual(fence.fenceAlarmIntervalMs(), INTERVAL, 'an absent flag gives the default');
    });
    withEnv('LAND_FENCE_ALARM_INTERVAL_MS', '60000', () => {
      assert.strictEqual(fence.fenceAlarmIntervalMs(), 60000, 'and the flag is read via intFlag');
    });
    withEnv('LAND_FENCE_ALARM_INTERVAL_MS', '0', () => {
      assert.strictEqual(fence.fenceAlarmIntervalMs(), 0, 'a literal 0 is the one way to suppress the re-fire');
    });
    assert.strictEqual(process.env.LAND_FENCE_ALARM_INTERVAL_MS, undefined, 'and the flag is not left set');
  });

  test('the tick period defaults to five minutes and honours the env override', () => {
    assert.strictEqual(FENCE_TICK_MS, 300000, 'the default is in source');
    withEnv('LAND_FENCE_TICK_MS', null, () => {
      assert.strictEqual(fenceTickMs(), 300000, 'an absent flag gives the default');
    });
    withEnv('LAND_FENCE_TICK_MS', '1000', () => {
      assert.strictEqual(fenceTickMs(), 1000);
    });
    assert.strictEqual(process.env.LAND_FENCE_TICK_MS, undefined, 'and the flag is not left set');
  });

  test('neither switch is read raw, and neither is declared anywhere but source', () => {
    for (const rel of [['lib', 'landing', 'fence.js'], ['lib', 'landing', 'fence-alarm-tick.js']]) {
      const source = fs.readFileSync(path.join(__dirname, '..', ...rel), 'utf8');
      assert.ok(!/process\.env\.LAND_FENCE/.test(source), `${rel.join('/')} reads no raw env`);
    }
    const tickSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'landing', 'fence-alarm-tick.js'), 'utf8');
    assert.match(tickSource, /intFlag\('LAND_FENCE_TICK_MS'/, 'the tick period goes through intFlag');
    const fenceSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'landing', 'fence.js'), 'utf8');
    assert.match(fenceSource, /intFlag\('LAND_FENCE_ALARM_INTERVAL_MS'/, 'and so does the alarm interval');
  });
});
