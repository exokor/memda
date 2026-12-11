'use strict';
// @test-inputs: ../lib/landing/never-block.js ../lib/landing/never-block-settle.js ../lib/landing/failure-identity.js ../lib/landing/triage.js ../lib/landing/train-log-parser.js fixtures/landing/verify-no-verdict.log.txt
// THE BOUND ON THE UNBOUNDED HOLD.
//
// The `never_block` row carries the triage SKIP CAUSE, asserted against a cause the REAL
//          producer (`triage.triageFailures`) mints, never a string this test re-spells.
// N consecutive `no_verdict` / `run_unresolved` outcomes on the SAME target raise exactly ONE
//          attention and ONE push: 5 in a row cross once; a real verdict in the middle resets the
//          run in BOTH directions; a different target does not share the counter.
// The bounded hold still does not revert, quarantine or fix-forward: the `action` is still
//          `hold`, driven through the REAL `decide()` via `settle`.
//
// Every decision is a REAL `neverBlockSettle.settle` call; only the metrics reader (an existing
// injection point) and the two bound writers are stubbed, so the counting, the reset and the crossing
// are the production code path.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const never = require('../lib/landing/never-block');
const neverBlockSettle = require('../lib/landing/never-block-settle');
const failureIdentity = require('../lib/landing/failure-identity');
const triage = require('../lib/landing/triage');
const fixRequest = require('../lib/landing/fix-request');
const { projectDirs } = require('../../../tools/lib-repo-layout');

// Every project directory below comes from the tree's own layout table (`tools/lib-repo-layout.js`), so no
// directory name is ever spelled in this file (`tools/layout-literal-lint.js` fails a test that does).
const CTM_DIR = projectDirs().ctm;

const {
  mkWorld, commitFile, landingDir, metricLines, cleanup, killChildren,
} = require('./helpers/landing-world').createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// The captured no-verdict transcript: no identity, no `[test-gate] >>>` phase header — exactly step 0's
// case, and the one `decide` answers `hold`/`no_verdict` for.
const NO_VERDICT_FIXTURE = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'landing', 'verify-no-verdict.log.txt'), 'utf8',
);

// A gate transcript that RAN a phase and named NO failing file: the shape the probe found for 20 of
// the 34 `run_unresolved` rows. `sawGatePhase` is true, so `decide` does not take step 0's hold and the
// skipped triage surfaces as `run_unresolved`.
const GATELESS_PHASE_LOG = [
  '[test-gate] >>> ctm-unit',
  '# the phase ran and its transcript named no failing file',
].join('\n');

const CLOCK = Date.parse('2026-11-14T12:00:00Z');

// One `never_block` row as the metrics writer spells it, for the injected reader to return. `at` walks
// forward a second per outcome so the counter's ordering is unambiguous.
function rowAt(index, { target = 'main', reason = 'no_verdict', action = 'hold' } = {}) {
  return {
    event: 'never_block',
    target,
    action,
    reason,
    at: new Date(CLOCK - 3600000 + index * 1000).toISOString(),
  };
}

// The two bound writers, as counters — "exactly one attention, one push" is a count, not a flag.
function writers() {
  const attentions = [];
  const pushes = [];
  return {
    attentions,
    pushes,
    deps: {
      raiseAttention: (record) => { attentions.push(record); return `attention-${attentions.length}`; },
      notifyHold: (record) => { pushes.push(record); },
    },
  };
}

function settleArgs(world, tip, over = {}) {
  return {
    ctx: { root: landingDir(world), cwd: world.repo },
    due: { target: 'main', tip, base: world.base, config: { regenerate: [] } },
    logText: NO_VERDICT_FIXTURE,
    base: world.base,
    members: [{ id: 'job-0', jobId: 'job-0', tip, job: { id: 'job-0' } }],
    diagnosis: { identities: [], triaged: { skipped: null } },
    jobId: `verify-main-${tip.slice(0, 12)}`,
    // Under the new resolver a `hold` is permitted ONLY while an automatic action is
    // in flight, so the transient-hold regime is what this file's bound tests exercise — `actionInFlight:
    // true` is the honest input for a run whose outcome is a hold, and it is the only input that permits
    // one. The `code_red`/`run_unresolved` cases below do not depend on it (a code red is not a hold); the
    // `no_verdict` ones do.
    actionInFlight: true,
    row: (entry) => entry,
    ...over,
  };
}

// ---------------------------------------------------------------------------------------------
// The row carries the triage skip cause
// ---------------------------------------------------------------------------------------------

describe('the never_block row carries the triage skip cause', () => {
  test('a real "named no test file" skip from triage.triageFailures rides on the fix_forward row (a units-less red is never a code_red)', async () => {
    const world = mkWorld();
    const tip = commitFile(world.repo, `${CTM_DIR}/tests/filler.test.js`, 'x\n', 'member 0');

    // The REAL producer, not a re-spelled literal: this is the `skipped` value `triage.js` mints for a
    // gate log that named no failing file.
    const record = await triage.triageFailures({
      workdir: world.repo,
      base: world.base,
      root: landingDir(world),
      jobId: 'verify-main-skip',
      logText: GATELESS_PHASE_LOG,
      config: { triage: { maxFiles: 8 } },
    });
    assert.strictEqual(record.skipped, 'the gate log named no test file');

    const result = await neverBlockSettle.settle(settleArgs(world, tip, {
      logText: GATELESS_PHASE_LOG,
      diagnosis: { identities: [], triaged: record },
      deps: { nowMs: CLOCK, recordVerdict: () => null },
    }));

    // CHANGED THIS EXPECTATION — do not read it as a test weakened to pass. This red names
    // NO test file (`diagnosis.identities` is empty and the gate log names nothing), and the rule is exactly
    // "a `code_red` request with zero test-file units is a bug, not an escalation", so the resolver no
    // longer answers `code_red` for it: `decide()` degrades the shape to `fix_forward`, and the fix names
    // the degradation `main_red_no_units` (the writer refuses the file-less `code_red` outright — see
    // landing-fix-request.test.js). The property this test exists for — the triage skip CAUSE
    // rides on the row, which is what nobody could read before — is unchanged and asserted below.
    assert.strictEqual(result.action, 'fix_forward');
    assert.strictEqual(result.decision, 'main_red_no_units');
    // ...and the CAUSE is now on the row, which is what nobody could read before.
    assert.strictEqual(result.skipped, record.skipped);

    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].reason, 'main_red_no_units');
    assert.strictEqual(rows[0].skipped, 'the gate log named no test file');
  });

  test('the cause is carried on a hold row too, and is null when triage reached a verdict', async () => {
    const world = mkWorld();
    const tip = commitFile(world.repo, `${CTM_DIR}/tests/filler.test.js`, 'x\n', 'member 0');
    const result = await neverBlockSettle.settle(settleArgs(world, tip, {
      diagnosis: { identities: [], triaged: { skipped: null } },
      deps: { nowMs: CLOCK, recordVerdict: () => null },
    }));
    assert.strictEqual(result.action, 'hold');
    assert.strictEqual(result.skipped, null);
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.ok(Object.prototype.hasOwnProperty.call(rows[0], 'skipped'), JSON.stringify(rows[0]));
    assert.strictEqual(rows[0].skipped, null);
  });
});

// ---------------------------------------------------------------------------------------------
// N consecutive outcomes, one attention and one push
// ---------------------------------------------------------------------------------------------

describe('the bound on the unbounded hold', () => {
  test('5 consecutive no_verdict outcomes on one target → exactly ONE attention and ONE push', async () => {
    const world = mkWorld();
    const tip = commitFile(world.repo, `${CTM_DIR}/tests/filler.test.js`, 'x\n', 'member 0');
    const { attentions, pushes, deps } = writers();

    const rows = [];
    for (let index = 0; index < 5; index += 1) {
      const result = await neverBlockSettle.settle(settleArgs(world, tip, {
        deps: {
          ...deps, nowMs: CLOCK, recordVerdict: () => null, readMetricRows: async () => rows.slice(),
        },
      }));
      // The bound changes notification and re-attempt policy, never the action.
      assert.strictEqual(result.action, 'hold', `run ${index + 1} must still hold`);
      assert.strictEqual(result.decision, 'no_verdict');
      rows.push(rowAt(index, { reason: result.decision, action: result.action }));
    }

    assert.strictEqual(attentions.length, 1, `expected exactly one attention, got ${attentions.length}`);
    assert.strictEqual(pushes.length, 1, `expected exactly one push, got ${pushes.length}`);
    // The crossing is the N-th outcome (N = 3 in source), and it is the ONLY one that raises.
    assert.strictEqual(attentions[0].run, never.HOLD_BOUND_DEFAULT);
    assert.strictEqual(attentions[0].n, never.HOLD_BOUND_DEFAULT);
    assert.strictEqual(attentions[0].reason, 'no_verdict');
    assert.strictEqual(attentions[0].target, 'main');
  });

  test('a real verdict in the middle resets the run — asserted in both directions', async () => {
    const world = mkWorld();
    const tip = commitFile(world.repo, `${CTM_DIR}/tests/filler.test.js`, 'x\n', 'member 0');
    const { attentions, pushes, deps } = writers();

    const rows = [];
    // U U V U U U — two unresolved, a real verdict, then three more.
    const plan = ['unresolved', 'unresolved', 'verdict', 'unresolved', 'unresolved', 'unresolved'];
    for (let index = 0; index < plan.length; index += 1) {
      const isVerdict = plan[index] === 'verdict';
      // A NON-TIP milestone red is a real verdict this code path already mints (`milestone_red`), and it
      // takes no side effect on main — so it is the honest "main was judged" reset. With an action in
      // flight (this file's shared input) the milestone branch keeps `hold`/`milestone_red`; the ROW is
      // marked `deferred: true`, which `unresolvedRunLength` ignores because it only counts the two
      // unresolved reasons.
      const result = await neverBlockSettle.settle(settleArgs(world, tip, {
        due: {
          target: 'main',
          tip,
          base: world.base,
          config: { regenerate: [] },
          ...(isVerdict ? { milestone: { steps: 1, of: 3 } } : {}),
        },
        deps: {
          ...deps, nowMs: CLOCK, recordVerdict: () => null, readMetricRows: async () => rows.slice(),
        },
      }));
      assert.strictEqual(result.action, 'hold');
      if (isVerdict) assert.strictEqual(result.decision, 'milestone_red');
      else assert.strictEqual(result.decision, 'no_verdict');
      rows.push(rowAt(index, { reason: result.decision, action: result.action }));
    }

    // The first two did not cross; the verdict reset the run; the last three crossed exactly once.
    assert.strictEqual(attentions.length, 1, `expected exactly one attention, got ${attentions.length}`);
    assert.strictEqual(pushes.length, 1, `expected exactly one push, got ${pushes.length}`);
    assert.strictEqual(attentions[0].run, never.HOLD_BOUND_DEFAULT);

    // ...and the run a verdict reset really did start over, off the pure counter.
    assert.strictEqual(never.unresolvedRunLength(rows.slice(0, 2), { target: 'main' }), 2);
    assert.strictEqual(never.unresolvedRunLength(rows.slice(0, 3), { target: 'main' }), 0);
    assert.strictEqual(never.unresolvedRunLength(rows.slice(0, 6), { target: 'main' }), 3);
  });

  test('a different target does not share the counter', async () => {
    const world = mkWorld();
    const tip = commitFile(world.repo, `${CTM_DIR}/tests/filler.test.js`, 'x\n', 'member 0');
    const { attentions, pushes, deps } = writers();

    // Three unresolved rows that belong to ANOTHER target, then three outcomes on `main`.
    const rows = [
      rowAt(0, { target: 'release' }), rowAt(1, { target: 'release' }), rowAt(2, { target: 'release' }),
    ];
    assert.strictEqual(never.unresolvedRunLength(rows, { target: 'release' }), 3);
    assert.strictEqual(never.unresolvedRunLength(rows, { target: 'main' }), 0);

    for (let index = 0; index < 3; index += 1) {
      const result = await neverBlockSettle.settle(settleArgs(world, tip, {
        deps: {
          ...deps, nowMs: CLOCK, recordVerdict: () => null, readMetricRows: async () => rows.slice(),
        },
      }));
      rows.push(rowAt(3 + index, { reason: result.decision, action: result.action }));
    }
    // The other target's three rows never counted toward `main`'s run, so `main` crosses on its own 3rd.
    assert.strictEqual(attentions.length, 1, `expected exactly one attention, got ${attentions.length}`);
    assert.strictEqual(pushes.length, 1);
    assert.strictEqual(attentions[0].target, 'main');
  });

  test('no_verdict and run_unresolved are ONE run — both reasons are counted together', async () => {
    const world = mkWorld();
    const tip = commitFile(world.repo, `${CTM_DIR}/tests/filler.test.js`, 'x\n', 'member 0');
    const { attentions, pushes, deps } = writers();

    // Two outcomes of DIFFERENT unresolved reasons, then a third — the run is 3, not 1.
    const rows = [
      rowAt(0, { reason: 'run_unresolved', action: 'code_red' }),
      rowAt(1, { reason: 'no_verdict', action: 'hold' }),
    ];
    const result = await neverBlockSettle.settle(settleArgs(world, tip, {
      deps: { ...deps, nowMs: CLOCK, recordVerdict: () => null, readMetricRows: async () => rows.slice() },
    }));
    assert.strictEqual(result.decision, 'no_verdict');
    assert.strictEqual(attentions.length, 1, `expected exactly one attention, got ${attentions.length}`);
    assert.strictEqual(pushes.length, 1);
    assert.strictEqual(attentions[0].run, 3);
  });

  test('the row records the run and the bound only for the outcomes the bound counts', async () => {
    const world = mkWorld();
    const tip = commitFile(world.repo, `${CTM_DIR}/tests/filler.test.js`, 'x\n', 'member 0');
    const { deps } = writers();
    const rows = [rowAt(0), rowAt(1)];
    const result = await neverBlockSettle.settle(settleArgs(world, tip, {
      deps: { ...deps, nowMs: CLOCK, recordVerdict: () => null, readMetricRows: async () => rows.slice() },
    }));
    assert.strictEqual(result.holdRun, 3);
    assert.strictEqual(result.holdBound.n, never.HOLD_BOUND_DEFAULT);
    assert.strictEqual(result.holdBound.run, 3);
    assert.strictEqual(result.holdBound.attention, 'attention-1');
    const written = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(written[0].holdRun, 3);
    assert.deepStrictEqual(written[0].holdBound, { n: 3, run: 3, attention: 'attention-1' });
  });
});

// ---------------------------------------------------------------------------------------------
// The bounded hold is still a hold
// ---------------------------------------------------------------------------------------------

describe('the bounded hold still does not revert, quarantine or fix-forward', () => {
  test('crossing the bound leaves the action `hold` and schedules no automatic action', async () => {
    const world = mkWorld();
    const tip = commitFile(world.repo, `${CTM_DIR}/tests/filler.test.js`, 'x\n', 'member 0');
    const { attentions, pushes, deps } = writers();
    const called = { revert: 0, quarantine: 0, regenerate: 0 };

    const rows = [rowAt(0), rowAt(1)];
    const result = await neverBlockSettle.settle(settleArgs(world, tip, {
      deps: {
        ...deps,
        nowMs: CLOCK,
        readMetricRows: async () => rows.slice(),
        // Every automatic executor is wired to REFUSE: a bounded hold must never reach one.
        buildRevert: async () => { called.revert += 1; return { ok: false }; },
        enqueueRevert: () => { called.revert += 1; return null; },
        quarantine: async () => { called.quarantine += 1; return null; },
        regenerate: async () => { called.regenerate += 1; return null; },
        recordVerdict: () => { throw new Error('a hold records no verdict'); },
      },
    }));

    assert.strictEqual(result.action, 'hold', 'the bound must not turn a hold into an action');
    assert.strictEqual(result.decision, 'no_verdict');
    assert.strictEqual(result.fixRequest, null, 'a hold writes no fix request of its own');
    assert.strictEqual(attentions.length, 1);
    assert.strictEqual(pushes.length, 1);
    assert.deepStrictEqual(called, { revert: 0, quarantine: 0, regenerate: 0 });

    // Nothing was scheduled on main: the only request any of this could write is the bound's own
    // `code_red` attention, never a quarantine or a fix-forward.
    const requests = await fixRequest.readFixRequests(landingDir(world));
    const scheduled = requests.filter((request) => request.kind !== 'code_red');
    assert.deepStrictEqual(scheduled, [], JSON.stringify(requests));
  });
});

// ---------------------------------------------------------------------------------------------
// the pure half — the counter, the crossing and the switch
// ---------------------------------------------------------------------------------------------

describe('the pure counter, the crossing and the switch', () => {
  test('the bound is ON in source and defaults to 3, overridable through the sanctioned accessor', () => {
    assert.strictEqual(never.HOLD_BOUND_DEFAULT, 3);
    assert.strictEqual(never.holdBoundN({}), 3);
    assert.strictEqual(never.holdBoundN({ LAND_NEVER_BLOCK_BOUND_N: '5' }), 5);
    // A bound is a safety net: a value the parser cannot read as a positive count falls back.
    for (const bad of ['0', '-2', '', 'abc', undefined]) {
      assert.strictEqual(never.holdBoundN({ LAND_NEVER_BLOCK_BOUND_N: bad }), 3, `value ${JSON.stringify(bad)}`);
    }
    assert.strictEqual(never.holdBoundEnabled(), true);
  });

  test('unresolvedRunLength counts only the trailing run of the two reasons, per target', () => {
    const rows = [
      { event: 'never_block', target: 'main', reason: 'run_unresolved', at: new Date(CLOCK - 4000).toISOString() },
      { event: 'never_block', target: 'main', reason: 'no_verdict', at: new Date(CLOCK - 3000).toISOString() },
      { event: 'never_block', target: 'main', reason: 'main_red', at: new Date(CLOCK - 2000).toISOString() },
      { event: 'never_block', target: 'main', reason: 'run_unresolved', at: new Date(CLOCK - 1000).toISOString() },
      { event: 'never_block', target: 'other', reason: 'no_verdict', at: new Date(CLOCK - 500).toISOString() },
      { event: 'verify_culprit', target: 'main', reason: 'no_verdict', at: new Date(CLOCK).toISOString() },
    ];
    assert.strictEqual(never.unresolvedRunLength(rows, { target: 'main' }), 1);
    assert.strictEqual(never.unresolvedRunLength(rows, { target: 'other' }), 1);
    // An undatable row cannot be placed in order, so it never extends a run.
    assert.strictEqual(never.unresolvedRunLength(
      [{ event: 'never_block', target: 'main', reason: 'no_verdict', at: 'not-a-date' }], { target: 'main' },
    ), 0);
    // A row dated in the future is not part of a run either.
    assert.strictEqual(never.unresolvedRunLength(
      [{ event: 'never_block', target: 'main', reason: 'no_verdict', at: new Date(CLOCK + 1000).toISOString() }],
      { target: 'main', now: CLOCK },
    ), 0);
  });

  test('holdBoundCrossed is true for exactly one outcome per run', () => {
    const crossings = [0, 1, 2, 3, 4].map((priorRun) => never.holdBoundCrossed({ priorRun, bound: 3 }));
    assert.deepStrictEqual(crossings, [false, false, true, false, false]);
    assert.strictEqual(never.holdBoundCrossed({ priorRun: 0, bound: 0 }), false);
    assert.strictEqual(never.holdBoundCrossed({ priorRun: 0 }), false);
    assert.deepStrictEqual(never.UNRESOLVED_REASONS, ['no_verdict', 'run_unresolved']);
    assert.strictEqual(never.isUnresolvedReason('no_verdict'), true);
    assert.strictEqual(never.isUnresolvedReason('run_unresolved'), true);
    assert.strictEqual(never.isUnresolvedReason('main_red'), false);
  });
});

// ---------------------------------------------------------------------------------------------
// The quarantine SET: a touched test file quarantines; a lint / ratchet / phase red
// gets a ROOT-ledger phase entry; a static red still does not. These cases were written beside the
// table in `landing-never-block.test.js` and moved here (with their small fixtures) when
// that file crossed the 1500-line cap — same assertions, same `decide()` path, no coverage lost.
// ---------------------------------------------------------------------------------------------

// --- the pure-decision fixtures (a copy of the ones the moved cases used) -------------------------

function testUnit(file, cases = [], over = {}) {
  return {
    kind: 'test',
    identityKey: failureIdentity.identityKey({ kind: 'test', phase: '', key: file }),
    phase: '',
    file,
    cases,
    paths: [file],
    ...over,
  };
}

function staticUnit(paths, over = {}) {
  return {
    kind: 'static',
    identityKey: failureIdentity.identityKey({ kind: 'phase', phase: 'privacy', key: 'privacy' }),
    phase: 'privacy',
    file: null,
    cases: [],
    paths,
    ...over,
  };
}

function lintUnit(paths) {
  return {
    kind: 'lint',
    identityKey: failureIdentity.identityKey({ kind: 'lint', phase: 'ctm-lint', key: 'node bin/x-lint.js' }),
    phase: 'ctm-lint',
    file: null,
    cases: [],
    paths,
  };
}

// One `phase-step` unit as `failure-attribution.js#phaseStepUnit` mints it (a TEST phase's own tail
// STEP that failed). The identity key is the PHASE identity's — no new identity kind is involved.
function phaseStepUnit(phase, step, over = {}) {
  return {
    kind: 'phase-step',
    identityKey: failureIdentity.identityKey({ kind: 'phase', phase, key: phase }),
    phase,
    file: null,
    cases: [],
    paths: [],
    step,
    ...over,
  };
}

function membersOf(...ids) {
  return ids.map((id) => ({ id, jobId: id, tip: `tip-${id}` }));
}

function touchers(pairs) {
  const map = new Map();
  for (const [file, ids] of pairs) map.set(file, new Set(ids));
  return map;
}

function input(over = {}) {
  return {
    units: [],
    unattributable: [],
    skipped: null,
    members: [],
    pathTouchers: new Map(),
    regenerateOwner: () => null,
    counts: { lastHour: 0, lastDay: 0 },
    caps: never.CODE_RED_DEFAULTS,
    ...over,
  };
}

describe('the quarantine set and the phase-entry spelling', () => {
  const FILE = `${CTM_DIR}/tests/flaky.test.js`;

  test('the same file touched by TWO members quarantines, the entry evidence naming both', () => {
    // REVERSED the `fix_forward`/`test_multi_toucher` here, deliberately. A red
    // (`packages/installer/tests/public-runtime-win32-owner.test.js`, TWO members) sat red for hours because a
    // test file two members touched was NOT quarantinable and the multi-toucher fix-forward opened nothing
    // the runner could honour. Step 2's fast revert already ran above and named nobody, so BY HERE the red
    // is main's debt whatever touched it: it quarantines, and the entry evidence names BOTH touchers so the
    // fixer knows whose change to look at (the request's `members` carries them — a settle test).
    const decision = never.decide(input({
      units: [testUnit(FILE, ['a case'])],
      members: membersOf('A', 'B'),
      pathTouchers: touchers([[FILE, ['A', 'B']]]),
    }));
    assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
    assert.strictEqual(decision.reason, 'untouched');
    assert.deepStrictEqual(decision.entries, [{ file: FILE, test: 'a case', evidenceHint: 'touched by A, B in V..tip' }]);
    assert.strictEqual(decision.forward, null);
  });

  test('a lint / ratchet / phase red gets a root-ledger quarantine path', () => {
    // REVERSED the old `fix_forward`/`main_red_no_units` here for a LINT identity, deliberately.
    // Ratchet failures are quarantined too (the rule). A `lint` identity (or an unattributable `phase`
    // identity of a LINT phase) is quarantinable as a WHOLE-PHASE entry in the ROOT ledger
    // (`{ file: 'phase:<phase>', test: '<cmd|(phase)>' }`) — never per-file, and NEVER for a test phase
    // (a failing test phase is covered by its test identities; quarantining it would excuse every test).
    //
    // (i) a `lint` unit → `{ file: 'phase:<phase>', test: '<the identity key, i.e. the cmd>' }`.
    const lintRed = never.decide(input({
      units: [lintUnit(['lib/a.js', 'lib/b.js'])],
      members: membersOf('A', 'B'),
      pathTouchers: touchers([['lib/a.js', ['A']], ['lib/b.js', ['B']]]),
    }));
    assert.strictEqual(lintRed.action, 'quarantine', JSON.stringify(lintRed));
    assert.strictEqual(lintRed.reason, 'untouched');
    assert.deepStrictEqual(lintRed.entries,
      [{ file: 'phase:ctm-lint', test: 'node bin/x-lint.js', evidenceHint: null }]);
    // (i-b) the brief's own spelling: a lint identity of phase `model-facts-lint` → the same shape.
    const modelFacts = never.decide(input({
      units: [{
        kind: 'lint',
        identityKey: failureIdentity.identityKey({ kind: 'lint', phase: 'model-facts-lint', key: 'npm run lint:facts' }),
        phase: 'model-facts-lint',
        file: null,
        cases: [],
        paths: ['docs/model-facts.json'],
      }],
      members: membersOf('A', 'B'),
    }));
    assert.strictEqual(modelFacts.action, 'quarantine', JSON.stringify(modelFacts));
    assert.deepStrictEqual(modelFacts.entries,
      [{ file: 'phase:model-facts-lint', test: 'npm run lint:facts', evidenceHint: null }]);
    // (ii) an unattributable `phase` identity of a LINT phase → a `(phase)` entry, consumed (not forwarded).
    const unattributedLint = never.decide(input({
      units: [],
      unattributable: ['phase\u0000oss-isolation-lint\u0000oss-isolation-lint'],
      members: membersOf('A'),
    }));
    assert.strictEqual(unattributedLint.action, 'quarantine', JSON.stringify(unattributedLint));
    assert.deepStrictEqual(unattributedLint.entries,
      [{ file: 'phase:oss-isolation-lint', test: '(phase)', evidenceHint: null }]);
    assert.strictEqual(unattributedLint.forward, null);
    // (iii) an unattributable `phase` identity of a TEST phase (`ctm-selected`) → NOT a phase entry: it
    //       stays the fix-forward, because quarantining a test phase would excuse every test in it.
    const testPhase = never.decide(input({
      units: [],
      unattributable: ['phase\u0000ctm-selected\u0000ctm-selected'],
      members: membersOf('A'),
    }));
    assert.strictEqual(testPhase.action, 'fix_forward', JSON.stringify(testPhase));
    assert.strictEqual(testPhase.reason, 'main_red_no_units');
  });

  test('`release-contracts` is NOT a lint phase (it runs test files); `privacy` is', () => {
    // The gate's own obligation registry (tools/test-gate.sh) lists `release-contracts` beside the `-lint`
    // phases, but that phase RUNS TEST FILES through its adapter, so a whole-phase entry for it would
    // excuse every one of them: `isLintPhase` must answer false. Only `privacy` (and any name ending in
    // `-lint`) is a lint phase — the other names fall back to the fix-forward, never a phase entry.
    assert.strictEqual(never.isLintPhase('release-contracts'), false);
    assert.strictEqual(never.isLintPhase('privacy'), true);
    assert.strictEqual(never.isLintPhase('oss-isolation-lint'), true);
    assert.strictEqual(never.isLintPhase('ctm-selected'), false);
    assert.deepStrictEqual(never.LINT_PHASES, ['privacy']);

    const release = never.decide(input({
      units: [],
      unattributable: ['phase\u0000release-contracts\u0000release-contracts'],
      members: membersOf('A'),
    }));
    assert.strictEqual(release.action, 'fix_forward', JSON.stringify(release));
    assert.strictEqual(release.reason, 'main_red_no_units');

    const privacy = never.decide(input({
      units: [],
      unattributable: ['phase\u0000privacy\u0000privacy'],
      members: membersOf('A'),
    }));
    assert.strictEqual(privacy.action, 'quarantine', JSON.stringify(privacy));
    assert.deepStrictEqual(privacy.entries, [{ file: 'phase:privacy', test: '(phase)', evidenceHint: null }]);
  });

  test('a static unit with a file stays fix_forward main_red_no_units (the static exemption is kept)', () => {
    // Leaves a `kind:'static'` unit exactly where it was: a phase-output row, no command a fixer can
    // run, so it degrades to the fix-forward rather than opening a ledger entry.
    const decision = never.decide(input({
      units: [staticUnit(['lib/a.js'])],
      members: membersOf('A', 'B'),
    }));
    assert.strictEqual(decision.action, 'fix_forward', JSON.stringify(decision));
    assert.strictEqual(decision.reason, 'main_red_no_units');
  });
});

// ====================================================================================================
// The PER-STEP quarantine of a TEST phase (the responder side).
//
// A TEST phase whose own bytes named the tail STEP that failed (`phase-step`, never a whole phase) gets
// a PER-STEP root-ledger row `{ file: 'phase:<phase>', test: '<step>' }` — never the `(phase)` sentinel,
// which stays refused for a test phase. This sits beside the block above: same decision
// path, same entry shape as a lint-phase row, ONE extra entry-bearing unit kind.
// ====================================================================================================

describe('a `phase-step` unit becomes ONE per-step root-ledger row', () => {
  test('(a) a `phase-step` unit quarantines as exactly one `{ phase:test-substrate, test:test-inputs-lint }` row', () => {
    const decision = never.decide(input({
      units: [phaseStepUnit('test-substrate', 'test-inputs-lint')],
      members: membersOf('A', 'B'),
    }));
    assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
    assert.strictEqual(decision.reason, 'untouched');
    assert.deepStrictEqual(decision.entries, [
      { file: 'phase:test-substrate', test: 'test-inputs-lint', evidenceHint: null },
    ]);
    assert.strictEqual(decision.forward, null, 'nothing is left over — the step IS the quarantined unit');
  });

  test('(d) a test phase is still NEVER excused wholesale — a `(phase)` sentinel stays refused', () => {
    // The step row above names ONE step; a whole-phase `(phase)` row for the same test phase would
    // excuse every test in it, so an unattributable identity of `test-substrate` still refuses.
    const unattributedTestPhase = never.decide(input({
      units: [],
      unattributable: [failureIdentity.identityKey({ kind: 'phase', phase: 'test-substrate', key: 'test-substrate' })],
      members: membersOf('A'),
    }));
    assert.strictEqual(unattributedTestPhase.action, 'fix_forward', JSON.stringify(unattributedTestPhase));
    assert.strictEqual(unattributedTestPhase.reason, 'main_red_no_units');
    // …and the phase is still not a lint phase.
    assert.strictEqual(never.isLintPhase('test-substrate'), false);
    assert.strictEqual(never.isLintPhase('export-layout'), false);
    assert.strictEqual(never.isLintPhase('privacy'), true);
    assert.deepStrictEqual(never.LINT_PHASES, ['privacy']);
  });

  test('a step unit riding beside another red is held, never re-listed on `forward`', () => {
    // A `static` unit cannot be quarantined, so it rides on `forward`; the step unit is HELD. The two
    // halves must not name the same unit twice.
    const step = phaseStepUnit('test-substrate', 'file-size-lint');
    const decision = never.decide(input({
      units: [step, staticUnit(['lib/a.js'])],
      members: membersOf('A', 'B'),
    }));
    assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
    assert.deepStrictEqual(decision.entries, [{ file: 'phase:test-substrate', test: 'file-size-lint', evidenceHint: null }]);
    assert.ok(decision.forward, 'the static unit is the other half');
    assert.deepStrictEqual(decision.forward.units, [staticUnit(['lib/a.js'])]);
    assert.ok(!decision.forward.units.includes(step), 'the held step unit is never forwarded');
  });
});
