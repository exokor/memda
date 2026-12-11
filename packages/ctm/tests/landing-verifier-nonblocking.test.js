'use strict';
// Acceptance:
// the drain loop must not freeze admissions while the runner's OWN verifier runs.
//
//   (a)    with LAND_VERIFIER_NONBLOCKING ON (the source default) the `--once` stop is DEFERRED while
//          this runner's own verifier is in flight, so the loop keeps cycling and a job arriving in
//          that window is still admitted.
//   (b)    with the flag OFF nothing is deferred: the loop's stop decisions are today's, byte for
//          byte. This file pins that as a DECISION SEQUENCE plus a contract read of the loop source —
//          the module-level equivalent of a golden, and the reason it is not a checked-in golden.
//   (c)    the exit itself is untouched: the `finally` still awaits the verifier and the train before
//          the lease goes (no gate child orphaned, `refs/landing/validated/<target>` still the tip this
//          runner admitted), and there is still exactly ONE hand-off exit.
//
// The `shouldHandOff` hand-off is NOT deferrable, with the flag on or off:
// The hand-off rule is a correctness rule, and the change a runner hands off FOR may be the queue fix itself — a
// runner whose revision main has moved away from stops taking at once, and the staleness alarm is what
// records how long it was still serving stale code before that.
//
// Fakes only: a faked clock, faked revisions and a faked verifier. No git, no gate, no runner process,
// no real landing state.

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const drainSettle = require('../lib/landing/drain-settle');

// The environment is touched only inside a case, and restored before it returns.
function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

const LAND_JS = require.resolve('../bin/land.js');
const landSource = () => fs.readFileSync(LAND_JS, 'utf8');

// One observer whose verifier and clock the case drives by hand. `startRev`/`currentRev` are FAKED
// revisions: the point is the deferral, not git's answer (the staleness guard is `shouldHandOff`'s job).
function fakeSettle({ startRev = 'runner-rev-1', currentRev = 'main-rev-2', verifier = { tip: null }, clock = { ms: 0 } } = {}) {
  const rows = [];
  const settle = drainSettle.createDrainSettle({
    startRev,
    root: '/scratch/landing',
    progress: () => {},
    appendMetric: (root, row) => rows.push(row),
    verifierInFlight: () => verifier.tip,
    now: () => clock.ms,
    nowIso: () => new Date(clock.ms).toISOString(),
  });
  return { settle, rows, verifier, clock, currentRev };
}

// The drain loop, reduced to the two stop decisions bin/land.js makes (the contract test below reads
// them out of the source, so this model cannot drift from the loop it stands for). `opens` is the tick
// on which a job ARRIVES — i.e. the window the freeze used to swallow: a job submitted while the
// verifier ran waited for the verifier before any runner took it.
function modelLoop({ observe, once = false, opens = {}, ticks = 10 }) {
  const admitted = [];
  for (let tick = 0; tick < ticks; tick += 1) {
    const take = observe(tick);
    if (once && !take.defer) break;
    if (take.stop && !take.defer) break;
    if (opens[tick]) admitted.push(opens[tick]);
  }
  return admitted;
}

describe('the switch, and the loop with it OFF', () => {
  test('the source default is ON, and only "0" turns it off', () => {
    withEnv('LAND_VERIFIER_NONBLOCKING', null, () => {
      assert.strictEqual(drainSettle.verifierNonBlocking(), true, 'the source default');
    });
    withEnv('LAND_VERIFIER_NONBLOCKING', '1', () => {
      assert.strictEqual(drainSettle.verifierNonBlocking(), true);
    });
    withEnv('LAND_VERIFIER_NONBLOCKING', '0', () => {
      assert.strictEqual(drainSettle.verifierNonBlocking(), false, 'the switch back to the blocking loop');
    });
    assert.strictEqual(process.env.LAND_VERIFIER_NONBLOCKING, undefined, 'and the flag is not left set');
  });

  test('with the flag OFF a `--once` pass is not deferred, so a job arriving during the verifier waits', () => {
    withEnv('LAND_VERIFIER_NONBLOCKING', '0', () => {
      // Our own code, our own verifier in flight: the only thing that could defer is the flag.
      const { settle, verifier } = fakeSettle();
      verifier.tip = 'tip-in-flight';
      const observe = () => settle.observe('runner-rev-1');
      const first = observe();
      assert.strictEqual(first.stop, false, 'our code is main\'s');
      assert.strictEqual(first.defer, false, 'nothing is deferred with the flag off');
      assert.deepStrictEqual(modelLoop({ observe, once: true, opens: { 1: 'job-arrived' } }), [],
        'the `--once` pass stopped at its first decision, exactly as today');
    });
  });

  test('a stale runner stops at once whether the flag is on or off — the hand-off never defers', () => {
    for (const flag of ['0', '1', null]) {
      withEnv('LAND_VERIFIER_NONBLOCKING', flag, () => {
        const { settle, verifier, currentRev } = fakeSettle();
        verifier.tip = 'tip-in-flight';
        const observe = () => settle.observe(currentRev);
        assert.strictEqual(observe().stop, true);
        assert.strictEqual(observe().defer, false, `flag=${flag}: the hand-off rule is not flag-gated`);
        assert.deepStrictEqual(modelLoop({ observe, opens: { 1: 'too-late' } }), [],
          `flag=${flag}: the stale runner stopped taking`);
        assert.deepStrictEqual(modelLoop({ observe, once: true, opens: { 1: 'too-late' } }), [],
          `flag=${flag}: and --once makes no difference to it`);
      });
    }
  });

  test('the loop\'s stop conditions are still the two in bin/land.js, and only `--once` defers', () => {
    const source = landSource();
    assert.match(source, /if \(opts\.once && !take\.defer\) break;/);
    assert.match(source, /if \(take\.stop\) \{ progress\(take\.line\); handOff = true; break; \}/,
      'the hand-off is exactly the pre-existing line — never gated');
    assert.match(source, /const take = settle\.observe\(landingCodeRevision\(mainWorktreeOf\(ctx\.cwd\)\)\);/);
    // The `--once` stops themselves are pinned by behaviour in tests-integration/landing-drain-once.test.js
    // (a count of `if (opts.once` broke on a re-spelling of the idle exit).
    assert.strictEqual((source.match(/take\.defer/g) || []).length, 1, 'and exactly one deferral site: the `--once` stop');
  });
});

describe('with the flag ON the loop keeps admitting', () => {
  test('a job arriving while our own verifier is in flight is admitted, not queued behind it', () => {
    withEnv('LAND_VERIFIER_NONBLOCKING', null, () => {
      // Our own code, main's code: the deferral is about the VERIFIER, never about a stale runner.
      const { settle, verifier } = fakeSettle();
      verifier.tip = 'tip-in-flight';
      const observe = () => settle.observe('runner-rev-1');
      assert.strictEqual(observe().defer, true, 'a verifier of ours is in flight');
      assert.deepStrictEqual(modelLoop({ observe, once: true, opens: { 1: 'job-arrived' } }), ['job-arrived'],
        'the `--once` pass deferred its stop and took the job');
    });
  });

  test('the deferral lasts exactly as long as the verifier: it ends when the run settles', () => {
    const { settle, verifier } = fakeSettle({ currentRev: 'runner-rev-1' });
    verifier.tip = 'tip-in-flight';
    assert.strictEqual(settle.observe('runner-rev-1').defer, true);
    assert.strictEqual(settle.observe('runner-rev-1').defer, true, 'still running');
    verifier.tip = null; // the verifier settled
    assert.strictEqual(settle.observe('runner-rev-1').defer, false, 'nothing is left to wait for');
    // The ordinary loop is unaffected: no verifier in flight is no deferral, ever.
    assert.strictEqual(settle.observe('runner-rev-1').defer, false);
    assert.strictEqual(settle.observe('runner-rev-1').stop, false);
  });

  test('a STALE runner never defers: the hand-off stops it at once, verifier or not', () => {
    const { settle, rows, verifier, clock, currentRev } = fakeSettle();
    verifier.tip = 'tip-in-flight';
    const stale = settle.observe(currentRev);
    assert.strictEqual(stale.stop, true, 'main moved under this runner');
    assert.strictEqual(stale.defer, false, 'the code it is handing off for may be the queue fix itself');
    assert.strictEqual(stale.line, drainSettle.HANDOFF_LINE);
    assert.deepStrictEqual(modelLoop({ observe: () => settle.observe(currentRev), once: true, opens: { 1: 'too-late' } }), [],
      'the stale runner stopped taking, `--once` or not');
    // The alarm row is still written once, after the window — the record of a runner that stopped
    // serving stale code a long time after main moved.
    clock.ms = 1000000;
    assert.strictEqual(settle.observe(currentRev).alarm, true);
    assert.strictEqual(rows.filter((row) => row.event === 'runner_code_stale').length, 1);
    assert.strictEqual(settle.observe(currentRev).defer, false);
  });
});

describe('the verifier wait is on the record, not only in the loop', () => {
  test('verifierWaitMs times THIS runner\'s wait on its own verifier', () => {
    const { settle, verifier, clock, currentRev } = fakeSettle();
    assert.strictEqual(settle.observe(currentRev).fields.verifierWaitMs, 0, 'no verifier, no wait');
    verifier.tip = 'tip-in-flight';
    assert.strictEqual(settle.observe(currentRev).fields.verifierWaitMs, 0, 'the wait starts with the run');
    clock.ms = 2500;
    assert.strictEqual(settle.observe(currentRev).fields.verifierWaitMs, 2500, 'and it is the take\'s to record');
    verifier.tip = null;
    assert.strictEqual(settle.observe(currentRev).fields.verifierWaitMs, 0, 'a settled run resets the clock');
  });
});

describe('the exit, the lease and the fence are untouched', () => {
  test('the finally still awaits the verifier and the train before the lease is released', () => {
    const source = landSource();
    const finallyAt = source.indexOf('} finally {');
    assert.ok(finallyAt > 0, 'the drain loop still has its finally');
    const tail = source.slice(finallyAt, source.indexOf('return processed;', finallyAt));
    // Handoff fix: the two exits now differ.
    const handOffAt = tail.indexOf('if (handOff) {');
    const elseAt = tail.indexOf('} else {', handOffAt);
    assert.ok(handOffAt > 0 && elseAt > handOffAt, 'the finally splits the handoff exit from every other exit');
    // Every other exit: both settles are still awaited (no orphaned gate child, the fence is this runner's),
    // but the lease is given up FIRST (a queue stall: an exit by error held the lease
    // for a whole verifier run and admitted nothing). The run keeps its cross-process verifier/train
    // claims, so a runner that starts meanwhile never runs a second verifier for the same tip.
    const other = tail.slice(elseAt);
    const settled = other.indexOf('await mergeFirst.verifierSettled(); await batchRunner.trainSettled();');
    const released = other.indexOf('if (!released) lease.release(ctx.root, token);');
    assert.ok(settled > 0, 'both settles are still awaited on a non-handoff exit');
    assert.ok(released > 0 && released < settled, 'the lease is given up BEFORE the settles are awaited');
    // A handoff: the lease goes FIRST, the successor is spawned, and only then is
    // this process's own train awaited (it keeps gating lease-free under its cross-process claim), then
    // its (~1 h) verifier — it stays its gate child's parent.
    const handOff = tail.slice(handOffAt, elseAt);
    const order = ['if (!released) lease.release(ctx.root, token);', 'spawnRunner(ctx);', 'await batchRunner.trainSettled();', 'await mergeFirst.verifierSettled();']
      .map((needle) => handOff.indexOf(needle));
    assert.ok(order.every((at) => at > 0), `every handoff step is present: ${order}`);
    assert.deepStrictEqual([...order].sort((a, b) => a - b), order, 'lease released, successor spawned, train settled, then the verifier awaited');
    assert.strictEqual((source.match(/lease\.release\(ctx\.root, token\)/g) || []).length, 3,
      'the release sites: the empty-take callback and the finally\'s two exits');
  });

  test('drain-settle never releases a lease, never settles a verifier and never spawns a runner', () => {
    const source = fs.readFileSync(require.resolve('../lib/landing/drain-settle.js'), 'utf8');
    for (const forbidden of ['lease.', 'spawnRunner', 'verifierSettled']) {
      assert.strictEqual(source.includes(forbidden), false, `drain-settle.js must not own \`${forbidden}\``);
    }
  });
});
