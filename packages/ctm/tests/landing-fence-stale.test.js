'use strict';
// The stale-fence CLOCK is keyed on V alone.
//
// The measured outage: V stood still while the staleness alarm — which existed and fired —
// was never delivered. One of its three defects is this clock: the observation's reset predicate was
// `(V, tip)`, so ANY landing that moved main past V fell to the `else` branch and re-stamped `since`
// and `unchanged: 1`. Under continuous landing the 2 h window was therefore unreachable, no matter how
// long V stayed put, and `FENCE_STALE_RUNS` never accumulated.
//
// Three `noteFenceObservation` calls with the SAME V but THREE DIFFERENT tips, at t+0 / t+1h /
// t+2h, then `fenceStaleness` must be non-null with `reason === 'window'` — and the observation must
// still report the FIRST time V went behind (`since` unchanged, `unchanged` counting to 3).
//
// The clock is injected (`now`), never slept, and the world is a scratch repository, so this file is
// pure arithmetic over real state files. Nothing is written outside the scratch world.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');

const fence = require('../lib/landing/fence');
const fenceStatus = require('../lib/landing/fence-status');
const { mkWorld, advanceTarget, cleanup, killChildren, landingDir } = require('./helpers/landing-world')
  .createWorldRegistry();

const HOUR = 3600000;
// The window/threshold contract both halves of the alarm read — asserted here so a later change to
// either number fails loudly rather than silently re-opening the outage.
const WINDOW_MS = 7200000;
const RUNS = 3;

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// A tip of `main` that carries V — so `behind` is a real count and V is an ancestor of the target.
function landTip(world, name, message, parentTip = null) {
  const tip = advanceTarget(world, `${name}.txt`, `${name}\n`, message);
  assert.notStrictEqual(tip, parentTip, 'each landing is a NEW tip');
  return tip;
}

describe('the stale clock is keyed on V alone', () => {
  test('three different tips, one V, at t+0/t+1h/+2h: the 2 h window fires', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const v = world.base;
    const t0 = Date.now();

    const tips = [];
    for (const hours of [0, 1, 2]) {
      tips.push(landTip(world, `landing-${hours}`, `main: landing ${hours}`, tips[hours - 1] || null));
      fenceStatus.noteFenceObservation(root, {
        validated: v,
        tip: tips[hours],
        verdict: 'FAIL',
        identities: ['t1\u0000phase\u0000tests/a.test.js'],
        advanced: false,
        now: t0 + hours * HOUR,
      });
    }
    assert.strictEqual(new Set(tips).size, 3, 'continuous landing: every run saw a NEW tip');

    // THE OUTAGE, asserted first: the alarm the box could not raise for four days.
    const stale = fence.fenceStaleness(root, world.repo, 'main', t0 + 2 * HOUR);
    assert.ok(stale, 'two hours behind is stale even though the tip moved on every run');
    assert.strictEqual(stale.reason, 'window');

    const held = fenceStatus.readFenceState(root);
    assert.strictEqual(held.since, new Date(t0).toISOString(),
      'since is stamped the FIRST time V is seen behind, and kept until V changes');
    assert.strictEqual(held.unchanged, RUNS, 'three runs left V where it was');
    assert.strictEqual(held.tip, tips[2], 'the tip in the observation is still the current one');
    assert.strictEqual(held.validated, v, 'V is unchanged — nothing advanced it');

    assert.strictEqual(stale.validated, v);
    assert.strictEqual(stale.lastVerdict, 'FAIL');
    assert.strictEqual(stale.behind, RUNS, 'V is three landed commits behind the target');
  });

  test('inside the window nothing is stale — the corrected clock does not alarm early', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const v = world.base;
    const t0 = Date.now();
    const lastTip = landTip(world, 'inside', 'main: one more landing');
    fenceStatus.noteFenceObservation(root, { validated: v, tip: lastTip, verdict: 'FAIL', identities: [], now: t0 });

    assert.strictEqual(fence.fenceStaleness(root, world.repo, 'main', t0 + HOUR), null, 'one hour is inside the window');
    assert.strictEqual(fence.fenceStaleness(root, world.repo, 'main', t0 + WINDOW_MS - 1), null, 'a millisecond short is still inside');
    const stale = fence.fenceStaleness(root, world.repo, 'main', t0 + WINDOW_MS);
    assert.ok(stale, 'the window itself is stale (the threshold, unchanged)');
    assert.strictEqual(stale.reason, 'window');
  });

  test('a CHANGED V restarts the clock; an unchanged (V, tip) run still counts', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const v1 = world.base;
    const t0 = Date.now();
    const tip1 = landTip(world, 'first', 'main: first landing');
    const tip2 = landTip(world, 'second', 'main: second landing', tip1);

    fenceStatus.noteFenceObservation(root, { validated: v1, tip: tip1, verdict: 'FAIL', identities: [], now: t0 });
    assert.strictEqual(fenceStatus.readFenceState(root).since, new Date(t0).toISOString());

    // Same V, new tip: the clock is NOT re-stamped (the fix), the run still counts.
    fenceStatus.noteFenceObservation(root, { validated: v1, tip: tip2, verdict: 'FAIL', identities: [], now: t0 + HOUR });
    const same = fenceStatus.readFenceState(root);
    assert.strictEqual(same.since, new Date(t0).toISOString(), 'a moved tip does not restamp V’s clock');
    assert.strictEqual(same.unchanged, 2);

    // A NEW V (the verifier advanced) starts over: since/unchanged belong to V, not to the box.
    fenceStatus.noteFenceObservation(root, { validated: tip1, tip: tip2, verdict: 'FAIL', identities: [], now: t0 + 2 * HOUR });
    const moved = fenceStatus.readFenceState(root);
    assert.strictEqual(moved.validated, tip1);
    assert.strictEqual(moved.since, new Date(t0 + 2 * HOUR).toISOString(), 'a new V gets a new clock');
    assert.strictEqual(moved.unchanged, 1);
  });

  test('three runs with an UNCHANGED (V, tip) are stale whatever the clock says (unchanged_runs)', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const v = world.base;
    const t0 = Date.now();
    const tip = landTip(world, 'frozen', 'main: one landing, then nothing');
    for (let run = 0; run < RUNS; run += 1) {
      fenceStatus.noteFenceObservation(root, { validated: v, tip, verdict: 'FAIL', identities: [], now: t0 });
    }
    const stale = fence.fenceStaleness(root, world.repo, 'main', t0);
    assert.ok(stale, 'three runs, no movement');
    assert.strictEqual(stale.reason, 'unchanged_runs', 'the run count is the honest unit when the clock is young');
    assert.strictEqual(fenceStatus.readFenceState(root).unchanged, RUNS);
  });
});
