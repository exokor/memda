'use strict';
// @test-inputs: ../lib/landing/merge-first.js ../lib/landing/verifier-hold-probe.js ../lib/landing/fence.js ../lib/landing/fence-status.js ../lib/landing/sync-cli.js ../lib/landing/failure-identity.js ../lib/landing/gate.js ../lib/landing/config.js ../lib/landing/verify-milestone.js
// `land sync` is
// not refused `unvalidated_tip` once the probe has discharged the hold.
//
// THE CLAIM THIS FILE TESTS. `fenceTip` (lib/landing/fence.js) refuses with `unvalidated_tip` unless
// `sha === validated || isAncestor(sha, validated)` — the tip being published must be AT OR BEHIND
// `refs/landing/validated/<target>`. The change made `holdBeforeGate` advance `validated` onto `probe.tip`,
// and `probe.tip` is `due.tip`, which is `refs/heads/main` read at run start. So once a probe
// discharges the hold, `validated` EQUALS main's tip, `fenceTip(main)` returns ok, and `land sync`
// proceeds — with no further code change. This test is the pin, not a fix.
//
//   a cleared probe advances `validated` onto the probed tip with ZERO `gate.runGate`
//          invocations; `fenceTip(<main tip>)` is `ok: true`; and the sync guard (`fencedVerb`, the
//          call `cmdSync` reaches through `fencedVerbOrPull`) does NOT refuse — it returns null.
//   the CONTROL, and it fails closed: with at least one held identity still RED at current
//          main nothing advances, the ref is unchanged, and `fenceTip(<main tip>)` is
//          `ok: false, code: 'unvalidated_tip'`. The still-red probe
//          writes NO verdict and returns null, so the FULL gate runs and its FAIL is what holds —
//          the control hands the gate a FAIL naming the still-red identity. Without this control
//          the pin proves nothing.
//   the `fenceTip` PREDICATE was not widened: the source line still carries the two-part
//          `validated === sha || isAncestor(...)` form. A future relaxation fails this pin.
//
// Tier: integration (scratch repositories), driven IN PROCESS. The world is
// `tests/helpers/landing-world.js`; `gate.runGate` is STUBBED for the lifetime of every case, so
// nothing here spawns this repository's gate or its suite and a "gate run" is a counted call. The
// probe's replay is injected through `deps.rerun`; the ref mover is `merge-first.js`'s own injected
// `advanceValidated`, so the production path is the one that runs.

const { test, describe, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const mergeFirst = require('../lib/landing/merge-first');
const gate = require('../lib/landing/gate');
const fenceStatus = require('../lib/landing/fence-status');
const failureIdentity = require('../lib/landing/failure-identity');
const syncCli = require('../lib/landing/sync-cli');
const { loadTargetLandingConfig } = require('../lib/landing/config');

const { mkWorld, runOk, metricLines, cleanup, killChildren } = require('../tests/helpers/landing-world')
  .createWorldRegistry();

// The layout, resolved — no case spells a project directory.
const CTM_DIR = failureIdentity.PHASE_PROJECT['ctm-lint'];

// Flags are read from the environment on every call, so this file pins the SOURCE defaults once
// and restores whatever it found. `LAND_FIRST=0` is the legacy shape a gate-run assertion pins; the
// rest are the switches this file's subjects read, left at their source values.
const FLAGS = [
  'LAND_FIRST', 'LAND_PROBE_ADVANCE', 'LAND_FENCE_REUSE_COMMITS', 'LAND_VERIFIER_HOLD_PROBE',
  'LAND_VALIDATED_FENCE', 'LAND_MERGE_FIRST', 'LAND_VERIFIER_PROBE_UNCLASSIFIED', 'LAND_VERIFY_MILESTONE',
];
const savedFlags = new Map();

before(() => {
  for (const name of FLAGS) {
    savedFlags.set(name, Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null);
  }
  process.env.LAND_FIRST = '0';
  for (const name of FLAGS) if (name !== 'LAND_FIRST') delete process.env[name];
  // The sync module holds its process bindings in module scope (`syncCli.configure`); `fencedVerb` reads
  // `branchRef` through them, so a case that consults the sync guard injects the same shape `bin/land.js`
  // does. `progress` is the module's own line sink — a silent default here, exactly as the other
  // landing-sync files leave it.
  syncCli.configure({
    progress: () => {},
    emitLine: () => {},
    emitJson: () => {},
    emitJsonOrLine: () => {},
    delay: () => Promise.resolve(),
    context: (cwd) => ({ root: path.join(cwd, '.git', 'landing'), cwd, common: path.join(cwd, '.git') }),
    branchRef: (target) => `refs/heads/${target}`,
    spawnRunner: () => {},
    readGuardState: () => null,
    CONTRACT: 1,
    WAIT_TIMEOUT_MS: 60000,
    POLL_MS: 5,
  });
});

after(() => {
  for (const [name, value] of savedFlags) {
    if (value === null) delete process.env[name]; else process.env[name] = value;
  }
});

afterEach(async () => {
  mergeFirst.verifierReset();
  await killChildren();
});

after(async () => {
  await cleanup();
});

// --- the fixture world ----------------------------------------------------------------------------

const K1 = failureIdentity.identityKey({ kind: 'test', phase: '', key: `${CTM_DIR}/tests/one.test.js` });
const K2 = failureIdentity.identityKey({ kind: 'test', phase: '', key: `${CTM_DIR}/tests/two.test.js` });

function ctxFor(world) {
  return { cwd: world.repo, root: path.join(world.repo, '.git', 'landing'), common: path.join(world.repo, '.git') };
}

// The fence at V (`world.base`) and a fence-state `new_failure` hold carrying `holdIdentities`. Main
// then moves PAST V (below), which is exactly what makes a verifier run due on a tip the hold was not
// raised on — the shape a stale hold produces on a tip it never guarded.
function holdWorld(holdIdentities = [K1, K2]) {
  const world = mkWorld();
  const ctx = ctxFor(world);
  runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
  fenceStatus.noteFenceObservation(ctx.root, {
    validated: world.base, tip: world.base, verdict: 'FAIL', identities: holdIdentities,
    advanced: false, holdReason: 'new_failure', holdJobId: 'verify-main-old', holdIdentities,
  });
  return { world, ctx };
}

// Advance `refs/heads/main` by ONE commit — and carry the publish policy, so the sync guard this file
// consults (`fencedVerb`, which returns null only when `config.publish` names a remote) has something
// to ask about. The commit is made on main directly and the target ref therefore moves off V, which is
// the whole point: the hold was raised at V.
function advanceMain(world, name) {
  const ctm = JSON.parse(fs.readFileSync(path.join(world.repo, '.ctm.json'), 'utf8'));
  ctm.landing.publish = { remote: 'origin', branch: 'main' };
  fs.writeFileSync(path.join(world.repo, '.ctm.json'), `${JSON.stringify(ctm, null, 2)}\n`);
  fs.writeFileSync(path.join(world.repo, name), `${name}\n`);
  runOk(world.repo, ['add', '-A']);
  runOk(world.repo, ['commit', '-qm', `main: ${name}`]);
  return runOk(world.repo, ['rev-parse', 'main']).trim();
}

function validatedTip(world) {
  try {
    return runOk(world.repo, ['rev-parse', 'refs/landing/validated/main']).trim();
  } catch (error) {
    /* expected: the fence was never created in this world */
    return null;
  }
}

function readFence(world) {
  return fenceStatus.readFenceState(path.join(world.repo, '.git', 'landing'));
}

function verifyRows(world) {
  return metricLines(world).filter((row) => row.event === 'verify');
}

// The default gate stub: a PASS. The probe path never reaches the gate (the probe's proof IS the
// run), so this is only the shape a run that did reach it would settle on.
function passingGate(gateCtx) {
  fs.writeFileSync(gateCtx.logFile, '[gate] fixture: not a real gate\n');
  return { verdict: 'PASS', reason: null, seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'gates-hash', selection: null, shadow: null };
}

// a `still_red` probe no longer stands in for the verdict — the caller
// runs the FULL gate, so the control must hand that gate a FAIL that NAMES the still-red identity
// (`holdKeysFor` reads this run's log), or the fence would move on a PASS. It names one file so the FAIL
// is a real `new_failure` hold (an identity-less FAIL writes no hold). Mirrors
// `tests/landing-verifier-hold-probe.test.js`'s `failingGate`.
function failingGate(gateCtx) {
  fs.writeFileSync(gateCtx.logFile, `[test-gate] >>> ctm-tests\n[test-suite] FAILED (1 file(s)):\n  - ${CTM_DIR}/tests/one.test.js\n`);
  return { verdict: 'FAIL', reason: 'fixture: one test failed', seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'gates-hash', selection: null, shadow: null };
}

// ONE verifier tick, IN PROCESS, with `gate.runGate` stubbed — the call count is `calls.length`, and
// the stub (`gateStub`) is the ONE seam that keeps this file from spawning the repository's own gate.
async function runTick(world, { deps = {}, calls = [], gateStub = passingGate } = {}) {
  mergeFirst.verifierReset();
  const ctx = ctxFor(world);
  const saved = gate.runGate;
  gate.runGate = async (gateCtx) => {
    calls.push(gateCtx);
    return gateStub(gateCtx);
  };
  try {
    const due = mergeFirst.verifierNeeded(ctx);
    assert.ok(due, 'the verifier is due on the world’s newer tip');
    mergeFirst.verifierTick(ctx, null, deps);
    const result = await mergeFirst.verifierSettled();
    return { result, due, calls };
  } finally {
    gate.runGate = saved;
  }
}

// A replay that reports `passed` for every identity EXCEPT those named in `redKeys`, recording each
// call. An empty `redKeys` is "every held identity is green at the probed tip" — the case.
function replayWith(redKeys, seen = []) {
  const red = new Set(redKeys);
  return async ({ identity, tip }) => {
    const key = failureIdentity.identityKey(identity);
    seen.push({ key, tip });
    return { passed: !red.has(key), seconds: 0.25 };
  };
}

function configOf(world) {
  return loadTargetLandingConfig(world.repo);
}

// ================================================================================================
// the load-bearing case: a cleared probe unblocks `land sync` with no code change
// ================================================================================================

describe('a cleared probe advances the fence, `fenceTip(main)` is ok, and `land sync` does not refuse', () => {
  test('every held identity green at main ⇒ the ref moves onto main, ZERO gate runs, fenceTip ok, sync proceeds', async () => {
    const { world, ctx } = holdWorld([K1, K2]);
    const tip = advanceMain(world, 'moved.txt');
    assert.notStrictEqual(tip, world.base, 'main moved past the held V');
    const calls = [];
    const seen = [];

    const { result } = await runTick(world, { deps: { rerun: replayWith([], seen), afterValidated: async () => {} }, calls });

    // The probe ran, measured BOTH held identities at the probed tip, and advanced the fence — no gate.
    assert.strictEqual(calls.length, 0, 'the probe’s proof is the run — the full gate is NEVER started');
    assert.deepStrictEqual(seen.map((entry) => entry.key).sort(), [K1, K2].sort(), 'both held identities were replayed');
    assert.deepStrictEqual([...new Set(seen.map((entry) => entry.tip))], [tip], 'and at the current main tip');
    assert.strictEqual(result.verdict, 'PASS');
    assert.strictEqual(result.advanced, true, 'the run settles as an advance');
    assert.strictEqual(result.fence, 'hold_probe');
    assert.strictEqual(result.tip, tip);

    // The probe advanced the ref onto the probed tip — not V.
    assert.strictEqual(validatedTip(world), tip, '`refs/landing/validated/main` moved onto the probed tip');
    assert.notStrictEqual(validatedTip(world), world.base);
    const row = verifyRows(world);
    assert.strictEqual(row.length, 1, JSON.stringify(row));
    assert.strictEqual(row[0].fence, 'hold_probe');
    assert.strictEqual(row[0].reason, 'probe_green');
    assert.strictEqual(row[0].advanced, true);

    // …so the ONE publish decision accepts the tip `land sync` would push.
    const config = configOf(world);
    const fence = mergeFirst.fenceTip({ workdir: world.repo, root: ctx.root, config, sha: tip });
    assert.strictEqual(fence.ok, true, '`fenceTip(<main tip>)` is ok — the probe made main the validated tip');
    assert.strictEqual(fence.mode, 'validated');
    assert.strictEqual(fence.validated, tip);
    assert.notStrictEqual(fence.code, 'unvalidated_tip');

    // …and the sync guard `cmdSync` consults (`fencedVerbOrPull` → `fencedVerb`) does not refuse: it
    // returns null, which is the payload shape that lets `syncOnce` run. The world carries a publish
    // policy, so `fencedVerb` really reaches the fence — a missing `config.publish` would make the
    // null below vacuous, so it is pinned here.
    assert.ok(config.publish && config.publish.remote, 'the sync guard has a publish policy to consult');
    const refused = syncCli.fencedVerb(ctx, config);
    assert.strictEqual(refused, null, '`land sync` does not return/refuse `unvalidated_tip`');
  });
});

// ================================================================================================
// the control: one red identity still holds, and `fenceTip` fails CLOSED
// ================================================================================================

describe('with a held identity still RED at main, nothing advances and `fenceTip` refuses', () => {
  test('one still-red identity ⇒ no advance, ref unchanged, `fenceTip(<main tip>)` is unvalidated_tip', async () => {
    const { world, ctx } = holdWorld([K1, K2]);
    const tip = advanceMain(world, 'moved.txt');
    const calls = [];
    const seen = [];

    // K1 is still RED at the probed tip; K2 is green. "At least one" red is the whole control.
    // the still-red probe writes NO verdict of its own — it settles the
    // hold and returns null, so the caller runs the FULL gate, and the gate's FAIL is what holds the
    // fence. The gate stub therefore NAMES the still-red identity, or a PASS would move the fence.
    const { result } = await runTick(world, { deps: { rerun: replayWith([K1], seen), afterValidated: async () => {} }, calls, gateStub: failingGate });

    assert.strictEqual(calls.length, 1, 'a still-red probe stands aside — the FULL gate runs');
    assert.deepStrictEqual(seen.map((entry) => entry.key).sort(), [K1, K2].sort(), 'the probe measured the WHOLE held set');
    assert.strictEqual(result.verdict, 'FAIL');
    assert.notStrictEqual(result.fence, 'hold_probe', 'no probe verdict stands in for the gate');
    assert.notStrictEqual(result.advanced, true, 'a hold is not an advance');

    // No advance happened: the ref is still V.
    assert.strictEqual(validatedTip(world), world.base, '`refs/landing/validated/main` is unchanged');
    // …and NO `hold_probe` row was written on the still-red arm: the probe records nothing, so the
    // only verify row is the GATE's own FAIL — a `hold_probe`/FAIL row would be counted as a second
    // verifier FAIL by the stats reader.
    const rows = verifyRows(world);
    assert.ok(rows.every((row) => row.fence !== 'hold_probe'), `no \`hold_probe\` verify row — ${JSON.stringify(rows)}`);
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    const fenceState = readFence(world);
    assert.deepStrictEqual(fenceState.holdIdentities, [K1], 'the hold is re-stated as the MEASURED failing set');
    assert.strictEqual(fenceState.probeAt, null, 'no probe observation — the gate holds, not the probe');

    // …so the fence fails CLOSED on the tip `land sync` would push.
    const config = configOf(world);
    const fence = mergeFirst.fenceTip({ workdir: world.repo, root: ctx.root, config, sha: tip });
    assert.strictEqual(fence.ok, false, 'an unproven tip is refused');
    assert.strictEqual(fence.code, 'unvalidated_tip');
    assert.strictEqual(fence.validated, world.base);
    assert.strictEqual(fence.publishable, world.base, 'origin may only hold the fence');
  });
});

// ================================================================================================
// the predicate was not widened (a source pin, the style the sibling suite uses)
// ================================================================================================

describe('the `fenceTip` predicate is still `validated === sha || isAncestor`', () => {
  test('the two-part check is present verbatim, and the refusal still carries code `unvalidated_tip`', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'landing', 'fence.js'), 'utf8');
    const start = source.indexOf('function fenceTip(');
    assert.ok(start > 0, 'fenceTip is defined in lib/landing/fence.js');
    const rest = source.slice(start);
    const end = rest.indexOf('\nfunction ');
    const body = end === -1 ? rest : rest.slice(0, end);

    assert.ok(
      body.includes('validated === sha || isAncestor(workdir, sha, validated)'),
      'the predicate is still the two-part `validated === sha || isAncestor(workdir, sha, validated)`'
        + ' — a relaxation to a bare presence check would publish an unverified tip',
    );
    assert.ok(
      body.includes("code: 'unvalidated_tip'"),
      'the refusal still names the typed code `unvalidated_tip`',
    );
    assert.ok(
      body.includes('if (validated === null) return { ok: true, sha, mode: \'bootstrap\''),
      'the ONE legitimate ok-on-no-fence arm is the bootstrap read, still keyed on `validated === null`',
    );
  });
});
