'use strict';
// LAND FIRST — a member whose branch merges cleanly onto the target lands AT ONCE, with no proof chain
// and no merged-tree lint pass, and the ONE verifier tests the newest tip afterwards.
//
// Three layers, deliberately:
//   * the FLAGS (`lib/landing/land-first.js`) — on in source, the two switches that narrow them, and
//     the one that restores today's merge-first admission byte for byte;
//   * the two pieces the admission gained — `admissionFacts` (the proof chain is evidence, never a
//     condition) and `landedMembers` (a member is named by its OWN commit in the train's chain);
//   * one end-to-end case through `tests/helpers/landing-world.js`: three unproven branches against a
//     real `bin/land.js` runner, with a gate that writes a marker file per run — so "the admission ran
//     no gate for this job" is read off the world's own files rather than inferred.
//
// Tier: unit (scratch repositories under os.tmpdir(), the shared world registry). Nothing here runs
// this repository's own suite or gate: the world's gate is the scripted marker gate below.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const landFirst = require('../lib/landing/land-first');
const mergeFirst = require('../lib/landing/merge-first');
const mainRedClose = require('../lib/landing/main-red-close');
const failureIdentity = require('../lib/landing/failure-identity');
const batchRunner = require('../lib/landing/batch-runner');
const trainAsync = require('../lib/landing/train-async');
const gate = require('../lib/landing/gate'); // stubbed for the status-line/metric-row case only
const state = require('../lib/landing/state');
const trainClaim = require('../lib/landing/train-claim');
const verifierClaim = require('../lib/landing/verifier-claim');
const fenceStatus = require('../lib/landing/fence-status');
const policy = require('../../../tools/test-admission-policy'); // the ONE switch's reader
const { loadTargetLandingConfig } = require('../lib/landing/config');
const { createWorldRegistry } = require('./helpers/landing-world');
const { resolveRepoRootByBinDir } = require('@memda/shared/repo-root');

// The CTM project directory, resolved — never spelled (tools/layout-literal-lint.js).
const CTM_REL = path.relative(resolveRepoRootByBinDir(__dirname), path.resolve(__dirname, '..')).split(path.sep).join('/');

const {
  mkTmp, mkWorld, branchWith, seedJob, recordProofFor, runOk, advanceTarget, landSync,
  jobs, metricLines, gateLines, gateFields, landingDir, waitUntil, waitAllTerminal, cleanup, killChildren,
} = createWorldRegistry();

afterEach(async () => {
  // The verifier's in-flight record is per PROCESS (the landing tests spawn `bin/land.js` children, so
  // it is already isolated there); a case that drives it directly starts from here.
  mergeFirst.verifierReset();
  await killChildren();
});

after(async () => {
  await cleanup();
});

// Every switch is read from the environment on every call, so each case saves and restores it
// here — never at module scope, where a sibling file in the same process would inherit it.
function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

// ================================================================================================
// The flags
// ================================================================================================

describe('the land-first flags and their source defaults', () => {
  test('on in source: no proof required, lints on, revert on', () => {
    withEnv('LAND_FIRST', null, () => {
      assert.strictEqual(landFirst.landFirstEnabled(), true, 'the source default');
      assert.strictEqual(landFirst.proofRequired(), false, 'the proof chain is evidence, not a condition');
      assert.strictEqual(landFirst.admissionLintsEnabled(), true, 'the merged-tree lints run');
      assert.strictEqual(landFirst.autoRevertEnabled(), true, 'a red verify reverts the culprit');
    });
    withEnv('LAND_FIRST', '1', () => {
      assert.strictEqual(landFirst.landFirstEnabled(), true);
      assert.strictEqual(landFirst.proofRequired(), false);
    });
  });

  test('LAND_FIRST=0 restores today’s merge-first admission — proof AND lints', () => {
    withEnv('LAND_FIRST', '0', () => {
      assert.strictEqual(landFirst.landFirstEnabled(), false, 'the kill switch');
      assert.strictEqual(landFirst.proofRequired(), true, 'the proof chain is a condition again');
      assert.strictEqual(landFirst.admissionLintsEnabled(), true, 'and the merged-tree lints run again');
      assert.strictEqual(landFirst.autoRevertEnabled(), false, 'no auto-revert outside land-first');
    });
    assert.strictEqual(process.env.LAND_FIRST, undefined, 'and the flag is not left set');
  });

  test('LAND_FIRST_LINT=0 skips the lint pass under land-first, and only under land-first', () => {
    withEnv('LAND_FIRST', null, () => withEnv('LAND_FIRST_LINT', '0', () => {
      assert.strictEqual(landFirst.admissionLintsEnabled(), false, 'the operator turned the lints off');
      assert.strictEqual(landFirst.proofRequired(), false, 'the proof rule is not affected by the lint switch');
    }));
    withEnv('LAND_FIRST', '0', () => withEnv('LAND_FIRST_LINT', '0', () => {
      assert.strictEqual(landFirst.admissionLintsEnabled(), true, 'with land-first off the lints always run');
    }));
    assert.strictEqual(process.env.LAND_FIRST_LINT, undefined);
  });
});

// ================================================================================================
// The proof chain is evidence, never a condition
// ================================================================================================

describe('admissionFacts admits an unproven tip under land-first', () => {
  test('no proof: ok under land-first (proven:false, missing counted), refused with LAND_FIRST=0', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const config = loadTargetLandingConfig(world.repo);
    // One commit on a branch off main and NO proof for it — the cohort (mostly
    // merge commits, or proofs taken on another machine).
    const tip = branchWith(world.repo, 'b-unproven', 'u.txt', 'u\n');
    const job = { id: 'landfirst000000001', branch: 'b-unproven', tip, title: 'b-unproven' };

    withEnv('LAND_FIRST', null, () => {
      const facts = mergeFirst.admissionFacts({ workdir: world.repo, root, job, config });
      assert.strictEqual(facts.ok, true, JSON.stringify(facts));
      assert.strictEqual(facts.proven, false, 'the row says the chain did NOT hold');
      assert.strictEqual(facts.missing, 1, 'and how many commits are unproven');
      assert.deepStrictEqual(facts.missingOids, [tip], 'and which');
      assert.strictEqual(facts.proof.recorded, false, 'no proof is recorded for this tip');
    });

    withEnv('LAND_FIRST', '0', () => {
      const facts = mergeFirst.admissionFacts({ workdir: world.repo, root, job, config });
      assert.strictEqual(facts.ok, false, 'with the flag off the refusal is exactly today’s');
      assert.strictEqual(facts.reason, 'unproven_commits');
      assert.deepStrictEqual(facts.missingOids, [tip]);
      assert.strictEqual(facts.proven, undefined, 'and no land-first field is invented');
    });
  });

  test('a proven tip is `proven: true`', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const config = loadTargetLandingConfig(world.repo);
    const proved = branchWith(world.repo, 'b-proven', 'p.txt', 'p\n');
    recordProofFor(world, proved, `${proved}^`);
    withEnv('LAND_FIRST', null, () => {
      const facts = mergeFirst.admissionFacts({ workdir: world.repo, root, job: { id: 'p1', branch: 'b-proven', tip: proved }, config });
      assert.strictEqual(facts.ok, true, JSON.stringify(facts));
      assert.strictEqual(facts.proven, true, 'the chain held — the row says so');
    });
  });

  test('a conflict is still refused under land-first, with its paths', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const config = loadTargetLandingConfig(world.repo);
    // Both sides edit count.txt: the branch from the base, then the target itself.
    const tip = branchWith(world.repo, 'b-conflict', 'count.txt', 'branch side\n');
    advanceTarget(world, 'count.txt', 'main side\n', 'main: somebody else landed');
    withEnv('LAND_FIRST', null, () => {
      const facts = mergeFirst.admissionFacts({ workdir: world.repo, root, job: { id: 'c1', branch: 'b-conflict', tip }, config });
      assert.strictEqual(facts.ok, false, `a two-sided edit of count.txt is not admissible: ${JSON.stringify(facts)}`);
      assert.strictEqual(facts.reason, 'conflict');
      assert.deepStrictEqual(facts.paths, ['count.txt']);
    });
  });
});

// ================================================================================================
// A member is named by its OWN commit in the train's chain
// ================================================================================================

describe('landedMembers matches landedCommit before train', () => {
  test('every member of ONE train is named by its own commit in the chain', () => {
    const chain = ['c1', 'c2', 'c3'];
    // The land-first shape: every member of the train shares `train` (= c3, the train commit), so
    // only `landedCommit` can name the member that produced c1 and c2.
    const records = [
      { id: 'j1', train: 'c3', landedCommit: 'c1' },
      { id: 'j2', train: 'c3', landedCommit: 'c2' },
      { id: 'j3', train: 'c3', landedCommit: 'c3' },
    ];
    assert.deepStrictEqual(
      mergeFirst.landedMembers(chain, records).map((member) => [member.tip, member.jobId]),
      [['c1', 'j1'], ['c2', 'j2'], ['c3', 'j3']],
    );
  });

  test('landedCommit is preferred over `train`, which stays as the fallback', () => {
    // Both records would name c2 — one by `train` (today's key, as a pre-land-first record writes it),
    // one by its own landed commit. The landedCommit match is the one that answers.
    assert.deepStrictEqual(
      mergeFirst.landedMembers(['c2'], [
        { id: 'by-train', train: 'c2' },
        { id: 'by-landed', landedCommit: 'c2' },
      ]).map((member) => member.jobId),
      ['by-landed'],
    );
    // A record written before the field existed still resolves through `train`…
    assert.deepStrictEqual(mergeFirst.landedMembers(['c9'], [{ id: 'legacy', train: 'c9' }]).map((member) => member.jobId), ['legacy']);
    // …and a commit nobody landed has no job rather than a wrong one.
    assert.deepStrictEqual(mergeFirst.landedMembers(['zz'], []), [{ id: 'commit-zz', tip: 'zz', jobId: null, job: null }]);
    assert.deepStrictEqual(mergeFirst.landedMembers(['zz'], null).map((member) => member.job), [null], 'no records at all is not a throw');
  });
});

// ================================================================================================
// The take's own answer to "would admission take this job?"
// ================================================================================================

describe('provableJob: an unproven tip IS provable under land-first', () => {
  test('the take’s predicate says yes to any tip; the refusals that survive still refuse', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const tip = branchWith(world.repo, 'b-unproven', 'u.txt', 'u\n');
    // `deps.branchRef` is the drain loop's own wiring (bin/land.js configures it).
    batchRunner.configure({ branchRef: (target) => `refs/heads/${target}` });

    withEnv('LAND_FIRST', null, () => {
      const options = batchRunner.takeOptions({ root, cwd: world.repo });
      assert.strictEqual(typeof options.provable, 'function');
      assert.strictEqual(options.provable({ id: 'a', tip, kind: 'job' }), true, 'no proof chain is needed to be drawn');
      assert.strictEqual(options.provable({ id: 'b', kind: 'job' }), false, 'no tip is nothing to admit');
      assert.strictEqual(options.provable(null), false);
      assert.strictEqual(options.provable({ id: 'c', tip, kind: 'job', lintInconclusive: 2 }), false,
        'the admission-lint retry bound still sends the member to the gate-first window');
    });

    // The two other switches still beat land-first — gate-first admission restores today's
    // answer (the proof chain decides) without `LAND_FIRST` having to be touched.
    const file = path.join(world.repo, '.ctm.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    config.landing.admission = 'gate-first';
    fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
    runOk(world.repo, ['add', '-A']);
    runOk(world.repo, ['commit', '-qm', 'fixture: gate-first admission']);
    withEnv('LAND_FIRST', null, () => {
      const options = batchRunner.takeOptions({ root, cwd: world.repo });
      assert.strictEqual(options.provable({ id: 'a', tip, kind: 'job' }), false, 'gate-first admission: the proof chain is the answer again');
    });
  });
});

// ================================================================================================
// One gate per machine
// ================================================================================================

describe('the verifier yields while a gate-first train is in flight', () => {
  test('a due verifier declines its tick under land-first, and is not serialized without it', async () => {
    const world = mkWorld();
    const root = path.join(world.repo, '.git', 'landing');
    fs.mkdirSync(root, { recursive: true });
    const ctx = { cwd: world.repo, root, common: path.join(world.repo, '.git') };
    // A fence one commit behind the target: this is exactly the state in which the ONE verifier IS due.
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');

    // A gate-first train, in flight, held open until this case says so — the train's own single-flight
    // record, started through the exported seam rather than a real gate.
    let releaseTrain;
    const gating = new Promise((resolve) => { releaseTrain = resolve; });
    assert.strictEqual(trainAsync.start({ trainId: 'train-1', jobIds: ['member-1'], run: () => gating }), true);
    try {
      assert.strictEqual(trainAsync.busy(), true);
      withEnv('LAND_FIRST', null, () => {
        assert.strictEqual(mergeFirst.verifierNeeded(ctx), null, 'the box runs ONE gate at a time');
        assert.strictEqual(mergeFirst.verifierDue(ctx).reason, 'gate_busy', 'and `land verify` can name why');
      });
      withEnv('LAND_FIRST', '0', () => {
        assert.ok(mergeFirst.verifierNeeded(ctx), 'without land-first nothing about the verifier changed');
      });
    } finally {
      releaseTrain();
      await trainAsync.settled();
      mergeFirst.verifierReset();
    }
    assert.strictEqual(trainAsync.busy(), false, 'the train settled and the record is cleared');
    assert.ok(mergeFirst.verifierNeeded(ctx), 'and the verifier is due again the moment that gate is over');
  });
});

// ================================================================================================
// A DUE verifier is never blocked behind a gate-first train gate
// ================================================================================================
//
// The rule makes `merge-first.js#verifierDue`'s `gate_busy` refusal CONDITIONAL: a train gate keeps the
// machine only while deferring is honest. The starvation bound is fixed and documented, and the
// whole behaviour is gated on the ONE existing switch. Nothing here spawns a real gate: the run cases stub it.

// A repo whose fence is one commit behind its tip: exactly the state in which the ONE verifier IS due.
function dueWorld() {
  const world = mkWorld();
  const root = path.join(world.repo, '.git', 'landing');
  fs.mkdirSync(root, { recursive: true });
  runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
  advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
  return { world, root, ctx: { cwd: world.repo, root, common: path.join(world.repo, '.git') } };
}
// A gate-first train gate "in flight" as the cross-process claim another LIVE process holds — the only
// shared fact (this process's own record is `trainAsync`, driven directly where that is wanted). An OLD
// `since` drives the starvation bound; a green fence is simply "no `fence-state.json`".
function foreignGate(root, ageMs) {
  state.writeJsonAtomic(trainClaim.claimPath(root), {
    pid: process.ppid, token: 'fixture-token', trainId: 'train-fixture', jobIds: ['member-fixture'],
    since: new Date(Date.now() - ageMs).toISOString(),
  });
}
// A fence-state record holding a NEW failure — the incident's own shape (`lastVerdict FAIL`), or
// `holdReason` alone (the rule is a disjunction, no threshold).
function redFence(root, { lastVerdict = 'FAIL', holdReason = 'new_failure' } = {}) {
  state.writeJsonAtomic(fenceStatus.fenceStatePath(root), {
    validated: 'v0', tip: 'v0', since: new Date().toISOString(), unchanged: 0, lastVerdict,
    identities: ['x'], alarmed: null, at: new Date().toISOString(), holdReason, holdJobId: 'job-fixture',
  });
}

describe('the `gate_busy` refusal is conditional', () => {
  test('a RED fence lets a due verifier past a young in-flight gate', () => {
    const { root, ctx } = dueWorld();
    redFence(root);
    foreignGate(root, 60_000); // one minute old: ONLY the red fence can free it
    withEnv('LAND_FIRST', null, () => {
      assert.strictEqual(trainAsync.gateBusy(root), true, 'pre-condition: a gate IS in flight');
      assert.strictEqual(trainAsync.verifierGateOverride(ctx), 'fence_red', 'the fence is red');
      const facts = mergeFirst.verifierDue(ctx);
      assert.notStrictEqual(facts.reason, 'gate_busy', 'a genuinely owed verifier is no longer refused');
      assert.strictEqual(facts.gateOverride, 'fence_red', 'the override is named on the returned object');
      assert.strictEqual(facts.due.gateOverride, 'fence_red', 'and rides the due facts the tick reads');
      assert.ok(facts.due.tip && facts.due.target, 'the due facts are the ordinary ones');
    });
  });

  test('a HOLD (holdReason set) with no FAIL verdict is red too — the disjunction, no threshold', () => {
    const { root, ctx } = dueWorld();
    redFence(root, { lastVerdict: null, holdReason: 'unclassified_fail' });
    foreignGate(root, 60_000);
    withEnv('LAND_FIRST', null, () => {
      assert.strictEqual(trainAsync.verifierGateOverride(ctx), 'fence_red');
      assert.strictEqual(mergeFirst.verifierDue(ctx).gateOverride, 'fence_red');
    });
  });

  test('golden: a GREEN fence and a young gate keep exactly today’s `gate_busy`', () => {
    const { root, ctx } = dueWorld();
    foreignGate(root, 60_000); // no fence-state.json → nothing red
    withEnv('LAND_FIRST', null, () => {
      assert.strictEqual(fenceStatus.readFenceState(root), null, 'pre-condition: no fence observation');
      assert.strictEqual(trainAsync.verifierGateOverride(ctx), null, 'young gate, green fence → no override');
      assert.strictEqual(mergeFirst.verifierDue(ctx).reason, 'gate_busy', 'the steady state is byte-for-byte today’s');
      assert.strictEqual(mergeFirst.verifierNeeded(ctx), null, 'and nothing becomes due');
    });
  });

  test('a gate older than the measured bound is `starved`; one second under is not', () => {
    const over = dueWorld();
    foreignGate(over.root, trainAsync.LAND_VERIFIER_STARVATION_MS + 60_000);
    withEnv('LAND_FIRST', null, () => {
      assert.strictEqual(trainAsync.gateStarved(over.root), true, 'past the bound');
      const facts = mergeFirst.verifierDue(over.ctx);
      assert.notStrictEqual(facts.reason, 'gate_busy');
      assert.strictEqual(facts.gateOverride, 'starved');
    });
    const under = dueWorld();
    foreignGate(under.root, trainAsync.LAND_VERIFIER_STARVATION_MS - 1000);
    withEnv('LAND_FIRST', null, () => {
      assert.strictEqual(trainAsync.gateStarved(under.root), false, 'the bound is the ONLY difference');
      assert.strictEqual(mergeFirst.verifierDue(under.ctx).reason, 'gate_busy');
    });
  });
});

describe('one switch (`LAND_BROKER_PRIORITY`), and `=0` restores today exactly', () => {
  test('LAND_BROKER_PRIORITY=0 restores today’s `gate_busy` in every override case', () => {
    const red = dueWorld(); redFence(red.root); foreignGate(red.root, 60_000);
    const starved = dueWorld(); foreignGate(starved.root, trainAsync.LAND_VERIFIER_STARVATION_MS + 60_000);
    const green = dueWorld(); foreignGate(green.root, 60_000);
    withEnv('LAND_BROKER_PRIORITY', '0', () => {
      assert.strictEqual(trainAsync.brokerPriority(), false, 'the ONE reader, flipped');
      for (const [name, w] of [['red', red], ['starved', starved], ['green', green]]) {
        withEnv('LAND_FIRST', null, () => {
          assert.strictEqual(mergeFirst.verifierDue(w.ctx).reason, 'gate_busy', `${name}: switch off is today’s refusal`);
        });
      }
    });
    assert.strictEqual(trainAsync.brokerPriority(), true, 'and back on in source');
  });

  test('one switch NAME, two canonical readers that agree on the documented tokens, and no red-main brake', () => {
    assert.strictEqual(policy.brokerPriorityEnabled(), true, 'default ON in source');
    assert.strictEqual(policy.brokerPriorityEnabled({ LAND_BROKER_PRIORITY: '1' }), true);
    assert.strictEqual(policy.brokerPriorityEnabled({ LAND_BROKER_PRIORITY: '0' }), false, 'only "0" turns it off');
    for (const value of [null, '1', '0']) {
      withEnv('LAND_BROKER_PRIORITY', value, () => {
        assert.strictEqual(trainAsync.brokerPriority(), policy.brokerPriorityEnabled(), `both readers agree on ${value}`);
      });
    }
    // A packaging fix: train-async.js IS inside the create-memda payload closure, so it may only
    // relative-load another payload file. `tools/test-admission-policy.js` is host test-slot infrastructure
    // and is NOT in the payload (`packages/installer/lib/build-surface.js`), so the draw reads the SAME switch
    // name through the payload-listed `lib/env-flags.js#boolFlag` — never through the policy module.
    const trainSrc = fs.readFileSync(require.resolve('../lib/landing/train-async'), 'utf8');
    assert.ok(/boolFlag\('LAND_BROKER_PRIORITY', true\)/.test(trainSrc), 'the draw reads the switch through the payload-listed boolFlag');
    assert.ok(!/require\('\.\.\/\.\.\/\.\.\/\.\.\/tools\//.test(trainSrc), 'and loads no repo-root bin/ file (the closure rule)');
    const policySrc = fs.readFileSync(require.resolve('../../../tools/test-admission-policy'), 'utf8');
    assert.ok(!/holdReason|lastVerdict|refs\/landing\/validated|fence/i.test(policySrc), 'the admission policy reads no fence / main-red state');
  });
});

describe('the override reaches the loop’s own report', () => {
  test('the tick announces the override on `deps.progress`, and the verify metric row carries it', async (t) => {
    const { world, root, ctx } = dueWorld();
    redFence(root);
    foreignGate(root, 60_000); // a red fence WITH an in-flight gate: the tick may start its run
    const saved = gate.runGate;
    t.after(() => { gate.runGate = saved; });
    gate.runGate = (gateCtx) => {
      fs.writeFileSync(gateCtx.logFile, '[gate] fixture: not a real gate\n');
      return { verdict: 'PASS', reason: null, seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'gates-hash', selection: null, shadow: null };
    };
    const lines = [];
    const started = mergeFirst.verifierTick(ctx, null, { progress: (message) => lines.push(message) });
    assert.ok(started, 'the run started despite the in-flight gate-first train gate');
    assert.ok(lines.some((line) => line.includes('verifier override: fence_red')), JSON.stringify(lines));
    assert.strictEqual((await mergeFirst.verifierSettled()).verdict, 'PASS');
    const row = metricLines(world).find((r) => r.event === 'verify' && r.verdict === 'PASS');
    assert.ok(row, 'a verify metric row was written');
    assert.strictEqual(row.gateOverride, 'fence_red', 'the row carries the override that let the run start');
  });

  test('seam: the new path sends NO non-zero signal to any process — only the liveness probe', () => {
    const { root, ctx } = dueWorld();
    redFence(root);
    foreignGate(root, 60_000);
    const realKill = process.kill;
    const calls = [];
    process.kill = (pid, sig) => { calls.push([pid, sig]); return realKill.call(process, pid, sig); };
    try {
      withEnv('LAND_FIRST', null, () => {
        mergeFirst.verifierDue(ctx);
        trainAsync.gateBusy(root);
        trainAsync.gateStarved(root);
        trainAsync.verifierGateOverride(ctx);
        trainAsync.verifierOwed(root);
      });
    } finally {
      process.kill = realKill;
    }
    assert.ok(calls.length > 0, 'the liveness probe DID run — the assertion is not vacuous');
    assert.deepStrictEqual(calls.filter(([, signal]) => signal !== 0), [], 'no non-zero signal was sent');
  });
});



// A gate that writes ONE marker file per invocation, named after the job the run is charged to, and
// records the row in `gates.log` (the shared sentinel's own format). Nothing else: no failure, no
// sleep. So "the admission ran no gate for this job" is a file that is not there.
function markerGate() {
  const dir = mkTmp('landing-land-first-gate-');
  const file = path.join(dir, 'gate.sh');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    '# fixture gate — never this repository’s own suite.',
    'mkdir -p "$LAND_SENTINEL_DIR/markers"',
    'printf \'ran\\n\' > "$LAND_SENTINEL_DIR/markers/$LAND_JOB"',
    'n=$(cat "$LAND_SENTINEL_DIR/gate-count" 2>/dev/null || echo 0)',
    'case "$n" in "" | *[!0-9]*) n=0 ;; esac',
    'n=$((n + 1))',
    'printf \'%s\\n\' "$n" > "$LAND_SENTINEL_DIR/gate-count"',
    'printf \'job=%s train=%s base=%s tip=%s gate=%s\\n\' "$LAND_JOB" "$LAND_TRAIN" "$LAND_BASE" "$LAND_TIP" "$n" >> "$LAND_SENTINEL_DIR/gates.log"',
    'exit 0',
    '',
  ].join('\n'));
  return file;
}

const markerPath = (world, jobId) => path.join(world.sentinelDir, 'markers', jobId);

describe('a clean, unproven member lands at once; a conflicting one does not', () => {
  test('three unproven branches: two land via admission (their own commits), the third goes gate-first', async () => {
    const world = mkWorld({ gateRun: `/bin/sh ${markerGate()}` });
    const base = world.base;
    // j1 and j2 merge cleanly onto the target and are the train; j3 adds the SAME path as j1 with other
    // content, so it merges cleanly onto main but NOT onto the train — the "or the gate-first path" case.
    const t1 = branchWith(world.repo, 'j1', 'a1.txt', 'one\n');
    const t2 = branchWith(world.repo, 'j2', 'a2.txt', 'two\n');
    const t3 = branchWith(world.repo, 'j3', 'a1.txt', 'three\n');
    const j1 = seedJob(world, { branch: 'j1', tip: t1, atMs: Date.now() - 30000 });
    const j2 = seedJob(world, { branch: 'j2', tip: t2, atMs: Date.now() - 29000 });
    const j3 = seedJob(world, { branch: 'j3', tip: t3, atMs: Date.now() - 28000 });
    // NO proof is recorded for any of them — that is the whole point.

    // ONE runner pass: the draw takes every provable job (LAND_FIRST makes an unproven tip provable),
    // admission lands what it can and hands the conflict to the gate-first path in the same iteration.
    const run = landSync(world, world.repo, ['run', '--once'], { LAND_FIRST: '1' });
    assert.strictEqual(run.status, 0, `${run.stdout}${run.stderr}`);
    await waitAllTerminal(world);
    const byId = new Map(jobs(world).map((job) => [job.id, job]));
    const job1 = byId.get(j1.id);
    const job2 = byId.get(j2.id);
    const job3 = byId.get(j3.id);
    assert.ok(job1 && job2 && job3, `every job is on disk: ${JSON.stringify([...byId.keys()])}`);

    // --- j1 and j2: merge_first, no gate, no proof ------------------------------------------------
    for (const job of [job1, job2]) {
      assert.strictEqual(job.state, 'landed', `${job.id}: ${JSON.stringify(job)}`);
      assert.strictEqual(job.reason, 'merge_first');
      assert.strictEqual(job.admission, 'merge_first');
      assert.strictEqual(job.landFirst, true, 'the record says it landed under land-first');
      assert.ok(job.proof && job.proof.recorded === false, 'no proof was ever recorded for this tip');
      assert.strictEqual(job.gate, null, 'no gate ran for this job');
      assert.strictEqual(fs.existsSync(markerPath(world, job.id)), false, `${job.id}: the gate marker was never written`);
    }
    // The train's own commit is j2's merge; j1's OWN commit is the branch tip — which is the whole
    // reason `landedCommit` exists (every member of a train shares `train`).
    assert.strictEqual(job2.landedCommit, job2.train, 'the last member of the train produced the train commit');
    assert.strictEqual(job1.landedCommit, t1, 'the FIRST member is named by its own commit in the chain');
    assert.notStrictEqual(job1.landedCommit, job1.train, '…which is not the train commit');
    assert.notStrictEqual(job2.train, base, 'the target moved');
    // The content of both members is on main, and the target is the train admission built.
    assert.strictEqual(runOk(world.repo, ['show', 'main:a1.txt']), 'one\n');
    assert.strictEqual(runOk(world.repo, ['show', 'main:a2.txt']), 'two\n');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), job2.train, 'the target IS the train');

    // --- the admission rows (`proven: false`) ------------------------------------------------
    const rows = metricLines(world).filter((row) => row.event === 'admission');
    const rowOf = (id) => rows.filter((row) => row.jobId === id);
    const [admission1] = rowOf(j1.id);
    assert.ok(admission1, 'one admission row for the first member');
    assert.strictEqual(admission1.verdict, 'ADMITTED');
    assert.strictEqual(admission1.reason, null, 'an admission has no fallback reason');
    assert.strictEqual(admission1.proven, false, 'the row says the chain did not hold');
    assert.strictEqual(admission1.landFirst, true, 'and that it was a land-first landing');
    assert.deepStrictEqual(admission1.lints, [], 'no lint phase ran');
    assert.strictEqual(admission1.train, job2.train);

    // --- j3: NOT landed by admission — the conflict takes the gate-first path ----------------------
    assert.notStrictEqual(job3.state, 'landed', `the conflicting member must not land: ${JSON.stringify(job3)}`);
    assert.notStrictEqual(job3.admission, 'merge_first');
    assert.ok(job3.hold || job3.state === 'blocked', `the conflicting member is held for its submitter: ${JSON.stringify(job3)}`);
    assert.strictEqual(job3.hold && job3.hold.reason, 'conflict');
    const [refused] = rowOf(j3.id);
    assert.ok(refused, 'the refusal is recorded on the admission row');
    assert.strictEqual(refused.verdict, 'GATE_FIRST');
    assert.strictEqual(refused.reason, 'conflict');
    assert.strictEqual(fs.existsSync(markerPath(world, j3.id)), false, 'no gate ran for the held member either');

    // --- the only gate in the world is the ONE verifier's own run -------------------
    const ran = gateLines(world).map(gateFields).map((row) => row.job);
    for (const job of [job1, job2, job3]) {
      assert.ok(!ran.includes(job.id), `no gate row for ${job.id}: ${JSON.stringify(ran)}`);
    }
  });

  test('the same unproven branch with LAND_FIRST=0 takes today’s gate-first path', async () => {
    const world = mkWorld({ gateRun: `/bin/sh ${markerGate()}` });
    const tip = branchWith(world.repo, 'b-unproven', 'u.txt', 'u\n');
    const job0 = seedJob(world, { branch: 'b-unproven', tip, atMs: Date.now() - 30000 });

    const run = landSync(world, world.repo, ['run', '--once'], { LAND_FIRST: '0' });
    assert.strictEqual(run.status, 0, `${run.stdout}${run.stderr}`);
    const job = await waitUntil(
      () => jobs(world).find((candidate) => candidate.id === job0.id && candidate.state === 'landed'),
      30000,
      'the unproven job to land through its gate',
    );
    assert.strictEqual(job.admission, undefined, 'nothing was admitted: the gate decided, exactly as today');
    assert.notStrictEqual(job.reason, 'merge_first');
    assert.strictEqual(job.verdict, 'PASS');
    assert.strictEqual(job.landFirst, undefined, 'no land-first field is written with the flag off');
    assert.strictEqual(job.landedCommit, undefined);
    assert.strictEqual(fs.existsSync(markerPath(world, job.id)), true, 'the gate RAN for this job');
    // The admission still runs the PROOF-GATED question and refuses — the row is exactly today’s shape:
    // GATE_FIRST / unproven_commits, with no land-first field anywhere on it.
    const rows = metricLines(world).filter((row) => row.event === 'admission' && row.jobId === job.id);
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].verdict, 'GATE_FIRST');
    assert.strictEqual(rows[0].reason, 'unproven_commits');
    assert.deepStrictEqual(rows[0].missing, [tip]);
    assert.ok(!('proven' in rows[0]) && !('landFirst' in rows[0]), `no land-first field is invented: ${JSON.stringify(rows[0])}`);
  });
});

// ================================================================================================
// Auto-revert and main-red. Block-scoped so its own requires and fixtures stay
// local to it (one file for both keeps the test-file-count ceiling).
// ================================================================================================
{
// The red-verify
// policy — the pure decision, the revert commit and its branch, the queue record, the main-red ledger,
// and the two wake texts.
//
// Everything that needs git runs on a REAL scratch repository under os.tmpdir() (the world registry's
// sanitized env), never on this repository: `buildRevert` is a `git merge-tree --write-tree
// --merge-base` plus a `commit-tree`, and the whole point of the case below is that the tree it commits
// is T with C's change backed out — asserted by reading the tree back out of git, not by trusting it.
//
// Tier: unit. process.env is touched only in `before`/`after`.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const autoRevert = require('../lib/landing/auto-revert');
const culprit = require('../lib/landing/culprit');
const queue = require('../lib/landing/queue');
const { createWorldRegistry } = require('./helpers/landing-world');

const { mkTmp, initRepo, runOk, cleanup, killChildren } = createWorldRegistry();

// The identity/committer `lib/landing/git.js` spawns with — it reads `process.env`
// (minus a GIT_* scrub), so a `commit-tree` from `buildRevert` has an author. Set here and restored in `after`.
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Landing Auto-Revert Test',
  GIT_AUTHOR_EMAIL: 'landing-auto-revert@example.com',
  GIT_COMMITTER_NAME: 'Landing Auto-Revert Test',
  GIT_COMMITTER_EMAIL: 'landing-auto-revert@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};
const savedEnv = {};

before(() => {
  for (const [name, value] of Object.entries(GIT_ENV)) {
    savedEnv[name] = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
    process.env[name] = value;
  }
});

after(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === null) delete process.env[name]; else process.env[name] = value;
  }
});

after(async () => {
  await killChildren();
  await cleanup();
});

// The switches are read per call, so a case that needs one off sets and restores it around itself.
function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

function withEnvAll(pairs, fn) {
  if (!pairs.length) return fn();
  const [[name, value], ...rest] = pairs;
  return withEnv(name, value, () => withEnvAll(rest, fn));
}

// --- the scratch world ----------------------------------------------------------------------------

function write(repo, files) {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
  }
}

// A MERGE COMMIT on main: branch off main, commit `files`, merge it back with `--no-ff`. The landed
// commits the verifier blames are the train's merge commits, so the fixture's are too — and a merge
// commit is what makes the revert's `C^1` a genuine second parent rather than a linear ancestor.
function mergeCommit(repo, branch, files, message) {
  runOk(repo, ['checkout', '-q', '-b', branch, 'main']);
  write(repo, files);
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', message]);
  runOk(repo, ['checkout', '-q', 'main']);
  runOk(repo, ['merge', '--no-ff', '-q', '-m', message, branch]);
  return runOk(repo, ['rev-parse', 'main']).trim();
}

// base → C (adds a.txt) → T (adds b.txt). Reverting C from T must leave b.txt and drop a.txt.
function revertWorld() {
  const repo = mkTmp('landing-auto-revert-');
  initRepo(repo);
  write(repo, { 'seed.txt': 'seed\n' });
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);
  const base = runOk(repo, ['rev-parse', 'main']).trim();
  const C = mergeCommit(repo, 'c1', { 'a.txt': 'a\n' }, 'C: adds a.txt');
  const T = mergeCommit(repo, 'd1', { 'b.txt': 'b\n' }, 'D: adds b.txt');
  return { repo, base, C, T };
}

function sha(repo, rev) {
  return runOk(repo, ['rev-parse', rev]).trim();
}

function lintIdentity() {
  return { kind: 'lint', phase: 'ctm-lint', project: '.', key: 'node toy-lint.js', detail: [] };
}

// ================================================================================================
// The revert commit
// ================================================================================================

describe('buildRevert commits T minus C', () => {
  test('the tree drops what C added, its parent is T, and the ref is created once', async () => {
    const { repo, C, T } = revertWorld();
    const identity = lintIdentity();

    const built = await autoRevert.buildRevert(repo, { commit: C, tip: T, jobId: 'j-revert-1', identities: [identity] });

    assert.strictEqual(built.ok, true, JSON.stringify(built));
    assert.strictEqual(built.branch, 'land-revert/j-revert-1');
    assert.strictEqual(built.ref, 'refs/heads/land-revert/j-revert-1');
    const files = runOk(repo, ['ls-tree', '-r', '--name-only', built.tree]).split('\n').filter(Boolean).sort();
    assert.deepStrictEqual(files, ['b.txt', 'seed.txt'], 'T has a.txt and b.txt; the revert has b.txt only');
    assert.strictEqual(sha(repo, `${built.commit}^`), T, 'the revert is committed ON the verified tip');
    assert.strictEqual(sha(repo, built.ref), built.commit, 'the ref exists and points at the revert');

    // The message: the culprit's own subject, then the one sentence that says why and from where.
    assert.strictEqual(
      runOk(repo, ['log', '-1', '--format=%s', built.commit]).trim(),
      `Revert "${runOk(repo, ['log', '-1', '--format=%s', C]).trim()}"`);
    const body = runOk(repo, ['log', '-1', '--format=%b', built.commit]);
    assert.match(body, /Auto-revert by the land-first verifier: lint node toy-lint\.js failed at/);
    assert.ok(body.includes(`failed at ${T.slice(0, 12)}; culprit ${C.slice(0, 12)} (job j-revert-1).`), body);

    // A second call for the same job is `revert_exists` — never a rewrite of the branch.
    const second = await autoRevert.buildRevert(repo, { commit: C, tip: T, jobId: 'j-revert-1', identities: [identity] });
    assert.deepStrictEqual({ ok: second.ok, reason: second.reason }, { ok: false, reason: 'revert_exists' });
    assert.strictEqual(sha(repo, built.ref), built.commit, 'and the ref did not move');
  });

  test('a tip that edited C’s file is `revert_conflict`, with the paths and no branch', async () => {
    const { repo, C } = revertWorld();
    // T does not descend from C in a straight line any more: a later merge modifies a.txt, the file C
    // added — so backing C out is a delete/modify conflict, and the rule refuses the revert.
    const T2 = mergeCommit(repo, 'e1', { 'a.txt': 'a2\n' }, 'E: edits a.txt');

    const built = await autoRevert.buildRevert(repo, { commit: C, tip: T2, jobId: 'j-conflict', identities: [lintIdentity()] });

    assert.strictEqual(built.ok, false, JSON.stringify(built));
    assert.strictEqual(built.reason, 'revert_conflict');
    assert.deepStrictEqual(built.paths, ['a.txt']);
    assert.strictEqual(
      runOk(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads/land-revert']).trim(),
      '', 'a conflict creates no branch for the queue to land');
  });
});

// ================================================================================================
// An incident — a ledger-only commit is never reverted
// ================================================================================================
//
// A verify's one commit touched ONLY the destination quarantine ledger, yet
// the fast revert backed it out and main stayed red. `commitTouchedPaths`/`isLedgerOnlyCommit` read the
// rule from the commit itself (the same set `never-block.js#isLedgerPath` mirrors), and `buildRevert`
// — the choke point every revert passes through — refuses such a culprit before it builds anything.

describe('a ledger-only commit is never reverted', () => {
  test('commitTouchedPaths reads a merge commit’s first-parent delta; isLedgerOnlyCommit is positive-evidence only', () => {
    const repo = mkTmp('landing-ledger-only-');
    initRepo(repo);
    write(repo, { 'seed.txt': 'seed\n' });
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'base']);
    const L = mergeCommit(repo, 'l1', { 'tools/export/quarantine/oss/quarantine.json': '{}\n' }, 'L: ledger');
    const C = mergeCommit(repo, 'c1', { 'src/x.js': '// code\n' }, 'C: code');

    assert.deepStrictEqual(autoRevert.commitTouchedPaths(repo, L), ['tools/export/quarantine/oss/quarantine.json']);
    assert.strictEqual(autoRevert.isLedgerOnlyCommit(repo, L), true);
    assert.strictEqual(autoRevert.isLedgerOnlyCommit(repo, C), false, 'a code path is not a ledger');
    // A commit git cannot diff is NOT evidence of a ledger-only change (the caller keeps ordinary behaviour).
    assert.deepStrictEqual(autoRevert.commitTouchedPaths(repo, 'no-such-rev'), []);
    assert.deepStrictEqual(autoRevert.commitTouchedPaths(repo, ''), []);
    assert.strictEqual(autoRevert.isLedgerOnlyCommit(repo, null), false);
  });

  test('buildRevert refuses a ledger-only culprit and creates no branch', async () => {
    const repo = mkTmp('landing-ledger-only-build-');
    initRepo(repo);
    write(repo, { 'seed.txt': 'seed\n' });
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'base']);
    const C = mergeCommit(repo, 'l1', { 'tools/export/quarantine/oss/quarantine.json': '{}\n' }, 'L: ledger');
    const T = mergeCommit(repo, 'd1', { 'b.txt': 'b\n' }, 'D: adds b.txt');

    const built = await autoRevert.buildRevert(repo, { commit: C, tip: T, jobId: 'j-ledger', identities: [lintIdentity()] });

    assert.deepStrictEqual({ ok: built.ok, reason: built.reason }, { ok: false, reason: 'ledger_only' });
    assert.strictEqual(
      runOk(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads/land-revert']).trim(),
      '', 'a refused revert creates no branch for the queue to land');
  });
});

// ================================================================================================
// The decision
// ================================================================================================

describe('revertDecision, every reason', () => {
  const FOUND = { reason: 'found', index: 0, identity: lintIdentity() };
  const landedJob = () => ({ id: 'j-1', branch: 'm1', tip: 'c'.repeat(40), state: 'landed', title: 'm1: work' });

  test('the switch off is the kill switch, whatever else is true', () => {
    const job = landedJob();
    withEnvAll([['LAND_FIRST', '1'], ['LAND_FIRST_REVERT', '0']], () => {
      assert.deepStrictEqual(autoRevert.revertDecision({ found: FOUND, culpritJob: job }), { revert: false, reason: 'flag_off' });
    });
    withEnv('LAND_FIRST', '0', () => {
      assert.deepStrictEqual(autoRevert.revertDecision({ found: FOUND, culpritJob: job }), { revert: false, reason: 'flag_off' });
    });
    // …and the default (both unset) is the one that reverts.
    withEnvAll([['LAND_FIRST', null], ['LAND_FIRST_REVERT', null]], () => {
      assert.deepStrictEqual(autoRevert.revertDecision({ found: FOUND, culpritJob: job }), { revert: true });
    });
  });

  test('not_found: the scan did not blame a commit', () => {
    for (const found of [null, undefined, false]) {
      assert.deepStrictEqual(autoRevert.revertDecision({ found, culpritJob: landedJob() }), { revert: false, reason: 'not_found' });
    }
  });

  test('no_job: the blamed commit has no queue record', () => {
    assert.deepStrictEqual(autoRevert.revertDecision({ found: FOUND, culpritJob: null }), { revert: false, reason: 'no_job' });
  });

  test('kind_sync / kind_revert: a publish or another revert is never reverted', () => {
    for (const kind of ['sync', 'revert']) {
      const job = { ...landedJob(), kind };
      assert.deepStrictEqual(autoRevert.revertDecision({ found: FOUND, culpritJob: job }), { revert: false, reason: `kind_${kind}` });
    }
  });

  test('owner_merge: the owner’s own merge is not the queue’s to undo', () => {
    const byLandedBy = { ...landedJob(), landedBy: { kind: 'owner_merge', receiptId: 'r-1' } };
    assert.deepStrictEqual(autoRevert.revertDecision({ found: FOUND, culpritJob: byLandedBy }), { revert: false, reason: 'owner_merge' });
    const byReason = { ...landedJob(), reason: 'owner_merge' };
    assert.deepStrictEqual(autoRevert.revertDecision({ found: FOUND, culpritJob: byReason }), { revert: false, reason: 'owner_merge' });
    const byAdmission = { ...landedJob(), admission: 'owner_merge' };
    assert.deepStrictEqual(autoRevert.revertDecision({ found: FOUND, culpritJob: byAdmission }), { revert: false, reason: 'owner_merge' });
  });

  test('not_landed: a record that is not on main has nothing to revert', () => {
    for (const state of ['queued', 'in_progress', 'blocked', 'failed', 'canceled']) {
      const job = { ...landedJob(), state };
      assert.deepStrictEqual(autoRevert.revertDecision({ found: FOUND, culpritJob: job }), { revert: false, reason: 'not_landed' });
    }
  });

  test('ledger_only: a commit that changes nothing but ledger files is refused', () => {
    const job = landedJob();
    assert.deepStrictEqual(
      autoRevert.revertDecision({ found: FOUND, culpritJob: job, culpritFiles: ['tools/export/quarantine/oss/quarantine.json'] }),
      { revert: false, reason: 'ledger_only' });
    assert.deepStrictEqual(
      autoRevert.revertDecision({ found: FOUND, culpritJob: job, culpritFiles: [`${CTM_REL}/lint/file-size.config.json`, 'tests/quarantine.json'] }),
      { revert: false, reason: 'ledger_only' });
    // Positive evidence only: no path list (or an empty one) keeps today's revert, and ONE code path
    // among the ledgers is a code culprit — the refusal is never a blanket "no revert".
    assert.deepStrictEqual(autoRevert.revertDecision({ found: FOUND, culpritJob: job }), { revert: true });
    assert.deepStrictEqual(autoRevert.revertDecision({ found: FOUND, culpritJob: job, culpritFiles: [] }), { revert: true });
    assert.deepStrictEqual(
      autoRevert.revertDecision({ found: FOUND, culpritJob: job, culpritFiles: ['src/x.js', 'tests/quarantine.json'] }),
      { revert: true });
  });
});

// ================================================================================================
// The queue record
// ================================================================================================

describe('enqueueRevert writes an urgent revert job', () => {
  test('the record is a queued `kind: "revert"` at urgent, with `revertOf`', () => {
    const repo = mkTmp('landing-auto-revert-repo-');
    const root = mkTmp('landing-auto-revert-root-');
    const culpritJob = { id: 'j-culprit', repo: '/tmp/repo', title: 'fix the thing', tip: 'd'.repeat(40), state: 'landed' };
    const revert = {
      ok: true, commit: 'e'.repeat(40), ref: 'refs/heads/land-revert/j-culprit',
      branch: 'land-revert/j-culprit', tree: 'f'.repeat(40),
    };
    const identities = [lintIdentity()];

    const record = autoRevert.enqueueRevert(root, repo, {
      culpritJob, revert, identities, verifierTip: 'a'.repeat(40), culpritCommit: culpritJob.tip,
    });

    assert.strictEqual(record.kind, 'revert');
    assert.strictEqual(record.priority, 'urgent');
    assert.strictEqual(record.state, 'queued');
    assert.strictEqual(record.branch, 'land-revert/j-culprit');
    assert.strictEqual(record.tip, revert.commit, 'the job lands the revert commit');
    assert.strictEqual(record.title, 'Revert "fix the thing" (auto, land-first)');
    assert.strictEqual(record.submittedBy.session, null);
    assert.strictEqual(record.submittedBy.cwd, repo);
    assert.deepStrictEqual(record.revertOf, {
      jobId: 'j-culprit', commit: culpritJob.tip, identities, verifierTip: 'a'.repeat(40),
    });
    assert.strictEqual(record.priorityHistory.length, 1, 'the audit trail opens with the from-normal entry');
    assert.strictEqual(record.priorityHistory[0].to, 'urgent');

    // Read back through the queue's own writer: the record is the queued job, in the queue.
    const jobs = queue.listJobs(root);
    assert.strictEqual(jobs.length, 1);
    assert.strictEqual(jobs[0].id, record.id);
    assert.deepStrictEqual(queue.readQueue(root).order, [record.id]);
  });
});

// ================================================================================================
// The verdict RECORD (the evidence, never a wake)
// ================================================================================================
//
// The runner keeps
// the post-merge evidence on the culprit's OWN job record — `postMergeCulprit`, with `reverted`/
// `revertJob` when the queue reverted it — and writes no `wake` paragraph at all. This replaces the
// wake-text cases: the paragraph is gone, the record is what remains.

describe('recordPostMergeVerdict writes the evidence on the culprit job only', () => {
  const identity = lintIdentity();

  function verdictWorld() {
    const root = mkTmp('landing-post-merge-verdict-root-');
    const job = {
      contract: 1, id: 'j-7', branch: 'm7', train: 'a'.repeat(40), state: 'landed',
      timestamps: { queued: queue.nowIso() },
    };
    queue.enqueue(root, job);
    return { root, member: { id: job.id, jobId: job.id, tip: job.train, job } };
  }

  test('with `reverted` the record carries reverted/revertJob and NO `wake` key', () => {
    const { root, member } = verdictWorld();
    const revert = { jobId: 'j-revert-9', commit: 'b'.repeat(40), ref: 'refs/heads/land-revert/j-7' };

    const written = mergeFirst.recordPostMergeVerdict({ root }, member, [identity], 'c'.repeat(40), revert);

    assert.strictEqual(written, 'j-7', 'the job id the record was written on');
    const record = queue.readJob(root, 'j-7').postMergeCulprit;
    assert.ok(record, 'the culprit job carries the verdict');
    assert.strictEqual(record.verifierTip, 'c'.repeat(40));
    assert.strictEqual(record.rerun, 'cd . && node toy-lint.js', 'the exact rerun command');
    assert.deepStrictEqual(record.reverted, revert);
    assert.strictEqual(record.revertJob, 'j-revert-9');
    assert.ok(!('wake' in record), 'no wake text is ever written');
  });

  test('without `reverted` the record is the bare evidence, still with no `wake` key', () => {
    const { root, member } = verdictWorld();

    mergeFirst.recordPostMergeVerdict({ root }, member, [identity], 'c'.repeat(40));

    const record = queue.readJob(root, 'j-7').postMergeCulprit;
    assert.deepStrictEqual(record.identities, [failureIdentity.identityKey(identity)]);
    assert.strictEqual(record.identity, failureIdentity.identityKey(identity));
    assert.ok(!('reverted' in record), 'nothing was reverted, so the field is absent');
    assert.ok(!('wake' in record));
  });

  test('no culprit member (or no job on it) records nothing and returns null', () => {
    const { root, member } = verdictWorld();

    assert.strictEqual(mergeFirst.recordPostMergeVerdict({ root }, null, [identity], 'c'.repeat(40)), null);
    assert.strictEqual(mergeFirst.recordPostMergeVerdict({ root }, { id: 'x', tip: 'y' }, [identity], 'c'.repeat(40)), null);
    assert.strictEqual(queue.readJob(root, member.job.id).postMergeCulprit, undefined, 'nothing was written');
  });
});

// ================================================================================================
// The main-red ledger
// ================================================================================================

describe('recordVerifierMainRed', () => {
  test('one ledger record per identity, and a repeat counts rather than replaces', async () => {
    const root = mkTmp('landing-auto-revert-mainred-');
    const base = 'b'.repeat(40);
    const batchId = 'verify-main-abcdef012345';

    const written = autoRevert.recordVerifierMainRed(root, {
      identityKeys: ['tests/a.test.js', 'node lint-parallel.js --x'], base, batchId,
    });
    assert.strictEqual(written.length, 2);

    const records = await queue.listMainRed(root);
    assert.deepStrictEqual(records.map((record) => record.file).sort(), ['node lint-parallel.js --x', 'tests/a.test.js']);
    for (const record of records) {
      assert.strictEqual(record.base, base);
      assert.strictEqual(record.count, 1);
      assert.deepStrictEqual(record.by, [batchId]);
    }

    autoRevert.recordVerifierMainRed(root, { identityKeys: ['tests/a.test.js'], base, batchId });
    const again = await queue.listMainRed(root);
    assert.strictEqual(again.find((record) => record.file === 'tests/a.test.js').count, 2, 'a held FAIL seen twice counts twice');
    assert.strictEqual(again.length, 2, 'and writes no third record');
  });

  test('never throws: a key the ledger refuses and a root it cannot write are both reported, not raised', () => {
    const root = mkTmp('landing-auto-revert-mainred-');
    // `recordMainRed` refuses a non-string key (null) — the wrapper reports nothing for it.
    assert.deepStrictEqual(autoRevert.recordVerifierMainRed(root, { identityKeys: ['', null, undefined], base: null }), []);

    // A root that is a FILE: the mutex's `mkdirSync` throws, and the ledger write is REPORTED — the
    // verifier run must keep its row.
    const notADir = path.join(mkTmp('landing-auto-revert-notdir-'), 'file');
    fs.writeFileSync(notADir, 'not a directory\n');
    const refused = autoRevert.recordVerifierMainRed(notADir, { identityKeys: ['tests/a.test.js'] });
    assert.deepStrictEqual([...refused], [], 'nothing was written');
    assert.deepStrictEqual(refused.failed.map((entry) => entry.key), ['tests/a.test.js'], 'the refused key is named on the result');
  });
});

// ================================================================================================
// The one-tree confirmation
// ================================================================================================

describe('reproducesAt, the cheap verdicts', () => {
  test('no runnable identity is `unrunnable` — nothing is run, no worktree is made', async () => {
    const result = await culprit.reproducesAt({
      workdir: path.join(mkTmp('landing-auto-revert-absent-'), 'no-such-repo'),
      commit: 'a'.repeat(40),
      identities: [{ kind: 'phase', phase: 'export-layout', project: null, key: 'export-layout', detail: [] }],
    });
    assert.deepStrictEqual(result, { reproduced: false, identity: null, runs: 0, seconds: result.seconds, reason: 'unrunnable', detail: 'no_runnable_identity' });
    assert.strictEqual(typeof result.seconds, 'number');
  });

  test('a runnable identity with no commit to run it on is `aborted`, never a throw', async () => {
    const result = await culprit.reproducesAt({ workdir: '/nonexistent', commit: null, identities: [lintIdentity()] });
    assert.strictEqual(result.reproduced, false);
    assert.strictEqual(result.identity, null);
    assert.strictEqual(result.runs, 0);
    assert.strictEqual(result.reason, 'aborted');
  });
});
}

// ================================================================================================
// The verifier's OWN main-red closure, the PURE rule
// ================================================================================================
//
// `settleCulprit` records one main-red identity per NEW verifier FAIL and nothing ever retired it (the
// singleton/batch closer is not on the land-first path, and it matched raw lint commands only). These
// cases pin the per-identity rule: a record closes only on the identity THIS run executed and proved
// green, never on absence, never on a whole-run verdict, and never on a run that failed it.

describe('the verifier main-red closure: the pure rule', () => {
  const CTM_TEST = `${CTM_REL}/tests/fixture.test.js`;
  const keyOf = (identity) => failureIdentity.identityKey(identity);
  const testKey = (file) => keyOf({ kind: 'test', phase: '', key: file });
  const lintKey = (phase, cmd) => keyOf({ kind: 'lint', phase, key: cmd });
  const phaseKey = (phase) => keyOf({ kind: 'phase', phase, key: phase });
  const runFacts = (overrides = {}) => ({
    passedTestFiles: new Set(),
    ranTestFiles: new Set(),
    failedTestFiles: new Set(),
    greenPhases: new Set(),
    failedPhases: new Set(),
    passedInPhase: new Map(),
    passLineByCmd: new Map(),
    ...overrides,
  });

  test('a test identity closes on THIS run’s PASS, and only then', () => {
    const file = testKey(CTM_TEST);
    assert.deepStrictEqual(
      mainRedClose.runMainRedCloseDecision({
        records: [{ file }],
        run: runFacts({ ranTestFiles: new Set([CTM_TEST]), passedTestFiles: new Set([CTM_TEST]) }),
      }),
      { close: [{ file, evidence: `test PASS ${CTM_TEST}` }], open: [] });
  });

  test('FAILED, absent, and ran-but-not-PASS (FLAKY / quarantined / skipped / cached) all stay open', () => {
    const file = testKey(CTM_TEST);
    const cases = {
      failed: runFacts({ ranTestFiles: new Set([CTM_TEST]), failedTestFiles: new Set([CTM_TEST]) }),
      absent: runFacts(),
      flaky: runFacts({ ranTestFiles: new Set([CTM_TEST]) }),
    };
    for (const [why, run] of Object.entries(cases)) {
      assert.deepStrictEqual(mainRedClose.runMainRedCloseDecision({ records: [{ file }], run }), { close: [], open: [file] }, why);
    }
  });

  test('a lint identity closes on its own phase’s PASS row, and a FAIL in that phase keeps it open', () => {
    const cmd = 'node ../bin/shared-lint.js';
    const logText = [
      '[test-gate] >>> ctm-lint',
      `[lint-parallel] PASS ${cmd} (12ms)`,
      '[test-gate] PASS  ctm-lint (1s wall, 0.5 cpu-s)',
      '[test-gate] >>> memda-lint',
      `[lint-parallel] PASS ${cmd} (13ms)`,
      '[test-gate] PASS  memda-lint (1s wall, 0.5 cpu-s)',
      '[test-gate] >>> oss-isolation-lint',
      `[lint-parallel] FAIL ${cmd} (14ms)`,
      '[test-gate] FAIL  oss-isolation-lint (exit 1, 1s wall, 0.5 cpu-s)',
    ].join('\n');
    const run = { ...runFacts(), ...mainRedClose.lintFactsFromLog(logText) };
    const decision = mainRedClose.runMainRedCloseDecision({
      records: [{ file: lintKey('ctm-lint', cmd) }, { file: lintKey('memda-lint', cmd) }, { file: lintKey('oss-isolation-lint', cmd) }],
      run,
    });
    // The same command string runs in two projects; the PHASE the record names is what decides.
    assert.deepStrictEqual(decision.close.map((entry) => entry.file), [lintKey('ctm-lint', cmd), lintKey('memda-lint', cmd)]);
    assert.deepStrictEqual(decision.open, [lintKey('oss-isolation-lint', cmd)]);
  });

  test('a green phase WITHOUT this command’s PASS row stays open (absence is not evidence)', () => {
    const run = { ...runFacts(), ...mainRedClose.lintFactsFromLog(['[test-gate] >>> ctm-lint', '[test-gate] PASS  ctm-lint (1s wall)'].join('\n')) };
    const file = lintKey('ctm-lint', 'node ../bin/missing-lint.js');
    assert.deepStrictEqual(mainRedClose.runMainRedCloseDecision({ records: [{ file }], run }), { close: [], open: [file] });
  });

  test('a phase identity closes only when that phase ran green', () => {
    const run = {
      ...runFacts(),
      ...mainRedClose.lintFactsFromLog([
        '[test-gate] >>> export-layout',
        '[test-gate] PASS  export-layout (1s wall)',
        '[test-gate] >>> ctm-unit',
        '[test-gate] FAIL  ctm-unit (exit 1, 2s wall)',
      ].join('\n')),
    };
    const decision = mainRedClose.runMainRedCloseDecision({
      records: [{ file: phaseKey('export-layout') }, { file: phaseKey('ctm-unit') }, { file: phaseKey('privacy') }],
      run,
    });
    assert.deepStrictEqual(decision.close, [{ file: phaseKey('export-layout'), evidence: '[test-gate] PASS export-layout' }]);
    assert.deepStrictEqual(decision.open, [phaseKey('ctm-unit'), phaseKey('privacy')]);
  });

  test('a legacy raw lint record keeps mainRedCloseDecision’s behaviour exactly', () => {
    const raw = 'node ../bin/file-size-lint.js --config lint/file-size.config.json';
    const pass = `[lint-parallel] PASS ${raw} (42ms)`;
    assert.deepStrictEqual(
      mainRedClose.runMainRedCloseDecision({ records: [{ file: raw }], run: { ...runFacts(), ...mainRedClose.lintFactsFromLog(pass) } }),
      { close: [{ file: raw, evidence: pass }], open: [] });
    assert.deepStrictEqual(
      mainRedClose.runMainRedCloseDecision({ records: [{ file: raw }], run: { ...runFacts(), ...mainRedClose.lintFactsFromLog(`[lint-parallel] FAIL ${raw}`) } }),
      { close: [], open: [raw] });
    assert.deepStrictEqual(mainRedClose.runMainRedCloseDecision({ records: [{ file: raw }], run: runFacts() }), { close: [], open: [raw] });
  });

  test('an identity this run both failed and recorded red stays open', () => {
    const file = testKey(CTM_TEST);
    const run = runFacts({ ranTestFiles: new Set([CTM_TEST]), passedTestFiles: new Set([CTM_TEST]), failedTestFiles: new Set([CTM_TEST]) });
    assert.deepStrictEqual(mainRedClose.runMainRedCloseDecision({ records: [{ file }], run }), { close: [], open: [file] });
    // An identity kind this module never wrote is not guessed at: it falls to the raw rule and stays open.
    const unknown = keyOf({ kind: 'egress', phase: 'x', key: 'y' });
    assert.deepStrictEqual(mainRedClose.runMainRedCloseDecision({ records: [{ file: unknown }], run: runFacts() }), { close: [], open: [unknown] });
  });

  test('testFactsFromRun maps the runner’s verdicts: only PASS closes; CACHED/FLAKY/QUARANTINED/SKIPPED/FAIL never do', async () => {
    const root = mkTmp('main-red-close-facts-');
    const dir = path.join(root, 'evidence', 'verify-main-deadbeef0000', 'node-evidence.abcdef', 'ctm-unit');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({
      verdict: 'FAIL',
      tests: [
        { file: 'tests/pass.test.js', verdict: 'PASS' },
        { file: 'tests/cached.test.js', verdict: 'CACHED' },
        { file: 'tests/flaky.test.js', verdict: 'FLAKY' },
        { file: 'tests/quarantined.test.js', verdict: 'QUARANTINED' },
        { file: 'tests/skipped.test.js', verdict: 'SKIPPED' },
        { file: 'tests/failed.test.js', verdict: 'FAIL' },
      ],
    }));
    const facts = await mainRedClose.testFactsFromRun(root, 'verify-main-deadbeef0000');
    assert.deepStrictEqual([...facts.passedTestFiles], [`${CTM_REL}/tests/pass.test.js`]);
    assert.strictEqual(facts.ranTestFiles.size, 6, 'every row RAN, whatever its verdict');
    assert.deepStrictEqual([...facts.failedTestFiles], [`${CTM_REL}/tests/failed.test.js`]);
    // A run with no evidence root is "no facts", never a throw.
    assert.strictEqual((await mainRedClose.testFactsFromRun(root, 'verify-main-none')).passedTestFiles.size, 0);
  });
});

// ================================================================================================
// A ledger-only QUARANTINE train skips the admission lint
// ================================================================================================
//
// merge-first.js asks `lib/landing/quarantine-fast-admit` before its one lint pass: when EVERY member is
// a `kind: 'quarantine'` job AND every path changed in `base..train` is a `quarantine.json`, there is no
// member CODE to judge — the ledger was already validated by the builder (`auto-quarantine.js`
// `ledgerRefusalReason` → the shared `tools/quarantine-lib.js#validateQuarantine`). The predicate lives in
// its own module (merge-first.js is at its 1500-line cap); these cases pin its answers.
describe('ledgerOnlyQuarantineTrain skips the admission lint only for a ledger-only quarantine train', () => {
  const fastAdmitLib = require('../lib/landing/quarantine-fast-admit');
  // The ledger path is gate.js's rule, asked of gate.js — never a second literal list.
  const LEDGER = gate.QUARANTINE_LEDGER_REL;
  const entry = (n) => ({ file: `${n}.test.js`, test: `the flaky ${n}`, owner: 'landing', expires: '2099-01-01T00:00:00.000Z' });
  const ledger = (entries) => `${JSON.stringify({ entries }, null, 2)}\n`;
  const member = (kind = 'quarantine') => ({ job: { kind } });
  // Commit `files` on the scratch repo (`world.repo`'s worktree is clean); returns the tip — the train.
  function commitOnMain(repo, files, message) {
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), content);
    }
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', message]);
    return runOk(repo, ['rev-parse', 'HEAD']).trim();
  }
  const ask = (w, train, inTrain) => fastAdmitLib.ledgerOnlyQuarantineTrain({ workdir: w.repo, base: w.base, train, inTrain });

  test('skip: a quarantine train that changes only a quarantine.json', () => {
    const w = mkWorld();
    const res = ask(w, commitOnMain(w.repo, { [LEDGER]: ledger([entry('a')]) }, 'q'), [member()]);
    assert.strictEqual(res.skip, true, res.reason);
  });

  test('no skip: a train that also changes a non-ledger path', () => {
    const w = mkWorld();
    const train = commitOnMain(w.repo, { [LEDGER]: ledger([entry('a')]), 'src/x.js': '// code\n' }, 'q+c');
    const res = ask(w, train, [member()]);
    assert.strictEqual(res.skip, false, res.reason);
    assert.match(res.reason, /not a quarantine ledger/, 'the reason names the offending path count');
  });

  test('no skip: a non-quarantine member is a stranger to the fast path', () => {
    const w = mkWorld();
    const res = ask(w, commitOnMain(w.repo, { [LEDGER]: ledger([entry('a')]) }, 'q'), [member('job'), member()]);
    assert.strictEqual(res.skip, false, res.reason);
  });

  test('no skip: LAND_QUARANTINE_FAST_ADMIT=0 disables it even for a perfect train', () => {
    const w = mkWorld();
    const train = commitOnMain(w.repo, { [LEDGER]: ledger([entry('a')]) }, 'q');
    withEnv('LAND_QUARANTINE_FAST_ADMIT', '0', () => {
      assert.strictEqual(ask(w, train, [member()]).skip, false);
    });
    assert.strictEqual(process.env.LAND_QUARANTINE_FAST_ADMIT, undefined, 'the switch is not left set');
  });

  test('no skip: no members drawn', () => {
    const w = mkWorld();
    const res = ask(w, commitOnMain(w.repo, { [LEDGER]: ledger([entry('a')]) }, 'q'), []);
    assert.strictEqual(res.skip, false, res.reason);
  });
});
