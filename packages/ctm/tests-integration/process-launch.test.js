'use strict';
// @test-inputs: ../lib/process-launch.js ../lib/spawn-broker-client.js ../workers/spawn-broker-process.js ../lib/spawn-attribution.js

// Contract tests.
//
// The parity cases run REAL children (git/sh/sleep/cat) twice -- once through
// node:child_process and once through lib/process-launch -- and compare the fields a caller
// branches on. A real broker process is forked; nothing is mocked.

const { test, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const util = require('node:util');
const nativeCp = require('node:child_process');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const { waitFor } = require('../../../tools/wait-for');
const processLaunch = require('../lib/process-launch');
const { SpawnBrokerClient } = require('../lib/spawn-broker-client');

// The native reference is promisified BY HAND rather than with util.promisify(nativeCp.execFile):
// the canonical runner preloads lib/hermetic-agent-child-process-preload.js, whose guard replaces
// child_process.execFile with a plain wrapper and therefore drops node's util.promisify.custom --
// promisify then silently degrades to "resolve the first callback argument" (the stdout string).
// Hand-promisifying keeps this file's meaning identical under the runner and under node --test.
const pNative = (file, args, options) => new Promise((resolve, reject) => {
  nativeCp.execFile(file, args, options, (error, stdout, stderr) => {
    if (error) {
      if (error.stdout === undefined) error.stdout = stdout;
      if (error.stderr === undefined) error.stderr = stderr;
      reject(error);
      return;
    }
    resolve({ stdout, stderr });
  });
});
const pLaunch = util.promisify(processLaunch.execFile);

const TEMP_DIRS = [];

function tmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

// Every test starts from a known broker: any prior client is closed and the call counters reset.
async function startFreshBroker(options) {
  await processLaunch.closeBroker();
  processLaunch._setBrokerForTest(null);
  await processLaunch.startBroker(options);
}

function call(fn, file, args, options) {
  return new Promise((resolve) => {
    fn(file, args, options, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  });
}

function callWithHandle(fn, file, args, options) {
  let handle = null;
  const done = new Promise((resolve) => {
    handle = fn(file, args, options, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  });
  return { handle, done };
}

function fieldsOf({ error, stdout, stderr }) {
  return {
    name: error ? error.name : null,
    code: error ? error.code : null,
    killed: error ? error.killed : null,
    signal: error ? error.signal : null,
    cmd: error ? error.cmd : null,
    stdout,
    stderr,
  };
}

// ---------------------------------------------------------------------------------------------
// Helper. Forked as a separate process (mode in CTM_SPAWN_LAG_MODE) so the ~1.5 GB of
// filled Buffers -- the thing that makes fork() copy page tables -- never lands in the test
// process itself.
// ---------------------------------------------------------------------------------------------
const LAG_CHUNKS = 24;
const LAG_CHUNK_BYTES = 64 * 1024 * 1024;
const LAG_CALLS = 30;
// The CONTROL window floor (ms). It is sized to the spawn window's OWN duration (never shorter), so
// both windows hold the same number of event-loop samples and their maxima are directly comparable.
const LAG_CONTROL_MIN_MS = 200;

/** The worst event-loop delay over a fixed window, in ms (the same reader the spawn window uses). */
function measureLagWindow(ms) {
  return new Promise((resolve) => {
    const histogram = monitorEventLoopDelay({ resolution: 5 });
    histogram.enable();
    setTimeout(() => {
      histogram.disable();
      resolve(histogram.max / 1e6);
    }, ms);
  });
}

async function runLagHelper(mode) {
  const block = Buffer.alloc(LAG_CHUNK_BYTES, 7);
  const chunks = [];
  for (let i = 0; i < LAG_CHUNKS; i += 1) chunks.push(Buffer.from(block));
  if (mode === 'brokered') await processLaunch.startBroker();
  const histogram = monitorEventLoopDelay({ resolution: 5 });
  histogram.enable();
  const startedAt = Date.now();
  for (let i = 0; i < LAG_CALLS; i += 1) {
    if (mode === 'brokered') await pLaunch('git', ['--version']);
    else await pNative('git', ['--version']);
  }
  const totalMs = Date.now() - startedAt;
  histogram.disable();
  // THE CONTROL WINDOW: the same held ~1.5 GB, the same process, the same host load, NO spawn at all,
  // and the SAME duration as the spawn window just measured — so it is the floor this host imposes on
  // the event loop for reasons that have nothing to do with forking, at a comparable sample count. The
  // claim is asserted on the lag the SPAWN adds over this floor, which is the part that is load-invariant.
  const controlMaxMs = await measureLagWindow(Math.max(totalMs, LAG_CONTROL_MIN_MS));
  const payload = {
    mode,
    heldMb: Math.round((chunks.length * LAG_CHUNK_BYTES) / (1024 * 1024)),
    rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    lagMaxMs: histogram.max / 1e6,
    // The spawn window's lag NET of the no-spawn floor. This is the number the claim is about.
    addedBySpawnMs: (histogram.max / 1e6) - controlMaxMs,
    controlMaxMs,
    totalMs,
    calls: LAG_CALLS,
  };
  await processLaunch.closeBroker();
  // Hand the payload over BEFORE exiting: process.exit() would otherwise drop an in-flight send.
  await new Promise((resolve) => {
    if (typeof process.send !== 'function') {
      resolve();
      return;
    }
    process.send(payload, () => resolve());
  });
  process.exit(0);
}

if (process.env.CTM_SPAWN_LAG_MODE) {
  runLagHelper(process.env.CTM_SPAWN_LAG_MODE).catch((error) => {
    console.error(`[spawn-broker lag helper] ${error && error.stack}`);
    process.exit(1);
  });
} else {

// Registered only in the test-runner process: the forked lag helper must not inherit the
// runner's hooks (it runs this same file as a plain script).
after(async () => {
  await processLaunch.closeBroker();
  processLaunch._setBrokerForTest(null);
  for (const dir of TEMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  }
});

test('a brokered git call matches native and increments status().brokered', async () => {
  await startFreshBroker();
  const native = await pNative('git', ['--version']);
  const before = processLaunch.status().brokered;
  const brokered = await pLaunch('git', ['--version']);
  assert.equal(brokered.stdout, native.stdout);
  assert.match(brokered.stdout, /^git version /);
  const status = processLaunch.status();
  assert.equal(status.brokered, before + 1);
  assert.equal(status.enabled, true);
  assert.equal(status.ready, true);
  assert.ok(status.pid > 0, 'broker pid is known');
});

test('error parity against native execFile on identical inputs', async () => {
  await startFreshBroker();
  const cases = [
    { label: 'ENOENT file', file: 'definitely-not-a-real-binary-xyz', args: [], options: {} },
    { label: "sh -c 'exit 3'", file: '/bin/sh', args: ['-c', 'exit 3'], options: {} },
    { label: 'timeout 200 on sleep 5', file: '/bin/sleep', args: ['5'], options: { timeout: 200 } },
    { label: 'maxBuffer 10 on 100 bytes', file: '/bin/sh', args: ['-c', 'printf "%0100d" 0'], options: { maxBuffer: 10 } },
    { label: "encoding 'buffer'", file: '/bin/echo', args: ['hi'], options: { encoding: 'buffer' } },
  ];
  for (const testCase of cases) {
    const native = await call(nativeCp.execFile, testCase.file, testCase.args, testCase.options);
    const brokered = await call(processLaunch.execFile, testCase.file, testCase.args, testCase.options);
    assert.deepEqual(fieldsOf(brokered), fieldsOf(native), `parity: ${testCase.label}`);
  }
});

test('abort via options.signal matches native (name + code + cmd)', async () => {
  await startFreshBroker();
  const signal = () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    return controller.signal;
  };
  const native = await call(nativeCp.execFile, '/bin/sleep', ['5'], { signal: signal() });
  const brokered = await call(processLaunch.execFile, '/bin/sleep', ['5'], { signal: signal() });
  assert.equal(brokered.error.name, native.error.name);
  assert.equal(brokered.error.code, native.error.code);
  assert.equal(brokered.error.cmd, native.error.cmd);
});

test('input is written to the child stdin and then closed', async () => {
  await startFreshBroker();
  // node's execFile ignores `input` and never closes the child's stdin (a bare `cat` hangs);
  // execFileSync is node's documented `input` behaviour and is therefore the native reference.
  const nativeStdout = nativeCp.execFileSync('/bin/cat', [], { input: 'hello-input' }).toString();
  const brokered = await call(processLaunch.execFile, '/bin/cat', [], { input: 'hello-input' });
  assert.equal(brokered.error, null);
  assert.equal(brokered.stdout, nativeStdout);
  assert.equal(brokered.stdout, 'hello-input');
});

test('maxBuffer Infinity is unbounded, matching native on 2 MB of output', async () => {
  await startFreshBroker();
  const options = { maxBuffer: Infinity, encoding: 'buffer' };
  const before = processLaunch.status().brokered;
  const outputArgs = ['-e', 'process.stdout.write(Buffer.alloc(2000000))'];
  const native = await call(nativeCp.execFile, process.execPath, outputArgs, options);
  const brokered = await call(processLaunch.execFile, process.execPath, outputArgs, options);
  assert.equal(brokered.error, null, 'Infinity must not be coerced to the 1 MB default');
  assert.equal(native.error, null);
  assert.equal(brokered.stdout.length, 2000000);
  assert.equal(brokered.stdout.length, native.stdout.length);
  assert.equal(processLaunch.status().brokered, before + 1);
});

test('an option the broker cannot honour is a supported pass-through, not a fallback', async () => {
  await startFreshBroker();
  const before = processLaunch.status().brokered;
  const optionCases = [
    { label: 'shell: true', options: { shell: true } },
    { label: 'windowsVerbatimArguments: false', options: { windowsVerbatimArguments: false } },
    { label: 'uid', options: { uid: process.getuid() } },
  ];
  for (const testCase of optionCases) {
    const native = await call(nativeCp.execFile, 'echo', ['$HOME'], testCase.options);
    const passed = await call(processLaunch.execFile, 'echo', ['$HOME'], testCase.options);
    assert.deepEqual(fieldsOf(passed), fieldsOf(native), `pass-through parity: ${testCase.label}`);
    assert.equal(passed.error, null);
  }
  // shell:true proves the option really reached the shell (the native and pass-through paths both
  // expand it); the counter asserts the call never went to the broker AND was not a fallback.
  assert.match((await call(processLaunch.execFile, 'echo', ['$HOME'], { shell: true })).stdout.trim(), /^\/|^[A-Za-z]:/);
  const status = processLaunch.status();
  assert.equal(status.brokered, before, 'a pass-through is not a brokered call');
  assert.equal(status.nativeFallback, 0, 'a pass-through is NOT the native fallback');
  assert.equal(status.ready, true, 'the broker stayed up and ready throughout');
});

test('util.promisify(execFile) resolves {stdout, stderr} and rejects with the same error', async () => {
  await startFreshBroker();
  const ok = await pLaunch('git', ['--version']);
  assert.deepEqual(Object.keys(ok).sort(), ['stderr', 'stdout']);
  assert.match(ok.stdout, /^git version /);

  const nativeError = await pNative('definitely-not-a-real-binary-xyz', []).catch((error) => error);
  const launchError = await pLaunch('definitely-not-a-real-binary-xyz', []).catch((error) => error);
  assert.equal(launchError.code, nativeError.code);
  assert.equal(launchError.cmd, nativeError.cmd);
  assert.equal(launchError.stdout, nativeError.stdout);
});

test('env set after start and the requested cwd are honoured', async () => {
  await startFreshBroker();
  const dir = tmpDir('spawn-broker-cwd-');
  const realDir = fs.realpathSync(dir);
  process.env.CTM_SPAWN_BROKER_SENTINEL = 'sentinel-value';
  try {
    const result = await pLaunch('/bin/sh', ['-c', 'printf "%s|%s" "$CTM_SPAWN_BROKER_SENTINEL" "$(pwd)"'], { cwd: dir });
    assert.equal(result.error, undefined);
    assert.equal(result.stdout, `sentinel-value|${realDir}`);
  } finally {
    delete process.env.CTM_SPAWN_BROKER_SENTINEL;
  }
});

test('broker SIGKILLed mid-call fails that call and the next call restarts it', async () => {
  await startFreshBroker();
  const firstPid = processLaunch.status().pid;
  assert.ok(firstPid > 0);

  const { handle, done } = callWithHandle(processLaunch.execFile, '/bin/sleep', ['5'], {});
  await waitFor(() => typeof handle.pid === 'number' && handle.pid > 0, { label: 'sleep child spawned' });
  const sleepPid = handle.pid;

  process.kill(firstPid, 'SIGKILL');
  const { error } = await done;
  assert.equal(error.code, 'CTM_SPAWN_BROKER_EXITED');

  const next = await pLaunch('git', ['--version']);
  assert.match(next.stdout, /^git version /);
  const status = processLaunch.status();
  assert.equal(status.restarts, 1);
  assert.ok(status.pid > 0 && status.pid !== firstPid, 'a new broker pid serves the next call');

  // Hygiene: the broker died by SIGKILL, so its detached sleep child is orphaned; reap it.
  try { process.kill(sleepPid, 'SIGKILL'); } catch { /* expected: it already exited */ }
});

test('a broker that never becomes ready falls back to native for that call', async () => {
  const fixture = path.join(tmpDir('spawn-broker-fixture-'), 'never-ready.js');
  fs.writeFileSync(fixture, "'use strict';\nsetInterval(() => {}, 1000);\n");
  await processLaunch.closeBroker();
  processLaunch._setBrokerForTest(null);

  await assert.rejects(processLaunch.startBroker({ processPath: fixture, readyWaitMs: 300 }), /spawn broker/);

  const result = await pLaunch('git', ['--version']);
  assert.match(result.stdout, /^git version /);
  assert.equal(processLaunch.status().nativeFallback, 1);
  assert.equal(processLaunch.status().ready, false);
});

test('disconnecting the broker IPC leaves no running child behind', async () => {
  await processLaunch.closeBroker();
  processLaunch._setBrokerForTest(null);
  const client = new SpawnBrokerClient();
  await client.start();
  processLaunch._setBrokerForTest(client);

  const { handle } = callWithHandle(processLaunch.execFile, '/bin/sleep', ['60'], {});
  await waitFor(() => typeof handle.pid === 'number' && handle.pid > 0, { label: 'sleep 60 child spawned' });
  const sleepPid = handle.pid;

  client.child.disconnect();
  await waitFor(() => {
    try {
      process.kill(sleepPid, 0);
      return false;
    } catch {
      return true;
    }
  }, { intervalMs: 25, label: 'sleep 60 child gone' });
  assert.throws(() => process.kill(sleepPid, 0), (error) => error.code === 'ESRCH');
});

test('CTM_SPAWN_BROKER=0 forks nothing and leaves execFile native', async () => {
  await processLaunch.closeBroker();
  processLaunch._setBrokerForTest(null);
  process.env.CTM_SPAWN_BROKER = '0';
  try {
    await processLaunch.startBroker();
    assert.equal(processLaunch.status().enabled, false);
    assert.equal(processLaunch.status().pid, 0);
    const result = await pLaunch('git', ['--version']);
    assert.match(result.stdout, /^git version /);
    assert.equal(processLaunch.status().brokered, 0);
    assert.equal(processLaunch.status().nativeFallback, 0);
  } finally {
    delete process.env.CTM_SPAWN_BROKER;
  }
});

// ── The additive streaming hook ────────────────────────────────────────────────
// `options.onChunk(fd, data)` is a server-side hook only (it is a function, so it is stripped from
// the IPC message); the call's own callback is unchanged. A real broker is forked, as above.
test('a brokered call with onChunk streams ordered chunks for both fds and keeps the callback identical', async () => {
  await startFreshBroker();
  const script = 'process.stdout.write("out-1\\nout-2\\n"); process.stderr.write("err-1\\nerr-2\\n");';
  const args = ['-e', script];

  const chunks = [];
  const streamed = await call(processLaunch.execFile, process.execPath, args, {
    onChunk: (fd, data) => chunks.push({ fd, text: Buffer.isBuffer(data) ? data.toString('utf8') : String(data) }),
  });
  const plain = await call(processLaunch.execFile, process.execPath, args, {});

  // The callback result is byte-identical with and without the streaming hook.
  assert.equal(streamed.error, null);
  assert.deepEqual(fieldsOf(streamed), fieldsOf(plain));
  assert.equal(plain.stdout, 'out-1\nout-2\n');
  assert.equal(plain.stderr, 'err-1\nerr-2\n');

  // Ordered chunks for BOTH fds: concatenating each fd's chunks in arrival order reproduces the
  // buffered output exactly, and BOTH fds produced at least one chunk.
  const of = (fd) => chunks.filter((c) => c.fd === fd).map((c) => c.text).join('');
  assert.equal(of('stdout'), 'out-1\nout-2\n');
  assert.equal(of('stderr'), 'err-1\nerr-2\n');
  assert.ok(chunks.some((c) => c.fd === 'stdout'), 'at least one stdout chunk');
  assert.ok(chunks.some((c) => c.fd === 'stderr'), 'at least one stderr chunk');
  assert.ok(chunks.length >= 2, 'one chunk per fd at minimum');
});

test('without onChunk no chunks are delivered (the hook is opt-in)', async () => {
  await startFreshBroker();
  // The broker only emits `chunk` messages when the exec message carried `stream:true`, which the
  // client sets solely from the presence of `onChunk`. A plain call therefore has nothing to receive.
  const result = await call(processLaunch.execFile, process.execPath, ['-e', 'process.stdout.write("x\\ny\\n")']);
  assert.equal(result.error, null);
  assert.equal(result.stdout, 'x\ny\n');
  // Leave NO broker running: the case below stubs node's own execFile and expects `exec()` to reach it, so
  // it relies on a closed broker (this file's cases and the single top-level `after` both close it).
  await processLaunch.closeBroker();
  processLaunch._setBrokerForTest(null);
});

test('from a 1.5 GB parent the broker keeps event-loop lag a small fraction of the native fork stall', {
  skip: process.platform !== 'linux' ? 'Linux-only: the fork() page-table copy this pins is a Linux libuv path' : false,
}, async () => {
  function forkHelper(mode) {
    const env = { ...process.env, CTM_SPAWN_LAG_MODE: mode };
    // The helper runs this file as a plain script, not as a second test-runner child.
    delete env.NODE_TEST_CONTEXT;
    return new Promise((resolve, reject) => {
      const child = nativeCp.fork(__filename, [], {
        env,
        execArgv: [],
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      });
      let reported = false;
      child.once('message', (payload) => {
        reported = true;
        resolve(payload);
      });
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        if (reported) return;
        reject(new Error(`lag helper (${mode}) exited code=${code} signal=${signal}`));
      });
    });
  }

  const brokered = await forkHelper('brokered');
  const native = await forkHelper('native');
  // eslint-disable-next-line no-console
  console.log(`[brokered] brokered lagMax=${brokered.lagMaxMs.toFixed(1)}ms control=${brokered.controlMaxMs.toFixed(1)}ms total=${brokered.totalMs}ms rss=${brokered.rssMb}MB | native lagMax=${native.lagMaxMs.toFixed(1)}ms control=${native.controlMaxMs.toFixed(1)}ms total=${native.totalMs}ms rss=${native.rssMb}MB`);

  // The claim is a CONTRAST measured in one run: a native spawn from a ~1.5 GB parent stalls the
  // parent's event loop for the fork (here 180-750 ms), and the broker keeps that stall off the loop.
  // An absolute bound on a single max sample is host-scheduling-bound, not broker-bound: at load ~58
  // one brokered window read 43 ms against a 9.4 ms no-spawn control, and an
  // absolute 20 ms (netted against that control) still reddened. A broker that forked from the
  // parent would stall like native and fail the ratio; host load moves both windows, not their ratio.
  assert.ok(
    native.addedBySpawnMs > 40,
    `native spawn lag ${native.addedBySpawnMs.toFixed(1)}ms (lagMax ${native.lagMaxMs.toFixed(1)}ms - control ${native.controlMaxMs.toFixed(1)}ms) must exceed 40ms for this test to see the effect (brokered ${brokered.addedBySpawnMs.toFixed(1)}ms)`,
  );
  assert.ok(brokered.lagMaxMs * 4 < native.lagMaxMs, `brokered lagMax ${brokered.lagMaxMs.toFixed(1)}ms must stay under a quarter of native lagMax ${native.lagMaxMs.toFixed(1)}ms (control ${brokered.controlMaxMs.toFixed(1)}ms)`);
});

}

// ── (native Windows support): exec builds its invocation from the shell seam ──────
// The win32 branch is reached from Linux by passing { platform: 'win32' }; no PowerShell runs.
function assertPowerShell(argv, command) {
  assert.deepStrictEqual(argv, ['-NoProfile', '-NonInteractive', '-Command', command]);
}


describe('process-launch.exec builds its invocation from the shell seam', () => {
  const childProcess = nativeCp;

  function withExecFileStub(fn) {
    const real = childProcess.execFile;
    const calls = [];
    childProcess.execFile = function stub(file, args, options, callback) {
      calls.push({ file, args, options });
      const cb = typeof callback === 'function' ? callback : (typeof options === 'function' ? options : null);
      if (cb) cb(null, '', '');
      return {};
    };
    return Promise.resolve()
      .then(() => fn(calls))
      .finally(() => { childProcess.execFile = real; });
  }

  test('POSIX default: /bin/sh -c <command>, byte-identical to the old literal', async () => {
    await withExecFileStub(async (calls) => {
      await new Promise((resolve) => processLaunch.exec('echo hi', resolve));
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].file, '/bin/sh');
      assert.deepStrictEqual(calls[0].args, ['-c', 'echo hi']);
    });
  });

  test('win32: PowerShell -Command <command> (reached via { platform } on the options object)', async () => {
    await withExecFileStub(async (calls) => {
      await new Promise((resolve) => processLaunch.exec('echo hi', { platform: 'win32' }, resolve));
      assert.strictEqual(calls.length, 1);
      assert.match(calls[0].file, /powershell\.exe$/i);
      assertPowerShell(calls[0].args, 'echo hi');
      // `platform` is a seam-only key: it must be stripped before child_process sees the options.
      assert.ok(!('platform' in calls[0].options), 'platform must not leak into child_process options');
    });
  });

  test('promisified exec (util.promisify.custom) uses the same seam', async () => {
    await withExecFileStub(async (calls) => {
      const execAsync = util.promisify(processLaunch.exec);
      const out = await execAsync('echo hi', { platform: 'win32' });
      assert.deepStrictEqual(out, { stdout: '', stderr: '' });
      assert.strictEqual(calls.length, 1);
      assert.match(calls[0].file, /powershell\.exe$/i);
      assertPowerShell(calls[0].args, 'echo hi');
      assert.ok(!('platform' in calls[0].options), 'platform must not leak into child_process options');
    });
  });
});
