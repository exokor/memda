'use strict';

// run_shell mechanism: a long interactive turn must not look frozen and must be
// interruptible. These cover (1) the turn AbortSignal killing an in-flight child
// (user Stop), (2) a progress heartbeat for long commands, (3) a batch/background
// hint when the model runs a serial loop, and (4) an actionable timeout message.
// Threshold is env-lowered so the suite stays fast.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { useTempMemdaSessionsDir } = require('../tests/helpers/temp-memda-sessions');
const { waitFor } = require('../../../tools/wait-for');
const realSetTimeout = setTimeout;

// These must be established before importing the orchestrator/local runtime:
// their transcript/brain modules snapshot storage and ownership environment at
// module load. Keep this suite hermetic even when launched by a CTM process, so
// the environment is set in before() and the runtime is required right after it.
let sessions;
let testDataDir;
let executeLocalTool;
let runShell;
let issueExecutionGrant;
let runAgentLoop;
const TEST_ENV = {
  MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: '1',
  MEMDA_DISABLE_EMBEDDINGS: '1',
  MEMDA_SKIP_MODEL_INIT: '1',
};
const previousTestEnv = {};

before(() => {
  sessions = useTempMemdaSessionsDir('memda-shell-abort-sessions-');
  testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-shell-abort-data-'));
  for (const key of [...Object.keys(TEST_ENV), 'MEMDA_DATA_DIR']) previousTestEnv[key] = process.env[key];
  Object.assign(process.env, TEST_ENV, { MEMDA_DATA_DIR: testDataDir });
  ({ executeLocalTool, runShell } = require('../tools/local-tools'));
  ({ issueExecutionGrant } = require('../coding/execution-grant'));
  ({ runAgentLoop } = require('../coding-orchestrator'));
});

after(() => {
  sessions.cleanup();
  for (const [key, value] of Object.entries(previousTestEnv)) {
    if (value == null) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function executeAuthorizedShell(input, ctx = {}) {
  const cwd = input.cwd || ctx.cwd || process.cwd();
  const projectRoot = ctx.projectRoot || cwd;
  const executionGrant = issueExecutionGrant({ tool: 'run_shell', input, cwd, projectRoot }, {
    decisionId: 'test-runner-mechanics',
  });
  return executeLocalTool('run_shell', input, { ...ctx, cwd, projectRoot, executionGrant });
}

function readPidFile(file) {
  const pid = Number(fs.readFileSync(file, 'utf8'));
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error(`invalid pid in ${file}`);
  return pid;
}

function killOwnedPidFile(file) {
  try { process.kill(readPidFile(file), 'SIGKILL'); } catch {}
}

function waitForFile(file) {
  // No deadline of its own — waitFor's integration hang guard (270 s, well
  // above every per-test `{ timeout }` in this file) is the only ceiling, so the
  // wait ends on the pid file or on the runner, never on a load-dependent 60 s.
  return waitFor(() => fs.existsSync(file), {
    intervalMs: 20, label: `file ${path.basename(file)} creation`, setTimeoutFn: realSetTimeout,
  });
}

function executeAuthorizedRunShell(input, options = {}) {
  const cwd = input.cwd || process.cwd();
  const projectRoot = options.projectRoot || cwd;
  const scopedInput = { ...input, cwd };
  const executionGrant = issueExecutionGrant({ tool: 'run_shell', input: scopedInput, cwd, projectRoot }, {
    decisionId: 'test-runner-mechanics',
  });
  return runShell({
    ...scopedInput, projectRoot, executionGrant, executionScopeInput: scopedInput,
    runtime: options.runtime, onProgress: options.onProgress,
  });
}

function fakeShellRuntime() {
  let now = 0;
  let resolveStarted;
  let resolveResult;
  let rejectResult;
  const started = new Promise((resolve) => { resolveStarted = resolve; });
  const pending = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  return {
    now: () => now,
    setNow: (value) => { now = value; },
    started,
    finish: (result = { stdout: '', stderr: '' }) => resolveResult(result),
    fail: (error) => rejectResult(error),
    runtime: { now: () => now, execWithForceKill: () => { resolveStarted(); return pending; } },
  };
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    throw error;
  }
}

// These poll for a real event (the pid actually gone / the pid file actually
// written) rather than sleeping a fixed window — waitFor's hang guard (270 s for
// tests-integration) is the only ceiling, far above this file's per-test `{ timeout }`
// values, so the enclosing test's own timeout is the only budget that can fire first. A
// genuine hang still fails loudly as a node:test timeout, not a load-dependent
// "not exited yet" assertion.
async function waitForProcessExit(pid) {
  try {
    await waitFor(() => !processIsAlive(pid), {
      intervalMs: 20, label: `process ${pid} exit`, setTimeoutFn: realSetTimeout,
    });
    return true;
  } catch { return !processIsAlive(pid); }
}

async function waitForPipelinePids(fixture) {
  await Promise.all(fixture.pidFiles.map(waitForFile));
  return fixture.pids();
}

async function waitForPidFile(file) {
  await waitForFile(file);
  return readPidFile(file);
}

function processTreePipeline(t, { ignoreTerm = false, floodOutput = false } = {}) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-tree-kill-'));
  const leftPid = path.join(fixture, 'left.pid');
  const rightPid = path.join(fixture, 'right.pid');
  const ignore = ignoreTerm ? 'process.on("SIGTERM", () => {});' : '';
  const writePid = 'const fs=require("fs"),f=process.argv[1];fs.writeFileSync(f+".tmp",String(process.pid));fs.renameSync(f+".tmp",f);';
  const left = `${ignore} ${writePid} setTimeout(() => {}, ${ignoreTerm ? 20000 : 4000})`;
  const right = `${ignore} process.stdin.resume(); ${floodOutput ? 'process.once("SIGUSR2", () => process.stdout.write("x".repeat(2 * 1024 * 1024)));' : ''} ${writePid} setTimeout(() => {}, ${ignoreTerm ? 20000 : 4000})`;
  t.after(() => {
    for (const file of [leftPid, rightPid]) killOwnedPidFile(file);
    fs.rmSync(fixture, { recursive: true, force: true });
  });
  return {
    command: `node -e ${shellQuote(left)} ${shellQuote(leftPid)} | node -e ${shellQuote(right)} ${shellQuote(rightPid)}`,
    pidFiles: [leftPid, rightPid],
    pids: () => [leftPid, rightPid].map(readPidFile),
    startFlood: () => { if (floodOutput) process.kill(readPidFile(rightPid), 'SIGUSR2'); },
  };
}

function withEnv(overrides, fn) {
  const prev = {};
  for (const k of Object.keys(overrides)) {
    prev[k] = process.env[k];
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const k of Object.keys(overrides)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });
}

test('run_shell: abort signal kills the in-flight child and returns a cancelled result', async (t) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-clean-abort-ready-'));
  const ready = path.join(fixture, 'ready');
  t.after(() => { killOwnedPidFile(ready); fs.rmSync(fixture, { recursive: true, force: true }); });
  const script = 'const fs=require("fs"),f=process.argv[1];fs.writeFileSync(f+".tmp",String(process.pid));fs.renameSync(f+".tmp",f);setInterval(() => {}, 1000)';
  const ac = new AbortController();
  const pending = executeAuthorizedShell({
    command: `node -e ${shellQuote(script)} ${shellQuote(ready)}`, timeout_ms: 30000,
  }, { signal: ac.signal });
  const pid = await waitForPidFile(ready);
  ac.abort(new Error('stop shell'));
  const res = await pending;
  assert.equal(res.cancelled, true, 'returns a cancelled result');
  assert.equal(await waitForProcessExit(pid), true, 'abort kills the started child');
});

test('run_shell: timeout kills a foreground pipeline process group promptly', { skip: process.platform === 'win32' }, async (t) => {
  const fixture = processTreePipeline(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = executeAuthorizedShell({ command: fixture.command, timeout_ms: 1_000 });
  const pids = await waitForPipelinePids(fixture);
  t.mock.timers.tick(1_000);
  const result = await pending;
  t.mock.timers.reset();
  const exited = await Promise.all(pids.map((pid) => waitForProcessExit(pid)));

  assert.equal(result.timed_out, true);
  assert.deepEqual(exited, [true, true], `pipeline descendants exited: ${pids.join(', ')}`);
});

test('run_shell: abort kills a foreground pipeline process group promptly', { skip: process.platform === 'win32' }, async (t) => {
  const fixture = processTreePipeline(t);
  const controller = new AbortController();
  const pending = executeAuthorizedShell({ command: fixture.command, timeout_ms: 30_000 }, { signal: controller.signal });
  await waitForPipelinePids(fixture);
  controller.abort(new Error('stop pipeline'));
  const result = await pending;
  const pids = fixture.pids();
  const exited = await Promise.all(pids.map((pid) => waitForProcessExit(pid)));

  assert.equal(result.cancelled, true);
  assert.deepEqual(exited, [true, true], `pipeline descendants exited: ${pids.join(', ')}`);
});

test('run_shell: maxBuffer overflow force-kills TERM-resistant pipeline descendants', { skip: process.platform === 'win32' }, async (t) => {
  const fixture = processTreePipeline(t, { ignoreTerm: true, floodOutput: true });
  const pending = executeAuthorizedShell({ command: fixture.command, timeout_ms: 30_000 });
  const pids = await waitForPipelinePids(fixture);
  fixture.startFlood();
  const result = await pending;
  const exited = await Promise.all(pids.map((pid) => waitForProcessExit(pid)));

  assert.equal(result.exitCode, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', 'flood reaches maxBuffer before cleanup');
  assert.deepEqual(exited, [true, true], `maxBuffer cleanup killed descendants: ${pids.join(', ')}`);
});

test('run_shell: timeout remains timeout feedback when SIGTERM handler exits zero', { skip: process.platform === 'win32' }, async (t) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-timeout-zero-'));
  const ready = path.join(fixture, 'ready');
  const exited = path.join(fixture, 'handler-exited');
  t.after(() => { killOwnedPidFile(ready); fs.rmSync(fixture, { recursive: true, force: true }); });
  const script = 'const fs=require("fs"),f=process.argv[1],done=process.argv[2];process.on("SIGTERM",()=>{fs.writeFileSync(done,"zero");process.exit(0)});fs.writeFileSync(f+".tmp",String(process.pid));fs.renameSync(f+".tmp",f);setInterval(()=>{},1000)';
  const command = ['exec', shellQuote(process.execPath), '-e', shellQuote(script), shellQuote(ready), shellQuote(exited)].join(' ');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = executeAuthorizedShell({ command, timeout_ms: 200 });
  const pid = await waitForPidFile(ready);
  t.mock.timers.tick(200);
  const result = await pending;
  t.mock.timers.reset();
  assert.equal(result.timed_out, true);
  assert.equal(result.timeout_ms, 200);
  assert.equal(fs.readFileSync(exited, 'utf8'), 'zero', 'the installed handler exited zero before timeout feedback was returned');
  assert.equal(await waitForProcessExit(pid), true);
});

test('run_shell: user abort remains cancelled when SIGTERM handler exits zero', async (t) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-clean-abort-'));
  const ready = path.join(fixture, 'ready');
  t.after(() => { killOwnedPidFile(ready); fs.rmSync(fixture, { recursive: true, force: true }); });
  const script = 'process.on("SIGTERM", () => process.exit(0));const fs=require("fs"),f=process.argv[1];fs.writeFileSync(f+".tmp",String(process.pid));fs.renameSync(f+".tmp",f);setInterval(() => {}, 1000)';
  const controller = new AbortController();
  const pending = executeAuthorizedShell({
    command: `node -e ${shellQuote(script)} ${shellQuote(ready)}`,
    timeout_ms: 30_000,
  }, { signal: controller.signal });
  const readyPid = await waitForPidFile(ready);
  assert.equal(processIsAlive(readyPid), true, 'child installed its SIGTERM handler');
  controller.abort(new Error('user stop'));
  const result = await pending;

  assert.equal(result.cancelled, true);
  assert.match(result.error, /cancelled/i);
});

test('run_shell: emits a progress heartbeat after its configured fake-clock deadline', async (t) => {
  const beats = [];
  const fake = fakeShellRuntime();
  t.mock.timers.enable({ apis: ['setInterval'] });
  await withEnv({ MEMDA_SHELL_PROGRESS_AFTER_MS: '80', MEMDA_SHELL_PROGRESS: undefined }, async () => {
    const pending = executeAuthorizedRunShell({ command: 'echo heartbeat', timeout_ms: 30000 }, {
      runtime: fake.runtime, onProgress: (event) => beats.push(event),
    });
    await fake.started;
    fake.setNow(79);
    t.mock.timers.tick(79);
    assert.equal(beats.length, 0, 'no heartbeat before its deadline');
    fake.setNow(80);
    t.mock.timers.tick(1);
    fake.finish();
    await pending;
    t.mock.timers.tick(80);
  });
  assert.equal(beats.length, 1);
  assert.match(beats[0].message, /still running/i);
});

test('run_shell: a serial loop returns a batch/background hint', async () => {
  const fake = fakeShellRuntime();
  let res;
  await withEnv({ MEMDA_SHELL_PROGRESS_AFTER_MS: '50' }, async () => {
    const pending = executeAuthorizedRunShell({ command: 'for i in 1 2 3; do echo "$i"; done', timeout_ms: 30000 }, { runtime: fake.runtime });
    await fake.started;
    fake.setNow(50);
    fake.finish();
    res = await pending;
  });
  assert.ok(res.hint, 'serial loop yields a hint');
  assert.match(res.hint, /batched command|background/i);
});

test('run_shell: typed timeout feedback reports an actionable route-forward', async () => {
  const fake = fakeShellRuntime();
  const pending = executeAuthorizedRunShell({ command: 'echo pending', timeout_ms: 200 }, { runtime: fake.runtime });
  await fake.started;
  const error = new Error('timed out');
  error.timedOut = true; error.stdout = ''; error.stderr = '';
  fake.fail(error);
  const result = await pending;
  assert.equal(result.timed_out, true);
  assert.equal(result.timeout_ms, 200);
  assert.match(result.error, /timed out after 200ms[\s\S]*retry with a larger timeout or split the work/i);
});

test('run_shell: heartbeat is suppressed when MEMDA_SHELL_PROGRESS=0', async (t) => {
  const beats = [];
  const fake = fakeShellRuntime();
  t.mock.timers.enable({ apis: ['setInterval'] });
  await withEnv({ MEMDA_SHELL_PROGRESS_AFTER_MS: '50', MEMDA_SHELL_PROGRESS: '0' }, async () => {
    const pending = executeAuthorizedRunShell({ command: 'echo quiet', timeout_ms: 30000 }, {
      runtime: fake.runtime, onProgress: (event) => beats.push(event),
    });
    await fake.started;
    fake.setNow(50);
    t.mock.timers.tick(50);
    fake.finish();
    await pending;
  });
  assert.equal(beats.length, 0, 'no heartbeats when disabled by the kill-switch');
});

test('run_shell: a completed non-loop command clears its heartbeat interval', async (t) => {
  const beats = [];
  const fake = fakeShellRuntime();
  t.mock.timers.enable({ apis: ['setInterval'] });
  const pending = executeAuthorizedRunShell({ command: 'echo hi', timeout_ms: 30000 }, {
    runtime: fake.runtime, onProgress: (event) => beats.push(event),
  });
  await fake.started;
  fake.finish({ stdout: 'hi\n', stderr: '' });
  const res = await pending;
  fake.setNow(8_000);
  t.mock.timers.tick(8_000);
  assert.match(res.stdout, /hi/);
  assert.equal(res.hint, undefined, 'no hint for a completed non-loop command');
  assert.equal(beats.length, 0, 'completion clears the heartbeat interval');
});

// End-to-end: the turn's abort signal must thread orchestrator → stream-processor →
// controller → registry → runShell and kill a child that has published its PID. The
// test waits for that actual publication, aborts, then verifies OS process exit; it
// does not infer cancellation from wall-clock duration.
function makeCwd() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-abort-e2e-'));
  fs.writeFileSync(path.join(cwd, 'README.md'), 'context\n');
  return cwd;
}
function sleepProvider(command = 'sleep 20') {
  const seen = [];
  const provider = {
    type: 'fake-provider',
    async chat(params) {
      seen.push(params);
      if (seen.length === 1) {
        return { content: 'Running a long command.', toolCalls: [{ id: 'sh-1', name: 'run_shell', input: { command } }], stopReason: 'tool_use', provider: 'fake-provider', model: 'fake-model' };
      }
      return { content: 'DONE', toolCalls: [], stopReason: 'end_turn', provider: 'fake-provider', model: 'fake-model' };
    },
  };
  provider._seen = seen;
  return provider;
}

test('runAgentLoop: external Stop kills an in-flight run_shell child (signal threaded end-to-end)', async () => {
  const cwd = makeCwd();
  const pidFile = path.join(cwd, 'long-shell.pid');
  const script = `const fs=require("fs"),f=${JSON.stringify(pidFile)};fs.writeFileSync(f+".tmp",String(process.pid));fs.renameSync(f+".tmp",f);setInterval(() => {}, 1000)`;
  const provider = sleepProvider(`${shellQuote(process.execPath)} -e ${shellQuote(script)}`);
  const ac = new AbortController();
  let childPid = 0;
  try {
    const pendingOutcome = runAgentLoop('run a long shell command', {
      cwd, provider, model: 'fake-model', maxTurns: 3, headless: true, signal: ac.signal,
      benchmark: true,
      providerRetries: 0,
      retryRandom: () => 0,
      retrySleep: async () => {},
      headlessPolicy: 'allow',
      snapshotService: {
        async captureStepStart() { return null; },
        async captureStepFinish() { return null; },
      },
      codingIntent: { kind: 'implementation', readOnly: false, expectsChange: true, reason: 'test' },
    }).then(
      (result) => ({ kind: 'run_settled', result }),
      (error) => ({
        kind: 'run_settled',
        error: { name: error?.name, code: error?.code, message: error?.message },
      }),
    );
    const readiness = waitForPidFile(pidFile).then((pid) => ({ kind: 'pid_ready', pid }));
    const first = await Promise.race([readiness, pendingOutcome]);
    assert.equal(first.kind, 'pid_ready', JSON.stringify({
      message: 'runAgentLoop settled before run_shell created its PID file',
      outcome: first,
      providerCalls: provider._seen.length,
      requests: provider._seen.map((request) => ({
        tools: (request.tools || []).map((tool) => tool.name),
        messages: request.messages,
      })),
    }));
    childPid = first.pid;
    assert.equal(processIsAlive(childPid), true, `shell child ${childPid} started before Stop`);
    ac.abort();
    await pendingOutcome;
    assert.equal(await waitForProcessExit(childPid), true, `Stop killed shell child ${childPid}`);
    assert.equal(provider._seen.length, 1, 'external Stop must not re-drive the provider');
  } finally {
    if (childPid && processIsAlive(childPid)) {
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
