'use strict';

// packages/shared/platform/process-tree.js.
//
// No process is spawned here (a spawn test belongs in tests-integration/): the system call is
// injected, and the POSIX branch is exercised with signal 0 against pids this process may address.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mock, test } = require('node:test');

const processTree = require('../../packages/shared/platform/process-tree.js');

test('spawn options: an attached child is in the kill-on-close job, a survivor is not', () => {
  assert.deepEqual(processTree.attachedGroupOptions({ platform: 'win32' }), { detached: false, windowsHide: true });
  assert.deepEqual(processTree.attachedGroupOptions({ platform: 'linux' }), { detached: true });
  assert.deepEqual(processTree.survivorOptions({ platform: 'win32' }), { detached: true, windowsHide: true });
  assert.deepEqual(processTree.survivorOptions({ platform: 'linux' }), { detached: true });
});

test('killTree on win32 runs exactly taskkill.exe /PID <pid> /T /F and is always forceful', async () => {
  const calls = [];
  const run = async (file, args, options) => { calls.push({ file, args, options }); return { stdout: '' }; };
  const result = await processTree.killTree(1234, { platform: 'win32', run, signal: 'SIGTERM' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'taskkill.exe');
  assert.deepEqual(calls[0].args, ['/PID', '1234', '/T', '/F']);
  assert.deepEqual(calls[0].options, { windowsHide: true });
  assert.deepEqual(result, { ok: true, method: 'taskkill', forced: true });
});

test('killTree on win32 reports a failure through its result, never throws, and never signals a real pid', async () => {
  const run = async () => { const error = new Error('Access is denied.'); error.code = 'EACCES'; throw error; };
  // A win32 run simulated on a POSIX host must not reach the host's process.kill: the default terminate
  // is host-guarded, so a made-up pid here is never signalled for real.
  const kills = [];
  const restore = mock.method(process, 'kill', (pid, signal) => { kills.push([pid, signal]); return true; });
  let result;
  try {
    result = await processTree.killTree(4321, { platform: 'win32', run });
  } finally {
    restore.mock.restore();
  }
  assert.deepEqual(result, { ok: false, method: 'taskkill', forced: true, code: 'EACCES' });
  assert.deepEqual(kills, [], 'a simulated win32 run must not reach the host process.kill');
});

test('killTree on win32 falls back to the injected terminate, with the target pid and the forceful signal', async () => {
  const run = async () => { const error = new Error('Access is denied.'); error.code = 'EACCES'; throw error; };
  const terminated = [];
  const terminate = (pid, signal) => { terminated.push([pid, signal]); };

  const forceful = await processTree.killTree(4321, { platform: 'win32', run, terminate });
  assert.deepEqual(terminated, [[4321, 'SIGKILL']], 'the target pid is terminated with SIGKILL when forceful');
  assert.deepEqual(forceful, { ok: true, method: 'pid', forced: true, code: 'EACCES' });

  const graceful = await processTree.killTree(4321, { platform: 'win32', run, force: false, terminate });
  assert.deepEqual(terminated[1], [4321, 'SIGTERM'], 'a graceful fallback uses the caller\'s signal');
  assert.deepEqual(graceful, { ok: true, method: 'pid', forced: false, code: 'EACCES' });
});

test('killTree on linux kills the process group, falling back to the pid', async () => {
  const result = await processTree.killTree(process.pid, { platform: 'linux', signal: 0 });
  assert.equal(result.ok, true);
  assert.ok(result.method === 'pgid' || result.method === 'pid');
  assert.equal(result.forced, false);
});

test('killTree on linux reports ESRCH for a pid that does not exist', async () => {
  const result = await processTree.killTree(999999999, { platform: 'linux' });
  assert.equal(result.ok, false);
  assert.equal(result.forced, false);
  assert.ok(result.code === 'ESRCH' || result.code === 'EINVAL');
});

test('killTree refuses a non-numeric pid on both platforms', async () => {
  assert.equal((await processTree.killTree(0, { platform: 'win32', run: async () => ({}) })).code, 'EINVAL');
  assert.equal((await processTree.killTree('nope', { platform: 'linux' })).code, 'EINVAL');
});

test('killPty on win32 calls pty.kill() with no argument', () => {
  const args = [];
  const pty = { pid: 4242, kill: (...received) => { args.push(received); } };
  assert.equal(processTree.killPty(pty, { platform: 'win32' }), true);
  assert.deepEqual(args, [[]]);
});

test('killPty on linux signals the pty process group and reports what failed', () => {
  const reported = [];
  const pty = { pid: process.pid, kill: () => { throw new Error('unused on posix'); } };
  assert.equal(processTree.killPty(pty, { platform: 'linux', signal: 0, report: (error) => reported.push(error) }), true);
  const dead = { pid: 999999999, kill: () => {} };
  assert.equal(processTree.killPty(dead, { platform: 'linux', report: (error) => reported.push(error) }), false);
  assert.ok(reported.length >= 1);
  assert.equal(processTree.killPty(null, { platform: 'win32' }), false);
});

// signalGroup is the group-only signal the native-lead teardown owns: the ownership proof IS the
// process group, so a success signals `-pid` once and win32 / a bad pid signal nothing at all.
test('signalGroup signals the owned group once on posix and nothing on win32 or a bad pid', () => {
  const kills = [];
  const restore = mock.method(process, 'kill', (pid, signal) => { kills.push([pid, signal]); return true; });
  try {
    assert.deepEqual(processTree.signalGroup(4321, { signal: 'SIGKILL', platform: 'linux' }), { ok: true });
    assert.deepEqual(processTree.signalGroup(4321, { platform: 'win32' }), { ok: false, code: 'ENOTSUP' });
    assert.deepEqual(processTree.signalGroup(0, { platform: 'linux' }), { ok: false, code: 'EINVAL' });
  } finally {
    restore.mock.restore();
  }
  assert.deepEqual(kills, [[-4321, 'SIGKILL']]);
});

test('signalGroup reports ESRCH and EPERM distinctly and falls back to no bare pid', () => {
  for (const code of ['ESRCH', 'EPERM']) {
    const kills = [];
    const restore = mock.method(process, 'kill', (pid, signal) => {
      kills.push([pid, signal]);
      throw Object.assign(new Error(code), { code });
    });
    try {
      assert.deepEqual(processTree.signalGroup(4321, { platform: 'linux' }), { ok: false, code });
    } finally {
      restore.mock.restore();
    }
    assert.deepEqual(kills, [[-4321, 'SIGTERM']]);
  }
});

test('supportsGracefulSignal is true on posix and false on win32', () => {
  assert.equal(processTree.supportsGracefulSignal({ platform: 'linux' }), true);
  assert.equal(processTree.supportsGracefulSignal({ platform: 'win32' }), false);
});

test('isAlive reports this process alive and a free pid dead', () => {
  assert.equal(processTree.isAlive(process.pid), true);
  assert.equal(processTree.isAlive(999999999), false);
  assert.equal(processTree.isAlive(0), false);
});

test('onShutdownRequest wires the message payload and the listed signals, once per process', () => {
  const proc = new EventEmitter();
  const reasons = [];
  processTree.onShutdownRequest((reason) => reasons.push(reason), { signals: ['SIGTERM'], proc });
  processTree.onShutdownRequest(() => reasons.push('second registration'), { signals: ['SIGTERM'], proc });
  proc.emit('message', { type: 'platform-shutdown', reason: 'stop' });
  proc.emit('message', { type: 'other-frame' });
  proc.emit('SIGTERM');
  assert.deepEqual(reasons, ['stop', 'SIGTERM']);
  assert.equal(proc.listenerCount('SIGTERM'), 1);
});

// The pid set a "stop this tree" pass must reach, given the roots the caller knows. win32
// adds every descendant the inventory can read (a descendant whose parent already exited must be
// reached directly); POSIX is the roots unchanged (a group signal already covers the tree), and an
// unreadable or refused inventory is "no descendants known", never a failed stop.
test('treeStopTargets adds the win32 descendants and is the caller\'s roots alone on posix', async () => {
  const calls = [];
  const inventory = JSON.stringify([
    { ProcessId: 1111, ParentProcessId: 1000 },
    { ProcessId: 2222, ParentProcessId: 1111 },
    { ProcessId: 3333, ParentProcessId: 9999 },
  ]);
  const run = async (file, args, options) => { calls.push({ file, args, options }); return { stdout: inventory }; };

  const win32 = await processTree.treeStopTargets([1000], { platform: 'win32', run });
  assert.deepEqual([...win32].sort((a, b) => a - b), [1000, 1111, 2222], 'the root and its transitive descendants');
  assert.equal(calls.length, 1, 'one inventory read');
  assert.equal(calls[0].file, 'powershell.exe');

  const linux = await processTree.treeStopTargets([1000, 2000], { platform: 'linux', run });
  assert.deepEqual(linux, [1000, 2000], 'POSIX is the caller\'s own snapshot, unchanged');
  assert.equal(calls.length, 1, 'the win32 inventory is never read on posix');

  // A non-interactive logon is refused even `Get-CimInstance` -- the roots are all there is.
  const refused = async () => { throw Object.assign(new Error('Access is denied.'), { code: 'EACCES' }); };
  assert.deepEqual(await processTree.treeStopTargets([1000], { platform: 'win32', run: refused }), [1000]);
  assert.deepEqual(await processTree.treeStopTargets([0, 'nope', null], { platform: 'win32', run }), [], 'a non-pid root contributes nothing');
});

test('requestShutdown sends a message on win32 and a signal on posix', () => {
  const sent = [];
  const winChild = { send: (message) => sent.push(message) };
  assert.equal(processTree.requestShutdown(winChild, { platform: 'win32', reason: 'restart' }), true);
  assert.deepEqual(sent, [{ type: 'platform-shutdown', reason: 'restart' }]);
  const brokenChild = { send: () => { throw new Error('channel closed'); } };
  assert.equal(processTree.requestShutdown(brokenChild, { platform: 'win32' }), false);
  assert.equal(processTree.requestShutdown({}, { platform: 'win32' }), false);

  const signals = [];
  const posixChild = { kill: (signal) => signals.push(signal) };
  assert.equal(processTree.requestShutdown(posixChild, { platform: 'linux' }), true);
  assert.deepEqual(signals, ['SIGTERM']);
  assert.equal(processTree.requestShutdown({ kill: () => { throw new Error('gone'); } }, { platform: 'linux' }), false);
  assert.equal(processTree.requestShutdown(null, { platform: 'linux' }), false);
});
