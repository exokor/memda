'use strict';

//
// Integration tier (tools/classify-test-tier.js tags this file `uses-child-process`): it spawns real
// node processes and reads the real process table.
//
// This file is a meta-test in both directions and uses REAL node-pty sessions and REAL processes: the
// negative control is tests/fixtures/pty-spawn-host.js SIGKILLing itself in the same turn as its
// spawns (reproduced: >=1 helper left parked as ppid-1 `spawn-helper`), and the positive
// control runs the same fixture without the self-kill, where sigkillSessionHost() leaves none of its
// pids alive. Only pids this file observed are ever signalled, never a pattern.
//
// Takes the sanctioned slice route: driving the pool host's real
// uncaughtException path with a live session would need either a test-only hook in the worker or a
// timing preload, and the former is forbidden. The handler source is sliced out of the real
// worker and run in a vm sandbox, so the assertion is on the shipped bytes: every OPEN session is
// signalled SIGHUP synchronously, and only then does process.exit(1) run.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { spawn, execFileSync } = require('node:child_process');

const { sigkillSessionHost, hasExited, selectPreExecSpawnHelpers } = require('../tests/helpers/session-host-kill');
const { resolveRealNode } = require('../lib/real-node');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');

const FIXTURE = path.join(__dirname, '..', 'tests', 'fixtures', 'pty-spawn-host.js');
const POOL_WORKER = path.join(__dirname, '..', 'workers', 'session-host-pool-process.js');
const SINGLE_WORKER = path.join(__dirname, '..', 'workers', 'session-host-process.js');
// Every test-side wait deadline is the file's hang guard, never a shorter literal.
const HANG_GUARD_MS = hangGuardMsFor(__filename);

// Declared in tests/platform-skips.json:
// release mode accepts this skip only because the manifest names this exact test for these
// platforms. The parked-helper leak the negative control reproduces is XNU-specific -- node-pty
// builds build/Release/spawn-helper only under OS=="mac" (node-pty/binding.gyp), and XNU's ptsopen
// then parks the pre-exec helper in an interruptible carrier wait; the non-Apple path uses forkpty
// (node-pty src/unix/pty.cc) and execs in the same process, so no helper ever exists to park as a
// ppid-1 orphan. On Linux the predicate below can never be satisfied and the case would wait out its
// hang guard. The five pure unit contracts, the positive control, and the sandbox cases keep
// running on every platform; only this one real-process assertion is native.
const DARWIN_ONLY = { skip: process.platform !== 'darwin' && 'darwin-only: node-pty builds spawn-helper only on macOS (binding.gyp; Linux uses forkpty), so no pre-exec helper ever parks as a ppid-1 orphan here' };

// ---------------------------------------------------------------------------------------------
// process-table helpers (fixture detection only -- never a sweep)
// ---------------------------------------------------------------------------------------------

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false; // expected: ESRCH means the process is gone, which is what every caller asks
  }
}

// null when the pid is gone; `ps -p` exits non-zero for a dead pid.
function psRow(pid) {
  let out;
  try {
    out = execFileSync('ps', ['-o', 'pid=,ppid=,comm=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  } catch {
    return null; // expected: `ps -p <dead pid>` exits 1
  }
  const m = /^(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(out);
  return m ? { pid: Number(m[1]), ppid: Number(m[2]), comm: m[3] } : null;
}

// An orphan goes to pid 1 or, on Linux, to the `systemd --user` subreaper (
// packages/shared/orphan-parents.js) -- "parked" means re-parented to one of those.
const ORPHAN_PARENTS = require('@memda/shared/orphan-parents').orphanParentPids();

function isParkedHelper(pid) {
  const row = psRow(pid);
  return Boolean(row) && ORPHAN_PARENTS.has(row.ppid) && path.basename(row.comm) === 'spawn-helper';
}

// ---------------------------------------------------------------------------------------------
// fixture runner
// ---------------------------------------------------------------------------------------------

function startFixture(mode) {
  const child = spawn(resolveRealNode(), [FIXTURE, mode], { stdio: ['ignore', 'pipe', 'pipe'] });
  const state = { child, pids: null, stdout: '', stderr: '' };
  const exited = new Promise((resolve) => { child.once('exit', (code, signal) => resolve({ code, signal })); });
  const announced = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`fixture ${mode} never announced its pids (stderr=${state.stderr})`)), HANG_GUARD_MS);
    child.stdout.on('data', (chunk) => {
      state.stdout += chunk;
      const line = state.stdout.split('\n').find((entry) => entry.trim());
      if (!line) return;
      clearTimeout(timer);
      resolve(JSON.parse(line));
    });
    child.stderr.on('data', (chunk) => { state.stderr += chunk; });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
  return { ...state, announced, exited };
}

// Wait until the fixture's PTY leads are gone; returns the stragglers.
async function waitForPidsGone(pids, { label, timeoutMs = HANG_GUARD_MS }) {
  let alive = pids;
  await waitFor(() => {
    alive = pids.filter(pidAlive);
    return alive.length === 0 ? true : null;
  }, { intervalMs: 50, timeoutMs, label }).catch(() => null);
  return pids.filter(pidAlive);
}

// ---------------------------------------------------------------------------------------------
// unit: the kill order, with seams (no processes)
// ---------------------------------------------------------------------------------------------

const HOST_PID = 4242;

function psTableFixture() {
  return [
    `  ${HOST_PID + 1} ${HOST_PID} /Users/example-me/ws/project/packages/ctm/node_modules/node-pty/build/Release/spawn-helper`,
    `  ${HOST_PID + 2} ${HOST_PID} /bin/cat`,
    `  ${HOST_PID + 3} ${HOST_PID + 99} /whatever/spawn-helper`,
    `  ${HOST_PID + 4} ${HOST_PID} /usr/local/bin/spawn-helper-extra`,
    `  ${HOST_PID + 5} ${HOST_PID} spawn-helper`,
  ].join('\n');
}

test('unit: SIGSTOP host, SIGKILL only its pre-exec spawn-helper children, then SIGKILL host', () => {
  const calls = [];
  const result = sigkillSessionHost(HOST_PID, {
    psImpl: psTableFixture,
    killImpl: (pid, signal) => calls.push([pid, signal]),
  });

  assert.deepEqual(result, { hostPid: HOST_PID, helpersKilled: [HOST_PID + 1, HOST_PID + 5] });
  assert.deepEqual(calls, [
    [HOST_PID, 'SIGSTOP'],
    [HOST_PID + 1, 'SIGKILL'], // host-kill: an expected signal NAME recorded by the killImpl seam, not a kill site
    [HOST_PID + 5, 'SIGKILL'], // host-kill: an expected signal NAME recorded by the killImpl seam, not a kill site
    [HOST_PID, 'SIGKILL'], // host-kill: an expected signal NAME recorded by the killImpl seam, not a kill site
  ], 'order: stop the host, kill its pre-exec helpers, kill the host -- and nothing else');
  assert.ok(!calls.some(([pid]) => pid === HOST_PID + 2), 'an exec\'d child (comm /bin/cat) is never signalled');
  assert.ok(!calls.some(([pid]) => pid === HOST_PID + 3), 'a foreign parent\'s helper is never signalled');
  assert.ok(!calls.some(([pid]) => pid === HOST_PID + 4), 'a basename that merely starts with spawn-helper is not one');
});

test('unit: a ChildProcess receiver is accepted, and ESRCH on any step is tolerated', () => {
  const calls = [];
  const result = sigkillSessionHost({ pid: HOST_PID }, {
    psImpl: psTableFixture,
    killImpl: (pid, signal) => {
      calls.push([pid, signal]);
      const error = new Error('kill ESRCH');
      error.code = 'ESRCH';
      throw error;
    },
  });
  assert.equal(result.hostPid, HOST_PID);
  assert.equal(calls.length, 4, 'every step was still attempted after the first ESRCH');

  // A ps snapshot with no matching rows is not an error, and a non-pid target is refused loudly.
  assert.deepEqual(sigkillSessionHost(HOST_PID, { psImpl: () => '', killImpl: () => {} }),
    { hostPid: HOST_PID, helpersKilled: [] });
  assert.throws(() => sigkillSessionHost(undefined, { psImpl: () => '', killImpl: () => {} }), TypeError);
  assert.throws(() => sigkillSessionHost(-1, { psImpl: () => '', killImpl: () => {} }), TypeError);
});

test('unit: an already-exited ChildProcess is a no-op, so a recycled pid is never signalled', () => {
  // A reaped ChildProcess still carries its old pid, and the OS may have reissued that number.
  const byExitCode = [];
  assert.deepEqual(sigkillSessionHost({ pid: HOST_PID, exitCode: 0, signalCode: null }, {
    psImpl: psTableFixture,
    killImpl: (pid, signal) => byExitCode.push([pid, signal]),
  }), { hostPid: HOST_PID, helpersKilled: [] });
  assert.deepEqual(byExitCode, [], 'an exited child is not stopped, not scanned, not signalled');

  // signalCode alone is enough: killed by a signal, exitCode still null.
  const bySignalCode = [];
  assert.deepEqual(sigkillSessionHost({ pid: HOST_PID, exitCode: null, signalCode: 'SIGKILL' }, { // host-kill: a stub field naming the signal that reaped this child, not a kill site
    psImpl: () => { throw new Error('ps must not run for an exited target'); },
    killImpl: (pid, signal) => bySignalCode.push([pid, signal]),
  }), { hostPid: HOST_PID, helpersKilled: [] });
  assert.deepEqual(bySignalCode, []);

  assert.equal(hasExited({ pid: HOST_PID, exitCode: null, signalCode: null }), false, 'a live child is not skipped');
  assert.equal(hasExited({ pid: HOST_PID }), false, 'a plain object without exit fields is not skipped');
  assert.equal(hasExited(HOST_PID), false, 'a bare pid number is not skipped');
});

test('unit: a ps failure still SIGKILLs the stopped host (it is never left frozen)', () => {
  const calls = [];
  assert.throws(() => sigkillSessionHost(HOST_PID, {
    psImpl: () => { throw new Error('ps blew up'); },
    killImpl: (pid, signal) => calls.push([pid, signal]),
  }), /ps blew up/);
  assert.deepEqual(calls, [[HOST_PID, 'SIGSTOP'], [HOST_PID, 'SIGKILL']], // host-kill: expected signal NAMES recorded by the seam, not kill sites
    'the host SIGKILL runs from the finally, so it always follows the SIGSTOP');
});

test('unit: parseChildRows keeps a comm that contains spaces, and selectPreExecSpawnHelpers is exact', () => {
  const table = [
    '  10   5 /Applications/Some App/spawn-helper',
    '  11   5 /bin/cat',
    '  bogus row',
    '',
  ].join('\n');
  assert.deepEqual(selectPreExecSpawnHelpers(table, 5), [10]);
});

// ---------------------------------------------------------------------------------------------
// Real processes, both directions
// ---------------------------------------------------------------------------------------------

// The leak is a kernel race (the masters must close while a helper is still pre-exec), so one run of
// the fixture may strand nothing: every helper exec'd /bin/cat first. Waiting for "parked" alone then
// spun to HANG_GUARD_MS and was classified exit-hang. Instead wait until every
// announced pid has SETTLED -- gone, parked, or exec'd past spawn-helper -- and rerun the fixture when
// none parked; NEGATIVE_CONTROL_ATTEMPTS runs that all strand nothing are a real failure.
const NEGATIVE_CONTROL_ATTEMPTS = 5;

function isSettledHelper(pid) {
  const row = psRow(pid);
  return !row || ORPHAN_PARENTS.has(row.ppid) || path.basename(row.comm) !== 'spawn-helper';
}

test('negative control: a host that SIGKILLs itself mid-spawn DOES strand helpers (the leak is real)', DARWIN_ONLY, async (t) => {
  const seen = [];
  // The fixture is already dead each time (it SIGKILLed itself), so there is no host left to stop:
  // these are the ppid-1 orphans it stranded, reaped by the exact pids it announced -- never by pattern.
  t.after(() => { for (const pid of seen) { try { process.kill(pid, 'SIGKILL'); } catch { /* expected: already gone */ } } }); // host-kill: fixture-announced orphan pids (the fixture self-killed), not a forked session-host worker

  let parked = [];
  for (let attempt = 1; attempt <= NEGATIVE_CONTROL_ATTEMPTS && !parked.length; attempt += 1) {
    const { announced, exited, stderr } = startFixture('self-kill');
    const { pids } = await announced;
    seen.push(...pids);
    assert.equal(pids.length, 10, 'the fixture really spawned 10 node-pty sessions');
    const exit = await exited;
    assert.equal(exit.signal, 'SIGKILL', 'the fixture died by its own SIGKILL'); // host-kill: an assertion on the fixture's exit signal, not a kill site

    await waitFor(() => (pids.every(isSettledHelper) ? true : null),
      { intervalMs: 50, timeoutMs: HANG_GUARD_MS, label: 'every announced pid settled (gone, parked, or exec\'d)' })
      .catch((error) => { throw new Error(`${error.message}; stderr=${stderr}`); });
    parked = pids.filter(isParkedHelper);
  }

  assert.ok(parked.length >= 1, `at least one helper is stranded within ${NEGATIVE_CONTROL_ATTEMPTS} runs (checked ${seen.join(',')})`);

  // Clean up exactly the pids this test proved are its own helpers.
  for (const pid of parked) { try { process.kill(pid, 'SIGKILL'); } catch { /* expected: already gone */ } } // host-kill: the exact pids proved to be this test's own stranded helpers, reaped by pid
  const stragglers = await waitForPidsGone(parked, { label: 'stranded helpers reaped by pid' });
  assert.deepEqual(stragglers, [], 'the test left no helper of its own behind');
});

test('positive: sigkillSessionHost on a live host leaves none of its session pids alive', async (t) => {
  const { child, announced } = startFixture('alive');
  const { pids } = await announced;
  t.after(() => {
    // A no-op on the pass path (the host is already dead, so hasExited short-circuits); on a throw
    // above the host is still live and this is the one sanctioned way to kill it.
    sigkillSessionHost(child);
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* expected: already gone */ } } // host-kill: the fixture's announced session pids, reaped by pid
  });

  assert.equal(pids.length, 10);
  assert.equal(pids.filter(pidAlive).length, 10, 'all 10 sessions are live before the kill');

  const { hostPid, helpersKilled } = sigkillSessionHost(child);
  assert.equal(hostPid, child.pid);

  const survivors = await waitForPidsGone(pids, { label: '0 of the host\'s session pids alive' });
  assert.deepEqual(survivors, [], `every session pid must be gone (helpersKilled=${JSON.stringify(helpersKilled)})`);
});

test('an already-exec\'d child is NOT signalled by sigkillSessionHost', async (t) => {
  const { child, announced } = startFixture('exec-child');
  const { pids } = await announced;
  const [execChildPid] = pids;
  t.after(() => {
    sigkillSessionHost(child); // no-op when the test below already ran it (the host is dead)
    try { process.kill(execChildPid, 'SIGKILL'); } catch { /* expected: already gone */ } // host-kill: the exec'd child this test deliberately keeps alive past the host, reaped by pid
  });

  // Confirm the exec really happened: until spawn-helper becomes node, the check would legitimately
  // signal this pid, so the assertion below would be vacuous.
  await waitFor(() => (path.basename(psRow(execChildPid)?.comm || '') === 'spawn-helper' ? null : true),
    { intervalMs: 50, timeoutMs: HANG_GUARD_MS, label: 'child exec\'d past spawn-helper' });

  const { helpersKilled } = sigkillSessionHost(child);
  assert.ok(!helpersKilled.includes(execChildPid),
    `the exec'd child must not be in helpersKilled (${JSON.stringify(helpersKilled)})`);
  assert.equal(pidAlive(execChildPid), true, 'the helper did not signal the exec\'d child; it outlives the host');

  try { process.kill(execChildPid, 'SIGKILL'); } catch { /* expected: already gone */ } // host-kill: the exec'd child, reaped here by its own pid after the assertion above
  assert.deepEqual(await waitForPidsGone([execChildPid], { label: 'exec\'d child reaped by pid' }), []);
});

// ---------------------------------------------------------------------------------------------
// The crash handlers signal every open PTY group before process.exit(1)
// ---------------------------------------------------------------------------------------------

// Slices the `process.on(<event>, ...)` registration out of the real worker: the handler is an
// inline arrow, so there is no named function for extractFunctionSource to find. The slice is the
// shipped bytes, and the assertion is on what those bytes call.
function sliceCrashHandler(source, event) {
  const marker = `process.on('${event}', `;
  const start = source.indexOf(marker);
  assert.ok(start > 0, `the worker registers a ${event} handler`);
  const end = source.indexOf('\n});', start);
  assert.ok(end > start, `the ${event} handler is a top-level statement`);
  return source.slice(start, end + '\n});'.length);
}

// The sandbox's array/object literals carry the vm context's prototypes, so deepEqual must compare
// plain copies of them.
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function runPoolHandlerSandbox(event) {
  const source = fs.readFileSync(POOL_WORKER, 'utf8');
  const code = `
    const calls = [];
    const handlers = {};
    const process = {
      on: (name, fn) => { handlers[name] = fn; },
      exit: (code) => { calls.push(['exit', code]); },
    };
    const hostError = (prefix, err, meta) => calls.push(['hostError', prefix, meta && meta.code]);
    const sessions = new Map([
      ['open-a', { ptyClosed: false, ptyProcess: { pid: 111 } }],
      ['closed-b', { ptyClosed: true, ptyProcess: { pid: 222 } }],
      ['open-c', { ptyClosed: false, ptyProcess: { pid: 333 } }],
    ]);
    const signalPtyGroup = (state, signal) => calls.push(['signalPtyGroup', state.ptyProcess.pid, signal]);
    ${sliceCrashHandler(source, event)}
    module.exports = { handlers, calls };
  `;
  const sandbox = { module: { exports: {} } };
  sandbox.exports = sandbox.module.exports;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: `session-host-pool-process.js#${event}` });
  return sandbox.module.exports;
}

test('the pool host handler SIGHUPs every open session, skipping closed ones, before exit(1)', () => {
  for (const event of ['uncaughtException', 'unhandledRejection']) {
    const { handlers, calls } = runPoolHandlerSandbox(event);
    assert.equal(typeof handlers[event], 'function', `${event} is registered`);
    handlers[event](new Error('worker probe'), { code: 'uncaught_exception' });

    assert.deepEqual(plain(calls), [
      ['hostError', '', event === 'uncaughtException' ? 'uncaught_exception' : 'unhandled_rejection'],
      ['signalPtyGroup', 111, 'SIGHUP'],
      ['signalPtyGroup', 333, 'SIGHUP'],
      ['exit', 1],
    ], `${event}: every OPEN session is signalled synchronously, then the unchanged exit(1)`);
  }
});

test('the dedicated host handler SIGHUPs its open PTY before exit(1), and skips a closed one', () => {
  const source = fs.readFileSync(SINGLE_WORKER, 'utf8');
  const run = (ptyClosedState) => {
    const code = `
      const calls = [];
      const handlers = {};
      let ptyClosed = ${JSON.stringify(ptyClosedState)};
      const process = {
        on: (name, fn) => { handlers[name] = fn; },
        exit: (code) => { calls.push(['exit', code]); },
      };
      const hostError = (err, meta) => calls.push(['hostError', meta && meta.code]);
      const signalPtyGroup = (signal) => calls.push(['signalPtyGroup', signal]);
      ${sliceCrashHandler(source, 'uncaughtException')}
      module.exports = { handlers, calls };
    `;
    const sandbox = { module: { exports: {} } };
    sandbox.exports = sandbox.module.exports;
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox, { filename: 'session-host-process.js#uncaughtException' });
    sandbox.module.exports.handlers.uncaughtException(new Error('worker probe'));
    return plain(sandbox.module.exports.calls);
  };

  assert.deepEqual(run(false), [
    ['hostError', 'uncaught_exception'],
    ['signalPtyGroup', 'SIGHUP'],
    ['exit', 1],
  ], 'an open PTY is signalled before the unchanged exit(1)');
  assert.deepEqual(run(true), [
    ['hostError', 'uncaught_exception'],
    ['exit', 1],
  ], 'a closed PTY is not signalled');
});
