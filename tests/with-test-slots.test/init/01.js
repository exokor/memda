'use strict';
const S = require('../state');
const assertLogical = require('../parts/01-assert-logical');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const CODE_DELEGATION_PROTOCOL = 'TEST_RESOURCE_ADMISSION_DELEGATION_PROTOCOL';
const { before, after } = require('node:test');

// Hermeticity: a gate run exports CTM_TEST_SLOT_FAMILY once, and a waiter
// whose live holder shares that family restarts its admission clock instead of timing out.
// These fixtures build "unrelated" blockers that cannot carry a family of their own, so an
// inherited gate family would turn them into siblings and the F-ADMIT-1 deadlines would never
// fire. Clear the ambient family for this module; no case here sets or reads it.
const FAMILY_ENV = 'CTM_TEST_SLOT_FAMILY';
let savedFamilyEnv;
before(() => { savedFamilyEnv = process.env[FAMILY_ENV]; delete process.env[FAMILY_ENV]; });
after(() => {
  if (savedFamilyEnv === undefined) delete process.env[FAMILY_ENV];
  else process.env[FAMILY_ENV] = savedFamilyEnv;
});



// tools/with-test-slots.js is the ONE way
// a bare `node --test` gate phase claims its own width -- it holds a broker
// grant for the child's whole lifetime, injects `--test-concurrency=<granted>`
// into a bare `node --test ...` invocation (leaving an already-present
// `--test-concurrency` alone, and never touching a non-node command), forwards
// SIGINT/SIGTERM/SIGHUP to the child's process group, passes through the
// child's exit code (or 128+signum on a signal), and always releases its slots
// on exit.
//
// The pure argv-shaping helpers (isNodeTestInvocation/hasTestConcurrencyArg/
// injectTestConcurrency) are exercised directly -- deterministic, no spawning.
// Moved every real-CLI process composition (real slot claim/release,
// exit code and signal passthrough, per-worktree browser tokens, the nested Git
// wrapper world) into the integration tier, where those children belong:
// tests-integration/test-runner-adapter-spawn.test.js. What remains in this file
// is in-process only -- private canonical os.tmpdir() worlds, injected pure
// guards and injected seams, never a spawned wrapper, a host port or native
// SQLite -- so this file never contends with (or gets slowed by) a real
// host-wide gate run using the shared default broker directory.

{ const __split_t = require('node:test'); S.test = __split_t.test; }




{ const __split_t = require('node:perf_hooks'); S.performance = __split_t.performance; }

{ const __split_t = require('../../../tools/with-test-slots.js'); S.isNodeTestInvocation = __split_t.isNodeTestInvocation; S.hasTestConcurrencyArg = __split_t.hasTestConcurrencyArg; S.injectTestConcurrency = __split_t.injectTestConcurrency; S.countTestFileArgs = __split_t.countTestFileArgs; S.reservationWeightFor = __split_t.reservationWeightFor; S.reservationWidthFor = __split_t.reservationWidthFor; S.explicitRootTestFiles = __split_t.explicitRootTestFiles; S.rootConcurrencyFor = __split_t.rootConcurrencyFor; S.exitCodeForSignal = __split_t.exitCodeForSignal; S.resolveExclusiveToken = __split_t.resolveExclusiveToken; S.parseArgs = __split_t.parseArgs; S.runExplicitRootTests = __split_t.runExplicitRootTests; S.campaignOwnerField = __split_t.campaignOwnerField; }
{ const __split_t = require('../../../tools/test-slot-broker.js'); S.HostSlotBroker = __split_t.HostSlotBroker; S.formatAdmissionFailure = __split_t.formatAdmissionFailure; S.decodeBrokerRecord = __split_t.decodeBrokerRecord; } // The producer's physical stamp is the versioned 'owner' envelope
{ const __split_t = require('../../../tools/test-slot-delegation.js'); S.DESCRIPTOR_ENV = __split_t.DESCRIPTOR_ENV; S.borrowReservation = __split_t.borrowReservation; S.acquireExactReservation = __split_t.acquireExactReservation; S.validateDescriptor = __split_t.validateDescriptor; S.descriptorFromGrant = __split_t.descriptorFromGrant; S.decodeDescriptor = __split_t.decodeDescriptor; S.markerPath = __split_t.markerPath; S.portsForSlot = __split_t.portsForSlot; S.DelegatedSlotBroker = __split_t.DelegatedSlotBroker; S.VERSION = __split_t.VERSION; }
// The deterministic pure seam for the approved native logical
// mutation guard. Production's DEFAULT is the real native backend; unit tests
// inject this pure seam explicitly through `mutationGuardFactory`.
{ const __split_t = require('../../helpers/logical-mutation-guard.js'); S.createPureLogicalMutationGuard = __split_t.createPureLogicalMutationGuard; }
// The REAL guard module is required here on purpose: its `node:sqlite` require is
// lazy, so a pure unit control can inject a spy databaseFactory that never opens a
// database. These seam controls stay in-process: no native DB, no child, no host port.
{ const __split_t = require('../../../tools/test-logical-slot-mutation.js'); S.createLogicalMutationGuard = __split_t.createLogicalMutationGuard; S.isLogicalAdmissionError = __split_t.isLogicalAdmissionError; }


S.test('isNodeTestInvocation: true for node ... --test ..., false otherwise', () => {
  assert.equal(S.isNodeTestInvocation(['node', '--test', 'file.js']), true);
  assert.equal(S.isNodeTestInvocation(['node', 'file.js', '--test']), true);
  assert.equal(S.isNodeTestInvocation(['npm', 'test']), false);
  assert.equal(S.isNodeTestInvocation(['node', 'file.js']), false);
  assert.equal(S.isNodeTestInvocation([]), false);
  assert.equal(S.isNodeTestInvocation(['/usr/local/bin/node', '--test', 'file.js']), true, 'matches by basename, not exact path');
});

S.test('hasTestConcurrencyArg: detects both --test-concurrency and --test-concurrency=N shapes', () => {
  assert.equal(S.hasTestConcurrencyArg(['node', '--test', '--test-concurrency=4', 'f.js']), true);
  assert.equal(S.hasTestConcurrencyArg(['node', '--test', '--test-concurrency', '4', 'f.js']), true);
  assert.equal(S.hasTestConcurrencyArg(['node', '--test', 'f.js']), false);
});

S.test('injectTestConcurrency: inserts immediately after --test', () => {
  const injected = S.injectTestConcurrency(['node', '--test', '--test-force-exit', 'f.js'], 3);
  assert.deepEqual(injected, ['node', '--test', '--test-concurrency=3', '--test-force-exit', 'f.js']);
});

// The default `--max` is the count
// of `*.test.js` file arguments after `--test`, not the whole broker
// capacity -- release-contracts' 8 files must not claim all 14 slots.
S.test('countTestFileArgs: counts *.test.js tokens after --test; 0 for a non-node command; ignores files before --test', () => {
  assert.equal(S.countTestFileArgs(['node', '--test', 'a.test.js', 'b.test.js']), 2);
  assert.equal(S.countTestFileArgs(['node', '--test', '--test-force-exit', 'a.test.js', 'b.test.js', 'c.test.js']), 3);
  assert.equal(S.countTestFileArgs(['npm', 'test']), 0);
  assert.equal(S.countTestFileArgs(['node', 'a.test.js', '--test']), 0, 'a.test.js is a token before --test, not counted');
  assert.equal(S.countTestFileArgs([]), 0);
});

S.test('explicitRootTestFiles accepts only existing in-tree multi-file node --test argv', () => {
  const tmpRoot = assertLogical.makeTmpDir();
  try {
    const first = path.join(tmpRoot, 'one.test.js');
    const second = path.join(tmpRoot, 'two.test.js');
    fs.writeFileSync(first, '');
    fs.writeFileSync(second, '');
    assert.deepEqual(S.explicitRootTestFiles(['node', '--test', 'one.test.js', 'two.test.js'], tmpRoot), [fs.realpathSync(first), fs.realpathSync(second)]);
    assert.equal(S.explicitRootTestFiles(['node', '--test', '--test-name-pattern=x', 'one.test.js', 'two.test.js'], tmpRoot), null);
    assert.equal(S.explicitRootTestFiles(['node', '--test', 'one.test.js'], tmpRoot), null);
    assert.equal(S.explicitRootTestFiles(['node', '--test', '../outside.test.js', 'one.test.js'], tmpRoot), null);
    assert.equal(S.explicitRootTestFiles(['node', '--test', 'missing.test.js', 'one.test.js'], tmpRoot), null);
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

S.test('gate producer transport: root wrapper single-file selection is opt-in and remains strict', (t) => {
  const tmpRoot = assertLogical.makeTmpDir();
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const single = path.join(tmpRoot, 'one.test.js');
  const second = path.join(tmpRoot, 'two.test.js');
  const outside = path.join(path.dirname(tmpRoot), `outside-${path.basename(tmpRoot)}.test.js`);
  fs.writeFileSync(single, '');
  fs.writeFileSync(second, '');
  fs.writeFileSync(outside, '');
  t.after(() => fs.rmSync(outside, { force: true }));
  const oneArg = ['node', '--test', 'one.test.js'];
  assert.equal(S.explicitRootTestFiles(oneArg, tmpRoot), null, 'standalone legacy behavior leaves a single file opaque');
  assert.deepEqual(S.explicitRootTestFiles(oneArg, tmpRoot, { allowSingle: true }), [fs.realpathSync(single)]);
  assert.deepEqual(S.explicitRootTestFiles(['node', '--test', 'one.test.js', 'two.test.js'], tmpRoot), [
    fs.realpathSync(single), fs.realpathSync(second),
  ], 'existing multi-file selection remains unchanged');
  for (const command of [
    ['node', '--test', '--test-name-pattern=unit', 'one.test.js'],
    ['node', '--test', '--test-force-exit', 'one.test.js'],
    ['node', '--test', 'missing.test.js'],
    ['node', '--test', outside],
    ['node', '--test', '../outside.test.js'],
  ]) {
    assert.equal(S.explicitRootTestFiles(command, tmpRoot, { allowSingle: true }), null, JSON.stringify(command));
  }
});

// Hermeticity of the DIRECT launch path. The fallback
// branch (tools/with-test-slots.js:369+ -- everything explicitRootTestFiles refuses, i.e. a
// single-file `node --test`, which is the documented focused run `node ../bin/with-test-slots.js
// -- node --test <file>`) is the ONE launch path that never reaches
// tools/lib-test-env.js#buildHermeticTestEnv. A CTM session shell exports CTM_PROCESS_ROLE=ctm-server,
// and packages/agent/brain.js refuses the open at REQUIRE time while it is set
// (packages/shared/sqlite-owner-guard.js, blockedEnv 'CTM_PROCESS_ROLE'), so the whole file died before a
// single test ran. The wrapper now strips the guard key set for a `node --test` invocation only.
S.test('single-file fallback: a node --test child never inherits the live-data role guard keys', async (t) => {
  const { main } = require('../../../tools/with-test-slots.js');
  const { LIVE_DATA_GUARD_ENV_KEYS } = require('../../../tools/lib-test-env.js');
  const tmpRoot = assertLogical.makeTmpDir();
  const originalExitCode = process.exitCode;
  t.after(() => {
    process.exitCode = originalExitCode;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
  process.exitCode = 0;
  t.mock.method(process.stderr, 'write', () => true);

  assert.deepEqual(LIVE_DATA_GUARD_ENV_KEYS, ['CTM_PROCESS_ROLE', 'MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM']);
  const callerEnv = {
    ...process.env,
    CTM_PROCESS_ROLE: 'ctm-server',
    MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: '1',
  };
  const slotDir = path.join(tmpRoot, 'slots');
  const seen = [];
  const spawnDetached = async (command, args, options) => {
    seen.push({ command, args, env: options.env });
    return { code: 0 };
  };

 // (1) the single-file test invocation takes this branch and is scrubbed.
  await main(['--slot-dir', slotDir, '--max', '1', '--', 'node', '--test', 'one.test.js'], { env: callerEnv, spawnDetached });
  assert.equal(seen.length, 1, 'the single-file command reached the spawn seam');
  for (const key of LIVE_DATA_GUARD_ENV_KEYS) {
    assert.equal(Object.hasOwn(seen[0].env, key), false, `${key} must never reach a single-file node --test child`);
  }
  assert.equal(callerEnv.CTM_PROCESS_ROLE, 'ctm-server', 'the caller env object is never mutated');

 // (2) an opaque NON-test command (the render/browser lanes) keeps the caller env: nothing here
 // may prove those children are role-free, so the wrapper does not take that decision for them.
  await main(['--slot-dir', slotDir, '--max', '1', '--', 'node', 'tools/test-render-lane.js', '--project', 'curated'], { env: callerEnv, spawnDetached });
  assert.equal(seen.length, 2, 'the opaque command reached the spawn seam');
  assert.equal(seen[1].env.CTM_PROCESS_ROLE, 'ctm-server');
  assert.equal(seen[1].env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM, '1');
});

S.test('gate producer transport: root wrapper parses plan and invocation paths strictly', (t) => {
  const originalExitCode = process.exitCode;
  t.after(() => { process.exitCode = originalExitCode; });
  process.exitCode = 0;
  t.mock.method(console, 'error', () => {});
  assert.deepEqual(S.parseArgs([
    '--plan', '/tmp/gate-plan.json', '--gate-invocation', '/tmp/gate-run', '--', 'node', '--test', 'tests/one.test.js',
  ]), {
    max: null, phase: null, exclusive: null, slotDir: null, noCache: false,
    plan: '/tmp/gate-plan.json', gateInvocation: '/tmp/gate-run', resumeFrom: null,
    command: ['node', '--test', 'tests/one.test.js'],
  });
  assert.equal(S.parseArgs(['--plan=/tmp/plan-equal.json', '--gate-invocation=/tmp/run-equal', '--', 'node', 'x']).plan,
    '/tmp/plan-equal.json');
  assert.equal(S.parseArgs(['--plan=/tmp/plan-equal.json', '--gate-invocation=/tmp/run-equal', '--', 'node', 'x']).gateInvocation,
    '/tmp/run-equal');
  for (const args of [
    ['--plan'], ['--plan', ''], ['--plan', '--gate-invocation'], ['--plan='],
    ['--gate-invocation'], ['--gate-invocation', ''], ['--gate-invocation', '--plan'], ['--gate-invocation='],
    ['--plan', 'one', '--plan', 'two'], ['--gate-invocation', 'one', '--gate-invocation', 'two'],
  ]) {
    assert.equal(S.parseArgs([...args, '--', 'node', '--test', 'tests/one.test.js']), null, args.join(' '));
    assert.equal(process.exitCode, 2);
    process.exitCode = 0;
  }
});

// The probe door's admission budget. A probe never
// queues -- on a saturated host it must reach the broker's admission expiry and exit the shared
// ADMISSION_EXIT_CODE (3), which the door maps to `slot_busy` with no receipt, rather than being
// killed by its own (shorter) PROBE_DEADLINE_MS and recorded as `exit 1, timed_out 1` with no probe
// output. The wrapper exposes that budget as `--admission-ms`.
S.test('--admission-ms is parsed as a positive safe integer; a bad value is a usage error', (t) => {
  const originalExitCode = process.exitCode;
  t.after(() => { process.exitCode = originalExitCode; });
  t.mock.method(console, 'error', () => {});
  assert.equal(S.parseArgs(['--admission-ms', '200', '--', 'node', 'x']).admissionMs, 200);
  assert.equal(S.parseArgs(['--max', '1', '--admission-ms', '20000', '--', 'node', 'x']).admissionMs, 20000);
 // No flag: the returned object keeps EXACTLY its prior shape -- no `admissionMs` key appears, so
 // "no flag = today's behaviour, byte for byte" holds for every existing caller.
  assert.equal(Object.hasOwn(S.parseArgs(['--max', '1', '--', 'node', 'x']), 'admissionMs'), false);
  for (const bad of ['0', '-3', '2.5', 'abc', '', 'NaN', 'Infinity', '1e999']) {
    process.exitCode = 0;
    assert.equal(S.parseArgs(['--admission-ms', bad, '--', 'node', 'x']), null, `--admission-ms ${JSON.stringify(bad)} is refused`);
    assert.equal(process.exitCode, 2, `--admission-ms ${JSON.stringify(bad)} is a usage error`);
  }
});

// Behaviour: with the host broker made unadmittable (every slot in the private --slot-dir held
// by a live owner) and a 200 ms admission budget, the wrapper reaches the broker's admission expiry well
// inside ~1 s, refuses with the coded admission error the CLI maps to ADMISSION_EXIT_CODE (3), and NEVER
// runs the child. The full-host seam is the private broker dir itself: capacity is host-derived (clamped
// to MAX_PORT_SLOTS = 15), so every numbered slot is filled with a live owner.json record.
S.test('--admission-ms: a saturated host expires at the admission code inside the budget, never spawning the child', async (t) => {
  const { main } = require('../../../tools/with-test-slots.js');
  const { HostSlotBroker, isAdmissionError, ADMISSION_EXIT_CODE } = require('../../../tools/test-slot-broker.js');
  const tmpRoot = assertLogical.makeTmpDir();
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const slotDir = path.join(tmpRoot, 'slots');
  fs.mkdirSync(slotDir, { recursive: true });
  const holder = {
    pid: process.pid, ppid: process.ppid, since: new Date().toISOString(),
    resource: { memoryBytes: 512 * 1024 * 1024 }, resourceVersion: 2, requestId: 'saturated-host-holder', role: 'test',
  };
  const capacity = new HostSlotBroker({ dir: slotDir }).capacity;
  for (let i = 0; i < capacity; i += 1) {
    const slot = path.join(slotDir, String(i));
    fs.mkdirSync(slot, { recursive: true });
    fs.writeFileSync(path.join(slot, 'owner.json'), JSON.stringify(holder));
  }
  let spawned = false;
  const spawnDetached = async () => { spawned = true; return { code: 0 }; };

  const started = Date.now();
  let thrown = null;
  try {
    await main(['--slot-dir', slotDir, '--max', '1', '--admission-ms', '200', '--', 'node', 'bin/opaque.js'], { env: { ...process.env }, spawnDetached });
  } catch (error) { thrown = error; }
  const elapsed = Date.now() - started;

  assert.ok(thrown, 'a saturated host makes the wrapper refuse with the coded admission error the CLI maps to exit 3');
  assert.equal(isAdmissionError(thrown), true, 'the refusal is a coded admission error');
  assert.equal(thrown.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
  assert.equal(ADMISSION_EXIT_CODE, 3, 'the shared admission exit code the wrapper exits with on expiry');
  assert.ok(elapsed < 5000, `the wait is bounded by the 200 ms budget, well inside ~1 s (observed ${elapsed}ms)`);
  assert.equal(spawned, false, 'the child is never spawned');
});

S.test('gate producer transport: --resume-from is parsed strictly and defaulted off', (t) => {
  const originalExitCode = process.exitCode;
  t.after(() => { process.exitCode = originalExitCode; });
  process.exitCode = 0;
  t.mock.method(console, 'error', () => {});
 // Default: an ordinary run carries no resume binding at all.
  assert.equal(S.parseArgs(['--', 'node', '--test', 'tests/one.test.js']).resumeFrom, null);
 // Both spellings, and the value never leaks into the trailing command.
  const spaced = S.parseArgs(['--gate-invocation', '/tmp/gate-run', '--resume-from', '/tmp/prior/root-full/artifacts/run-1/result.json', '--', 'node', '--test', 'tests/one.test.js']);
  assert.equal(spaced.resumeFrom, '/tmp/prior/root-full/artifacts/run-1/result.json');
  assert.deepEqual(spaced.command, ['node', '--test', 'tests/one.test.js']);
  assert.equal(S.parseArgs(['--resume-from=/tmp/prior/result.json', '--', 'node', 'x']).resumeFrom, '/tmp/prior/result.json');
  for (const args of [
    ['--resume-from'], ['--resume-from', ''], ['--resume-from='], ['--resume-from', '--plan', '/tmp/p.json'],
    ['--resume-from', '/tmp/one.json', '--resume-from', '/tmp/two.json'],
  ]) {
    assert.equal(S.parseArgs([...args, '--', 'node', '--test', 'tests/one.test.js']), null, args.join(' '));
    assert.equal(process.exitCode, 2, args.join(' '));
    process.exitCode = 0;
  }
});

S.test('gate producer transport: adapter maps tagged evidence errors safely without downgrading settled status', async () => {
  const { runAdapterCli } = require('../../../tools/test-runner-adapter');
  const makeProc = () => {
    const output = [];
    let exitListener;
    return {
      output,
      exitCode: null,
      once(event, callback) {
        assert.equal(event, 'exit');
        exitListener = callback;
      },
      stderr: { write(text) { output.push(String(text)); return true; } },
      fireExit() { if (exitListener) exitListener(); },
    };
  };

  const evidenceProc = makeProc();
  const syntheticSecret = 'SYNTHETIC_GATE_EVIDENCE_DIAGNOSTIC_SECRET';
  const tagged = Object.assign(new Error(syntheticSecret), {
    code: 'TEST_GATE_EVIDENCE_INVALID', exitCode: 3,
  });
  await runAdapterCli(() => Promise.reject(tagged), evidenceProc);
  assert.equal(evidenceProc.exitCode, 3);
  assert.deepEqual(evidenceProc.output, ['[test-runner-adapter] gate invocation evidence is invalid\n']);
  assert.equal(evidenceProc.output.join('').includes(syntheticSecret), false);
  evidenceProc.fireExit();
  assert.equal(evidenceProc.exitCode, 3, 'the settled exit listener cannot downgrade evidence exit 3');

  const nativeProc = makeProc();
  await runAdapterCli(() => Promise.resolve({ exitCode: 1 }), nativeProc);
  assert.equal(nativeProc.exitCode, 1, 'a returned native failure keeps its exit code');
  nativeProc.fireExit();
  assert.equal(nativeProc.exitCode, 1);

  const ordinaryProc = makeProc();
  await runAdapterCli(() => Promise.reject(new Error('ordinary adapter failure')), ordinaryProc);
  assert.equal(ordinaryProc.exitCode, 1, 'an ordinary error keeps the legacy exit mapping');
  ordinaryProc.fireExit();
  assert.equal(ordinaryProc.exitCode, 1);
});

// A GATE-BOUND invocation keeps its receipt inside the
// invocation directory the gate owns and outlives (the phase's completed.json
// names that path and tools/test-gate-coverage.js lstat's it after the phase), so
// an os.tmpdir() root could never be removed and stranded roots would pile up.
// A standalone run keeps the os.tmpdir() root unchanged.
//
// The wrapper-CLI compositions of this path live in
// tests-integration/test-runner-adapter-spawn.test.js (that change moved every
// spawned-wrapper case there). This case drives the wrapper's own root decision
// in-process through runExplicitRootTests's runner seam, so it spawns nothing
// and stays hermetic.
S.test('gate producer transport: a gated invocation keeps its artifact root and receipt under <invocation>/artifacts', async (t) => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const originalTmpdir = process.env.TMPDIR;
 // A private $TMPDIR makes the "no new os.tmpdir() root" half deterministic:
 // counting the shared host $TMPDIR would race every other session's gate.
  process.env.TMPDIR = tmpRoot;
  t.after(() => {
    if (originalTmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = originalTmpdir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
  const invocation = path.join(tmpRoot, 'invocation');
  fs.mkdirSync(invocation, { mode: 0o700 });
  const slotDir = path.join(tmpRoot, 'slots');
  const files = ['one.test.js', 'two.test.js'].map((name) => path.join(tmpRoot, name));
  for (const file of files) fs.writeFileSync(file, '');
  const opts = (gateInvocation) => ({
    max: null, phase: null, exclusive: null, slotDir, noCache: true, plan: null, gateInvocation, command: [],
  });
  let gated = null;
  const gatedExitCode = await S.runExplicitRootTests({
    opts: opts(invocation), files, phase: 'root-tests', cwd: tmpRoot, env: { ...process.env },
    runTests: async (options) => {
      gated = options;
      fs.writeFileSync(options.resultPath, JSON.stringify({ verdict: 'PASS' }));
      return { exitCode: 0 };
    },
  });
  assert.equal(gatedExitCode, 0);
  assert.ok(gated, 'the injected runner seam was reached');
  const artifactsDir = path.join(invocation, 'artifacts');
  const runDir = path.dirname(gated.resultPath);
  assert.equal(path.dirname(runDir), artifactsDir, 'the artifact root is under the invocation dir');
  assert.match(path.basename(runDir), /^run-/, 'one mkdtemp root per invocation');
  assert.equal(gated.resultPath, path.join(runDir, 'result.json'));
  assert.equal(fs.existsSync(path.join(runDir, 'result.json')), true, 'the receipt is left under the invocation dir');
  assert.equal(fs.statSync(artifactsDir).mode & 0o777, 0o700, 'the artifacts parent is private');
  assert.equal(fs.statSync(runDir).mode & 0o777, 0o700, 'the artifact root is private');
  assert.equal(gated.runRoot, path.join(runDir, 'run'));
  assert.equal(fs.existsSync(gated.runRoot), false, 'the disposable attempt scratch is still removed');
  assert.equal(gated.gateInvocation, invocation, 'the gate authority is forwarded unchanged');
  assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('root-node-test-wrapper-artifacts-')), [],
    'a gated invocation creates no root-node-test-wrapper-artifacts-* root in os.tmpdir()');
 // The GATED branch attributes its root too. The
 // stamp is a sibling of result.json and never changes that receipt's digest.
  assertLogical.assertProducerStamp(path.join(runDir, 'producer.json'), true);

  let standalone = null;
  const standaloneExitCode = await S.runExplicitRootTests({
    opts: opts(null), files, phase: 'root-tests', cwd: tmpRoot, env: { ...process.env },
    runTests: async (options) => { standalone = options; return { exitCode: 0 }; },
  });
  assert.equal(standaloneExitCode, 0);
  assert.equal(path.dirname(path.dirname(standalone.resultPath)), os.tmpdir(), 'a standalone run keeps the os.tmpdir() root');
  assert.match(path.basename(path.dirname(standalone.resultPath)), /^root-node-test-wrapper-artifacts-/);
  assert.equal(Object.hasOwn(standalone, 'gateInvocation'), false, 'no gate authority is forwarded without --gate-invocation');
 // The second half: the STANDALONE branch (gateInvocation:false) is
 // stamped identically -- absence of this file attributes a root to
 // pre-change code, so both producers must write it.
  assertLogical.assertProducerStamp(path.join(path.dirname(standalone.resultPath), 'producer.json'), false);
});

S.test('rootConcurrencyFor caps a default multi-file dispatch at broker or inherited capacity', () => {
  const files = Array.from({ length: 20 }, (_, i) => `f${i}.test.js`);
  assert.equal(S.rootConcurrencyFor(files, { max: null }, null, 4), 4);
  assert.equal(S.rootConcurrencyFor(files, { max: 9 }, { root: { slots: [{}, {}] } }, 14), 2);
  assert.equal(S.rootConcurrencyFor(files, { max: 1 }, null, 14), 1);
});

// A multi-file reservation is floored at the heaviest file's lease: on a saturated host acquireUpTo
// stops at 1 slot, and a 2-slot child-process file's nested runner then failed with "requests 2 CPU
// slots but ancestor capacity is 1" (gate-native-counter fixture, create-memda e2e owner).
S.test('flooredReservation: a short opportunistic grant is replaced by one atomic weighted lease; an idle grant is kept', async () => {
  const { flooredReservation } = require('../../../tools/with-test-slots.js');
  const fakeBroker = ({ upTo, capacity = 8 }) => {
    const calls = { released: 0, acquire: [] };
    return {
      calls,
      capacity,
      acquireUpTo: async () => ({ granted: upTo, slots: [{ records: [{ record: { slot: 0 } }] }], release: () => { calls.released += 1; return true; } }),
      acquire: async (req) => {
        calls.acquire.push(req);
        const records = Array.from({ length: req.resource.cpuSlots }, (_, slot) => ({ record: { slot } }));
        return { records, resource: req.resource, release: () => true };
      },
    };
  };
  const lease = { cpuSlots: 2, memoryBytes: 1024 };

  const saturated = fakeBroker({ upTo: 1 });
  const floored = await flooredReservation(saturated, { max: 4, phase: 'root-selected', lease });
  assert.equal(floored.granted, 2, 'the reservation reaches the heaviest lease');
  assert.equal(saturated.calls.released, 1, 'the short grant is returned first');
  assert.deepEqual(saturated.calls.acquire, [{ phase: 'root-selected', resource: { cpuSlots: 2, memoryBytes: 1024 } }]);

  const idle = fakeBroker({ upTo: 3 });
  const kept = await flooredReservation(idle, { max: 4, phase: 'root-selected', lease });
  assert.equal(kept.granted, 3, 'an idle host keeps the opportunistic grant');
  assert.equal(idle.calls.acquire.length, 0);
  assert.equal(idle.calls.released, 0);

  const explicitMax = fakeBroker({ upTo: 1 });
  const unfloored = await flooredReservation(explicitMax, { max: 1, phase: 'p', lease: null });
  assert.equal(unfloored.granted, 1, 'an explicit --max (null lease) is never floored');
  assert.equal(explicitMax.calls.acquire.length, 0);

  const small = fakeBroker({ upTo: 1, capacity: 1 });
  const capped = await flooredReservation(small, { max: 2, phase: 'p', lease });
  assert.equal(capped.granted, 1, 'the floor never exceeds host capacity');
  assert.equal(small.calls.acquire.length, 0);
});

S.test('reservationWidthFor: a lone child-process file gets its lease weight, multi-file width is the file count, --max wins, capacity caps', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reservation-width-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (name, body) => { fs.writeFileSync(path.join(root, name), body); return name; };
  const heavy = write('heavy.test.js', "const cp = require('node:child_process');\ncp.spawnSync('true');\n");
  const pureA = write('pure-a.test.js', "require('node:assert');\n");
  const pureB = write('pure-b.test.js', "require('node:assert');\n");
  const width = (files, extra) => S.reservationWidthFor(files, { projectRoot: root, capacity: 14, ...extra });
  assert.equal(width([heavy]), 2, 'a lone child-process file reserves its 2-slot lease');
  assert.equal(width([pureA, pureB]), 2, 'two pure files reserve two slots');
  assert.equal(width([pureA]), 1, 'one pure file reserves one slot');
  assert.equal(width([heavy, pureA, pureB]), 3, 'file count is the larger of count and weight');
  assert.equal(width([heavy], { max: 3 }), 3, 'an explicit --max wins');
  assert.equal(width([heavy], { capacity: 1 }), 1, 'width never exceeds capacity');
  assert.equal(width([heavy], { max: 9, capacity: 4 }), 4, 'an explicit --max is also capped at capacity');
  assert.equal(S.reservationWeightFor([heavy, pureA], { projectRoot: root }), 2, 'the weight is the heaviest file lease');
  assert.equal(S.reservationWeightFor([pureA], { projectRoot: root }), 1);
  assert.equal(width([]), 1, 'a command with no test files holds one slot');
  assert.equal(width(['missing.test.js']), 1, 'an unclassifiable file keeps the file-count width');
});

// --exclusive browser resolves
// to a per-worktree token; any other exclusive name passes through unchanged.
S.test('resolveExclusiveToken: "browser" becomes browser@<8-char sha1 hex of cwd>; other tokens pass through', () => {
  const expected = crypto.createHash('sha1').update('/some/worktree').digest('hex').slice(0, 8);
  assert.equal(S.resolveExclusiveToken('browser', '/some/worktree'), `browser@${expected}`);
  assert.equal(S.resolveExclusiveToken('platform-service', '/some/worktree'), 'platform-service');
  assert.equal(S.resolveExclusiveToken('package-network', '/some/worktree'), 'package-network');
});

// The token namespace is the
// worktree, not the caller's cwd -- the gate calls from the repo root, a project
// runner's scheduler from packages/ctm/ or packages/agent/; both must land on ONE
// token or the exclusion never happens.
S.test('resolveExclusiveToken: the repo root and a project subdirectory of the same worktree resolve to the SAME browser token', () => {
  const root = path.resolve(S.__dirname, '..');
  const fromRoot = S.resolveExclusiveToken('browser', root);
  const fromProject = S.resolveExclusiveToken('browser', path.join(root, 'packages/ctm'));
  const fromDeep = S.resolveExclusiveToken('browser', path.join(root, 'packages', 'ctm', 'tests'));
  assert.match(fromRoot, /^browser@[0-9a-f]{8}$/);
  assert.equal(fromProject, fromRoot);
  assert.equal(fromDeep, fromRoot);
  assert.notEqual(S.resolveExclusiveToken('browser', os.tmpdir()), fromRoot, 'a cwd outside this worktree is a different namespace');
 // Two different cwd values hash to two different tokens.
  assert.notEqual(S.resolveExclusiveToken('browser', '/worktree-a'), S.resolveExclusiveToken('browser', '/worktree-b'));
});

S.test('exitCodeForSignal: 128 + signal number, 1 for an unrecognized signal name', () => {
  assert.equal(S.exitCodeForSignal('SIGTERM'), 128 + os.constants.signals.SIGTERM);
  assert.equal(S.exitCodeForSignal('SIGKILL'), 128 + os.constants.signals.SIGKILL);
  assert.equal(S.exitCodeForSignal('SIGNOPE'), 1);
});

// The constructor options a tracked owner accepts, forwarded EXPLICITLY (never by
// accident): the fs/identity binding stays exact while an injected clock, nonce source
// and admission policy reach the owner instead of being silently dropped.
S.OWNER_OPTION_KEYS = ['fsImpl', 'kill', 'parentOf', 'now', 'randomBytes', 'maxLeaseAgeMs', 'admissionTimeoutMs', 'pollMs'];

// Sibling descendants claim logical markers from their common ancestor's
// finite pool. Their parent keeps the physical broker slots; the two children
// cannot both borrow the same port block.
S.test('nested reservation: siblings partition their ancestor pool and map distinct parent port blocks', () => {
  const tmpRoot = assertLogical.makeTmpDir();
  const owners = [];
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot);
    const parentOf = assertLogical.fakeAncestorMap([[200, 100], [201, 100]]);
    const opts = { kill: () => {}, parentOf };
    const first = assertLogical.rawBorrow(descriptor, { ...opts, max: 1, owner: { pid: 200, ppid: 100, delegationNonce: 'b'.repeat(32) }, sink: owners });
    const second = assertLogical.rawBorrow(descriptor, { ...opts, max: 1, owner: { pid: 201, ppid: 100, delegationNonce: 'c'.repeat(32) }, sink: owners });
    assert.deepEqual([...first.slots, ...second.slots].sort(), [0, 1]);
    assert.notEqual(first.ports[0].start, second.ports[0].start);
    assert.deepEqual(S.portsForSlot(1), { start: 30064, end: 30127 });
    assert.equal(first.release(), true);
    assert.equal(second.release(), true);
  } finally { assertLogical.closeTrackedOwners(owners); fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

// Each level owns a marker under the immediately preceding issuer. A deeper
// descendant therefore partitions its parent's loan; it never attempts to
// seize the root marker that its parent still holds.
S.test('nested reservation: three levels retain every ancestor marker', () => {
  const tmpRoot = assertLogical.makeTmpDir();
  const owners = [];
  try {
    const root = assertLogical.nestedDescriptor(tmpRoot, [0]);
    const parentOf = assertLogical.fakeAncestorMap([[200, 100], [300, 200], [400, 300]]);
    const opts = { kill: () => {}, parentOf, max: 1 };
    const first = assertLogical.rawBorrow(root, { ...opts, owner: { pid: 200, ppid: 100, delegationNonce: 'b'.repeat(32) }, sink: owners });
    const second = assertLogical.rawBorrow(first.descriptor, { ...opts, owner: { pid: 300, ppid: 200, delegationNonce: 'c'.repeat(32) }, sink: owners });
    const third = assertLogical.rawBorrow(second.descriptor, { ...opts, owner: { pid: 400, ppid: 300, delegationNonce: 'd'.repeat(32) }, sink: owners });
    assert.ok(fs.existsSync(path.join(S.markerPath(root.dir, root.root.issuer, 0), 'owner.json')), 'first loan remains held');
    assert.ok(fs.existsSync(path.join(S.markerPath(root.dir, first.descriptor.chain[0].owner, 0), 'owner.json')), 'second loan remains held');
    assert.ok(fs.existsSync(path.join(S.markerPath(root.dir, second.descriptor.chain[1].owner, 0), 'owner.json')), 'third loan is separately recorded');
    assert.equal(S.validateDescriptor(third.descriptor, { kill: () => {} }).available[0].slot, 0);
    assert.equal(third.release(), true);
    assert.equal(second.release(), true);
    assert.equal(first.release(), true);
  } finally { assertLogical.closeTrackedOwners(owners); fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

S.test('nested reservation: forged, stale, nonancestor, and cancelled descriptors fail closed', () => {
  const tmpRoot = assertLogical.makeTmpDir();
  const owners = [];
  try {
 // ONE injected MUTABLE observation: the constructor sees 999 -> 100 (so the owner
 // builds), and the SAME function is flipped afterwards so the borrow's own live
 // observation sees 999 -> 1 (no ancestry). Two different functions would prove nothing
 // about per-attempt observation.
    const ancestry = { connected: true };
    const liveParentOf = (pid) => {
      if (pid === 999) return ancestry.connected ? 100 : 1;
      if (pid === 200) return 100;
      return null;
    };
    const opts = { kill: () => {}, parentOf: liveParentOf };
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0]);
    const poolDir = path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0));
    const { shim, calls } = assertLogical.claimCountingFs(poolDir);
    const tracked200 = assertLogical.trackedOwner({ descriptor, owner: { pid: 200, ppid: 100 }, kill: () => {}, parentOf: liveParentOf, fsImpl: shim, sink: owners });
    const forged = structuredClone(descriptor);
 // Replace ONLY the slot-owner object with a forged identity. structuredClone PRESERVES the
 // alias between root.issuer and root.slots[0].owner, so mutating the shared object in place
 // would also rewrite the declared issuer and leave the declared authority self-consistent --
 // the fixture would then express a value mismatch instead of the malformed declared issuer
 // (unrelated to the physical records) it exists to cover.
    forged.root.slots[0].owner = { ...forged.root.slots[0].owner, delegationNonce: 'f'.repeat(32) };
    assert.equal(forged.root.issuer.delegationNonce, 'a'.repeat(32),
      'the declared issuer keeps its own identity; only the physical slot record is forged');
    const beforeForged = { renames: calls.renames, writes: calls.writes };
    const forgedRefusal = assertLogical.thrownBy(() => S.borrowReservation(forged, { ...opts, fsImpl: shim, owner: { pid: 200, ppid: 100 }, recoveryOwner: tracked200 }));
    const forgedPublished = { renames: calls.renames - beforeForged.renames, writes: calls.writes - beforeForged.writes };
    const forgedPredicted = { code: forgedRefusal && forgedRefusal.code ? forgedRefusal.code : null, forgedPublished };
 // Fixture adjustment required by the frozen shape rule: a declared authority that is internally
 // inconsistent -- a physical slot record carrying an identity the declared issuer never had --
 // is refused PURELY, before any filesystem work, with the typed protocol code. (Declared-authority
 // VALUE mismatches against the physical records are covered separately by the nested-coverage
 // binding case, which keeps the recovery-owner code.)
    assert.equal(forgedPredicted.code, CODE_DELEGATION_PROTOCOL,
      `a forged declared issuer identity refuses purely with the typed protocol code; source-predicted state ${JSON.stringify(forgedPredicted)}`);
    assert.deepEqual(forgedPredicted.forgedPublished, { renames: 0, writes: 0 },
      'and publishes nothing');
    const nonAncestor = { pid: 999, ppid: 1 };
    const tracked999 = assertLogical.trackedOwner({ descriptor, owner: nonAncestor, kill: () => {}, parentOf: liveParentOf, fsImpl: shim, sink: owners });
    ancestry.connected = false;
    assert.throws(() => S.borrowReservation(descriptor, { ...opts, fsImpl: shim, owner: nonAncestor, recoveryOwner: tracked999 }), /not an ancestor/);
    const controller = new AbortController(); controller.abort();
    assert.throws(() => S.borrowReservation(descriptor, { ...opts, signal: controller.signal, owner: { pid: 200, ppid: 100 }, recoveryOwner: tracked200 }), { name: 'AbortError' });
    const stale = assertLogical.nestedDescriptor(path.join(tmpRoot, 'stale'), [0], new Date(Date.now() - 7_200_001).toISOString());
    assert.throws(() => S.validateDescriptor(stale, { kill: () => {} }), /owner is unavailable/);
  } finally { assertLogical.closeTrackedOwners(owners); fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});


S.test('nested reservation: an exclusive request must be inherited and an oversized CPU request is rejected', async () => {
  const tmpRoot = assertLogical.makeTmpDir();
  const owners = [];
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0]);
    const root = descriptor.root.issuer;
    descriptor.exclusive = { name: 'package-network', owner: root };
    const tokenDir = path.join(descriptor.dir, 'tokens', 'package-network');
    fs.mkdirSync(tokenDir, { recursive: true });
    fs.writeFileSync(path.join(tokenDir, 'owner.json'), JSON.stringify(root));
    const opts = { kill: () => {}, parentOf: assertLogical.fakeAncestorMap([[200, 100]]) };
    const owner200 = { pid: 200, ppid: 100 };
    const tracked200 = assertLogical.trackedOwner({ descriptor, owner: owner200, kill: opts.kill, parentOf: opts.parentOf, sink: owners });
    const allowed = S.borrowReservation(descriptor, { ...opts, exclusive: 'package-network', owner: owner200, recoveryOwner: tracked200 });
    assert.equal(allowed.granted, 1);
    assert.equal(allowed.release(), true);
    assert.throws(() => S.borrowReservation(descriptor, { ...opts, exclusive: 'browser@12345678', owner: owner200, recoveryOwner: tracked200 }), /does not inherit exclusive/);
 // Pure guard, and the owner is closed by this fixture before the world is removed:
 // a bare constructor would warm the native SQLite guard for no reason here.
    const delegated = new S.DelegatedSlotBroker({ descriptor, owner: owner200, ...opts, mutationGuardFactory: S.pureMutationGuardFactory });
    owners.push(delegated);
    await assert.rejects(() => delegated.acquire({ resource: { cpuSlots: 2, memoryBytes: 1 } }), /ancestor capacity/);
  } finally { assertLogical.closeTrackedOwners(owners); fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});


S.test('nested reservation: an exact two-slot request waits without holding its first claim, then acquires after sibling release', async () => {
  const tmpRoot = assertLogical.makeTmpDir();
  const owners = [];
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[200, 100], [300, 100]]);
    const held = assertLogical.rawBorrow(descriptor, { max: 1, kill: () => {}, parentOf, owner: { pid: 200, ppid: 100 }, sink: owners });
    const waiting = assertLogical.rawAcquireExact(descriptor, {
      max: 2, memoryBytes: 1024, kill: () => {}, parentOf, owner: { pid: 300, ppid: 100 }, pollMs: 1, admissionTimeoutMs: 1000, sink: owners,
    });
    await Promise.resolve();
    assert.equal(fs.existsSync(path.join(S.markerPath(descriptor.dir, descriptor.root.issuer, 1), 'owner.json')), false, 'failed exact attempt releases its partial marker');
    assert.equal(held.release(), true);
    const granted = await waiting;
    assert.equal(granted.granted, 2);
    assert.equal(granted.release(), true);
  } finally { assertLogical.closeTrackedOwners(owners); fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

S.test('nested reservation: typed memory larger than verified ancestor coverage is rejected', async () => {
  const tmpRoot = assertLogical.makeTmpDir();
  const owners = [];
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    descriptor.root.slots.forEach(slot => { slot.memoryBytes = 999999; });
    const delegated = new S.DelegatedSlotBroker({
      descriptor, owner: { pid: 200, ppid: 100 }, kill: () => {}, parentOf: assertLogical.fakeAncestorMap([[200, 100]]),
      mutationGuardFactory: S.pureMutationGuardFactory,
    });
    owners.push(delegated);
    await assert.rejects(() => delegated.acquire({ resource: { cpuSlots: 1, memoryBytes: 1025 } }), /ancestor reservation covers 1024/);
  } finally { assertLogical.closeTrackedOwners(owners); fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

S.test('nested reservation: a failed marker cleanup releases other markers and retry only revisits the unresolved marker', () => {
  const tmpRoot = assertLogical.makeTmpDir();
  const owners = [];
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    let failures = 1;
    const fsImpl = { ...fs, rmSync(target, options) {
      if (failures && String(target).endsWith(`${path.sep}0`)) { failures -= 1; throw new Error('transient cleanup failure'); }
      return fs.rmSync(target, options);
    } };
    const lease = assertLogical.rawBorrow(descriptor, { max: 2, fsImpl, kill: () => {}, parentOf: assertLogical.fakeAncestorMap([[200, 100]]), owner: { pid: 200, ppid: 100 }, sink: owners });
    const first = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
    const second = S.markerPath(descriptor.dir, descriptor.root.issuer, 1);
    assert.equal(lease.release(), false);
    assert.equal(fs.existsSync(first), true);
    assert.equal(fs.existsSync(second), false, 'other marker is cleaned despite the first failure');
    assert.equal(lease.release(), true);
    assert.equal(fs.existsSync(first), false);
  } finally { assertLogical.closeTrackedOwners(owners); fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});


S.test('queued nested admission removes each completed poll cancellation listener', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { getEventListeners } = require('node:events');
  const tmpRoot = assertLogical.makeTmpDir();
  const controller = new AbortController();
  const owners = [];
  let held, granted, waiting;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0]);
    const parentOf = assertLogical.fakeAncestorMap([[200, 100], [300, 100]]);
    held = assertLogical.rawBorrow(descriptor, { max: 1, kill: () => {}, parentOf, owner: { pid: 200, ppid: 100 }, sink: owners });
    waiting = assertLogical.rawAcquireExact(descriptor, { max: 1, kill: () => {}, parentOf, owner: { pid: 300, ppid: 100 }, signal: controller.signal, pollMs: 1, sink: owners });
    for (let i = 0; i < 5; i += 1) {
      t.mock.timers.tick(1);
      await Promise.resolve();
      assert.ok(getEventListeners(controller.signal, 'abort').length <= 1, 'completed polls must not retain listeners');
    }
    held.release();
    t.mock.timers.tick(1);
    granted = await waiting;
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  } finally {
    controller.abort();
    if (waiting) await waiting.catch(() => {});
    granted?.release(); held?.release();
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


S.test('nested reservation rejects an issuer unrelated to the physical owner records', () => {
  const tmpRoot = assertLogical.makeTmpDir();
  const owners = [];
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0]);
 // The tracked owner is built while the descriptor is still self-consistent, so the
 // refusal below is the raw call's own descriptor validation, not the constructor's.
 // The synthetic process tree is supplied explicitly (200 is a descendant of the declared
 // issuer 100): without it the constructor would reach the REAL `ps` seam and refuse first.
    const parentOf = assertLogical.fakeAncestorMap([[200, 100]]);
    const poolDir = path.dirname(S.markerPath(descriptor.dir, descriptor.root.issuer, 0));
    const { shim, calls } = assertLogical.claimCountingFs(poolDir);
    const tracked200 = assertLogical.trackedOwner({ descriptor, owner: { pid: 200, ppid: 100 }, kill: () => {}, parentOf, fsImpl: shim, sink: owners });
    descriptor.root.issuer = { ...descriptor.root.issuer, pid: 200, ppid: 100 };
    const before = { renames: calls.renames, writes: calls.writes };
    assert.throws(() => S.borrowReservation(descriptor, {
      max: 1, owner: { pid: 200, ppid: 100 }, kill: () => {}, parentOf, fsImpl: shim, recoveryOwner: tracked200,
    }), /declared issuer/);
    assert.deepEqual({ renames: calls.renames - before.renames, writes: calls.writes - before.writes }, { renames: 0, writes: 0 },
      'an issuer unrelated to the physical records refuses before publishing anything');
  } finally { assertLogical.closeTrackedOwners(owners); fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

// Successful-loan read uncertainty: a loan's release reports complete ONLY
// once its marker has actually been removed from disk -- a readable matching stamp
// is not by itself a completed release. And a marker whose owner stamp cannot be
// read as this identity must be RETAINED in the returned lease's remaining map, so
// that the same lease is the retry owner (and a DelegatedSlotBroker keeps holding
// it) instead of silently forgetting a marker that is still on disk. Each case
// below is a real filesystem world -- a private tmp slot dir with real owner.json
// bytes -- and the only injected surface is a narrowly targeted fsImpl that fails
// for the EXACT marker path it was armed with: no global mock, no environment
// mutation, no real broker directory, no service/network access.
S.MARKER_READ_FAULT_CASES = [
  {
    name: 'owner.json read fails with EACCES',
    activate: (world) => { world.faults.read = { path: world.ownerFile, code: 'EACCES' }; },
    expectedBytes: (world) => world.original,
  },
  {
    name: 'owner.json read fails with EIO',
    activate: (world) => { world.faults.read = { path: world.ownerFile, code: 'EIO' }; },
    expectedBytes: (world) => world.original,
  },
  {
    name: 'owner.json contains malformed JSON',
    activate: (world) => { fs.writeFileSync(world.ownerFile, '{"pid":200,'); },
    expectedBytes: () => '{"pid":200,',
  },
  {
    name: 'owner.json parses to null',
    activate: (world) => { fs.writeFileSync(world.ownerFile, 'null'); },
    expectedBytes: () => 'null',
  },
  {
    name: 'owner.json is missing while the marker directory remains',
    activate: (world) => { fs.unlinkSync(world.ownerFile); },
    expectedBytes: () => null,
  },
  {
    name: 'owner.json is missing and markerDir lstat fails with EACCES',
    activate: (world) => { fs.unlinkSync(world.ownerFile); world.faults.lstat = { path: world.markerDir, code: 'EACCES' }; },
    expectedBytes: () => null,
  },
  {
    name: 'owner.json is missing and markerDir lstat fails with EIO',
    activate: (world) => { fs.unlinkSync(world.ownerFile); world.faults.lstat = { path: world.markerDir, code: 'EIO' }; },
    expectedBytes: () => null,
  },
];

for (const scenario of S.MARKER_READ_FAULT_CASES) {
  S.test(`nested reservation: ${scenario.name} retains the marker and the same lease releases it once readable`, () => {
    const tmpRoot = assertLogical.makeTmpDir();
    const owners = [];
    try {
      const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0]);
      const markerDir = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
      const ownerFile = path.join(markerDir, 'owner.json');
      const faults = { read: null, lstat: null };
      const shim = assertLogical.markerFaultFs(faults);
 // Borrow first (max 1, fake-alive owner and fake ancestry), and only then
 // activate the fault, so the read uncertainty is the release's, not the
 // borrow's.
      const lease = assertLogical.rawBorrow(descriptor, {
        max: 1, fsImpl: shim, kill: () => {}, parentOf: assertLogical.fakeAncestorMap([[200, 100]]), owner: { pid: 200, ppid: 100 }, sink: owners,
      });
      assert.equal(lease.granted, 1, 'the loan is borrowed before the fault is activated');
      const world = { markerDir, ownerFile, faults, original: fs.readFileSync(ownerFile, 'utf8') };
      assert.equal(JSON.parse(world.original).pid, 200, 'the borrowed marker is stamped with this loan owner');
      const sentinel = path.join(markerDir, 'unrelated-marker-content');
      fs.writeFileSync(sentinel, 'untouched');
      scenario.activate(world);
      assert.equal(lease.release(), false, 'an owner stamp that cannot be read as this identity must not be reported released');
      assert.equal(lease.release(), false, 'the retained marker is retried on every release call');
      assert.equal(fs.existsSync(markerDir), true, 'the marker directory is retained');
      assert.equal(fs.existsSync(sentinel), true, 'no unintended marker contents are removed');
      assert.equal(assertLogical.readMarkerBytes(ownerFile), scenario.expectedBytes(world), 'a failed release leaves the on-disk owner stamp alone');
      faults.read = null;
      faults.lstat = null;
      fs.writeFileSync(ownerFile, world.original);
      assert.equal(lease.release(), true, 'the same returned lease releases the retained marker once the stamp is readable again');
      assert.equal(fs.existsSync(markerDir), false, 'the released marker directory is really gone');
      assert.equal(lease.release(), true, 'a completed release stays complete');
    } finally { assertLogical.closeTrackedOwners(owners); fs.rmSync(tmpRoot, { recursive: true, force: true }); }
  });
}

// Baseline control (expected green before the repair, and it must stay green):
// the marker directory is genuinely absent, or the stamp belongs to somebody
// else. Neither may become a false success or a foreign-owner deletion.
S.test('nested reservation: an absent marker directory releases, and a readable foreign stamp is never deleted', () => {
  const tmpRoot = assertLogical.makeTmpDir();
  const owners = [];
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0]);
    const opts = { max: 1, kill: () => {}, parentOf: assertLogical.fakeAncestorMap([[200, 100]]), owner: { pid: 200, ppid: 100 }, sink: owners };
    const first = assertLogical.rawBorrow(descriptor, opts);
    const firstDir = S.markerPath(descriptor.dir, descriptor.root.issuer, first.slots[0]);
    assert.equal(fs.existsSync(path.join(firstDir, 'owner.json')), true, 'the first loan holds a real marker');
    fs.rmSync(firstDir, { recursive: true });
    assert.equal(first.release(), true, 'a marker directory that is already gone is a completed release');
    assert.equal(first.release(), true, 'a completed release stays complete');

    const second = assertLogical.rawBorrow(descriptor, opts);
    const secondDir = S.markerPath(descriptor.dir, descriptor.root.issuer, second.slots[0]);
    const secondOwnerFile = path.join(secondDir, 'owner.json');
    const secondOriginal = fs.readFileSync(secondOwnerFile, 'utf8');
    const foreignBytes = JSON.stringify({ ...JSON.parse(secondOriginal), pid: 300, delegationNonce: 'f'.repeat(32) });
    fs.writeFileSync(secondOwnerFile, foreignBytes);
    assert.equal(second.release(), false, 'a marker stamped by another live identity is not this lease to remove');
    assert.equal(fs.existsSync(secondDir), true, 'the foreign marker directory is retained');
    assert.equal(fs.readFileSync(secondOwnerFile, 'utf8'), foreignBytes, 'the foreign stamp bytes are left intact');
    fs.writeFileSync(secondOwnerFile, secondOriginal);
    assert.equal(second.release(), true, 'same-owner cleanup succeeds once the original stamp is back');
    assert.equal(fs.existsSync(secondDir), false);
  } finally { assertLogical.closeTrackedOwners(owners); fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

// Broker-level ownership: a real DelegatedSlotBroker over a real two-slot
// descriptor must keep the retained marker in its held set across
// release()/releaseAll(), and a later releaseAll() must really remove it from
// disk once the read succeeds again.
S.test('nested reservation: a delegated broker retains an unreadable marker across releaseAll and releases it once access returns', async () => {
  const tmpRoot = assertLogical.makeTmpDir();
  const owners = [];
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const firstDir = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
    const secondDir = S.markerPath(descriptor.dir, descriptor.root.issuer, 1);
    const firstOwnerFile = path.join(firstDir, 'owner.json');
    const faults = { read: null, lstat: null };
    const broker = new S.DelegatedSlotBroker({
      descriptor, owner: { pid: 200, ppid: 100 }, fsImpl: assertLogical.markerFaultFs(faults), kill: () => {}, parentOf: assertLogical.fakeAncestorMap([[200, 100]]),
      mutationGuardFactory: S.pureMutationGuardFactory,
    });
    owners.push(broker);
    const loan = await broker.acquire({ resource: { cpuSlots: 2, memoryBytes: 1024 } });
    assert.equal(broker.held(), 1, 'the broker holds one two-slot loan');
    const firstOriginal = fs.readFileSync(firstOwnerFile, 'utf8');
    assert.equal(fs.existsSync(path.join(secondDir, 'owner.json')), true, 'both logical markers are held before the fault');
    faults.read = { path: firstOwnerFile, code: 'EACCES' };
    assert.equal(loan.release(), false, 'an unreadable marker cannot be reported released');
    assert.equal(broker.held(), 1, 'the broker still owns the retained marker');
    assert.equal(fs.readFileSync(firstOwnerFile, 'utf8'), firstOriginal, 'the retained marker is untouched');
    assert.equal(fs.existsSync(secondDir), false, 'the readable sibling marker is released by the same call');
    assert.equal(broker.releaseAll(), false);
    assert.equal(broker.held(), 1);
    faults.read = null;
    assert.equal(broker.releaseAll(), true);
    assert.equal(broker.held(), 0);
    assert.equal(fs.existsSync(firstDir), false, 'the retained marker is really gone after access is restored');
    assert.equal(broker.releaseAll(), true);
    assert.equal(broker.held(), 0);
  } finally { assertLogical.closeTrackedOwners(owners); fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

// A refused canonical rollback must not lose ownership of the partially claimed
// logical marker. The refusal here is real and narrow -- the borrower's own
// canonical marker is the ONLY path whose rmSync is refused with EACCES -- and it
// is positively counted. The unrelated blocker is released afterwards, so the
// retained marker is then the only obstacle to the exact two-slot admission,
// which must still settle with the original ancestor resources instead of
// waiting forever behind an orphan. The approved pure guard is injected
// explicitly through the `mutationGuardFactory` seam (production's default is
// the native backend): every assertion below is an existing cleanup/concurrency
// contract, reached with
// existing APIs only. No real clock is consulted: the existing 25 ms admission
// poll is advanced under mock timers with a bounded poll count.
S.test('logical recovery: a refused partial-marker rollback is recovered and the exact two-slot admission still grants the original resources', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const POLL_MS = 25;            // the existing admission poll interval
  const MAX_POLLS = 8;           // bounded proof; deliberately not a real-time budget
  const MICROTASK_BARRIERS = 8;  // drain the promise chain between poll ticks
  const BORROWER_PID = 300;
  const kill = () => {};
  const tmpRoot = assertLogical.makeTmpDir();
  const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
  const parentOf = assertLogical.fakeAncestorMap([[200, 100], [BORROWER_PID, 100]]);
  const controller = new AbortController();
  let rollbackFault = null;
  let blocker = null;
  let pending = null;
  let blockerOwner = null;
  let broker = null;
  let granted = null;
  try {
    const canonicalMarkers = [0, 1].map((slot) => S.markerPath(descriptor.dir, descriptor.root.issuer, slot));
 // Faults only the borrower's own canonical marker: private staging cleanup and
 // the unrelated blocker's marker always reach the real filesystem.
    const isBorrowerMarker = (target) => {
      if (!canonicalMarkers.includes(String(target))) return false;
      try { return JSON.parse(fs.readFileSync(path.join(String(target), 'owner.json'), 'utf8')).pid === BORROWER_PID; } catch { return false; }
    };
    rollbackFault = { armed: true, count: 0 };
    const shim = {
      ...fs,
      rmSync(target, ...args) {
        if (rollbackFault.armed && isBorrowerMarker(target)) {
          rollbackFault.count += 1;
          throw assertLogical.errnoError('EACCES', 'injected refusal of the borrower partial-marker rollback');
        }
        return fs.rmSync(target, ...args);
      },
    };
 // The unrelated blocker is a real tracked owner too (its own logical claim under
 // the same canonical pool), released by its own handle.
    blockerOwner = assertLogical.trackedOwner({ descriptor, owner: { pid: 200, ppid: 100 }, fsImpl: shim, kill, parentOf });
    blocker = S.borrowReservation(descriptor, {
      max: 1, kill, parentOf, owner: { pid: 200, ppid: 100 }, recoveryOwner: blockerOwner, fsImpl: shim,
    });
    assert.equal(blocker.granted, 1, 'the independent blocker holds exactly one of the two slots');
    broker = new S.DelegatedSlotBroker({
      descriptor,
      owner: { pid: BORROWER_PID, ppid: 100 },
      fsImpl: shim,
      kill,
      parentOf,
      mutationGuardFactory: ({ poolDir }) => S.createPureLogicalMutationGuard({ poolDir }),
    });
    let settled = false;
    let failure = null;
    pending = broker.acquire({ resource: { cpuSlots: 2, memoryBytes: 1024 }, signal: controller.signal })
      .then((lease) => { settled = true; granted = lease; }, (error) => { settled = true; failure = error; });
    for (let turn = 0; turn < MICROTASK_BARRIERS; turn += 1) await Promise.resolve();
    const borrowerOrphan = canonicalMarkers.find((markerDir) => fs.existsSync(markerDir) && isBorrowerMarker(markerDir));
    assert.ok(rollbackFault.count >= 1, 'the canonical rollback refusal must be reached for the borrower partial marker');
    assert.ok(borrowerOrphan, 'a refused rollback retains the borrower partial marker on disk');
 // Capture the abandoned stamp BEFORE the fault is restored: a correct recovery
 // REUSES this canonical marker path for the new loan, so the witnesses below are
 // the exact abandoned bytes/identity, never pathname absence.
    const orphanOwnerFile = path.join(borrowerOrphan, 'owner.json');
    const retainedStampBytes = fs.readFileSync(orphanOwnerFile, 'utf8');
    const retainedIdentity = JSON.parse(retainedStampBytes);
    assert.equal(retainedIdentity.pid, BORROWER_PID, 'the retained partial stamp belongs to the failed attempt');
    assert.equal(settled, false, `the two-slot admission cannot complete while the unrelated blocker still holds a slot (observed ${failure ? failure.message : 'pending'})`);
 // The fault is what retains the partial marker and the blocker is an unrelated
 // release; both are cleared, so the retained marker is the ONLY obstacle left.
    rollbackFault.armed = false;
    assert.equal(blocker.release(), true, 'the unrelated blocker releases its own slot');
    let polls = 0;
    while (!settled && polls < MAX_POLLS) {
      polls += 1;
      t.mock.timers.tick(POLL_MS);
      for (let turn = 0; turn < MICROTASK_BARRIERS; turn += 1) await Promise.resolve();
    }
    const publishedStampBytes = assertLogical.readMarkerBytes(orphanOwnerFile);
    const publishedIdentity = publishedStampBytes === null ? null : JSON.parse(publishedStampBytes);
    const observed = {
      polls,
      settled,
      failure: failure && failure.message,
      partialStampReplaced: publishedStampBytes !== retainedStampBytes,
      publishedStampPresent: publishedStampBytes !== null,
    };
    assert.equal(observed.settled, true, `the retained partial marker must be recovered inside ${MAX_POLLS} admission polls; observed ${JSON.stringify(observed)}`);
    assert.ok(granted, `expected a granted lease, saw ${observed.failure}`);
    assert.deepEqual([...granted.slots].sort((left, right) => left - right), [0, 1], 'both original ancestor slots are granted');
    assert.equal(granted.resource.cpuSlots, 2, 'the recovered grant keeps the requested CPU count');
    assert.equal(granted.resource.memoryBytes, 1024, 'the recovered grant keeps the original ancestor memory coverage');
    assert.deepEqual(granted.resource.reservationCoverage, descriptor.reservationCoverage, 'the recovered grant reports the original ancestor coverage');
    assert.equal(observed.partialStampReplaced, true, `the abandoned partial stamp must no longer be the owner published at that marker path; observed ${JSON.stringify(observed)}`);
    assert.equal(observed.publishedStampPresent, true, 'the recovered loan publishes its own stamp at the reused canonical marker path');
    assert.notEqual(publishedIdentity.delegationNonce, retainedIdentity.delegationNonce, 'the reused marker path belongs to the recovered loan, never to the abandoned partial attempt');
    assert.equal(granted.release(), true, 'the recovered loan releases completely');
  } finally {
    if (rollbackFault) rollbackFault.armed = false;
    controller.abort();
    if (pending) await pending.catch(() => {});
    try { blocker?.release(); } catch { /* private-world cleanup only */ }
    try { granted?.release(); } catch { /* private-world cleanup only */ }
    assertLogical.closeTrackedOwners([blockerOwner, broker]);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// The release path reads the owner stamp and then removes the canonical path, and
// the read is exactly where a reentrant release plus a replacement claim can
// interleave. The shim below is the interleaving driver -- one hook on the
// borrower's canonical owner.json, fired once, closed off by a loop boolean --
// and both owners share the one pure guard for the canonical pool, so a
// cooperating guarded writer must refuse the nested release and refuse B's
// admission before it can claim anything. The owner honors the injected pure
// guard, so the collected observations are the guarded sequence: the nested
// release is refused, B is not admitted, and the stale outer release cannot
// delete B's replacement marker.
S.test('logical recovery: a nested release inside the outer owner read is refused and cannot delete a later borrower replacement', () => {
  const tmpRoot = assertLogical.makeTmpDir();
  const interleave = { armed: false, entered: false, hits: 0, nestedRelease: null, admitted: null, borrowError: null };
  const ownerA = { pid: 200, ppid: 100 };
  const ownerB = { pid: 300, ppid: 100 };
  const kill = () => {};
  const mutationGuardFactory = ({ poolDir }) => S.createPureLogicalMutationGuard({ poolDir });
  let brokerA = null;
  let brokerB = null;
  let leaseA = null;
  let freshB = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const parentOf = assertLogical.fakeAncestorMap([[ownerA.pid, 100], [ownerB.pid, 100]]);
    const slotZero = S.markerPath(descriptor.dir, descriptor.root.issuer, 0);
    const slotZeroOwnerFile = path.join(slotZero, 'owner.json');
 // Both brokers exist before the hook can fire (it only runs during a release).
    const shim = {
      ...fs,
      readFileSync(target, ...args) {
        const bytes = fs.readFileSync(target, ...args);
        if (interleave.armed && !interleave.entered && String(target) === slotZeroOwnerFile) {
          interleave.entered = true;
          interleave.hits += 1;
          interleave.nestedRelease = leaseA.release();
          try {
            interleave.admitted = S.borrowReservation(descriptor, {
              max: 1, memoryBytes: 512, owner: ownerB, recoveryOwner: brokerB, fsImpl: shim, kill, parentOf,
            });
          } catch (error) {
            interleave.borrowError = error;
            interleave.admitted = null;
          }
        }
        return bytes;
      },
    };
    brokerA = new S.DelegatedSlotBroker({ descriptor, owner: ownerA, fsImpl: shim, kill, parentOf, mutationGuardFactory });
    brokerB = new S.DelegatedSlotBroker({ descriptor, owner: ownerB, fsImpl: shim, kill, parentOf, mutationGuardFactory });
    leaseA = S.borrowReservation(descriptor, {
      max: 1, memoryBytes: 512, owner: ownerA, recoveryOwner: brokerA, fsImpl: shim, kill, parentOf,
    });
    assert.equal(leaseA.granted, 1, 'A really holds the canonical marker before the interleaved release');
    assert.equal(fs.existsSync(slotZeroOwnerFile), true);
    interleave.armed = true;
    const outerRelease = leaseA.release();
 // Observations are collected first; no assertion runs inside the hook.
    const observed = {
      hits: interleave.hits,
      outerRelease,
      nestedRelease: interleave.nestedRelease,
      admitted: interleave.admitted !== null,
      borrowError: interleave.borrowError ? String(interleave.borrowError.message) : null,
      borrowErrorCode: interleave.borrowError ? interleave.borrowError.code ?? null : null,
      aMarkerRemoved: !fs.existsSync(slotZero),
      replacementStampLost: interleave.admitted !== null && !fs.existsSync(slotZeroOwnerFile),
    };
    assert.equal(observed.hits, 1, `the reentrance hook must fire exactly once, for the outer owner read; observed ${JSON.stringify(observed)}`);
    assert.equal(observed.outerRelease, true, `the outer release still completes once the pool is free; observed ${JSON.stringify(observed)}`);
    assert.equal(observed.nestedRelease, false, `a reentrant release of the same loan must be refused while the outer release holds the pool; observed ${JSON.stringify(observed)}`);
    assert.equal(observed.admitted, false, `B must not be admitted while the outer release holds the pool; observed ${JSON.stringify(observed)}`);
    assert.match(`${observed.borrowError} ${observed.borrowErrorCode}`, /exhaust|busy|TEST_RESOURCE_ADMISSION_/i, `B fails as admission contention, before it can claim; observed ${JSON.stringify(observed)}`);
    assert.equal(observed.aMarkerRemoved, true, "A's own marker is removed by its release");
    assert.equal(observed.replacementStampLost, false, "the stale outer release must never delete a replacement owner's marker");
 // Control: with the pool free and the guard idle, a FRESH B borrow is admitted,
 // keeps its exact stamp, and is untouched by a repeated completed release.
    interleave.armed = false;
    freshB = S.borrowReservation(descriptor, {
      max: 1, memoryBytes: 512, owner: ownerB, recoveryOwner: brokerB, fsImpl: shim, kill, parentOf,
    });
    const replacementMarker = S.markerPath(descriptor.dir, descriptor.root.issuer, freshB.slots[0]);
    const replacementOwnerFile = path.join(replacementMarker, 'owner.json');
    const replacementStamp = fs.readFileSync(replacementOwnerFile, 'utf8');
    assert.equal(JSON.parse(replacementStamp).pid, ownerB.pid, 'the admitted replacement is stamped for its own owner');
    assert.equal(leaseA.release(), true, 'a completed release stays complete');
    assert.equal(fs.existsSync(replacementOwnerFile), true, "the completed A release must not touch B's replacement marker");
    assert.equal(fs.readFileSync(replacementOwnerFile, 'utf8'), replacementStamp, 'B keeps its exact stamp until its own release');
    assert.equal(freshB.release(), true, "B's own release removes its replacement marker");
    assert.equal(fs.existsSync(replacementMarker), false);
  } finally {
    interleave.armed = false;
    try { freshB?.release(); } catch { /* private-world cleanup only */ }
    try { leaseA?.release(); } catch { /* private-world cleanup only */ }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
// ─── The deflake RECEIPT-CAMPAIGN plumbing ───
// `tools/deflake.sh` exports the campaign identity once, and this wrapper turns it into
// `owner.campaign` for the broker. The four cases below are the plumbing contract: env is the
// shipping path, the flags are the explicit path, the flags win, and a MALFORMED campaign is ignored
// entirely (an unbounded wait is the defect this fix closes, so a half-applied campaign is refused).
S.test('the campaign env becomes owner.campaign; no campaign leaves the owner shape untouched', () => {
  assert.deepEqual(S.campaignOwnerField({}, { CTM_DEFLAKE_CAMPAIGN_ID: 'd-1', CTM_DEFLAKE_CAMPAIGN_DEADLINE_AT: '1234', CTM_DEFLAKE_CAMPAIGN_PID: '42' }),
    { campaign: { id: 'd-1', deadlineAt: 1234, ownerPid: 42 } });
  // No campaign at all: an EMPTY fragment, so the broker owner literal is byte-for-byte what it was.
  assert.deepEqual(S.campaignOwnerField({}, {}), {});
  assert.deepEqual(S.campaignOwnerField(undefined, undefined), {});
  // A pid we cannot use is dropped, never guessed: the campaign is still well-formed without it.
  assert.deepEqual(S.campaignOwnerField({}, { CTM_DEFLAKE_CAMPAIGN_ID: 'd-2', CTM_DEFLAKE_CAMPAIGN_DEADLINE_AT: '9', CTM_DEFLAKE_CAMPAIGN_PID: 'nope' }),
    { campaign: { id: 'd-2', deadlineAt: 9, ownerPid: null } });
});

S.test('the explicit campaign flags win over the env, and a malformed campaign is refused whole', () => {
  assert.deepEqual(S.campaignOwnerField({ campaign: 'flag-1', campaignDeadlineAt: 555, campaignOwnerPid: 7 },
    { CTM_DEFLAKE_CAMPAIGN_ID: 'env-1', CTM_DEFLAKE_CAMPAIGN_DEADLINE_AT: '111', CTM_DEFLAKE_CAMPAIGN_PID: '1' }),
    { campaign: { id: 'flag-1', deadlineAt: 555, ownerPid: 7 } });
  // An id with no (or a non-finite) deadline is NOT a campaign: an unbounded wait must never be
  // produced by a half-specified one.
  assert.deepEqual(S.campaignOwnerField({}, { CTM_DEFLAKE_CAMPAIGN_ID: 'x' }), {});
  assert.deepEqual(S.campaignOwnerField({}, { CTM_DEFLAKE_CAMPAIGN_ID: 'x', CTM_DEFLAKE_CAMPAIGN_DEADLINE_AT: 'NaN' }), {});
  assert.deepEqual(S.campaignOwnerField({}, { CTM_DEFLAKE_CAMPAIGN_DEADLINE_AT: '1234' }), {});
});

S.test('--campaign/--campaign-deadline-at/--campaign-owner-pid parse, refuse bad values, and add no key when absent', (t) => {
  // A refused flag exits 2, so the file must leave process.exitCode exactly as it found it (the same
  // guard the gate-producer parseArgs test above uses) and silence the refusal line it prints.
  const originalExitCode = process.exitCode;
  t.after(() => { process.exitCode = originalExitCode; });
  t.mock.method(console, 'error', () => {});
  const opts = S.parseArgs(['--campaign', 'c-9', '--campaign-deadline-at', '1700000000000', '--campaign-owner-pid', '4242', '--', 'node', 'x']);
  assert.equal(opts.campaign, 'c-9');
  assert.equal(opts.campaignDeadlineAt, 1700000000000);
  assert.equal(opts.campaignOwnerPid, 4242);
  for (const bad of [['--campaign', '--max'], ['--campaign', ''], ['--campaign-deadline-at', '0'], ['--campaign-deadline-at', '1.5'], ['--campaign-deadline-at', 'abc'], ['--campaign-owner-pid', '-1'], ['--campaign-owner-pid', 'x']]) {
    assert.equal(S.parseArgs([...bad, '--', 'node', 'x']), null, `${bad.join(' ')} is refused`);
  }
  const plain = S.parseArgs(['--max', '1', '--', 'node', 'x']);
  for (const key of ['campaign', 'campaignDeadlineAt', 'campaignOwnerPid']) {
    assert.equal(Object.hasOwn(plain, key), false, `no campaign flag leaves no ${key} key`);
  }
});
