'use strict';

// Lint-then-test.js's lint worker count now
// comes from a broker GRANT (bin/test-slot-broker.js), not a raw
// availableParallelism - reserve guess, and both CTM_TEST_CONCURRENCY and
// MEMDA_TEST_CONCURRENCY are exported as the test lane's upper bound
// unconditionally (the old "only for run-test-suite.js" isCtmTestLane special
// case is retired -- the env var is an upper bound for both lanes).
// Every test here injects its own HostSlotBroker pointed at a private tmp
// dir/small capacity, so these never contend with (or get slowed by) a real
// host-wide gate run using the shared default broker directory.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { splitCpuBudget, runLintThenTests, isBrokerAwareCommand, runCommand } = require('../tools/lint-then-test.js');
const { projectDirs } = require('../tools/lib-repo-layout');
const { HostSlotBroker } = require('../tools/test-slot-broker.js');
const { DESCRIPTOR_ENV, descriptorFromGrant, encodeDescriptor, decodeDescriptor } = require('../tools/test-slot-delegation.js');

test('splitCpuBudget: 16 cores -> budget 14 -> lint 3, tests 11', () => {
  assert.deepEqual(splitCpuBudget({ availableParallelism: 16 }), { lintWorkers: 3, testConcurrency: 11 });
});

test('splitCpuBudget: 8 cores -> budget 6 -> lint 2, tests 4', () => {
  assert.deepEqual(splitCpuBudget({ availableParallelism: 8 }), { lintWorkers: 2, testConcurrency: 4 });
});

test('splitCpuBudget: 4 cores -> budget clamps to minLint+minTests=4 -> lint 2, tests 2', () => {
  assert.deepEqual(splitCpuBudget({ availableParallelism: 4 }), { lintWorkers: 2, testConcurrency: 2 });
});

test('splitCpuBudget: 2 cores -> budget clamps to minLint+minTests=4 -> lint 2, tests 2', () => {
  assert.deepEqual(splitCpuBudget({ availableParallelism: 2 }), { lintWorkers: 2, testConcurrency: 2 });
});

test('splitCpuBudget: explicit budget input wins over availableParallelism/reserve', () => {
  assert.deepEqual(splitCpuBudget({ budget: 12, availableParallelism: 999, reserve: 2 }), { lintWorkers: 3, testConcurrency: 9 });
});

function makeTempProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lint-then-test-'));
}

function makeTestBroker(tmpRoot, capacity = 6) {
  return new HostSlotBroker({
    dir: path.join(tmpRoot, 'slots'),
    capacity,
    owner: { pid: process.pid, ppid: process.ppid, worktree: tmpRoot, phase: 'lint-then-test-test' },
  });
}

// A stub "lint" / "test" command that just dumps a couple of env vars it cares
// about into a JSON file, so the assertion doesn't depend on stdout capture
// timing or on the real lint/test binaries.
function envDumpScript(tmpRoot, name, varNames) {
  const outFile = path.join(tmpRoot, `${name}.json`);
  const body = `require('fs').writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({${varNames
    .map((v) => `${v}: process.env[${JSON.stringify(v)}] || null`)
    .join(', ')}}));`;
  return { argv: [process.execPath, '-e', body], outFile };
}

test('runLintThenTests gives opaque root commands indivisible reservations', async () => {
  const tmpRoot = makeTempProject();
  try {
    const broker = makeTestBroker(tmpRoot);
    const lintStub = envDumpScript(tmpRoot, 'lint-reservation', [DESCRIPTOR_ENV]);
    const testStub = envDumpScript(tmpRoot, 'test-reservation', [DESCRIPTOR_ENV]);
    const topLevelEnv = { ...process.env };
    delete topLevelEnv[DESCRIPTOR_ENV];
    await runLintThenTests({
      lintCommand: lintStub.argv, testCommand: testStub.argv, cwd: tmpRoot, env: topLevelEnv, stdio: 'pipe', broker,
    });
    assert.ok(decodeDescriptor(JSON.parse(fs.readFileSync(lintStub.outFile, 'utf8'))[DESCRIPTOR_ENV]),
      'opaque lint receives one indivisible reservation');
    assert.ok(decodeDescriptor(JSON.parse(fs.readFileSync(testStub.outFile, 'utf8'))[DESCRIPTOR_ENV]),
      'opaque test receives one indivisible reservation');
    assert.equal(broker.held(), 0);
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

test('runLintThenTests does not retain a lint pool while its children run', async () => {
  const tmpRoot = makeTempProject();
  try {
    const broker = makeTestBroker(tmpRoot);
    const lintStub = envDumpScript(tmpRoot, 'lint-no-outer-lease', [DESCRIPTOR_ENV]);
    const testStub = envDumpScript(tmpRoot, 'test-no-outer-lease', [DESCRIPTOR_ENV]);
    const result = await runLintThenTests({
      lintCommand: lintStub.argv, testCommand: testStub.argv, cwd: tmpRoot,
      env: { ...process.env, [DESCRIPTOR_ENV]: undefined }, stdio: 'pipe', broker,
    });
    assert.equal(result.exitCode, 0);
    assert.equal(broker.held(), 0, 'the coordinator itself must not retain a lint reservation');
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

test('runLintThenTests partitions an inherited reservation for lint and restores it for tests', async () => {
  const tmpRoot = makeTempProject();
  let parentGrant;
  try {
    const broker = makeTestBroker(tmpRoot);
    parentGrant = await broker.acquireUpTo(2, { phase: 'parent' });
    const parentDescriptor = descriptorFromGrant({
      dir: broker.dir, grant: parentGrant, owner: parentGrant.slots[0].records[0].record,
    });
    const lintStub = envDumpScript(tmpRoot, 'nested-lint-reservation', [DESCRIPTOR_ENV]);
    const testStub = envDumpScript(tmpRoot, 'nested-test-reservation', [DESCRIPTOR_ENV]);
    await runLintThenTests({
      lintCommand: lintStub.argv, testCommand: testStub.argv, cwd: tmpRoot, stdio: 'pipe',
      env: { ...process.env, [DESCRIPTOR_ENV]: encodeDescriptor(parentDescriptor) },
    });
    const lintDescriptor = decodeDescriptor(JSON.parse(fs.readFileSync(lintStub.outFile, 'utf8'))[DESCRIPTOR_ENV]);
    const testDescriptor = decodeDescriptor(JSON.parse(fs.readFileSync(testStub.outFile, 'utf8'))[DESCRIPTOR_ENV]);
    assert.equal(lintDescriptor.chain.length, parentDescriptor.chain.length + 1, 'opaque lint borrows one ancestor partition');
    assert.equal(testDescriptor.chain.length, parentDescriptor.chain.length + 1, 'opaque test borrows one ancestor partition');
  } finally {
    try { parentGrant?.release(); } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runLintThenTests: sets LINT_PARALLEL_WORKERS on the lint child from a broker grant, and CTM_TEST_CONCURRENCY/MEMDA_TEST_CONCURRENCY on the test child', async () => {
  const tmpRoot = makeTempProject();
  try {
    const broker = makeTestBroker(tmpRoot);
    const lintStub = envDumpScript(tmpRoot, 'lint', ['LINT_PARALLEL_WORKERS']);
    const testStub = envDumpScript(tmpRoot, 'test', ['CTM_TEST_CONCURRENCY', 'MEMDA_TEST_CONCURRENCY']);

    await runLintThenTests({
      lintCommand: lintStub.argv,
      testCommand: testStub.argv,
      cwd: tmpRoot,
      env: process.env,
      stdio: 'pipe',
      phase: 'test-phase',
      broker,
    });

    const lintEnv = JSON.parse(fs.readFileSync(lintStub.outFile, 'utf8'));
    const testEnv = JSON.parse(fs.readFileSync(testStub.outFile, 'utf8'));

    assert.ok(lintEnv.LINT_PARALLEL_WORKERS, 'lint child must receive LINT_PARALLEL_WORKERS');
    assert.ok(Number(lintEnv.LINT_PARALLEL_WORKERS) > 0);
    assert.ok(testEnv.CTM_TEST_CONCURRENCY, 'test child must receive CTM_TEST_CONCURRENCY as an upper bound');
    assert.ok(Number(testEnv.CTM_TEST_CONCURRENCY) > 0);
    assert.ok(testEnv.MEMDA_TEST_CONCURRENCY, 'test child must receive MEMDA_TEST_CONCURRENCY as an upper bound too (both lanes now)');
    assert.equal(testEnv.MEMDA_TEST_CONCURRENCY, testEnv.CTM_TEST_CONCURRENCY);
    assert.equal(broker.held(), 0, 'the lint grant must be released once both children have exited');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runLintThenTests: exports CTM_TEST_CONCURRENCY/MEMDA_TEST_CONCURRENCY even when the test command is not run-test-suite.js (e.g. memda run-hermetic.js) -- both lanes are upper-bounded now', async () => {
  const tmpRoot = makeTempProject();
  try {
    const broker = makeTestBroker(tmpRoot);
    const lintStub = envDumpScript(tmpRoot, 'lint', ['LINT_PARALLEL_WORKERS']);
    const testStub = envDumpScript(tmpRoot, 'test', ['CTM_TEST_CONCURRENCY', 'MEMDA_TEST_CONCURRENCY']);
    const fakeHermeticPath = path.join(tmpRoot, 'run-hermetic.js');
    fs.writeFileSync(fakeHermeticPath, '// placeholder, never executed directly');
    testStub.argv = [process.execPath, '-e', testStub.argv[2], fakeHermeticPath];

    await runLintThenTests({
      lintCommand: lintStub.argv,
      testCommand: testStub.argv,
      cwd: tmpRoot,
      env: process.env,
      stdio: 'pipe',
      broker,
    });

    const testEnv = JSON.parse(fs.readFileSync(testStub.outFile, 'utf8'));
    assert.ok(testEnv.CTM_TEST_CONCURRENCY, 'CTM_TEST_CONCURRENCY is now an unconditional upper bound');
    assert.ok(testEnv.MEMDA_TEST_CONCURRENCY, 'MEMDA_TEST_CONCURRENCY is now an unconditional upper bound');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runLintThenTests: leaves a caller-provided CTM_TEST_CONCURRENCY untouched', async () => {
  const tmpRoot = makeTempProject();
  try {
    const broker = makeTestBroker(tmpRoot);
    const lintStub = envDumpScript(tmpRoot, 'lint', ['LINT_PARALLEL_WORKERS']);
    const testStub = envDumpScript(tmpRoot, 'test', ['CTM_TEST_CONCURRENCY']);

    const callerEnv = { ...process.env, CTM_TEST_CONCURRENCY: '7' };

    await runLintThenTests({
      lintCommand: lintStub.argv,
      testCommand: testStub.argv,
      cwd: tmpRoot,
      env: callerEnv,
      stdio: 'pipe',
      broker,
    });

    const testEnv = JSON.parse(fs.readFileSync(testStub.outFile, 'utf8'));
    assert.equal(testEnv.CTM_TEST_CONCURRENCY, '7', 'caller-provided CTM_TEST_CONCURRENCY must be left as-is');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runLintThenTests: leaves a caller-provided MEMDA_TEST_CONCURRENCY untouched', async () => {
  const tmpRoot = makeTempProject();
  try {
    const broker = makeTestBroker(tmpRoot);
    const lintStub = envDumpScript(tmpRoot, 'lint', ['LINT_PARALLEL_WORKERS']);
    const testStub = envDumpScript(tmpRoot, 'test', ['MEMDA_TEST_CONCURRENCY']);

    const callerEnv = { ...process.env, MEMDA_TEST_CONCURRENCY: '9' };

    await runLintThenTests({
      lintCommand: lintStub.argv,
      testCommand: testStub.argv,
      cwd: tmpRoot,
      env: callerEnv,
      stdio: 'pipe',
      broker,
    });

    const testEnv = JSON.parse(fs.readFileSync(testStub.outFile, 'utf8'));
    assert.equal(testEnv.MEMDA_TEST_CONCURRENCY, '9', 'caller-provided MEMDA_TEST_CONCURRENCY must be left as-is');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runLintThenTests: leaves a caller-provided LINT_PARALLEL_WORKERS untouched', async () => {
  const tmpRoot = makeTempProject();
  try {
    const broker = makeTestBroker(tmpRoot);
    const lintStub = envDumpScript(tmpRoot, 'lint', ['LINT_PARALLEL_WORKERS']);
    const testStub = envDumpScript(tmpRoot, 'test', ['CTM_TEST_CONCURRENCY']);

    const callerEnv = { ...process.env, LINT_PARALLEL_WORKERS: '5' };

    await runLintThenTests({
      lintCommand: lintStub.argv,
      testCommand: testStub.argv,
      cwd: tmpRoot,
      env: callerEnv,
      stdio: 'pipe',
      broker,
    });

    const lintEnv = JSON.parse(fs.readFileSync(lintStub.outFile, 'utf8'));
    assert.equal(lintEnv.LINT_PARALLEL_WORKERS, '5', 'caller-provided LINT_PARALLEL_WORKERS must be left as-is');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runLintThenTests: cpu budget log line reports "<granted> of <capacity> slots granted -> lint L workers, tests T files at once"', async () => {
  const tmpRoot = makeTempProject();
  try {
    const broker = makeTestBroker(tmpRoot, 8);
    const lintStub = envDumpScript(tmpRoot, 'lint', ['LINT_PARALLEL_WORKERS']);
    const testStub = envDumpScript(tmpRoot, 'test', ['CTM_TEST_CONCURRENCY']);

    const originalLog = console.log;
    const lines = [];
    console.log = (...args) => { lines.push(args.join(' ')); };
    try {
      await runLintThenTests({
        lintCommand: lintStub.argv,
        testCommand: testStub.argv,
        cwd: tmpRoot,
        env: process.env,
        stdio: 'pipe',
        broker,
      });
    } finally {
      console.log = originalLog;
    }

    const budgetLine = lines.find((line) => line.startsWith('[lint-then-test] cpu budget:'));
    assert.ok(budgetLine, `expected a cpu budget log line, got: ${JSON.stringify(lines)}`);
    assert.match(budgetLine, /\[lint-then-test\] cpu budget: 8 slots available → lint cap \d+ workers, tests \d+ files at once/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('isBrokerAwareCommand recognizes only known dispatchers', () => {
  assert.equal(isBrokerAwareCommand(['node', '-e', 'process.exit(0)', '/tmp/lint-parallel.js']), false);
  assert.equal(isBrokerAwareCommand(['npm', 'run', 'lint'], path.join(os.tmpdir(), 'missing-package')), false);
  assert.equal(isBrokerAwareCommand(['node', 'tools/lint-parallel.js', '--config', 'lint.json'], path.resolve(__dirname, '..')), true);
  assert.equal(isBrokerAwareCommand(['node', 'tools/lint-parallel.js'], os.tmpdir()), false);
  assert.equal(isBrokerAwareCommand(['node', '-e', 'process.exit(0)']), false);
 // CTM's `npm test` shape: env assignments in front of the dispatcher keep it broker-aware.
  const ctm = path.resolve(__dirname, '..', projectDirs(path.resolve(__dirname, '..')).ctm);
  assert.equal(isBrokerAwareCommand(['env', 'CTM_ASSERT_NO_MAIN_WRITES=1', process.execPath, 'bin/run-test-suite.js'], ctm), true);
  assert.equal(isBrokerAwareCommand(['env', '-i', 'node', 'bin/run-test-suite.js'], ctm), false);
  assert.equal(isBrokerAwareCommand(['env', 'A=1'], ctm), false);
});

test('broker-aware command recognition accepts only exact project npm lint and rejects suffixes or argv impostors', (t) => {
  const project = path.join(__dirname, '..', 'packages', 'ctm');
  const packageFile = path.join(project, 'package.json');
  const readFile = fs.readFileSync;
  let lint = 'node ../../tools/lint-parallel.js --config lint/lint-chain.json';
  t.mock.method(fs, 'readFileSync', (file, ...args) => file === packageFile
    ? JSON.stringify({ scripts: { lint } }) : readFile(file, ...args));
  assert.equal(isBrokerAwareCommand(['npm', 'run', 'lint'], project), true);
  lint += ' && echo bad';
  assert.equal(isBrokerAwareCommand(['npm', 'run', 'lint'], project), false);
  assert.equal(isBrokerAwareCommand(['node', '-e', '0', path.join(__dirname, '..', 'tools', 'lint-parallel.js')], project), false);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-command-shape-'));
  try {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { lint: 'node ../../tools/lint-parallel.js --config lint/lint-chain.json' } }));
    assert.equal(isBrokerAwareCommand(['npm', 'run', 'lint'], root), false, 'a lookalike script outside this checkout is opaque');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('spawnTracked waits for close after abort or mark failure and returns finish failures', async () => {
  const { EventEmitter } = require('node:events');
  const { spawnTracked } = require('../tools/lint-then-test');
  for (const mode of ['abort', 'mark', 'finish']) {
    const child = new EventEmitter();
    child.pid = 999999;
    const calls = [];
    const registry = {
      register() {},
      markSpawned() { if (mode === 'mark') throw new Error('mark'); },
      finish() { calls.push('finish'); if (mode === 'finish') throw new Error('finish'); },
    };
    const controller = new AbortController();
    if (mode === 'abort') controller.abort();
    const pending = spawnTracked(['fake'], {
      signal: controller.signal, registry, registryEntry: { id: mode }, spawnImpl: () => child,
      killTreeImpl(actualChild, signal) { assert.equal(actualChild, child); assert.equal(signal, 'SIGTERM'); calls.push('terminate-tree'); },
    });
    let settled = false;
    pending.then(() => { settled = true; });
    child.emit('exit', 0, null);
    await Promise.resolve();
    assert.equal(settled, false, mode);
    assert.deepEqual(calls, mode === 'finish' ? [] : ['terminate-tree']);
    child.emit('close', 0, null);
    const result = await pending;
    assert.equal(calls.at(-1), 'finish');
    if (mode === 'abort') assert.equal(result.error, null);
    else assert.equal(result.error.message, mode);
  }
});


// ===========================================================================
// Lint-pair integration. FIRST-ROUND TESTS ONLY: these pin
// the frozen spawnTracked lifecycle with pure fake events (no real child, no process
// observation, no broker context), which is why they stay in the 60 s unit tier. The
// entry-point cases that resolve a broker context/registry with real `ps` live in
// tests-integration/test-runner-adapter-spawn.test.js.
// ===========================================================================

const { EventEmitter } = require('node:events');
const { spawnTracked } = require('../tools/lint-then-test.js');


// A fake child with the real join shape: node emits 'exit' (native code/signal) and then 'close'
// (stdio drained). `captured: false` means the lifecycle never touches stdout/stderr, so no stream
// double is needed.
function fakeChild(pid = 999999) {
  const child = new EventEmitter();
  child.pid = pid;
  return child;
}


test('spawnTracked keeps its public result fields and settles only at the real close', async () => {
  const child = fakeChild();
  const calls = [];
  const pending = spawnTracked(['fake'], {
 // The registry contract passes the entry ID STRING, never the entry object.
    registry: { register() {}, markSpawned() {}, finish(id, value) { calls.push(`finish:${id}:${value.code}`); } },
    registryEntry: { id: 'public-fields' },
    spawnImpl: () => child,
    killTreeImpl: () => calls.push('terminate-tree'),
  });
  let settled = false;
  const observed = pending.then((result) => { settled = true; return result; });
  child.emit('exit', 7, null);
  await Promise.resolve();
  assert.equal(settled, false, 'the native exit alone never settles the join');
  assert.deepEqual(calls, [], 'and nothing is finalized before the close');
  child.emit('close', 7, null);
  const result = await observed;
  assert.deepEqual(Object.keys(result).sort(), ['error', 'status', 'stderr', 'stdout'],
    'the public result schema is unchanged -- no private provenance field is exposed');
  assert.equal(result.status, 7, 'the close code is the public status');
  assert.equal(result.error, null);
  assert.deepEqual(calls, ['finish:public-fields:7'], 'the registry is finished exactly once, at the close');
});


test('spawnTracked records a child error and lets the native close own completion', async () => {
  const child = fakeChild();
  const boom = Object.assign(new Error('EIO: fake child error'), { code: 'EIO' });
  const pending = spawnTracked(['fake'], {
    registry: null,
    registryEntry: { id: 'error-record' },
    spawnImpl: () => child,
    killTreeImpl: () => {},
  });
  let settled = false;
  const observed = pending.then((result) => { settled = true; return result; });
  child.emit('error', boom);
  await Promise.resolve();
  assert.equal(settled, false, 'an error event is only RECORDED -- it is never mistaken for the close');
  child.emit('close', null, null);
  const result = await observed;
  assert.equal(result.error, boom, 'the exact child error is retained');
  assert.equal(result.status, null, 'the close code remains the public status');
});


test('spawnTracked resolves a synchronous spawn refusal with the exact error and one finish', async () => {
  const boom = Object.freeze(Object.assign(new Error('spawn refused'), { code: 'EACCES' }));
  const calls = [];
  const result = await spawnTracked(['fake'], {
    registry: { register() {}, markSpawned() {}, finish(id, value) { calls.push([id, value.code, value.error]); } },
    registryEntry: { id: 'pre-spawn' },
    spawnImpl: () => { throw boom; },
  });
  assert.equal(result.error, boom, 'a pre-spawn refusal rejects with the EXACT thrown value');
  assert.equal(result.status, null);
  assert.deepEqual(calls, [['pre-spawn', null, 'spawn refused']], 'the refusal is finished exactly once');
});


test('spawnTracked terminates the tree exactly once when the abort lands during the delayed close', async () => {
  const child = fakeChild();
  const kills = [];
  const controller = new AbortController();
  const pending = spawnTracked(['fake'], {
    registry: null,
    registryEntry: { id: 'late-abort' },
    signal: controller.signal,
    spawnImpl: () => child,
    killTreeImpl: (actualChild, signal) => kills.push([actualChild === child, signal]),
  });
  child.emit('exit', 0, null);
  controller.abort();
  await Promise.resolve();
  assert.deepEqual(kills, [[true, 'SIGTERM']], 'one termination for the whole abort, after the native exit');
  child.emit('close', 0, null);
  const result = await pending;
  assert.equal(result.status, 0, 'the close still owns the outcome');
  assert.equal(result.error, null, 'a cancellation is never recorded as a child error');
});


// ===========================================================================
// The caller-side cases. STILL the 60 s unit tier: no real child is ever spawned (the fake child above drives the
// module's REAL `spawnTracked` lifecycle, so its module-private provenance WeakMap is populated by
// genuine terminal events rather than an injected `status`), no server, no `ps`, no in-tree write.
// ===========================================================================

const { isAdmissionError, ADMISSION_EXIT_CODE } = require('../tools/test-slot-broker.js');
const { waitFor } = require('../tools/wait-for.js');

// The fixed caller-specific code/message for this entry point. The Error carries neither a
// raw secondary cleanup value nor a recovery object: the cleanup failure itself stays private.
const CODE_LOGICAL_RELEASE_CLEANUP = 'TEST_RESOURCE_ADMISSION_LOGICAL_RELEASE_CLEANUP';
const LOGICAL_RELEASE_MESSAGE = 'lint-then-test: logical reservation cleanup is unverified';

const CLEAN_PROOF = () => ({ ok: true, guardPending: false, pending: [] });

// A deterministic LOGICAL-OWNER double for the standalone `runCommand` contract: exactly one loan per
// acquire, a release whose RAW return value this case chose, and the same `snapshotRecovery` shape
// the real owner exposes. The descriptor keeps the command's own descriptor construction on its
// normal in-process path instead of reaching a root broker.
function logicalOwnerDouble({ release = () => true, snapshot = CLEAN_PROOF } = {}) {
  const facts = { acquires: 0, releaseAttempts: 0, releaseValues: [], snapshotReads: 0 };
  facts.owner = {
    async acquire() {
      facts.acquires += 1;
      return {
        descriptor: { version: 1, dir: '/l2-owner-double', root: { slots: [] }, chain: [], excludedPorts: [] },
        release: () => {
          facts.releaseAttempts += 1;
          const value = release();
          facts.releaseValues.push(value);
          return value;
        },
      };
    },
    snapshotRecovery() { facts.snapshotReads += 1; return snapshot(); },
  };
  return facts;
}

// The module's OWN `spawnTracked` lifecycle driven by the fake child's genuine terminal events.
function startFromFakeChild(child, killTreeImpl = () => {}) {
  return (command, options) => spawnTracked(command, { ...options, spawnImpl: () => child, killTreeImpl });
}

function delegatedOptions(owner, start, extra = {}) {
  return {
    cwd: os.tmpdir(), env: {}, start, broker: null, inherited: null,
    phase: 'l2-callers', signal: undefined, registry: null, owner, ...extra,
  };
}

// Settlement is captured with an EXPLICIT status, so a rejection reason of `undefined`, `null` or `0`
// is never confused with "no failure" -- exactly the distinction the outcome table depends on.
function retainCommandOutcome(options) {
  const outcome = { status: 'pending', value: undefined, settled: false };
  runCommand([process.execPath, '-e', '0'], options).then(
    (value) => { outcome.status = 'fulfilled'; outcome.value = value; outcome.settled = true; },
    (error) => { outcome.status = 'rejected'; outcome.value = error; outcome.settled = true; },
  );
  return outcome;
}


// AWAITED subtests on purpose: every primary form x cleanup/guard cell is actually OBSERVED, instead of
// the first failing cell hiding the remaining forms behind one aborting test.
test('L2 callers: the exported runCommand preserves an exact frozen/falsy operation primary through every cleanup outcome and guard readability', async (t) => {
  const primaries = [
    { label: 'frozen Error', value: Object.freeze(Object.assign(new Error('start refused'), { code: 'TEST_L2_PRIMARY' })) },
    { label: 'undefined', value: undefined },
    { label: 'null', value: null },
    { label: '0', value: 0 },
  ];
  const cleanups = [
    { label: 'positive release / clean guard', release: () => true, snapshot: CLEAN_PROOF },
    { label: 'literal-false release / clean guard', release: () => false, snapshot: CLEAN_PROOF },
    { label: 'throwing release / clean guard', release: () => { throw Object.freeze(new Error('release refused')); }, snapshot: CLEAN_PROOF },
    { label: 'positive release / unreadable guard proof', release: () => true, snapshot: () => { throw new Error('proof unreadable'); } },
    { label: 'positive release / unknown guard shape', release: () => true, snapshot: () => ({ pending: [] }) },
  ];
  for (const primary of primaries) {
    for (const cleanup of cleanups) {
      await t.test(`${primary.label} x ${cleanup.label}`, async () => {
        const facts = logicalOwnerDouble({ release: cleanup.release, snapshot: cleanup.snapshot });
        const outcome = retainCommandOutcome(delegatedOptions(facts.owner, async () => { throw primary.value; }));
        await waitFor(() => outcome.settled, { label: 'the command to settle' });
        assert.equal(outcome.status, 'rejected', 'the genuine operation primary is the outcome');
        assert.equal(outcome.value, primary.value,
          'the EXACT primary survives by identity, never wrapped or replaced by the cleanup');
        assert.equal(facts.acquires, 1, 'exactly one loan was borrowed');
        assert.equal(facts.releaseAttempts, 1,
          'exactly one release attempt -- the standalone helper never retries a failed handle');
        assert.equal(outcome.settled, true, 'the outcome is settled, not merely pending');
      });
    }
  }
});


test('L2 callers: runCommand notifies its internal cleanup observer synchronously before settlement, and a throwing observer never replaces the real native result', async () => {
  const child = fakeChild();
  const observed = { notifications: [] };
  const facts = logicalOwnerDouble({ release: () => false });
  const outcome = retainCommandOutcome(delegatedOptions(facts.owner, startFromFakeChild(child), {
    onCleanupFailure: () => {
      observed.notifications.push({ settled: outcome.settled });
      throw Object.freeze(new Error('the internal cleanup observer refused'));
    },
  }));
  await waitFor(() => child.listenerCount('close') > 0 && child.listenerCount('exit') > 0,
    { label: 'the real spawnTracked terminal joins to be attached' });
  child.emit('exit', 7, null);
  child.emit('close', 7, null);
  await waitFor(() => outcome.settled, { label: 'the command to settle' });

  assert.equal(observed.notifications.length, 1, 'a refused release notifies the internal observer exactly once');
  assert.equal(observed.notifications[0].settled, false, 'and synchronously, BEFORE the command settles');
  assert.equal(outcome.status, 'fulfilled',
    `a real independent native failure keeps its unchanged native result instead of rejecting (observed ${outcome.status}: ${outcome.value && (outcome.value.code || outcome.value.message)})`);
  const result = outcome.value;
  assert.deepEqual(Object.keys(result).sort(), ['error', 'status', 'stderr', 'stdout'],
    'the public result schema is unchanged -- no provenance or cleanup field is exposed');
  assert.equal(result.status, 7, 'the real native exit code is preserved');
  assert.equal(result.error, null);
  assert.equal(facts.releaseAttempts, 1, 'exactly one release attempt was made');
});


test('L2 callers: a delegated cleanup that is unverified and whose native command passed becomes the fixed logical-release-cleanup admission failure', async () => {
  const child = fakeChild();
  const facts = logicalOwnerDouble({ release: () => false });
  const outcome = retainCommandOutcome(delegatedOptions(facts.owner, startFromFakeChild(child)));
  await waitFor(() => child.listenerCount('close') > 0, { label: 'the real spawnTracked terminal join to be attached' });
  child.emit('exit', 0, null);
  child.emit('close', 0, null);
  await waitFor(() => outcome.settled, { label: 'the command to settle' });

  assert.equal(outcome.status, 'rejected',
    `an unverified logical cleanup must never be reported as a clean pass (observed ${outcome.status})`);
  assert.equal(outcome.value && outcome.value.code, CODE_LOGICAL_RELEASE_CLEANUP,
    `the fixed caller-specific code (observed ${outcome.value && (outcome.value.code || outcome.value.message)})`);
  assert.equal(outcome.value && outcome.value.message, LOGICAL_RELEASE_MESSAGE, 'ONE fixed, detail-free message');
  assert.equal(outcome.value && outcome.value.cause, undefined, 'the raw secondary cleanup value is NOT serialized into a cause chain');
  assert.equal(outcome.value && outcome.value.details, undefined, 'nor exposed as timeout details');
  assert.equal(isAdmissionError(outcome.value), true, 'this is an admission failure');
  assert.equal(ADMISSION_EXIT_CODE, 3, 'and the shared admission exit code is 3');
  assert.equal(facts.releaseValues.length, 1, 'a refused handle is not silently retried by the standalone helper');
});


test('L2 callers: a legacy release that never returns the literal true is not accepted as a positive logical proof', async () => {
  const child = fakeChild();
  const facts = logicalOwnerDouble({ release: () => undefined });
  const outcome = retainCommandOutcome(delegatedOptions(facts.owner, startFromFakeChild(child)));
  await waitFor(() => child.listenerCount('close') > 0, { label: 'the real spawnTracked terminal join to be attached' });
  child.emit('exit', 0, null);
  child.emit('close', 0, null);
  await waitFor(() => outcome.settled, { label: 'the command to settle' });

  assert.deepEqual(facts.releaseValues, [undefined],
    'the raw release really answered with the legacy non-boolean value');
  assert.equal(outcome.status, 'rejected',
    `a non-literal-true release is never proof of a positive cleanup (observed ${outcome.status})`);
  assert.equal(outcome.value && outcome.value.code, CODE_LOGICAL_RELEASE_CLEANUP,
    `and it reports the same fixed caller-specific code (observed ${outcome.value && (outcome.value.code || outcome.value.message)})`);
});

test('L2 callers: command cancellation classification cannot replace an unreadable genuine acquisition rejection', async (t) => {
  for (const field of ['name', 'code']) {
    await t.test(`throwing ${field} getter`, async () => {
      let reads = 0;
      let starts = 0;
      const primary = { name: 'Original' };
      Object.defineProperty(primary, field, { get() { reads += 1; throw new Error('secondary classification fault'); } });
      Object.freeze(primary);
      const controller = new AbortController();
      const owner = { async acquire() { controller.abort(); throw primary; } };
      const outcome = retainCommandOutcome(delegatedOptions(owner, async () => { starts += 1; }, { signal: controller.signal }));
      await waitFor(() => outcome.settled, { label: 'the unreadable acquisition rejection to settle' });
      assert.equal(starts, 0);
      assert.equal(outcome.status, 'rejected');
      assert.ok(outcome.value === primary, 'unreadable cancellation metadata must preserve the exact genuine primary');
      assert.equal(reads, 1);
    });
  }
});
