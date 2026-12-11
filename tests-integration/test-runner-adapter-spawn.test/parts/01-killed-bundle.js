'use strict';
const S = require('../state');
const gateProducer = require('./04-gate-producer');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const CODE_GUARD_CLEANUP = 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLEANUP';



function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'with-test-slots-integration-'));
}

// A STANDALONE wrapper spawn that inherits the
// host $TMPDIR leaks one `root-node-test-wrapper-artifacts-*` root per run --
// 270 were observed on this host. The three standalone spawns in this file
// (nested-owned, fair-root, controller-probe) now pass TMPDIR=<their private root>/tmp
// instead; this helper proves the roots landed THERE -- at least one, so the
// redirect is demonstrably effective -- and that each carries the
// producer stamp with `gateInvocation:false` (these are never gate-bound).
function assertPrivateWrapperRoots(privateTmp, label) {
  const roots = fs.readdirSync(privateTmp).filter((name) => name.startsWith('root-node-test-wrapper-artifacts-'));
  assert.ok(roots.length >= 1, `${label}: the private TMPDIR took the wrapper artifact root(s), got ${JSON.stringify(fs.readdirSync(privateTmp))}`);
  for (const name of roots) {
    const stamp = JSON.parse(fs.readFileSync(path.join(privateTmp, name, 'producer.json'), 'utf8'));
    assert.equal(stamp.producer, 'with-test-slots', `${label}: ${name} is attributed`);
    assert.equal(stamp.receiptRootPolicy, 2, `${label}: ${name} records the receipt root policy`);
    assert.equal(stamp.gateInvocation, false, `${label}: ${name} is standalone, never gate-bound`);
  }
  return roots;
}

// Flaky, starved and harness events all land in ONE store file; harness rows
// carry cause 'infra'. These split it the way the old two-file layout did.
function storeRows(storePath) {
  return fs.existsSync(storePath)
    ? fs.readFileSync(storePath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
}

function writeBundleFixtureProject(root) {
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
  return testsDir;
}

// The pinned Node v25.2.1 bundle TAP layout: a member's nested `# Subtest:` block and its
// depth-1 `ok` line precede that member's OWN depth-0 suite rollup line, and the file-level
// footer follows the last member. These are controlled MOCK bytes fed to the real parser through
// this file's existing controlled-child seam -- a simulated launch, never proof that a physical
// process ran.
function d10BundleTap(memberFiles) {
  const lines = ['TAP version 13'];
  memberFiles.forEach((rel, index) => {
    lines.push(
      `# Subtest: ${rel}`,
      '    # Subtest: fixture member passes',
      '    ok 1 - fixture member passes',
      '      ---',
      "      type: 'test'",
      '      ...',
      '    1..1',
      `ok ${index + 1} - ${rel}`,
      '  ---',
      "  type: 'suite'",
      '  ...',
    );
  });
  lines.push(
    `1..${memberFiles.length}`,
    `# tests ${memberFiles.length}`,
    `# suites ${memberFiles.length}`,
    `# pass ${memberFiles.length}`,
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '# duration_ms 40.0',
    '',
  );
  return lines.join('\n');
}

// One tenant-plan call as the REAL broker really received it: the arguments the adapter passed,
// the method's own verbatim return value, and the plan state this private dir's queue committed
// immediately after that synchronous call returned (null = the tenant holds no plan at all).
function observeTenantPlanCalls(st, brokerDir) {
  const calls = [];
  const record = (kind, instance, args, result) => {
    if (path.resolve(instance?.dir || '') !== path.resolve(brokerDir)) return; // this private world only
    const plan = S.readQueue(brokerDir).tenants?.[instance.tenantId];
    calls.push({
      kind,
      remainingFiles: args[0]?.remainingFiles ?? null,
      unitCount: args[0]?.count ?? null,
      result,
      remaining: plan ? plan.remaining : null,
    });
  };
  const realRegister = S.HostSlotBroker.prototype.registerTenantPlan;
  const realComplete = S.HostSlotBroker.prototype.completeWorkUnit;
  st.mock.method(S.HostSlotBroker.prototype, 'registerTenantPlan', function (...args) {
    const result = realRegister.apply(this, args);
    record('register', this, args, result);
    return result;
  });
  st.mock.method(S.HostSlotBroker.prototype, 'completeWorkUnit', function (...args) {
    const result = realComplete.apply(this, args);
    record('complete', this, args, result);
    return result;
  });
  return calls;
}

// The adapter options both cases share: a private broker dir (its own context and queue),
// the normal tier-derived budgets (no deadline is part of this count contract) and a controlled
// simulated child per file spec.
function d10RunOptions({ project, paths, files, spawnImpl }) {
  return {
    project: 'ctm',
    projectRoot: project,
    repoRoot: project,
    files,
    concurrency: 1,
    attempts: 1,
    noCache: true,
    runRoot: paths.runRoot,
    resultPath: paths.resultPath,
    timingsPath: paths.timingsPath,
    flakyLedgerPath: paths.flakyLedgerPath,
    streaksPath: paths.streaksPath,
    groupConfigPath: paths.groupConfigPath,
    quarantinePath: paths.quarantinePath,
    brokerDir: paths.brokerDir,
    baseEnv: gateProducer.adapterBaseEnv({ brokerDir: paths.brokerDir }),
    tree: 'a'.repeat(40),
    quiet: true,
    spawnImpl,
  };
}
// Downstream control for the explicit evidence-root repair: the PRODUCTION env
// override (never a caller-supplied `resultPath`) must place this run's receipt in an
// EXTERNAL canonical 0700 directory outside the source checkout, with the per-attempt
// raw output directly beneath that parent. This proves the unchanged downstream public
// APIs already suffice for an external root; it is not a cache-hit or full
// input-authority claim about the production pipeline.
async function explicitExternalProjectResult(t, project) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `adapter-explicit-result-${project}-`)));
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'pass.test.js'), [
    "const test = require('node:test');",
    "test('passes', () => {});",
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
  // A canonical 0700 parent OUTSIDE the source checkout, with a space and an apostrophe.
  const externalParent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "adapter-external-result 's ")));
  fs.chmodSync(externalParent, 0o700);
  const expectedResultPath = path.join(externalParent, 'receipt.json');
  const envKey = project === 'ctm' ? 'CTM_TEST_RESULT_PATH' : 'MEMDA_TEST_RESULT_PATH';
  const previousEnv = process.env[envKey];
  process.env[envKey] = expectedResultPath;
  // Environment restoration is UNCONDITIONAL; filesystem cleanup is NOT. A world whose
  // native child was never proven drained is retained for diagnosis instead.
  t.after(() => {
    if (previousEnv === undefined) delete process.env[envKey];
    else process.env[envKey] = previousEnv;
  });
  let drained = false;
  try {
    const receipt = await S.runProjectTestFiles({
      noBroker: true, // never join the real host-wide slot directory from a meta-test
      project,
      projectRoot: root,
      repoRoot: root,
      files: ['tests/pass.test.js'],
      concurrency: 1,
      runRoot: path.join(root, 'run'),
      timingsPath: path.join(root, 'timings.json'),
      tree: 'a'.repeat(40),
      // The override travels only through the environment (no explicit resultPath):
      // `baseEnv` is this adapter's environment source (its own default is process.env),
      // so the value is handed over exactly as the ambient variable set above.
      baseEnv: { PATH: process.env.PATH, [envKey]: process.env[envKey] },
      quiet: true,
    });
    // Native drain proof comes FIRST: the attempt's real terminal join and its lease/fixture
    // release must be observed before any behavior assertion consumes this world.
    const row = receipt.result.tests[0];
    assert.equal(row.attempts.length, 1, 'exactly one attempt');
    const attempt = row.attempts[0];
    assert.equal(attempt.cleanup.ok, true, 'the native attempt released its lease and fixture');
    assert.equal(attempt.cleanup.terminal, true, 'the native attempt reached its real terminal join');
    drained = true;
    assert.equal(receipt.exitCode, 0);
    assert.equal(receipt.result.verdict, 'PASS');
    assert.equal(receipt.result.cachedCount, 0);
    assert.equal(receipt.resultPath, expectedResultPath, 'the env override, not a caller resultPath, chose the receipt');
    assert.equal(fs.statSync(externalParent).mode & 0o777, 0o700, 'the external parent is a private 0700 directory');
    assert.equal(attempt.verdict, 'PASS');
    assert.notEqual(attempt.cached, true, 'the single attempt is a native run, never a cached row');
    assert.equal(attempt.exitCode, 0);
    assert.equal(attempt.signal, null);
    assert.ok(attempt.outputPath.startsWith(externalParent + path.sep), 'the raw attempt output sits below the external parent');
    const receiptBytes = fs.readFileSync(expectedResultPath);
    const raw = fs.readFileSync(attempt.outputPath);
    assert.equal(raw.length, attempt.outputBytes);
    assert.equal(crypto.createHash('sha256').update(raw).digest('hex'), attempt.outputDigest);
    // Remove ONLY the positively finished temporary source checkout: the receipt and the
    // raw bytes live outside it and must survive byte-for-byte.
    fs.rmSync(root, { recursive: true, force: true });
    assert.deepEqual(fs.readFileSync(expectedResultPath), receiptBytes, 'the receipt survived source-checkout removal byte-for-byte');
    assert.equal(JSON.parse(receiptBytes.toString('utf8')).verdict, 'PASS');
    const survived = fs.readFileSync(attempt.outputPath);
    assert.equal(survived.length, raw.length);
    assert.deepEqual(survived, raw);
    assert.equal(crypto.createHash('sha256').update(survived).digest('hex'), attempt.outputDigest);
  } finally {
    // A proven drain (even with a later behavior-assertion failure) cleans up; an unproven
    // world is retained with a one-line reason so the failure stays diagnosable.
    if (drained) {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(externalParent, { recursive: true, force: true });
    } else {
      process.stderr.write(`[explicit external project result] ${project}: native drain unproven; retained world=${root} external=${externalParent}\n`);
    }
  }
}

// ---------------------------------------------------------------------------
// Disk-proof cases for a bundle child that ends ABNORMALLY and therefore carries
// Node's own terminal file-wrapper row for the generated stub (`not ok 1 - <abs
// stub>`). They spawn REAL bundle children through the launcher's own spawnImpl
// seam (real stdout spool, real digest re-read, real supervision) and real member
// fresh singles when the plan is refused, so they live in the integration tier.
// ---------------------------------------------------------------------------
function killedBundleArtifactText({ members = [], tail = [] } = {}) {
  const lines = ['TAP version 13'];
  for (const [index, name] of members.entries()) {
    lines.push(
      `# Subtest: ${name}`,
      `    # Subtest: ${name} case`,
      `    ok 1 - ${name} case`,
      '      ---',
      '      duration_ms: 0.5',
      "      type: 'test'",
      '      ...',
      '    1..1',
      `ok ${index + 1} - ${name}`,
      '  ---',
      '  duration_ms: 1.7',
      "  type: 'suite'",
      '  ...',
    );
  }
  lines.push(...tail);
  const records = members.length + tail.filter((line) => /^(not )?ok \d+ - /.test(line)).length;
  lines.push(
    `1..${records}`,
    `# tests ${records}`,
    '# suites 0',
    `# pass ${members.length}`,
    `# fail ${records - members.length}`,
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '# duration_ms 2523.78475',
  );
  return `${lines.join('\n')}\n`;
}

// The terminal wrapper row node itself prints for a bundle child it lost, at the id
// (`1`) and the exact path this file measures; `id` is a knob only for the control
// that proves a wrong id is refused.
function killedBundleWrapperRow(stubPath, id = 1) {
  return [
    `# Subtest: ${stubPath}`,
    `not ok ${id} - ${stubPath}`,
    '  ---',
    '  duration_ms: 2519.628',
    "  type: 'test'",
    `  location: '${stubPath}:1:1'`,
    "  failureType: 'testCodeFailure'",
    '  exitCode: ~',
    "  signal: 'SIGTERM'",
    "  error: 'test failed'",
    "  code: 'ERR_TEST_FAILURE'",
    '  ...',
  ];
}

// One bundle attempt through the launcher's real seams: the bundle child is a REAL
// process whose stdout is spooled, closed, re-read and hashed by production, and it
// exits with `exitCode` (1 for every genuine-positive / fault-control case, 0 only
// for the deliberate inconsistency control). Every other child is spawned for real.
async function runBundleArtifactProbe({ bundleId, files, artifactFor, exitCode = 1, fsImpl }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-bundle-artifact-'));
  writeBundleFixtureProject(root);
  for (const rel of files) {
    fs.writeFileSync(path.join(root, rel), `require('node:test')(${JSON.stringify(`${rel} passes`)}, () => {});\n`);
  }
  const observed = { stubPath: null };
  const launcher = new S.TestProcessLauncher({
    ...(fsImpl ? { fsImpl } : {}),
    spawnImpl(command, args, options) {
      const lastArg = String(args[args.length - 1] || '');
      const child = path.basename(lastArg) === 'bundle-entry.js'
        ? S.spawn(command, ['-e', `process.stdout.write(${JSON.stringify(artifactFor(lastArg))});\nprocess.exitCode = ${exitCode};`], options)
        : S.spawn(command, args, options);
      if (path.basename(lastArg) === 'bundle-entry.js') observed.stubPath = lastArg;
      return child;
    },
  });
  const rows = await launcher._runBundleFile({
    project: 'ctm', rootDir: root, runRoot: path.join(root, 'run'), outputRoot: path.join(root, 'run'),
    lane: 'integration', mode: 'development', baseEnv: process.env, fileTimeoutMs: S.hangGuardMsFor(S.__filename),
    bundleSpec: { id: bundleId, files },
  });
  return { root, rows, observed };
}

// ===========================================================================
// Migrated from tests/with-test-slots.test.js: these registrations
// spawn real wrapper/CLI children, so they belong to the integration tier.
// ===========================================================================

// `env` is optional and defaults to the ambient process env, so EVERY existing caller keeps its
// previous behaviour byte-for-byte. A caller that owns a fully private Git authority (the L1
// copied-runtime cache fixture below) passes its own env, which is still sanitized of the seven
// repository-context keys before any git subprocess sees it.
function initializeGitRoot(root, env = process.env) {
  for (const args of [['init', '-q'], ['config', 'user.email', 'test@invalid'], ['config', 'user.name', 'Test Fixture'], ['add', '.'], ['commit', '-qm', 'fixture']]) {
    const result = S.spawnSync('git', args, { cwd: root, encoding: 'utf8', env: S.sanitizedGitEnv(env) });
    assert.equal(result.status, 0, result.stderr);
  }
}


// Node's real `--test` mode consumes `--test`/`--test-concurrency` itself --
// they never reach the test FILE's own process.argv (they're not application
// arguments), so injection can't be observed from inside a real `node --test
// <file>` child. Instead, put a fake executable literally named `node` first
// on PATH: with-test-slots.js's own injection logic only ever looks at the
// literal argv strings the caller gave it (never at which binary a `node`
// token resolves to), so this exercises the exact same code path while
// letting the fake just dump the argv it actually received.
function makeFakeNodeOnPath(tmpRoot, argvOutFile) {
  const fakeBinDir = path.join(tmpRoot, 'fakebin');
  fs.mkdirSync(fakeBinDir, { recursive: true });
  const fakeNodePath = path.join(fakeBinDir, 'node');
  fs.writeFileSync(fakeNodePath, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argvOutFile)}\nexit 0\n`);
  fs.chmodSync(fakeNodePath, 0o755);
  return { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH}`, ARGV_OUT_FILE: argvOutFile, NODE_TEST_CONTEXT: undefined, NODE_OPTIONS: '' };
}

// ===========================================================================
// L1 caller integration. These wrapper cases drive
// tools/with-test-slots.js main() itself, which resolves a real broker context
// (registerBrokerContext -> processStart -> `ps`) and a real ChildProcessRegistry
// process identity, so they live in the 300 s integration tier even when the workload
// child is a fake in-process promise. The private pure-guard/fault scaffolding below is
// copied from the unit file on purpose: requiring that file would register its tests.
// ===========================================================================
// --- private fixture scaffolding, copied verbatim from tests/with-test-slots.test.js ---
// Non-throwing reader for the owner's recovery summary, so a missing or non-array
// field is an assertion failure with a message instead of a TypeError in the body.
function recoveryView(result) {
  return {
    ok: Boolean(result) && result.ok === true,
    pending: Array.isArray(result && result.pending) ? result.pending.length : null,
    guardPending: Boolean(result) && result.guardPending === true,
  };
}


// Counts the ONLY operations that can publish a canonical logical claim: the
// staging-directory rename into the issuer pool and the owner.json write inside it.
// Reads are counted separately and are never the evidence -- descriptor validation
// legitimately reads an owner stamp, and a refusal that happens before publication
// may still read. `removals` counts SUCCESSFUL removals of one exact canonical
// marker path (the "reconciled exactly once" proof); an injected refusal on that
// same path is counted as a refusal instead, never as a removal.
function claimCountingFs(poolDir, fault = {}) {
  const calls = { renames: 0, writes: 0, reads: 0, removals: 0, refusals: 0 };
  const underPool = (target) => String(target).startsWith(`${poolDir}${path.sep}`);
  const isOwnerFile = (target) => path.basename(String(target)) === 'owner.json';
  return {
    calls,
    shim: {
      ...fs,
      readFileSync(target, ...args) { calls.reads += 1; return fs.readFileSync(target, ...args); },
      writeFileSync(target, ...args) {
        if (isOwnerFile(target) && underPool(path.dirname(String(target)))) calls.writes += 1;
        return fs.writeFileSync(target, ...args);
      },
      renameSync(from, to, ...args) {
        if (underPool(to)) calls.renames += 1;
        return fs.renameSync(from, to, ...args);
      },
      rmSync(target, ...args) {
        if (fault.armed && String(target) === fault.path) {
          calls.refusals += 1;
          throw errnoError(fault.code || 'EACCES', 'injected refusal of a canonical logical marker removal');
        }
        const result = fs.rmSync(target, ...args);
        if (String(target) === fault.path) calls.removals += 1;
        return result;
      },
    },
  };
}


function errnoError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}


function guardCleanupError() {
  const error = new Error('injected: the logical mutation guard could not prove its rollback');
  error.code = CODE_GUARD_CLEANUP;
  return error;
}


// A guard double whose snapshot can be made NOT to be a literal boolean proof, whose
// teardown/close can disagree with the live proof, and which captures the error escaping
// the guarded callback. The underlying pure mutex really releases.
function proofGuard({ poolDir, state }) {
  const inner = S.createPureLogicalMutationGuard({ poolDir });
  return {
    poolDir: inner.poolDir,
    innerSnapshot: () => inner.snapshot(),
    tryRun(callback) {
      if (state.pending) throw guardCleanupError();
      let result;
      try {
        result = inner.tryRun((token) => {
          state.activeToken = token;
          try { return callback(token); } finally { state.activeToken = null; }
        });
      } catch (error) {
        state.lastError = error;
        throw error;
      }
      if (state.arm && result && result.entered === true) { state.arm = false; state.pending = true; }
      return result;
    },
    assertCurrent(token) { return inner.assertCurrent(token); },
    snapshot() {
      const observed = inner.snapshot();
      if (!state.pending) return observed;
      // Model the flags EXPLICITLY: drop both properties, then assign only what the
      // variant supplies, so a missing/null/'false' flag is really missing from the proof.
      const merged = { ...observed };
      delete merged.transactionPending;
      delete merged.closePending;
      return { ...merged, ...state.flags };
    },
    retryTeardown() {
      state.teardownCalls += 1;
      if (!state.pending) return inner.retryTeardown();
      if (state.teardownMode === 'okButPending') return { ok: true, transactionPending: true, closePending: false };
      if (state.teardownMode === 'okCleanButLivePending') return { ok: true, transactionPending: false, closePending: false };
      if (state.healed) { state.pending = false; return inner.retryTeardown(); }
      return { ok: false, transactionPending: true, closePending: false };
    },
    close() {
      state.closeCalls += 1;
      if (state.closeMode === 'okWhilePending' && state.pending) {
        // Claims success while the LIVE proof is still pending.
        return { ok: true, transactionPending: false, closePending: false };
      }
      if (state.pending && !state.healed) return { ok: false, transactionPending: true, closePending: false };
      state.pending = false;
      return inner.close();
    },
  };
}


function proofState(overrides = {}) {
  return Object.assign({
    arm: false, pending: false, healed: false, flags: {}, teardownMode: 'real', closeMode: 'real',
    activeToken: null, lastError: null, teardownCalls: 0, closeCalls: 0,
  }, overrides);
}


// EXPLICITLY SYNTHETIC logical world: the owner.json records are written by hand, never by the
// physical producer, so nothing here proves what HostSlotBroker stamps (see the "producer:"
// case, which reads the producer's own bytes). Its DECLARED issuer is THIS process, so the
// wrapper's own authority validation (real filesystem, real liveness probe, real clock) accepts
// it with no injected seam at all.
function wrapperWorld(tmpRoot, { slots = [0, 1], memoryBytes = 512 } = {}) {
  fs.mkdirSync(tmpRoot, { recursive: true });
  const dir = path.join(fs.realpathSync(tmpRoot), 'slots');
  const record = {
    pid: process.pid,
    ppid: process.ppid,
    delegationNonce: 'a'.repeat(32),
    since: new Date().toISOString(),
    resource: { cpuSlots: slots.length, memoryBytes },
    resourceVersion: 2,
    delegationVersion: S.VERSION,
  };
  for (const slot of slots) {
    fs.mkdirSync(path.join(dir, String(slot)), { recursive: true });
    fs.writeFileSync(path.join(dir, String(slot), 'owner.json'), JSON.stringify(record));
  }
  return {
    dir,
    record,
    descriptor: {
      version: S.VERSION,
      dir,
      root: { issuer: record, slots: slots.map((slot) => ({ slot, owner: record, memoryBytes })) },
      chain: [],
      reservationCoverage: { cpuSlots: slots.length, memoryBytes: slots.length * memoryBytes },
      excludedPorts: [],
    },
  };
}


// CTM_TEST_BROKER_DIR is the documented private fixture hook that keeps context/registry writes
// out of the real host broker directory. This private world must never enrol under the live
// gate's parent process registry either: a real gate run exports that variable, and a fixture
// that inherited it would register wrapper/child ownership inside the primary gate's registry.
// (Real code keeps its inherited authorization; this is explicit private-fixture isolation.)
function wrapperEnv(tmpRoot, reservation) {
  const env = { ...process.env, CTM_TEST_BROKER_DIR: path.join(tmpRoot, 'broker'), [S.DESCRIPTOR_ENV]: reservation };
  delete env.CTM_TEST_BROKER_CONTEXT;
  delete env.CTM_TEST_BROKER_PROTOCOL_VERSION;
  delete env.NODE_TEST_CONTEXT;
  delete env[S.PARENT_PROCESS_REGISTRY_ENV];
  return env;
}


// One wrapper run against a private world. The main promise is captured IMMEDIATELY -- with a
// handler attached -- so an early rejection is a recorded fact instead of an unhandled rejection
// or a wait on a child that a refusal never opened; callers race child-start against terminal
// settlement and then assert which one happened. The child seam is a promise the test owns.
// `spawnDetached` and `stderrWrite` let a case take over one seam without giving up the harness:
// a case may fail the spawn seam itself (post-grant setup) or install a faulting stderr sink while
// the harness still owns the settlement, exit-code and listener bookkeeping.
// `captureFd2` records the wrapper's SYNCHRONOUS fd-2 diagnostics (its release/backstop path) into
// the same captured text as `process.stderr.write`, so one `outcome.stderr` covers both sinks; a
// case that installs its own fd-2 fault passes `captureFd2: false`.
function startWrapper({ root, reservation, createDelegatedBroker, argv = S.L1_ARGV, spawnDetached = null, stderrWrite = null, captureFd2 = true }) {
  const facts = { started: false, spawn: null, childSettles: 0, done: false, error: null, exitCode: undefined };
  const stderr = [];
  const savedExitCode = process.exitCode;
  const savedWrite = process.stderr.write;
  const savedWriteSync = fs.writeSync;
  const exitBaseline = process.listeners('exit');
  let openChild = null;
  let markStarted = null;
  let markSettled = null;
  const childStarted = new Promise((resolve) => { markStarted = resolve; });
  const settled = new Promise((resolve) => { markSettled = resolve; });
  // The EXACT function identities this scope installs. Restoration below uninstalls a reporter
  // function only while that identity is still the one in place, so a later/nested fixture that
  // replaced either sink keeps its own, and repeated (or nested) restoration is a no-op rather than a
  // clobber.
  const installedWrite = stderrWrite || ((chunk) => { stderr.push(String(chunk)); return true; });
  const installedWriteSync = captureFd2
    ? (fd, ...rest) => {
        if (fd === 2) stderr.push(String(rest[0]));
        return savedWriteSync.call(fs, fd, ...rest);
      }
    : null;
  process.stderr.write = installedWrite;
  if (installedWriteSync) fs.writeSync = installedWriteSync;
  const promise = S.main(argv, {
    env: wrapperEnv(root, reservation),
    createDelegatedBroker,
    spawnDetached: spawnDetached || ((command, args, options) => {
      facts.started = true;
      facts.spawn = { command, args, options };
      markStarted();
      return new Promise((resolve) => {
        openChild = (result) => {
          // ONE-SHOT: consume the settler BEFORE resolving, so the same fake child can never be
          // settled twice (a case's own settle followed by finish()) and the count stays exact.
          openChild = null;
          facts.childSettles += 1;
          resolve(result);
        };
      });
    }),
  });
  promise.then(
    () => { facts.done = true; facts.exitCode = process.exitCode; markSettled(); },
    (error) => { facts.done = true; facts.error = error; facts.exitCode = process.exitCode; markSettled(); },
  );
  const settleChild = (result) => { if (openChild) openChild(result); };
  // Idempotent restoration of the TWO reporter functions THIS scope installed -- and NOTHING else: each
  // one is uninstalled only while its own installed identity is still in place, so a replacement sink
  // installed by a later/nested fixture is never clobbered. It never settles the child, never
  // releases/closes/removes an owner or a release backstop, and it never touches process.exitCode (that
  // keeps its original actual-finish boundary in finish() below). A native cell whose world could not
  // be positively joined calls this on its failure path, so a leaked capture can never swallow the
  // diagnostics of the cases that follow it.
  const restoreCapture = () => {
    if (process.stderr.write === installedWrite) process.stderr.write = savedWrite;
    if (installedWriteSync && fs.writeSync === installedWriteSync) fs.writeSync = savedWriteSync;
  };
  let finishPromise = null;
  return {
    facts,
    exitBaseline,
    stderr,
    restoreCapture,
    // Settle the fake child this run opened. One-shot underneath, so calling it after the case
    // already settled the child is a harmless no-op.
    settleChild,
    // Resolves as soon as EITHER the child seam was reached or main settled; `facts.started`
    // says which. A refusal therefore fails an assertion instead of hanging the case.
    async waitForChildOrTerminal() {
      await Promise.race([childStarted, settled]);
      return facts.started;
    },
    // Idempotent terminal join: uses the SAME one-shot settler (a case that already settled its
    // child is never re-settled with the harness default), joins the ACTUAL main, then restores
    // the two globals this harness replaced. Its PROMISE is cached synchronously, so concurrent
    // or repeated calls share one join. Never rejects.
    finish() {
      if (!finishPromise) {
        finishPromise = (async () => {
          settleChild({ code: 1, signal: null });
          await settled;
          restoreCapture();
          process.exitCode = savedExitCode;
          return { exitCode: facts.exitCode, error: facts.error, stderr: stderr.join('') };
        })();
      }
      return finishPromise;
    },
    // Fixture hygiene for a case that already failed: drop every listener this run added.
    drainExitListeners() {
      for (const listener of process.listeners('exit')) if (!exitBaseline.includes(listener)) process.removeListener('exit', listener);
    },
    // The real assertion: it runs only AFTER the actual owner has been drained (released, retried
    // and closed), so anything still registered must be the wrapper's own bounded release
    // backstop. An owner that leaked its exit listener shows up here as an extra entry.
    assertExitListenersRestored({ expectedBackstops }) {
      const added = process.listeners('exit').filter((listener) => !exitBaseline.includes(listener));
      assert.equal(added.length, expectedBackstops,
        `expected exactly ${expectedBackstops} wrapper-owned release backstop listener(s) after the real owner was drained, observed ${added.length} (an owner exit listener would make this larger)`);
      for (const listener of added) process.removeListener('exit', listener);
      assert.deepEqual(process.listeners('exit'), exitBaseline, 'the exit-listener baseline is restored');
    },
  };
}


// The exit a caller of main() actually observes. main() may report through process.exitCode (the
// CLI's own shape) or throw a coded admission error that the CLI boundary maps to the shared
// exit3 -- both are the SAME contract, so neither surface is forced here. Anything else is an
// unexpected error and fails loudly instead of being coerced into a verdict.
function mappedExit(outcome) {
  if (!outcome.error) return outcome.exitCode;
  const code = String(outcome.error.code || '');
  return code.startsWith('TEST_RESOURCE_ADMISSION_') ? 3 : `UNEXPECTED:${code || outcome.error.message}`;
}


// ===========================================================================
// Regression controls:
// an observed L1 uncertainty must stay sticky across EVERY finalization proof,
// an exceptional post-grant setup failure must unwind through the wrapper's own
// release handle, an UNREADABLE proof is uncertainty (never a silent success),
// and a refusing diagnostic may never replace the primary/native/admission
// status nor leak its text. Each case drives the ACTUAL DelegatedSlotBroker with
// the reviewed pure guard and the private fault seams; no owner stubs.
// ===========================================================================

// Captures BOTH stderr paths the wrapper can use -- `process.stderr.write` (ordinary logs) and a
// synchronous `fs.writeSync(2, ...)` (a release/backstop diagnostic) -- while delegating every
// other fd to the real implementation. `refuseWith` scopes a refusal to the matching payloads, so
// a diagnostic failure can be injected without touching the release contract itself.
function captureDiagnostics({ refuseWith = null, stderrMatch = null, refuseEveryFd2 = false } = {}) {
  const writes = [];
  const fd2 = [];
  const savedWrite = process.stderr.write;
  const savedWriteSync = fs.writeSync;
  const record = (bucket, text, refuse) => { bucket.push(text); if (refuse) throw refuseWith; };
  return {
    writes,
    fd2,
    all: () => [...writes, ...fd2].join('\n'),
    write(chunk) {
      const text = String(chunk);
      record(writes, text, Boolean(refuseWith) && stderrMatch !== null && stderrMatch.test(text));
      return true;
    },
    sync(fd, ...rest) {
      if (fd !== 2) return savedWriteSync.call(fs, fd, ...rest);
      record(fd2, String(rest[0]), Boolean(refuseWith) && refuseEveryFd2);
      return savedWriteSync.call(fs, fd, ...rest);
    },
    restore() {
      process.stderr.write = savedWrite;
      fs.writeSync = savedWriteSync;
    },
  };
}


// ===========================================================================
// Regression controls:
// the wrapper's proof readers must treat an UNREADABLE PROPERTY as unknown.
// Each case keeps the ACTUAL DelegatedSlotBroker and its real return values,
// and swaps exactly ONE property of a REAL returned object for a throwing own
// getter -- the call itself succeeds, so this is property extraction, not a
// stub. A frozen observer error must never escape, must never skip the close,
// and the live proof must still be observed after that close.
// ===========================================================================

// Retains the ACTUAL object an owner API returned and swaps ONE property for a throwing own
// getter; `restore` puts the original descriptor back. Nothing is fabricated: every other property
// still reads through to the real return value.
function faultProperty(target, property, error) {
  const saved = Object.getOwnPropertyDescriptor(target, property);
  Object.defineProperty(target, property, {
    configurable: true,
    enumerable: true,
    get() { throw error; },
  });
  return () => {
    if (saved) Object.defineProperty(target, property, saved);
    else delete target[property];
  };
}

// Builds the ACTUAL owner for one property-fault case. `faultAt` is 'live' (the `ok` getter of the
// live recovery summary, armed only after the real public release was attempted), 'retry' (the
// `pending` getter of the real retry summary) or 'close' (the `recovery` getter of the real close
// result). Real call order and counts are recorded for every variant.
function propertyFaultHarness({ shim, state, faultAt, fault }) {
  const order = [];
  const flags = { releaseAttempted: false, faulted: false, faultedObject: null, faultedProperty: null };
  const restores = [];
  let owner = null;
  let originRelease = null;
  let realRetry = null;
  let realClose = null;
  const create = (options) => {
    owner = new S.DelegatedSlotBroker({ ...options, fsImpl: shim, kill: () => {}, mutationGuardFactory: ({ poolDir }) => proofGuard({ poolDir, state }) });
    realRetry = owner.retryFailedBorrows.bind(owner);
    realClose = owner.close.bind(owner);
    const realBorrow = owner.borrowUpTo.bind(owner);
    owner.borrowUpTo = (borrowOptions) => {
      const grant = realBorrow(borrowOptions);
      originRelease = grant.release.bind(grant);
      grant.release = () => {
        order.push('release');
        const result = originRelease();
        flags.releaseAttempted = true;
        order.push('released');
        return result;
      };
      return grant;
    };
    // EVERY variant wraps the actual snapshotRecovery: all three shared bodies witness that the
    // live proof is still observed after close, so the call order must be recorded in all of them.
    // Only the 'live' variant injects the throwing `ok` getter, and only AFTER the real public
    // release was attempted, so the release path itself stays healthy.
    const realSnapshot = owner.snapshotRecovery.bind(owner);
    owner.snapshotRecovery = (...args) => {
      const result = realSnapshot(...args);
      order.push('snapshot');
      if (faultAt === 'live' && flags.releaseAttempted && !flags.faulted) {
        flags.faulted = true;
        flags.faultedObject = result;
        flags.faultedProperty = 'ok';
        restores.push(faultProperty(result, 'ok', fault));
      }
      return result;
    };
    owner.retryFailedBorrows = (...args) => {
      const result = realRetry(...args);
      order.push('retry');
      if (faultAt === 'retry' && !flags.faulted) {
        flags.faulted = true;
        flags.faultedObject = result;
        flags.faultedProperty = 'pending';
        restores.push(faultProperty(result, 'pending', fault));
      }
      return result;
    };
    owner.close = (...args) => {
      const result = realClose(...args);
      order.push('close');
      if (faultAt === 'close' && !flags.faulted) {
        flags.faulted = true;
        flags.faultedObject = result;
        flags.faultedProperty = 'recovery';
        restores.push(faultProperty(result, 'recovery', fault));
      }
      return result;
    };
    return owner;
  };
  return {
    create,
    order,
    flags,
    get owner() { return owner; },
    get originRelease() { return originRelease; },
    get realRetry() { return realRetry; },
    get realClose() { return realClose; },
    restoreAll() { for (const restore of restores.splice(0)) restore(); },
  };
}

// One shared body for the three registrations: a REAL healthy grant, child 0, real release true, and
// exactly one property of one real returned proof object throwing a frozen observer error.
async function runPropertyFaultCase({ faultAt, property }) {
  const tmpRoot = makeTmpDir();
  const frozenObserver = Object.freeze(Object.assign(new Error(`EIO: reading the logical ${property} proof property failed`), { code: 'EIO' }));
  const state = proofState();
  let harness = null;
  let run = null;
  try {
    const world = wrapperWorld(tmpRoot, { slots: [0] });
    const markerDir = S.markerPath(world.dir, world.record, 0);
    const poolDir = path.dirname(markerDir);
    const { shim, calls } = claimCountingFs(poolDir, { path: markerDir, armed: false });
    harness = propertyFaultHarness({ shim, state, faultAt, fault: frozenObserver });
    run = startWrapper({ root: tmpRoot, reservation: JSON.stringify(world.descriptor), createDelegatedBroker: harness.create });
    const started = await run.waitForChildOrTerminal();
    assert.equal(started, true, `${faultAt}: the wrapper must reach its child seam (main ${run.facts.error ? `rejected: ${run.facts.error.message}` : 'settled without spawning a child'})`);
    run.settleChild({ code: 0, signal: null });
    const outcome = await run.finish();

    assert.equal(harness.flags.faulted, true, `${faultAt}: the ${property} property fault really fired`);
    assert.equal(harness.flags.faultedProperty, property);
    assert.equal(outcome.error, null, `${faultAt}: the frozen observer error never becomes the outcome (observed ${outcome.error && outcome.error.message})`);
    assert.equal(mappedExit(outcome), 3,
      `${faultAt}: otherwise-healthy work with an unreadable ${property} property is admission exit 3 (observed ${mappedExit(outcome)} / exitCode ${outcome.exitCode}, stderr: ${outcome.stderr})`);
    assert.equal(harness.order.filter((step) => step === 'close').length, 1, `${faultAt}: close runs EXACTLY once`);
    assert.ok(harness.order.lastIndexOf('snapshot') > harness.order.indexOf('close'),
      `${faultAt}: the live proof is still observed after close (order ${JSON.stringify(harness.order)})`);
    assert.equal(calls.removals, 1, `${faultAt}: the healthy release really removed the canonical marker`);
    assert.equal(harness.owner.held(), 0, `${faultAt}: the real loan is released`);
    // Healing proves the faulted object was the REAL return value, not a fabricated summary.
    harness.restoreAll();
    const healed = harness.flags.faultedObject;
    assert.equal(typeof healed.ok, 'boolean', `${faultAt}: the real returned object keeps its own ok value`);
    if (faultAt === 'close') {
      // The REAL close result is { ok, reason, recovery } -- its proof lives on the nested recovery.
      assert.equal(typeof healed.recovery, 'object', `${faultAt}: the real close result keeps its own recovery object`);
      assert.equal(typeof healed.recovery.ok, 'boolean', `${faultAt}: with its own ok flag`);
      assert.ok(Array.isArray(healed.recovery.pending), `${faultAt}: and its own pending array`);
      assert.equal(typeof healed.recovery.guardPending, 'boolean', `${faultAt}: and its own guardPending flag`);
    } else {
      // The retry summary and the live recovery summary ARE the summary shape: ok/pending/guardPending.
      assert.ok(Array.isArray(healed.pending), `${faultAt}: and its own pending array`);
      assert.equal(typeof healed.guardPending, 'boolean', `${faultAt}: and its own guardPending flag`);
    }
  } finally {
    try { await run?.finish(); } catch { /* already settled */ }
    try { harness?.restoreAll(); } catch { /* never masks the case outcome */ }
    try { harness?.originRelease?.(); } catch { /* private-world cleanup only */ }
    state.healed = true;
    try { harness?.realRetry?.(); } catch { /* private-world cleanup only */ }
    try { harness?.realClose?.(); } catch { /* private-world cleanup only */ }
    run?.drainExitListeners();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}
exports.makeTmpDir = makeTmpDir;
exports.assertPrivateWrapperRoots = assertPrivateWrapperRoots;
exports.storeRows = storeRows;
exports.writeBundleFixtureProject = writeBundleFixtureProject;
exports.d10BundleTap = d10BundleTap;
exports.observeTenantPlanCalls = observeTenantPlanCalls;
exports.d10RunOptions = d10RunOptions;
exports.explicitExternalProjectResult = explicitExternalProjectResult;
exports.killedBundleArtifactText = killedBundleArtifactText;
exports.killedBundleWrapperRow = killedBundleWrapperRow;
exports.runBundleArtifactProbe = runBundleArtifactProbe;
exports.initializeGitRoot = initializeGitRoot;
exports.makeFakeNodeOnPath = makeFakeNodeOnPath;
exports.recoveryView = recoveryView;
exports.claimCountingFs = claimCountingFs;
exports.errnoError = errnoError;
exports.guardCleanupError = guardCleanupError;
exports.proofGuard = proofGuard;
exports.proofState = proofState;
exports.wrapperWorld = wrapperWorld;
exports.wrapperEnv = wrapperEnv;
exports.startWrapper = startWrapper;
exports.mappedExit = mappedExit;
exports.captureDiagnostics = captureDiagnostics;
exports.faultProperty = faultProperty;
exports.propertyFaultHarness = propertyFaultHarness;
exports.runPropertyFaultCase = runPropertyFaultCase;
