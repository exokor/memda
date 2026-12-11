'use strict';
// @test-inputs: ../lib/landing/drift-brake.js ../lib/landing/merge-first.js ../lib/landing/fence-status.js
// THE DRIFT ALARM — the
// MEASUREMENT of how far main has run ahead of the verified fence V under land-first. It is an alarm
// only: the brake's admission pause was removed completely (the same shape that was ruled out for the
// red brake), so the measurement may record a row and print a line but must never
// change a draw's path.
//
//   Over `LAND_MAX_UNVERIFIED` (`V..tip`) the alarm writes exactly ONE `drift_brake` row
//          naming `ahead` and `max` and prints one line, and the draw is admitted EXACTLY as under the
//          cap (`noteAdmissionDrift` returns nothing to branch on); under the cap NOTHING happens —
//          and "nothing" is asserted as the ABSENCE of a row, because a test that only checks the row
//          passes on an alarm that always fires.
//   The reading CLEARS on the first advance, with no restart: it is derived state recomputed
//          from the CURRENT `V..tip`, never a sticky latch (a latch is the bug this guards against).
//   `LAND_MAX_UNVERIFIED` defaults to 200, ON in source through the sanctioned accessor
//          (`intFlag`) — read here, never written at module scope.
//   The alarm is SILENT when `LAND_FIRST=0`: there is no proof chain to bound, so it writes no
//          row.
//
// Tier: unit. The boundary arithmetic is driven with INJECTED counts (no repository, no clock); the
// row/line/release cases run on a scratch repository under os.tmpdir() through the shared world
// registry (no in-tree writes). Nothing here spawns a runner and nothing sleeps.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const drift = require('../lib/landing/drift-brake');
const fence = require('../lib/landing/fence');
const train = require('../lib/landing/train');
const { loadTargetLandingConfig } = require('../lib/landing/config');
const { projectDirs } = require('../../../tools/lib-repo-layout');
const { readLogicalSource, maskStringsAndComments } = require('./helpers/source-slice');
const { createWorldRegistry } = require('./helpers/landing-world');

// The CTM project directory, resolved from this tree's own layout table (tools/layout-literal-lint.js
// refuses a spelled directory name in a test file).
const CTM_DIR = projectDirs().ctm;

const { mkWorld, runOk, advanceTarget, landingDir, metricLines, cleanup, killChildren } = createWorldRegistry();

after(async () => {
  await killChildren();
  await cleanup();
});

// The switch is read per call (`intFlag`/`boolFlag`), so a case saves and restores it itself. A
// write at module scope is what is forbidden — this is one case's own scope.
function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

// Every `drift_brake` row the world's landing root holds, as the queue's own appender writes them.
function driftRows(world) {
  return metricLines(world).filter((row) => row.event === 'drift_brake');
}

// A landing root of its own, for the pure cases (the row is a plain JSONL append under `<root>/metrics`).
const roots = [];
function mkRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-brake-'));
  roots.push(root);
  return root;
}
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

// A counter that answers `n` commits for any range — the arithmetic half needs no repository.
const counts = (n) => () => Array.from({ length: n }, (_, i) => `sha-${i}`);

// ================================================================================================
// The cap: 200, ON in source, read per call through the sanctioned accessor
// ================================================================================================

describe('LAND_MAX_UNVERIFIED is ON in source, read per call', () => {
  test('the source default is 200, and it is what an unset environment reads', () => {
    withEnv('LAND_MAX_UNVERIFIED', null, () => {
      assert.strictEqual(drift.LAND_MAX_UNVERIFIED, 200, 'the constant, ON in source');
      assert.strictEqual(drift.landMaxUnverified(), 200, 'and the accessor’s answer with nothing set');
    });
    assert.strictEqual(process.env.LAND_MAX_UNVERIFIED, undefined, 'and the flag is not left set');
  });

  test('the accessor reads the flag on every call, and a value that cannot mean "off" IS the default', () => {
    withEnv('LAND_MAX_UNVERIFIED', '5', () => {
      assert.strictEqual(drift.landMaxUnverified(), 5, 'an operator raising or lowering the line is honoured');
    });
    // A cap of 0 would pause admission on a fence a single commit behind — a stall, not a bound — so
    // nothing but a positive integer is ever a cap, and the brake can never be switched off this way
    // (the switch is `LAND_FIRST=0`, and nothing else).
    for (const value of ['0', '-3', 'abc', '']) {
      withEnv('LAND_MAX_UNVERIFIED', value, () => {
        assert.strictEqual(drift.landMaxUnverified(), 200, `${JSON.stringify(value)} reads as the default, never as 0`);
      });
    }
    assert.strictEqual(process.env.LAND_MAX_UNVERIFIED, undefined);
  });

  test('the module reads the flag through intFlag, and adds no raw process.env read and no timer', () => {
    const source = readLogicalSource(`${CTM_DIR}/lib/landing/drift-brake.js`);
    assert.ok(source.includes("intFlag('LAND_MAX_UNVERIFIED'"), 'the sanctioned accessor, by name');
    // Masked first: the header NAMES `process.env` to explain what it does not do, and a raw-text
    // match would read that prose as the very read it disclaims.
    const code = maskStringsAndComments(source);
    assert.ok(!/process\s*\.\s*env/.test(code), 'no raw process.env read — flag-lint would refuse one');
    assert.ok(!/\bsetInterval\b|\bsetTimeout\b/.test(code), 'no timer — stabilization-lint would refuse one');
  });
});

// ================================================================================================
// The arithmetic: over the cap is the ONLY alarm, and it decides nothing
// ================================================================================================

describe('the boundary: strictly over the cap alarms, and nothing else does', () => {
  const at = (ahead, max) => drift.driftBrake('/nowhere', { validated: 'v', tip: 't', max, landedChain: counts(ahead) });

  test('under the cap and exactly AT it do not alarm; one over does', () => {
    assert.strictEqual(at(3, 10).pause, false, 'under the cap');
    assert.strictEqual(at(3, 10).reason, 'under_cap');
    assert.strictEqual(at(10, 10).pause, false, 'the boundary itself is not over — `>` not `>=`');
    assert.strictEqual(at(10, 10).ahead, 10);
    assert.strictEqual(at(11, 10).pause, true, 'one commit past the cap');
    assert.strictEqual(at(11, 10).reason, 'over_cap');
    assert.deepStrictEqual(
      { ahead: at(11, 10).ahead, max: at(11, 10).max },
      { ahead: 11, max: 10 },
      'and it names both numbers',
    );
  });

  test('an UNMEASURED range is never an alarm (no fence, tip IS the fence, or a counter that throws)', () => {
    const noFence = drift.driftBrake('/nowhere', { validated: null, tip: 't', max: 1 });
    assert.deepStrictEqual({ pause: noFence.pause, ahead: noFence.ahead, reason: noFence.reason },
      { pause: false, ahead: null, reason: 'no_fence' });

    const same = drift.driftBrake('/nowhere', { validated: 'v', tip: 'v', max: 1 });
    assert.strictEqual(same.ahead, null, 'tip === V is a zero-length range nobody needs to count');
    assert.strictEqual(same.pause, false);

    const threw = drift.driftBrake('/nowhere', {
      validated: 'v', tip: 't', max: 1,
      landedChain: () => { throw new Error('git_exit_128: bad object'); },
    });
    assert.strictEqual(threw.ahead, null, 'a range git could not read is null, never 0');
    assert.strictEqual(threw.pause, false, 'and a measurement nobody made is never an alarm');
  });

  test('the cap defaults through the accessor when none is injected', () => {
    withEnv('LAND_MAX_UNVERIFIED', '4', () => {
      assert.strictEqual(drift.driftBrake('/nowhere', { validated: 'v', tip: 't', landedChain: counts(5) }).pause, true);
      assert.strictEqual(drift.driftBrake('/nowhere', { validated: 'v', tip: 't', landedChain: counts(4) }).pause, false);
    });
  });
});

// ================================================================================================
// At the admission entry — a real fence, a real target, real rows
// ================================================================================================

describe('noteAdmissionDrift on a scratch repository', () => {
  test('over the cap: the draw is ADMITTED exactly as under the cap, and the row + line are recorded', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const config = loadTargetLandingConfig(world.repo);
    const validated = runOk(world.repo, ['rev-parse', 'main']).trim();
    runOk(world.repo, ['update-ref', fence.validatedRef('main'), validated]);
    for (let i = 0; i < 4; i += 1) advanceTarget(world, `drift-${i}.txt`, `${i}\n`, `drift ${i}`);
    const tip = runOk(world.repo, ['rev-parse', 'main']).trim();

    const lines = [];
    const opts = { ctx: { root }, config, workdir: world.repo, deps: { progress: (line) => lines.push(line) }, max: 2 };
    // The alarm returns NOTHING — no caller can branch on it, so the
    // draw proceeds exactly as it would under the cap. That `undefined` IS the removal.
    assert.strictEqual(drift.noteAdmissionDrift(opts), undefined, 'the alarm decides nothing — no gate');
    assert.strictEqual(drift.noteAdmissionDrift(opts), undefined, 'and it decides nothing again on the next draw');

    const rows = driftRows(world);
    assert.strictEqual(rows.length, 1, 'exactly ONE row per V — the admission runs many draws per V');
    assert.strictEqual(rows[0].contract, 2, 'an EVENT row, the contract every metrics event carries');
    assert.strictEqual(rows[0].event, 'drift_brake');
    assert.strictEqual(rows[0].ahead, 4, 'naming `ahead` …');
    assert.strictEqual(rows[0].max, 2, '… and `max`');
    assert.strictEqual(rows[0].validated, validated, 'and the V it alarmed on');
    assert.strictEqual(rows[0].tip, tip);
    assert.strictEqual(rows[0].target, 'main');
    assert.ok(lines.some((line) => /drift alarm: 4 unverified commit/.test(line)), `the reading is printed: ${lines.join(' | ')}`);
  });

  test('under the cap: writes NO row and prints NO line (the absence is the assertion)', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const config = loadTargetLandingConfig(world.repo);
    const validated = runOk(world.repo, ['rev-parse', 'main']).trim();
    runOk(world.repo, ['update-ref', fence.validatedRef('main'), validated]);
    advanceTarget(world, 'one.txt', '1\n', 'one');
    advanceTarget(world, 'two.txt', '2\n', 'two');

    const lines = [];
    const noted = drift.noteAdmissionDrift({ ctx: { root }, config, workdir: world.repo, deps: { progress: (line) => lines.push(line) }, max: 2 });
    assert.strictEqual(noted, undefined, 'two ahead of a cap of two is not over it — and nothing is returned either way');
    assert.deepStrictEqual(driftRows(world), [], 'and NOTHING happens: no row, no line');
    assert.deepStrictEqual(lines, []);
  });

  test('the first advance clears it — derived state, no restart, nothing to clear', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const config = loadTargetLandingConfig(world.repo);
    const validated = runOk(world.repo, ['rev-parse', 'main']).trim();
    runOk(world.repo, ['update-ref', fence.validatedRef('main'), validated]);
    for (let i = 0; i < 3; i += 1) advanceTarget(world, `r-${i}.txt`, `${i}\n`, `r ${i}`);
    const tip = runOk(world.repo, ['rev-parse', 'main']).trim();

    const opts = { ctx: { root }, config, workdir: world.repo, deps: { progress: () => {} }, max: 2 };
    drift.noteAdmissionDrift(opts);
    assert.strictEqual(driftRows(world).length, 1, 'three ahead of a cap of two records the row');

    // A verify advances V to the tip — ONE `update-ref`, no signal, no restart, no state to clear.
    runOk(world.repo, ['update-ref', fence.validatedRef('main'), tip]);
    assert.strictEqual(train.targetRef('main'), 'refs/heads/main', 'the tip is still the branch the alarm measures against');

    drift.noteAdmissionDrift(opts);
    assert.strictEqual(driftRows(world).length, 1, 'the reading cleared on the first advance and wrote no second row');
  });

  test('with LAND_FIRST=0 the alarm is silent — there is no proof chain to bound', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const config = loadTargetLandingConfig(world.repo);
    const validated = runOk(world.repo, ['rev-parse', 'main']).trim();
    runOk(world.repo, ['update-ref', fence.validatedRef('main'), validated]);
    for (let i = 0; i < 5; i += 1) advanceTarget(world, `n-${i}.txt`, `${i}\n`, `n ${i}`);

    const lines = [];
    withEnv('LAND_FIRST', '0', () => drift.noteAdmissionDrift({
      ctx: { root }, config, workdir: world.repo, deps: { progress: (line) => lines.push(line) }, max: 1,
    }));
    assert.deepStrictEqual(driftRows(world), [], 'no row when land-first is off — the bounds do not stack');
    assert.deepStrictEqual(lines, []);

    // The same repository, the same fence, with land-first back on: now it alarms. The ONLY input that
    // changed is the flag, so the case is about the flag and not about the range.
    withEnv('LAND_FIRST', null, () => drift.noteAdmissionDrift({
      ctx: { root }, config, workdir: world.repo, deps: { progress: () => {} }, max: 1,
    }));
    assert.strictEqual(driftRows(world).length, 1, 'the identical range alarms once land-first is on');
  });

  test('a root that cannot be written loses only the evidence, never a decision', () => {
    const world = mkWorld();
    const config = loadTargetLandingConfig(world.repo);
    const validated = runOk(world.repo, ['rev-parse', 'main']).trim();
    runOk(world.repo, ['update-ref', fence.validatedRef('main'), validated]);
    for (let i = 0; i < 3; i += 1) advanceTarget(world, `w-${i}.txt`, `${i}\n`, `w ${i}`);

    // No `ctx` at all: the alarm still records nothing and returns nothing — there is no decision to
    // keep standing, because there is no longer a decision at all.
    assert.strictEqual(drift.noteAdmissionDrift({ config, workdir: world.repo, max: 1 }), undefined);
    // And the row writer itself never throws — the row is evidence, never a decision.
    assert.strictEqual(drift.recordDriftBrake(null, { ahead: 3, max: 1, validated }), null);
    assert.strictEqual(drift.recordDriftBrake(mkRoot(), { ahead: 3, max: 1, validated: null }), null, 'no V, no row');
  });

  test('a STALE stamp does not suppress the row for the current V (self-correcting dedup)', () => {
    const root = mkRoot();
    const current = 'a'.repeat(40);
    const stale = '0123456789abcdef0123456789abcdef01234567';
    // Seed a stamp naming a DIFFERENT (stale) V — the live `.git/landing/drift-brake.json` shape.
    fs.writeFileSync(path.join(root, drift.STAMP_FILE), JSON.stringify({ validated: stale, ahead: 42, max: 200, target: 'main', at: '2026-01-01T00:00:00.000Z' }));
    const row = drift.recordDriftBrake(root, { ahead: 4, max: 2, target: 'main', validated: current, tip: 'tip' });
    assert.ok(row, 'a stamp for another V is no stamp: the row for the V in hand is written');
    assert.strictEqual(row.validated, current);
    // And the stamp now names the V that was recorded, so the SAME V dedups on the next call.
    assert.strictEqual(drift.recordDriftBrake(root, { ahead: 4, max: 2, target: 'main', validated: current, tip: 'tip' }), null);
  });
});

// ================================================================================================
// The over-cap reading is visible in `land status`
// ================================================================================================

describe('land status prints the drift reading when over cap', () => {
  test('over cap prints ahead/max and the short V sha; no reading prints nothing', () => {
    const status = require('../lib/landing/fence-status');
    const over = status.driftAlarmLine({ validated: '0123456789abcdef0123456789abcdef01234567', drift: { ahead: 42, max: 200 } });
    assert.ok(over, 'a range over the cap prints a line');
    assert.match(over, /^drift alarm: 42 unverified commit\(s\) ahead of 0123456789ab \(LAND_MAX_UNVERIFIED=200\)/);
    assert.ok(/admission is not paused/.test(over), 'and it says plainly that nothing is gated');
    assert.strictEqual(status.driftAlarmLine({ validated: 'a', drift: null }), null, 'no reading is silent');
    assert.strictEqual(status.driftAlarmLine({ validated: 'a' }), null, 'a summary without a reading is silent');
    // And it reaches the composed output when the summary carries a reading.
    const lines = status.statusLines({ validated: 'a'.repeat(40), tip: 'b'.repeat(40), behind: 42, drift: { ahead: 42, max: 200 }, open: [] });
    assert.ok(lines.some((line) => line.startsWith('drift alarm: 42 ')), lines.join(' | '));
  });

  test('driftReading walks V..tip once and reports `behind` plus the over-cap reading', () => {
    // Pure, with an injected counter — no repository, one walk. Over the cap the reading is named;
    // under the cap it is null; `behind` is the same number the alarm saw either way.
    const chain = Array.from({ length: 5 }, (_, i) => `s${i}`);
    const overReading = drift.driftReading('/nowhere', { validated: 'v', tip: 't', max: 2, landedChain: () => chain });
    assert.deepStrictEqual(overReading.drift, { ahead: 5, max: 2 });
    assert.strictEqual(overReading.behind, 5);
    const underReading = drift.driftReading('/nowhere', { validated: 'v', tip: 't', max: 9, landedChain: () => chain });
    assert.strictEqual(underReading.drift, null, 'under the cap carries no reading');
    assert.strictEqual(underReading.behind, 5, 'and `behind` is still the one walk’s count');
    // An unmeasured range (V IS the tip) is silent and counts nothing.
    assert.deepStrictEqual(drift.driftReading('/nowhere', { validated: 'v', tip: 'v', max: 1, landedChain: () => [] }), { behind: 0, drift: null });
  });
});

// ================================================================================================
// the call site — merge-first.js is at its 1500-line cap, so the module carries the whole behaviour
// ================================================================================================

describe('the admission call site (the behaviour lives in its own module)', () => {
  test('merge-first only NOTES the drift — an unconditional statement, never a branch on the alarm', () => {
    const source = readLogicalSource(`${CTM_DIR}/lib/landing/merge-first.js`);
    assert.ok(
      source.includes("require('./drift-brake').noteAdmissionDrift({ ctx, config, workdir, deps })"),
      'the one call site, inside the admission path (the inline require is this file’s 1500-line-cap idiom)',
    );
    // The removal, asserted structurally: no `if (...)` may branch on the alarm, and the removed
    // `pauseAdmission` gate must be gone entirely — no off-by-default flag, no dead call site, no
    // shadowed branch (the shape the red brake set).
    assert.ok(
      !/if\s*\(\s*require\(\s*['"]\.\/drift-brake['"]\s*\)\.noteAdmissionDrift/.test(source),
      'the alarm may never be read as a gate — the call is an unconditional statement',
    );
    assert.ok(!source.includes('pauseAdmission'), 'the removed gate is not left behind as a dead call site');
  });

  test('the alarm is the module’s own, and it exports no gate for a caller to branch on', () => {
    assert.strictEqual(typeof drift.noteAdmissionDrift, 'function');
    assert.strictEqual(drift.pauseAdmission, undefined, 'the gate is gone, not merely renamed at the call site');
    assert.strictEqual(typeof drift.driftBrake, 'function');
    assert.strictEqual(typeof drift.recordDriftBrake, 'function');
    assert.strictEqual(drift.STAMP_FILE, 'drift-brake.json', 'the one-row-per-V stamp lives in the landing root');
  });
});
