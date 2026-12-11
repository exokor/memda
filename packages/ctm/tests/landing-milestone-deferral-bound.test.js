'use strict';
// @test-inputs: ../lib/landing/never-block-settle.js ../lib/landing/never-block.js ../lib/landing/fix-request.js ../lib/landing/failure-identity.js
// THE BOUND ON THE UNBOUNDED MILESTONE DEFERRAL.
//
// The load-bearing fact: before the fix the deferral was the ONLY red in the system that was neither
// acted on nor bounded — the hold bound counts only `no_verdict`/`run_unresolved` ("no verdict about
// main"), and a row whose reason was `single_member`, a real verdict, so the run counter
// reset and the bound never fired.
//
// The deferral is bounded by its OWN predicate: N deferrals (`LAND_MILESTONE_DEFER_MAX`, default 3) or T minutes
// (`LAND_MILESTONE_DEFER_MS`, default 1 800 000) for the same (target, identity set), whichever comes
// first. On breach the REAL decision executes, so the row carries the resolved action rather than a
// deferral — and the counter is derived from the DURABLE rows, so a fresh process bounds a run it did
// not start.
//
// REBASE: this file's fixture used to be a QUARANTINABLE red — two members, neither
// touching the failing files — because a quarantine decision was the only red the deferral withheld. The
// ruling (a quarantine is append-only and main-safe by construction, so the deferral NEVER
// suppresses it; `never-block-settle.js` step 6, `deferredThisRed`) removed that: a quarantinable red now
// executes on the FIRST call and would never defer at all. The fixture is therefore a
// `revert`/`single_member` red — ONE member, which step 2 always names as the red's offender — the
// canonical DEFERRABLE action and exactly the red the deferral exists to withhold. Every bound case keeps
// its semantics; only the action under test changed.
//
// Every decision here is a REAL `never-block-settle.settle` call against a scratch repository; only the
// metrics reader (an existing injection point) and the executors are stubbed, so the counting, the reset
// and the crossing are the production code path.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');

const never = require('../lib/landing/never-block');
const neverBlockSettle = require('../lib/landing/never-block-settle');
const fixRequest = require('../lib/landing/fix-request');
const failureIdentity = require('../lib/landing/failure-identity');
const { projectDirs } = require('../../../tools/lib-repo-layout');

// Every project directory below comes from the tree's own layout table (`tools/lib-repo-layout.js`), so no
// directory name is ever spelled in this file (`tools/layout-literal-lint.js` fails a test that does).
const DIRS = projectDirs();
const CTM_DIR = DIRS.ctm;

const {
  mkWorld, commitFile, landingDir, metricLines, cleanup, killChildren,
} = require('./helpers/landing-world').createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// A fixed clock, one second past the second verdict in the sequence this fixture replays.
const CLOCK = Date.parse('2026-11-20T13:22:47Z');
const MILESTONE = Object.freeze({ steps: 1, of: 17, files: 1028 });

const IDENTITY_FILES = Object.freeze([
  `${DIRS['create-memda']}/tests/egress-launch-env.test.js`,
  `${CTM_DIR}/tests/program-lane-pin.test.js`,
]);

function incidentLog() {
  return [
    '[test-gate] >>> create-memda-selected',
    `[test-suite] FAILED (${IDENTITY_FILES.length} file(s)):`,
    ...IDENTITY_FILES.map((file) => `  - ${file}: the milestone-deferred case`),
  ].join('\n');
}

// ONE member, so `decide` answers `revert`/`single_member` — the queue's most destructive automatic
// action, and the one the deferral exists to withhold on a red that may already be historical (step 2
// names a lone member as the red's offender whatever the paths say). That is what makes the escalation
// observable: the real executor runs only when the escalation fires. The fixture is deliberately NOT quarantinable
// any more (a quarantinable red executes on the first call, so it could never seed a deferral).
function boundCase() {
  const world = mkWorld();
  const tip = commitFile(world.repo, `${CTM_DIR}/tests/filler-0.test.js`, 'run 0\n', 'member 0');
  const logText = incidentLog();
  const { identities } = failureIdentity.identitiesFromLog(logText);
  const calls = { quarantine: 0, buildRevert: 0, enqueueRevert: 0, record: 0 };
  const deps = {
    nowMs: CLOCK,
    // Never reached by this fixture (the red is a revert red). Kept as a TRIPWIRE: a fixture that drifted
    // back to a quarantinable red would move `calls.quarantine` off 0 and fail the `deepStrictEqual`
    // counters below, instead of silently changing what is under test.
    quarantine: async () => { calls.quarantine += 1; return { jobId: 'job-quarantine' }; },
    buildRevert: async () => { calls.buildRevert += 1; return { ok: true, commit: 'a'.repeat(40), ref: 'refs/heads/land-revert/job-0' }; },
    enqueueRevert: () => { calls.enqueueRevert += 1; return { id: 'job-revert' }; },
    recordVerdict: () => { calls.record += 1; },
  };
  const args = {
    ctx: { root: landingDir(world), cwd: world.repo },
    due: {
      target: 'main', tip, base: world.base, config: { regenerate: [] }, milestone: MILESTONE,
    },
    logText,
    base: world.base,
    members: [{ id: 'job-0', jobId: 'job-0', tip, job: { id: 'job-0' } }],
    diagnosis: { identities, triaged: { skipped: null } },
    jobId: 'verify-main-defer-bound',
    row: (entry) => entry,
    deps,
  };
  return { world, args, calls };
}

// ONE genuine deferral through the production path, then its durable row — the seeds below are that row
// repeated with older `at` values, so what is being counted is exactly what the writer writes.
async function seedFromRealDeferral(world, args, count, { ageMs = 60000 } = {}) {
  const first = await neverBlockSettle.settle(args);
  assert.strictEqual(first.action, 'revert', 'the seeded run must be a real deferral (the DECIDED action)');
  assert.strictEqual(first.decision, 'single_member', 'the deferral reports `decide`\'s own reason');
  assert.strictEqual(first.job, null, 'a deferral enqueues no job');
  assert.ok(first.fixRequest, 'the deferral writes its record');
  const rows = metricLines(world).filter((line) => line.event === 'never_block');
  assert.strictEqual(rows.length, 1, JSON.stringify(rows));
  const [row] = rows;
  assert.strictEqual(row.deferred, true);
  assert.strictEqual(row.deferrals, 1);
  assert.ok(Array.isArray(row.identities) && row.identities.length === 2, `row identities: ${JSON.stringify(row.identities)}`);
  // Oldest first, all in the past, one `ageMs` apart: the run's age is what the TIME arm reads.
  return Array.from({ length: count }, (_, index) => ({
    ...row,
    at: new Date(CLOCK - (count - index) * ageMs).toISOString(),
  }));
}

// Run `settle` with the metrics reader pinned to `rows` — the production counter, an injected store.
function runWithRows(args, rows, over = {}) {
  return neverBlockSettle.settle({
    ...args,
    deps: { ...args.deps, readMetricRows: async () => rows.slice(), ...over },
  });
}

// ---------------------------------------------------------------------------------------------
// The bound itself
// ---------------------------------------------------------------------------------------------

describe('the deferred run is bounded, and the breach executes the real decision', () => {
  test('N seeded deferrals → the next one dispatches executeDecision (revert), not a deferral', async () => {
    const { world, args, calls } = boundCase();
    const n = never.deferralBoundN();
    const rows = await seedFromRealDeferral(world, args, n);

    const result = await runWithRows(args, rows);

    // The real decision ran: `executeDecision` reached the revert pair...
    assert.strictEqual(calls.buildRevert, 1, 'the breach dispatches the resolved action');
    assert.strictEqual(calls.enqueueRevert, 1, 'and enqueues its job');
    assert.strictEqual(calls.quarantine, 0, 'a revert red never reaches the quarantine executor');
    assert.strictEqual(result.action, 'revert');
    assert.strictEqual(result.decision, 'reverted');
    assert.strictEqual(result.job, 'job-revert');
    // ...and the run counts against the rolling caps like any other action on main.
    const written = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(written.length, 2, JSON.stringify(written));
    const [last] = written.slice(-1);
    assert.strictEqual(last.action, 'revert');
    assert.strictEqual(last.reason, 'reverted');
    assert.strictEqual(last.deferred, undefined, 'a breach is NOT a deferral — the row says so');
    assert.strictEqual(last.deferrals, undefined);
  });

  test('the Nth deferral is the one that fires — the earlier seeded deferrals still defer', async () => {
    const { world, args, calls } = boundCase();
    const n = never.deferralBoundN();
    const rows = await seedFromRealDeferral(world, args, n - 1);

    const result = await runWithRows(args, rows);
    assert.strictEqual(calls.buildRevert, 1, 'the Nth deferral (priorRun + 1 === N) escalates');
    assert.strictEqual(result.decision, 'reverted');
  });

  test('below the bound nothing escalates — the run defers and stays bounded', async () => {
    const { world, args, calls } = boundCase();
    const n = never.deferralBoundN();
    const rows = await seedFromRealDeferral(world, args, n - 2);

    const result = await runWithRows(args, rows);
    assert.deepStrictEqual(calls, { quarantine: 0, buildRevert: 0, enqueueRevert: 0, record: 0 });
    assert.strictEqual(result.action, 'revert', 'the DECIDED action is still reported');
    assert.strictEqual(result.decision, 'single_member');
    assert.strictEqual(result.job, null, 'a deferral enqueues no job');
    assert.ok(result.fixRequest, 'and it still writes its record');
    const [last] = metricLines(world).filter((line) => line.event === 'never_block').slice(-1);
    assert.strictEqual(last.deferred, true);
    assert.strictEqual(last.deferrals, n - 1);
  });

  test('the TIME arm — one row older than LAND_MILESTONE_DEFER_MS escalates on its own', async () => {
    const { world, args, calls } = boundCase();
    const rows = await seedFromRealDeferral(world, args, 1, { ageMs: never.deferralBoundMs() + 1000 });

    const result = await runWithRows(args, rows);
    assert.strictEqual(calls.buildRevert, 1, 'the run is old enough to escalate whatever its count');
    assert.strictEqual(result.decision, 'reverted');
    const [last] = metricLines(world).filter((line) => line.event === 'never_block').slice(-1);
    assert.strictEqual(last.deferred, undefined);
  });

  test('a YOUNG single row does not — the time arm is a bound, not a tripwire', async () => {
    const { world, args, calls } = boundCase();
    const rows = await seedFromRealDeferral(world, args, 1, { ageMs: 1000 });

    const result = await runWithRows(args, rows);
    assert.strictEqual(calls.buildRevert, 0, 'too young to escalate — the revert never runs');
    assert.strictEqual(result.decision, 'single_member', 'the DECIDED action is reported, not executed');
    const [last] = metricLines(world).filter((line) => line.event === 'never_block').slice(-1);
    assert.strictEqual(last.deferred, true);
    assert.strictEqual(last.deferrals, 2, 'the prior row counts toward the run');
    assert.strictEqual(last.deferralMs, 1000, 'the row carries the run age');
  });

  test('LAND_MILESTONE_DEFER=0 restores today\'s behaviour — defer for ever, escalate never', async () => {
    const prior = process.env.LAND_MILESTONE_DEFER;
    process.env.LAND_MILESTONE_DEFER = '0';
    try {
      const { world, args, calls } = boundCase();
      const rows = await seedFromRealDeferral(world, args, never.deferralBoundN() + 3, {
        ageMs: never.deferralBoundMs() * 10,
      });

      const result = await runWithRows(args, rows);
      assert.deepStrictEqual(calls, { quarantine: 0, buildRevert: 0, enqueueRevert: 0, record: 0 });
      assert.strictEqual(result.action, 'revert', 'the DECIDED action is reported, never executed');
      assert.strictEqual(result.job, null);
      const [last] = metricLines(world).filter((line) => line.event === 'never_block').slice(-1);
      assert.strictEqual(last.deferred, true);
      assert.strictEqual(never.deferralBoundEnabled(), false);
    } finally {
      if (prior === undefined) delete process.env.LAND_MILESTONE_DEFER;
      else process.env.LAND_MILESTONE_DEFER = prior;
    }
    assert.strictEqual(never.deferralBoundEnabled(), true, 'the switch is read per call, never cached');
  });
});

// ---------------------------------------------------------------------------------------------
// The counter is durable, per (target, identity set)
// ---------------------------------------------------------------------------------------------

describe('the counter is derived from durable rows, per identity set', () => {
  test('a FRESH module instance bounds an in-progress run (no in-memory state)', async () => {
    const { world, args, calls } = boundCase();
    const n = never.deferralBoundN();
    const rows = await seedFromRealDeferral(world, args, n);

    // Re-instantiate BOTH modules: the rows are the only state carried across.
    delete require.cache[require.resolve('../lib/landing/never-block-settle')];
    delete require.cache[require.resolve('../lib/landing/never-block')];
    // eslint-disable-next-line global-require
    const freshSettle = require('../lib/landing/never-block-settle').settle;
    assert.notStrictEqual(freshSettle, neverBlockSettle.settle, 'the module really was re-constructed');

    const result = await freshSettle({
      ...args,
      deps: { ...args.deps, readMetricRows: async () => rows.slice() },
    });
    assert.strictEqual(calls.buildRevert, 1, 'a fresh process still bounds the run it did not start');
    assert.strictEqual(result.decision, 'reverted');
  });

  test('a DIFFERENT identity set resets the count', async () => {
    const { world, args, calls } = boundCase();
    const n = never.deferralBoundN();
    const seeded = await seedFromRealDeferral(world, args, n);
    // The same target, the same count — but the walk is about a DIFFERENT red.
    const rows = seeded.map((row) => ({ ...row, identities: [...row.identities, 'test\u0000\u0000tests/other.test.js'] }));

    assert.deepStrictEqual(never.deferralRunLength(rows, { target: 'main', identities: seeded[0].identities, now: CLOCK }), { count: 0, sinceMs: null });

    const result = await runWithRows(args, rows);
    assert.strictEqual(calls.buildRevert, 0, 'another red\'s run never bounds this one');
    assert.strictEqual(result.decision, 'single_member', 'this red still defers — it is a different run');
    const [last] = metricLines(world).filter((line) => line.event === 'never_block').slice(-1);
    assert.strictEqual(last.deferred, true);
    assert.strictEqual(last.deferrals, 1, 'the run starts over');
  });

  test('a NON-deferred row in the middle stops the run (a real verdict is not a deferral)', async () => {
    const { world, args, calls } = boundCase();
    const n = never.deferralBoundN();
    const seeded = await seedFromRealDeferral(world, args, n);
    const rows = [...seeded, { ...seeded[0], deferred: false, reason: 'main_red', at: new Date(CLOCK - 500).toISOString() }];

    const result = await runWithRows(args, rows);
    assert.strictEqual(calls.buildRevert, 0, 'the verdict row resets the run');
    assert.strictEqual(result.decision, 'single_member');
  });
});

// ---------------------------------------------------------------------------------------------
// the pure half — the counter, the crossing and the two switches
// ---------------------------------------------------------------------------------------------

describe('the pure counter, the crossing and the switches', () => {
  test('both bounds are ON in source, default to 3 / 30 min, and are overridable', () => {
    assert.strictEqual(never.DEFERRAL_BOUND_DEFAULT, 3);
    assert.strictEqual(never.DEFERRAL_BOUND_MS_DEFAULT, 1800000);
    assert.strictEqual(never.deferralBoundN({}), 3);
    assert.strictEqual(never.deferralBoundMs({}), 1800000);
    assert.strictEqual(never.deferralBoundN({ LAND_MILESTONE_DEFER_MAX: '5' }), 5);
    assert.strictEqual(never.deferralBoundMs({ LAND_MILESTONE_DEFER_MS: '900000' }), 900000);
    // A bound is a safety net: a value the parser cannot read as a positive count falls back.
    for (const bad of ['0', '-2', '', 'abc', undefined]) {
      assert.strictEqual(never.deferralBoundN({ LAND_MILESTONE_DEFER_MAX: bad }), 3, `value ${JSON.stringify(bad)}`);
      assert.strictEqual(never.deferralBoundMs({ LAND_MILESTONE_DEFER_MS: bad }), 1800000, `value ${JSON.stringify(bad)}`);
    }
    assert.strictEqual(never.deferralBoundEnabled(), true);
  });

  test('anti-goal: UNRESOLVED_REASONS is NOT widened for the deferral', () => {
    assert.deepStrictEqual(never.UNRESOLVED_REASONS, ['no_verdict', 'run_unresolved']);
    assert.strictEqual(never.isUnresolvedReason('milestone_deferred'), false);
    assert.strictEqual(never.isUnresolvedReason('single_member'), false);
  });

  test('deferralBoundCrossed implements both arms, and an absent run is never "infinitely old"', () => {
    assert.strictEqual(never.deferralBoundCrossed({ count: 3, sinceMs: CLOCK }, { n: 3, ms: 1800000 }, CLOCK), true);
    assert.strictEqual(never.deferralBoundCrossed({ count: 2, sinceMs: CLOCK }, { n: 3, ms: 1800000 }, CLOCK), false);
    assert.strictEqual(never.deferralBoundCrossed({ count: 1, sinceMs: CLOCK - 1800000 }, { n: 3, ms: 1800000 }, CLOCK), true);
    assert.strictEqual(never.deferralBoundCrossed({ count: 1, sinceMs: CLOCK - 1799999 }, { n: 3, ms: 1800000 }, CLOCK), false);
    // An empty run (`sinceMs: null`) has no age, so the time arm cannot fire on it.
    assert.strictEqual(never.deferralBoundCrossed({ count: 0, sinceMs: null }, { n: 3, ms: 1800000 }, CLOCK), false);
    // A non-positive bound disables its own arm rather than firing at once.
    assert.strictEqual(never.deferralBoundCrossed({ count: 9, sinceMs: CLOCK }, { n: 0, ms: 0 }, CLOCK), false);
  });

  test('deferralRunLength counts the trailing run of the SAME identity set, per target', () => {
    const keys = ['test\u0000\u0000a.test.js', 'test\u0000\u0000b.test.js'];
    const row = (index, over = {}) => ({
      event: 'never_block', target: 'main', deferred: true, identities: keys,
      at: new Date(CLOCK - (10 - index) * 1000).toISOString(), ...over,
    });
    const rows = [
      row(0),                                    // a deferral of this red
      row(1, { target: 'release' }),              // another target shares no counter
      row(2, { identities: ['test\u0000\u0000c.test.js'] }), // a different red from here on
      row(3),                                     // back to our red — the run starts over
      row(4),
    ];
    assert.deepStrictEqual(never.deferralRunLength(rows, { target: 'main', identities: keys }), { count: 2, sinceMs: CLOCK - 7000 });
    assert.deepStrictEqual(never.deferralRunLength(rows, { target: 'other', identities: keys }), { count: 0, sinceMs: null });
    // An undatable row cannot be placed in order, so it never extends a run.
    assert.deepStrictEqual(
      never.deferralRunLength([row(0, { at: 'not-a-date' })], { target: 'main', identities: keys }),
      { count: 0, sinceMs: null },
    );
    // A row dated in the future is not part of a run either.
    assert.deepStrictEqual(
      never.deferralRunLength([row(0, { at: new Date(CLOCK + 1000).toISOString() })], { target: 'main', identities: keys, now: CLOCK }),
      { count: 0, sinceMs: null },
    );
    // A red that names NO identity has no identity set to match.
    assert.deepStrictEqual(never.deferralRunLength(rows, { target: 'main', identities: [] }), { count: 0, sinceMs: null });
  });

  test('the record the deferral writes is a main_red/milestone_deferred, never a code_red', async () => {
    const { world, args } = boundCase();
    await neverBlockSettle.settle(args);
    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.deepStrictEqual(requests.map((request) => [request.kind, request.reason]), [['main_red', 'milestone_deferred']]);
  });
});
