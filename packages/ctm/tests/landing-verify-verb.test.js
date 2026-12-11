'use strict';
// Acceptance for the plain verb: `land verify [--target <t>] [--repo <dir>] [--json]` — ONE bounded,
// explicit operator act that re-runs the full landing gate for the CURRENT target tip and records
// through the ordinary verifier path.
//
// Tier: unit, on scratch repositories (`helpers/landing-world.js`). The gates are the sentinel script,
// never this repository's own suite; the CLI is driven as CHILD PROCESSES (the verb claims the runner
// LEASE, so the case needs real lease/process semantics), and "exactly one gate run" is asserted by
// the sentinel's own spawn counter (`gate-count`), never by wall time.
//
//   (a)    `--json` on a repo whose tip equals V is a no-op with reason `already_validated`;
//   (b)    it refuses (`busy`) while a live holder owns the runner lease (the cross-process in-flight
//          signal — `verifier.running` is per-process and cannot see the runner);
//   (c)    exactly one gate run is spawned per invocation;
//   (d)    a repeat invocation with no new commit is recorded (the observation's `unchanged` counter
//          moves) and still spawns exactly one run — not self-throttled into "retry until green".
//
// Acceptance for the bounded re-run, which EXTENDS the same verb:
//
//   land verify --tip <sha> --identity <key>[,<key>...] [--timeout-ms <n>] [--json] [--advance]
//
// Before this the ONLY way to re-prove a held identity was to let the runner cycle — the replay was
// "reachable only from inside a verifier run" (verifier-hold-probe.js:13-14). With the fence holding and
// the runner idle, a human had no unstick but waiting. The verb replays the NAMED identities at the
// NAMED tip, in this process, bounded, and moves no ref unless `--advance` is asked for.
//
//   (a)    the verb exists, is listed in `cli-spec.js`, and discovery names `--tip`, `--identity`,
//          `--timeout-ms` and `--advance`;
//   (b)    exit 0 ONLY when every named identity passed; 1 for any fail / inconclusive / unprobed row.
//          An identity the budget never reached is `unprobed` — never called passing or failing;
//   (c)    WITHOUT `--advance` no ref moves: `refs/landing/validated/<target>` is byte-identical before
//          and after (and, as a control, DOES move to the replay tip when `--advance` is passed);
//   (d)    the verb REFUSES while another LIVE process holds the verifier claim — the existing
//          `foreign_verifier` reason, through `verifierClaim.foreignLive` (no new lock);
//   (e)    a malformed `--identity` (not `<kind>\0<phase>\0<file>`, or an unknown kind) is refused with
//          a named error and exit 1 — never silently skipped.
//
// The bounded re-run cases run the verb IN PROCESS through the `configure()` seam (`deps.rerun` injected), so
// nothing there runs a real gate, test file or lint; the plain-verb cases above drive the CLI as children.

const { test, describe, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { createWorldRegistry } = require('./helpers/landing-world');

// The modules the bounded re-run verb's own suite drives directly.
const cliSpec = require('../lib/landing/cli-spec');
const failureIdentity = require('../lib/landing/failure-identity');
const verifierClaim = require('../lib/landing/verifier-claim');
const holdProbe = require('../lib/landing/verifier-hold-probe');
const verifyCli = require('../lib/landing/verify-cli');
const mergeFirst = require('../lib/landing/merge-first');
const trainClaim = require('../lib/landing/train-claim'); // the in-flight gate the red fence overrides
// The modules the "never ran a test" acceptance
// drives — the real gate, the fence state, and the predicate/retry-bound module itself.
const gate = require('../lib/landing/gate');
const fenceStatus = require('../lib/landing/fence-status');
const unmeasured = require('../lib/landing/verifier-unmeasured');
// The terminal-list cases read the ONE shared "files this log names as failed" helper the verifier and the
// base-rerun triage now both call, straight from its owner.
const triage = require('../lib/landing/triage');

const {
  mkWorld, mkTmp, advanceTarget, runOk, landSync, payloadOf, gateCount, landingDir, holdLease, metricLines, cleanup, killChildren,
} = createWorldRegistry();

after(async () => {
  await killChildren();
  await cleanup();
});

// The fence is ON in source; a case must not depend on the ambient environment of whoever runs it.
function fenceEnv() {
  return { LAND_MERGE_FIRST: '1', LAND_VALIDATED_FENCE: '1' };
}

function fenceRef(repo, target = 'main') {
  return `refs/landing/validated/${target}`;
}

function readFenceState(repo) {
  return JSON.parse(fs.readFileSync(path.join(landingDir({ repo }), 'fence-state.json'), 'utf8'));
}

// A world with main moved one commit PAST the fence, and V pinned at the world's base.
function mkHeldWorld(opts = {}) {
  const world = mkWorld(opts);
  runOk(world.repo, ['update-ref', fenceRef(world.repo), world.base]);
  world.tip = advanceTarget(world, 'moved.txt', 'moved\n', 'main: a landed commit');
  return world;
}

function verify(world, args = ['--json']) {
  return landSync(world, world.repo, ['verify', ...args], fenceEnv());
}

// A gate-first train gate is in flight on this repository — written as the same on-disk claim
// `train-async.gateBusy` reads (a LIVE pid, this test process, so a successor/child sees it as a foreign
// live train). `verify-cli.js#cmdVerify` calls the same `mergeFirst.verifierDue` the drain loop does, so
// this is the ref "a non-code path to a verify while a train gate is in flight".
function holdTrainGate(world, sinceMs = Date.now()) {
  fs.mkdirSync(landingDir(world), { recursive: true });
  fs.writeFileSync(trainClaim.claimPath(landingDir(world)), `${JSON.stringify({
    contract: 1, pid: process.pid, token: 'test-train-hold', trainId: 'train-redfence-hold', jobIds: ['fenceholdjob001'], since: sinceMs,
  })}\n`);
}

// A fence observation holding a FAILURE — the "no threshold" red.
function writeRedFence(world, extra = {}) {
  fs.mkdirSync(landingDir(world), { recursive: true });
  fs.writeFileSync(path.join(landingDir(world), 'fence-state.json'), `${JSON.stringify({
    target: 'main', lastVerdict: 'FAIL', holdReason: 'unclassified_fail', validated: world.base, ...extra,
  })}\n`);
}

describe('tip === V is a named no-op', () => {
  test('already_validated, and no gate is spawned', () => {
    const world = mkWorld();
    // The fence IS the tip: nothing to re-check.
    runOk(world.repo, ['update-ref', fenceRef(world.repo), world.base]);
    const res = verify(world);
    const payload = payloadOf(res);
    assert.strictEqual(res.status, 0, `stderr=${res.stderr}`);
    assert.strictEqual(payload.ok, true);
    assert.strictEqual(payload.reason, 'already_validated');
    assert.strictEqual(payload.target, 'main');
    assert.strictEqual(payload.tip, world.base);
    assert.strictEqual(payload.validated, world.base);
    assert.strictEqual(gateCount(world), 0, 'a no-op must not run the gate');
    assert.strictEqual(fs.existsSync(path.join(landingDir(world), 'fence-state.json')), false,
      'a no-op writes no observation');
  });

  test('the human line names the no-op', () => {
    const world = mkWorld();
    runOk(world.repo, ['update-ref', fenceRef(world.repo), world.base]);
    const res = verify(world, []);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /verify: main is already validated at /);
    assert.strictEqual(gateCount(world), 0);
  });
});

describe('a live runner lease is the cross-process in-flight signal', () => {
  test('busy, with the holder named, and no gate is spawned', () => {
    const world = mkHeldWorld();
    // `holdLease` writes the lease with a LIVE pid (this test process) — exactly what a runner holding
    // the verifier looks like to another process.
    holdLease(world);
    const res = verify(world);
    const payload = payloadOf(res);
    assert.strictEqual(res.status, 1, `expected a refusal, got status=${res.status} stderr=${res.stderr}`);
    assert.strictEqual(payload.ok, false);
    assert.strictEqual(payload.reason, 'busy');
    assert.ok(payload.holder && payload.holder.pid === process.pid, `holder=${JSON.stringify(payload.holder)}`);
    assert.strictEqual(gateCount(world), 0, 'a refusal must not run the gate');
    assert.ok(!fs.existsSync(path.join(landingDir(world), 'fence-state.json')), 'a refusal writes no observation');
  });

  test('the human line says to retry when the runner is idle', () => {
    const world = mkHeldWorld();
    holdLease(world);
    const res = verify(world, []);
    assert.strictEqual(res.status, 1);
    assert.match(res.stdout, /verify: busy — the landing runner holds the lease/);
  });
});

describe('`land verify` is not refused `gate_busy` while the fence is red', () => {
  // `landEnv` ships `LAND_FIRST=0` (the legacy fixtures here assert gate-first), so these cases opt the
  // land-first refusal back on explicitly — the same `LAND_FIRST: '1'` every land-first case passes.
  const verifyLandFirst = (world, extra = {}) => landSync(world, world.repo, ['verify', '--json'], { ...fenceEnv(), LAND_FIRST: '1', ...extra });

  test('a red fence overrides an in-flight gate: the verb runs the gate instead of refusing gate_busy', () => {
    const world = mkHeldWorld();
    holdTrainGate(world);
    writeRedFence(world);
    const res = verifyLandFirst(world);
    const payload = payloadOf(res);
    assert.notStrictEqual(payload.reason, 'gate_busy', `the previous refusal is gone: ${JSON.stringify(payload)}`);
    assert.strictEqual(res.status, 0, `a completed run is not a CLI failure: ${res.stderr}`);
    assert.strictEqual(payload.ok, true);
    assert.strictEqual(payload.verdict, 'PASS');
    assert.strictEqual(gateCount(world), 1, 'the gate ran — the machine was handed to the verifier');
  });

  test('golden: a GREEN fence keeps exactly today’s `gate_busy` refusal', () => {
    const world = mkHeldWorld();
    holdTrainGate(world);
    const res = verifyLandFirst(world);
    const payload = payloadOf(res);
    assert.strictEqual(res.status, 1, `expected the steady-state refusal, got status=${res.status} stderr=${res.stderr}`);
    assert.strictEqual(payload.ok, false);
    assert.strictEqual(payload.reason, 'gate_busy');
    assert.strictEqual(gateCount(world), 0, 'a refusal runs no gate');
  });

  test('`LAND_BROKER_PRIORITY=0` restores today’s refusal even with a red fence', () => {
    const world = mkHeldWorld();
    holdTrainGate(world);
    writeRedFence(world);
    const res = verifyLandFirst(world, { LAND_BROKER_PRIORITY: '0' });
    const payload = payloadOf(res);
    assert.strictEqual(res.status, 1);
    assert.strictEqual(payload.reason, 'gate_busy', `the kill switch restores the refusal exactly: ${JSON.stringify(payload)}`);
    assert.strictEqual(gateCount(world), 0, 'the switch off runs no gate');
  });
});

describe('one gate run per invocation, and a repeat is recorded and runs again', () => {
  test('a FAILing gate runs exactly once, holds the fence, and the observation carries the reason', () => {
    const world = mkHeldWorld();
    fs.writeFileSync(path.join(world.sentinelDir, 'exit-code'), '1\n');
    const res = verify(world);
    const payload = payloadOf(res);
    assert.strictEqual(res.status, 0, `a completed run is not a CLI failure: ${res.stderr}`);
    assert.strictEqual(payload.ok, true);
    assert.strictEqual(payload.verdict, 'FAIL');
    // The sentinel's log names no test file, so the identity list is empty and the run is unattributable.
    assert.strictEqual(payload.reason, 'hold');
    assert.strictEqual(payload.advanced, false);
    assert.strictEqual(gateCount(world), 1, 'exactly one gate run');

    const observed = readFenceState(world.repo);
    assert.strictEqual(observed.lastVerdict, 'FAIL');
    assert.strictEqual(observed.holdReason, 'unclassified_fail', JSON.stringify(observed));
    assert.strictEqual(observed.validated, world.base, 'the fence did not move');
    assert.strictEqual(observed.unchanged, 1);
  });

  test('a second invocation with no new commit runs again and increments the observation counter', () => {
    const world = mkHeldWorld();
    fs.writeFileSync(path.join(world.sentinelDir, 'exit-code'), '1\n');
    const first = payloadOf(verify(world));
    const second = payloadOf(verify(world));
    assert.strictEqual(first.reason, 'hold');
    assert.strictEqual(second.reason, 'hold');
    assert.strictEqual(gateCount(world), 2, 'one run per invocation — no self-throttle, no loop');
    const observed = readFenceState(world.repo);
    assert.strictEqual(observed.unchanged, 2, 'the repeat was recorded');
    assert.strictEqual(observed.holdReason, 'unclassified_fail');
  });

  test('a PASSing gate advances the fence onto the tip it gated, once', () => {
    const world = mkHeldWorld();
    const res = verify(world);
    const payload = payloadOf(res);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(payload.reason, 'advance');
    assert.strictEqual(payload.verdict, 'PASS');
    assert.strictEqual(payload.advanced, true);
    assert.strictEqual(gateCount(world), 1);
    assert.strictEqual(runOk(world.repo, ['rev-parse', fenceRef(world.repo)]).trim(), world.tip, 'V moved onto the tip');
    // A second invocation now finds nothing to do — the fence is the tip.
    const again = payloadOf(verify(world));
    assert.strictEqual(again.reason, 'already_validated');
    assert.strictEqual(gateCount(world), 1, 'the no-op spawned nothing');
  });
});

describe('the verb is wired into bin/land.js, and a repo with no fence is refused by name', () => {
  test('usage row and flag spec', () => {
    const land = require('../bin/land');
    assert.ok(land.USAGE.split('\n').includes('  land verify [--target <name>] [--repo <path>] [--json]'), land.USAGE);
    // The bounded re-run extends the SAME row with its own flags — `--tip`, comma-separated
    // `--identity`, the whole-verb `--timeout-ms` and the `--advance` opt-in.
    assert.deepStrictEqual(land.FLAG_SPECS.verify, {
      bool: ['json', 'advance'], value: ['target', 'repo', 'tip', 'identity', 'timeout-ms'],
    });
    assert.ok(land.USAGE.split('\n').includes(
      '  land verify --tip <sha> --identity <key>[,<key>...] [--timeout-ms <n>] [--json] [--advance]',
    ), land.USAGE);
  });

  test('no fence at all is a named refusal (no_validated_base), never an invented bootstrap', () => {
    const world = mkWorld();
    const tip = advanceTarget(world, 'moved.txt', 'moved\n', 'main: a landed commit');
    assert.notStrictEqual(tip, world.base);
    const res = verify(world);
    const payload = payloadOf(res);
    assert.strictEqual(res.status, 1, `stderr=${res.stderr}`);
    assert.strictEqual(payload.ok, false);
    assert.strictEqual(payload.reason, 'no_validated_base');
    assert.strictEqual(gateCount(world), 0);
  });
});

// ================================================================================================
// The bounded re-run verb: `--tip <sha> --identity <key>[,<key>...]`
// ================================================================================================
//
// These cases run the verb IN PROCESS through `configure()` (the seam `bin/land.js` uses at load): the
// per-identity replay is injected through `deps.rerun` — the SAME seam `verifier-hold-probe.js` takes —
// so nothing here runs a real gate, test file or lint, and the whole block finishes in milliseconds.

// The layout, resolved — no case spells a project directory.
const CTM_DIR = failureIdentity.PHASE_PROJECT['ctm-lint'];
const K1 = failureIdentity.identityKey({ kind: 'test', phase: '', key: `${CTM_DIR}/tests/one.test.js` });
const K2 = failureIdentity.identityKey({ kind: 'test', phase: '', key: `${CTM_DIR}/tests/two.test.js` });
const K_LINT = failureIdentity.identityKey({ kind: 'lint', phase: 'ctm-lint', key: 'node tools/lint-parallel.js' });

// The scratch repo's context, exactly as `bin/land.js#context` builds it.
function ctxFor(dir) {
  return { cwd: dir, top: dir, common: path.join(dir, '.git'), root: path.join(dir, '.git', 'landing') };
}

// The verb talks to the process through `configure()`; each case reads back the payload the verb emitted
// and the human text instead of writing stdout.
function capture() {
  const state = { payload: null, human: null };
  verifyCli.configure({
    progress: () => {},
    emitJsonOrLine: (opts, payload, human) => { state.payload = payload; state.human = human; },
    context: ctxFor,
    CONTRACT: 1,
  });
  return state;
}

function optsFor({ identity, tip, target, timeoutMs, json = true, advance = false } = {}) {
  const values = {};
  if (identity !== undefined) values.identity = identity;
  if (tip !== undefined) values.tip = tip;
  if (target !== undefined) values.target = target;
  if (timeoutMs !== undefined) values['timeout-ms'] = timeoutMs;
  const flags = new Set(json ? ['json'] : []);
  if (advance) flags.add('advance');
  return { flags, values, positionals: [] };
}

// A replay that reports `passed` for the identities in `passing` and `false` for the rest, recording
// every call so the arguments (tip, timeoutMs) are observable. `passing === null` passes everything.
function replay(passing = null, seen = []) {
  const pass = passing ? new Set(passing) : null;
  return async ({ identity, tip, timeoutMs }) => {
    const key = failureIdentity.identityKey(identity);
    seen.push({ key, tip, timeoutMs });
    return { passed: pass === null ? true : pass.has(key), seconds: 0.25 };
  };
}

function validatedTipOf(repo) {
  try {
    return runOk(repo, ['rev-parse', fenceRef(repo)]).trim();
  } catch (error) {
    /* expected: the fence was never created in this world */
    return null;
  }
}

// ================================================================================================
// The verb exists, is listed in cli-spec.js, and discovery names every new flag
// ================================================================================================

describe('`land verify --tip/--identity/--timeout-ms/--advance` is a declared surface', () => {
  test('cli-spec.js declares the four flags on the `verify` row and the usage text names them', () => {
    const row = cliSpec.FLAG_SPECS.verify;
    assert.ok(row, 'the verify row exists');
    assert.deepStrictEqual([...row.value].sort(), ['identity', 'repo', 'target', 'timeout-ms', 'tip'],
      '--tip, --identity and --timeout-ms are declared value flags (alongside the existing --target/--repo)');
    assert.ok(row.bool.includes('advance'), '--advance is a declared boolean');
    assert.ok(row.bool.includes('json'), 'the pre-existing --json boolean survives');

    const usage = cliSpec.usageText(300);
    for (const flag of ['--tip', '--identity', '--timeout-ms', '--advance']) {
      assert.ok(usage.includes(flag), `the discovery surface lists ${flag}`);
    }
    // Back-compat discovery: the line for the ordinary verb is still there.
    assert.ok(usage.includes('land verify [--target <name>] [--repo <path>] [--json]'), 'the plain-verb line is unchanged');
  });

  test('the verb is reachable through `cmdVerify` and its replay path is exported', () => {
    assert.strictEqual(typeof verifyCli.cmdVerify, 'function');
    assert.strictEqual(typeof verifyCli.replayAtTip, 'function', 'the replay path is exposed for its own suite');
  });

  test('the comma surface — one `--identity` flag naming two comma-separated keys replays BOTH', async () => {
    // The documented surface is `--identity <key>[,<key>...]` (the `--radar-for` idiom), NOT a
    // repeatable flag: `parseArgs` keeps only the LAST value of a repeated flag, so the comma form is
    // what the CLI actually offers. The usage line must spell it that way and nothing else.
    const usage = cliSpec.usageText(300);
    assert.ok(usage.includes('--identity <key>[,<key>...]'),
      'the usage line advertises the comma form');
    assert.ok(!usage.includes('[--identity <key> ...]'), 'the repeatable form is gone');

    // The pure helper: one comma-separated string splits into both keys.
    assert.deepStrictEqual(verifyCli.identityValues(`${K1},${K2}`), [K1, K2],
      'a single comma-separated flag value yields both keys');

    const world = mkWorld();
    const state = capture();
    const seen = [];
    const code = await verifyCli.cmdVerify(
      optsFor({ identity: `${K1},${K2}`, tip: world.base }), world.repo, { rerun: replay(null, seen) },
    );
    assert.strictEqual(code, 0, 'both identities passed');
    assert.deepStrictEqual(seen.map((row) => row.key), [K1, K2],
      'BOTH comma-separated keys were replayed');
    assert.deepStrictEqual(state.payload.identities, [K1, K2], 'payload.identities lists both');
  });
});

// ================================================================================================
// Exit 0 only when every named identity passed; every other row is exit 1
// ================================================================================================

describe('the exit code is 0 only when every named identity passed', () => {
  test('all named identities green ⇒ exit 0, reason replay_passed, one PASS row each', async () => {
    const world = mkWorld();
    const state = capture();
    const code = await verifyCli.cmdVerify(
      optsFor({ identity: [K1, K2, K_LINT], tip: world.base }),
      world.repo, { rerun: replay() },
    );
    assert.strictEqual(code, 0, 'every identity passed');
    assert.strictEqual(state.payload.ok, true);
    assert.strictEqual(state.payload.reason, 'replay_passed');
    assert.deepStrictEqual(state.payload.results.map((row) => row.outcome), ['pass', 'pass', 'pass']);
    assert.deepStrictEqual(state.payload.identities, [K1, K2, K_LINT], 'the results are in the order asked');
    assert.deepStrictEqual(state.payload.failed, []);
    assert.deepStrictEqual(state.payload.inconclusive, []);
    assert.deepStrictEqual(state.payload.unprobed, []);
  });

  test('one identity red ⇒ exit 1, the failing key is named, and the rest are still measured (no early exit)', async () => {
    const world = mkWorld();
    const state = capture();
    const seen = [];
    const code = await verifyCli.cmdVerify(
      optsFor({ identity: [K1, K2, K_LINT], tip: world.base }),
      world.repo, { rerun: replay([K1, K_LINT], seen) },
    );
    assert.strictEqual(code, 1, 'a failure is exit 1');
    assert.strictEqual(state.payload.ok, false);
    assert.strictEqual(state.payload.reason, 'replay_failed');
    assert.deepStrictEqual(state.payload.failed, [K2], 'exactly the failing identity is named');
    assert.strictEqual(seen.length, 3, 'EVERY named identity is measured — no early exit');
    assert.deepStrictEqual(state.payload.results.map((row) => row.outcome), ['pass', 'fail', 'pass']);
  });

  test('an inconclusive replay ⇒ exit 1 and is never counted as a pass', async () => {
    const world = mkWorld();
    const state = capture();
    const code = await verifyCli.cmdVerify(
      optsFor({ identity: [K1], tip: world.base }),
      world.repo, { rerun: async () => ({ inconclusive: 'the tip rerun was stopped', seconds: 0.1 }) },
    );
    assert.strictEqual(code, 1, 'an inconclusive replay is exit 1');
    assert.deepStrictEqual(state.payload.inconclusive, [K1]);
    assert.deepStrictEqual(state.payload.failed, [], 'inconclusive is not "failed"');
    assert.strictEqual(state.payload.results[0].outcome, 'inconclusive');
  });

  test('an identity the budget never reached is `unprobed` ⇒ exit 1, never PASS and never FAIL', async () => {
    const world = mkWorld();
    const state = capture();
    const seen = [];
    let clock = 0;
    const code = await verifyCli.cmdVerify(
      optsFor({ identity: [K1, K2, K_LINT], tip: world.base, timeoutMs: '2500' }),
      world.repo, { rerun: replay(null, seen), now: () => (clock += 1000) },
    );
    assert.strictEqual(code, 1, 'an unprobed identity is exit 1');
    assert.deepStrictEqual(state.payload.results.map((row) => row.outcome), ['pass', 'pass', 'unprobed']);
    assert.deepStrictEqual(state.payload.unprobed, [K_LINT]);
    assert.strictEqual(seen.length, 2, 'the identity past the budget was never replayed');
    // The ONE budget is threaded as what is LEFT of it — no second number is invented.
    assert.strictEqual(seen[0].timeoutMs, 1500, 'the remaining budget after one 1000 ms tick of 2500 ms');
    assert.strictEqual(seen[1].timeoutMs, 500);
    // An `unprobed` row is neither a pass nor a failure in the data either.
    assert.ok(!state.payload.failed.includes(K_LINT) && !state.payload.inconclusive.includes(K_LINT));
  });

  test('a non-positive or non-numeric --timeout-ms is refused by name, not silently replaced', async () => {
    const world = mkWorld();
    const state = capture();
    const code = await verifyCli.cmdVerify(
      optsFor({ identity: [K1], tip: world.base, timeoutMs: 'nope' }), world.repo, { rerun: replay() },
    );
    assert.strictEqual(code, 1);
    assert.strictEqual(state.payload.reason, 'bad_timeout');
    assert.strictEqual(state.payload.ok, false);
  });

  test('the default budget IS the probe’s own whole-probe number (`probeTotalMs`)', () => {
    // `--timeout-ms` absent ⇒ `probeTotalMs()` — the same number, never a second one.
    assert.strictEqual(verifyCli.replayBudgetMs(optsFor({})), holdProbe.probeTotalMs());
    assert.strictEqual(verifyCli.replayBudgetMs(optsFor({ timeoutMs: '5000' })), 5000);
    assert.strictEqual(verifyCli.replayBudgetMs(optsFor({ timeoutMs: '0' })), null);
  });
});

// ================================================================================================
// Without `--advance` no ref moves
// ================================================================================================

describe('the verb moves no ref unless `--advance` is passed', () => {
  test('a fully-green replay WITHOUT --advance leaves refs/landing/validated/<target> byte-identical', async () => {
    const world = mkWorld();
    // The fence sits at the base; main has moved PAST it — the exact shape an operator re-proves by hand.
    runOk(world.repo, ['update-ref', fenceRef(world.repo), world.base]);
    const tip = advanceTarget(world, 'moved.txt', 'moved\n', 'main: moved');
    const before = runOk(world.repo, ['rev-parse', fenceRef(world.repo)]).trim();
    const state = capture();

    const code = await verifyCli.cmdVerify(
      optsFor({ identity: [K1, K2], tip }), world.repo, { rerun: replay() },
    );

    assert.strictEqual(code, 0, 'every identity passed');
    assert.strictEqual(state.payload.advanced, false, 'no advance was reported');
    assert.strictEqual(state.payload.tip, tip, 'the replay ran at the named tip');
    const after = runOk(world.repo, ['rev-parse', fenceRef(world.repo)]).trim();
    assert.strictEqual(after, before, 'the validated ref is byte-identical before and after');
    assert.strictEqual(after, world.base, 'and it is still the value it started at — the tip moved nothing');
  });

  test('WITH --advance a fully-green replay moves the fence to the replay tip (the control)', async () => {
    const world = mkWorld();
    runOk(world.repo, ['update-ref', fenceRef(world.repo), world.base]);
    const tip = advanceTarget(world, 'moved.txt', 'moved\n', 'main: moved');
    const moved = [];
    const state = capture();

    const code = await verifyCli.cmdVerify(
      optsFor({ identity: [K1], tip, advance: true }),
      world.repo,
      {
        rerun: replay(),
        // The injected mover is the seam the advancing path uses; a real CAS moves the real ref.
        advance: (workdir, due) => { runOk(workdir, ['update-ref', fenceRef(workdir), due.tip]); moved.push(due); return { advanced: true, advancedAt: 4242 }; },
      },
    );

    assert.strictEqual(code, 0);
    assert.strictEqual(state.payload.advanced, true, 'control: the advance is reported');
    assert.strictEqual(moved.length, 1, 'the mover ran once');
    assert.strictEqual(moved[0].validated, world.base, 'the mover is handed the fence value read under the claim');
    assert.strictEqual(validatedTipOf(world.repo), tip, 'the fence moved onto the replay tip');
  });

  test('the default mover IS `mergeFirst.advanceValidated` — the same function, never a lookalike copy', async () => {
    const world = mkWorld();
    runOk(world.repo, ['update-ref', fenceRef(world.repo), world.base]);
    const tip = advanceTarget(world, 'moved.txt', 'moved\n', 'main: moved');
    const state = capture();
    // The identity claim: the verb owns NO mover of its own — its default resolves to merge-first's
    // export. Drive the PRODUCTION path (no injected `advance`) with merge-first's export swapped for a
    // spy: an interception means the verb called THAT function. A local copy (the defect this replaces)
    // would run its own body and the spy would never fire.
    const original = mergeFirst.advanceValidated;
    const spied = [];
    mergeFirst.advanceValidated = function spy(workdir, due) { spied.push(due); return original(workdir, due); };
    let code;
    try {
      code = await verifyCli.cmdVerify(
        optsFor({ identity: [K1], tip, advance: true }), world.repo, { rerun: replay() },
      );
    } finally {
      mergeFirst.advanceValidated = original;
    }
    assert.strictEqual(code, 0);
    assert.strictEqual(spied.length, 1, 'the verb\'s default mover IS mergeFirst.advanceValidated');
    assert.strictEqual(state.payload.advanced, true, 'the real mover advanced the fence');
    assert.strictEqual(validatedTipOf(world.repo), tip, '…onto the replay tip');
  });
});

// ================================================================================================
// Refuse while another live process holds the verifier claim
// ================================================================================================

describe('a live foreign verifier claim refuses the verb with `foreign_verifier`', () => {
  test('a claim held by another LIVE process ⇒ exit 1, reason foreign_verifier, and no replay ran', async () => {
    const world = mkWorld();
    const root = landingDir(world);
    // A live pid that is not this process: the test process's own parent — the same fixture
    // `tests/landing-merge-first.test.js` uses for "another live process holds it".
    verifierClaim.acquire(root, { tip: world.base, pid: process.ppid });
    const state = capture();
    let calls = 0;
    const code = await verifyCli.cmdVerify(
      optsFor({ identity: [K1], tip: world.base }),
      world.repo, { rerun: async () => { calls += 1; return { passed: true, seconds: 0 }; } },
    );
    assert.strictEqual(code, 1, 'a foreign live claim is exit 1');
    assert.strictEqual(state.payload.ok, false);
    assert.strictEqual(state.payload.reason, 'foreign_verifier');
    assert.strictEqual(state.payload.holder.pid, process.ppid, 'the holder is surfaced');
    assert.strictEqual(calls, 0, 'nothing was replayed — the verb refused rather than racing');
    await verifierClaim.release(root, process.ppid);
  });

  test('a claim naming a DEAD pid is stale, not foreign — the verb proceeds', async () => {
    const world = mkWorld();
    // A pid that cannot be live: the claim is stale and is treated as absent (`state.pidIsAlive`).
    verifierClaim.acquire(landingDir(world), { tip: world.base, pid: 2 ** 30 });
    const state = capture();
    const code = await verifyCli.cmdVerify(
      optsFor({ identity: [K1], tip: world.base }), world.repo, { rerun: replay() },
    );
    assert.strictEqual(code, 0, 'a stale claim does not block the verb');
    assert.strictEqual(state.payload.reason, 'replay_passed');
  });
});

// ================================================================================================
// A malformed identity is a NAMED refusal, never a silent skip
// ================================================================================================

describe('a malformed `--identity` is refused with a named error and exit 1', () => {
  test('a key with the wrong shape (no NUL separators) is refused, and nothing is replayed', async () => {
    const world = mkWorld();
    const state = capture();
    let calls = 0;
    const code = await verifyCli.cmdVerify(
      optsFor({ identity: ['not-an-identity'], tip: world.base }),
      world.repo, { rerun: async () => { calls += 1; return { passed: true, seconds: 0 }; } },
    );
    assert.strictEqual(code, 1, 'exit 1');
    assert.strictEqual(state.payload.reason, 'bad_identity');
    assert.strictEqual(state.payload.ok, false);
    assert.ok(String(state.payload.message).length > 0, 'the refusal names the offending value');
    assert.strictEqual(calls, 0, 'the malformed key was never silently skipped and never run');
  });

  test('a key with an UNKNOWN kind is refused (a kind this module never minted)', async () => {
    const world = mkWorld();
    const state = capture();
    const code = await verifyCli.cmdVerify(
      optsFor({ identity: [`mystery\u0000ctm-lint\u0000${CTM_DIR}/x.js`], tip: world.base }),
      world.repo, { rerun: replay() },
    );
    assert.strictEqual(code, 1);
    assert.strictEqual(state.payload.reason, 'bad_identity');
  });

  test('a well-formed key alongside a malformed one refuses the WHOLE call before any replay', async () => {
    const world = mkWorld();
    const state = capture();
    let calls = 0;
    const code = await verifyCli.cmdVerify(
      optsFor({ identity: [K1, 'garbage'], tip: world.base }),
      world.repo, { rerun: async () => { calls += 1; return { passed: true, seconds: 0 }; } },
    );
    assert.strictEqual(code, 1);
    assert.strictEqual(state.payload.reason, 'bad_identity');
    assert.strictEqual(calls, 0, 'validation happens before anything runs');
  });

  test('--identity without --tip, and --tip without --identity, are both named refusals', async () => {
    const world = mkWorld();
    const missingTip = capture();
    assert.strictEqual(
      await verifyCli.cmdVerify(optsFor({ identity: [K1] }), world.repo, { rerun: replay() }), 1,
    );
    assert.strictEqual(missingTip.payload.reason, 'tip_required');

    const missingIdentity = capture();
    assert.strictEqual(
      await verifyCli.cmdVerify(optsFor({ tip: world.base }), world.repo, { rerun: replay() }), 1,
    );
    assert.strictEqual(missingIdentity.payload.reason, 'no_identity');
  });

  test('a --tip that does not resolve in this repository is refused by name', async () => {
    const world = mkWorld();
    const state = capture();
    const code = await verifyCli.cmdVerify(
      optsFor({ identity: [K1], tip: 'f'.repeat(40) }), world.repo, { rerun: replay() },
    );
    assert.strictEqual(code, 1);
    assert.strictEqual(state.payload.reason, 'bad_tip');
  });
});

// ================================================================================================
// Back-compat — the plain verb (no --tip, no --identity) is untouched
// ================================================================================================

describe('back-compat — the plain verb (no --tip, no --identity) is untouched', () => {
  test('a tip already validated reports `already_validated` and exit 0 — the replay path is not entered', async () => {
    const world = mkWorld();
    const tip = runOk(world.repo, ['rev-parse', 'main']).trim();
    runOk(world.repo, ['update-ref', fenceRef(world.repo), tip]);
    const state = capture();
    const code = await verifyCli.cmdVerify(optsFor({}), world.repo, {});
    assert.strictEqual(code, 0);
    assert.strictEqual(state.payload.reason, 'already_validated');
    assert.strictEqual(state.payload.ok, true);
    assert.strictEqual(state.payload.tip, tip);
    assert.strictEqual(state.payload.results, undefined, 'the plain-verb payload carries no replay rows');
  });

  test('a repository with no validated base reports `no_validated_base` (the plain-verb due facts, unchanged)', async () => {
    const world = mkWorld();
    const state = capture();
    const code = await verifyCli.cmdVerify(optsFor({}), world.repo, {});
    assert.strictEqual(code, 1);
    assert.strictEqual(state.payload.reason, 'no_validated_base');
    assert.strictEqual(state.payload.ok, false);
  });

  test('the pure helpers default sanely (no identity ⇒ empty list)', () => {
    assert.deepStrictEqual(verifyCli.identityValues(undefined), []);
    assert.deepStrictEqual(verifyCli.identityValues(K1), [K1]);
    assert.deepStrictEqual(verifyCli.identityValues([K1, K2]), [K1, K2]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════════════════
// A verify that never executed a test is
// INCONCLUSIVE, never a FAIL. This block is the acceptance for the classification in
// `lib/landing/verifier-unmeasured.js`. (Moved here from its own file: the repo's test-FILE ceiling
// has zero headroom, so the cases live in this file — the most headroom of the landing test files.)
//
//   (1)  the gate's OWN evidence ("test planner could not build an executable snapshot plan", or a
//        `Cannot find module` whose require stack is inside the verify worktree) is classified
//        `gate_unmeasured` -> `{verdict: null}` -> the fence records INCONCLUSIVE, never FAIL.
//   (2)  an INCONCLUSIVE run does NOT leave its range in `attempted`, so `verifierNeeded` still returns
//        it on the next tick — while a genuine FAIL keeps today's behaviour exactly.
//   (3)  the retry materializes a FRESH worktree path (`…-retry<n>`), never the torn one.
//   (4)  the outcome and its reason are visible: one progress line, and the metric row's `reason` reads
//        `gate_unmeasured` (distinguishable from a real FAIL).
//
// Scratch worlds only (`tests/helpers/landing-world.js`); the evidence legs run the REAL `gate.runGate`
// in-process against a scripted planner failure, so the classification is exercised end to end. Every
// name here is `vfy`-prefixed because the verb suites above own the unprefixed ones (`ctxFor`).
// ═══════════════════════════════════════════════════════════════════════════════════════════════════

// A synthetic run log, shaped like the planner-refusal output the predicate reads (the example module
// path and the worktree job id are made up).
const VFY_PLANNER_REFUSAL_LOG = [
  "[test-plan] Cannot find module '../../../lib/example-mask.js'",
  'Require stack:',
  '- .worktrees/land-verify-main-000000000001/bin/logical-source/init/01.js',
  '- .worktrees/land-verify-main-000000000001/bin/logical-source.js',
  '- .worktrees/land-verify-main-000000000001/bin/test-impact-graph-logical.js',
  '- .worktrees/land-verify-main-000000000001/bin/test-plan.js',
  '[test-gate] VERDICT: FAIL (test planner could not build an executable snapshot plan)',
  '[gate] commit-gate: exited 1',
  '',
].join('\n');

// The per-case reset the whole block shares (the loop's own state, the retry counter, and the child
// processes a scripted gate leaves behind).
async function vfyReset() {
  mergeFirst.verifierReset();
  unmeasured.resetAttempts();
  await killChildren();
}

function vfyCtxFor(world) {
  return { cwd: world.repo, root: path.join(world.repo, '.git', 'landing'), common: path.join(world.repo, '.git') };
}

function vfyScriptGate(lines) {
  const file = path.join(mkTmp('verifier-unmeasured-gate-'), 'gate.sh');
  fs.writeFileSync(file, ['#!/bin/sh', '# The torn-planner fixture gate — never this repository’s own suite.', ...lines, 'exit 1', ''].join('\n'));
  return `/bin/sh ${file}`;
}

// A world whose main is one commit past the fence, so a verify is due on that tip.
function vfyDueWorld(gateRun) {
  mergeFirst.verifierReset();
  unmeasured.resetAttempts();
  const world = mkWorld({ gateRun });
  runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
  const tip = advanceTarget(world, 'other.txt', 'moved\n', 'main: the tip nobody has verified');
  return { world, ctx: vfyCtxFor(world), tip };
}

async function vfyRunTick(ctx, deps = {}) {
  const started = mergeFirst.verifierTick(ctx, null, deps);
  const result = await mergeFirst.verifierSettled();
  return { started, result };
}

// --- the predicate, over the run log's own bytes ---------------------------------------------------------

describe('the planner-failure predicate', () => {
  afterEach(vfyReset);

  test('a planner-refusal log is unmeasured, with or without the worktree to scope the stack', () => {
    assert.strictEqual(unmeasured.plannerCouldNotPlan(VFY_PLANNER_REFUSAL_LOG), true, 'the refusal line alone is proof');
    assert.strictEqual(unmeasured.plannerCouldNotPlan(VFY_PLANNER_REFUSAL_LOG, '/w/land-verify-main-000000000001'), true);
  });

  test('the other planner refusal is the same statement', () => {
    const log = '[test-gate] VERDICT: FAIL (invalid test planner output)\n';
    assert.strictEqual(unmeasured.plannerCouldNotPlan(log), true);
  });

  test('a genuine test failure is NOT unmeasured', () => {
    const log = [
      '[test-gate] >>> ctm-selected',
      '[ctm-selected] FAILED (1 file(s)):',
      '  - tests/thing.test.js',
      '[test-gate] failing: phase=ctm-selected',
      '[gate] sentinel: exited 1',
      '',
    ].join('\n');
    assert.strictEqual(unmeasured.plannerCouldNotPlan(log), false);
  });

  test('a `Cannot find module` is unmeasured only when the require stack is INSIDE the verify worktree', () => {
    const inside = [
      "[test-plan] Cannot find module '../../../lib/example-mask.js'",
      'Require stack:',
      '- .worktrees/land-verify-main-000000000001/bin/test-plan.js',
      '',
    ].join('\n');
    assert.strictEqual(unmeasured.plannerCouldNotPlan(inside, '/repo/.worktrees/land-verify-main-000000000001'), true);
    assert.strictEqual(unmeasured.plannerCouldNotPlan(inside, '/repo/.worktrees/land-verify-main-aaaaaaaaaaaa'), false, 'a stack outside the worktree proves nothing about the tree');
    assert.strictEqual(unmeasured.plannerCouldNotPlan(inside, null), false, 'no worktree to check -> not proven');
  });

  test('a stack-less module error is not proof (a planner bug prints the same line)', () => {
    assert.strictEqual(unmeasured.plannerCouldNotPlan("[test-plan] Cannot find module 'x'\n", '/repo/.worktrees/land-verify-main-000000000001'), false);
  });

  test('empty / non-string logs are never unmeasured', () => {
    assert.strictEqual(unmeasured.plannerCouldNotPlan(''), false);
    assert.strictEqual(unmeasured.plannerCouldNotPlan(null), false);
  });
});

// --- the REAL gate classifies its own evidence --------------------------------------

describe('the real gate records a torn planner as unmeasured, never FAIL', () => {
  afterEach(vfyReset);

  test('a planner refusal → INCONCLUSIVE, holdReason inconclusive, metric reason gate_unmeasured', async () => {
    const { world, ctx } = vfyDueWorld(vfyScriptGate([
      "printf '%s\\n' '[test-plan] Cannot find module ../../../lib/example-mask.js' >&2",
      "printf '%s\\n' 'Require stack:' >&2",
      "printf '%s\\n' '- .worktrees/land-verify-main-000000000001/bin/test-plan.js' >&2",
      "printf '%s\\n' '[test-gate] VERDICT: FAIL (test planner could not build an executable snapshot plan)' >&2",
    ]));
    const progress = [];
    const { started, result } = await vfyRunTick(ctx, { progress: (line) => progress.push(line) });

    assert.ok(started, 'a run was due');
    assert.strictEqual(result.verdict, 'INCONCLUSIVE', 'a run that measured nothing is INCONCLUSIVE');

    const state = fenceStatus.readFenceState(ctx.root);
    assert.notStrictEqual(state.lastVerdict, 'FAIL', 'the fence is NOT marked FAIL by a run that ran no test');
    assert.strictEqual(state.holdReason, 'inconclusive', 'the ordinary non-FAIL hold word');
    assert.notStrictEqual(state.holdReason, 'unclassified_fail', 'the spurious word is gone');
    assert.deepStrictEqual(state.holdIdentities, [], 'and the identity list is still empty — the signature');

    const rows = metricLines(world).filter((row) => row.event === 'verify');
    assert.strictEqual(rows.length, 1, 'one verify row');
    assert.strictEqual(rows[0].verdict, 'INCONCLUSIVE');
    assert.strictEqual(rows[0].reason, 'gate_unmeasured', 'the reason is distinguishable from a real FAIL');
  });

  test('an ordinary failing gate is still FAIL / gate_failed', async () => {
    const { ctx } = vfyDueWorld(vfyScriptGate(["printf '[gate] sentinel: exited 1\\n'"]));
    const { result } = await vfyRunTick(ctx, {});
    assert.strictEqual(result.verdict, 'FAIL', 'a genuine failure is untouched');
    assert.notStrictEqual(result.verdict, 'INCONCLUSIVE');
  });
});

// --- the tick, with a scripted gate result ------------------------------------

describe('the INCONCLUSIVE retry bound and the fresh worktree path', () => {
  afterEach(vfyReset);

  function vfyStubGate(t, runGate) {
    const saved = gate.runGate;
    t.after(() => { gate.runGate = saved; });
    gate.runGate = runGate;
  }

  // A gate result that measured nothing, writing the refusal into its own log (as `tools/test-gate.sh` does).
  function vfyUnmeasuredGate(sink) {
    return (gateCtx) => {
      fs.writeFileSync(gateCtx.logFile, '[test-gate] VERDICT: FAIL (test planner could not build an executable snapshot plan)\n');
      sink.push(gateCtx.dir);
      return { verdict: null, reason: 'gate_unmeasured', seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'h', selection: null, shadow: null };
    };
  }

  test('after an INCONCLUSIVE run the range is NOT attempted and is due again', async (t) => {
    const { ctx } = vfyDueWorld(vfyScriptGate(['true']));
    const dirs = [];
    vfyStubGate(t, vfyUnmeasuredGate(dirs));
    const progress = [];

    const due = mergeFirst.verifierNeeded(ctx);
    assert.ok(due, 'the tip is due');
    const first = await vfyRunTick(ctx, { progress: (line) => progress.push(line) });
    assert.strictEqual(first.result.verdict, 'INCONCLUSIVE');
    assert.deepStrictEqual(mergeFirst.verifierState().attempted, [], 'the range is not left attempted');
    assert.ok(mergeFirst.verifierNeeded(ctx), 'the next tick still returns the same range');

    // One progress line naming the outcome and the reason, through the loop's own stream.
    assert.strictEqual(progress.filter((line) => /INCONCLUSIVE/.test(line) && /gate_unmeasured/.test(line)).length, 1, `one INCONCLUSIVE progress line: ${JSON.stringify(progress)}`);
  });

  test('the retry materializes a different worktree path than the attempt that failed', async (t) => {
    const { ctx } = vfyDueWorld(vfyScriptGate(['true']));
    const dirs = [];
    vfyStubGate(t, vfyUnmeasuredGate(dirs));
    await vfyRunTick(ctx, {});
    await vfyRunTick(ctx, {});
    assert.strictEqual(dirs.length, 2, 'two attempts ran');
    assert.notStrictEqual(dirs[0], dirs[1], 'the retry uses a FRESH directory');
    assert.ok(dirs[1].endsWith('-retry1'), `the retry path is suffixed: ${dirs[1]}`);
    assert.ok(!/-retry/.test(dirs[0]), `the first attempt is today’s path, unsuffixed: ${dirs[0]}`);
  });

  test('the bound fires: after INCONCLUSIVE_LIMIT attempts the range is left attempted', async (t) => {
    const { ctx } = vfyDueWorld(vfyScriptGate(['true']));
    const dirs = [];
    vfyStubGate(t, vfyUnmeasuredGate(dirs));
    const limit = require('../lib/landing/merge-first-tests').INCONCLUSIVE_LIMIT;
    const progress = [];

    for (let i = 0; i < limit; i += 1) {
      const { started, result } = await vfyRunTick(ctx, { progress: (line) => progress.push(line) });
      assert.ok(started, `attempt ${i + 1} started`);
      assert.strictEqual(result.verdict, 'INCONCLUSIVE');
    }
    assert.strictEqual(dirs.length, limit, `exactly the bound (${limit}) of gate runs`);
    assert.strictEqual(mergeFirst.verifierNeeded(ctx), null, 'the run is NOT retried past the bound');
    assert.ok(progress.some((line) => /retry bound/.test(line)), `the bound is stated on the progress line: ${JSON.stringify(progress)}`);
  });

  test('a genuine FAIL still leaves the range attempted (the ordinary path is not weakened)', async (t) => {
    const { ctx } = vfyDueWorld(vfyScriptGate(['true']));
    vfyStubGate(t, (gateCtx) => {
      fs.writeFileSync(gateCtx.logFile, '[gate] sentinel: exited 1\n');
      return { verdict: 'FAIL', reason: 'gate_failed', seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'h', selection: null, shadow: null };
    });
    const { result } = await vfyRunTick(ctx, {});
    assert.strictEqual(result.verdict, 'FAIL');
    assert.strictEqual(mergeFirst.verifierState().attempted.length, 1, 'a FAIL keeps the range attempted');
    assert.strictEqual(mergeFirst.verifierNeeded(ctx), null, 'and the range is not re-run');
  });
  // A gate exit 3 reaches the
  // verifier as {verdict:'FAIL', reason:'gate_inconclusive'}; before this fix it was recorded as a nameless
  // FAIL (holdReason unclassified_fail, never retried). It is INCONCLUSIVE now, and re-armed.
  test('gate_inconclusive is recorded INCONCLUSIVE, holds as `inconclusive`, and re-arms', async (t) => {
    const { world, ctx } = vfyDueWorld(vfyScriptGate(['true']));
    vfyStubGate(t, (gateCtx) => {
      fs.writeFileSync(gateCtx.logFile, '[gate] commit-gate: exited 3 (INCONCLUSIVE: host/infrastructure, no test verdict)\n');
      return { verdict: 'FAIL', reason: 'gate_inconclusive', seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'h', selection: null, shadow: null };
    });
    const { result } = await vfyRunTick(ctx, {});
    assert.strictEqual(result.verdict, 'INCONCLUSIVE');
    assert.strictEqual(readFenceState(world.repo).holdReason, 'inconclusive');
    assert.deepStrictEqual(mergeFirst.verifierState().attempted, [], 'the range is re-armed under the bound');
  });

  // The verifier and the base-rerun triage must name the SAME files —
  // the runner's terminal failure list — never the raw TAP `testCodeFailure` blocks: a raw TAP block
  // names no file the triage could act on, so a FAIL built from one alone leaves the fix request empty.
  //
  // The TAP fixture below is synthetic: a block whose `location:` points INSIDE the run's
  // worktree, and no runner terminal list anywhere beside it.
  const S3_WORKTREE = '/w/land-verify-main-000000000009';
  const s3TapBlocks = (wt) => [
    "  type: 'test'",
    `  location: '${wt}/tests-integration/test-impact-graph.test/init/01.js:491:1'`,
    "  failureType: 'testCodeFailure'",
    '  error: |-',
    "    [test-suite] uncaught error: Error: Cannot find module './lib/changed-shards'",
    '[test-gate] VERDICT: INCONCLUSIVE (node-evidence-final)',
    '[gate] commit-gate: exited 3 (INCONCLUSIVE: host/infrastructure, no test verdict)',
  ].join('\n');

  // The runner's terminal failure list, the shape `tools/test-runner-adapter/parts/01-load-cache.js:970`
  // prints (header at column 0, one `  - <file>: <reason>` row per failed file, reasons from
  // `row.reasons.join('; ')`). `test-substrate` is a ROOT phase — `tools/test-gate.sh` runs it as
  // `cd $ROOT && node …` — so its rows are already repo-relative and the parser keeps them unprefixed.
  const S3_TERMINAL_LIST = [
    '[test-gate] >>> test-substrate',
    '[run-hermetic] FAIL (introduced 1, pre-existing 0)',
    '[run-hermetic] FAILED (1 file(s)):',
    '  - tests-integration/test-impact-graph.test.js: terminal attempt failed',
    '[test-gate] VERDICT: INCONCLUSIVE (node-evidence-final)',
    '[gate] commit-gate: exited 3 (INCONCLUSIVE: host/infrastructure, no test verdict)',
    '',
  ].join('\n');

  test("an exit-3 run whose runner printed its terminal failure list FAILs on those files", () => {
    assert.deepStrictEqual(unmeasured.verdictForRun({ verdict: 'FAIL', reason: 'gate_inconclusive' }, S3_TERMINAL_LIST), {
      verdict: 'FAIL',
      identities: [{ kind: 'test', phase: '', key: 'tests-integration/test-impact-graph.test.js', project: null, detail: [], reason: null, loadAttributed: false }],
    });
  });

  test('raw TAP testCodeFailure blocks alone name nothing — the run stays INCONCLUSIVE', () => {
    assert.deepStrictEqual(unmeasured.verdictForRun({ verdict: 'FAIL', reason: 'gate_inconclusive' }, s3TapBlocks(S3_WORKTREE)), { verdict: 'INCONCLUSIVE', identities: [] });
    assert.deepStrictEqual(unmeasured.verdictForRun({ verdict: 'FAIL', reason: 'gate_inconclusive' }, ''), { verdict: 'INCONCLUSIVE', identities: [] }, 'an empty log names nothing');
    assert.deepStrictEqual(unmeasured.verdictForRun({ verdict: 'FAIL', reason: 'gate_inconclusive' }, null), { verdict: 'INCONCLUSIVE', identities: [] });
  });

  test('the verifier names exactly the files triage computes from the same text', () => {
    assert.deepStrictEqual(triage.failingFilesFromLog(S3_TERMINAL_LIST), ['tests-integration/test-impact-graph.test.js']);
    assert.deepStrictEqual(triage.failingFilesFromLog(s3TapBlocks(S3_WORKTREE)), []);
    for (const text of [S3_TERMINAL_LIST, s3TapBlocks(S3_WORKTREE)]) {
      const files = triage.failingFilesFromLog(text);
      const run = unmeasured.verdictForRun({ verdict: 'FAIL', reason: 'gate_inconclusive' }, text);
      assert.deepStrictEqual(run.identities.map((identity) => identity.key), files, `the verifier names triage's own files: ${JSON.stringify(files)}`);
    }
  });

  test('tick: an exit-3 run whose only evidence is TAP blocks is INCONCLUSIVE and re-arms', async (t) => {
    const { world, ctx } = vfyDueWorld(vfyScriptGate(['true']));
    vfyStubGate(t, (gateCtx) => {
      fs.writeFileSync(gateCtx.logFile, `${s3TapBlocks(gateCtx.dir)}\n`);
      return { verdict: 'FAIL', reason: 'gate_inconclusive', seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'h', selection: null, shadow: null };
    });
    const { result } = await vfyRunTick(ctx, {});
    assert.strictEqual(result.verdict, 'INCONCLUSIVE');
    assert.strictEqual(readFenceState(world.repo).holdReason, 'inconclusive');
    assert.deepStrictEqual(mergeFirst.verifierState().attempted, [], 'the range is re-armed under the bound');
    assert.ok(mergeFirst.verifierNeeded(ctx), 'the next tick still returns the same range');
    const rows = metricLines(world).filter((row) => row.event === 'verify');
    assert.strictEqual(rows.length, 1, 'exactly one verify row');
    assert.strictEqual(rows[0].verdict, 'INCONCLUSIVE');
    assert.strictEqual(rows[0].reason, 'gate_inconclusive');
    assert.deepStrictEqual(rows[0].identities, [], 'no identity is named: raw TAP blocks are not evidence the queue can act on');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════════════════
// A gate PHASE that ran ZERO tests is
// INCONCLUSIVE, never a FAIL — the SECOND "measured nothing" shape, beside the torn planner above. An
// export-layout phase can run the OSS export, hit a refused `npm ci` on the edited manifest, exit 78 at
// the install stage and never reach a test, yet the run is recorded as a FAIL judgement about main.
//
//   (1)  the gate's OWN bytes are classified with `phaseMeasuredNothing` (the same reason word,
//        `gate_unmeasured`, and the same `{verdict: null}` INCONCLUSIVE path the torn-planner case established);
//   (2)  the classification is keyed on the phase the gate NAMED as failed (the `failing: phase=` line
//        and the per-phase FAIL row — failure-identity.js:56/:64's own two lines), so a phase's `0 run`
//        summary can never launder a DIFFERENT phase's real failure in the same parallel-group window;
//   (3)  a phase that ran tests and FAILED stays `gate_failed`, and a phase that ran tests and PASSED
//        never reaches `exitReason` at all (asserted structurally, through the real gate).
//
// The synthetic windows below use the gate's own line shapes; the end-to-end gate cases run
// the REAL `gate.runGate` in-process against a scripted gate, exactly like the torn-planner block above.
// ═══════════════════════════════════════════════════════════════════════════════════════════════════

// The gate's own line shapes, in the parts the predicate reads (synthetic values).
const VPHASE_FAILING_LINE = '[test-gate] failing: phase=export-layout rc=78 at=2026-01-01T00:00:00Z';
const VPHASE_ZERO_SUMMARY = 'export-layout: 250 changed oss-routed test file(s), 0 run, 0 failed, 0 not run; export 200.0s, npm ci 50.0s, tests 0s';
const VPHASE_FAIL_ROW = '[test-gate] FAIL  export-layout (exit 78, 90s wall, 45.0 cpu-s, 0.50 cores, idle@start 0.5, foreign-test-procs 1)';

// A gate script that prints `lines` (as literal text, via printf — never executed as shell) and exits 0.
// For the structural case: `gate.js#exitReason` is only reached on a NON-ZERO exit, so a passing run
// is never classified however its own window reads.
function vphaseGateExitZero(lines) {
  const file = path.join(mkTmp('vphase-pass-gate-'), 'gate.sh');
  const body = lines.map((line) => `printf '%s\\n' '${String(line).replace(/'/g, "'\\''")}'`);
  fs.writeFileSync(file, ['#!/bin/sh', '# The zero-test-phase fixture gate — never this repository’s own suite.', ...body, 'exit 0', ''].join('\n'));
  return `/bin/sh ${file}`;
}

describe('a phase that ran ZERO tests is unmeasured, never a FAIL', () => {
  afterEach(vfyReset);

  test('the exporting-phase shape is unmeasured', () => {
    const log = [VPHASE_FAILING_LINE, VPHASE_ZERO_SUMMARY, VPHASE_FAIL_ROW, ''].join('\n');
    assert.strictEqual(unmeasured.phaseMeasuredNothing(log), true, '0 run / 0 failed measured nothing');
  });

  test('the SAME phase with a real test failure is NOT unmeasured', () => {
    const log = [
      '[test-gate] failing: phase=export-layout rc=1 at=2026-01-01T00:00:00Z',
      'export-layout: 12 changed oss-routed test file(s), 12 run, 3 failed, 0 not run; export 3.0s, npm ci 2.0s, tests 9.0s',
      '[test-gate] FAIL  export-layout (exit 1, 9s wall, 12.0 cpu-s, 1.0 cores, idle@start 6.0, foreign-test-procs 0)',
      '  - tests/thing.test.js: terminal attempt failed',
      '',
    ].join('\n');
    assert.strictEqual(unmeasured.phaseMeasuredNothing(log), false, 'a phase that measured failures is a judgement about the code');
  });

  test('a failed phase with NO zero-test summary (a lint red) stays gate_failed', () => {
    const log = [
      '[test-gate] failing: phase=ctm-lint rc=1 at=2026-01-01T00:00:00Z',
      '[lint-parallel] FAIL npm run lint (12000ms)',
      '[test-gate] FAIL  ctm-lint (exit 1, 120s wall, 900.0 cpu-s, 2.0 cores, idle@start 6.0, foreign-test-procs 0)',
      '',
    ].join('\n');
    assert.strictEqual(unmeasured.phaseMeasuredNothing(log), false, 'no summary = no proof that nothing ran');
  });

  test('trap: a zero-test phase beside ANOTHER phase’s real failure is not unmeasured', () => {
    // A parallel-group window: export-layout (0 run) sits in it, and so does
    // ctm-selected, which really failed — the `0 run` line must not launder the red.
    const log = [
      VPHASE_FAILING_LINE,
      VPHASE_ZERO_SUMMARY,
      VPHASE_FAIL_ROW,
      '[test-gate] >>> ctm-selected',
      '[test-gate] FAIL  ctm-selected (exit 1, 900s wall, 3000.0 cpu-s, 3.0 cores, idle@start 0.0, foreign-test-procs 2)',
      '  - tests-e2e/ws-auth-ticket.test.js: terminal attempt failed',
      '',
    ].join('\n');
    assert.strictEqual(unmeasured.phaseMeasuredNothing(log), false, 'a second failed phase with no zero-test summary is a real failure');
  });

  test('trap, second form: a zero-test phase named failed beside a phase SUMMARY reporting failures', () => {
    const log = [
      VPHASE_FAILING_LINE,
      VPHASE_ZERO_SUMMARY,
      'ctm-selected: 94 run, 2 failed, 0 not run; export 0.0s, npm ci 0.0s, tests 900.0s',
      '',
    ].join('\n');
    assert.strictEqual(unmeasured.phaseMeasuredNothing(log), false, 'a measured failure anywhere forbids the classification');
  });

  test('structural: a passing run is never classified, and a zero exit is never consulted', async () => {
    // A passing phase's window carries its own summary and no `failing:` line — the predicate is silent.
    const passLog = [
      '[test-gate] PASS  ctm-selected (900s wall, 3000.0 cpu-s, 8.0 cores, idle@start 6.0, foreign-test-procs 0)',
      'ctm-selected: 94 run, 0 failed, 0 not run; export 0.0s, npm ci 0.0s, tests 900.0s',
      '',
    ].join('\n');
    assert.strictEqual(unmeasured.phaseMeasuredNothing(passLog), false, 'no failed phase -> not this predicate’s business');
    // ...and the REAL gate only reaches `exitReason` on a non-zero exit: a passing gate that writes the
    // unmeasured-looking lines still records PASS, never INCONCLUSIVE.
    const { ctx } = vfyDueWorld(vphaseGateExitZero([VPHASE_FAILING_LINE, VPHASE_ZERO_SUMMARY, VPHASE_FAIL_ROW]));
    const { started, result } = await vfyRunTick(ctx, {});
    assert.ok(started, 'a run was due');
    assert.strictEqual(result.verdict, 'PASS', 'a run that exited 0 is a PASS, however its window reads');
  });

  test('an unreadable / empty / non-string log is never proof', () => {
    assert.strictEqual(unmeasured.phaseMeasuredNothing(''), false);
    assert.strictEqual(unmeasured.phaseMeasuredNothing(null), false);
    assert.strictEqual(unmeasured.phaseMeasuredNothing(undefined), false);
    assert.strictEqual(unmeasured.phaseMeasuredNothing(VPHASE_ZERO_SUMMARY), false, 'a summary with no failing phase names nothing to classify');
  });

  test('end to end: the REAL gate records a zero-test phase as INCONCLUSIVE / gate_unmeasured', async () => {
    const { world, ctx } = vfyDueWorld(vfyScriptGate([
      `printf '%s\\n' '${VPHASE_FAILING_LINE}'`,
      `printf '%s\\n' '${VPHASE_ZERO_SUMMARY}'`,
      `printf '%s\\n' '${VPHASE_FAIL_ROW}'`,
    ]));
    const progress = [];
    const { started, result } = await vfyRunTick(ctx, { progress: (line) => progress.push(line) });

    assert.ok(started, 'a run was due');
    assert.strictEqual(result.verdict, 'INCONCLUSIVE', 'a run whose only failure measured nothing is INCONCLUSIVE');
    const state = fenceStatus.readFenceState(ctx.root);
    assert.notStrictEqual(state.lastVerdict, 'FAIL', 'the fence is NOT marked FAIL by a run that ran no test');
    assert.strictEqual(state.holdReason, 'inconclusive', 'the ordinary non-FAIL hold word');
    const rows = metricLines(world).filter((row) => row.event === 'verify');
    assert.strictEqual(rows.length, 1, 'one verify row');
    assert.strictEqual(rows[0].reason, 'gate_unmeasured', 'the torn-planner reason word, reused — never a second one');
    assert.ok(progress.some((line) => /INCONCLUSIVE/.test(line) && /gate_unmeasured/.test(line)), `the outcome is stated: ${JSON.stringify(progress)}`);
  });

  test('end to end: a zero-test phase beside another failed phase is still FAIL', async () => {
    const { ctx } = vfyDueWorld(vfyScriptGate([
      `printf '%s\\n' '${VPHASE_FAILING_LINE}'`,
      `printf '%s\\n' '${VPHASE_ZERO_SUMMARY}'`,
      `printf '%s\\n' '${VPHASE_FAIL_ROW}'`,
      "printf '%s\\n' '[test-gate] FAIL  ctm-selected (exit 1, 900s wall, 3000.0 cpu-s, 3.0 cores, idle@start 0.0, foreign-test-procs 2)'",
    ]));
    const { result } = await vfyRunTick(ctx, {});
    assert.strictEqual(result.verdict, 'FAIL', 'the second failed phase is never laundered by the zero-test one');
  });
});
