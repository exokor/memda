'use strict';

// A LANDING run that was granted fewer host slots than it asked for keeps
// requesting the difference through the normal WAITING acquisition while its own pool works, and the
// pool grows one worker per slot that arrives. The defect: a landing train's admission lint logs
// `[slot-broker] waiting for a host slot (capacity ...)` and then `[lint-parallel] using 1
// workers` -- the admission lint got one worker while the train gate's own lint got many.
//
// The pool is driven directly (runPool) with injected lease seams, so "a slot arrives" is a promise
// this test resolves, never a real host slot; and one end-to-end `main()` run shows the wiring
// through a real broker: a SESSION run keeps its grant, and a landing run names the width it is
// growing to.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { main: lintParallelMain, runPool } = require('../tools/lint-parallel.js');
const LINT_PARALLEL_WORKERS_ENV = 'LINT_PARALLEL_WORKERS';
const { HostSlotBroker } = require('../tools/test-slot-broker.js');
const { DESCRIPTOR_ENV } = require('../tools/test-slot-delegation.js');
const { CONTEXT_ENV, DIR_ENV, PROTOCOL_ENV } = require('../tools/test-broker-context.js');
const { waitFor } = require('../tools/wait-for.js');

function alwaysIdleCpus() {
  let idle = 0;
  return () => {
    idle += 1000;
    return [{ times: { user: 0, nice: 0, sys: 0, idle, irq: 0 } }];
  };
}

function makeTempProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lint-parallel-landing-'));
}

function writeConfig(tmpRoot, scripts) {
  const configPath = path.join(tmpRoot, 'lint-chain.json');
  fs.writeFileSync(configPath, JSON.stringify({ scripts }, null, 2));
  return configPath;
}

function markerScript(tmpRoot, name) {
  const marker = path.join(tmpRoot, `${name}.marker`);
  return { argv: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`], marker };
}

// A lease double: `descriptor` is absent (an injected runScriptImpl never reads one) and `release()`
// records itself so the test can prove every slot came back.
function makeLease(label, released, waiters) {
  const lease = { label, release() { released.push(label); } };
 // A WAITING acquisition: it stays pending until the test resolves it with this lease, and rejects
 // with the standard AbortError when its own signal fires -- exactly the broker's own contract.
  lease.wait = (signal) => new Promise((resolve, reject) => {
    lease.resolve = resolve;
    waiters.push(lease);
    signal?.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  });
  return lease;
}

test('a landing run granted 1 of 4 grows to 4 workers as slots free, and every slot is released', async () => {
  const scriptCount = 4;
  const released = [];
  const waiters = [];
  let active = 0;
  let maxActive = 0;
  let created = 0;
  const scripts = Array.from({ length: scriptCount }, (_, i) => [process.execPath, '-e', `void ${i}`]);
  const acquireGrowth = ({ signal }) => {
    const lease = makeLease(`growth-${created += 1}`, released, waiters);
 // ONE outstanding request at a time: the next is only asked for after this one resolves.
    const pending = lease.wait(signal);
    setTimeout(() => lease.resolve(lease), 5);
    return pending;
  };

  const results = await runPool(scripts, process.cwd(), 1, {
    retainLease: true,
    acquireLease: async () => makeLease('grant-1', released, waiters),
    growTo: 4,
    acquireGrowth,
    runScriptImpl: async (argv) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
 // A CAUSAL barrier, never a delay: every script blocks until the pool has dispatched the width
 // under test, so `maxActive` is a fact about this pool's dispatch, not about this host's speed.
      await waitFor(() => maxActive >= scriptCount, { intervalMs: 5, label: 'the pool dispatched its growth width' });
      active -= 1;
      return { argv, status: 0, stdout: '', stderr: '', ms: 0 };
    },
  });

  assert.equal(results.length, scriptCount, 'every script ran');
  assert.equal(maxActive, 4, `the pool grew to the width it asked for (saw ${maxActive} concurrent workers)`);
  assert.equal(created, 3, 'exactly the three missing slots were requested -- one at a time');
  assert.equal(waiters.length, 3, 'each request went through the WAITING acquisition');
  assert.deepEqual([...released].sort(), ['grant-1', 'growth-1', 'growth-2', 'growth-3'], 'every granted slot came back');
});

test('a session run (no growTo) stays at its grant', async () => {
  const released = [];
  const waiters = [];
  let active = 0;
  let maxActive = 0;
  const scripts = Array.from({ length: 4 }, (_, i) => [process.execPath, '-e', `void ${i}`]);
  const results = await runPool(scripts, process.cwd(), 1, {
    retainLease: true,
    acquireLease: async () => makeLease('grant-1', released, waiters),
    runScriptImpl: async (argv) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return { argv, status: 0, stdout: '', stderr: '', ms: 10 };
    },
  });
  assert.equal(results.length, 4);
  assert.equal(maxActive, 1, 'a session pool keeps today\'s fixed width -- no growth request is ever made');
  assert.deepEqual(waiters, []);
  assert.deepEqual(released, ['grant-1']);
});

test('a slot that arrives after every script is claimed is released at once, and the outstanding request is cancelled', async () => {
  const released = [];
  let heldRequest = null;
  let active = 0;
  let maxActive = 0;
  const scripts = [[process.execPath, '-e', 'void 0'], [process.execPath, '-e', 'void 1']];
  const acquireGrowth = ({ signal }) => new Promise((resolve, reject) => {
    heldRequest = { resolve, reject, signal };
    signal?.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  });

  const pool = runPool(scripts, process.cwd(), 1, {
    retainLease: true,
    acquireLease: async () => makeLease('grant-1', released, []),
    growTo: 2,
    acquireGrowth,
    runScriptImpl: async (argv) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return { argv, status: 0, stdout: '', stderr: '', ms: 10 };
    },
  });
 // Wait until the growth request is outstanding AND the single worker has claimed both scripts; the
 // worker aborts that request itself at that moment, so the pool must not wait out an admission
 // budget for a slot nobody needs.
  await new Promise((resolve) => {
    const tick = () => (heldRequest && heldRequest.signal.aborted ? resolve() : setTimeout(tick, 5));
    tick();
  });
  const results = await pool;
  assert.equal(results.length, 2);
  assert.equal(maxActive, 1, 'no second worker was ever started');
  assert.equal(heldRequest.signal.aborted, true, 'the outstanding request was cancelled');
  assert.deepEqual(released, ['grant-1'], 'the single granted slot came back');
});

test('a granted slot that lands after the work is claimed is released at once', async () => {
  const released = [];
  const pending = [];
  const scripts = [[process.execPath, '-e', 'void 0'], [process.execPath, '-e', 'void 1']];
  const pool = runPool(scripts, process.cwd(), 1, {
    retainLease: true,
    acquireLease: async () => makeLease('grant-1', released, []),
    growTo: 2,
 // The acquisition GRANTS the slot instead of being cancelled: the pool must notice the work is
 // already claimed and hand the slot straight back.
    acquireGrowth: () => new Promise((resolve) => { pending.push(resolve); }),
    runScriptImpl: async (argv) => ({ argv, status: 0, stdout: '', stderr: '', ms: 0 }),
  });
 // The outstanding request is the barrier: it exists only once the pool has grown past its grant.
  await waitFor(() => pending.length === 1, { intervalMs: 5, label: 'the pool asked for one more slot' });
  assert.equal(pending.length, 1, 'the pool asked for one more slot');
  const late = makeLease('growth-late', released, []);
  pending[0](late);
  const results = await pool;
  assert.equal(results.length, 2);
  assert.deepEqual(released.sort(), ['grant-1', 'growth-late'], 'the late slot was released at once');
});

test('(wiring): main() asks a landing run to grow to the width it was denied, and a session run never does', async () => {
  const tmpRoot = makeTempProject();
  const priorWorkers = process.env.LINT_PARALLEL_WORKERS;
  const priorKind = process.env.LAND_JOB_KIND;
  const priorDescriptor = process.env[DESCRIPTOR_ENV];
 // The AMBIENT context the test runner itself runs inside is a SESSION context, and an
 // inherited context wins over this process's own env (that is the whole point of inheriting one).
 // The landing role is resolved from the env of a context registered HERE, so this case clears the
 // three context variables for its own lifetime and restores them below.
  const priorContext = [process.env[CONTEXT_ENV], process.env[DIR_ENV], process.env[PROTOCOL_ENV]];
  const originalCwd = process.cwd();
  const originalLog = console.log;
  const lines = [];
  try {
    const scripts = ['a', 'b', 'c', 'd'].map((name) => markerScript(tmpRoot, name));
    const configPath = writeConfig(tmpRoot, scripts.map((script) => script.argv));
    const run = async (capacity, role) => {
      lines.length = 0;
      delete process.env.LINT_PARALLEL_WORKERS;
      delete process.env[DESCRIPTOR_ENV];
      delete process.env[CONTEXT_ENV];
      delete process.env[DIR_ENV];
      delete process.env[PROTOCOL_ENV];
      if (role) process.env.LAND_JOB_KIND = role;
      else delete process.env.LAND_JOB_KIND;
 // Pin the host to ONE core: port-less `acquireUpTo` grows against capacityFor({ ports: false }),
 // which reads availableParallelism -- left to the real host that ceiling is the box's core count
 // and a `capacity: 1` broker would hand out more than the one slot this fixture means to model.
      const broker = new HostSlotBroker({
        dir: fs.mkdtempSync(path.join(tmpRoot, 'slots-')), capacity,
        owner: { pid: process.pid, ppid: process.ppid, worktree: tmpRoot, phase: 'growth-test' },
        cpus: alwaysIdleCpus(), availableParallelism: () => 1, sampleMs: 1, admitIdleCores: 1.0, pollMs: 5, admissionTimeoutMs: 3000,
      });
      process.chdir(tmpRoot);
      console.log = (...args) => { lines.push(args.join(' ')); };
      await lintParallelMain(['--config', configPath], { createBroker: () => broker });
      console.log = originalLog;
      process.chdir(originalCwd);
      return { text: lines.join('\n'), held: broker.held() };
    };

 // A SESSION run at capacity 1: its grant is 1 and it stays 1 -- the pool before growth existed, byte for byte.
    const session = await run(1, null);
    assert.match(session.text, /\[lint-parallel\] using 1 workers$/m);
    assert.doesNotMatch(session.text, /growing to/);
    assert.equal(session.held, 0);
    for (const script of scripts) assert.ok(fs.existsSync(script.marker), `${script.marker} ran`);

 // The SAME host, for LANDING work: the run still starts with the one slot it was granted -- it
 // does not block waiting for the full width -- and says which width it is growing to. (The one
 // held slot is never freed here, so the growth request is cancelled when the last script is
 // claimed: the run ends rather than waiting out the admission budget.)
    fs.rmSync(path.join(tmpRoot, 'a.marker'), { force: true });
    const landing = await run(1, 'train');
    assert.match(landing.text, /\[lint-parallel\] using 1 workers \(landing train: growing to 4 as slots free\)/);
    assert.equal(landing.held, 0, 'every slot (including any growth slot) is released at pool end');
  } finally {
    console.log = originalLog;
    process.chdir(originalCwd);
    process.exitCode = undefined;
    if (priorWorkers === undefined) delete process.env.LINT_PARALLEL_WORKERS;
    else process.env.LINT_PARALLEL_WORKERS = priorWorkers;
    if (priorKind === undefined) delete process.env.LAND_JOB_KIND;
    else process.env.LAND_JOB_KIND = priorKind;
    if (priorDescriptor === undefined) delete process.env[DESCRIPTOR_ENV];
    else process.env[DESCRIPTOR_ENV] = priorDescriptor;
    [CONTEXT_ENV, DIR_ENV, PROTOCOL_ENV].forEach((name, index) => {
      if (priorContext[index] === undefined) delete process.env[name];
      else process.env[name] = priorContext[index];
    });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// --- GROWTH IS OPTIONAL --------------------------------------------------------------------
//
// `acquireGrowthSlot` is a normal WAITING host acquire, so on a saturated host it can throw the
// broker's own admission timeout / hard ceiling. That must never fail the run: growth is a courtesy
// the pool asks for, and a refused request simply stops the widening. Before the fix the loop
// retained the error as a primary and aborted the pool, so a slow growth slot failed the whole
// admission lint.

function admissionTimeoutError() {
  const error = new Error('HostSlotBroker: admission exceeded 120000ms waiting for CPU, memory, or capacity');
  error.code = 'TEST_RESOURCE_ADMISSION_TIMEOUT';
  return error;
}

test('a REFUSED growth acquire stops the widening and never fails the run', async () => {
  const released = [];
  let active = 0;
  let maxActive = 0;
  const scripts = Array.from({ length: 3 }, (_, i) => [process.execPath, '-e', `void ${i}`]);
  const results = await runPool(scripts, process.cwd(), 1, {
    retainLease: true,
    acquireLease: async () => makeLease('grant-1', released, []),
    growTo: 3,
    acquireGrowth: async () => { throw admissionTimeoutError(); },
    runScriptImpl: async (argv) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setImmediate(resolve));
      active -= 1;
      return { argv, status: 0, stdout: '', stderr: '', ms: 0 };
    },
  });
  assert.equal(results.length, 3, 'every script still ran');
  for (const result of results) assert.equal(result.status, 0, 'and every one of them PASSED');
  assert.equal(maxActive, 1, 'the pool stayed at the width it was granted');
  assert.deepEqual(released, ['grant-1'], 'the granted slot came back');
});

test('main() exits 0 for a landing run whose growth the host refused', async () => {
  const tmpRoot = makeTempProject();
  const priorWorkers = process.env.LINT_PARALLEL_WORKERS;
  const priorKind = process.env.LAND_JOB_KIND;
  const priorDescriptor = process.env[DESCRIPTOR_ENV];
  const priorContext = [process.env[CONTEXT_ENV], process.env[DIR_ENV], process.env[PROTOCOL_ENV]];
  const originalCwd = process.cwd();
  const originalLog = console.log;
  const lines = [];
  try {
    const scripts = ['a', 'b'].map((name) => markerScript(tmpRoot, name));
    const configPath = writeConfig(tmpRoot, scripts.map((script) => script.argv));
 // A REAL broker whose grant is genuine (capacity 1, so the run is granted one slot) and whose
 // growth request is refused with the broker's own admission timeout -- the shape a saturated host
 // produces. Nothing else about the run is faked. The host is pinned to ONE core so the port-less
 // grant is exactly one slot too (capacityFor({ ports: false }) reads availableParallelism).
    let grown = 0;
    const broker = new HostSlotBroker({
      dir: fs.mkdtempSync(path.join(tmpRoot, 'slots-')), capacity: 1,
      owner: { pid: process.pid, ppid: process.ppid, worktree: tmpRoot, phase: 'growth-double' },
      cpus: alwaysIdleCpus(), availableParallelism: () => 1, sampleMs: 1, admitIdleCores: 1.0, pollMs: 5,
    });
    const realAcquire = broker.acquire.bind(broker);
    let acquireCalls = 0;
    broker.acquire = async (...args) => {
      acquireCalls += 1;
 // The FIRST acquire is `acquireUpTo`'s own grant (real); every later one is the growth loop's,
 // and this host refuses it.
      if (acquireCalls > 1) { grown += 1; throw admissionTimeoutError(); }
      return realAcquire(...args);
    };

    for (const name of [LINT_PARALLEL_WORKERS_ENV, DESCRIPTOR_ENV, CONTEXT_ENV, DIR_ENV, PROTOCOL_ENV]) delete process.env[name];
    process.env.LAND_JOB_KIND = 'train';
    process.chdir(tmpRoot);
    console.log = (...args) => { lines.push(args.join(' ')); };
    await lintParallelMain(['--config', configPath], { createBroker: () => broker });
    console.log = originalLog;
    process.chdir(originalCwd);
    process.exitCode = undefined;
    assert.equal(grown, 1, 'the pool asked for exactly one more slot');
    const text = lines.join('\n');
    assert.match(text, /\[lint-parallel\] using 1 workers \(landing train: growing to 2 as slots free\)/);
    assert.match(text, /\[lint-parallel\] 2 scripts, 0 failed/, 'the run still reports its own verdict');
    for (const script of scripts) assert.ok(fs.existsSync(script.marker), `${script.marker} ran`);
  } finally {
    console.log = originalLog;
    process.chdir(originalCwd);
    process.exitCode = undefined;
    if (priorWorkers === undefined) delete process.env.LINT_PARALLEL_WORKERS;
    else process.env.LINT_PARALLEL_WORKERS = priorWorkers;
    if (priorKind === undefined) delete process.env.LAND_JOB_KIND;
    else process.env.LAND_JOB_KIND = priorKind;
    if (priorDescriptor === undefined) delete process.env[DESCRIPTOR_ENV];
    else process.env[DESCRIPTOR_ENV] = priorDescriptor;
    [CONTEXT_ENV, DIR_ENV, PROTOCOL_ENV].forEach((name, index) => {
      if (priorContext[index] === undefined) delete process.env[name];
      else process.env[name] = priorContext[index];
    });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
