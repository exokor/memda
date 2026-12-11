'use strict';

// lint-parallel.js must run every script in
// its config even when one fails, report them in CONFIG ORDER (not completion
// order), and exit nonzero on any failure. Exercises the real binary against a temp
// config of tiny `node -e` scripts -- never the repo's real lint chain.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { main: lintParallelMain, runPool, runScript, loadEntries } = require('../tools/lint-parallel.js');
const { HostSlotBroker } = require('../tools/test-slot-broker.js');
const { DESCRIPTOR_ENV, descriptorFromGrant, encodeDescriptor, decodeDescriptor } = require('../tools/test-slot-delegation.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const BIN = path.join(REPO_ROOT, 'tools', 'lint-parallel.js');

// A coordinator-attributed flake (tests/test-slot-broker.test.js's
// own pattern): a REAL HostSlotBroker's growth past its floor
// (acquireUpTo beyond 1 slot) is gated on `_idleGateSatisfied()`, which by
// default samples the ACTUAL host's idle cores. A test that asserts a grant
// of exactly N>1 slots must inject an idle-cpus double the same way
// tests/test-slot-broker.test.js does (see alwaysIdleCpus() there) --
// otherwise the assertion is really "the host happened to have an idle core
// at this instant," which fails under load (observed at load 23-35) and has
// nothing to do with the nested-pool/descriptor logic under test.
function alwaysIdleCpus() {
  let idle = 0;
  return () => {
    idle += 1000;
    return [{ times: { user: 0, nice: 0, sys: 0, idle, irq: 0 } }];
  };
}
// A fresh sampler per call -- broker instances across different tests must
// not share one closure's monotonic idle counter.
function alwaysIdleOptions() {
  return { cpus: alwaysIdleCpus(), sampleMs: 1, admitIdleCores: 1.0 };
}

function makeTempProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lint-parallel-'));
}

function markerScript(tmpRoot, name, exitCode) {
  const marker = path.join(tmpRoot, `${name}.marker`);
 // Each script writes its own marker file (proof it ran) then exits with the
 // given code; order of markers being written is NOT asserted (workers race),
 // only that all three markers exist.
  return {
    argv: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); process.exitCode = ${exitCode};`],
    marker,
  };
}

function writeConfig(tmpRoot, scripts) {
  const configPath = path.join(tmpRoot, 'lint-chain.json');
  fs.writeFileSync(configPath, JSON.stringify({ scripts: scripts.map((s) => s.argv) }));
  return configPath;
}

// The gate runs this file under tools/with-test-slots.js, which exports the GATE's own inherited broker
// identity (tools/test-broker-context.js CONTEXT_ENV/DIR_ENV/PROTOCOL_ENV) and reservation descriptor
// (tools/test-slot-delegation.js DESCRIPTOR_ENV) into this process. Leaking the descriptor into a
// spawned lint-parallel makes it borrow a nested logical sub-reservation from the gate's SHARED issuer
// pool instead of taking its own host grant; two such children (the gate bundles several lint test
// files) then contend on that pool's `.logical-mutation.sqlite`, and a transient SQLITE_BUSY turns a
// cleanly deferred release into lint-parallel's sticky "logical reservation cleanup is unverified"
// admission failure (exit 3). Same four vars tests/admission-exit-code.test.js strippedTestEnv strips.
const GATE_BROKER_ENV = ['CTM_TEST_BROKER_CONTEXT', 'CTM_TEST_BROKER_DIR', 'CTM_TEST_BROKER_PROTOCOL_VERSION', DESCRIPTOR_ENV];
// Stripping those four still left the child on the HOST broker, whose slots the verifier's own gate run
// holds, so a spawn could queue behind it and the file be killed. So each
// spawned CLI gets a private CTM_TEST_HOST_TMPDIR (a broker of its own), removed once the child exits.
function spawnLint(args, cwd, env = {}) {
  const hostTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-parallel-host-'));
  try {
    const childEnv = { ...process.env, ...env, CTM_TEST_HOST_TMPDIR: hostTmp };
    for (const name of GATE_BROKER_ENV) delete childEnv[name];
    return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', cwd, env: childEnv });
  } finally {
    fs.rmSync(hostTmp, { recursive: true, force: true });
  }
}
function run(configPath, cwd, env) {
  return spawnLint(['--config', configPath], cwd, env);
}

test('all scripts run even when the second one fails; output order is config order; exit 1', () => {
  const tmpRoot = makeTempProject();
  try {
    const s1 = markerScript(tmpRoot, 'a', 0);
    const s2 = markerScript(tmpRoot, 'b', 1);
    const s3 = markerScript(tmpRoot, 'c', 0);
    const configPath = writeConfig(tmpRoot, [s1, s2, s3]);

    const result = run(configPath, tmpRoot);

    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.ok(fs.existsSync(s1.marker), 'script 1 must have run');
    assert.ok(fs.existsSync(s2.marker), 'script 2 must have run');
    assert.ok(fs.existsSync(s3.marker), 'script 3 (after the failing one) must NOT be skipped');

    const passIdx = result.stdout.indexOf('[lint-parallel] PASS');
    const s1Line = result.stdout.indexOf(s1.argv.join(' '));
    const s2Line = result.stdout.indexOf(s2.argv.join(' '));
    const s3Line = result.stdout.indexOf(s3.argv.join(' '));
    assert.ok(passIdx !== -1);
    assert.ok(s1Line !== -1 && s2Line !== -1 && s3Line !== -1, 'each script cmd must be printed');
    assert.ok(s1Line < s2Line && s2Line < s3Line, 'output must be printed in config order');

    assert.match(result.stdout, /\[lint-parallel\] 3 scripts, 1 failed, wall \d+ms, slowest: .+ \(\d+ms\)/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('all scripts passing: exit 0 and the summary line is present', () => {
  const tmpRoot = makeTempProject();
  try {
    const s1 = markerScript(tmpRoot, 'a', 0);
    const s2 = markerScript(tmpRoot, 'b', 0);
    const s3 = markerScript(tmpRoot, 'c', 0);
    const configPath = writeConfig(tmpRoot, [s1, s2, s3]);

    const result = run(configPath, tmpRoot);

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /\[lint-parallel\] 3 scripts, 0 failed, wall \d+ms, slowest: .+ \(\d+ms\)/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// A config with the sidecar `entries` map.
// Omitted entirely when `entries` is undefined, so the entry-less chain stays byte-identical
// to what writeConfig above writes.
function writeChainConfig(tmpRoot, scripts, entries) {
  const configPath = path.join(tmpRoot, 'lint-chain.json');
  const config = { scripts: scripts.map((s) => s.argv) };
  if (entries !== undefined) config.entries = entries;
  fs.writeFileSync(configPath, JSON.stringify(config));
  return configPath;
}

// A FAIL row prints the entry's remedy under the script's own
// output -- ` fix: <remedy>`, then ` doc: <doc>` when the row declares one -- inside the same block
// the gate's log parser reads (lib/landing/train.js LINT_BLOCK_END ends a block at the next
// `[lint-parallel] …` line, so an indented line stays inside it). A PASS row prints nothing new, and
// a chain with no `entries` key behaves exactly as before.
test('a FAIL prints `fix:` (and `doc:`) inside its output block; PASS rows and entry-less chains print neither', () => {
  const tmpRoot = makeTempProject();
  try {
    const failing = { argv: [process.execPath, '-e', 'process.stdout.write("ALPHA-BODY"); process.exitCode = 1;'] };
    const passing = { argv: [process.execPath, '-e', 'process.stdout.write("BETA-BODY");'] };
    const remedy = 'Move the literal into the resolver and read it from there.';
    const doc = 'AGENTS.md';
    const configPath = writeChainConfig(tmpRoot, [failing, passing], {
      [failing.argv.join(' ')]: { remedy, doc },
      [passing.argv.join(' ')]: { remedy: 'never printed for a PASS row' },
    });

    const result = run(configPath, tmpRoot);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const lines = result.stdout.split('\n');
    const failRow = lines.findIndex((line) => line.startsWith(`[lint-parallel] FAIL ${failing.argv.join(' ')}`));
    const passRow = lines.findIndex((line) => line.startsWith(`[lint-parallel] PASS ${passing.argv.join(' ')}`));
    assert.ok(failRow !== -1 && passRow !== -1, result.stdout);
    const body = lines.indexOf('ALPHA-BODY', failRow);
    const fixRow = lines.indexOf(`  fix: ${remedy}`, failRow);
    const docRow = lines.indexOf(`  doc: ${doc}`, failRow);
    assert.ok(body !== -1, `the failing script's own output is printed: ${result.stdout}`);
    assert.ok(fixRow !== -1, `the remedy is printed: ${result.stdout}`);
    assert.ok(docRow === fixRow + 1, `the doc line immediately follows the fix line: ${result.stdout}`);
    assert.ok(failRow < body && body < fixRow && docRow < passRow, 'fix/doc stay inside this FAIL block, before the next verdict row');
 // The PASS row prints nothing new: its own output only appears under --verbose, so the very next
 // line is the run summary -- no fix:/doc: line was inserted after it.
    assert.ok(lines[passRow + 1].startsWith('[lint-parallel] 2 scripts'), result.stdout);
    assert.ok(!result.stdout.includes('never printed for a PASS row'), 'a PASS row never prints its remedy');

 // The same chain with no `entries` key: no fix:/doc: line at all (byte-for-byte today's output).
    const bareConfigPath = writeChainConfig(tmpRoot, [failing, passing]);
    const bare = run(bareConfigPath, tmpRoot);
    assert.equal(bare.status, 1, bare.stdout + bare.stderr);
    assert.ok(!bare.stdout.includes('  fix: ') && !bare.stdout.includes('  doc: '), bare.stdout);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('loadEntries returns {} for a chain with no entries key, and the rows it reads otherwise', () => {
  const tmpRoot = makeTempProject();
  try {
    const script = { argv: [process.execPath, '-e', 'process.exitCode = 0;'] };
    const bareConfigPath = writeChainConfig(tmpRoot, [script]);
    assert.deepEqual(loadEntries(bareConfigPath), {});
    const entry = { remedy: 'A remedy.', doc: 'docs/x.html' };
    const withEntries = writeChainConfig(tmpRoot, [script], { [script.argv.join(' ')]: entry });
    assert.deepEqual(loadEntries(withEntries), { [script.argv.join(' ')]: entry });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// (exit-hang plan): lint-then-test.js now hands the lint child a shared-budget
// worker count via LINT_PARALLEL_WORKERS instead of lint-parallel.js sizing its pool
// as if it owned the whole host. --workers on the CLI still wins when given.
async function runMainWithPrivateBroker({ tmpRoot, configPath, argv = [], env = {}, capacity = 4, broker: injectedBroker = null }) {
  const broker = injectedBroker || new HostSlotBroker({
    dir: path.join(tmpRoot, 'slots'), capacity,
    owner: { pid: process.pid, ppid: process.ppid, worktree: tmpRoot, phase: 'lint-parallel-cap-test' },
    ...alwaysIdleOptions(),
  });
  const priorWorkers = process.env.LINT_PARALLEL_WORKERS;
  const priorDescriptor = process.env[DESCRIPTOR_ENV];
  const originalCwd = process.cwd();
  const originalLog = console.log;
  const lines = [];
  try {
    if (env.LINT_PARALLEL_WORKERS === undefined) delete process.env.LINT_PARALLEL_WORKERS;
    else process.env.LINT_PARALLEL_WORKERS = env.LINT_PARALLEL_WORKERS;
    delete process.env[DESCRIPTOR_ENV];
    console.log = (...args) => { lines.push(args.join(' ')); };
    process.chdir(tmpRoot);
    await lintParallelMain(['--config', configPath, ...argv], { createBroker: () => broker });
    return { lines, held: broker.held() };
  } finally {
    if (priorWorkers === undefined) delete process.env.LINT_PARALLEL_WORKERS;
    else process.env.LINT_PARALLEL_WORKERS = priorWorkers;
    if (priorDescriptor === undefined) delete process.env[DESCRIPTOR_ENV];
    else process.env[DESCRIPTOR_ENV] = priorDescriptor;
    console.log = originalLog;
    process.chdir(originalCwd);
    process.exitCode = undefined;
  }
}

test('LINT_PARALLEL_WORKERS is an upper bound on a private broker grant', async () => {
  const tmpRoot = makeTempProject();
  try {
 // The run's ONE grant request is capped by the script count, so a fixture that asserts a
 // width of 2 must declare at least 2 scripts (assertion unchanged: it still reads "using 2 workers").
    const s1 = markerScript(tmpRoot, 'a', 0);
    const s2 = markerScript(tmpRoot, 'b', 0);
    const configPath = writeConfig(tmpRoot, [s1, s2]);

    const result = await runMainWithPrivateBroker({
      tmpRoot, configPath, env: { LINT_PARALLEL_WORKERS: '3' }, capacity: 2,
    });

    assert.match(result.lines.join('\n'), /\[lint-parallel\] using 2 workers/);
    assert.equal(result.held, 0, 'the capped physical grant is released after the pool completes');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('--workers is the tighter upper bound over LINT_PARALLEL_WORKERS', async () => {
  const tmpRoot = makeTempProject();
  try {
    const s1 = markerScript(tmpRoot, 'a', 0);
    const s2 = markerScript(tmpRoot, 'b', 0);
    const configPath = writeConfig(tmpRoot, [s1, s2]);

    const result = await runMainWithPrivateBroker({
      tmpRoot, configPath, argv: ['--workers', '2'], env: { LINT_PARALLEL_WORKERS: '5' }, capacity: 4,
    });

    assert.match(result.lines.join('\n'), /\[lint-parallel\] using 2 workers/);
    assert.equal(result.held, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// The root/injected-broker path takes ONE host grant per run. `acquire` is reached
// exactly ONCE -- as the first slot inside `acquireUpTo` -- and never again per script, so a run no
// longer re-enters the host fair queue once per script.
test('main() takes ONE host grant per run: acquireUpTo once, acquire once, every slot returned', async () => {
  const tmpRoot = makeTempProject();
  try {
    const scripts = ['a', 'b', 'c', 'd'].map((name) => markerScript(tmpRoot, name, 0));
    const configPath = writeConfig(tmpRoot, scripts);
    const broker = new HostSlotBroker({
      dir: path.join(tmpRoot, 'slots'),
      capacity: 4,
      owner: { pid: process.pid, ppid: process.ppid, worktree: tmpRoot, phase: 'lint-parallel-grant-test' },
      ...alwaysIdleOptions(),
    });
    const counts = { acquire: 0, acquireUpTo: 0 };
 // `acquireCallsAtGrantReturn` is read the moment `acquireUpTo` settles: if any script acquired its
 // own slot, the count would still be 1 here and grow afterwards. This is what makes "exactly one
 // acquire" mean "the ONE acquire is the grant's first slot, never a per-script acquisition".
    let acquireCallsAtGrantReturn = null;
    const realAcquire = broker.acquire.bind(broker);
    broker.acquire = (...args) => { counts.acquire += 1; return realAcquire(...args); };
    const realAcquireUpTo = broker.acquireUpTo.bind(broker);
    broker.acquireUpTo = (...args) => {
      counts.acquireUpTo += 1;
      return realAcquireUpTo(...args).then((grant) => { acquireCallsAtGrantReturn = counts.acquire; return grant; });
    };

    const result = await runMainWithPrivateBroker({ tmpRoot, configPath, capacity: 4, broker });

    assert.match(result.lines.join('\n'), /\[lint-parallel\] using 4 workers/);
    assert.equal(counts.acquireUpTo, 1, 'the run takes exactly ONE host grant');
    assert.equal(acquireCallsAtGrantReturn, 1, 'whose first slot is the run\'s ONLY acquire -- no slot is taken after the grant');
    assert.equal(counts.acquire, 1, 'and no script reaches acquire at all, so nothing re-enters the host fair queue');
    assert.equal(result.held, 0, 'every granted slot is released once the pool completes');
    for (const script of scripts) assert.ok(fs.existsSync(script.marker), `${script.marker} must have run`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// When neither --workers nor LINT_PARALLEL_WORKERS
// pick the width, main() now asks a broker for a grant instead of computing
// min(8, availableParallelism - 2) itself. Called in-process (not spawned) so a
// test-only createBroker() can point it at a private tmp dir/small capacity --
// never the shared default broker directory a real gate run would use.
test('with neither --workers nor LINT_PARALLEL_WORKERS set, main() takes its worker count from a broker grant and releases it after the pool finishes', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-parallel-broker-'));
  try {
    const s1 = markerScript(tmpRoot, 'a', 0);
    const configPath = writeConfig(tmpRoot, [s1]);

    const broker = new HostSlotBroker({
      dir: path.join(tmpRoot, 'slots'),
      capacity: 4,
      owner: { pid: process.pid, ppid: process.ppid, worktree: tmpRoot, phase: 'lint-parallel-test' },
    });

    const originalCwd = process.cwd();
    const originalLog = console.log;
    const originalDescriptor = process.env[DESCRIPTOR_ENV];
    const lines = [];
    let createCalls = 0;
    console.log = (...args) => { lines.push(args.join(' ')); };
    process.env[DESCRIPTOR_ENV] = '{"version":1}';
    process.chdir(tmpRoot);
    try {
      await lintParallelMain(['--config', configPath], { createBroker: () => { createCalls += 1; return broker; } });
    } finally {
      if (originalDescriptor === undefined) delete process.env[DESCRIPTOR_ENV];
      else process.env[DESCRIPTOR_ENV] = originalDescriptor;
      console.log = originalLog;
      process.chdir(originalCwd);
    }

    assert.equal(process.exitCode, 0);
    process.exitCode = undefined;
    assert.equal(createCalls, 1, 'an injected private broker must ignore any ambient reservation descriptor');
    assert.ok(lines.some((line) => /^\[lint-parallel\] using \d+ workers$/.test(line)), `expected a "using N workers" line, got: ${JSON.stringify(lines)}`);
    assert.equal(broker.held(), 0, 'the broker grant must be released once the pool finishes');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('ignores a non-positive-integer LINT_PARALLEL_WORKERS and falls back to the default', () => {
  const tmpRoot = makeTempProject();
  try {
    const s1 = markerScript(tmpRoot, 'a', 0);
    const configPath = writeConfig(tmpRoot, [s1]);

    const result = run(configPath, tmpRoot, { ...process.env, LINT_PARALLEL_WORKERS: 'not-a-number' });

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /using NaN workers/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('a nested lint pool borrows a full parent reservation, propagates its child descriptor, and releases only its logical claims', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-parallel-nested-'));
  const slotDir = path.join(tmpRoot, 'slots');
  const descriptorFiles = [path.join(tmpRoot, 'one.json'), path.join(tmpRoot, 'two.json')];
  const scripts = descriptorFiles.map((file) => ({
    argv: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(file)}, process.env.${DESCRIPTOR_ENV});`],
  }));
  const configPath = writeConfig(tmpRoot, scripts);
  const broker = new HostSlotBroker({
    dir: slotDir,
    capacity: 2,
    owner: { pid: process.pid, ppid: process.ppid, worktree: tmpRoot, phase: 'lint-parent' },
    ...alwaysIdleOptions(),
  });
  const parent = await broker.acquireUpTo(2, { phase: 'lint-parent' });
  const parentDescriptor = descriptorFromGrant({
    dir: broker.dir,
    grant: parent,
    owner: parent.slots[0].records[0].record,
  });
  const originalDescriptor = process.env[DESCRIPTOR_ENV];
  const originalCwd = process.cwd();
  const originalLog = console.log;
  const lines = [];
  let acquireCalls = 0;
  const originalAcquireUpTo = HostSlotBroker.prototype.acquireUpTo;
  try {
    HostSlotBroker.prototype.acquireUpTo = async function wrappedAcquireUpTo(...args) {
      acquireCalls += 1;
      return originalAcquireUpTo.apply(this, args);
    };
    process.env[DESCRIPTOR_ENV] = encodeDescriptor(parentDescriptor);
    console.log = (...args) => { lines.push(args.join(' ')); };
    process.chdir(tmpRoot);
    await lintParallelMain(['--config', configPath]);
    assert.equal(process.exitCode, 0);
    process.exitCode = undefined;
    assert.equal(acquireCalls, 0, 'nested work must not acquire a second physical host grant');
    assert.ok(lines.some((line) => line === '[lint-parallel] using 2 workers'));
    for (const file of descriptorFiles) {
      const childDescriptor = decodeDescriptor(fs.readFileSync(file, 'utf8'));
      assert.equal(childDescriptor.chain.length, 1, 'workers inherit the nested logical reservation');
      assert.deepEqual(childDescriptor.root.slots.map((slot) => slot.slot).sort(), [0, 1]);
    }
    assert.equal(broker.held(), 2, 'the outer physical reservation remains owned by its parent');
  } finally {
    HostSlotBroker.prototype.acquireUpTo = originalAcquireUpTo;
    if (originalDescriptor === undefined) delete process.env[DESCRIPTOR_ENV];
    else process.env[DESCRIPTOR_ENV] = originalDescriptor;
    console.log = originalLog;
    process.chdir(originalCwd);
    parent.release();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('runPool releases a completed script lease before a blocked sibling completes', async () => {
  const releases = [];
  const started = [];
  const gates = new Map();
  let nextLease = 0;
  const acquireLease = async () => {
    const id = ++nextLease;
    return { release: () => releases.push(id) };
  };
  const runScriptImpl = async (argv) => {
    const name = argv[0];
    started.push(name);
    await new Promise((resolve) => gates.set(name, resolve));
    return { argv, status: 0, stdout: '', stderr: '', ms: 0 };
  };
  const pool = runPool([['slow'], ['fast'], ['next']], process.cwd(), 2, { acquireLease, runScriptImpl });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started.sort(), ['fast', 'slow']);
  gates.get('fast')();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(releases.includes(2), 'the completed fast script must return its lease while slow remains blocked');
  assert.ok(started.includes('next'), 'the worker can refill after returning the completed script lease');
  gates.get('slow')();
  gates.get('next')();
  await pool;
  assert.deepEqual(releases.sort((a, b) => a - b), [1, 2, 3]);
});


test('runPool drains a running sibling before surfacing an acquisition failure', async () => {
  const events = [];
  let releaseSibling;
  const acquireLease = async ({ signal } = {}) => {
    if (events.length === 1) throw new Error('admission rejected');
    events.push('acquired');
    return { release: () => events.push('released') };
  };
  const runScriptImpl = async (argv, _cwd, { signal }) => {
    events.push(`running:${argv[0]}`);
    if (argv[0] === 'sibling') {
      await new Promise((resolve) => { releaseSibling = resolve; });
      return { argv, status: 0, stdout: '', stderr: '', ms: 0 };
    }
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    return { argv, status: 1, stdout: '', stderr: '', ms: 0 };
  };
  const pool = runPool([['sibling'], ['rejected']], process.cwd(), 2, { acquireLease, runScriptImpl });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['acquired', 'running:sibling']);
  releaseSibling();
  await assert.rejects(pool, /admission rejected/);
  assert.deepEqual(events, ['acquired', 'running:sibling', 'released']);
});


// ===========================================================================
// (`retainLease`, lint-flow design): the ROOT pool takes ONE host grant per run, so
// `acquireLease` is reached once per worker -- not once per script -- and each worker keeps
// its slot while unclaimed lint work remains, returning it the moment it finds none.
// ===========================================================================

// One acquire per worker for the WHOLE run, each lease returned exactly once, every
// result present in config order.
test('runPool with retainLease takes one slot per worker for the whole run and returns every result in config order', async () => {
  let acquires = 0;
  const releases = [];
  const acquireLease = async () => {
    acquires += 1;
    const id = acquires;
    return { release: () => { releases.push(id); return true; } };
  };
  const results = await runPool([['a'], ['b'], ['c'], ['d'], ['e']], process.cwd(), 2, {
    retainLease: true,
    acquireLease,
    runScriptImpl: async (argv) => ({ argv, status: 0, stdout: '', stderr: '', ms: 0 }),
  });
  assert.equal(acquires, 2, 'two workers take exactly two run slots -- never one per script');
  assert.deepEqual([...releases].sort((a, b) => a - b), [1, 2], 'and every lease is returned exactly once');
  assert.deepEqual(results.map((result) => result.argv[0]), ['a', 'b', 'c', 'd', 'e'],
    'all five results are present, in config order');
});

// The long-tail property: the worker that ran the two short scripts returns its slot
// while the long-tail script is still running, and the long-tail worker returns its own only after
// that script finishes.
test('runPool with retainLease returns a finished worker\'s slot while a long-tail sibling still runs', async () => {
  const events = [];
  let nextLease = 0;
  let openSlow = null;
  const pool = runPool([['slow'], ['a'], ['b']], process.cwd(), 2, {
    retainLease: true,
    acquireLease: async () => {
      const id = ++nextLease;
      return { release: () => { events.push(`release:${id}`); return true; } };
    },
    runScriptImpl: async (argv) => {
      events.push(`run:${argv[0]}`);
      if (argv[0] === 'slow') await new Promise((resolve) => { openSlow = resolve; });
      events.push(`done:${argv[0]}`);
      return { argv, status: 0, stdout: '', stderr: '', ms: 0 };
    },
  });
  try {
    await waitFor(() => events.includes('done:b'), { label: 'both short scripts to finish' });
    const returnedWhileSlowRuns = events.filter((event) => event.startsWith('release:'));
    assert.equal(returnedWhileSlowRuns.length, 1,
      `exactly the finished worker returns its slot while slow still runs (events ${JSON.stringify(events)})`);
    assert.equal(typeof openSlow, 'function', 'and slow is genuinely still running, not finished');
    assert.ok(events.indexOf('done:b') < events.indexOf(returnedWhileSlowRuns[0]),
      `the returned slot belongs to the worker that finished its scripts (events ${JSON.stringify(events)})`);

    openSlow();
    await pool;
    const allReleased = events.filter((event) => event.startsWith('release:'));
    assert.equal(allReleased.length, 2, `both run slots are returned once the pool is done (events ${JSON.stringify(events)})`);
    assert.ok(events.indexOf('done:slow') < events.indexOf(allReleased[1]),
      `the long-tail worker keeps its slot until its script finishes (events ${JSON.stringify(events)})`);
  } finally {
    openSlow?.();
    await pool.catch(() => {});
  }
});

// A worker that finds nothing to claim never acquires -- one script means one run slot.
test('runPool with retainLease: a worker that finds no unclaimed script never acquires', async () => {
  let acquires = 0;
  const releases = [];
  const results = await runPool([['only']], process.cwd(), 4, {
    retainLease: true,
    acquireLease: async () => {
      acquires += 1;
      const id = acquires;
      return { release: () => { releases.push(id); return true; } };
    },
    runScriptImpl: async (argv) => ({ argv, status: 0, stdout: '', stderr: '', ms: 0 }),
  });
  assert.equal(acquires, 1, 'one script is one worker, hence exactly one acquisition');
  assert.deepEqual(releases, [1], 'and that one lease is returned once');
  assert.deepEqual(results.map((result) => result.argv[0]), ['only']);
});

// The retained path keeps the default path's outcome rules -- every acquired lease is still
// returned exactly once, and the pool rejects with the EXACT thrown script value.
test('runPool with retainLease still releases every acquired slot and rejects with the exact script-stage error', async () => {
  const thrown = Object.freeze(Object.assign(new Error('script refused'), { code: 'TEST_LINT_PARALLEL_SCRIPT_REFUSED' }));
  let acquires = 0;
  const releases = [];
  const pool = runPool([['boom'], ['waits']], process.cwd(), 2, {
    retainLease: true,
    acquireLease: async () => {
      acquires += 1;
      const id = acquires;
      return { release: () => { releases.push(id); return true; } };
    },
    runScriptImpl: async (argv, _cwd, { signal }) => {
      if (argv[0] === 'boom') throw thrown;
      await new Promise((resolve) => {
        signal.addEventListener('abort', resolve, { once: true });
        if (signal.aborted) resolve();
      });
      return { argv, status: 0, stdout: '', stderr: '', ms: 0 };
    },
  });
  const outcome = await pool.then(() => ({ status: 'fulfilled' }), (error) => ({ status: 'rejected', error }));
  assert.equal(outcome.status, 'rejected', 'a script-stage failure still rejects the pool');
  assert.equal(outcome.error, thrown, 'with the EXACT thrown value, by identity');
  assert.equal(acquires, 2, 'both workers took their run slot');
  assert.deepEqual([...releases].sort((a, b) => a - b), [1, 2], 'and every acquired lease is returned exactly once');
});


// ===========================================================================
// L1 lint-pool integration. FIRST-ROUND TESTS ONLY: these
// pin the frozen contract for the pool's inherited path -- ONE actual
// DelegatedSlotBroker over a private canonical world and the reviewed pure guard, the
// exact thrown acquisition/script value, an ordinary marker cleanup failure, and the new
// guard-uncertainty path. They never spawn a child (`runScriptImpl` is always injected)
// and never reach real process observation, so they stay in the 60 s unit tier; the
// entry-point cases that resolve a broker context/registry (real `ps`) live in
// tests-integration/test-runner-adapter-spawn.test.js.
// ===========================================================================

const { DelegatedSlotBroker, VERSION } = require('../tools/test-slot-delegation.js');
const { waitFor } = require('../tools/wait-for.js');
const { createPureLogicalMutationGuard } = require('./helpers/logical-mutation-guard.js');

const CODE_GUARD_CLEANUP = 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLEANUP';
const CODE_OWNER_CLOSED = 'TEST_RESOURCE_ADMISSION_BORROW_OWNER_CLOSED';


// A private canonical world whose DECLARED issuer is THIS process, so the real owner's own
// authority validation (filesystem, liveness probe, ancestry) accepts it with no injected seam.
function privateWorld(root, { slots = [0, 1], memoryBytes = 512 } = {}) {
  const dir = path.join(fs.realpathSync(root), 'slots');
  const record = {
    pid: process.pid,
    ppid: process.ppid,
    delegationNonce: 'b'.repeat(32),
    since: new Date().toISOString(),
    resource: { cpuSlots: slots.length, memoryBytes },
    resourceVersion: 2,
    delegationVersion: VERSION,
  };
  for (const slot of slots) {
    fs.mkdirSync(path.join(dir, String(slot)), { recursive: true });
    fs.writeFileSync(path.join(dir, String(slot), 'owner.json'), JSON.stringify(record));
  }
  return {
    dir,
    record,
    descriptor: {
      version: VERSION,
      dir,
      root: { issuer: record, slots: slots.map((slot) => ({ slot, owner: record, memoryBytes })) },
      chain: [],
      reservationCoverage: { cpuSlots: slots.length, memoryBytes: slots.length * memoryBytes },
      excludedPorts: [],
    },
  };
}


// A guard double over the reviewed pure seam: every callback really runs and really releases --
// nothing about the borrow/release machinery is faked -- but once `state.pending` its SNAPSHOT
// stops being a literal boolean proof and its teardown refuses. Those two are exactly the signals
// the owner reads as uncertainty, and the flags are genuinely ABSENT while pending, so one
// known-false flag can never be inferred as clean. Fault arming is one-way: a later wrapped call
// can never re-arm a fault the fixture has already healed.
function uncertainGuard({ poolDir, state }) {
  const inner = createPureLogicalMutationGuard({ poolDir });
  return {
    poolDir: inner.poolDir,
    tryRun: (callback) => inner.tryRun(callback),
    assertCurrent: (token) => inner.assertCurrent(token),
    snapshot() {
      const observed = inner.snapshot();
      if (!state.pending) return observed;
      const merged = { ...observed };
      delete merged.transactionPending;
      delete merged.closePending;
      return merged;
    },
    retryTeardown: () => (state.pending ? { ok: false, transactionPending: true, closePending: false } : inner.retryTeardown()),
    close: () => inner.close(),
  };
}


// Retains a promise's SETTLEMENT the moment it happens -- fulfilled value or rejected reason,
// falsy values included -- so a case can assert what ALREADY happened instead of awaiting a promise
// that a fail-fast path has already settled early. Attachment is immediate, so nothing is left
// unhandled.
function retainOutcome(promise, onSettle = null) {
  const outcome = { settled: false, status: 'pending', value: undefined };
  promise.then(
    (value) => { outcome.settled = true; outcome.status = 'fulfilled'; outcome.value = value; onSettle?.('fulfilled'); },
    (error) => { outcome.settled = true; outcome.status = 'rejected'; outcome.value = error; onSettle?.('rejected'); },
  );
  return outcome;
}


// ONE event-loop turn: enough for every reaction already queued on a settled promise to run to its
// snapshot point. This is not a sleep, not a performance bound and not a synchronization delay --
// it only drains work the runtime has already queued.
function oneTurn() {
  return new Promise((resolve) => { setImmediate(resolve); });
}


// The ACTUAL owner, instrumented for call order/counts only: every wrapped call still reaches the
// real implementation. `armAt: 'retry'` faults the guard AFTER the real failed-only retry has
// returned its own summary, so the pool sees a clean retry proof and an unprovable close -- the
// guard-only path with no release failure and no primary at all. The REAL retry/close and every
// ORIGIN loan release handle are retained so fixture teardown can drain the SAME owner without
// touching a wrapper, and arming is one-way.
function trackedOwner({ descriptor, state, armAt = null }) {
  return trackedOwnerWith({ descriptor, state, armAt });
}


// The SAME actual tracked owner, plus two ADDITIVE observations this round's controls need. Nothing
// here replaces an outcome: the acquire still rethrows whatever the real owner threw, and the release
// still returns whatever the real handle returned.
// acquireErrors the real rejection of an acquisition (with whether the caller's signal was ALREADY
// aborted when it arrived), so "the queued acquisition was really aborted" is an
// observation instead of an inference.
// refusals a release whose ORIGIN handle genuinely returned false (the guard refusal), so the
// fault is proven to have reached the real release path.
// healAtRetry the fixture heals ONLY at the owner's own failed-only retry by delegating to the
// RETAINED REAL retry, so the terminal proof it returns is genuinely clean.
function trackedOwnerWith({ descriptor, state, armAt = null, healAtRetry = false }) {
  const guardFactory = ({ poolDir }) => uncertainGuard({ poolDir, state });
  const owner = new DelegatedSlotBroker({
    descriptor,
    owner: { pid: process.pid, ppid: process.ppid },
    mutationGuardFactory: guardFactory,
  });
  const facts = {
    owner,
    realRetry: owner.retryFailedBorrows.bind(owner),
    realClose: owner.close.bind(owner),
    acquires: [],
    acquireErrors: [],
    releases: [],
    refusals: [],
    retries: [],
    closes: [],
    originReleases: [],
  };
  const realAcquire = owner.acquire.bind(owner);
  owner.acquire = async (options) => {
    facts.acquires.push(options);
    try {
      const held = await realAcquire(options);
      const origin = held.release;
      facts.originReleases.push(origin);
      held.release = () => {
        if (armAt === 'release' && !state.armedOnce) { state.armedOnce = true; state.pending = true; }
        facts.releases.push(owner.held());
        const ok = origin();
        if (ok === false) facts.refusals.push(owner.held());
        return ok;
      };
      return held;
    } catch (error) {
      facts.acquireErrors.push({ options, error, aborted: options?.signal?.aborted === true });
      throw error;
    }
  };
  owner.retryFailedBorrows = (...args) => {
    if (healAtRetry) { state.pending = false; state.healed = true; }
    const summary = facts.realRetry(...args);
    if (armAt === 'retry' && !state.armedOnce) { state.armedOnce = true; state.pending = true; }
    facts.retries.push(owner.held());
    return summary;
  };
  owner.close = (...args) => { facts.closes.push(owner.held()); return facts.realClose(...args); };
  return facts;
}


// Fixture teardown in the ONE order that cannot conceal an undrained owner: heal/disable the fault
// FIRST, release the SAME loan handles the owner handed out, then the RETAINED REAL retry/close
// (never the wrappers, which could re-arm the fault), and only then may the caller remove the world.
function drainTrackedOwner(facts, state) {
  if (!facts) return;
  state.pending = false;
  state.healed = true;
  for (const release of facts.originReleases) { try { release(); } catch { /* private-world cleanup only */ } }
  try { facts.realRetry?.(); } catch { /* private-world cleanup only */ }
  try { facts.realClose?.(); } catch { /* private-world cleanup only */ }
}


test('runPool retains the exact frozen acquisition error and joins the running sibling before its rejection', async () => {
  const events = [];
  const frozen = Object.freeze(Object.assign(new Error('admission rejected'), { code: 'TEST_RESOURCE_ADMISSION_LOGICAL_MUTATION_BUSY' }));
  let releaseSibling = null;
  const acquireLease = async () => {
    if (events.includes('acquired')) {
 // An explicit fence: this refusal has been HANDED to the pool, so what happens next is the
 // pool's own settlement behaviour, not the fixture's timing.
      events.push('refused');
      throw frozen;
    }
    events.push('acquired');
    return { release: () => { events.push('released'); return true; } };
  };
  const runScriptImpl = async (argv) => {
    if (argv[0] === 'sibling') {
      await new Promise((resolve) => { releaseSibling = resolve; });
      events.push('sibling-settled');
    }
    return { argv, status: 0, stdout: '', stderr: '', ms: 0 };
  };
  const pool = runPool([['sibling'], ['rejected']], process.cwd(), 2, { acquireLease, runScriptImpl });
 // The outcome is retained the MOMENT it happens, so a premature (fail-fast) rejection is a
 // recorded fact rather than something this case waits for.
  const outcome = retainOutcome(pool, (status) => events.push(`pool-${status}`));
  try {
    await waitFor(() => typeof releaseSibling === 'function', { label: 'the sibling script to start' });
    await waitFor(() => events.includes('refused'), { label: 'the second acquisition to be refused' });
 // Let every already-queued reaction of the refusal run: if the pool settled here, it settled
 // while its held sibling was still running.
    await oneTurn();
    assert.equal(outcome.settled, false,
      `the pool may not settle while its held sibling still runs (observed ${JSON.stringify(events)})`);
    assert.ok(!events.includes('released'), 'nor may its lease be released by a fail-fast path');
  } finally {
 // The case may never exit with a held worker: the sibling is always released and joined.
    releaseSibling?.();
    await pool.catch(() => {});
  }
  assert.equal(outcome.status, 'rejected');
  assert.equal(outcome.value, frozen, 'the EXACT frozen acquisition error is retained by identity');
  assert.ok(events.indexOf('released') < events.indexOf('pool-rejected'),
    `the held sibling is released and joined BEFORE the rejection surfaces (observed ${JSON.stringify(events)})`);
});


test('runPool retains a falsy thrown acquisition value instead of losing it', async () => {
  const pool = runPool([['a']], process.cwd(), 1, {
    acquireLease: async () => { throw undefined; },
    runScriptImpl: async (argv) => ({ argv, status: 0, stdout: '', stderr: '', ms: 0 }),
  });
  const outcome = retainOutcome(pool);
  await pool.catch(() => {});
  assert.equal(outcome.status, 'rejected', 'a falsy thrown value is still a rejection, never a silent success');
  assert.equal(outcome.value, undefined, 'an explicit thrown flag keeps a falsy primary instead of collapsing it into "no failure"');
});


test('runPool retains a throwing release as the EXACT thrown failure after the siblings settle', async () => {
  const events = [];
  const frozenRelease = Object.freeze(new Error('release refused'));
  let releaseSibling = null;
  let leaseCount = 0;
  const acquireLease = async () => {
    leaseCount += 1;
    const id = leaseCount;
    if (id === 2) return { release: () => { events.push('release-threw'); throw frozenRelease; } };
    return { release: () => { events.push('release:1'); return true; } };
  };
  const runScriptImpl = async (argv) => {
    if (argv[0] === 'sibling') {
      events.push('sibling-running');
      await new Promise((resolve) => { releaseSibling = resolve; });
      events.push('sibling-settled');
    }
    return { argv, status: 0, stdout: '', stderr: '', ms: 0 };
  };
  const pool = runPool([['sibling'], ['thrower']], process.cwd(), 2, { acquireLease, runScriptImpl });
  const outcome = retainOutcome(pool, (status) => events.push(`pool-${status}`));
  try {
    await waitFor(() => typeof releaseSibling === 'function', { label: 'the sibling script to start' });
 // The OTHER worker's release has already thrown: the fence the old fail-fast path would have used
 // to settle the pool while its held sibling was still running.
    await waitFor(() => events.includes('release-threw'), { label: 'the refusing release to run' });
    await oneTurn();
    assert.equal(outcome.settled, false,
      `a throwing release may not settle the pool while its held sibling still runs (observed ${JSON.stringify(events)})`);
    assert.ok(!events.includes('release:1'), 'and may not strand the held sibling lease');
  } finally {
    releaseSibling?.();
    await pool.catch(() => {});
  }
  assert.equal(outcome.status, 'rejected');
  assert.equal(outcome.value, frozenRelease,
    'the EXACT thrown release value is preserved -- never rewritten to the generic false-return cleanup Error');
  assert.ok(events.indexOf('release:1') < events.indexOf('pool-rejected'),
    `the held sibling is released and joined BEFORE the rejection surfaces (observed ${JSON.stringify(events)})`);

 // An extension (same registration, bounded): the SAME held-sibling shape, but the broker's
 // best-effort fairness hint is a PROPERTY GETTER that throws. Reading a hint must never disturb the
 // exact release primary nor the held-sibling join -- the existing primary assertions above stay.
  const hintEvents = [];
  let hintReleaseSibling = null;
  let hintLeases = 0;
  const hintAcquire = async () => {
    hintLeases += 1;
    if (hintLeases === 2) return { release: () => { hintEvents.push('release-threw'); throw frozenRelease; } };
    return { release: () => { hintEvents.push('release:1'); return true; } };
  };
  const hintRunScript = async (argv) => {
    if (argv[0] === 'sibling') {
      hintEvents.push('sibling-running');
      await new Promise((resolve) => { hintReleaseSibling = resolve; });
      hintEvents.push('sibling-settled');
    }
    return { argv, status: 0, stdout: '', stderr: '', ms: 0 };
  };
  const hostileHintBroker = {
    tenantId: 'gen9-hint',
    get completeWorkUnit() { throw new Error('fairness hint getter refused'); },
  };
  const hintPool = runPool([['sibling'], ['thrower']], process.cwd(), 2, {
    acquireLease: hintAcquire, runScriptImpl: hintRunScript, broker: hostileHintBroker,
  });
  const hintOutcome = retainOutcome(hintPool, (status) => hintEvents.push(`pool-${status}`));
  try {
    await waitFor(() => typeof hintReleaseSibling === 'function', { label: 'the hint sibling script to start' });
    await waitFor(() => hintEvents.includes('release-threw'), { label: 'the hint refusing release to run' });
    await oneTurn();
    assert.equal(hintOutcome.settled, false,
      `a throwing fairness-hint getter may not settle the pool while a held sibling still runs (observed ${JSON.stringify(hintEvents)})`);
    assert.ok(!hintEvents.includes('release:1'), 'nor may it strand the held sibling lease');
  } finally {
    hintReleaseSibling?.();
    await hintPool.catch(() => {});
  }
  assert.equal(hintOutcome.status, 'rejected', 'the pool still rejects');
  assert.equal(hintOutcome.value, frozenRelease,
    'with the EXACT thrown release primary -- the hint getter never replaces it');
  assert.ok(hintEvents.indexOf('release:1') < hintEvents.indexOf('pool-rejected'),
    `and the held sibling is released and joined BEFORE the rejection (observed ${JSON.stringify(hintEvents)})`);
});


test('runPool keeps the existing generic cleanup Error for a literal false release', async () => {
  const pool = runPool([['a']], process.cwd(), 1, {
    acquireLease: async () => ({ release: () => false }),
    runScriptImpl: async (argv) => ({ argv, status: 0, stdout: '', stderr: '', ms: 0 }),
  });
  const outcome = retainOutcome(pool);
  await pool.catch(() => {});
  assert.equal(outcome.status, 'rejected');
  assert.equal(outcome.value.message, 'lint-parallel: failed to release script reservation',
    'a literal false release keeps the existing generic cleanup Error');
});


test('runPool over the actual inherited owner releases every loan through the same handle, returns the complete array, and leaves the owner terminal', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-parallel-owner-'));
  const state = { pending: false, healed: false, armedOnce: false };
 // The FACT holder and the world are retained OUTSIDE the try: a RED case must still be able to
 // drain the SAME owner through the SAME handles before the world is removed.
  const facts = trackedOwner({ descriptor: privateWorld(tmpRoot, { slots: [0, 1] }).descriptor, state });
  try {
    const results = await runPool(
      [['one'], ['two'], ['three']], process.cwd(), 2,
      {
        delegatedOwner: facts.owner,
        acquireLease: async ({ signal }) => facts.owner.acquire({ resource: { cpuSlots: 1 }, signal }),
        runScriptImpl: async (argv) => ({ argv, status: argv[0] === 'two' ? 1 : 0, stdout: '', stderr: '', ms: 0 }),
      },
    );
    assert.equal(results.length, 3, 'the complete array is returned -- never a sparse or partial result');
    assert.deepEqual(results.map((result) => result.status), [0, 1, 0]);
    assert.equal(facts.acquires.length, 3, 'every script borrowed exactly once, through the owner');
    assert.ok(facts.acquires.every((options) => options.resource?.cpuSlots === 1), 'each borrow is exactly ONE CPU');
    assert.equal(facts.releases.length, 3, 'every loan is released through the same handle');
    assert.ok(facts.releases.every((heldWhileReleased) => heldWhileReleased >= 1), 'and each release happens while its own loan was still held');
    assert.deepEqual(facts.retries, [0], 'the failed-only retry runs exactly once, after every worker settled');
    assert.deepEqual(facts.closes, [0], 'the owner is closed exactly once, with no live sibling loan');
    assert.throws(() => facts.owner.borrowUpTo({ max: 1 }), { code: CODE_OWNER_CLOSED }, 'the SAME owner is terminal afterwards');
    const delegationRoot = path.join(facts.owner.descriptor.dir, 'delegations');
    const leftovers = fs.existsSync(delegationRoot)
      ? fs.readdirSync(delegationRoot).flatMap((issuer) => fs.readdirSync(path.join(delegationRoot, issuer)).filter((entry) => /^\d+$/.test(entry)))
      : [];
    assert.deepEqual(leftovers, [], 'no logical claim is left behind');
  } finally {
    drainTrackedOwner(facts, state);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('runPool: guard-only uncertainty with no proven native failure is the typed admission failure, even when a script reports status 1', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-parallel-guard-'));
  const state = { pending: false, healed: false, armedOnce: false };
  const facts = trackedOwner({ descriptor: privateWorld(tmpRoot, { slots: [0, 1] }).descriptor, state, armAt: 'retry' });
  try {
 // The fault is installed AFTER the real retry returned its own summary, so the pool observes a
 // clean retry proof and an unprovable close: guard-only doubt, no release failure, no primary.
    const pool = runPool([['one'], ['two']], process.cwd(), 2, {
      delegatedOwner: facts.owner,
      acquireLease: async ({ signal }) => facts.owner.acquire({ resource: { cpuSlots: 1 }, signal }),
      runScriptImpl: async (argv) => ({ argv, status: argv[0] === 'two' ? 1 : 0, stdout: '', stderr: '', ms: 0 }),
    });
    await assert.rejects(pool, (error) => {
      assert.equal(error.code, CODE_GUARD_CLEANUP, `the typed shared admission code (observed ${error.code})`);
      assert.equal(error.message, 'lint-parallel: the logical reservation guard could not prove its rollback', 'ONE fixed, detail-free message');
      assert.equal(error.details, undefined, 'no recovery object may masquerade as timeout details');
      assert.equal(error.cause, undefined, 'no raw guard internals in a cause chain');
      return true;
    });
    assert.equal(facts.releases.length, 2, 'both loans were still released positively through the owner');
    assert.ok(facts.releases.every((heldWhileReleased) => heldWhileReleased >= 1), 'neither release was skipped or retried');
    assert.deepEqual(facts.closes, [0], 'close ran exactly once');
    assert.equal(facts.owner.held(), 0, 'no successful loan is released implicitly by the guard path');
  } finally {
 // Drain the REAL owner through the SAME handles before the world is removed: an owner left with a
 // recorded uncertainty keeps its own exit listener, which is not this test's to leave installed.
 // The retained REAL retry/close are used so no wrapper can re-arm the fault.
    drainTrackedOwner(facts, state);
    assert.equal(facts.owner.held(), 0, 'the fixture drain releases every retained loan');
    assert.equal(facts.owner.snapshotRecovery().guardPending, false, 'and leaves no recorded uncertainty behind');
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


// ===========================================================================
// Pure pool controls (SPEC gaps the controls above do not cover). Still 60 s unit tier:
// no child is spawned, `runScriptImpl` and the injected lease path are pure promises, and the only
// real machinery is the ACTUAL tracked owner over a private canonical world with the reviewed pure
// guard. Both are authored RED against the frozen source.
// ===========================================================================


test('runPool: a guard refusal OBSERVED AT RELEASE TIME stays sticky even when the terminal retry/close/live proof is healed clean', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-parallel-release-proof-'));
  const state = { pending: false, healed: false, armedOnce: false };
  let facts = null;
  try {
    const world = privateWorld(tmpRoot, { slots: [0] });
 // `armAt: 'release'` faults the guard at the loan's release, so the SAME public release handle
 // refuses; `healAtRetry` heals ONLY inside the pool's own final failed-only retry, which delegates
 // to the RETAINED REAL retry -- so every terminal proof the pool later reads is genuinely clean.
    facts = trackedOwnerWith({ descriptor: world.descriptor, state, armAt: 'release', healAtRetry: true });
    const pool = runPool([['only']], process.cwd(), 1, {
      delegatedOwner: facts.owner,
      acquireLease: async ({ signal }) => facts.owner.acquire({ resource: { cpuSlots: 1 }, signal }),
      runScriptImpl: async (argv) => ({ argv, status: 0, stdout: '', stderr: '', ms: 0 }),
    });
    const outcome = retainOutcome(pool);
    await pool.catch(() => {});

    assert.equal(outcome.status, 'rejected', `the pool must reject (observed ${outcome.status})`);
 // This fixture refuses a RAW release, so the outcome is the
 // fixed logical-release-cleanup admission failure, NOT the guard-only code.
    assert.equal(outcome.value && outcome.value.code, CODE_LOGICAL_RELEASE_CLEANUP,
      `release-time uncertainty must surface as the fixed typed admission failure (observed ${outcome.value && outcome.value.code}: ${outcome.value && outcome.value.message})`);
    assert.equal(outcome.value && outcome.value.message, LOGICAL_RELEASE_MESSAGE,
      'ONE fixed, detail-free message');

 // The fault and the refusal really happened, and only through the ONE handle the owner handed out.
    assert.equal(state.armedOnce, true, 'the guard fault really armed at the release');
 // The SAME retained handle is retried ONCE after every worker settled, so the real in-process
 // attempt count is the initial refusal plus that one bounded retry -- never more.
    assert.equal(facts.refusals.length, 2, 'the SAME public release handle really returned false, initial + one bounded retry');
    assert.equal(facts.releases.length, 2, 'exactly TWO in-process release attempts: the initial call and the one bounded retry');
    assert.equal(facts.originReleases.length, 1, 'through the one retained origin handle');
    assert.equal(facts.retries.length, 1, 'the final failed-only retry ran exactly once');
    assert.equal(facts.closes.length, 1, 'and close ran exactly once');
    assert.equal(facts.closes[0], 1, 'with the refused loan still retained (ordinary clean active-loans)');

 // ... and the terminal proof really IS clean afterwards: the doubt was observed at release time
 // and is sticky, so a later healed observation must not demote it.
    assert.equal(facts.owner.snapshotRecovery().guardPending, false, 'the terminal live proof is healed clean');
    assert.equal(facts.owner.snapshotRecovery().pending.length, 0, 'with no pending failed claim');
    assert.ok(facts.owner.held() >= 1, 'the SAME owner still holds the retained loan');
  } finally {
 // Heal, release the SAME retained handle, then the retained REAL retry/close, then the world.
    drainTrackedOwner(facts, state);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('runPool: a queued sibling acquisition aborted by the guard path is not promoted into an independent primary', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-parallel-queued-abort-'));
  const state = { pending: false, healed: false, armedOnce: false };
  const order = [];
  const scriptRuns = [];
  let releaseFirst = null;
  let facts = null;
  let pool = null;
  try {
 // ONE CPU slot and TWO workers: the first worker takes the only slot, so the second acquisition
 // genuinely contends for it through the ACTUAL owner's own exact-acquisition policy.
    const world = privateWorld(tmpRoot, { slots: [0] });
    facts = trackedOwnerWith({ descriptor: world.descriptor, state, armAt: 'release', healAtRetry: true });
 // Test-local ORDER recorder: it only records, then delegates to the wrappers installed by the
 // fixture, so the retry/close the pool sees are still the real ones (and the real heal).
    const innerRetry = facts.owner.retryFailedBorrows;
    facts.owner.retryFailedBorrows = (...args) => {
      order.push(`retry:runs=${scriptRuns.length}:acquires=${facts.acquires.length}:errors=${facts.acquireErrors.length}`);
      return innerRetry(...args);
    };
    const innerClose = facts.owner.close;
    facts.owner.close = (...args) => {
      order.push(`close:runs=${scriptRuns.length}:acquires=${facts.acquires.length}:errors=${facts.acquireErrors.length}`);
      return innerClose(...args);
    };
    pool = runPool([['first'], ['queued']], process.cwd(), 2, {
      delegatedOwner: facts.owner,
      acquireLease: async ({ signal }) => facts.owner.acquire({ resource: { cpuSlots: 1 }, signal }),
      runScriptImpl: async (argv) => {
        scriptRuns.push(argv[0]);
        order.push(`run:${argv[0]}`);
 // An explicit deferred fence: the first script cannot settle until this case says so.
        if (argv[0] === 'first') await new Promise((resolve) => { releaseFirst = resolve; });
        order.push(`settle:${argv[0]}`);
        return { argv, status: 0, stdout: '', stderr: '', ms: 0 };
      },
    });
    const outcome = retainOutcome(pool);
    try {
      await waitFor(() => scriptRuns.length === 1, { label: 'the first script to be really running' });
 // The second acquisition has been handed to the ACTUAL owner while the only loan is still held,
 // and it is still PENDING (real contention), so nothing here is a timing guess.
      await waitFor(() => facts.acquires.length === 2, { label: 'the queued second acquisition to reach the actual owner' });
      await oneTurn();
      assert.equal(facts.acquireErrors.length, 0, 'the queued acquisition is genuinely still waiting, not failed');
      assert.equal(scriptRuns.length, 1, 'and the second script has not started');
      releaseFirst?.();
      releaseFirst = null;
      await pool.catch(() => {});
    } finally {
      releaseFirst?.();
      await pool.catch(() => {});
    }

    assert.equal(outcome.status, 'rejected', `the pool must reject (observed ${outcome.status})`);
 // A RAW release refusal is the fixed logical-release-cleanup
 // admission failure, never the abort and never the guard-only code.
    assert.equal(outcome.value && outcome.value.code, CODE_LOGICAL_RELEASE_CLEANUP,
      `the release-cleanup path must stay typed, never the abort (observed ${outcome.value && outcome.value.code}: ${outcome.value && outcome.value.message})`);
    assert.notEqual(outcome.value, null, 'the rejection carries a real error value');
 // The queued rejection is OBSERVED, never hidden: it is the real owner's own rejection, with the
 // pool's signal already aborted by the guard-induced cancellation.
    assert.equal(facts.acquireErrors.length, 1, 'the queued owner rejection really happened');
    assert.equal(facts.acquireErrors[0].aborted, true, 'with the pool signal already aborted');
    assert.equal(facts.acquireErrors[0].error && facts.acquireErrors[0].error.name, 'AbortError',
      'and it is the REAL queued abort rejection, never a fabricated or skipped-lease fake');
    assert.deepEqual(scriptRuns, ['first'], 'the second script never ran');
    assert.equal(state.armedOnce, true, 'the guard fault really armed at the first loan release');
 // Initial refusal plus the one bounded same-handle post-join retry.
    assert.equal(facts.refusals.length, 2, 'that release really refused, initial + one bounded retry');
    assert.equal(facts.retries.length, 1, 'the final failed-only retry ran exactly once');
    assert.equal(facts.closes.length, 1, 'and close ran exactly once');
 // Finalization happened ONLY after both acquisitions and the running task had settled.
    assert.ok(order.includes('retry:runs=1:acquires=2:errors=1'),
      `the final retry observed both acquisitions settled and the task settled (order: ${JSON.stringify(order)})`);
    assert.ok(order.includes('close:runs=1:acquires=2:errors=1'),
      `and so did the one close (order: ${JSON.stringify(order)})`);
    assert.ok(order.indexOf('settle:first') < order.indexOf('retry:runs=1:acquires=2:errors=1'),
      'the running task settled before the final retry');
  } finally {
    releaseFirst?.();
    await pool?.catch(() => {});
    drainTrackedOwner(facts, state);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


// ===========================================================================
// Callers. Still the 60 s unit tier: `runScriptImpl` is always injected (no child is ever spawned) and
// the only real machinery is the ACTUAL delegated owner over a private canonical world with the
// reviewed pure guard. No server, no `ps`, no in-tree write.
// ===========================================================================

const { isAdmissionError, ADMISSION_EXIT_CODE } = require('../tools/test-slot-broker.js');

const CODE_LOGICAL_RELEASE_CLEANUP = 'TEST_RESOURCE_ADMISSION_LOGICAL_RELEASE_CLEANUP';
const LOGICAL_RELEASE_MESSAGE = 'lint-parallel: logical reservation cleanup is unverified';

// The ACTUAL delegated owner over a private canonical world, with ONE real filesystem refusal of the
// FIRST canonical marker removal inside that world. Nothing about the borrow/release machinery is
// faked: the SAME public handle genuinely refuses once, the fault heals before that handle's next
// call (never a doctored counter), and the retry then genuinely completes the removal.
function ownerWithOneShotRemovalRefusal({ descriptor, worldDir }) {
  const fault = { armed: true, refusals: 0, removals: 0 };
  const isMarker = (target) => String(target).startsWith(`${worldDir}${path.sep}delegations${path.sep}`);
  const fsImpl = {
    ...fs,
    rmSync(target, ...args) {
      if (fault.armed && isMarker(target)) {
        fault.armed = false;
        fault.refusals += 1;
        const error = new Error('EACCES: injected one-shot refusal of a canonical logical marker removal');
        error.code = 'EACCES';
        throw error;
      }
      const result = fs.rmSync(target, ...args);
      if (isMarker(target)) fault.removals += 1;
      return result;
    },
  };
  const owner = new DelegatedSlotBroker({
    descriptor,
    owner: { pid: process.pid, ppid: process.ppid },
    fsImpl,
    mutationGuardFactory: ({ poolDir }) => createPureLogicalMutationGuard({ poolDir }),
  });
  const facts = {
    owner,
    fault,
    ordering: [],
    origins: [],
    releaseValues: [],
    refusals: [],
    retries: [],
    closes: [],
    realRetry: owner.retryFailedBorrows.bind(owner),
    realClose: owner.close.bind(owner),
  };
  const realAcquire = owner.acquire.bind(owner);
  const realSnapshot = owner.snapshotRecovery.bind(owner);
  owner.acquire = async (options) => {
    const held = await realAcquire(options);
    const index = facts.origins.push(held.release);
    held.release = () => {
      facts.ordering.push(`release:${index}`);
      const value = facts.origins[index - 1]();
      facts.releaseValues.push(value);
      if (value === false) facts.refusals.push(index);
      return value;
    };
    return held;
  };
  owner.retryFailedBorrows = (...args) => {
    facts.ordering.push('retry');
    const summary = facts.realRetry(...args);
    facts.retries.push(owner.held());
    return summary;
  };
  owner.close = (...args) => {
    facts.ordering.push('close');
    const result = facts.realClose(...args);
    facts.closes.push(owner.held());
    return result;
  };
  owner.snapshotRecovery = (...args) => { facts.ordering.push('snapshot'); return realSnapshot(...args); };
  return facts;
}


// AWAITED subtests on purpose: every primary form x cleanup cell is actually OBSERVED, instead of the
// first failing cell hiding the rest behind one aborting test.
test('L2 callers: runPool preserves an exact frozen/falsy operation primary through every lease cleanup outcome on the root/injected path', async (t) => {
  const frozenRelease = Object.freeze(new Error('release refused'));
  const primaries = [
    { label: 'frozen Error', value: Object.freeze(Object.assign(new Error('script refused'), { code: 'TEST_L2_POOL_PRIMARY' })) },
    { label: 'undefined', value: undefined },
    { label: 'null', value: null },
    { label: '0', value: 0 },
  ];
  for (const primary of primaries) {
    for (const cleanup of ['positive', 'literal-false', 'thrown']) {
      await t.test(`${primary.label} x ${cleanup}`, async () => {
        const releaseValues = [];
        const pool = runPool([['a']], process.cwd(), 1, {
          acquireLease: async () => ({
            release: () => {
              if (cleanup === 'literal-false') { releaseValues.push(false); return false; }
              if (cleanup === 'thrown') { releaseValues.push('threw'); throw frozenRelease; }
              releaseValues.push(true);
              return true;
            },
          }),
          runScriptImpl: async () => { throw primary.value; },
        });
        const outcome = retainOutcome(pool);
        await pool.catch(() => {});
        assert.equal(outcome.status, 'rejected', 'the genuine operation primary is the outcome');
        assert.equal(outcome.value, primary.value, 'the EXACT primary survives by identity');
        assert.equal(releaseValues.length, 1, 'exactly one release attempt reaches the one lease');
        assert.equal(outcome.settled, true, 'the outcome is settled, not merely pending');
      });
    }
  }
});


// L2: the one-shot filesystem refusal fixture's OWN teardown. Heal/disable the fixture's fault, then
// release the EXACT origin handles it handed out, then run the RETAINED REAL retry/close, and only
// then require a POSITIVELY successful close, a clean live recovery and zero held loans. Anything else
// keeps the world on disk and fails the case -- a blanket catch must never hide an undrained owner.
function drainOneShotOwnerVerified(facts) {
  if (!facts) return { verified: true, close: null, summary: null, held: null };
  facts.fault.armed = false;
  for (const release of facts.origins) { try { release(); } catch { /* verified below */ } }
  try { facts.realRetry?.(); } catch { /* verified below */ }
  let close = null;
  try { close = facts.realClose?.(); } catch { close = null; }
  let summary = null;
  try { summary = facts.owner.snapshotRecovery(); } catch { summary = null; }
  let held = null;
  try { held = facts.owner.held(); } catch { held = null; }
  const verified = Boolean(close) && close.ok === true
    && Boolean(summary) && summary.ok === true && summary.guardPending === false
    && Array.isArray(summary.pending) && summary.pending.length === 0
    && held === 0;
  return { verified, close, summary, held };
}

test('L2 callers: pool cancellation classification cannot replace an unreadable genuine acquisition rejection', async (t) => {
  for (const field of ['name', 'code']) {
    await t.test(`throwing ${field} getter`, async () => {
      let reads = 0;
      const primary = { name: 'Original' };
      Object.defineProperty(primary, field, { get() { reads += 1; throw new Error('secondary classification fault'); } });
      Object.freeze(primary);
      let acquires = 0;
      const pending = runPool([['first'], ['queued']], os.tmpdir(), 2, {
        acquireLease: async ({ signal }) => {
          if (++acquires === 1) return { release: () => false };
          return new Promise((_resolve, reject) => {
            const fail = () => reject(primary);
            signal.addEventListener('abort', fail, { once: true });
            if (signal.aborted) { signal.removeEventListener('abort', fail); fail(); }
          });
        },
        runScriptImpl: async (argv) => ({ argv, status: 0, stdout: '', stderr: '', ms: 0 }),
      });
      const outcome = retainOutcome(pending);
      await pending.catch(() => {});
      assert.equal(acquires, 2);
      assert.equal(outcome.status, 'rejected');
      assert.ok(outcome.value === primary, 'unreadable cancellation metadata must preserve the exact genuine primary');
      assert.equal(reads, 1);
    });
  }
});


test('L2 callers: runPool retries a refused logical handle once, on the SAME handle, after every worker settled and before the failed-borrow retry and the one strict close', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-parallel-l2-retry-'));
  let facts = null;
  let bodyError = null;
  try {
    const world = privateWorld(tmpRoot, { slots: [0] });
    facts = ownerWithOneShotRemovalRefusal({ descriptor: world.descriptor, worldDir: world.dir });
    const pool = runPool([['only']], process.cwd(), 1, {
      delegatedOwner: facts.owner,
      acquireLease: async ({ signal }) => facts.owner.acquire({ resource: { cpuSlots: 1 }, signal }),
      runScriptImpl: async (argv) => ({ argv, status: 0, stdout: '', stderr: '', ms: 0 }),
    });
    const outcome = retainOutcome(pool);
    await pool.catch(() => {});

 // The refusal and the retry are both ACTUAL filesystem facts on the SAME handle object.
    assert.equal(facts.fault.refusals, 1, 'the one-shot filesystem refusal really happened');
    assert.equal(facts.releaseValues.length, 2,
      `the same handle was called exactly once more (observed ${JSON.stringify(facts.releaseValues)})`);
    assert.deepEqual(facts.releaseValues, [false, true],
      'the raw logical release proof is the literal boolean: refused, then positively completed');
    assert.ok(facts.fault.removals >= 1, 'and the canonical marker really was removed on that retry');

    assert.equal(facts.retries.length, 1, 'the existing failed-borrow retry still ran exactly once');
    assert.equal(facts.closes.length, 1, 'and the owner was closed exactly once');
    assert.equal(facts.closes[0], 0,
      'with no live loan left -- the close is positively strict, never an accepted active-loans refusal');
    assert.equal(facts.owner.held(), 0, 'no successful loan is retained afterwards');

    const order = facts.ordering;
    const last = (needle) => order.lastIndexOf(needle);
    const first = (needle) => order.indexOf(needle);
    assert.ok(last('release:1') !== -1 && last('release:1') < first('retry'),
      `both same-handle attempts precede the failed-borrow retry (order ${JSON.stringify(order)})`);
    assert.ok(first('retry') < first('close'),
      `and the strictly observed close runs after it (order ${JSON.stringify(order)})`);
    assert.ok(last('snapshot') > first('close'),
      `the live snapshot proof is read after that close (order ${JSON.stringify(order)})`);

    assert.equal(outcome.status, 'rejected',
      `a cleanup that was ever unverified stays unqualified even though the retry healed it (observed ${outcome.status})`);
    assert.equal(outcome.value && outcome.value.code, CODE_LOGICAL_RELEASE_CLEANUP,
      `the fixed caller-specific code (observed ${outcome.value && (outcome.value.code || outcome.value.message)})`);
    assert.equal(outcome.value && outcome.value.message, LOGICAL_RELEASE_MESSAGE, 'ONE fixed, detail-free message');
    assert.equal(isAdmissionError(outcome.value), true, 'this is an admission failure');
    assert.equal(ADMISSION_EXIT_CODE, 3, 'and the shared admission exit code is 3');
  } catch (error) {
    bodyError = error;
  }
 // Teardown runs AFTER the production outcome/order assertions above, and the world is deleted ONLY
 // once the owner proved positive closure with zero held loans.
  const drained = drainOneShotOwnerVerified(facts);
  if (!drained.verified) {
    throw new Error(`L2 one-shot-refusal cleanup: the delegated owner could not be positively drained (close=${JSON.stringify(drained.close)}, held=${String(drained.held)}, summary=${JSON.stringify(drained.summary)})${bodyError ? `; earlier failure: ${bodyError.message}` : ''}; world retained: ${tmpRoot}`);
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  if (bodyError) throw bodyError;
});

// The content-keyed result store refuses to cache a run that was
// KILLED BY A SIGNAL -- a killed process reached no verdict about the tree, and replaying it later
// would serve a bogus FAIL. The only place that fact exists is the exit signal `runScript` observed:
// `close`'s code is null there and the run's status is coerced to 1, which is indistinguishable from
// a real exit 1. This pins the field the store reads, so the rule cannot silently become vacuous.
test('runScript reports the exit signal, so a killed script is distinguishable from a failing one', async () => {
  const killed = await runScript([process.execPath, '-e', "process.kill(process.pid, 'SIGKILL');"], process.cwd());
  assert.equal(killed.status, 1, 'a signal death still reports a nonzero status');
  assert.equal(killed.signal, 'SIGKILL', 'and names the signal it died of');

  const failed = await runScript([process.execPath, '-e', 'process.exitCode = 1;'], process.cwd());
  assert.equal(failed.status, 1);
  assert.equal(failed.signal, null, 'an ordinary exit 1 reports no signal at all');
});

// `--only <cmd>` (repeatable) is the flag tools/lint-changed.js drives this runner with: only the named
// entries run, in CONFIG ORDER, and a name this chain does not carry is a USAGE ERROR -- an empty run
// would report a clean tree for lint work that was asked for and never done.
test('--only runs just the named entries, in config order; an unknown name is a usage error', () => {
  const tmpRoot = makeTempProject();
  try {
    const a = markerScript(tmpRoot, 'only-a', 0);
    const b = markerScript(tmpRoot, 'only-b', 1);
    const c = markerScript(tmpRoot, 'only-c', 0);
    const configPath = writeConfig(tmpRoot, [a, b, c]);

 // Names are given out of order: the run follows CONFIG order, not the request order.
    const result = spawnLint([
      '--config', configPath, '--only', c.argv.join(' '), '--only', a.argv.join(' '),
    ], tmpRoot);

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.ok(fs.existsSync(a.marker), 'the first named entry ran');
    assert.ok(fs.existsSync(c.marker), 'the second named entry ran');
    assert.ok(!fs.existsSync(b.marker), 'the entry nobody named never ran');
    assert.ok(result.stdout.indexOf(a.argv.join(' ')) < result.stdout.indexOf(c.argv.join(' ')), 'config order');
    assert.match(result.stdout, /\[lint-parallel\] 2 scripts, 0 failed, wall \d+ms/);
    assert.ok(!result.stdout.includes(b.argv.join(' ')), 'the unnamed entry is not reported at all');

 // An unknown name is a usage error that NAMES it (exit 1), never a silently-clean empty run.
    const unknown = spawnLint([
      '--config', configPath, '--only', 'node not-a-chain-entry.js',
    ], tmpRoot);
    assert.equal(unknown.status, 1, unknown.stdout + unknown.stderr);
    assert.match(unknown.stderr, /--only names no entry of this chain: node not-a-chain-entry\.js/);
    assert.match(unknown.stderr, /usage: lint-parallel\.js --config/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// `--json <path>` ALSO writes the per-entry report tools/lint-changed.js reads:
// one row per entry, in config order, with the verdict, the violation lines, and the entry's own
// remedy. Without --json nothing is written (today's run, byte for byte).
test('--json writes the per-entry report (and no --json writes nothing)', () => {
  const tmpRoot = makeTempProject();
  try {
    const red = { argv: [process.execPath, '-e', "process.stdout.write('  - ALPHA-VIOLATION\\n'); process.exitCode = 1;"] };
    const green = { argv: [process.execPath, '-e', "process.stdout.write('green\\n');"] };
    const remedy = 'Delete the ALPHA-VIOLATION site.';
    const entries = {
      [red.argv.join(' ')]: { remedy, doc: 'AGENTS.md' },
      [green.argv.join(' ')]: { remedy: 'never printed for a PASS row' },
    };
    const configPath = writeChainConfig(tmpRoot, [red, green], entries);
    const jsonPath = path.join(tmpRoot, 'report.json');

    const result = spawnLint([
      '--config', configPath, '--only', red.argv.join(' '), '--only', green.argv.join(' '), '--json', jsonPath,
    ], tmpRoot);

    assert.equal(result.status, 1, result.stdout + result.stderr);
    const rows = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(rows.length, 2, JSON.stringify(rows));
    assert.deepEqual(rows.map((row) => row.cmd), [red.argv.join(' '), green.argv.join(' ')], 'config order');
    assert.deepEqual(
      { ...rows[0], ms: typeof rows[0].ms },
      {
        cmd: red.argv.join(' '),
        status: 1,
        verdict: 'FAIL',
        cached: false,
        introduced: ['ALPHA-VIOLATION'],
        preExisting: 0,
        fix: remedy,
        doc: 'AGENTS.md',
        ms: 'number',
      },
    );
    assert.equal(rows[1].verdict, 'PASS');
    assert.equal(rows[1].status, 0);
    assert.deepEqual(rows[1].introduced, [], 'a PASS row introduces nothing');
    assert.equal(rows[1].cached, false);
    assert.equal(rows[1].doc, null, 'an entry with no doc reports null, never a missing key');

 // Without --json the file is simply not written; a second run without it leaves nothing behind.
    fs.rmSync(jsonPath);
    const bare = spawnLint(['--config', configPath, '--only', green.argv.join(' ')], tmpRoot);
    assert.equal(bare.status, 0, bare.stdout + bare.stderr);
    assert.equal(fs.existsSync(jsonPath), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
