'use strict';
// @test-inputs: ../tools/bounded.js
//
// Follow-up (tools/bounded.js): the wrapper SIGTERMs the child's whole process GROUP at its
// deadline (and on a forwarded cancellation), but tools/test-process-launcher.js resolves on the
// GROUP LEADER's close. A leader that dies on SIGTERM while a TERM-ignoring grandchild in the
// same group lives on therefore used to leave that grandchild RUNNING after bounded.js had
// already printed `outcome=deadline code=124` and exited -- seen as signal-witness processes
// outliving bounded.js in tests-integration/test-gate-early-verdict.test.js. Callers
// assume the group is gone when bounded.js exits, so the wrapper now drains the group (bounded
// by the grace window that began at the SIGTERM, plus a short confirmation) before classifying.
//
// Drive the REAL tools/bounded.js with real processes. They need the launcher's
// pid-identity check to be able to verify the child it just spawned: tools/test-broker-context.js
// `processStart` shells out to `ps -o lstart= -p <pid>`. A host that denies `ps` makes that check
// fail closed and the launcher never signals anything, which is not what these cases are about,
// so PATH is built with a deterministic `ps` first (writeStubPs). The check only ever compares
// two readings of the same live pid, and a constant is what a live, unchanged process yields.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { waitFor } = require('../tools/wait-for.js');
const { buildSandboxCliEnv } = require('../packages/shared/sandbox-cli-env.js');
const { binScript } = require('../packages/shared/repo-root.js');
const bounded = require('../tools/bounded.js');

const BOUNDED_JS = binScript('bounded.js', __dirname);
const WITNESS_WRITE_INTERVAL_MS = 20;
// The quiet-window signal ("the witness file stops growing"), expressed as a condition on an INDEPENDENT
// process's progress (~300 ms of ticker appends) instead of a sleep: a quiet window that can
// only get longer under load, never shorter, and no test-side timer of its own.
const QUIET_TICKS = 15;

// The grandchild: ignores SIGTERM and keeps appending to the witness file it is given.
const GRANDCHILD_SOURCE = "process.on('SIGTERM',()=>{});const fs=require('node:fs');"
  + `setInterval(()=>fs.appendFileSync(process.argv[1],'x'),${WITNESS_WRITE_INTERVAL_MS});`;

// The leader: starts that grandchild in ITS OWN process group (a plain, non-detached spawn
// inherits the group), records the pid, then waits. It installs no signal handler, so it dies on
// the launcher's SIGTERM while the grandchild above survives it -- the regression's exact shape.
const LEADER_SOURCE = `'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const [witness, pidFile] = process.argv.slice(2);
const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(GRANDCHILD_SOURCE)}, witness], { stdio: 'ignore' });
fs.writeFileSync(pidFile, String(grandchild.pid));
setInterval(() => {}, 1000);
`;

// An independent writer: the quiet-window barrier (never a witness of its own).
const TICKER_SOURCE = "const fs=require('node:fs');"
  + `setInterval(()=>fs.appendFileSync(process.argv[1],'y'),${WITNESS_WRITE_INTERVAL_MS});`;

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bounded-drain-${name}-`));
}

// A deterministic `ps -o lstart= -p <pid>`: one stable line for any pid, which is exactly what a
// live, unchanged process reports. It goes FIRST on the child's PATH so the launcher's identity
// check can verify a child on hosts where the real `ps` is unavailable to a test process.
function writeStubPs(dir) {
  const bin = path.join(dir, 'stub-bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nprintf \'%s\\n\' "Thu Nov  6 00:00:00 2026"\n', { mode: 0o755 });
  return bin;
}

function childEnv(dir) {
  const env = buildSandboxCliEnv({ prepend: [writeStubPs(dir)] });
  // tools/bounded.js now acquires a session-tied `restart` inhibitor whenever CTM_SESSION_ID is
  // set, and the registry root is CTM_RESTART_INHIBITOR_DIR else `$XDG_STATE_HOME/ctm-memda/...`. A
  // sandboxed env copies the caller's environment (packages/shared/sandbox-cli-env.js deletes only the
  // CREDENTIAL_ENV_KEYS), so without this a case would write the REAL registry of whoever runs the
  // suite. Both are therefore pinned here: the hold lands in this case's own temp dir, and the
  // session id is this file's own (the opt-out cases delete it to prove the opt-out).
  env.CTM_RESTART_INHIBITOR_DIR = path.join(dir, 'registry');
  env.CTM_SESSION_ID = 'bounded-drain-test';
  return env;
}

function killQuietly(signal, target) {
  // 0, 1 and -1 are the caller's group, init and every process: never a cleanup target, and a
  // pid that was never recorded must not become one.
  if (!Number.isSafeInteger(target) || target === 0 || target === 1 || target === -1) return;
  try { process.kill(target, signal); } catch { /* expected: the process is already gone (ESRCH) */ }
}

function readPid(file) {
  try {
    const pid = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
  } catch { /* expected: no pid file yet -- the leader writes it, and a failed run writes none */ return null; }
}

function pgidOf(stderr) {
  const match = /\[bounded\] start .* pgid=(\d+)/.exec(stderr);
  return match ? Number(match[1]) : null;
}

// Spawn the real wrapper with both transcripts captured; the promise resolves with the exit
// status, the signal and the two transcripts once it is joined.
function runBounded(args, { env, cwd }) {
  const child = spawn(process.execPath, [BOUNDED_JS, ...args], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const stdout = [];
  const stderr = [];
  child.stdout.on('data', (chunk) => stdout.push(chunk));
  child.stderr.on('data', (chunk) => stderr.push(chunk));
  return new Promise((resolve) => {
    child.once('close', (status, signal) => resolve({
      status, signal: signal || null, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'),
    }));
    child.once('error', (error) => resolve({ status: null, signal: null, error, stdout: '', stderr: '' }));
  });
}

// Like runBounded, but hands back the live child so a case can signal the wrapper mid-run
// (SIGTERM, SIGKILL) and read the transcript it had printed by then. Resolution is on 'exit', not
// 'close': the wrapper's own child inherits the pipes, so 'close' would not fire until that
// descendant is gone -- a SIGKILLed wrapper is reaped long before it.
function spawnLauncher(args, { env, cwd }) {
  const proc = spawn(process.execPath, [BOUNDED_JS, ...args], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const stderr = [];
  proc.stderr.on('data', (chunk) => stderr.push(chunk));
  return {
    proc,
    stderrText: () => Buffer.concat(stderr).toString('utf8'),
    exited: new Promise((resolve) => proc.once('exit', (status, signal) => resolve({ status, signal: signal || null }))),
  };
}

function startTicker(t, file, env) {
  const child = spawn(process.execPath, ['-e', TICKER_SOURCE, file], { stdio: 'ignore', env });
  t.after(() => killQuietly('SIGKILL', child.pid));
  return child;
}

function tickerSize(file) {
  try { return fs.statSync(file).size; } catch { /* expected: before the ticker's first append */ return 0; }
}

// ---------------------------------------------------------------------------
// The regression, with real processes.
// ---------------------------------------------------------------------------

test('a deadline exit never returns while a TERM-ignoring member of the group is alive', async (t) => {
  const dir = tempDir('ac1');
  const witness = path.join(dir, 'witness.txt');
  const pidFile = path.join(dir, 'grandchild.pid');
  const leader = path.join(dir, 'leader.js');
  fs.writeFileSync(leader, LEADER_SOURCE);
  const env = childEnv(dir);
  t.after(() => killQuietly('SIGKILL', readPid(pidFile) ?? 0));

  const result = await runBounded(
    ['--deadline-ms', '800', '--grace-ms', '300', '--label', 'ac1', '--', process.execPath, leader, witness, pidFile],
    { env, cwd: dir },
  );
  const grandchildPid = readPid(pidFile);
  assert.ok(grandchildPid !== null, `the leader must have recorded its grandchild:\n${result.stderr}`);
  // The whole group is the wrapper's to clean up: nothing it started may outlive it.
  t.after(() => killQuietly('SIGKILL', -(pgidOf(result.stderr) ?? grandchildPid)));

  // A deadline still leaves the wrapper on SIGKILL semantics, now because a leftover member
  // needed one (the leader alone died on the SIGTERM).
  assert.equal(result.status, 137, `bounded must exit 137, not ${result.status}:\n${result.stderr}`);
  assert.match(result.stderr, /\[bounded\] end .* outcome=killed code=137 /);

  // 1. the grandchild is GONE -- not merely quiet: ESRCH is the kernel saying the pid is reaped.
  assert.throws(() => process.kill(grandchildPid, 0), { code: 'ESRCH' });

  // 2. and it wrote nothing after the wrapper returned: the witness is byte-for-byte unchanged
  //    across ~300 ms of an independent ticker's writes.
  const quietSize = fs.statSync(witness).size;
  const ticker = path.join(dir, 'ticker.txt');
  startTicker(t, ticker, env);
  await waitFor(() => tickerSize(ticker) >= QUIET_TICKS, { label: 'witness quiet window (~300 ms of ticker writes)' });
  assert.equal(fs.statSync(witness).size, quietSize);
});

// ---------------------------------------------------------------------------
// The paths the drain must NOT change.
// ---------------------------------------------------------------------------

test('a command that exits on SIGTERM with no stragglers still reports deadline/124', async (t) => {
  const dir = tempDir('ac2');
  const env = childEnv(dir);
  const wellBehaved = 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);';
  // The grace is the wrapper's maximum on purpose: this case is about WHICH verdict a SIGTERM-honouring
  // command gets, not how fast it honours it. The child exits the moment SIGTERM arrives, so a long
  // grace costs nothing here; a 300 ms grace was a timing assumption that a loaded host broke (the run reported:
  // `outcome=killed code=137 elapsedMs=728` -- the child had not exited 300 ms after SIGTERM, so the
  // wrapper escalated to SIGKILL and the test read 137 instead of the deadline's 124).
  const result = await runBounded(
    ['--deadline-ms', '400', '--grace-ms', String(bounded.BOUNDED_MAX_GRACE_MS), '--label', 'ac2', '--', process.execPath, '-e', wellBehaved],
    { env, cwd: dir },
  );
  t.after(() => killQuietly('SIGKILL', -(pgidOf(result.stderr) ?? 0)));
  assert.equal(result.status, 124, `expected the deadline verdict:\n${result.stderr}`);
  assert.match(result.stderr, /\[bounded\] end .* outcome=deadline code=124 /);
  assert.doesNotMatch(result.stderr, /still alive after SIGKILL/);
});

test('a command that finishes before the deadline keeps its own exit code', async (t) => {
  const dir = tempDir('ac3');
  const env = childEnv(dir);
  const result = await runBounded(
    ['--deadline-ms', '5000', '--grace-ms', '300', '--label', 'ac3', '--', process.execPath, '-e', 'process.exit(7)'],
    { env, cwd: dir },
  );
  t.after(() => killQuietly('SIGKILL', -(pgidOf(result.stderr) ?? 0)));
  assert.equal(result.status, 7, `expected the command's own code:\n${result.stderr}`);
  assert.match(result.stderr, /\[bounded\] end .* outcome=exited code=7 /);
  assert.doesNotMatch(result.stderr, /still alive after SIGKILL/);
});

// ---------------------------------------------------------------------------
// The drain helper, with injected kill / now / sleep.
// ---------------------------------------------------------------------------

// An injected clock: `sleep` moves it, so the helper's two windows are drivable without waiting
// on anything (a frozen clock is a separate case, below).
function fakeClock(start = 0) {
  const clock = { steps: [], at: start };
  clock.now = () => clock.at;
  clock.sleep = async (ms) => { clock.steps.push(ms); clock.at += ms; };
  return clock;
}

function esrch() {
  return Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
}

// `stragglers` models the group: probes succeed while members remain, and a SIGKILL removes them
// only when the case says it does.
function recordingKill(calls, { collapses }) {
  let stragglers = true;
  const kill = (target, signal) => {
    calls.push({ target, signal });
    if (signal === 'SIGKILL') {
      if (collapses) stragglers = false;
      return;
    }
    if (!stragglers) throw esrch();
  };
  return kill;
}

test('an empty group is never signalled and never waited on', async () => {
  const calls = [];
  const kill = (target, signal) => { calls.push({ target, signal }); throw esrch(); };
  const result = await bounded.drainGroup({
    pgid: 4242, graceEndsAt: 1000, kill,
    now: () => 0, sleep: async () => { throw new Error('an empty group must not sleep'); },
  });
  assert.deepEqual(result, { killed: false, alive: false, signalError: null });
  assert.deepEqual(calls, [{ target: -4242, signal: 0 }]);
});

test('a group alive past the grace is SIGKILLed exactly once, then confirmed empty', async () => {
  const calls = [];
  const clock = fakeClock();
  const result = await bounded.drainGroup({
    pgid: 99, graceEndsAt: 1000, kill: recordingKill(calls, { collapses: true }),
    now: clock.now, sleep: clock.sleep,
  });
  assert.deepEqual(result, { killed: true, alive: false, signalError: null });
  assert.equal(calls.filter((call) => call.signal === 'SIGKILL').length, 1);
  assert.ok(calls.every((call) => call.target === -99));
  assert.deepEqual([...new Set(calls.filter((call) => call.signal !== 'SIGKILL').map((call) => call.signal))], [0]);
  // The SIGKILL waits the whole grace window, at the poll interval, and nothing after it.
  assert.equal(clock.at, 1000);
  assert.deepEqual([...new Set(clock.steps)], [25]);
});

test('a group that survives the SIGKILL is unproven once the confirm window elapses', async () => {
  const calls = [];
  const clock = fakeClock();
  const result = await bounded.drainGroup({
    pgid: 7, graceEndsAt: 1000, kill: recordingKill(calls, { collapses: false }),
    now: clock.now, sleep: clock.sleep,
  });
  assert.deepEqual(result, { killed: true, alive: true, signalError: null });
  assert.equal(calls.filter((call) => call.signal === 'SIGKILL').length, 1);
  assert.equal(clock.at, 1000 + bounded.DRAIN_CONFIRM_MS);
});

test('a clock that never advances cannot spin the drain', async () => {
  const calls = [];
  const result = await bounded.drainGroup({
    pgid: 7, graceEndsAt: 1000, kill: recordingKill(calls, { collapses: false }),
    now: () => 0, sleep: async () => {}, maxPolls: 3,
  });
  assert.deepEqual(result, { killed: true, alive: true, signalError: null });
  // One probe per poll in the grace window, the SIGKILL, and the confirm loop's first probe --
  // then the cap stops it, so a clock that never advances cannot spin.
  assert.equal(calls.length, 6);
});

test('groupAlive treats a malformed group as not ours and EPERM as still alive', () => {
  const esrchKill = () => { throw esrch(); };
  const epermKill = () => { throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' }); };
  const okKill = () => {};
  assert.equal(bounded.groupAlive(okKill, 123), true);
  assert.equal(bounded.groupAlive(esrchKill, 123), false);
  assert.equal(bounded.groupAlive(epermKill, 123), true);
  for (const pgid of [null, undefined, 0, 1, -5, 1.5, NaN]) assert.equal(bounded.groupAlive(okKill, pgid), false);
});

test('classification keeps a forwarded cancellation at 128+signal', () => {
  const killed = { killed: true, alive: false, signalError: null };
  const unproven = { killed: true, alive: true, signalError: null };
  assert.deepEqual(bounded.classifyDrained({ outcome: 'deadline', code: 124 }, 'deadline', killed), { outcome: 'killed', code: 137 });
  assert.deepEqual(bounded.classifyDrained({ outcome: 'cancelled', code: 143 }, 'signal', killed), { outcome: 'cancelled', code: 143 });
  assert.deepEqual(bounded.classifyDrained({ outcome: 'cancelled', code: 143 }, 'signal', unproven), { outcome: 'unproven', code: 137 });
  assert.deepEqual(bounded.classifyDrained({ outcome: 'killed', code: 137 }, 'deadline', null), { outcome: 'killed', code: 137 });
  assert.deepEqual(bounded.classifyDrained({ outcome: 'exited', code: 0 }, null, null), { outcome: 'exited', code: 0 });
});

test('only deadline and forwarded-signal resolutions are drained, and from their SIGTERM moment', () => {
  assert.equal(bounded.drainReasonFor({ terminationReason: 'deadline' }), 'deadline');
  assert.equal(bounded.drainReasonFor({ terminationReason: 'signal' }), 'signal');
  for (const reason of [null, undefined, 'SIGTERM', 'registry-error']) {
    assert.equal(bounded.drainReasonFor({ terminationReason: reason }), null);
  }
  assert.equal(bounded.drainGraceEndsAt('deadline', { startedAt: 10, deadlineMs: 800, graceMs: 300, forwardedAt: null }), 1110);
  assert.equal(bounded.drainGraceEndsAt('signal', { startedAt: 10, deadlineMs: 800, graceMs: 300, forwardedAt: 55 }), 355);
});

// ---------------------------------------------------------------------------
// A background shell declares the work it holds a restart against
// (the restart-no-interrupt contract).
//
// Every case drives the REAL tools/bounded.js against a registry dir inside its own temp dir (through
// childEnv), so no case can write the real registry. The registry is read through the ONE client
// (packages/ctm/lib/restart-inhibitors.js), never re-implemented here.
// ---------------------------------------------------------------------------

// The project directory comes from the repo layout, never a literal spelling (lint/layout-literal-lint.js):
// the OSS export moves `packages/ctm/` to `packages/ctm/`, so a hardcoded path is true in one
// tree and stale in the other.
const { projectDirs } = require('../tools/lib-repo-layout');
const inhibitors = require(path.join('..', projectDirs().ctm, 'lib', 'restart-inhibitors'));

// The ids currently in a registry dir, live or not; [] before the first acquire and after the last
// release. Never throws: an absent registry dir is exactly "no holds".
function heldIds(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => name.replace(/\.json$/, ''));
  } catch { /* expected: the registry dir only exists once something acquired */ return []; }
}

function inhibitorLineId(stderr) {
  const match = /^\[bounded\] inhibitor (inh_[0-9a-f]+) scope=restart$/m.exec(stderr);
  return match ? match[1] : null;
}

test('a bounded command holds a session-tied restart inhibitor for its lifetime, visible to list', async () => {
  const dir = tempDir('drain-hold');
  const env = childEnv(dir);
  const registry = env.CTM_RESTART_INHIBITOR_DIR;
  const running = runBounded(
    ['--deadline-ms', '60000', '--label', 'drain', '--', process.execPath, '-e', 'setTimeout(()=>{},900)'],
    { env, cwd: dir },
  );

  // The hold appears while the command is still running, and `list` sees it as live.
  await waitFor(() => heldIds(registry).length === 1, { label: 'the bounded shell acquired its hold' });
  const entries = await inhibitors.list({ dir: registry });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].state, 'live', JSON.stringify(entries[0]));
  assert.deepEqual(entries[0].scopes, ['restart']);
  assert.equal(entries[0].session_id, 'bounded-drain-test');
  assert.equal(entries[0].reason, 'bounded: drain');

  const result = await running;
  assert.equal(result.status, 0, result.stderr);
  assert.equal(inhibitorLineId(result.stderr), entries[0].id, 'the one [bounded] inhibitor line names the hold');
  // Released on the natural exit: nothing is left behind.
  assert.deepEqual(heldIds(registry), []);
});

test('the deadline kill (124) releases the hold', async (t) => {
  const dir = tempDir('drain-deadline');
  const env = childEnv(dir);
  const registry = env.CTM_RESTART_INHIBITOR_DIR;
  const child = spawnLauncher(['--deadline-ms', '1500', '--label', 'drain-deadline', '--', process.execPath, '-e', 'setTimeout(()=>{},30000)'], { env, cwd: dir });
  t.after(() => killQuietly('SIGKILL', -(pgidOf(child.stderrText()) ?? 0)));
  await waitFor(() => heldIds(registry).length === 1, { label: 'the hold was acquired' });
  const { status } = await child.exited;
  assert.equal(status, 124, child.stderrText());
  assert.ok(inhibitorLineId(child.stderrText()), child.stderrText());
  assert.deepEqual(heldIds(registry), [], 'released on the deadline path');
});

test('a SIGTERM forwarded by the caller releases the hold', async (t) => {
  const dir = tempDir('drain-sigterm');
  const env = childEnv(dir);
  const registry = env.CTM_RESTART_INHIBITOR_DIR;
  const child = spawnLauncher(['--deadline-ms', '60000', '--label', 'drain-sigterm', '--', process.execPath, '-e', 'setTimeout(()=>{},30000)'], { env, cwd: dir });
  t.after(() => killQuietly('SIGKILL', -(pgidOf(child.stderrText()) ?? 0)));
  await waitFor(() => heldIds(registry).length === 1, { label: 'the hold was acquired' });
  child.proc.kill('SIGTERM');
  const { status, signal } = await child.exited;
  assert.ok(inhibitorLineId(child.stderrText()), child.stderrText());
  assert.notEqual(status, 0, `a cancelled wrapper must not report success:\n${child.stderrText()}`);
  assert.ok(status === 143 || signal === 'SIGTERM', `status=${status} signal=${signal}`);
  assert.deepEqual(heldIds(registry), [], 'released on the forwarded-signal path');
});

test('a wrapper killed with SIGKILL cannot release, and the hold reads stale through holder_exit', async (t) => {
  const dir = tempDir('drain-stale');
  const env = childEnv(dir);
  const registry = env.CTM_RESTART_INHIBITOR_DIR;
  // A short-lived child on purpose: the wrapper is SIGKILLed, so nothing can clean the group up and
  // a long-lived grandchild would be left running after this case.
  const child = spawnLauncher(['--deadline-ms', '60000', '--label', 'drain-stale', '--', process.execPath, '-e', 'setTimeout(()=>{},2000)'], { env, cwd: dir });
  t.after(() => killQuietly('SIGKILL', child.proc.pid));
  await waitFor(() => heldIds(registry).length === 1, { label: 'the hold was acquired' });
  // SIGKILL skips every release path the wrapper has; the registry's own liveness rule must answer.
  child.proc.kill('SIGKILL');
  await child.exited;
  const entries = await inhibitors.list({ dir: registry });
  assert.equal(entries.length, 1, 'the crash left the file behind');
  assert.equal(entries[0].state, 'stale', JSON.stringify(entries[0]));
  assert.equal(entries[0].stale_reason, 'holder_exit');
});

test('without CTM_SESSION_ID no inhibitor is created', async (t) => {
  const dir = tempDir('ac4b-nosession');
  const env = childEnv(dir);
  delete env.CTM_SESSION_ID;
  const result = await runBounded(
    ['--deadline-ms', '60000', '--label', 'ac4b', '--', process.execPath, '-e', 'process.exit(0)'],
    { env, cwd: dir },
  );
  t.after(() => killQuietly('SIGKILL', -(pgidOf(result.stderr) ?? 0)));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(inhibitorLineId(result.stderr), null, 'no hold line without a session');
  assert.deepEqual(heldIds(env.CTM_RESTART_INHIBITOR_DIR), []);
});

test('--no-inhibit creates no inhibitor even with CTM_SESSION_ID set', async (t) => {
  const dir = tempDir('ac4b-noinhibit');
  const env = childEnv(dir);
  assert.ok(env.CTM_SESSION_ID, 'this case is only meaningful with a session id set');
  const result = await runBounded(
    ['--no-inhibit', '--deadline-ms', '60000', '--label', 'ac4b-off', '--', process.execPath, '-e', 'process.exit(0)'],
    { env, cwd: dir },
  );
  t.after(() => killQuietly('SIGKILL', -(pgidOf(result.stderr) ?? 0)));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(inhibitorLineId(result.stderr), null);
  assert.deepEqual(heldIds(env.CTM_RESTART_INHIBITOR_DIR), []);
  // The opt-out is a switch, not a valued flag: `--no-inhibit=true` is refused rather than silently
  // reading `=true` as the command.
  const refused = await runBounded(['--no-inhibit=true', '--deadline-ms', '100', '--', process.execPath, '-e', 'process.exit(0)'], { env, cwd: dir });
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /unknown argument --no-inhibit=true/);
});

test('an unwritable registry dir prints one line and the command still runs with its own code', async (t) => {
  const dir = tempDir('ac4d');
  const env = childEnv(dir);
  // A read-only parent: the registry dir cannot be created under it.
  const readOnly = path.join(dir, 'readonly');
  fs.mkdirSync(readOnly, { recursive: true });
  fs.chmodSync(readOnly, 0o500);
  t.after(() => fs.chmodSync(readOnly, 0o700));
  env.CTM_RESTART_INHIBITOR_DIR = path.join(readOnly, 'registry');

  const result = await runBounded(
    ['--deadline-ms', '60000', '--label', 'ac4d', '--', process.execPath, '-e', 'process.exit(7)'],
    { env, cwd: dir },
  );
  t.after(() => killQuietly('SIGKILL', -(pgidOf(result.stderr) ?? 0)));
  assert.equal(result.status, 7, `the command's own code must survive the failed hold:\n${result.stderr}`);
  const reports = result.stderr.split('\n').filter((line) => line.startsWith('[bounded] inhibitor unavailable:'));
  assert.equal(reports.length, 1, result.stderr);
  assert.match(reports[0], /EACCES|EPERM|ENOTDIR|EROFS/);
  // A refusal is REPORTED, never fatal: the wrapper still ran the command and printed its end line.
  assert.match(result.stderr, /\[bounded\] end .* outcome=exited code=7 /);
});
