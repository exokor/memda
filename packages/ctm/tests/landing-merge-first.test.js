'use strict';
// Unit acceptance:
// the pure and near-pure parts
// of merge-first — the source default and its two switches, the lint chain the admission runs (the
// GATE's own command, resolved through the layout table, never a directory literal), the failure
// identity an ejection is worded with, the run identity that keeps two verifier runs off one dir and
// one log, and the ONE verifier's "is a run due" decision on real scratch
// repositories. The end-to-end behaviour (admission, ejection, held verifier, FAIL row) is
// `tests-integration/landing-merge-first.test.js`.
//
// Nothing here spawns this repository's gate or suite: the verifier cases only ASK what is due.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const mergeFirst = require('../lib/landing/merge-first');
const admissionFactsModule = require('../lib/landing/admission-facts'); // The admission-facts cluster's own module
const proof = require('../lib/landing/proof');
const failureIdentity = require('../lib/landing/failure-identity');
const gate = require('../lib/landing/gate');
const state = require('../lib/landing/state');
const verifierClaim = require('../lib/landing/verifier-claim');
const postAdvanceLintRerun = require('../lib/landing/post-advance-lint-rerun'); // the post-advance lint re-run
const queue = require('../lib/landing/queue');
const verifyQuarantine = require('../lib/landing/verify-quarantine'); // The verifier's own auto-quarantine wait + pre-gate re-check
const { loadTargetLandingConfig, gatesHash } = require('../lib/landing/config');
const { binDirName } = require('@memda/shared/repo-root');

const { mkTmp, mkWorld, advanceTarget, branchWith, runOk, cleanup, killChildren, gateCount, runnerPids, landingDir, jobs, metricLines } = require('./helpers/landing-world')
  .createWorldRegistry();

// A pid no process holds, for the "stale claim" cases. Found by PROBING with the very predicate the
// claim uses (`state.pidIsAlive`, whose liveness probe is passed in explicitly), not by starting a
// process: this file lives in the unit tier, where a `child_process` require — or a bare spawn call —
// is a placement violation.
function deadPid() {
  for (let pid = 40000; pid < 44000; pid += 1) if (!state.pidIsAlive(pid, process.kill)) return pid;
  throw new Error('no dead pid found to probe with');
}

// The layout, resolved — the project directory and the bin directory are never spelled in this file.
const CTM_DIR = failureIdentity.PHASE_PROJECT['ctm-lint'];
const AGENT_DIR = failureIdentity.PHASE_PROJECT['memda-lint'];
const BIN_DIR = binDirName(path.join(__dirname, '..', 'lib', 'landing'));

afterEach(async () => {
  mergeFirst.verifierReset();
  await killChildren();
});

after(async () => {
  await cleanup();
});

// The switch is read from the environment on every call, so a case saves and restores it itself
// (Nothing at module scope, nothing left behind for the next file in the process).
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
// The source default, and the two ways back to gate-first
// ================================================================================================

describe('the source default and the two switches', () => {
  test('validatedRef names a fence of its own, never the branch it certifies', () => {
    assert.strictEqual(mergeFirst.validatedRef('main'), 'refs/landing/validated/main');
    assert.notStrictEqual(mergeFirst.validatedRef('main'), 'refs/heads/main');
  });

  test('admissionMode is merge-first in source and gate-first on request', () => {
    assert.strictEqual(mergeFirst.admissionMode(undefined), 'merge-first', 'the source default');
    assert.strictEqual(mergeFirst.admissionMode({}), 'merge-first');
    assert.strictEqual(mergeFirst.admissionMode({ admission: 'gate-first' }), 'gate-first');
    assert.deepStrictEqual([...mergeFirst.LINT_PHASES], ['ctm-lint', 'memda-lint', 'oss-lint'], 'the gate phase order');
  });

  test('admitBatchEnabled is on in source and off only on request', () => {
    withEnv('LAND_ADMIT_BATCH', null, () => {
      assert.strictEqual(mergeFirst.admitBatchEnabled(), true, 'the source default is ONE train per draw');
    });
    withEnv('LAND_ADMIT_BATCH', '1', () => {
      assert.strictEqual(mergeFirst.admitBatchEnabled(), true);
    });
    withEnv('LAND_ADMIT_BATCH', '0', () => {
      assert.strictEqual(mergeFirst.admitBatchEnabled(), false, 'the switch back to one member at a time');
    });
    assert.strictEqual(process.env.LAND_ADMIT_BATCH, undefined, 'and the flag is not left set');
  });

  test('admissionEnabled needs the mode AND LAND_MERGE_FIRST, and restores the environment', () => {
    withEnv('LAND_MERGE_FIRST', null, () => {
      assert.strictEqual(mergeFirst.admissionEnabled({ admission: 'merge-first' }), true, 'unset means on');
    });
    withEnv('LAND_MERGE_FIRST', '1', () => {
      assert.strictEqual(mergeFirst.admissionEnabled(undefined), true);
    });
    withEnv('LAND_MERGE_FIRST', '0', () => {
      assert.strictEqual(mergeFirst.admissionEnabled({ admission: 'merge-first' }), false, 'the kill switch');
      assert.strictEqual(mergeFirst.admissionMode({ admission: 'merge-first' }), 'merge-first', 'the mode is unchanged');
    });
    withEnv('LAND_MERGE_FIRST', 'off', () => {
      assert.strictEqual(mergeFirst.admissionEnabled(undefined), false);
    });
    withEnv('LAND_MERGE_FIRST', '1', () => {
      assert.strictEqual(mergeFirst.admissionEnabled({ admission: 'gate-first' }), false, 'the mode alone is enough');
    });
    assert.strictEqual(process.env.LAND_MERGE_FIRST, undefined, 'and the flag is not left set');
  });
});

// ================================================================================================
// The lint phases, as the gate's own commands
// ================================================================================================

describe('the lint chain is the gate’s own command, resolved from the layout', () => {
  function treeCarrying(dirs) {
    const root = mkTmp('landing-merge-lint-');
    for (const dir of dirs) {
      const file = dir === '.' ? path.join(root, 'lint', 'lint-chain.json') : path.join(root, dir, 'lint', 'lint-chain.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{}\n');
    }
    return root;
  }

  function expectedCmd(dir) {
    const prefix = dir === '.' ? '' : '../'.repeat(dir.split('/').length);
    return `node ${prefix}${BIN_DIR}/lint-parallel.js --config lint/lint-chain.json`;
  }

  test('one entry per project that carries the chain, in the gate’s phase order', async () => {
    const root = treeCarrying([CTM_DIR, AGENT_DIR]);
    const chain = await mergeFirst.lintChain(root);
    assert.deepStrictEqual(chain, [
      { phase: 'ctm-lint', dir: CTM_DIR, cmd: expectedCmd(CTM_DIR) },
      { phase: 'memda-lint', dir: AGENT_DIR, cmd: expectedCmd(AGENT_DIR) },
    ]);
    // The command is reached FROM the project directory, so its prefix is one `../` per level of depth.
    assert.strictEqual(chain[0].cmd.split(' ')[1], `${'../'.repeat(CTM_DIR.split('/').length)}${BIN_DIR}/lint-parallel.js`);
  });

  test('a tree carrying no chain yields no phase', async () => {
    assert.deepStrictEqual(await mergeFirst.lintChain(treeCarrying([])), []);
  });

  test('lintIdentity names the phase, the command and the violation lines the wake text re-runs', () => {
    const entry = { phase: 'ctm-lint', dir: CTM_DIR, cmd: expectedCmd(CTM_DIR) };
    const run = { status: 1, output: 'noise\n  - a.js: 12 exceeds ceiling 10\n* b.js: 3 exceeds ceiling 1\n' };
    const identity = mergeFirst.lintIdentity(entry, run);
    assert.deepStrictEqual(identity, {
      kind: 'lint',
      phase: 'ctm-lint',
      key: expectedCmd(CTM_DIR),
      project: CTM_DIR,
      detail: ['a.js: 12 exceeds ceiling 10', 'b.js: 3 exceeds ceiling 1'],
    });
    assert.strictEqual(failureIdentity.identityKey(identity), `lint\u0000ctm-lint\u0000${expectedCmd(CTM_DIR)}`);
  });
});

// ================================================================================================
// When the ONE verifier is due
// ================================================================================================

describe('the ONE verifier is due only for an ungated newest tip', () => {
  function ctxFor(world) {
    const root = landingDir(world);
    fs.mkdirSync(root, { recursive: true });
    return { cwd: world.repo, root, common: path.join(world.repo, '.git') };
  }

  test('nothing is due while nothing was admitted and no fence exists', () => {
    const world = mkWorld();
    const ctx = ctxFor(world);
    assert.strictEqual(mergeFirst.verifierNeeded(ctx), null);
    assert.strictEqual(mergeFirst.verifierTick(ctx, null), null, 'and no run is started');
    assert.strictEqual(mergeFirst.verifierSettled(), null);
    assert.strictEqual(mergeFirst.verifierState().running, false);
  });

  test('a fence behind the tip makes the newest tip due, over the delta since the fence', () => {
    const world = mkWorld();
    const ctx = ctxFor(world);
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    const moved = advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    const due = mergeFirst.verifierNeeded(ctx);
    assert.ok(due, 'the fence is behind the tip');
    assert.strictEqual(due.target, 'main');
    assert.strictEqual(due.tip, moved);
    assert.strictEqual(due.validated, world.base);
    assert.strictEqual(due.base, world.base, 'the delta is measured from the last verified tip');

    // …and once the fence IS the tip there is nothing left to catch up on.
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', moved]);
    assert.strictEqual(mergeFirst.verifierNeeded(ctx), null, 'the tip is the verified tip');
  });

  test('a tip whose tree a gate already PASSed advances the fence with NO run (cached PASS)', async () => {
    // Gate-first landings carry a cached PASS, and the pre-fix `verifierNeeded` answered
    // null for them — the fence froze 11 commits behind and every origin publish was held.
    mergeFirst.verifierReset();
    const world = mkWorld();
    const ctx = ctxFor(world);
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    const moved = advanceTarget(world, 'other.txt', 'moved\n', 'main: a gate-first train landed');
    const config = loadTargetLandingConfig(world.repo);
    gate.recordVerdict(ctx.root, {
      tree: runOk(world.repo, ['rev-parse', `${moved}^{tree}`]).trim(),
      gatesHash: gatesHash(config.gates),
      verdict: 'PASS',
    });
    const due = mergeFirst.verifierNeeded(ctx);
    assert.ok(due && due.cachedPass, 'a cached PASS under the same gates hash makes the tip due WITHOUT a run');
    const published = [];
    assert.strictEqual(mergeFirst.verifierTick(ctx, null, { afterValidated: async (_ctx, args) => { published.push(args.tip); } }), moved);
    const result = await mergeFirst.verifierSettled();
    assert.strictEqual(result.verdict, 'PASS');
    assert.strictEqual(result.cached, true, 'no gate ran');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'refs/landing/validated/main']).trim(), moved, 'the fence advanced onto the tip');
    assert.deepStrictEqual(published, [moved], 'and the origin half published exactly that tip');
    assert.strictEqual(mergeFirst.verifierNeeded(ctx), null, 'after which nothing is due');
    mergeFirst.verifierReset();
  });

  test('an unreadable target is not an error, it is simply not due', () => {
    const empty = mkTmp('landing-merge-bare-');
    assert.strictEqual(mergeFirst.verifierNeeded({ cwd: empty, root: empty, common: empty }), null);
    mergeFirst.verifierReset();
    assert.deepStrictEqual(mergeFirst.verifierState(), { running: false, admitted: [], attempted: [], last: null });
  });
});

// ================================================================================================
// The fence decision rules, in one place (pure)
// ================================================================================================

// The fence decision's truth table. PURE — no repository, no gate, no clock — so every
// row of the rule is stated in one place and `runVerifier` only has to obey it.
describe('fenceDecision is the whole "does this result move the fence?" rule', () => {
  const V = 'a'.repeat(40);

  test('a PASS advances, whatever else is true', () => {
    assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'PASS' }), 'advance');
    assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'PASS', newIdentities: [], validated: V }), 'advance');
    withEnv('LAND_NO_NEW_FAILURES', '0', () => {
      assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'PASS', validated: V }), 'advance', 'the kill switch never blocks a PASS');
    });
  });

  test('a FAIL whose identities all fail at V too advances — "no new failures", not "all green"', () => {
    assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities: ['x'], newIdentities: [], validated: V }), 'advance_no_new');
    // A FAIL that names no failure is unattributable: nothing proves it is old debt, so it holds.
    assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities: [], newIdentities: [], validated: V }), 'hold');
    assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', newIdentities: [], validated: V }), 'hold');
  });

  test('a FAIL with one new identity holds, and no V / an unmeasured FAIL / a non-FAIL hold too', () => {
    assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', newIdentities: ['x'], validated: V }), 'hold');
    assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', newIdentities: [], validated: null }), 'hold',
      'with no V there is nothing the identities can be base-red AT');
    assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', newIdentities: null, validated: V }), 'hold',
      'a classification that never reached a verdict is not a clean bill of health');
    assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities: ['x'], validated: V }), 'hold');
    assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'INCONCLUSIVE', newIdentities: [], validated: V }), 'hold');
    assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'ERROR', newIdentities: [], validated: V }), 'hold');
    assert.strictEqual(mergeFirst.fenceDecision({}), 'hold');
  });

  test('LAND_NO_NEW_FAILURES=0 restores PASS-only', () => {
    withEnv('LAND_NO_NEW_FAILURES', '0', () => {
      assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities: ['x'], newIdentities: [], validated: V }), 'hold');
    });
    withEnv('LAND_NO_NEW_FAILURES', null, () => {
      assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities: ['x'], newIdentities: [], validated: V }), 'advance_no_new',
        'unset means on (the source default)');
    });
  });
});

// The fence starts where the fleet already is. The world is a real repository with a
// real bare "origin", because "is that commit an ancestor of the target" is a git question.
describe('bootstrap the fence at origin', () => {
  function worldWithOrigin() {
    const world = mkWorld();
    const originDir = path.join(world.dir, 'origin.git');
    runOk(world.dir, ['init', '-q', '--bare', originDir]);
    runOk(world.repo, ['remote', 'add', 'origin', originDir]);
    runOk(world.repo, ['push', '-q', 'origin', 'main']);
    return { ...world, originDir };
  }

  test('no fence + an origin/<target> that is an ancestor of the target creates it there', () => {
    const world = worldWithOrigin();
    const originSha = runOk(world.originDir, ['rev-parse', 'main']).trim();
    const moved = advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    assert.strictEqual(mergeFirst.validatedTip(world.repo, 'main'), null, 'nothing has fenced this box yet');

    const created = mergeFirst.bootstrapValidated(world.repo, 'main');
    assert.deepStrictEqual(created, { created: true, sha: originSha, reason: 'created' });
    assert.strictEqual(mergeFirst.validatedTip(world.repo, 'main'), originSha, 'the fence is origin, not the newer main');
    assert.strictEqual(moved, runOk(world.repo, ['rev-parse', 'main']).trim());

    // …and it is a ONE-shot: a second runner start finds the fence and leaves it alone.
    assert.deepStrictEqual(mergeFirst.bootstrapValidated(world.repo, 'main'), { created: false, sha: originSha, reason: 'exists' });
  });

  test('LAND_FENCE_BOOTSTRAP=0, no remote, and a non-ancestor origin all decline', () => {
    const world = worldWithOrigin();
    withEnv('LAND_FENCE_BOOTSTRAP', '0', () => {
      assert.deepStrictEqual(mergeFirst.bootstrapValidated(world.repo, 'main'), { created: false, sha: null, reason: 'flag_off' });
    });

    const bare = mkWorld();
    assert.deepStrictEqual(mergeFirst.bootstrapValidated(bare.repo, 'main'), { created: false, sha: null, reason: 'no_remote' });

    // A remote-tracking ref that is NOT an ancestor of the target (someone rewrote origin) is not a
    // fence this box may adopt: publishing would then go behind what origin holds.
    const ahead = branchWith(world.repo, 'side', 'side.txt', 'side\n');
    runOk(world.repo, ['update-ref', 'refs/remotes/origin/main', ahead]);
    assert.deepStrictEqual(mergeFirst.bootstrapValidated(world.repo, 'main'), { created: false, sha: null, reason: 'not_ancestor' });
    assert.strictEqual(mergeFirst.validatedTip(world.repo, 'main'), null, 'and nothing was written');
  });
});

// The stale-fence observation and the read that decides. The clock is passed in, so the
// window is arithmetic rather than a sleep.
describe('a fence behind its target goes stale, in the window or after three runs', () => {
  function observed() {
    const world = mkWorld();
    const root = landingDir(world);
    fs.mkdirSync(root, { recursive: true });
    const tip = advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    return { world, root, tip, v: world.base };
  }

  test('inside the window nothing is stale; past it the observation is reported', () => {
    const { world, root, tip, v } = observed();
    const now = Date.now();
    mergeFirst.noteFenceObservation(root, { validated: v, tip, verdict: 'FAIL', identities: ['id-1'], advanced: false, now: now - 5000 });

    assert.strictEqual(mergeFirst.fenceStaleness(root, world.repo, 'main', now), null, 'the default window is two hours');
    withEnv('LAND_FENCE_STALE_MS', '1000', () => {
      const stale = mergeFirst.fenceStaleness(root, world.repo, 'main', now);
      assert.ok(stale, 'five seconds behind a one-second window');
      assert.strictEqual(stale.validated, v);
      assert.strictEqual(stale.behind, 1);
      assert.strictEqual(stale.reason, 'window');
      assert.strictEqual(stale.lastVerdict, 'FAIL');
      assert.deepStrictEqual(stale.identities, ['id-1']);
      assert.strictEqual(typeof stale.since, 'string');
    });
  });

  test('three consecutive runs that left V where it was are stale whatever the clock says', () => {
    const { world, root, tip, v } = observed();
    const now = Date.now();
    for (let run = 0; run < 3; run += 1) {
      mergeFirst.noteFenceObservation(root, { validated: v, tip, verdict: 'FAIL', identities: [], advanced: false, now });
    }
    const stale = mergeFirst.fenceStaleness(root, world.repo, 'main', now);
    assert.ok(stale, 'three runs, no movement');
    assert.strictEqual(stale.reason, 'unchanged_runs');
    assert.strictEqual(stale.behind, 1);
  });

  test('an advanced fence, a current fence, and no observation at all are never stale', () => {
    const { world, root, tip, v } = observed();
    const now = Date.now();
    assert.strictEqual(mergeFirst.fenceStaleness(root, world.repo, 'main', now), null, 'no run has observed anything yet');

    mergeFirst.noteFenceObservation(root, { validated: v, tip, verdict: 'PASS', identities: [], advanced: true, now });
    assert.strictEqual(JSON.parse(fs.readFileSync(mergeFirst.fenceStatePath(root), 'utf8')).validated, tip, 'the fence moved onto the gated tip');
    assert.strictEqual(mergeFirst.fenceStaleness(root, world.repo, 'main', now), null, 'V IS the target');
    // …and V != target with nothing newer to say still holds the observation, not the alarm.
    mergeFirst.noteFenceObservation(root, { validated: v, tip, verdict: 'FAIL', identities: [], advanced: false, now: now - 5000 });
    assert.strictEqual(mergeFirst.fenceStaleness(root, world.repo, 'main', now), null);
  });
});

// ================================================================================================
// The run's identity, and what the runner waits on
// ================================================================================================

describe('a run is identified by target AND tip, and the runner waits on it', () => {
  test('two tips never share a run dir or a run log', () => {
    const first = 'a'.repeat(40);
    const second = `${'a'.repeat(11)}b${'a'.repeat(28)}`;
    assert.strictEqual(mergeFirst.verifierJobId('main', first), `verify-main-${'a'.repeat(12)}`);
    assert.notStrictEqual(mergeFirst.verifierJobId('main', first), mergeFirst.verifierJobId('main', second),
      'the log is `landing/logs/<id>.log`, so distinct tips must yield distinct ids');
    assert.notStrictEqual(mergeFirst.verifierJobId('main', first), mergeFirst.verifierJobId('other', first),
      'and a distinct target is a distinct fence');
  });

  test('nothing is in flight before a run starts, so the runner has nothing to wait for', () => {
    mergeFirst.verifierReset();
    assert.strictEqual(mergeFirst.verifierInFlight(), null);
    const world = mkWorld();
    const root = landingDir(world);
    fs.mkdirSync(root, { recursive: true });
    assert.strictEqual(mergeFirst.idleWait(root), null, 'no verifier run and no target-dirty hold: the lease may go');
  });
});

describe('merge-first follow-ups — the lint_inconclusive retry bound', () => {
  test('a job is gated (not re-admitted) once its admission lint was inconclusive twice', () => {
    assert.strictEqual(mergeFirst.inconclusiveExhausted({}), false, 'never inconclusive');
    assert.strictEqual(mergeFirst.inconclusiveExhausted({ lintInconclusive: 1 }), false, 'one more admission is allowed');
    assert.strictEqual(mergeFirst.inconclusiveExhausted({ lintInconclusive: 2 }), true, 'the bound: gated from now on');
    assert.strictEqual(mergeFirst.inconclusiveExhausted({ lintInconclusive: 'x' }), false, 'a malformed count is no count');
    assert.strictEqual(mergeFirst.inconclusiveExhausted(null), false);
  });
});

// ================================================================================================
// WIDEN THE CHEAP
// ROUTE.
//
// The decision `admitMembers` reads is `admissionFacts`: does this member's tip merge onto the target
// as it is now, and does the proof chain for the tip hold? The fix widens the second half (the cumulative
// cover rule — `lib/landing/proof-chain.js`, `lib/landing/proof.js`), so a member whose only evidence
// is a proof taken against a base at or below the train's base is ADMITTED instead of being handed to
// the gate. The spy is this world's own: the gate is `fixtures/landing/gate-sentinel.sh` and it writes
// `gate-count` / `gates.log` / `runner-pids.txt`, so "no gate process started" is a file read, not a
// mock.
// ================================================================================================

// A two-commit branch off main's tip, in its own worktree (so main keeps its own checkout), returning
// the tip. Two commits on purpose: a one-commit branch's tip proof is the (tree, first parent) pair the
// per-commit rule has always accepted, so it would not exercise the cover rule at all.
function twoCommitBranch(world, name) {
  const dir = path.join(world.dir, name);
  runOk(world.repo, ['worktree', 'add', '-q', '-b', name, dir, 'main']);
  fs.writeFileSync(path.join(dir, `${name}-1.txt`), 'one\n');
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', `${name}: one`]);
  fs.writeFileSync(path.join(dir, `${name}-2.txt`), 'two\n');
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', `${name}: two`]);
  const tip = runOk(dir, ['rev-parse', 'HEAD']).trim();
  runOk(world.repo, ['worktree', 'remove', '--force', dir]);
  return tip;
}

function treeOfCommit(repo, rev) {
  return runOk(repo, ['rev-parse', `${rev}^{tree}`]).trim();
}

describe('a covered chain takes the cheap route, with no gate process', () => {
  test('a two-commit job whose only proof is cumulative is ADMITTED, and nothing gates', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const config = loadTargetLandingConfig(world.repo);
    const hash = gatesHash(config.gates);
    const tip = twoCommitBranch(world, 'wp2-job');
    // main moves on AFTER the branch was cut, so the branch's plan base is strictly BELOW the train's
    // base — the shape the census found (`unproven_commits` rows on Box B).
    const moved = advanceTarget(world, 'moved.txt', 'moved\n', 'main: somebody else landed');

    // `LAND_FIRST=0` on the admission reads below: this case pins the PROOF-gated admission, which is
    // what the cover rule widens. Land-first is ON in source (lib/landing/land-first.js), and
    // under it the proof chain is evidence recorded on the row and
    // never a condition — so the refusal asserted here is exactly the shape land-first documents as
    // "today's merge-first admission, byte for byte" (`LAND_FIRST=0`). main's own
    // `tests/landing-land-first.test.js` covers the land-first reading of the same job.
    const before = withEnv('LAND_FIRST', '0', () => mergeFirst.admissionFacts({ workdir: world.repo, root, job: { id: 'wp2-job', tip }, config }));
    assert.strictEqual(before.ok, false, 'the pre-change rule refuses it: two commits, no pair proof');
    assert.strictEqual(before.reason, 'unproven_commits');
    assert.strictEqual(before.missing, 2, 'both commits of the branch');

    // The cumulative proof: the tip's tree measured from the branch point — a base strictly below the
    // train's base, which is what a gate run (or a train that fast-forwarded) records.
    proof.recordProof(root, {
      tree: treeOfCommit(world.repo, tip),
      planBaseTree: treeOfCommit(world.repo, world.base),
      gatesHash: hash,
      verdict: 'PASS',
      source: 'train',
      commit: tip,
      seconds: 1,
      at: new Date().toISOString(),
    });

    const after = withEnv('LAND_FIRST', '0', () => mergeFirst.admissionFacts({ workdir: world.repo, root, job: { id: 'wp2-job', tip }, config }));
    assert.strictEqual(after.ok, true, 'the covered member is admitted');
    assert.strictEqual(after.checked, 2, 'the chain it proved has both commits in it');
    assert.strictEqual(after.base, moved, 'the train is built on the target AS IT IS NOW');
    assert.match(after.tree, /^[0-9a-f]{40}$/, 'and it names the tree it would land');
    // The spy's gate is this world\'s sentinel script, and it records every run it performs.
    assert.strictEqual(gateCount(world), 0, 'no gate process ran for this admission');
    assert.deepStrictEqual(runnerPids(world), [], 'and no runner was spawned to run one');
  });

  test('golden: with the rule off the same job falls back to unproven_commits', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const config = loadTargetLandingConfig(world.repo);
    const tip = twoCommitBranch(world, 'wp2-job-off');
    advanceTarget(world, 'moved.txt', 'moved\n', 'main: somebody else landed');
    proof.recordProof(root, {
      tree: treeOfCommit(world.repo, tip),
      planBaseTree: treeOfCommit(world.repo, world.base),
      gatesHash: gatesHash(config.gates),
      verdict: 'PASS',
      source: 'train',
      commit: tip,
      seconds: 1,
      at: new Date().toISOString(),
    });
    // Both switches pinned: `LAND_PROOF_COVER=0` is the rule under test, and `LAND_FIRST=0` is what
    // makes the proof chain a condition at all (see the case above).
    withEnv('LAND_FIRST', '0', () => withEnv('LAND_PROOF_COVER', '0', () => {
      const facts = mergeFirst.admissionFacts({ workdir: world.repo, root, job: { id: 'wp2-job-off', tip }, config });
      assert.strictEqual(facts.ok, false, 'the switch restores byte-identical earlier admission');
      assert.strictEqual(facts.reason, 'unproven_commits');
      assert.strictEqual(facts.missing, 2);
    }));
  });
});

// ================================================================================================
// The admission-facts cluster (proofKeyOf,
// admissionFacts, ADMISSION_VERDICTS, recordAdmission) lives in its own module now: merge-first.js sits
// at its 1500-line cap, so the one self-contained block was moved out whole and merge-first.js
// re-exports the two it publishes. The proof that nothing was rewritten, only relocated, is IDENTITY —
// `admissionFacts`/`recordAdmission` are the module's own function objects, which a re-implementation
// that merely behaves the same would fail. The two behavioural readings of the same seam are the one
// block above and `tests/landing-land-first.test.js`.
// ================================================================================================

describe('the admission-facts cluster is the module’s own, re-exported by identity', () => {
  test('the seam hands out the module’s own function objects', () => {
    assert.strictEqual(mergeFirst.admissionFacts, admissionFactsModule.admissionFacts, 'the documented test seam is the module’s own function');
    assert.strictEqual(mergeFirst.recordAdmission, admissionFactsModule.recordAdmission);
  });

  test('the module carries the moved cluster and nothing else', () => {
    assert.deepStrictEqual(
      Object.keys(admissionFactsModule).sort(),
      ['ADMISSION_VERDICTS', 'admissionFacts', 'proofKeyOf', 'recordAdmission'],
      'exactly the four moved declarations — no new helper, no new abstraction',
    );
    assert.deepStrictEqual(admissionFactsModule.ADMISSION_VERDICTS, {
      landed: 'ADMITTED', ejected: 'EJECTED', refused: 'REFUSED', not_admitted: 'GATE_FIRST',
      // queue self-heal: the admission-rule registry's two receipts (bypass, open breaker)
      bypassed_self_repair: 'BYPASSED_SELF_REPAIR', suspended: 'SUSPENDED',
    });
    assert.ok(Object.isFrozen(admissionFactsModule.ADMISSION_VERDICTS), 'the verdict table is frozen, as it was');
  });
});

// ================================================================================================
// The combination test
// pass's pure parts. The behaviour (the gate on the train, the eject, the gate-first fallback) is
// `tests-integration/landing-merge-first-refresh.test.js`; nothing here spawns a gate.
// ================================================================================================

describe('the test pass on the combination: the switch, the run id and the skip', () => {
  test('LAND_MERGE_FIRST_TESTS is on in source with LAND_FIRST=0 and off only on request, read per call', () => {
    // Land first, test after: the default-on admission pass is the
    // `LAND_FIRST=0` shape; under land-first the default is OFF (the verifier tests after) and
    // `LAND_MERGE_FIRST_TESTS=1` still forces it — see the land-first block below.
    withEnv('LAND_FIRST', '0', () => withEnv('LAND_MERGE_FIRST_TESTS', null, () => {
      assert.strictEqual(mergeFirst.testsEnabled(), true, 'the source default tests the combination');
    }));
    withEnv('LAND_FIRST', null, () => withEnv('LAND_MERGE_FIRST_TESTS', null, () => {
      assert.strictEqual(mergeFirst.testsEnabled(), false, 'land-first: the admission does not test, the verifier tests after');
    }));
    withEnv('LAND_FIRST', null, () => withEnv('LAND_MERGE_FIRST_TESTS', '1', () => {
      assert.strictEqual(mergeFirst.testsEnabled(), true, 'land-first: LAND_MERGE_FIRST_TESTS=1 forces the pass');
    }));
    withEnv('LAND_MERGE_FIRST_TESTS', '1', () => {
      assert.strictEqual(mergeFirst.testsEnabled(), true);
    });
    withEnv('LAND_MERGE_FIRST_TESTS', '0', () => {
      assert.strictEqual(mergeFirst.testsEnabled(), false, 'the lint-only admission, restored');
    });
    withEnv('LAND_MERGE_FIRST_TESTS', 'off', () => {
      assert.strictEqual(mergeFirst.testsEnabled(), false);
    });
    assert.strictEqual(process.env.LAND_MERGE_FIRST_TESTS, undefined, 'and the flag is not left set');
  });

  test('the run is identified as the ADMISSION’s own, never as a member’s', () => {
    assert.strictEqual(mergeFirst.admitTestsJobId('train-abc'), 'admit-tests-train-abc');
    assert.ok(mergeFirst.admitTestsJobId('abc').startsWith('admit-tests-'), 'a reader can tell it from a member id');
  });

  test('a one-member train that IS the member’s own tip has nothing to test; every other train does', () => {
    const job = (id, tip) => ({ job: { id, tip } });
    // The fast-forward case `deps.fastPathApplies` routes to `runJobInner`'s PROVEN landing: the tree is
    // the member's own, which its commit gate already proved.
    assert.strictEqual(mergeFirst.combinationToTest({ train: 'ff' }, [job('m1', 'ff')]), false, 'base is an ancestor: nothing new');
    // A merge onto a moved target, and every multi-member train, IS a combination.
    assert.strictEqual(mergeFirst.combinationToTest({ train: 'merge' }, [job('m1', 'tip')]), true, 'the target moved: test it');
    assert.strictEqual(mergeFirst.combinationToTest({ train: 'merge' }, [job('m1', 'tip'), job('m2', 'tip2')]), true, 'two members: test it');
    assert.strictEqual(mergeFirst.combinationToTest({ train: 'tip' }, [job('m1', 'tip'), job('m2', 'tip2')]), true, 'two members, even when one tip is the train');
  });

  test('the row block carries the verdict and the counts, and nothing at all when no pass ran', () => {
    assert.strictEqual(mergeFirst.testsRow(null), null);
    assert.strictEqual(mergeFirst.testsRow({ ran: false, verdict: null }), null, 'the flag off: no field, never zeros');
    assert.deepStrictEqual(
      mergeFirst.testsRow({ ran: true, verdict: 'PASS', seconds: 12.5, cached: 7, executed: 3, failures: [], logPath: '/tmp/x.log' }),
      { verdict: 'PASS', seconds: 12.5, cached: 7, executed: 3 },
      'the compact form the admission row carries',
    );
    assert.deepStrictEqual(
      mergeFirst.testsRow({ ran: true, verdict: 'INCONCLUSIVE', seconds: 1, cached: null, executed: null }),
      { verdict: 'INCONCLUSIVE', seconds: 1, cached: null, executed: null },
      'a gate that wrote no selection record reports null counts, never 0',
    );
  });
});

// ================================================================================================
// handoff fix — the CROSS-PROCESS verifier claim
// ================================================================================================
//
// The `verifier` object above is per PROCESS. A handoff (`bin/land.js` `drain`: main's landing code
// moved, so the runner releases the lease and starts a successor on the new code) hands the queue to a
// process that shares neither that object nor the lease. Without an on-disk claim that successor would
// re-run the very tip the departing runner is still gating (the overlapping-runs incident recorded at
// `verifierInFlight`). The claim on disk is what stops it, so these cases drive it directly; the gate
// itself is stubbed, because its lifecycle is the subject here and a real landing gate is an hour.

describe('handoff fix — the verifier claim keeps a successor off an in-flight run', () => {
  function ctxFor(world) {
    const root = path.join(world.repo, '.git', 'landing');
    fs.mkdirSync(root, { recursive: true });
    return { cwd: world.repo, root, common: path.join(world.repo, '.git') };
  }

  // A repository whose fence is behind its tip: exactly the state that makes a verifier run due.
  function dueWorld() {
    mergeFirst.verifierReset();
    const world = mkWorld();
    const ctx = ctxFor(world);
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    const moved = advanceTarget(world, 'other.txt', 'moved\n', 'main: the tip nobody has verified');
    return { world, ctx, moved };
  }

  // The gate, stubbed for the lifetime of one test only.
  function stubGate(t, runGate) {
    const saved = gate.runGate;
    t.after(() => { gate.runGate = saved; });
    gate.runGate = runGate;
  }

  function passingGate(gateCtx) {
    fs.writeFileSync(gateCtx.logFile, '[gate] fixture: not a real gate\n');
    return { verdict: 'PASS', reason: null, seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'gates-hash', selection: null, shadow: null };
  }

  test('a foreign LIVE claim makes nothing due, starts no run, and keeps the successor waiting', async () => {
    const { ctx, moved } = dueWorld();
    assert.ok(mergeFirst.verifierNeeded(ctx), 'the tip is due while no claim stands');
    verifierClaim.acquire(ctx.root, { tip: moved, pid: process.ppid });
    assert.strictEqual(verifierClaim.foreignLive(ctx.root).pid, process.ppid, 'another live process holds it');

    assert.strictEqual(mergeFirst.verifierNeeded(ctx), null, 'nothing is due while another live run holds the claim');
    assert.strictEqual(mergeFirst.verifierTick(ctx, null), null, 'and no run is started');
    assert.strictEqual(mergeFirst.verifierSettled(), null, 'there is nothing in flight in THIS process');
    assert.strictEqual(mergeFirst.verifierState().running, false);
    assert.deepStrictEqual(mergeFirst.idleWait(ctx.root), { kind: 'verifier', tip: moved },
      'the successor keeps its lease and keeps polling');

    // …and the moment that run settles (its claim goes), the newest tip is due HERE.
    assert.strictEqual(await verifierClaim.release(ctx.root, process.ppid), true);
    assert.strictEqual(mergeFirst.verifierNeeded(ctx).tip, moved, 'and then the successor verifies the newest tip');
  });

  test('a STALE claim (dead pid) is ignored: the tick starts its run', async (t) => {
    const { ctx, moved } = dueWorld();
    const dead = deadPid();
    verifierClaim.acquire(ctx.root, { tip: moved, pid: dead });
    assert.strictEqual(state.pidIsAlive(dead, process.kill), false, 'the probe pid is not alive');
    assert.strictEqual(verifierClaim.foreignLive(ctx.root), null, 'a claim naming a dead pid is not a live foreign holder');
    assert.ok(mergeFirst.verifierNeeded(ctx), 'so the tip is still due');

    const gates = [];
    stubGate(t, async (gateCtx) => { gates.push(gateCtx); return passingGate(gateCtx); });
    assert.strictEqual(mergeFirst.verifierTick(ctx, null), moved, 'the tick starts its run over the stale claim');
    assert.strictEqual(verifierClaim.read(ctx.root).pid, process.pid, 'and the stale record was overwritten by ours');
    assert.strictEqual(verifierClaim.read(ctx.root).tip, moved);
    assert.strictEqual((await mergeFirst.verifierSettled()).verdict, 'PASS');
    assert.strictEqual(gates.length, 1, 'exactly one gate ran');
    assert.strictEqual(verifierClaim.read(ctx.root), null, 'and the claim is gone once the run settled');
  });

  test('`land verify` (verifyOnce) refuses foreign_verifier while a lease-free runner holds the claim', async (t) => {
    const { ctx, moved } = dueWorld();
    // The handoff shape: the departing runner released the lease but is still verifying, so the lease
    // `verify-cli` checks is free — only the claim says a run is in flight.
    verifierClaim.acquire(ctx.root, { tip: moved, pid: process.ppid });
    const facts = mergeFirst.verifierDue(ctx);
    assert.strictEqual(facts.reason, 'foreign_verifier', 'the shared facts name the foreign verifier');
    assert.strictEqual(facts.holder.pid, process.ppid);
    const gates = [];
    stubGate(t, async (gateCtx) => { gates.push(gateCtx); return passingGate(gateCtx); });
    const due = { config: loadTargetLandingConfig(ctx.cwd), target: 'main', tip: moved, validated: null, base: null };
    const result = await mergeFirst.verifyOnce(ctx, null, due, {});
    assert.strictEqual(result.refused, 'foreign_verifier', 'a racing claim refuses the verb too');
    assert.strictEqual(result.holder.pid, process.ppid);
    assert.strictEqual(gates.length, 0, 'no gate ran');
    assert.strictEqual(mergeFirst.verifierState().running, false, 'nothing is left marked running');
    assert.strictEqual(verifierClaim.read(ctx.root).pid, process.ppid, 'and the holder’s claim is untouched');
    assert.strictEqual(await verifierClaim.release(ctx.root, process.ppid), true);
  });

  test('`land verify` (verifyOnce) holds the claim for its run and releases it after', async (t) => {
    const { ctx, moved } = dueWorld();
    const seen = [];
    stubGate(t, async (gateCtx) => { seen.push(verifierClaim.read(ctx.root)); return passingGate(gateCtx); });
    const facts = mergeFirst.verifierDue(ctx);
    assert.ok(facts.due, `due: ${facts.reason}`);
    const result = await mergeFirst.verifyOnce(ctx, null, facts.due, {});
    assert.strictEqual(result.verdict, 'PASS');
    assert.strictEqual(seen.length, 1, 'exactly one gate ran');
    assert.deepStrictEqual({ pid: seen[0].pid, tip: seen[0].tip }, { pid: process.pid, tip: moved }, 'the claim was ours while the gate ran');
    assert.strictEqual(verifierClaim.read(ctx.root), null, 'and released when the run settled');
  });

  test('a run HOLDS the claim while it is in flight and releases it on a PASS', async (t) => {
    const { ctx, moved } = dueWorld();
    stubGate(t, async (gateCtx) => passingGate(gateCtx));
    assert.strictEqual(mergeFirst.verifierTick(ctx, null), moved);
    // Synchronously after the tick, before the run has settled: the claim is on disk, for this pid and
    // this tip — which is exactly what a successor reads.
    const held = verifierClaim.read(ctx.root);
    assert.strictEqual(held.pid, process.pid);
    assert.strictEqual(held.tip, moved);
    assert.strictEqual(mergeFirst.verifierInFlight(), moved, 'and this runner knows its own run is in flight');
    assert.strictEqual((await mergeFirst.verifierSettled()).verdict, 'PASS');
    assert.strictEqual(verifierClaim.read(ctx.root), null, 'released on settle');
  });

  test('a run that THROWS still releases the claim', async (t) => {
    const { ctx, moved } = dueWorld();
    stubGate(t, async () => { throw new Error('the gate exploded'); });
    assert.strictEqual(mergeFirst.verifierTick(ctx, null), moved);
    assert.strictEqual(verifierClaim.read(ctx.root).pid, process.pid, 'held while in flight');
    assert.strictEqual((await mergeFirst.verifierSettled()).verdict, 'ERROR');
    assert.strictEqual(verifierClaim.read(ctx.root), null, 'released even though the run threw');
  });
});

// Pure unit cases for the claim itself — no repository, no gate, just the file.
describe('verifier-claim — the on-disk claim', () => {
  function claimRoot() {
    const world = mkWorld();
    const dir = path.join(world.repo, '.git', 'landing');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  test('acquire writes the record; release removes it only while it is still ours', async () => {
    const root = claimRoot();
    assert.strictEqual(verifierClaim.read(root), null, 'nothing is claimed to begin with');
    const mine = verifierClaim.acquire(root, { tip: 'a'.repeat(40) });
    assert.strictEqual(mine.pid, process.pid);
    assert.strictEqual(verifierClaim.read(root).tip, 'a'.repeat(40));
    assert.strictEqual(verifierClaim.foreignLive(root), null, 'our own claim is never "foreign"');

    assert.strictEqual(await verifierClaim.release(root, process.ppid), false, 'a claim that is not ours is not removed');
    assert.strictEqual(verifierClaim.read(root).pid, process.pid, 'and it is left exactly as it was');
    assert.strictEqual(await verifierClaim.release(root), true);
    assert.strictEqual(verifierClaim.read(root), null);
    assert.strictEqual(await verifierClaim.release(root), false, 'a second release is a no-op');
  });

  test('a claim naming a dead pid is stale: ignored, and overwritten by the next acquire', () => {
    const root = claimRoot();
    const dead = deadPid();
    verifierClaim.acquire(root, { tip: 'dead-tip', pid: dead });
    assert.strictEqual(state.pidIsAlive(dead, process.kill), false);
    assert.strictEqual(verifierClaim.foreignLive(root), null, 'a dead holder blocks nothing');
    assert.strictEqual(verifierClaim.acquire(root, { tip: 'live-tip' }).pid, process.pid);
    assert.strictEqual(verifierClaim.read(root).tip, 'live-tip', 'the stale record was overwritten');
  });

  test('a LIVE foreign holder refuses the acquire and is left alone', () => {
    const root = claimRoot();
    assert.strictEqual(verifierClaim.acquire(root, { tip: 'theirs', pid: process.ppid }).pid, process.ppid);
    const held = fs.readFileSync(verifierClaim.claimPath(root), 'utf8');
    const entries = fs.readdirSync(root);
    assert.strictEqual(verifierClaim.acquire(root, { tip: 'mine' }), null, 'no write while another live process holds it');
    const kept = verifierClaim.read(root);
    assert.deepStrictEqual({ pid: kept.pid, tip: kept.tip }, { pid: process.ppid, tip: 'theirs' });
    // The refusal is INERT — the holder's bytes are untouched and the refused call
    // materializes nothing of its own (the mutex it took is released, so no directory is left behind).
    assert.strictEqual(fs.readFileSync(verifierClaim.claimPath(root), 'utf8'), held, 'the holder’s file is byte-identical');
    assert.deepStrictEqual(fs.readdirSync(root), entries, 'and the refused call created no entry of its own');
  });

  // "unreadable" must never read as "free". The LENIENT `read` still answers "unknown"
  // (`null`) — that is its contract — but the STRICT `foreignLive` reports OCCUPIED with a truthy
  // marker, and `acquire` refuses rather than overwriting a file it could not parse.
  test('an UNREADABLE claim file is OCCUPIED — never read as free, never overwritten', () => {
    const root = claimRoot();
    fs.writeFileSync(verifierClaim.claimPath(root), '{ not json');
    assert.strictEqual(verifierClaim.read(root), null, 'the lenient read reports "unknown"');
    assert.deepStrictEqual(verifierClaim.foreignLive(root), { unreadable: true, pid: null, tip: null, since: null },
      'the strict read reports OCCUPIED: a torn claim is neither free nor somebody else’s');
    assert.strictEqual(verifierClaim.acquire(root, { tip: 'x' }), null, 'and it is never overwritten');
    assert.strictEqual(fs.readFileSync(verifierClaim.claimPath(root), 'utf8'), '{ not json', 'left byte-for-byte as found');
  });

  test('a claim document that is not an object is OCCUPIED too', () => {
    const root = claimRoot();
    fs.writeFileSync(verifierClaim.claimPath(root), '"a string"');
    assert.strictEqual(verifierClaim.read(root), null, 'still "unknown" to the lenient read');
    assert.deepStrictEqual(verifierClaim.foreignLive(root), { unreadable: true, pid: null, tip: null, since: null },
      'a non-object document is as un-readable as bad JSON');
    assert.strictEqual(verifierClaim.acquire(root, { tip: 'x' }), null, 'and equally un-overwritable');
  });

  // The acquisition carries a UNIQUE token and is confirmed by re-reading the record
  // off disk, so a caller that gets a record really holds the claim.
  test('acquire mints a unique token and confirms it by re-reading what it wrote', () => {
    const root = claimRoot();
    const first = verifierClaim.acquire(root, { tip: 'a'.repeat(40) });
    assert.match(first.token, /^[0-9a-f]{24}$/, 'a fresh 24-hex token per acquisition');
    assert.strictEqual(verifierClaim.read(root).token, first.token, 'the record on disk is the one this call wrote');
    assert.strictEqual(verifierClaim.read(root).contract, verifierClaim.CONTRACT);
    assert.notStrictEqual(verifierClaim.acquire(claimRoot(), { tip: 'a'.repeat(40) }).token, first.token,
      'two acquisitions never share a token');
  });

  // The behaviour the module actually has, asserted rather than assumed: a process MAY re-take its OWN
  // claim. `foreignLive` excludes our own pid, so the second acquire is not a foreign refusal — it wins,
  // with a new token. (The DEAD-pid rule is the stale case; this is the same-pid case.)
  test('a process may re-take its OWN claim: a second acquire in this process still wins', () => {
    const root = claimRoot();
    const first = verifierClaim.acquire(root, { tip: 'a'.repeat(40) });
    const second = verifierClaim.acquire(root, { tip: 'a'.repeat(40) });
    assert.notStrictEqual(second, null, 'our own record is not "foreign": the re-take wins');
    assert.notStrictEqual(second.token, first.token, 'and it carries a fresh token');
    assert.strictEqual(verifierClaim.read(root).token, second.token, 'the re-take is what is on disk');
  });
});

// ================================================================================================
// queue-followups: admission runs the merged tree's WHOLE chain, so it is bounded by
// `triage.admissionLintTimeoutMs` (600 s default), never by triage's 120 s single-rerun bound.
// ================================================================================================

describe('admission lint bound', () => {
  const triage = require('../lib/landing/triage');

  test('the admission bound defaults to 600 s and is configurable; the triage bound stays 120 s', () => {
    assert.strictEqual(triage.admissionLintTimeoutMs({}), 600000);
    assert.strictEqual(triage.admissionLintTimeoutMs(null), triage.DEFAULT_ADMISSION_LINT_TIMEOUT_MS);
    assert.strictEqual(triage.admissionLintTimeoutMs({ triage: { admissionLintTimeoutMs: 5000 } }), 5000);
    assert.strictEqual(triage.admissionLintTimeoutMs({ triage: { lintTimeoutMs: 5000 } }), 600000, 'the triage key never sets the admission bound');
    assert.strictEqual(triage.lintTimeoutMs({}), 120000);
  });

  test('mergedTreeLints hands the lint runner the admission bound, and a finished pass is a verdict', async () => {
    const root = mkTmp('landing-merge-admit-bound-');
    const file = path.join(root, CTM_DIR, 'lint', 'lint-chain.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}\n');
    const seen = [];
    const original = triage.rerunLintsInWorktree;
    triage.rerunLintsInWorktree = async (workdir, opts) => {
      seen.push(opts.timeoutMs);
      const runs = new Map(opts.lints.map((entry) => [triage.runKey(entry), { status: 0, output: '', timedOut: false }]));
      return { runs, logPath: null, seconds: 150, aborted: false };
    };
    try {
      for (const [config, expected] of [[{}, 600000], [{ triage: { admissionLintTimeoutMs: 7000, lintTimeoutMs: 400 } }, 7000]]) {
        const res = await mergeFirst.mergedTreeLints({
          workdir: root, config, root: path.join(root, 'landing'), jobId: 'wp10', commit: null,
          trainsRoot: path.join(root, 'trains'), signal: new AbortController().signal,
        });
        assert.strictEqual(seen.at(-1), expected);
        assert.deepStrictEqual(res.inconclusive, [], 'a pass that finished inside the bound is not inconclusive');
        assert.deepStrictEqual(res.failures, []);
        assert.strictEqual(res.ran, true);
      }
    } finally {
      triage.rerunLintsInWorktree = original;
    }
  });
});

// ================================================================================================
// A FAIL-ADVANCE quarantines the red it advanced past — a FLAKE does not
// ================================================================================================
//
// `advance_no_new` says "every identity this run named already fails at V" — main's OWN debt, never a
// landed member's. Before the fix the advance wrote no ledger entry, so the red stayed red on main for
// ever (a past lint red). The fix runs the never_block settle for the RUN's own
// identities in DEBT mode (`debt: true` forbids a revert AND a code_red), so the red is quarantined
// exactly as a held FAIL would be — one `never_block` row naming the fence, one quarantine job, one
// fix request — and the fence still advances (`advanced: true`). `advance_flaky` is the ONE exception:
// the identities passed alone on the tip, so there is no red to quarantine and nothing is written.
describe('a FAIL-advance quarantines the red; a flake does not', () => {
  const triage = require('../lib/landing/triage');
  const fixRequest = require('../lib/landing/fix-request');
  const autoQuarantine = require('../lib/landing/auto-quarantine');

  // ONE failing test file, project-relative to the ctm project — the identity the gate transcript names.
  const DEBT_TEST = `${CTM_DIR}/tests/never-block-debt.test.js`;

  function ctxFor(world) {
    const root = path.join(world.repo, '.git', 'landing');
    fs.mkdirSync(root, { recursive: true });
    return { cwd: world.repo, root, common: path.join(world.repo, '.git') };
  }

  // A world whose fence (V) stands at the base commit and whose tip is one commit ahead — the state
  // that makes a verifier run due, and the state a FAIL-advance advances PAST.
  function advanceWorld() {
    mergeFirst.verifierReset();
    const world = mkWorld();
    const ctx = ctxFor(world);
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    const moved = advanceTarget(world, 'other.txt', 'moved\n', 'main: the tip nobody has verified');
    return { world, ctx, moved };
  }

  // A gate FAIL whose transcript names ONE failing test file under a gate phase, and no fail-fast cut.
  function failingGate() {
    return (gateCtx) => {
      fs.writeFileSync(gateCtx.logFile, [
        '[test-gate] >>> ctm-selected',
        '[ctm-selected] FAILED (1 file(s)):',
        `  - ${DEBT_TEST}`,
        '',
      ].join('\n'));
      return { verdict: 'FAIL', reason: null, seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'gates-hash', selection: null, shadow: null };
    };
  }

  function stubGate(t, runGate) {
    const saved = gate.runGate;
    t.after(() => { gate.runGate = saved; });
    gate.runGate = runGate;
  }

  function stubTriage(t, value) {
    const saved = triage.triageFailures;
    t.after(() => { triage.triageFailures = saved; });
    triage.triageFailures = async () => value;
  }

  // The MEASURED-empty classification `advance_no_new` needs: the base rerun ANSWERED and reproduced
  // every identity, so nothing is new vs V — exactly main's debt, never a landed member's.
  const NO_NEW = { newFailing: [], unresolvedFailing: [], lintNew: [], inconclusiveOnBase: [], baseRed: [], lintBaseRed: [], skipped: null };

  test('advance_no_new: the untouched failing test is quarantined, in debt mode, with one never_block row', async (t) => {
    const { world, ctx, moved } = advanceWorld();
    stubGate(t, failingGate());
    stubTriage(t, NO_NEW);

    assert.strictEqual(mergeFirst.verifierTick(ctx, null, {}), moved, 'a run is due on the unverified tip');
    const result = await mergeFirst.verifierSettled();
    assert.strictEqual(result.verdict, 'FAIL');
    assert.strictEqual(result.fence, 'advance_no_new', 'nothing new vs V: the fence advances');
    assert.strictEqual(result.advanced, true, 'and the advance really moved the fence');

    // The advance still owes the red a row, a quarantine job and a fix request — never nothing.
    const rows = metricLines(world).filter((row) => row.event === 'never_block');
    assert.strictEqual(rows.length, 1, 'exactly one never_block row');
    assert.strictEqual(rows[0].action, 'quarantine', 'the debt red is quarantined, never held');
    assert.strictEqual(rows[0].fence, 'advance_no_new', 'and the row names the fence that produced it');

    const quarantineJobs = jobs(world).filter((job) => job.kind === 'quarantine');
    assert.strictEqual(quarantineJobs.length, 1, 'one quarantine job was enqueued from the advance');
    const [qjob] = quarantineJobs;
    assert.strictEqual(qjob.quarantineOf.ledger, `${CTM_DIR}/tests/quarantine.json`, 'into the ctm project ledger');
    assert.deepStrictEqual(qjob.quarantineOf.entries.map((entry) => entry.file), [autoQuarantine.ledgerFor(DEBT_TEST).file],
      'the failing test, project-relative, touched or not');
    assert.strictEqual(qjob.quarantineOf.entries[0].owner, 'land-verifier');

    const requests = (await fixRequest.readFixRequests(ctx.root)).filter((request) => request.kind === 'quarantine_fix');
    assert.strictEqual(requests.length, 1, 'one quarantine_fix request');
    assert.strictEqual(requests[0].quarantineJobId, qjob.id, 'naming the quarantine job the advance built');
  });

  test('an INCONCLUSIVE phase row lands on the fence state as `holdUnmeasured`', async (t) => {
    const { world, ctx, moved } = advanceWorld();
    // A FAIL transcript that ALSO reported a phase INCONCLUSIVE — the run's own shape.
    stubGate(t, (gateCtx) => {
      fs.writeFileSync(gateCtx.logFile, [
        '[test-gate] >>> ctm-selected',
        '[ctm-selected] FAILED (1 file(s)):',
        `  - ${DEBT_TEST}`,
        '[test-gate] >>> ctm-render-edited',
        '[test-gate] INCONCLUSIVE  ctm-render-edited (test verdict UNKNOWN: producer result missing or dependent phase not run, 10s wall, detail)',
        '',
      ].join('\n'));
      return { verdict: 'FAIL', reason: null, seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'gates-hash', selection: null, shadow: null };
    });
    stubTriage(t, { newFailing: [DEBT_TEST], unresolvedFailing: [], lintNew: [], inconclusiveOnBase: [], baseRed: [], lintBaseRed: [], skipped: null });
    // The tip rerun is refused (a phase was never measured), so the run HOLDS instead of advancing.
    const deps = { rerunIdentity: async () => ({ passed: true, kind: 'test', file: DEBT_TEST }), appendFlakeRecords: () => {} };

    assert.strictEqual(mergeFirst.verifierTick(ctx, null, deps), moved);
    const result = await mergeFirst.verifierSettled();
    assert.strictEqual(result.fence, 'hold', 'an unmeasured phase keeps the hold');
    const fence = state.readJsonSafe(mergeFirst.fenceStatePath(ctx.root));
    assert.deepStrictEqual(fence.holdUnmeasured, [failureIdentity.identityKey({ kind: 'phase', phase: 'ctm-render-edited', key: 'ctm-render-edited' })],
      'the run’s INCONCLUSIVE phase is recorded where the next probe reads it');
    assert.ok(fence.holdIdentities.includes(`test\u0000\u0000${DEBT_TEST}`), 'and the run’s failing row is still published');
  });

  test('advance_flaky: the identity passed alone on the tip, so NOTHING is quarantined', async (t) => {
    const { world, ctx, moved } = advanceWorld();
    stubGate(t, failingGate());
    // ONE new identity vs V, which passes when replayed alone on the tip -> a flake, not main's debt.
    stubTriage(t, { newFailing: [DEBT_TEST], unresolvedFailing: [], lintNew: [], inconclusiveOnBase: [], baseRed: [], lintBaseRed: [], skipped: null });

    const deps = {
      rerunIdentity: async () => ({ passed: true, kind: 'test', file: DEBT_TEST }),
      appendFlakeRecords: () => {},
    };
    assert.strictEqual(mergeFirst.verifierTick(ctx, null, deps), moved);
    const result = await mergeFirst.verifierSettled();
    assert.strictEqual(result.fence, 'advance_flaky', 'the one-off flake advances the fence');
    assert.strictEqual(result.advanced, true);

    // Acts on `advance_no_new`/`advance_published_debt` only: a flake has no red to quarantine.
    assert.deepStrictEqual(metricLines(world).filter((row) => row.event === 'never_block'), [], 'a flake writes no never_block row');
    assert.deepStrictEqual(jobs(world).filter((job) => job.kind === 'quarantine'), [], 'and enqueues no quarantine job');
    assert.deepStrictEqual(await fixRequest.readFixRequests(ctx.root), [], 'and writes no fix request');
  });
});

// ================================================================================================
// The CHAINED plan
// base: the planner is handed the previous GATED tip M (never the fence V), with the files M's run
// named forced in; the fence decision, the triage base rerun and `newIdentities` keep reading V.
// ================================================================================================
describe('the chained plan base rides on `built`, and only when the chain proves out', () => {
  function ctxFor(world) {
    const root = path.join(world.repo, '.git', 'landing');
    fs.mkdirSync(root, { recursive: true });
    return { cwd: world.repo, root, common: path.join(world.repo, '.git') };
  }

  // The fence V sits TWO commits behind the tip: `m` is a landed commit no gate has verified, `tip` is
  // main's newest. V..m..tip is exactly the range a chained run measures. `gateRun` overrides the
  // world's gate command — used to record the gate's own ENVIRONMENT without a stub.
  function chainWorld(gateRun) {
    mergeFirst.verifierReset();
    const world = mkWorld(gateRun ? { gateRun } : {});
    const ctx = ctxFor(world);
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    const m = advanceTarget(world, 'm.txt', 'm\n', 'M: the previously gated tip');
    const tip = advanceTarget(world, 't.txt', 't\n', 'main: the newest tip');
    return { world, ctx, m, tip };
  }

  // A gate command that does nothing but write the four bases/filenames it was handed into the selection
  // record's sibling, so a case can read the REAL runGate's environment. `${VAR-(unset)}` (not `:-`)
  // distinguishes "exported empty" from "never exported" — the promise is the latter.
  const ENV_PROBE = 'printf "%s\\n%s\\n%s\\n%s\\n" "${LAND_BASE-}" "${LAND_CHANGED_BASE-}" '
    + '"${LAND_PLAN_BASE-(unset)}" "${LAND_PLAN_INCLUDE_FILE-(unset)}" > "$LAND_SELECTION_OUT.env"';

  function gateEnv(ctx) {
    const dir = path.join(ctx.root, 'logs');
    const name = fs.readdirSync(dir).find((entry) => entry.endsWith('.selection.json.env'));
    assert.ok(name, 'the gate command recorded its environment');
    const [LAND_BASE, LAND_CHANGED_BASE, LAND_PLAN_BASE, LAND_PLAN_INCLUDE_FILE] = fs.readFileSync(path.join(dir, name), 'utf8').trimEnd().split('\n');
    return { LAND_BASE, LAND_CHANGED_BASE, LAND_PLAN_BASE, LAND_PLAN_INCLUDE_FILE };
  }

  // M's own verify row, written exactly as `queue.recordVerifyMetric` writes it: a gated PASS that NAMED
  // one test file. Nothing in this world carries a quarantine ledger, so that file is force-included.
  function meterGatedPass(world, tip, identities) {
    const dir = path.join(landingDir(world), 'metrics');
    fs.mkdirSync(dir, { recursive: true });
    const at = new Date().toISOString();
    fs.appendFileSync(path.join(dir, `${at.slice(0, 10)}.jsonl`), `${JSON.stringify({
      contract: 2, event: 'verify', target: 'main', tip, verdict: 'PASS', fence: 'advance', identities, base: null, at,
    })}\n`);
  }

  function stubGate(t, runGate) {
    const saved = gate.runGate;
    t.after(() => { gate.runGate = saved; });
    gate.runGate = runGate;
  }

  function passingGate(gateCtx) {
    fs.writeFileSync(gateCtx.logFile, '[gate] fixture: not a real gate\n');
    return { verdict: 'PASS', reason: null, seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'gates-hash', selection: null, shadow: null };
  }

  function includeFileFor(ctx, jobId) {
    return path.join(ctx.root, 'logs', `${jobId}.plan-include.txt`);
  }

  // The project directory comes from the tree's own layout (`failure-identity.js#PHASE_PROJECT`), never
  // a literal: the OSS export moves the project to `packages/ctm/` (layout-literal-lint).
  const PARKED = `${CTM_DIR}/tests/parked.test.js`;

  test('a gated prev row makes M the plan base, keeps V the fence, and records why', async (t) => {
    const { world, ctx, m, tip } = chainWorld();
    meterGatedPass(world, m, [failureIdentity.identityKey({ kind: 'test', phase: '', key: PARKED })]);
    const gates = [];
    stubGate(t, async (gateCtx) => { gates.push(gateCtx); return passingGate(gateCtx); });

    const facts = mergeFirst.verifierDue(ctx);
    assert.strictEqual(facts.due.validated, world.base, 'the fence decision still reads V');
    assert.strictEqual(facts.due.base, world.base, 'and its base is V — the change moves the PLANNER only');
    assert.strictEqual(facts.due.tip, tip, 'the NEWEST tip is the one verified (no narrowing)');
    const result = await mergeFirst.verifyOnce(ctx, null, facts.due, {});
    assert.strictEqual(result.verdict, 'PASS');

    assert.strictEqual(gates.length, 1, 'exactly one gate ran');
    const built = gates[0].built;
    assert.strictEqual(built.planBase, m, 'the planner is handed M, not the fence');
    assert.deepStrictEqual(built.planInclude, [PARKED], 'with the file M’s run named, unexcused');
    assert.strictEqual(built.base, world.base, 'while the gate base stays V');
    // The verify row says which base the planner used, why, and how many paths it forced in.
    const rows = metricLines(world).filter((row) => row.event === 'verify' && row.tip === tip);
    assert.strictEqual(rows.length, 1, 'exactly one row for this run');
    assert.strictEqual(rows[0].planBase, m);
    assert.strictEqual(rows[0].planBaseReason, 'chained');
    assert.strictEqual(rows[0].planInclude, 1);
    assert.strictEqual(rows[0].base, world.base, 'the row’s base is still V');
  });

  test('LAND_VERIFY_CHAINED_BASE=0: the built object is exactly today’s, with no include list', async (t) => {
    const { world, ctx, m, tip } = chainWorld();
    meterGatedPass(world, m, [failureIdentity.identityKey({ kind: 'test', phase: '', key: PARKED })]);
    const gates = [];
    stubGate(t, async (gateCtx) => { gates.push(gateCtx); return passingGate(gateCtx); });
    // Set for the WHOLE run (the case is async: `withEnv` restores as soon as its callback returns).
    const saved = process.env.LAND_VERIFY_CHAINED_BASE;
    process.env.LAND_VERIFY_CHAINED_BASE = '0';
    t.after(() => { if (saved === undefined) delete process.env.LAND_VERIFY_CHAINED_BASE; else process.env.LAND_VERIFY_CHAINED_BASE = saved; });

    const facts = mergeFirst.verifierDue(ctx);
    await mergeFirst.verifyOnce(ctx, null, facts.due, {});
    const built = gates[0].built;
    assert.deepStrictEqual(Object.keys(built).sort(), ['base', 'changedBase', 'conflicts', 'kind', 'train', 'tree'],
      'no planBase/planInclude key at all — the built object is today’s bytes');
    assert.strictEqual(built.base, world.base, 'the plan base is V');
    assert.strictEqual(built.changedBase, m, 'the strict changed window still resolves to M — untouched by the switch');
    assert.strictEqual(fs.existsSync(includeFileFor(ctx, gates[0].job.id)), false,
      'and no include file exists, so the gate exports neither LAND_PLAN_* var');
    const rows = metricLines(world).filter((row) => row.event === 'verify' && row.tip === tip);
    assert.strictEqual(rows[0].planBaseReason, 'fallback:flag_off');
    assert.strictEqual(rows[0].planBase, world.base);
    assert.strictEqual(rows[0].planInclude, 0);
  });

  test('the REAL gate env carries LAND_PLAN_BASE and LAND_PLAN_INCLUDE_FILE', async () => {
    const { world, ctx, m } = chainWorld(ENV_PROBE);
    meterGatedPass(world, m, [failureIdentity.identityKey({ kind: 'test', phase: '', key: PARKED })]);
    const result = await mergeFirst.verifyOnce(ctx, null, mergeFirst.verifierDue(ctx).due, {});
    assert.strictEqual(result.verdict, 'PASS', 'the probe command exits 0');
    const env = gateEnv(ctx);
    assert.strictEqual(env.LAND_BASE, world.base);
    assert.strictEqual(env.LAND_CHANGED_BASE, m, 'the strict window is still M');
    assert.strictEqual(env.LAND_PLAN_BASE, m, 'and the chained plan base is exported');
    assert.strictEqual(fs.readFileSync(env.LAND_PLAN_INCLUDE_FILE, 'utf8'), `${PARKED}\n`,
      'the include file the env names holds the forced list, one path per line');
  });

  test('LAND_VERIFY_CHAINED_BASE=0: the REAL gate env is exactly today’s (neither var)', async (t) => {
    const { world, ctx, m } = chainWorld(ENV_PROBE);
    meterGatedPass(world, m, [failureIdentity.identityKey({ kind: 'test', phase: '', key: PARKED })]);
    // Set for the WHOLE run (`withEnv` restores as soon as its callback returns, which a promise-returning
    // callback makes too early — the switch is read per call, so it must stand across the await).
    const saved = process.env.LAND_VERIFY_CHAINED_BASE;
    process.env.LAND_VERIFY_CHAINED_BASE = '0';
    t.after(() => { if (saved === undefined) delete process.env.LAND_VERIFY_CHAINED_BASE; else process.env.LAND_VERIFY_CHAINED_BASE = saved; });
    const result = await mergeFirst.verifyOnce(ctx, null, mergeFirst.verifierDue(ctx).due, {});
    assert.strictEqual(result.verdict, 'PASS');
    const env = gateEnv(ctx);
    assert.strictEqual(env.LAND_BASE, world.base);
    assert.strictEqual(env.LAND_CHANGED_BASE, m, 'the strict changed window is NOT affected by the switch');
    assert.strictEqual(env.LAND_PLAN_BASE, '(unset)', 'the chained plan base is not exported at all');
    assert.strictEqual(env.LAND_PLAN_INCLUDE_FILE, '(unset)', 'and neither is its include file');
  });
});

// ================================================================================================
// After the fence advances, the lints the last FAIL named are re-run on the new V
// ================================================================================================

// The rule: after the fence advances, the lints the last FAIL named are re-run on
// main. The identities come from the store the FAIL path already writes (the OPEN
// main-red ledger, `fence-debt.readOpenDebt`); only `kind === 'lint'` ones are re-run; the runner is
// the gate's own (`triage.rerunLintsInWorktree`), rooted at the advanced tip; a green re-run closes
// the record with the `main-red-close` evidence shape, a red one leaves it open; a clean PASS with no
// debt is a no-op; and the whole thing NEVER throws.
//
// Every case drives the module with INJECTED seams (`lintRerunPlan`, `rerunLintsInWorktree`,
// `closeMainRed`), so no gate, no shell and no lint command ever runs here — the unit tier's rule.
describe('the post-advance lint re-run (one chokepoint, LINT identities only)', () => {
  // An identity exactly as `failure-identity.identityKey` mints it: `lint\0<phase>\0<cmd>`.
  const LINT_CMD = `node ../${BIN_DIR}/lint-parallel.js --config lint/lint-chain.json`;
  const LINT_KEY = `lint\u0000ctm-lint\u0000${LINT_CMD}`;
  // A `test` identity is NOT this module's business — the gate's own runner owns it.
  const TEST_KEY = `test\u0000\u0000${CTM_DIR}/tests/x.test.js`;
  const PLAN = { phase: 'ctm-lint', dir: CTM_DIR, cmd: LINT_CMD };

  // A world whose main has moved one commit past V (`world.base`), with the FAIL's ledger seeded. Each
  // record's `base` is V, so `readOpenDebt(atOrBefore: tip)` counts it (V is an ancestor of the tip).
  function advancedWorld(files = [LINT_KEY]) {
    const world = mkWorld();
    const root = landingDir(world);
    fs.mkdirSync(root, { recursive: true });
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    const tip = advanceTarget(world, 'tip.txt', 'tip\n', 'main: one landing past V');
    for (const file of files) queue.recordMainRed(root, { file, base: world.base, jobId: 'verify-main-x' });
    const ctx = { cwd: world.repo, root, common: path.join(world.repo, '.git') };
    const due = { target: 'main', tip, validated: world.base, config: loadTargetLandingConfig(world.repo) };
    return { world, root, ctx, due, tip };
  }

  // The injected runner: records its calls, returns one run row keyed by the chain entry's phase.
  function recordingRunner(status = 0) {
    const calls = [];
    const rerun = async (cwd, opts) => {
      calls.push(opts);
      return { runs: new Map([['ctm-lint', { status, timedOut: false, error: null }]]) };
    };
    return { calls, rerun };
  }

  const planFor = async () => PLAN;

  test('(a) an advance whose FAIL named a lint re-runs exactly that command, at the tip V moved to', async () => {
    const { ctx, due, tip } = advancedWorld();
    const { calls, rerun } = recordingRunner(0);
    const result = await postAdvanceLintRerun.rerunPostAdvanceLints({ ctx, due, deps: { lintRerunPlan: planFor, rerunLintsInWorktree: rerun } });
    assert.strictEqual(calls.length, 1, 'exactly one runner call');
    assert.deepStrictEqual(calls[0].lints, [{ phase: 'ctm-lint', cmd: LINT_CMD, detail: [] }], 'exactly the FAIL’s lint command');
    assert.strictEqual(calls[0].commit, tip, 're-run on the tip V just moved to');
    assert.strictEqual(result.applies, true);
    assert.strictEqual(result.ran, true);
    assert.deepStrictEqual(result.reran, [LINT_KEY], 'the green re-run is recorded');
    assert.deepStrictEqual(result.open, []);
    // The gate's runner is used with a hermetic overlay: the two run-scoped role names are set to
    // `undefined`, which Node's spawn SKIPS, so the lint child never inherits the runner's own role.
    for (const key of ['CTM_PROCESS_ROLE', 'MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM']) {
      assert.ok(Object.prototype.hasOwnProperty.call(calls[0].env, key), `${key} is present in the overlay`);
      assert.strictEqual(calls[0].env[key], undefined, `${key} is undefined, so spawn drops it from the child env`);
    }
  });

  test('(b) a clean PASS with no lint debt re-runs nothing and writes nothing', async () => {
    // The ledger carries only a `test` identity: `kind === 'lint'` is what this module acts on.
    const { root, ctx, due } = advancedWorld([TEST_KEY]);
    const { calls, rerun } = recordingRunner(0);
    const result = await postAdvanceLintRerun.rerunPostAdvanceLints({ ctx, due, deps: { lintRerunPlan: planFor, rerunLintsInWorktree: rerun } });
    assert.strictEqual(calls.length, 0, 'no runner was invoked');
    assert.strictEqual(result.ran, false);
    assert.deepStrictEqual(result.reran, []);
    assert.strictEqual(fs.existsSync(postAdvanceLintRerun.receiptPath(root)), false, 'a no-op persists no receipt');
  });

  test('(c) a lint that is STILL RED leaves the record open and never throws', async () => {
    const { root, ctx, due } = advancedWorld();
    const { calls, rerun } = recordingRunner(1);
    const result = await postAdvanceLintRerun.rerunPostAdvanceLints({ ctx, due, deps: { lintRerunPlan: planFor, rerunLintsInWorktree: rerun } });
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(result.reran, []);
    assert.deepStrictEqual(result.open, [LINT_KEY], 'the still-red identity is named and left open');
    const stillOpen = await queue.listMainRed(root);
    assert.deepStrictEqual(stillOpen.map((record) => record.file), [LINT_KEY], 'the record is still OPEN debt');
  });

  test('(d) a lint that is now GREEN closes the record with the main-red evidence shape', async () => {
    const { root, ctx, due } = advancedWorld();
    const { rerun } = recordingRunner(0);
    const result = await postAdvanceLintRerun.rerunPostAdvanceLints({ ctx, due, deps: { lintRerunPlan: planFor, rerunLintsInWorktree: rerun } });
    assert.deepStrictEqual(result.reran, [LINT_KEY]);
    assert.deepStrictEqual(await queue.listMainRed(root), [], 'the record left main-red/ (it is paid)');
    const closed = await queue.listMainRedClosed(root);
    assert.strictEqual(closed.length, 1);
    assert.strictEqual(closed[0].file, LINT_KEY);
    assert.strictEqual(closed[0].evidence, `[lint-parallel] PASS ${LINT_CMD} (ctm-lint)`, 'the closeEvidenceFor shape');
  });

  test('(e) the same tip is re-run at most once — the second call is skipped', async () => {
    // A STILL-RED re-run is the case the bound exists for: the record stays open, so without the
    // receipt every tick that observes this V would re-run the same still-red lint again.
    const { ctx, due } = advancedWorld();
    const { calls, rerun } = recordingRunner(1);
    const deps = { lintRerunPlan: planFor, rerunLintsInWorktree: rerun };
    const first = await postAdvanceLintRerun.rerunPostAdvanceLints({ ctx, due, deps });
    const second = await postAdvanceLintRerun.rerunPostAdvanceLints({ ctx, due, deps });
    assert.strictEqual(calls.length, 1, 'the runner ran exactly once across both ticks');
    assert.strictEqual(first.ran, true);
    assert.strictEqual(second.ran, false);
    assert.strictEqual(second.skipped, 'already_rerun');
  });

  test('(f) a runner that throws is REPORTED, the advance stands, and nothing propagates', async () => {
    const { root, ctx, due } = advancedWorld();
    const boom = async () => { throw new Error('lint launcher died'); };
    const result = await postAdvanceLintRerun.rerunPostAdvanceLints({ ctx, due, deps: { lintRerunPlan: planFor, rerunLintsInWorktree: boom } });
    assert.strictEqual(result.applies, true);
    assert.strictEqual(result.ran, false);
    assert.match(result.error, /lint launcher died/);
    // …and the chokepoint itself returns the publish result unchanged and does not reject.
    const published = await postAdvanceLintRerun.afterValidated(ctx, due, {
      afterValidated: async () => ({ verdict: 'publishing', tip: due.tip }),
      lintRerunPlan: planFor,
      rerunLintsInWorktree: boom,
    });
    assert.deepStrictEqual(published, { verdict: 'publishing', tip: due.tip });
    const stillOpen = await queue.listMainRed(root);
    assert.deepStrictEqual(stillOpen.map((record) => record.file), [LINT_KEY], 'the record is untouched by the throw');
  });

  test('the chokepoint: a cached PASS reaches the re-run through merge-first’s own advance path', async () => {
    // The ONE call site every advance goes through is `merge-first.js#afterValidated`; this drives a
    // real advance (the cached-PASS branch) through the public API and asserts the seam runner ran.
    mergeFirst.verifierReset();
    const world = mkWorld();
    const root = landingDir(world);
    fs.mkdirSync(root, { recursive: true });
    const ctx = { cwd: world.repo, root, common: path.join(world.repo, '.git') };
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    const moved = advanceTarget(world, 'other.txt', 'moved\n', 'main: a gate-first train landed');
    const config = loadTargetLandingConfig(world.repo);
    gate.recordVerdict(root, {
      tree: runOk(world.repo, ['rev-parse', `${moved}^{tree}`]).trim(),
      gatesHash: gatesHash(config.gates),
      verdict: 'PASS',
    });
    queue.recordMainRed(root, { file: LINT_KEY, base: world.base, jobId: 'verify-main-x' });
    const { calls, rerun } = recordingRunner(0);
    const due = mergeFirst.verifierNeeded(ctx);
    assert.ok(due && due.cachedPass, 'the tip is due as a cached PASS');
    assert.strictEqual(mergeFirst.verifierTick(ctx, null, { afterValidated: async () => {}, lintRerunPlan: planFor, rerunLintsInWorktree: rerun }), moved);
    await mergeFirst.verifierSettled();
    assert.strictEqual(calls.length, 1, 'the advance path reached the post-advance re-run exactly once');
    assert.deepStrictEqual(calls[0].lints, [{ phase: 'ctm-lint', cmd: LINT_CMD, detail: [] }]);
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'refs/landing/validated/main']).trim(), moved, 'the advance still stands');
    mergeFirst.verifierReset();
  });
});

// ================================================================================================
// Auto-quarantine follow-through:
// the ONE verifier waits for the auto-quarantine ITS OWN FAIL enqueued, and
// re-checks main immediately before the gate. Both hooks are driven through the real tick and the real
// run path; only `gate.runGate` is stubbed, and each case asserts it was NOT reached.
//
// The module-level behaviour (the job reader, the cap, the row shapes) is
// `tests/landing-verify-quarantine.test.js`.
// ================================================================================================

describe('the verifier waits for its own auto-quarantine and re-checks main before the gate', () => {
  function ctxFor(world) {
    const root = landingDir(world);
    fs.mkdirSync(root, { recursive: true });
    return { cwd: world.repo, root, common: path.join(world.repo, '.git') };
  }

  // Commit `files` on the TARGET branch. `world.repo`'s own worktree carries `refs/heads/main` and is
  // clean, so a plain commit there is the landing the verifier is racing — no scratch worktree needed.
  function commitOnMain(world, files, message) {
    for (const [file, content] of Object.entries(files)) {
      const full = path.join(world.repo, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    runOk(world.repo, ['add', '-A']);
    runOk(world.repo, ['commit', '-qm', message]);
    return runOk(world.repo, ['rev-parse', 'HEAD']).trim();
  }

  // The ledger path is gate.js's rule, asked of gate.js — never a second literal list.
  const LEDGER = gate.QUARANTINE_LEDGER_REL;
  const ENTRY = { file: 'a.test.js', test: 'the flaky one', owner: 'landing', expires: '2099-01-01T00:00:00.000Z' };
  const ledgerText = (entries) => `${JSON.stringify({ entries }, null, 2)}\n`;

  // The record `auto-quarantine.js#buildQuarantineRecord` enqueues for a verifier FAIL: a contract-1
  // job, urgent, queued by `auto_quarantine` itself (no session). The queued stamp is NOW (the
  // wall clock is the wait's own denominator — a constant date would read as "capped" on any later day).
  function quarantineJob(id, state, verifierTip, queuedAt = new Date().toISOString()) {
    return {
      contract: 1,
      id,
      kind: 'quarantine',
      state,
      priority: 'urgent',
      submittedBy: { session: null },
      branch: 'main',
      title: `quarantine: selftest (${id})`,
      quarantineOf: { verifierTip },
      priorityHistory: [{ via: 'auto_quarantine', at: queuedAt }],
      timestamps: { queued: queuedAt },
    };
  }

  function stubGate(t, runGate) {
    const saved = gate.runGate;
    t.after(() => { gate.runGate = saved; });
    gate.runGate = runGate;
  }

  function passingGate(gateCtx) {
    fs.writeFileSync(gateCtx.logFile, '[gate] fixture: not a real gate\n');
    return { verdict: 'PASS', reason: null, seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'gates-hash', selection: null, shadow: null };
  }

  test('a queued auto-quarantine job holds the tick; once it lands the tick runs on the tip that contains it', async (t) => {
    mergeFirst.verifierReset();
    verifyQuarantine.resetHoldTracking();
    const world = mkWorld();
    const ctx = ctxFor(world);
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    const moved = commitOnMain(world, { 'other.txt': 'moved\n' }, 'main: the tip nobody has verified');
    assert.strictEqual(mergeFirst.verifierNeeded(ctx).tip, moved, 'the unverified tip is due');

    // …and the run that just FAILed on it enqueued this: still `queued`, seconds old.
    queue.writeJob(ctx.root, quarantineJob('01jq-vq-queued', 'queued', moved));
    const gates = [];
    stubGate(t, async (gateCtx) => { gates.push(gateCtx); return passingGate(gateCtx); });
    const deps = { afterValidated: async () => {} };

    assert.strictEqual(mergeFirst.verifierTick(ctx, null, deps), null, 'the tick starts NO run while its own quarantine is still queued');
    assert.strictEqual(mergeFirst.verifierState().running, false, 'and nothing is left marked running');
    assert.strictEqual(gates.length, 0, 'no gate ran');

    const waitRows = () => metricLines(world).filter((row) => row.event === 'verify_quarantine_wait');
    assert.strictEqual(waitRows().length, 1, 'exactly ONE wait row for the wait');
    assert.strictEqual(waitRows()[0].contract, 2);
    assert.strictEqual(waitRows()[0].target, 'main');
    assert.deepStrictEqual(waitRows()[0].jobIds, ['01jq-vq-queued']);
    assert.strictEqual(waitRows()[0].capped, undefined, 'a job queued seconds ago is not capped');
    // A second held tick writes no second row: the wait is evidence, not a per-tick stream.
    assert.strictEqual(mergeFirst.verifierTick(ctx, null, deps), null);
    assert.strictEqual(waitRows().length, 1, 'the same job set is one row');

    // The quarantine LANDS — the next tick verifies main's newest tip, quarantine included.
    queue.writeJob(ctx.root, quarantineJob('01jq-vq-queued', 'landed', moved));
    assert.strictEqual(mergeFirst.verifierTick(ctx, null, deps), moved, 'and then the tick verifies the newest tip');
    assert.strictEqual((await mergeFirst.verifierSettled()).verdict, 'PASS');
    assert.strictEqual(gates.length, 1, 'exactly one gate ran');
    mergeFirst.verifierReset();
  });

  test('a quarantine-add landing after the tip was chosen abandons the run: no verdict, no gate, the attempted key cleared', async (t) => {
    mergeFirst.verifierReset();
    const world = mkWorld();
    const ctx = ctxFor(world);
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    const moved = commitOnMain(world, { 'other.txt': 'moved\n' }, 'main: the tip this run chose');

    const gates = [];
    stubGate(t, async () => { gates.push('gate'); throw new Error('the gate must not run for a re-tipped run'); });
    // The publish/settle seam: a re-tipped run records NO verdict, so it must never reach here.
    const deps = { afterValidated: async () => { throw new Error('a re-tipped run must not settle or publish'); } };

    assert.strictEqual(mergeFirst.verifierTick(ctx, null, deps), moved, 'a run is due on the unverified tip');
    // The driver between the FAIL's enqueue and the next claim: main gains a
    // quarantine-ADD *after* the run chose its tip. `verifierTick` is synchronous up to its first
    // microtask, so this commit is in place before `runVerifier` reads main — exactly the race.
    const quarantined = commitOnMain(world, { [LEDGER]: ledgerText([ENTRY]) }, 'quarantine: add a.test.js');

    const result = await mergeFirst.verifierSettled();
    assert.strictEqual(result.held, true, 'the attempt was abandoned, not gated');
    assert.strictEqual(result.advanced, false);
    assert.strictEqual(result.reason, 'quarantine_landed_before_gate');
    assert.strictEqual(result.newTip, quarantined);
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'verdict'), 'NO verdict is recorded');
    assert.strictEqual(gates.length, 0, 'the gate never ran');
    assert.deepStrictEqual(mergeFirst.verifierState().attempted, [], 'the attempted key was cleared for the next tick');

    const rows = metricLines(world);
    assert.strictEqual(rows.filter((row) => row.event === 'verify').length, 0, 'no verify row — no verdict was reached');
    const retipRows = rows.filter((row) => row.event === 'verify_retip');
    assert.strictEqual(retipRows.length, 1, 'ONE verify_retip row');
    assert.strictEqual(retipRows[0].contract, 2);
    assert.strictEqual(retipRows[0].tip, moved);
    assert.strictEqual(retipRows[0].newTip, quarantined);
    assert.deepStrictEqual(retipRows[0].steps, [quarantined.slice(0, 12)]);
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'refs/landing/validated/main']).trim(), world.base, 'the fence did not move');

    // The next tick re-derives `due` from the newest main — the tip that CONTAINS the quarantine.
    assert.strictEqual(mergeFirst.verifierNeeded(ctx).tip, quarantined, 'the next tick is due on the quarantine-carrying tip');
    mergeFirst.verifierReset();
  });
});
