'use strict';
const S = require('../state');
const killedBundle = require('../parts/01-killed-bundle');
const pwaitFor = require('../parts/03-wait-for');
const gateProducer = require('../parts/04-gate-producer');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
// A pre-commit hook runs this file with git's GIT_DIR/GIT_INDEX_FILE exported. The adapter's gate preflight and
// the fixture runners it spawns inherit process.env, so those keys would make them read the committing repository
// instead of each fixture project. Drop them once; every case is registered after this init file loads.
const { GIT_CONTEXT_ENV_KEYS } = require('../../../tools/git-test-env.js');
for (const key of GIT_CONTEXT_ENV_KEYS) delete process.env[key];



// Cases that spawn REAL node --test runners through runProjectTestFiles (fixture
// projects under os.tmpdir()). Split out so the pure cases stay in the 60 s unit tier.







{ const __split_t = require('../../../tools/test-runner-adapter'); S.canonicalizeImmediateResultParent = __split_t.canonicalizeImmediateResultParent; S.runProjectTestFiles = __split_t.runProjectTestFiles; }
// --- Frozen real-process greeting cases migrated out of the unit tier.
// These spawn the real tools/with-test-slots.js CLI (and, for the nested Git case, real
// node --test children and a real git fixture) against private --slot-dir worlds.

{ const __split_t = require('node:child_process'); S.spawn = __split_t.spawn; S.spawnSync = __split_t.spawnSync; }
{ const __split_t = require('../../../tools/wait-for'); S.waitFor = __split_t.waitFor; S.hangGuardMsFor = __split_t.hangGuardMsFor; }
{ const __split_t = require('../../../tools/test-slot-broker'); S.HostSlotBroker = __split_t.HostSlotBroker; S.isAdmissionError = __split_t.isAdmissionError; S.ADMISSION_EXIT_CODE = __split_t.ADMISSION_EXIT_CODE; S.resolveExclusiveToken = __split_t.resolveExclusiveToken; }
// CRITICAL (via tools/git-test-env.js): a git subprocess spawned with no
// explicit env inherits ambient GIT_DIR/GIT_WORK_TREE and can operate on the REAL gitdir
// instead of this fixture. Every git spawn in this file goes through sanitizedGitEnv().
{ const __split_t = require('../../../tools/git-test-env'); S.sanitizedGitEnv = __split_t.sanitizedGitEnv; }

S.REPO_ROOT = path.resolve(S.__dirname, '..');
S.REPO_BIN_DIR = require('../../../packages/shared/repo-root').binDirName(S.__dirname);
S.BIN = path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'with-test-slots.js');

// The child terminal-join scaffolding (joinChild, with its exit/close/error handling) now lives in
// the shared browser-wrapper-diagnostics helper, beside the stderr capture and readiness predicate
// that operate on the same join object.
{ const __split_t = require('../../../tests/helpers/browser-wrapper-diagnostics'); S.joinChild = __split_t.joinChild; S.createWorktree = __split_t.createWorktree; }

{ const __split_t = require('../../../tools/test-slot-delegation'); S.DESCRIPTOR_ENV = __split_t.DESCRIPTOR_ENV; S.encodeDescriptor = __split_t.encodeDescriptor; S.decodeDescriptor = __split_t.decodeDescriptor; S.markerPath = __split_t.markerPath; S.DelegatedSlotBroker = __split_t.DelegatedSlotBroker; S.VERSION = __split_t.VERSION; }
// The wrapper's own name for the parent-registry variable it strips; taken from its owner module.
// The SAME exported supervision manager production's own default seam uses. The native wrapper
// controls below inject it through startWrapper's existing spawnDetached seam -- no new
// production seam, no new export and no alternate supervision manager.
{ const __split_t = require('../../../tools/test-process-launcher.js'); S.PARENT_PROCESS_REGISTRY_ENV = __split_t.PARENT_PROCESS_REGISTRY_ENV; S.TestProcessLauncher = __split_t.TestProcessLauncher; S.parseBundleMembers = __split_t.parseBundleMembers; S.spawnDetachedWithSignalForwarding = __split_t.spawnDetachedWithSignalForwarding; }
{ const __split_t = require('../../../tools/with-test-slots.js'); S.main = __split_t.main; }
// The reviewed pure guard seam (unit-test scaffolding, injected EXPLICITLY -- never a production
// default). It is required directly rather than through tests/with-test-slots.test.js, which would
// register that whole file's tests here.
{ const __split_t = require('../../../tests/helpers/logical-mutation-guard.js'); S.createPureLogicalMutationGuard = __split_t.createPureLogicalMutationGuard; }
// TEST-ONLY native control carrier: the owned
// extra-stdio pipes replace the fixtures' macOS-unreliable `fs.watch` notification channel. No
// production module, seam, port, dependency or global manager is involved.
{ const __split_t = require('../../../tests/helpers/native-control-pipes'); S.CONTROL_MARKER = __split_t.CONTROL_MARKER; S.FRAME_BUFFER_LIMIT = __split_t.FRAME_BUFFER_LIMIT; S.controlSource = __split_t.controlSource; S.createNativeControlSession = __split_t.createNativeControlSession; }
{ const __split_t = require('../../../tools/test-broker-context'); S.resolveBrokerContext = __split_t.resolveBrokerContext; S.contextEnv = __split_t.contextEnv; }
S.infraRows = (storePath) => killedBundle.storeRows(storePath).filter((row) => row.cause === 'infra');
S.flakeRows = (storePath) => killedBundle.storeRows(storePath).filter((row) => row.cause !== 'infra');

test('adapter uses an inherited nested reservation without reacquiring a host slot', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-inherited-reservation-'));
  // The previous literal was a synthetic POSITIVE `version: 1` descriptor,
  // which the shared decoder refuses outright (`unusableDescriptor`) and which therefore never ran.
  // The authority is now the explicit current V2 shape: a real synthetic identity, the per-slot
  // memory it really covers, and the literal numeric V2 stamp on the on-disk owner.json record --
  // a deliberately fabricated fixture, never a manually stamped HostSlotBroker grant.
  const world = killedBundle.wrapperWorld(root, { slots: [0], memoryBytes: 512 * 1024 * 1024 });
  const slotDir = world.dir;
  const identity = world.record;
  const descriptor = world.descriptor;
  const project = path.join(root, 'proj');
  const paths = gateProducer.adapterPaths(root);
  const factoryCalls = [];
  const closeFacts = [];
  const factoryEntries = [];
  // This case keeps its ORIGINAL coverage -- a REAL native Node workload child -- through the
  // EXISTING `spawnImpl` seam. Every child is observed with the file's own observeChild() the moment
  // it exists, so its real exit code and real stdio close are facts this case asserts, not inferences.
  const observations = [];
  const nativeFactory = {
    spawnImpl: (command, args, options) => {
      const child = S.spawn(command, args, options);
      observations.push(pwaitFor.observeChild(child));
      return child;
    },
    openChildren: () => S.openChildCount(observations),
    async joinAll() { await Promise.all(observations.map((observation) => observation.close)); },
    drain() { /* the tiny real test self-exits; this fixture never signals it ad hoc */ },
  };
  // This legacy NATIVE-positive case keeps production's own guard backend, EXPLICITLY, in BOTH the
  // loader's fallback capture and the factory: no pure seam is injected here.
  const { runProjectTestFiles, entries: captures } = gateProducer.loadAdapterWithCapturedOwner({ nativeGuard: true });
  const worlds = [];
  let started = null;
  let owner = null;
  try {
    fs.mkdirSync(project, { recursive: true });
    killedBundle.writeBundleFixtureProject(project);
    fs.writeFileSync(path.join(project, 'tests', 'pass.test.js'), "require('node:test')('pass', () => {});\n");
    started = gateProducer.startAdapterRun(runProjectTestFiles, {
      project: 'ctm', projectRoot: project, repoRoot: project, files: ['tests/pass.test.js'], concurrency: 1,
      attempts: 1, noCache: true,
      runRoot: paths.runRoot, resultPath: paths.resultPath, timingsPath: paths.timingsPath,
      flakyLedgerPath: paths.flakyLedgerPath, streaksPath: paths.streaksPath,
      groupConfigPath: paths.groupConfigPath, quarantinePath: paths.quarantinePath,
      tree: 'a'.repeat(40), quiet: true,
      baseEnv: gateProducer.adapterBaseEnv({ reservation: S.encodeDescriptor(descriptor), brokerDir: paths.brokerDir }),
      createDelegatedBroker: (options) => {
        factoryCalls.push(options);
        owner = new S.DelegatedSlotBroker(options);
        const entry = {
          owner,
          releases: [],
          real: {
            retryFailedBorrows: owner.retryFailedBorrows.bind(owner),
            close: owner.close.bind(owner),
            snapshotRecovery: owner.snapshotRecovery.bind(owner),
          },
        };
        factoryEntries.push(entry);
        // ADDITIVE observation only: every call the PRODUCTION finalizer makes is recorded with the
        // number of REAL children whose own close has not been observed yet, and the real method runs.
        const recordedClose = entry.real.close;
        owner.close = (...args) => { closeFacts.push(nativeFactory.openChildren()); return recordedClose(...args); };
        const realAcquire = entry.real.acquire = owner.acquire.bind(owner);
        owner.acquire = async (...args) => {
          const grant = await realAcquire(...args);
          if (typeof grant?.release === 'function' && !entry.releases.includes(grant.release)) entry.releases.push(grant.release);
          return grant;
        };
        return owner;
      },
      spawnImpl: nativeFactory.spawnImpl,
    });
    worlds.push({ dir: root, run: started.run, factory: nativeFactory, entries: () => gateProducer.adapterEntryRecords({ entries: factoryEntries, captures }) });
    const receipt = await started.run;
    assert.equal(receipt.exitCode, 0);
    assert.deepEqual(receipt.result.tests[0].attempts[0].resources.reservation, { ...identity.resource, reservationCoverage: descriptor.reservationCoverage });
    assert.equal(factoryCalls.length, 1, 'exactly ONE inherited owner is constructed through the factory seam');
    assert.equal(factoryEntries.length, 1, 'the factory really returned the owner this run used');
    assert.equal(factoryCalls[0].descriptor.root.slots.length, 1, 'the factory is handed the inherited authority itself');
    assert.deepEqual(captures, [], 'no fallback owner was constructed in the native-positive path');
    // Real native workload facts: exactly one child, a real exit 0 and a real stdio close.
    assert.equal(observations.length, 1, 'exactly ONE real Node workload child was spawned');
    assert.equal(observations[0].exited, true, 'the real child really exited');
    assert.equal(observations[0].exitCode, 0, 'with a real exit code 0');
    assert.equal(observations[0].closed, true, 'and its real stdio close was observed');
    assert.equal(observations[0].error, null, 'and it never reported a spawn error');
    // No host reacquisition: the delegated owner is the only owner, so nothing was ever published as
    // a numbered root claim of its own.
    assert.deepEqual(fs.readdirSync(slotDir).filter((entry) => /^\d+$/.test(entry)), ['0'], 'the only physical claim is the inherited one');
    assert.equal(fs.existsSync(path.join(slotDir, 'delegations', `${process.pid}-${identity.delegationNonce}`, '0')), false, 'logical loan is released after the child exits');
    // The PRODUCTION finalizer closes the owner exactly once, and only AFTER the real child's own close:
    // the fixture never substitutes its own close for missing wiring (its own close is teardown only).
    assert.equal(closeFacts.length, 1, 'the production finalizer closed the retained owner exactly once');
    assert.equal(closeFacts[0], 0, 'and the real child was already closed at that moment');
  } finally {
    await gateProducer.cleanupAdapterWorlds(root, worlds);
  }
});
test('adapter root runner inherits the registered broker tenant and directory into fixture children', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-root-context-'));
  const slots = path.join(root, 'slots');
  const seen = path.join(root, 'seen.json');
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests', 'context.test.js'), `const fs = require('node:fs');
require('node:test')('context', () => fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ dir: process.env.CTM_TEST_BROKER_DIR, context: process.env.CTM_TEST_BROKER_CONTEXT })));
`);
  try {
    const outer = S.resolveBrokerContext({ cwd: root, env: {}, brokerDir: slots, owner: { pid: process.pid, ppid: process.ppid } });
    const receipt = await S.runProjectTestFiles({ project: 'root', projectRoot: root, repoRoot: root, files: ['tests/context.test.js'], concurrency: 1, attempts: 1, runRoot: path.join(root, 'run'), resultPath: path.join(root, 'result.json'), timingsPath: path.join(root, 'timings.json'), tree: 'a'.repeat(40), baseEnv: { PATH: process.env.PATH, ...S.contextEnv(outer) }, quiet: true });
    assert.equal(receipt.exitCode, 0);
    const child = JSON.parse(fs.readFileSync(seen, 'utf8'));
    assert.equal(child.dir, slots);
    assert.equal(JSON.parse(child.context).tenantId, outer.tenantId);
    assert.ok(fs.existsSync(path.join(slots, 'contexts', `${outer.runId}.json`)));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// --- The tenant plan a runner publishes to the host broker is
// the PLAN's logical file count -- every bundle member plus every single -- never the physical
// process count (one per bundle). The adapter builds its OWN HostSlotBroker, so the calls are
// observed on the PROTOTYPE with t.mock.method: each spy calls the ORIGINAL method with the
// actual `this` and arguments, returns its verbatim result, and only then reads the committed
// admission queue of this private broker dir through the PRODUCTION reader (readQueue), which
// unwraps its opaque `{brokerRecordVersion, kind, record}` on-disk envelope (tools/test-admission-queue.js:113,
// codec tools/test-broker-context.js:32). No production seam, option, factory or export is added
// for the test, and no fs is injected: the broker's own filesystem publication is real.
{ const __split_t = require('../../../tools/test-admission-queue'); S.readQueue = __split_t.readQueue; }

test('a 32-member bundle plus one single registers 33 logical files and completes 33 units', async (st) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-d10-logical-plan-')));
  const project = path.join(root, 'proj');
  const paths = gateProducer.adapterPaths(root);
  killedBundle.writeBundleFixtureProject(project);
  const memberFiles = Array.from({ length: 32 }, (_, index) => `tests/member${String(index).padStart(2, '0')}.test.js`);
  const singleFile = 'tests/single.test.js';
  for (const rel of [...memberFiles, singleFile]) {
    fs.writeFileSync(path.join(project, rel), "require('node:test')('fixture member passes', () => {});\n");
  }
  // 32 bundle members + 1 single, straight from the fixture this test built -- never from a run's
  // observed output. The registration publishes 33; each of the 33 logical rows consumes one unit,
  // so the committed plan counts 32, 31, ... 1 and clears only on the final row.
  const logicalFiles = memberFiles.length + 1;
  const expectedCompletionStates = Array.from({ length: logicalFiles - 1 }, (_, index) => logicalFiles - 1 - index).concat(null);
  const children = gateProducer.makeControlledChildFactory({
    resultFor: (label) => ({ code: 0, tap: label.includes('bundle-entry.js') ? killedBundle.d10BundleTap(memberFiles) : S.CLEAN_TAP }),
  });
  const calls = killedBundle.observeTenantPlanCalls(st, paths.brokerDir);
  try {
    const receipt = await S.runProjectTestFiles(killedBundle.d10RunOptions({
      project,
      paths,
      files: [
        { bundle: { id: 'd10-logical-plan', files: memberFiles }, resources: ['pure'] },
        singleFile,
      ],
      spawnImpl: children.spawnImpl,
    }));
    assert.equal(receipt.exitCode, 0, 'the controlled fixture run itself is clean');
    assert.equal(receipt.result.verdict, 'PASS');
    // The rows the adapter really completed: one per logical file, 32 bundle members + 1 single.
    assert.deepEqual(receipt.result.tests.map((row) => row.file).sort(), [...memberFiles, singleFile].sort());
    assert.ok(receipt.result.tests.every((row) => row.verdict === 'PASS'));
    assert.deepEqual(receipt.result.flaky, []);
    assert.deepEqual(receipt.result.starved, []);
    // Simulated launch calls (controlled children, not physical execution): ONE bundle launch
    // carries the 32 members, plus the one single.
    assert.equal(children.facts.labels.filter((label) => label.includes('bundle-entry.js')).length, 1, 'the 32 members are carried by ONE bundle launch');
    assert.equal(children.facts.labels.filter((label) => !label.includes('bundle-entry.js')).length, 1);

    // The tenant-plan calls the adapter really made on the real broker of this private dir.
    const registrations = calls.filter((call) => call.kind === 'register');
    const completions = calls.filter((call) => call.kind === 'complete');
    assert.equal(registrations.length, 1, 'exactly one registration for this run');
    assert.equal(registrations[0].result, true, 'the uncontended private registration succeeded');
    assert.equal(registrations[0].remainingFiles, logicalFiles, 'registerTenantPlan is handed the PLAN count (32 members + 1 single), not the 2 physical file specs');
    assert.equal(registrations[0].remaining, logicalFiles, 'the committed private queue publishes exactly what was registered');
    assert.equal(completions.length, logicalFiles, 'exactly one completion per logical file row -- no more, no fewer, and no collapsed repeats');
    assert.deepEqual(completions.map((call) => call.unitCount), Array.from({ length: logicalFiles }, () => 1), 'every completion still consumes exactly one unit');
    assert.deepEqual(completions.map((call) => call.result), Array.from({ length: logicalFiles }, () => true), 'every completion found the registered plan');
    assert.deepEqual(completions.map((call) => call.remaining), expectedCompletionStates, 'the committed plan counts 32..1 and clears only on the final logical row');
    assert.ok(completions.slice(0, -1).every((call) => call.remaining >= 1), 'the count stays positive until the final logical row');
  } finally {
    children.drain();
    await children.joinAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a pure single registers one logical file and completes exactly one unit (positive control)', async (st) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-d10-logical-plan-single-')));
  const project = path.join(root, 'proj');
  const paths = gateProducer.adapterPaths(root);
  killedBundle.writeBundleFixtureProject(project);
  const singleFile = 'tests/single.test.js';
  fs.writeFileSync(path.join(project, singleFile), "require('node:test')('fixture single passes', () => {});\n");
  // One logical file, one unit: plan and physical launch count agree here, so this control stays
  // consistent both before and after the count repair.
  const children = gateProducer.makeControlledChildFactory();
  const calls = killedBundle.observeTenantPlanCalls(st, paths.brokerDir);
  try {
    const receipt = await S.runProjectTestFiles(killedBundle.d10RunOptions({ project, paths, files: [singleFile], spawnImpl: children.spawnImpl }));
    assert.equal(receipt.exitCode, 0);
    assert.equal(receipt.result.verdict, 'PASS');
    assert.deepEqual(receipt.result.tests.map((row) => row.file), [singleFile]);
    assert.equal(children.facts.labels.length, 1, 'one simulated single launch');

    const registrations = calls.filter((call) => call.kind === 'register');
    const completions = calls.filter((call) => call.kind === 'complete');
    assert.equal(registrations.length, 1);
    assert.equal(registrations[0].result, true);
    assert.equal(registrations[0].remainingFiles, 1, 'one logical single registers one file');
    assert.equal(registrations[0].remaining, 1);
    assert.equal(completions.length, 1);
    assert.equal(completions[0].unitCount, 1);
    assert.equal(completions[0].result, true);
    assert.equal(completions[0].remaining, null, 'the one logical row consumes the plan and clears it');
  } finally {
    children.drain();
    await children.joinAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('root adapter runs a failure once and returns a nonzero exit without retrying', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-root-attempts-'));
  const marker = path.join(root, 'attempts');
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests', 'fail.test.js'), `const fs = require('node:fs');
const marker = ${JSON.stringify(marker)};
let count = 0; try { count = Number(fs.readFileSync(marker, 'utf8')); } catch {}
fs.writeFileSync(marker, String(count + 1));
require('node:test')('fails', () => { throw new Error('root failure'); });
`);
  try {
    const receipt = await S.runProjectTestFiles({ noBroker: true, project: 'root', projectRoot: root, repoRoot: root, files: ['tests/fail.test.js'], concurrency: 1, attempts: 1, runRoot: path.join(root, 'run'), resultPath: path.join(root, 'result.json'), timingsPath: path.join(root, 'timings.json'), tree: 'a'.repeat(40), baseEnv: { PATH: process.env.PATH }, quiet: true });
    assert.equal(receipt.exitCode, 1);
    assert.equal(fs.readFileSync(marker, 'utf8'), '1');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('adapter integration writes timings, strict result JSON, and terminal resources', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-runner-adapter-'));
  const runRoot = path.join(root, 'run');
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'pass.test.js'), [
    "const test = require('node:test');",
    "test('passes', () => {});",
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
  const resultPath = path.join(root, 'result.json');
  const timingsPath = path.join(root, 'timings.json');
  try {
    const receipt = await S.runProjectTestFiles({
      noBroker: true, // never join the real host-wide slot directory from a meta-test
      project: 'ctm',
      projectRoot: root,
      repoRoot: root,
      files: ['tests/pass.test.js'],
      concurrency: 2,
      runRoot,
      resultPath,
      timingsPath,
      tree: 'a'.repeat(40),
      baseEnv: { PATH: process.env.PATH, SHOULD_NOT_LEAK: 'secret' },
      quiet: true,
    });
    assert.equal(receipt.exitCode, 0);
    assert.equal(receipt.result.verdict, 'PASS');
    assert.equal(receipt.result.resources.scheduler.active.length, 0);
    assert.equal(JSON.parse(fs.readFileSync(resultPath, 'utf8')).verdict, 'PASS');
    assert.equal(receipt.resultPath, resultPath, 'ordinary non-symlink result paths remain unchanged');
    assert.ok(JSON.parse(fs.readFileSync(timingsPath, 'utf8'))['tests/pass.test.js'].durationMs >= 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('adapter canonicalizes only a symlinked immediate result parent so receipts survive a deleted staged tree', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'test-runner-adapter-staged-results-')));
  const staged = path.join(root, 'staged');
  const durable = path.join(root, 'durable-results');
  const testsDir = path.join(staged, 'tests');
  const linkedResults = path.join(testsDir, '.results');
  const requestedResult = path.join(linkedResults, 'receipt.json');
  try {
    fs.mkdirSync(testsDir, { recursive: true });
    fs.mkdirSync(durable, { recursive: true });
    fs.symlinkSync(durable, linkedResults);
    fs.writeFileSync(path.join(testsDir, 'pass.test.js'), "require('node:test')('passes', () => {});\n");
    fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
    fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
    const receipt = await S.runProjectTestFiles({
      noBroker: true, project: 'ctm', projectRoot: staged, repoRoot: staged,
      files: ['tests/pass.test.js'], concurrency: 1, runRoot: path.join(staged, 'run'),
      resultPath: requestedResult, timingsPath: path.join(staged, 'timings.json'),
      tree: 'a'.repeat(40), baseEnv: { PATH: process.env.PATH }, quiet: true,
    });
    const outputPath = receipt.result.tests[0].attempts[0].outputPath;
    fs.rmSync(staged, { recursive: true, force: true });
    assert.equal(JSON.parse(fs.readFileSync(receipt.resultPath, 'utf8')).verdict, 'PASS');
    assert.ok(fs.existsSync(outputPath), 'full child output remains readable after staged-tree cleanup');
    assert.equal(receipt.resultPath, path.join(durable, 'receipt.json'));
    assert.ok(outputPath.startsWith(durable + path.sep), 'per-attempt output follows the canonical receipt parent');
    assert.equal(S.canonicalizeImmediateResultParent(path.join(root, 'plain', 'receipt.json')), path.join(root, 'plain', 'receipt.json'));
    const dangling = path.join(root, 'dangling-results');
    fs.symlinkSync(path.join(root, 'missing-results'), dangling);
    assert.throws(() => S.canonicalizeImmediateResultParent(path.join(dangling, 'receipt.json')), { code: 'ENOENT' });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('explicit external project result: ctm writes its receipt under an external 0700 parent and keeps raw bytes after the source checkout is removed', async (t) => {
  await killedBundle.explicitExternalProjectResult(t, 'ctm');
});
test('explicit external project result: memda writes its receipt under an external 0700 parent and keeps raw bytes after the source checkout is removed', async (t) => {
  await killedBundle.explicitExternalProjectResult(t, 'memda');
});
test('a numeric fileTimeoutMs option still works (back-compat)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-runner-adapter-numeric-timeout-'));
  const runRoot = path.join(root, 'run');
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'pass.test.js'), [
    "const test = require('node:test');",
    "test('passes', () => {});",
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
  const resultPath = path.join(root, 'result.json');
  const timingsPath = path.join(root, 'timings.json');
  try {
    const receipt = await S.runProjectTestFiles({
      noBroker: true, // never join the real host-wide slot directory from a meta-test
      project: 'ctm',
      projectRoot: root,
      repoRoot: root,
      files: ['tests/pass.test.js'],
      concurrency: 1,
      runRoot,
      resultPath,
      timingsPath,
      tree: 'a'.repeat(40),
      baseEnv: { PATH: process.env.PATH },
      fileTimeoutMs: 600_000, // the number itself is the subject; above every hang guard so a loaded pass never times out
      quiet: true,
    });
    assert.equal(receipt.exitCode, 0);
    assert.equal(receipt.result.tests[0].attempts[0].fileTimeoutMs, 600_000);
    assert.equal(receipt.result.tests[0].attempts[0].processTimeoutMs, 600_250);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('timings file prunes keys for files that no longer exist on write', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-runner-adapter-prune-'));
  const runRoot = path.join(root, 'run');
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'pass.test.js'), [
    "const test = require('node:test');",
    "test('passes', () => {});",
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
  const resultPath = path.join(root, 'result.json');
  const timingsPath = path.join(root, 'timings.json');
  // Stale key points at a file that does not exist under projectRoot; the
  // surviving key points at a file that does. Only the stale one should be
  // dropped by the prune-on-write in tools/test-runner-adapter.js.
  fs.writeFileSync(timingsPath, JSON.stringify({
    'tests/deleted-long-ago.test.js': { durationMs: 123, finishedAt: '2020-01-01T00:00:00.000Z' },
    'tests/test-groups.json': { durationMs: 5, finishedAt: '2020-01-01T00:00:00.000Z' },
  }));
  try {
    await S.runProjectTestFiles({
      noBroker: true, // never join the real host-wide slot directory from a meta-test
      project: 'ctm',
      projectRoot: root,
      repoRoot: root,
      files: ['tests/pass.test.js'],
      concurrency: 2,
      runRoot,
      resultPath,
      timingsPath,
      tree: 'a'.repeat(40),
      baseEnv: { PATH: process.env.PATH },
      quiet: true,
    });
    const timings = JSON.parse(fs.readFileSync(timingsPath, 'utf8'));
    assert.equal(Object.hasOwn(timings, 'tests/deleted-long-ago.test.js'), false);
    assert.ok(Object.hasOwn(timings, 'tests/test-groups.json'));
    assert.ok(Object.hasOwn(timings, 'tests/pass.test.js'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
// One always-printed line naming the effective limits actually in force.
test('adapter prints the [adapter] concurrency/limits line', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-runner-adapter-print-'));
  const runRoot = path.join(root, 'run');
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'pass.test.js'), [
    "const test = require('node:test');",
    "test('passes', () => {});",
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
  const originalWrite = process.stdout.write;
  let captured = '';
  process.stdout.write = (chunk, ...rest) => {
    captured += chunk;
    return originalWrite.call(process.stdout, chunk, ...rest);
  };
  try {
    await S.runProjectTestFiles({
      noBroker: true, // never join the real host-wide slot directory from a meta-test
      project: 'ctm',
      projectRoot: root,
      repoRoot: root,
      files: ['tests/pass.test.js'],
      concurrency: 4,
      runRoot,
      resultPath: path.join(root, 'result.json'),
      timingsPath: path.join(root, 'timings.json'),
      tree: 'a'.repeat(40),
      baseEnv: { PATH: process.env.PATH },
      quiet: true,
    });
  } finally {
    process.stdout.write = originalWrite;
    fs.rmSync(root, { recursive: true, force: true });
  }
  assert.match(captured, /\[adapter\] concurrency=4 limits filesystem=\d+ local-server=\d+ fixed-port=\d+ platform-service=exclusive/);
});
// A file that fails attempt 1 then passes attempt 2 produces a FLAKY
// ledger row carrying concurrency/failureText (normalised)/tier/hostLoad1m; a file
// whose attempt 1 output the parser cannot attribute at all (corrupted TAP: no
// plan line) must instead write a harness store row, force the file's verdict to
// FAIL, exit non-zero, and write NO flaky row.
test('FLAKY ledger carries concurrency/failureText/tier/hostLoad1m; corrupted TAP goes to the harness ledger, not the flaky one', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-runner-adapter-flaky-'));
  const runRoot = path.join(root, 'run');
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });

  const marker = path.join(root, 'invocations.txt');
  fs.writeFileSync(path.join(testsDir, 'flaky.test.js'), `
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const markerFile = ${JSON.stringify(marker)};
let count = 0;
try { count = Number(fs.readFileSync(markerFile, 'utf8')); } catch {}
count += 1;
fs.writeFileSync(markerFile, String(count));
test('fails first attempt, passes after', () => {
  assert.ok(count > 1, 'invocation ' + count + ' at ' + markerFile);
});
`);

  // Under `node --test <file>` the runner parent always emits well-formed TAP for
  // the file, so unattributable output only arises when the PARENT dies without a
  // plan (crash, OOM, external signal). This fixture kills its parent runner with
  // SIGKILL on the first invocation and passes cleanly on retry: attempt 1 has no
  // plan and did not time out → harness row (no-plan) + FAIL, never FLAKY.
  // (A TIMED-OUT first attempt is the other case and IS recorded as FLAKY with
  // concurrency/load -- see the timeout test below.)
  const corruptedMarker = path.join(root, 'corrupted-invocations.txt');
  fs.writeFileSync(path.join(testsDir, 'corrupted.test.js'), `
'use strict';
const fs = require('node:fs');
const markerFile = ${JSON.stringify(corruptedMarker)};
let count = 0;
try { count = Number(fs.readFileSync(markerFile, 'utf8')); } catch {}
count += 1;
fs.writeFileSync(markerFile, String(count));
if (count === 1) {
  process.kill(process.ppid, 'SIGKILL'); // the runner parent dies mid-run: no TAP plan
  setTimeout(() => process.exit(1), 2000);
}
const test = require('node:test');
test('resolves on retry', () => {});
`);

  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
  const flakyLedgerPath = path.join(root, 'flaky-ledger.jsonl');
  try {
    const receipt = await S.runProjectTestFiles({
      noBroker: true, // never join the real host-wide slot directory from a meta-test
      project: 'ctm',
      projectRoot: root,
      repoRoot: root,
      files: ['tests/flaky.test.js', 'tests/corrupted.test.js'],
      concurrency: 2,
      attempts: 2,
      runRoot,
      resultPath: path.join(root, 'result.json'),
      timingsPath: path.join(root, 'timings.json'),
      flakyLedgerPath,
      tree: 'a'.repeat(40),
      baseEnv: { PATH: process.env.PATH },
      quiet: true,
    });

    // The corrupted file must fail the overall run.
    assert.equal(receipt.exitCode, 1);
    const corruptedRow = receipt.result.tests.find((row) => row.file === 'tests/corrupted.test.js');
    assert.equal(corruptedRow.verdict, 'FAIL');

    const flakyLines = S.flakeRows(flakyLedgerPath);
    assert.equal(flakyLines.length, 1, JSON.stringify(flakyLines, null, 1));
    const [flakyRow] = flakyLines;
    assert.equal(flakyRow.file, 'tests/flaky.test.js');
    assert.equal(typeof flakyRow.concurrency, 'number');
    assert.ok(flakyRow.failureText.includes('<tmp>'), flakyRow.failureText);
    assert.ok(!flakyRow.failureText.includes(root), flakyRow.failureText);
    assert.match(flakyRow.failureText, /invocation N at <tmp>/);
    assert.equal(flakyRow.tier, 'unit');
    assert.equal(typeof flakyRow.hostLoad1m, 'number');
    // No flaky row was written for the corrupted file.
    assert.ok(!flakyLines.some((row) => row.file === 'tests/corrupted.test.js'));

    const harnessLines = S.infraRows(flakyLedgerPath);
    assert.equal(harnessLines.length, 1, JSON.stringify(harnessLines));
    assert.equal(harnessLines[0].file, 'tests/corrupted.test.js');
    assert.equal(harnessLines[0].kind, 'no-plan');
    assert.equal(harnessLines[0].tree, 'a'.repeat(40));
    assert.equal(typeof harnessLines[0].worktree, 'string');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
// A run in a worktree and a run in a pre-commit
// snapshot (tests/.results symlinked back to the invoking checkout) append to the
// SAME machine-level store, stamped with the REAL checkout's name, and write
// nothing under the project tree's tests/.deflake.
test('runs in two roots (one a snapshot linking tests/.results to its checkout) append to one store and leave the tree clean', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-shared-store-'));
  const cacheDir = path.join(base, 'cache');
  const realCheckout = path.join(base, 'real-checkout');
  const makeRoot = (name) => {
    const root = path.join(base, name);
    const testsDir = path.join(root, 'tests');
    fs.mkdirSync(testsDir, { recursive: true });
    const marker = path.join(root, 'invocations.txt');
    // A distinct test name per root: the shared store would otherwise count the
    // second root's flake as a recurrence of the first's and FAIL it.
    fs.writeFileSync(path.join(testsDir, 'flaky.test.js'), `
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
let count = 0;
try { count = Number(fs.readFileSync(${JSON.stringify(marker)}, 'utf8')); } catch {}
fs.writeFileSync(${JSON.stringify(marker)}, String(count + 1));
test(${JSON.stringify('fails once in ' + name)}, () => { assert.ok(count > 0, 'first invocation'); });
`);
    fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
    fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
    return root;
  };
  const run = (root) => S.runProjectTestFiles({
    noBroker: true,
    project: 'ctm', projectRoot: root, repoRoot: root, files: ['tests/flaky.test.js'], concurrency: 1, attempts: 2,
    runRoot: path.join(root, 'run'), resultPath: path.join(root, 'result.json'), timingsPath: path.join(root, 'timings.json'),
    tree: 'a'.repeat(40), quiet: true,
    baseEnv: { PATH: process.env.PATH, XDG_CACHE_HOME: cacheDir },
  });
  try {
    const worktreeRoot = makeRoot('a-worktree');
    const snapshotRoot = makeRoot('b-snapshot');
    fs.mkdirSync(path.join(realCheckout, 'tests', '.results'), { recursive: true });
    fs.symlinkSync(path.join(realCheckout, 'tests', '.results'), path.join(snapshotRoot, 'tests', '.results'));

    for (const root of [worktreeRoot, snapshotRoot]) {
      const receipt = await run(root);
      assert.equal(receipt.result.verdict, 'FLAKY', root);
    }

    const storePath = path.join(cacheDir, 'ctm-memda-test-results', 'flake-events.jsonl');
    const rows = killedBundle.storeRows(storePath);
    assert.equal(rows.length, 2, 'both runs appended to the one store');
    assert.deepEqual(rows.map((row) => row.worktree).sort(), ['a-worktree', 'real-checkout']);
    for (const row of rows) {
      assert.equal(row.tree, 'a'.repeat(40));
      assert.equal(row.cause, 'assertion');
      assert.equal(row.disposition, null, 'no persisted plan was given');
    }
    for (const root of [worktreeRoot, snapshotRoot]) {
      assert.equal(fs.existsSync(path.join(root, 'tests', '.deflake')), false, 'nothing is written under the tracked tree');
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
test('a first attempt killed at the file timeout that passes on retry is FLAKY (load evidence), not a harness failure', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-timeout-flaky-'));
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const marker = path.join(root, 'spin-invocations.txt');
  const pidFile = path.join(root, 'spin-pid.txt');
  fs.writeFileSync(path.join(testsDir, 'spin.test.js'), `
'use strict';
const fs = require('node:fs');
const markerFile = ${JSON.stringify(marker)};
fs.writeFileSync(${JSON.stringify(pidFile)}, process.pid + ' ' + process.ppid);
let count = 0;
try { count = Number(fs.readFileSync(markerFile, 'utf8')); } catch {}
count += 1;
fs.writeFileSync(markerFile, String(count));
if (count === 1) { while (true) {} }
require('node:test')('passes on retry', () => {});
`);
  // This test is about the NON-starved timeout-then-pass path.
  // A real spinning child under a loaded host can genuinely receive < 25 % of
  // its 1.5 s budget, which is correctly attributed as `starved` -> PASS. The ps
  // sample is therefore injected: the test file publishes its pid and ppid (the
  // launcher's child is the detached `node --test` group leader, whose fork runs
  // the file -- so the group id is the ppid; a direct run would make it the pid)
  // and the fake table gives BOTH candidate groups an hour of CPU.
  const execFileImpl = (file, args, options, callback) => {
    let pids = ['0', '0'];
    try { pids = fs.readFileSync(pidFile, 'utf8').trim().split(' '); } catch { /* expected: child not started yet -> no row -> cpu 0, only before any kill can fire */ }
    const rows = pids.map((pid) => `${pid} 1 ${pid} 1:00:00.00 spin`).join('\n');
    setImmediate(() => callback(null, `PID  PPID PGID TIME     COMMAND\n${rows}\n`));
    return { on: () => {} };
  };
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
  const flakyLedgerPath = path.join(root, 'flaky-ledger.jsonl');
  try {
    const receipt = await S.runProjectTestFiles({
      noBroker: true, // never join the real host-wide slot directory from a meta-test
      project: 'ctm', projectRoot: root, repoRoot: root, files: ['tests/spin.test.js'], concurrency: 1, attempts: 2,
      runRoot, resultPath: path.join(root, 'result.json'), timingsPath: path.join(root, 'timings.json'),
      // The kill at the file timeout is the subject. One-sided for the first attempt (it spins forever); the
      // trivial retry runs under the same budget, so it is 10 s, not the 1.5 s that a loaded host's node startup outran.
      flakyLedgerPath, fileTimeoutMs: 10_000, tree: 'a'.repeat(40), baseEnv: { PATH: process.env.PATH }, quiet: true, /* timing-keep: the spinning first attempt never finishes; the retry has 10 s */
      execFileImpl,
      // Inject the idle sampler too, so this test never reads
      // the REAL host's idle level (nor pays its 500ms sample) -- and 8 idle cores
      // means the corroboration would refuse `starved` even if the CPU half
      // above ever read low under load.
      sampleIdleCoresImpl: async () => 8,
      loadavgImpl: () => [0, 0, 0], // The host load half of the starved test is injected too
    });
    assert.equal(receipt.exitCode, 0);
    const row = receipt.result.tests.find((r) => r.file === 'tests/spin.test.js');
    assert.equal(row.attempts[0].starved, false, 'the injected ps sample gives the child an hour of CPU -- never starved');
    assert.equal(row.verdict, 'FLAKY');
    const flakyLines = S.flakeRows(flakyLedgerPath);
    assert.equal(flakyLines.length, 1);
    assert.match(flakyLines[0].failureText, /killed after Nms \(timeout\)/);
    assert.equal(typeof flakyLines[0].concurrency, 'number');
    assert.deepEqual(S.infraRows(flakyLedgerPath), [], 'no harness row for a timeout');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('bundle run: a member FAIL reruns alone -> FLAKY row with bundle set', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-bundle-flaky-'));
  const testsDir = killedBundle.writeBundleFixtureProject(root);
  const marker = path.join(root, 'flaky-invocations.txt');
  fs.writeFileSync(path.join(testsDir, 'flaky.test.js'), `
'use strict';
const fs = require('node:fs');
const markerFile = ${JSON.stringify(marker)};
let count = 0;
try { count = Number(fs.readFileSync(markerFile, 'utf8')); } catch {}
count += 1;
fs.writeFileSync(markerFile, String(count));
const test = require('node:test');
test('fails once then passes', () => { if (count === 1) throw new Error('boom'); });
`);
  fs.writeFileSync(path.join(testsDir, 'pass.test.js'), "const test = require('node:test');\ntest('passes', () => {});\n");
  const runRoot = path.join(root, 'run');
  const flakyLedgerPath = path.join(root, 'flaky-ledger.jsonl');
  try {
    const files = [{
      bundle: { id: 'unit-bundle-0', files: ['tests/flaky.test.js', 'tests/pass.test.js'] },
      resources: ['pure'],
    }];
    const receipt = await S.runProjectTestFiles({
      noBroker: true, // never join the real host-wide slot directory from a meta-test
      project: 'ctm', projectRoot: root, repoRoot: root, files, concurrency: 1, attempts: 2,
      runRoot, resultPath: path.join(root, 'result.json'), timingsPath: path.join(root, 'timings.json'),
      flakyLedgerPath, tree: 'a'.repeat(40), baseEnv: { PATH: process.env.PATH }, quiet: true,
    });
    assert.equal(receipt.exitCode, 0);
    const flakyRow = receipt.result.tests.find((r) => r.file === 'tests/flaky.test.js');
    assert.equal(flakyRow.verdict, 'FLAKY');
    const passRow = receipt.result.tests.find((r) => r.file === 'tests/pass.test.js');
    assert.equal(passRow.verdict, 'PASS');
    assert.equal(passRow.attempts.length, 1);
    assert.equal(passRow.attempts[0].bundle, 'unit-bundle-0');
    const flakyLines = S.flakeRows(flakyLedgerPath);
    assert.equal(flakyLines.length, 1);
    assert.equal(flakyLines[0].bundle, 'unit-bundle-0');
    assert.deepEqual(S.infraRows(flakyLedgerPath), [], 'a genuine member flake is not a harness event');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('bundle run: a crashing member (process.exit at top level) runs the unfinished members as fresh singles and writes one bundle-no-plan harness row', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-bundle-crash-'));
  const flakyLedgerPath = path.join(root, 'flaky-ledger.jsonl');
  const testsDir = killedBundle.writeBundleFixtureProject(root);
  fs.writeFileSync(path.join(testsDir, 'crash.test.js'), [
    "const test = require('node:test');",
    "test('crash passes', () => {});",
    'process.exit(3);',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(testsDir, 'ok.test.js'), "const test = require('node:test');\ntest('ok passes', () => {});\n");
  const runRoot = path.join(root, 'run');
  try {
    const files = [{
      bundle: { id: 'unit-bundle-crash', files: ['tests/crash.test.js', 'tests/ok.test.js'] },
      resources: ['pure'],
    }];
    const receipt = await S.runProjectTestFiles({
      noBroker: true, // never join the real host-wide slot directory from a meta-test
      project: 'ctm', projectRoot: root, repoRoot: root, files, concurrency: 1, attempts: 2,
      runRoot, resultPath: path.join(root, 'result.json'), timingsPath: path.join(root, 'timings.json'),
      flakyLedgerPath, tree: 'a'.repeat(40), baseEnv: { PATH: process.env.PATH }, quiet: true,
    });
    // Neither member printed a depth-0 record (the crash happens at require time),
    // so both run as fresh singles: ok.test.js passes on its ONE attempt (it never
    // failed -- no FLAKY, no ledger row); crash.test.js genuinely fails both of its
    // attempts (process.exit kills the test before it can report) -> a real FAIL,
    // so the overall run fails on it.
    const okRow = receipt.result.tests.find((r) => r.file === 'tests/ok.test.js');
    assert.equal(okRow.verdict, 'PASS');
    assert.equal(okRow.attempts.length, 1, 'a member the bundle never reached is not a failed attempt');
    assert.equal(okRow.attempts[0].bundle, undefined, 'its single is a plain attempt 1, not a bundle-attributed synthetic');
    const crashRow = receipt.result.tests.find((r) => r.file === 'tests/crash.test.js');
    assert.equal(crashRow.verdict, 'FAIL');
    assert.equal(crashRow.attempts.length, 2);
    assert.equal(receipt.exitCode, 1);
    const harnessLines = S.infraRows(flakyLedgerPath);
    assert.equal(harnessLines.length, 1);
    assert.equal(harnessLines[0].kind, 'bundle-no-plan');
    assert.match(harnessLines[0].detail, /bundle=unit-bundle-crash files=2 completed=0 requeued=2/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});