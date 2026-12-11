'use strict';

// The four
// DETACHED long-job ops — `job.start` / `job.status` / `job.read` / `job.cancel`
// (lib/hub-bridge-job-op.js + the runner bin/hub-bridge-job-runner.js).
//
//   A job runs detached and reports its rc/liveness through status.json + log.
//   Status/read/cancel refuse `job_not_found` for a caller that does not own the job, and a
//          malformed/traversal jobId is `job_not_found` too (no path join on an unvalidated id).
//   Every op is tier `exec`, and registerJobOps registers all four names.
//
// The ops are driven directly (a temp jobRoot, a real node child per job). The runners are our own
// unref'd children: every job started here is cancelled in `after()` so no process outlives the file.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { waitFor } = require('../../../tools/wait-for');
// NOTE: this file must NOT require ../lib/hub-bridge-ops (nor reach it transitively): registerHostOps'
// closure is where the hub's biggest fan-out lives, so an edge from here drags two extra files across
// the test-reach hub threshold (tools/test-reach-lint.js `hubFilesOver25Pct`). The registration half is
// exercised through the op module's own `registerJobOps`, the house pattern the sibling op modules
// (`registerRelaySetupOps` / `registerSessionIndexOps`) also export.
const { createJobOps, registerJobOps, MAX_RUNNING_JOBS, DEFAULT_REPO_ROOT } = require('../lib/hub-bridge-job-op');
const hubBridge = require('../lib/hub-bridge');

const CALLER = { machineInstanceId: 'box-job', callerSessionId: 'caller-job' };
const HEARTBEAT_MS = 30000;

let tmpRoot = '';
let jobRoot = '';
let ops = null;
/** Every jobId this file started, so `after()` can reap the runners. */
const started = [];

/** `node -e '<script>'` — the argv a job runs (no shell, no quoting surprises). */
function nodeArgs(script) {
  return [process.execPath, '-e', script];
}

async function startJob(args, ctx = CALLER) {
  const { jobId } = await ops['job.start'].run(args, ctx);
  started.push(jobId);
  return jobId;
}

/** Poll job.status (as `ctx`) until `want`, or fail with a named label. */
async function waitState(jobId, want, ctx = CALLER, timeoutMs = 20000) {
  let last = null;
  await waitFor(async () => {
    last = await ops['job.status'].run({ jobId }, ctx);
    return last.state === want;
  }, { timeoutMs, intervalMs: 25, label: `job ${jobId} -> ${want}` });
  return last;
}

/**
 * Poll until `file` no longer exists. The prune is fire-and-forget inside `job.start`, so its removal
 * lands a tick later; the timeout is a variable (like `waitState`'s) so this is not a short wait.
 */
async function waitGone(file, timeoutMs = 20000) {
  await waitFor(() => !fs.existsSync(file), { timeoutMs, intervalMs: 25, label: `gone: ${file}` });
}

/**
 * Write a hand-made job dir (meta + status) so `lost`, pruning and ownership can be tested without a
 * runner. `opts.root` overrides the job root; `opts.meta` overrides meta fields (e.g. `createdAt`);
 * a `null` status writes meta.json only (the "runner never wrote status" shape).
 */
function writeJobDir(jobId, status, opts = {}) {
  const root = opts.root || jobRoot;
  const dir = path.join(root, jobId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    jobId, name: 'handmade', argv: ['true'], cwd: tmpRoot, deadlineMs: 1, createdAt: Date.now(), owner: { ...CALLER }, ...(opts.meta || {}),
  }));
  if (status !== null) fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(status));
  return dir;
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-job-'));
  jobRoot = path.join(tmpRoot, 'hub-jobs');
  ops = createJobOps({ jobRoot });
});

after(async () => {
  // Reap every runner: cancel ignores an already-finished job, so this is safe after any test.
  for (const jobId of started) {
    try {
      await ops['job.cancel'].run({ jobId }, CALLER);
    } catch {
      // expected: a job whose dir was removed by an earlier test is already gone.
    }
  }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('a real short job reports rc 3, its output, and pages by offset', async () => {
  const jobId = await startJob({
    argv: nodeArgs("process.stdout.write('hello world'); setTimeout(() => process.exit(3), 300);"),
    cwd: tmpRoot,
    name: 'short',
  });
  assert.match(jobId, /^[0-9a-f]{16}$/, 'jobId is 16 lowercase hex chars');

  const done = await waitState(jobId, 'exited');
  assert.equal(done.rc, 3, 'the real exit code comes back');
  assert.equal(done.name, 'short');
  assert.equal(done.timedOut, false);
  assert.equal(done.signal, null);
  assert.ok(done.endedAt >= done.startedAt, 'endedAt is after startedAt');
  assert.equal(done.logBytes, 11, 'the log holds "hello world"');

  const page1 = await ops['job.read'].run({ jobId, limit: 5 }, CALLER);
  assert.equal(page1.data, 'hello');
  assert.equal(page1.bytes, 5);
  assert.equal(page1.next, 5);
  assert.equal(page1.size, 11);
  assert.equal(page1.state, 'exited');

  const page2 = await ops['job.read'].run({ jobId, offset: page1.next, limit: 5 }, CALLER);
  assert.equal(page2.data, ' worl');
  assert.equal(page2.next, 10);

  const tail = await ops['job.read'].run({ jobId, offset: 10 }, CALLER);
  assert.equal(tail.data, 'd');
  assert.equal(tail.next, 11);

  const past = await ops['job.read'].run({ jobId, offset: 11 }, CALLER);
  assert.equal(past.data, '');
  assert.equal(past.bytes, 0);
  assert.equal(past.next, 11, 'next never runs past size');
  assert.equal(past.size, 11);

  // An offset strictly PAST the end is not an error: empty data, next clamped to size.
  const beyond = await ops['job.read'].run({ jobId, offset: 20 }, CALLER);
  assert.equal(beyond.data, '');
  assert.equal(beyond.bytes, 0);
  assert.equal(beyond.next, 11, 'next is clamped to size, not the requested offset');
  assert.equal(beyond.size, 11);
  assert.equal(beyond.offset, 20, 'the requested offset is echoed back');
});

test('the job keeps running after the op promise resolves (start returns before the command ends)', async () => {
  const jobId = await startJob({
    argv: nodeArgs("process.stdout.write('working'); setTimeout(() => process.exit(0), 3000);"),
    cwd: tmpRoot,
  });

  // CAUSAL, not a wall-clock budget: the command is still inside its 3 s
  // sleep, so seeing `running` here IS the proof that start resolved without waiting for the job.
  const live = await ops['job.status'].run({ jobId }, CALLER);
  assert.equal(live.state, 'running', 'the job outlives the op call');
  assert.equal(live.endedAt, null);

  const done = await waitState(jobId, 'exited');
  assert.equal(done.rc, 0);
});

test('an omitted cwd runs the job in the injected home and the child gets HUB_JOB_DIR + HUB_JOB_REPO_ROOT', async () => {
  // The default repo root must be the tools repo root (__dirname is packages/ctm/tests here).
  assert.equal(DEFAULT_REPO_ROOT, path.resolve(__dirname, '..', '..', '..'), 'and it is one level above lib/');

  const homeDir = path.join(tmpRoot, 'injected-home');
  fs.mkdirSync(homeDir, { recursive: true });
  const repoRoot = path.join(tmpRoot, 'injected-repo-root');
  const envOps = createJobOps({ jobRoot, homedir: () => homeDir, repoRoot });

  // No `cwd` arg -> the member user's home (homeDir), the same default `exec` uses. Caller args that
  // look like the env vars must be IGNORED (neither value comes from args).
  const { jobId } = await envOps['job.start'].run({
    argv: nodeArgs('console.log(JSON.stringify({dir:process.env.HUB_JOB_DIR,root:process.env.HUB_JOB_REPO_ROOT,cwd:process.cwd()}));'),
    HUB_JOB_DIR: '/tmp/caller-supplied',
    HUB_JOB_REPO_ROOT: '/tmp/caller-supplied',
  }, CALLER);
  started.push(jobId);

  const done = await waitState(jobId, 'exited');
  assert.equal(done.rc, 0);
  const seen = JSON.parse((await ops['job.read'].run({ jobId }, CALLER)).data.trim());
  assert.equal(seen.dir, path.join(jobRoot, jobId), 'HUB_JOB_DIR is the job’s own directory, not the arg');
  assert.equal(seen.root, repoRoot, 'HUB_JOB_REPO_ROOT is the injected repo root, not the arg');
  assert.equal(seen.cwd, fs.realpathSync(homeDir), 'the command ran in the injected home');
});

test('the deadline SIGTERMs the job group and reports rc 124 with timedOut', async () => {
  const jobId = await startJob({
    argv: nodeArgs('setTimeout(() => {}, 60000);'),
    cwd: tmpRoot,
    deadlineMs: 300,
  });
  const done = await waitState(jobId, 'exited');
  assert.equal(done.state, 'exited');
  assert.equal(done.timedOut, true);
  assert.equal(done.rc, 124, 'rc 124 is the deadline code tools/bounded.js uses');
  assert.equal(done.signal, 'SIGTERM');
});

test('the deadline drains the whole group — a TERM-ignoring grandchild does not survive', async () => {
  // The leader (`sh`) dies on SIGTERM, but the grandchild it left behind ignores it. tools/bounded.js
  // never exits leaving such a member behind; the runner must drain the group before recording exit.
  const inner = 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 60000);';
  const jobId = await startJob({ argv: ['/bin/sh', '-c', `"${process.execPath}" -e '${inner}' & wait`], cwd: tmpRoot, deadlineMs: 300 });
  const done = await waitState(jobId, 'exited', CALLER, 30000);
  assert.equal(done.timedOut, true);
  assert.equal(done.rc, 124);

  const raw = JSON.parse(fs.readFileSync(path.join(jobRoot, jobId, 'status.json'), 'utf8'));
  assert.ok(Number.isInteger(raw.pid) && raw.pid > 1, 'the group leader pid is recorded');
  await waitFor(() => {
    try {
      process.kill(-raw.pid, 0);
      return false;
    } catch (error) {
      return error.code === 'ESRCH';
    }
  }, { intervalMs: 25, label: `job group ${raw.pid} is gone` });
});

test('cancel stops a running job; the runner records the exit; cancelling again is a no-op', async () => {
  const jobId = await startJob({
    argv: nodeArgs('setTimeout(() => {}, 60000);'),
    cwd: tmpRoot,
    deadlineMs: 60000,
  });
  const before = await ops['job.status'].run({ jobId }, CALLER);
  assert.equal(before.state, 'running');

  const cancelled = await ops['job.cancel'].run({ jobId }, CALLER);
  assert.equal(cancelled.ok, true);
  assert.ok(cancelled.state === 'running' || cancelled.state === 'exited');

  const done = await waitState(jobId, 'exited');
  assert.equal(done.state, 'exited');
  assert.equal(done.signal, 'SIGTERM', 'the group got SIGTERM');

  const again = await ops['job.cancel'].run({ jobId }, CALLER);
  assert.deepEqual(again, { ok: true, state: 'exited' });
});

test('a different caller gets job_not_found for status/read/cancel, and the job keeps running', async () => {
  const jobId = await startJob({
    argv: nodeArgs('setTimeout(() => {}, 60000);'),
    cwd: tmpRoot,
    deadlineMs: 60000,
  });
  const otherMachine = { machineInstanceId: 'box-other', callerSessionId: 'caller-job' };
  const otherSession = { machineInstanceId: 'box-job', callerSessionId: 'caller-other' };

  for (const op of ['job.status', 'job.read', 'job.cancel']) {
    await assert.rejects(() => ops[op].run({ jobId }, otherMachine), (error) => error.code === 'job_not_found', `${op} (other machine)`);
    await assert.rejects(() => ops[op].run({ jobId }, otherSession), (error) => error.code === 'job_not_found', `${op} (other session)`);
  }
  // The refused caller learned nothing and changed nothing: the owner still sees a running job.
  const live = await ops['job.status'].run({ jobId }, CALLER);
  assert.equal(live.state, 'running');
  await ops['job.cancel'].run({ jobId }, CALLER);
  await waitState(jobId, 'exited');
});

test('an unknown or malformed jobId is job_not_found (no path traversal)', async () => {
  for (const bad of ['../x', '/etc/passwd', 'abc', 42, '', null, 'a'.repeat(15), 'ABCDEF0123456789', 'g'.repeat(16)]) {
    await assert.rejects(() => ops['job.status'].run({ jobId: bad }, CALLER), (error) => error.code === 'job_not_found', `jobId ${JSON.stringify(bad)}`);
  }
  // Well-formed but unknown.
  await assert.rejects(() => ops['job.status'].run({ jobId: 'f'.repeat(16) }, CALLER), (error) => error.code === 'job_not_found');
});

test('the fifth simultaneously-running job is refused job_capacity', async () => {
  const ids = [];
  for (let index = 0; index < MAX_RUNNING_JOBS; index += 1) {
    ids.push(await startJob({ argv: nodeArgs('setTimeout(() => {}, 60000);'), cwd: tmpRoot, deadlineMs: 60000 }));
  }
  await assert.rejects(
    () => ops['job.start'].run({ argv: nodeArgs('0'), cwd: tmpRoot }, CALLER),
    (error) => error.code === 'job_capacity',
  );
  // Reap them here so later cases (and the file's exit) are not blocked by the cap.
  for (const jobId of ids) await ops['job.cancel'].run({ jobId }, CALLER);
  for (const jobId of ids) await waitState(jobId, 'exited');
});

test('a job whose runner is gone (dead pid or stale heartbeat) is lost; an EPERM runner stays running', async () => {
  const staleId = 'a'.repeat(16);
  writeJobDir(staleId, { state: 'running', pid: null, runnerPid: null, startedAt: 1, heartbeatAt: Date.now() - 10 * HEARTBEAT_MS });
  assert.equal((await ops['job.status'].run({ jobId: staleId }, CALLER)).state, 'lost', 'stale heartbeat is lost');

  const deadOps = createJobOps({
    jobRoot,
    kill: () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); },
  });
  const deadId = 'b'.repeat(16);
  writeJobDir(deadId, { state: 'running', pid: 123456, runnerPid: 123456, startedAt: Date.now(), heartbeatAt: Date.now() });
  assert.equal((await deadOps['job.status'].run({ jobId: deadId }, CALLER)).state, 'lost', 'a dead runner pid is lost');
  assert.equal((await ops['job.read'].run({ jobId: deadId }, CALLER)).state, 'lost', 'job.read agrees on the state');

  const epermOps = createJobOps({
    jobRoot,
    kill: () => { throw Object.assign(new Error('not ours'), { code: 'EPERM' }); },
  });
  const liveId = 'c'.repeat(16);
  writeJobDir(liveId, { state: 'running', pid: 123456, runnerPid: 123456, startedAt: Date.now(), heartbeatAt: Date.now() });
  assert.equal((await epermOps['job.status'].run({ jobId: liveId }, CALLER)).state, 'running', 'EPERM means the runner exists and is not ours to signal');
});

test('prune reaps a dir whose runner died (non-exited status) once its last sign of life is stale', async () => {
  // A private job root: this case seeds dirs that count as running, and the shared root already holds
  // handmade running dirs from the `lost` case -- a shared root could tip over MAX_RUNNING_JOBS.
  const root = path.join(tmpRoot, 'prune-died');
  const old = Date.now() - 25 * 60 * 60 * 1000; // 25 h -- past JOB_TERMINAL_MAX_AGE_MS
  const daysAgo3 = Date.now() - 3 * 24 * 60 * 60 * 1000;

  // A runner SIGKILLed mid-run leaves `state:'running'`; every stamp it left is 25 h old.
  const diedId = 'd'.repeat(16);
  writeJobDir(diedId, { state: 'running', pid: null, runnerPid: null, startedAt: old, heartbeatAt: old }, { root, meta: { createdAt: old } });

  // Started 3 days ago but STILL heartbeating 1 min ago: the newest sign of life keeps it, so a live
  // job is never reaped. meta.createdAt is old too, so only `heartbeatAt` can save it.
  const beatingId = 'e'.repeat(16);
  writeJobDir(beatingId, { state: 'running', pid: null, runnerPid: null, startedAt: daysAgo3, heartbeatAt: Date.now() - 60000 }, { root, meta: { createdAt: daysAgo3 } });

  // `job.start` prunes in the background (best effort), so the removal lands a tick later.
  const pruneOps = createJobOps({ jobRoot: root });
  const { jobId } = await pruneOps['job.start'].run({ argv: nodeArgs('0'), cwd: tmpRoot }, CALLER);
  try {
    await waitGone(path.join(root, diedId));
    assert.equal(fs.existsSync(path.join(root, beatingId)), true, 'a recently-heartbeating running dir is kept');
  } finally {
    await pruneOps['job.cancel'].run({ jobId }, CALLER);
  }
});

test('prune still reaps an exited dir by endedAt and a status-less dir by meta.createdAt', async () => {
  const root = path.join(tmpRoot, 'prune-terminal');
  const old = Date.now() - 25 * 60 * 60 * 1000; // 25 h

  const exitedOldId = 'f'.repeat(16);
  writeJobDir(exitedOldId, { state: 'exited', endedAt: old }, { root, meta: { createdAt: old } });

  // Exited just now: kept even though meta.createdAt is old -- the exited branch ages by `endedAt`.
  const exitedNewId = '0'.repeat(16);
  writeJobDir(exitedNewId, { state: 'exited', endedAt: Date.now() }, { root, meta: { createdAt: old } });

  // No status.json at all: aged by meta.createdAt (unchanged behaviour).
  const statuslessId = '1'.repeat(16);
  writeJobDir(statuslessId, null, { root, meta: { createdAt: old } });

  const pruneOps = createJobOps({ jobRoot: root });
  const { jobId } = await pruneOps['job.start'].run({ argv: nodeArgs('0'), cwd: tmpRoot }, CALLER);
  try {
    await waitGone(path.join(root, exitedOldId));
    await waitGone(path.join(root, statuslessId));
    assert.equal(fs.existsSync(path.join(root, exitedNewId)), true, 'a just-exited dir is kept');
  } finally {
    await pruneOps['job.cancel'].run({ jobId }, CALLER);
  }
});

test('job.start refuses bad args, a bad cwd, a bad name and a win32 host with named codes', async () => {
  const tmp = tmpRoot; // an existing absolute directory
  await assert.rejects(() => ops['job.start'].run({ argv: [] }, CALLER), (error) => error.code === 'args_invalid', 'empty argv');
  await assert.rejects(() => ops['job.start'].run({ argv: 'node' }, CALLER), (error) => error.code === 'args_invalid', 'argv not an array');
  await assert.rejects(() => ops['job.start'].run({ argv: Array.from({ length: 257 }, () => 'x') }, CALLER), (error) => error.code === 'args_invalid', 'too many argv items');
  await assert.rejects(() => ops['job.start'].run({ argv: ['x', 'a'.repeat(20 * 1024)] }, CALLER), (error) => error.code === 'args_invalid', 'argv over 16 KiB');
  await assert.rejects(() => ops['job.start'].run({ argv: ['x'], name: 'has space' }, CALLER), (error) => error.code === 'args_invalid', 'bad name chars');
  await assert.rejects(() => ops['job.start'].run({ argv: ['x'], name: 'a'.repeat(65) }, CALLER), (error) => error.code === 'args_invalid', 'name too long');
  await assert.rejects(() => ops['job.start'].run({ argv: ['x'], cwd: 'relative/path' }, CALLER), (error) => error.code === 'cwd_not_absolute');
  await assert.rejects(() => ops['job.start'].run({ argv: ['x'], cwd: path.join(tmp, 'nope') }, CALLER), (error) => error.code === 'cwd_not_found');
  const aFile = path.join(tmpRoot, 'not-a-dir.txt');
  fs.writeFileSync(aFile, 'x');
  await assert.rejects(() => ops['job.start'].run({ argv: ['x'], cwd: aFile }, CALLER), (error) => error.code === 'cwd_not_found', 'cwd is a file, not a dir');

  const winOps = createJobOps({ jobRoot, platform: 'win32' });
  await assert.rejects(() => winOps['job.start'].run({ argv: ['x'] }, CALLER), (error) => error.code === 'job_unsupported_platform');
});

test('every job op is tier exec and registerJobOps registers the four names', () => {
  for (const [name, def] of Object.entries(createJobOps({ jobRoot }))) {
    assert.equal(def.tier, 'exec', `${name} must be tier exec`);
  }
  hubBridge._resetForTests();
  hubBridge.configure({ now: () => 1, getMirrorSessionMachine: () => null });
  assert.throws(() => registerJobOps(null, {}), /registerOp must be a function/, 'a bridge-less registrar is refused');
  registerJobOps(hubBridge, { jobRoot });
  const names = hubBridge.listOps();
  for (const name of ['job.start', 'job.status', 'job.read', 'job.cancel']) {
    assert.ok(names.includes(name), `${name} is registered`);
  }
  hubBridge._resetForTests();
});
