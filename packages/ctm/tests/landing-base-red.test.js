'use strict';

// @test-inputs: ../lib/landing/base-red.js ../lib/landing/batch-runner.js ../lib/landing/batch-runner/

// The batch verdict is a DIFFERENCE — the identities main is ALREADY
// red on at the batch's plan base come out of the failing set before anything can name a member.
//
// The fixture: a batch failed on `tests/split-file-emit.test.js` and was requeued
// `culprit_regate`, 54 minutes after the verifier had recorded that exact identity red on an ancestor of
// the batch's base. The record is replayed here in the shape `merge-first.js#runVerifier` writes it (a
// metrics row; identity keys only — no path beyond repo-relative, no host, no box).
//
// Tier: unit. A scratch repository supplies the two git questions the subtraction asks (`is the row's tip
// at or before the plan base`, `does the row's range hold a commit this batch is landing`); the rows
// themselves are appended through the real store (`queue.appendMetric`) exactly as the verifier does.
// No gate is spawned, no runner is started, no port is touched.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const baseRed = require('../lib/landing/base-red');
const batchRunner = require('../lib/landing/batch-runner');
const failureIdentity = require('../lib/landing/failure-identity');
const queue = require('../lib/landing/queue');
const { createWorldRegistry } = require('./helpers/landing-world');

const { mkTmp, initRepo, runOk, cleanup } = createWorldRegistry();

after(async () => {
  await cleanup();
});

// A switch is read from the environment on every call, so a case saves and restores it itself —
// never the module top level, where a sibling file in the same process would inherit it.
async function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

const X = 'tests/split-file-emit.test.js';
const Y = 'tests/landing-queue.test.js';
const keyOf = (file, kind = 'test', phase = 'root-selected') => failureIdentity.identityKey({ kind, phase, key: file });
const KEY_X = keyOf(X);
const KEY_Y = keyOf(Y);

// A gate transcript that names its failures in the one shape `train.failedFilesFromLog` parses: a phase
// header at column 0, then the runner's `FAILED (N file(s)):` block. The phase is a repository-root
// launcher phase on purpose (the parser routes a row by the LAUNCHER its phase names, and a root phase
// adds no project directory), so the keys below are the repo-relative names verbatim.
function logNaming(...files) {
  return ['[test-gate] >>> root-selected', `[zz-base-red] FAILED (${files.length} file(s)):`, ...files.map((file) => `  - ${file}`), ''].join('\n');
}

const LOG_X = logNaming(X);
const LOG_XY = logNaming(X, Y);
// A gate transcript that names NOTHING — the INCONCLUSIVE verdict, which is never subtracted.
const LOG_INCONCLUSIVE = '[test-gate] >>> root-selected\n';

// The verifier's row, as `runVerifier` writes it (the fields this module reads, and no more).
function verifyRow({ tip, base, verdict = 'FAIL', identities = [] }) {
  return { event: 'verify', verdict, tip, base, identities, at: new Date().toISOString() };
}

// main at the plan base, one batch member on top of it, and two plain commits used by the range case.
function mkRepo() {
  const repo = mkTmp('landing-base-red-');
  initRepo(repo);
  fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'c0']);
  const c0 = runOk(repo, ['rev-parse', 'main']).trim();
  runOk(repo, ['checkout', '-q', '-b', 'member']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'member\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'member: a.txt']);
  const tip = runOk(repo, ['rev-parse', 'HEAD']).trim();
  runOk(repo, ['checkout', '-q', 'main']);
  return { repo, c0, planBase: c0, tip };
}

// The batch object `batch-runner.settleBaseRed` is handed by `runBatchOnce` — its own locals, nothing
// more. `config` travels through to the landing, so any object stands in for it here.
function batchFor({ repo, planBase, tip, members = null }) {
  return {
    selection: null,
    members: members || [{ id: 'm1', paths: ['a.txt'] }],
    ejectUsed: false,
    attributeEnabled: true,
    batchId: 'batch-1',
    workdir: repo,
    config: { target: 'main', batch: { max: 4 } },
    built: { base: planBase, tree: planBase, train: tip },
    landingNow: [{ id: 'm1', tip }],
    token: 'tok',
    attempt: 1,
    logFile: '/dev/null',
    gateSeconds: 1,
    gateTelemetry: null,
    windowBefore: 1,
  };
}

// ================================================================================================
// The replay: everything failing is base-red, so the batch adds no failure
// ================================================================================================

describe('the replay lands by subtraction', () => {
  test('the verifier row at the plan base is the evidence, and the batch is a PASS by subtraction', async () => {
    const { repo, planBase, tip } = mkRepo();
    const root = mkTmp('landing-base-red-root-');
    queue.appendMetric(root, verifyRow({ tip: planBase, base: planBase, identities: [KEY_X] }));
    const ctx = { root, cwd: repo };

    const evidence = await baseRed.baseRedFor(ctx, planBase, { workdir: repo, members: [{ id: 'm1', tip }] });
    assert.deepStrictEqual([...evidence], [KEY_X], 'the verifier recorded X red at the plan base');

    const identitySet = failureIdentity.identitiesFromLog(LOG_X);
    const verdict = baseRed.batchVerdict({ identities: identitySet.identities, baseRed: evidence });
    assert.strictEqual(verdict.verdict, 'PASS', 'nothing new failed — the batch is a PASS by subtraction');
    assert.deepStrictEqual(verdict.baseRed, [KEY_X], 'and the evidence it came out on is reported');
    assert.deepStrictEqual(verdict.newIdentities, []);
    assert.strictEqual(verdict.inconclusive, false);
  });

  test('the runner lands it: no failing file survives to be attributed, and the landing is returned', async () => {
    const { repo, planBase, tip } = mkRepo();
    const root = mkTmp('landing-base-red-root-');
    queue.appendMetric(root, verifyRow({ tip: planBase, base: planBase, identities: [KEY_X] }));
    const ctx = { root, cwd: repo };

    const step = await batchRunner.settleBaseRed(ctx, {
      logText: LOG_X,
      batch: batchFor({ repo, planBase, tip }),
      decide: batchRunner.decideFailedBatch,
    });

    // The whole point: `runBatchOnce` returns `landBaseRedTrain(ctx, step.landed)` BEFORE
    // `settleWithCulpritScan`, so the re-gate work spent (`culprit_not_reproduced` → `culprit_regate`)
    // is never opened. Nothing is left for a scan to run on either.
    assert.ok(step.landed, 'the batch is landed through the base-red promotion, not scanned');
    assert.deepStrictEqual(step.landed.baseRed, [X], 'the main-red ledger gets the file it is red on');
    assert.deepStrictEqual(step.landed.baseRedIdentities, [KEY_X]);
    assert.deepStrictEqual(step.landed.lintBaseRed, [], 'X is a test identity, never a lint command');
    assert.deepStrictEqual(step.landed.landingNow.map((member) => member.id), ['m1'], 'every member is landed');
    assert.strictEqual(step.landed.built.train, tip);
    // A `landBaseRedTrain` argument object is exactly what comes back — the caller adds nothing.
    assert.deepStrictEqual(Object.keys(step.landed).sort(), [
      'attempt', 'baseRed', 'baseRedIdentities', 'batchId', 'built', 'config', 'gateSeconds', 'gateTelemetry',
      'landingNow', 'lintBaseRed', 'logFile', 'token', 'windowBefore', 'workdir',
    ].sort());
    assert.deepStrictEqual(step.decision.identities.map(failureIdentity.identityKey), [KEY_X], 'the decision still carries what the gate named');
    // Nothing survives the subtraction, so nothing could name a member: the decision is "there is no
    // failing file to attribute". The runner never consults it — `landed` returns first.
    assert.strictEqual(step.decision.action, 'bisect');
    assert.strictEqual(step.decision.reason, 'no_failing_files');
  });

  test('LAND_BATCH_BASE_RED=0 restores the pre-D-A2 verdict byte for byte', async () => {
    const { repo, planBase, tip } = mkRepo();
    const root = mkTmp('landing-base-red-root-');
    queue.appendMetric(root, verifyRow({ tip: planBase, base: planBase, identities: [KEY_X] }));
    const ctx = { root, cwd: repo };

    await withEnv('LAND_BATCH_BASE_RED', '0', async () => {
      assert.strictEqual(baseRed.baseRedEnabled(), false);
      const rows = await baseRed.baseRedFor(ctx, planBase, { workdir: repo, members: [{ id: 'm1', tip }] });
      assert.deepStrictEqual([...rows], [], 'the switch is off: no evidence is gathered at all');
      const step = await batchRunner.settleBaseRed(ctx, {
        logText: LOG_X,
        batch: batchFor({ repo, planBase, tip }),
        decide: batchRunner.decideFailedBatch,
      });
      assert.strictEqual(step.landed, null, 'and the batch is decided exactly as it was before');
    });
    await withEnv('LAND_BATCH_BASE_RED', null, async () => {
      assert.strictEqual(baseRed.baseRedEnabled(), true, 'on in source');
    });
  });
});

// ================================================================================================
// Failing {X, Y} with only X base-red is a FAIL attributed on Y
// ================================================================================================

describe('X comes out, Y stays, and Y is what names the member', () => {
  // X was selected by a path no member changed; Y by the member's own `a.txt`. Without the subtraction
  // both would reach attribution, and `attribute()` would still name m1 — so the assertion that matters
  // is the one on the DECISION (`failingFiles`/`failing` carry Y, and never X).
  const selection = [
    { file: X, project: 'ctm', disposition: 'run', reasons: [{ manifest: 'ctm-unit', via: 'nobody/owns.txt' }] },
    { file: Y, project: 'ctm', disposition: 'run', reasons: [{ manifest: 'ctm-unit', via: 'a.txt' }] },
  ];

  test('the batch FAILS and the attribution names the member Y points at', async () => {
    const { repo, planBase, tip } = mkRepo();
    const root = mkTmp('landing-base-red-root-');
    queue.appendMetric(root, verifyRow({ tip: planBase, base: planBase, identities: [KEY_X] }));
    const ctx = { root, cwd: repo };

    const step = await batchRunner.settleBaseRed(ctx, {
      logText: LOG_XY,
      batch: { ...batchFor({ repo, planBase, tip }), selection },
      decide: batchRunner.decideFailedBatch,
    });

    assert.strictEqual(step.landed, null, 'Y is not base-red: this train DOES add a failure');
    assert.strictEqual(step.decision.action, 'eject');
    assert.deepStrictEqual(step.decision.failing, [Y], 'X came out; Y is the failure that is left');
    assert.deepStrictEqual(step.decision.ejected, ['m1']);
    assert.deepStrictEqual(step.decision.remaining, [], 'the only member was implicated');
  });

  test('evidence naming BOTH files is a PASS by subtraction — the difference is the evidence, not the log', async () => {
    const { repo, planBase, tip } = mkRepo();
    const root = mkTmp('landing-base-red-root-');
    queue.appendMetric(root, verifyRow({ tip: planBase, base: planBase, identities: [KEY_X, KEY_Y] }));
    const ctx = { root, cwd: repo };

    const step = await batchRunner.settleBaseRed(ctx, {
      logText: LOG_XY,
      batch: { ...batchFor({ repo, planBase, tip }), selection },
      decide: batchRunner.decideFailedBatch,
    });
    assert.ok(step.landed, 'both identities are main’s debt, so the batch lands');
    assert.deepStrictEqual(step.landed.baseRedIdentities, [KEY_X, KEY_Y]);
  });

  test('a member’s own paths are still fed to attribution (nothing here changes the member list)', async () => {
    const { repo, planBase, tip } = mkRepo();
    const root = mkTmp('landing-base-red-root-');
    queue.appendMetric(root, verifyRow({ tip: planBase, base: planBase, identities: [KEY_X] }));
    const ctx = { root, cwd: repo };

    const step = await batchRunner.settleBaseRed(ctx, {
      logText: LOG_XY,
      batch: { ...batchFor({ repo, planBase, tip }), selection: [{ file: Y, reasons: [{ via: 'zz/other.txt' }] }] },
      decide: batchRunner.decideFailedBatch,
    });
    assert.strictEqual(step.decision.action, 'bisect', 'no member owns the surviving failure');
    assert.strictEqual(step.decision.reason, 'ambiguous', '[] is never read as a guess');
  });
});

// ================================================================================================
// An INCONCLUSIVE phase is never subtracted
// ================================================================================================

describe('nothing to subtract from is never a subtraction', () => {
  test('a gate transcript that names no failure keeps its INCONCLUSIVE hold', async () => {
    const { repo, planBase, tip } = mkRepo();
    const root = mkTmp('landing-base-red-root-');
    // Even with evidence standing by: the batch named nothing, so there is no claim to subtract from.
    queue.appendMetric(root, verifyRow({ tip: planBase, base: planBase, identities: [KEY_X] }));
    const ctx = { root, cwd: repo };

    const step = await batchRunner.settleBaseRed(ctx, {
      logText: LOG_INCONCLUSIVE,
      batch: batchFor({ repo, planBase, tip }),
      decide: batchRunner.decideFailedBatch,
    });
    assert.strictEqual(step.decision.action, 'inconclusive');
    assert.strictEqual(step.decision.reason, 'unreadable');
    assert.strictEqual(step.landed, null, 'an INCONCLUSIVE batch is never landed by subtraction');
  });

  test('an INCONCLUSIVE or identity-less verifier row is not evidence', async () => {
    const { repo, planBase, tip } = mkRepo();
    const root = mkTmp('landing-base-red-root-');
    queue.appendMetric(root, verifyRow({ tip: planBase, base: planBase, verdict: 'INCONCLUSIVE', identities: [KEY_X] }));
    queue.appendMetric(root, verifyRow({ tip: planBase, base: planBase, identities: [] }));
    const ctx = { root, cwd: repo };

    const evidence = await baseRed.baseRedFor(ctx, planBase, { workdir: repo, members: [{ id: 'm1', tip }] });
    assert.strictEqual(evidence.size, 0, 'only a FAIL with a non-empty identity list is evidence');
    const verdict = baseRed.batchVerdict({ identities: failureIdentity.identitiesFromLog(LOG_X).identities, baseRed: evidence });
    assert.strictEqual(verdict.verdict, 'FAIL', 'no evidence is FAIL, never a false PASS');
    assert.strictEqual(verdict.inconclusive, false, 'the LOG was readable — this is a real verdict on X');
    assert.deepStrictEqual(verdict.newIdentities, [KEY_X]);
  });

  test('an unreadable store is no evidence, and never a crash', async () => {
    const { repo, planBase, tip } = mkRepo();
    // A root that does not exist at all — `readMetrics` answers "no metrics file", never an error.
    const ctx = { root: path.join(mkTmp('landing-base-red-missing-'), 'nothing-here'), cwd: repo };

    const evidence = await baseRed.baseRedFor(ctx, planBase, { workdir: repo, members: [{ id: 'm1', tip }] });
    assert.strictEqual(evidence.size, 0);
    const step = await batchRunner.settleBaseRed(ctx, {
      logText: LOG_X,
      batch: batchFor({ repo, planBase, tip }),
      decide: batchRunner.decideFailedBatch,
    });
    assert.strictEqual(step.landed, null, 'the batch keeps the gate’s own verdict');
  });

  test('the pure verdict never subtracts without a readable log', () => {
    const unreadable = baseRed.batchVerdict({ identities: [{ kind: 'test', phase: 'root-selected', key: X }], baseRed: new Set([KEY_X]), readable: false });
    assert.strictEqual(unreadable.verdict, 'FAIL');
    assert.strictEqual(unreadable.inconclusive, true);
    assert.deepStrictEqual(unreadable.baseRed, []);
    assert.deepStrictEqual(unreadable.newIdentities, [KEY_X]);
  });
});

// ================================================================================================
// The two git questions the evidence rests on
// ================================================================================================

describe('which rows are evidence at all', () => {
  test('a row whose own range holds a commit this batch is landing is not evidence about main', async () => {
    const repo = mkTmp('landing-base-red-range-');
    initRepo(repo);
    fs.writeFileSync(path.join(repo, 'count.txt'), 'c0\n');
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'c0']);
    const c0 = runOk(repo, ['rev-parse', 'HEAD']).trim();
    fs.writeFileSync(path.join(repo, 'count.txt'), 'c1\n');
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'c1']);
    const c1 = runOk(repo, ['rev-parse', 'HEAD']).trim();
    fs.writeFileSync(path.join(repo, 'count.txt'), 'c2\n');
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'c2']);
    const c2 = runOk(repo, ['rev-parse', 'HEAD']).trim();

    const root = mkTmp('landing-base-red-root-');
    queue.appendMetric(root, verifyRow({ tip: c2, base: c0, identities: [KEY_X] }));
    const ctx = { root, cwd: repo };

    const covered = await baseRed.baseRedFor(ctx, c2, { workdir: repo, members: [{ id: 'm1', tip: c1 }] });
    assert.strictEqual(covered.size, 0, 'c1 is inside c0..c2 — the run was evidence about THIS batch');
    const control = await baseRed.baseRedFor(ctx, c2, { workdir: repo, members: [] });
    assert.deepStrictEqual([...control], [KEY_X], 'with no member in range, the same row IS evidence');
  });

  test('the newest eligible row wins, so a later run about the batch itself cannot excuse it', async () => {
    const { repo, planBase, tip } = mkRepo();
    const root = mkTmp('landing-base-red-root-');
    queue.appendMetric(root, verifyRow({ tip: planBase, base: planBase, identities: [KEY_X] }));
    // Newer, but its tip is the member's own commit — not at or before the plan base.
    queue.appendMetric(root, verifyRow({ tip, base: planBase, identities: [KEY_Y] }));
    const ctx = { root, cwd: repo };

    const evidence = await baseRed.baseRedFor(ctx, planBase, { workdir: repo, members: [{ id: 'm1', tip }] });
    assert.deepStrictEqual([...evidence], [KEY_X], 'the ineligible newer row is skipped, not subtracted');
  });

  test('the bare names of a base-red set split by identity kind', () => {
    const lint = failureIdentity.identityKey({ kind: 'lint', phase: 'ctm-lint', key: 'node ../bin/file-size-lint.js' });
    assert.deepStrictEqual(baseRed.namesOfKind([KEY_X, lint], 'test'), [X]);
    assert.deepStrictEqual(baseRed.namesOfKind([KEY_X, lint], 'test', 'phase'), [X]);
    assert.deepStrictEqual(baseRed.namesOfKind([KEY_X, lint], 'lint'), ['node ../bin/file-size-lint.js']);
    assert.deepStrictEqual(baseRed.baseRedNames([KEY_X, KEY_X, lint]), [X, 'node ../bin/file-size-lint.js'], 'de-duplicated');
    assert.deepStrictEqual(baseRed.namesOfKind(['not-an-identity'], 'test'), [], 'a malformed key names nothing');
  });
});

// ================================================================================================
// The base-red ELIMINATION pass on an `ambiguous` decision
// ================================================================================================
//
// `settleElimination` is the runner's half of the decision: the `ambiguous` decision's own failing files are
// re-run on bare base (the `rerun` seam, bound in production to `train.rerunOnBase` — the same
// mechanism `triage.triageFailures` drives), and the union of that reading and the already-recorded
// evidence decides between "main's debt, settle base_red" and "this train's, halve once".

describe('the pure elimination verdict', () => {
  test('everything red on bare base is `allBaseRed`; nothing else is', () => {
    assert.deepStrictEqual(baseRed.eliminationVerdict({ files: [X, Y], failedOnBase: [X, Y] }), {
      allBaseRed: true, baseRed: [X, Y], newFailing: [],
    });
    assert.deepStrictEqual(baseRed.eliminationVerdict({ files: [X, Y], failedOnBase: [X] }), {
      allBaseRed: false, baseRed: [X], newFailing: [Y],
    });
    // An empty file list is never `allBaseRed`: there is no claim to make about a batch that named nothing.
    assert.deepStrictEqual(baseRed.eliminationVerdict({ files: [], failedOnBase: [X] }), {
      allBaseRed: false, baseRed: [], newFailing: [],
    });
    assert.deepStrictEqual(baseRed.eliminationVerdict({}), { allBaseRed: false, baseRed: [], newFailing: [] });
  });
});

describe('an ambiguous batch whose files also fail on bare main settles base_red', () => {
  test('every elimination file red on base: a landBaseRedTrain argument object comes back, no halve', async () => {
    const { repo, planBase, tip } = mkRepo();
    const ctx = { root: mkTmp('landing-elimination-root-'), cwd: repo };
    // The decision's own identities, exactly as `decideFailedBatch` returns them (the log's spelling),
    // so the promotion's `baseRedIdentities` are the identities the gate named.
    const decision = {
      action: 'bisect', reason: 'ambiguous',
      identities: failureIdentity.identitiesFromLog(LOG_XY).identities,
      elimination: [X, Y],
    };

    const step = await baseRed.settleElimination(ctx, {
      decision,
      batch: { ...batchFor({ repo, planBase, tip }), bisectRound: 0 },
      rerun: async (files) => ({ failedOnBase: files.slice() }),
    });

    assert.strictEqual(step.action, 'base_red');
    assert.deepStrictEqual(step.newFailing, []);
    assert.deepStrictEqual(step.baseRed, [X, Y]);
    // Exactly the keys `landBaseRedTrain` destructures — the caller adds nothing ("no requeue").
    assert.deepStrictEqual(step.landed.baseRed, [X, Y]);
    assert.deepStrictEqual(step.landed.baseRedIdentities, [KEY_X, KEY_Y]);
    assert.strictEqual(step.landed.attributionElimination, true, 'the route is marked, so the scorecard can count it');
    assert.deepStrictEqual(step.landed.landingNow.map((member) => member.id), ['m1']);
  });

  test('the recorded verifier evidence is unioned with the rerun (baseRedFor is reused, not re-implemented)', async () => {
    const { repo, planBase, tip } = mkRepo();
    const root = mkTmp('landing-elimination-root-');
    queue.appendMetric(root, verifyRow({ tip: planBase, base: planBase, identities: [KEY_X] }));
    const ctx = { root, cwd: repo };

    const step = await baseRed.settleElimination(ctx, {
      decision: {
        action: 'bisect', reason: 'ambiguous',
        identities: failureIdentity.identitiesFromLog(LOG_X).identities, elimination: [X],
      },
      batch: { ...batchFor({ repo, planBase, tip }), bisectRound: 0 },
      // The rerun itself proves nothing (it could not run) — the RECORDED evidence still settles it.
      rerun: async () => ({ failedOnBase: [] }),
    });
    assert.strictEqual(step.action, 'base_red');
    assert.deepStrictEqual(step.baseRed, [X]);
  });

  test('a rerun that cannot run is no evidence, never a crash and never a false base_red', async () => {
    const { repo, planBase, tip } = mkRepo();
    const ctx = { root: mkTmp('landing-elimination-root-'), cwd: repo };
    const step = await baseRed.settleElimination(ctx, {
      decision: { action: 'bisect', reason: 'ambiguous', identities: [], elimination: [X] },
      batch: { ...batchFor({ repo, planBase, tip }), bisectRound: 0 },
      rerun: async () => { throw new Error('no worktree could be made'); },
    });
    assert.strictEqual(step.action, 'halve');
    assert.deepStrictEqual(step.baseRed, []);
    assert.deepStrictEqual(step.newFailing, [X]);
    assert.strictEqual(step.landed, null);
  });
});

describe('an ambiguous batch whose files pass on base halves once', () => {
  test('nothing red on base: the batch halves, and only the base-red files come out', async () => {
    const { repo, planBase, tip } = mkRepo();
    const ctx = { root: mkTmp('landing-elimination-root-'), cwd: repo };
    const step = await baseRed.settleElimination(ctx, {
      decision: { action: 'bisect', reason: 'ambiguous', identities: [], elimination: [X, Y] },
      batch: { ...batchFor({ repo, planBase, tip }), bisectRound: 0 },
      rerun: async () => ({ failedOnBase: [Y] }),
    });
    assert.strictEqual(step.action, 'halve');
    assert.strictEqual(step.landed, null);
    assert.deepStrictEqual(step.baseRed, [Y], 'Y is main’s debt');
    assert.deepStrictEqual(step.newFailing, [X], 'X is the failure that may name a member');
  });

  test('no elimination set at all is today’s halving, with no rerun spent', async () => {
    const { repo, planBase, tip } = mkRepo();
    const ctx = { root: mkTmp('landing-elimination-root-'), cwd: repo };
    let reruns = 0;
    const step = await baseRed.settleElimination(ctx, {
      decision: { action: 'bisect', reason: 'ambiguous', identities: [], elimination: [] },
      batch: { ...batchFor({ repo, planBase, tip }), bisectRound: 0 },
      rerun: async () => { reruns += 1; return { failedOnBase: [] }; },
    });
    assert.strictEqual(step.action, 'halve');
    assert.strictEqual(reruns, 0, 'an empty elimination set spends no gate time on base');
  });
});
