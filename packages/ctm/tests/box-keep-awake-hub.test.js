'use strict';

// The HUB Mac holds the sleep
// assertion too.
//
// Measured: the hub was on AC with `pmset sleep 1` and slept in multi-minute stretches, and every
// box lost the hub for each one. The boxes already hold
// `/usr/bin/caffeinate -s -w <ctm pid>` via `noteHubLinked()`; this deliberately excludes
// the hub, and the owner approved the reversal. So: ONE latch per process, whichever
// side of the handshake asked first — `noteBoxLinked()` is called on the hub's first CONTROL,
// non-reach box-link hello (lib/remote-machine-link-helpers.js `noteHelloNote`).
//
//   Darwin + primary, a hub hello => exactly one `caffeinate -s -w <ctm pid>`, one REPORTED
//          line naming role=hub.
//   The latch is SHARED: repeats of either side never spawn a second child.
//   `CTM_HUB_KEEP_AWAKE=0` disables the hub's side only; `CTM_BOX_KEEP_AWAKE` still governs
//          the box's side only.
//   Linux and a non-primary install spawn nothing, with a named reason.
//   An exited (or errored) child is no longer the latch: the next call respawns.
//
// The box half of the same latch is covered in tests-integration/hub-bridge-box.test.js; this
// file is the hub half plus the shared-latch cases that file cannot state.
//
// No real caffeinate is ever spawned here: every case injects `spawn` through `configure()`, and the
// meta-guard at the bottom pins that the DEFAULT deps under `node --test` are a spawn-free no-op
// (`isPrimaryInstance()` is false under NODE_TEST_CONTEXT). No wall clock, no sleep.
//
// @test-inputs: ../lib/box-keep-awake.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const keepAwake = require('../lib/box-keep-awake');

/** An EventEmitter child with the four properties the latch reads: pid, exitCode, killed, unref(). */
function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.killed = false;
  child.unrefCalls = 0;
  child.unref = () => { child.unrefCalls += 1; };
  return child;
}

/** Records every spawn(...) with its args, handing back a fresh fake child (pids 4242, 4243, …). */
function spawnSpy() {
  const calls = [];
  const children = [];
  const spawn = (...args) => {
    calls.push(args);
    const child = fakeChild(4242 + children.length);
    children.push(child);
    return child;
  };
  return { calls, children, spawn };
}

/** Darwin + a real install — the only combination that may spawn. */
function darwinPrimaryDeps(spawn, overrides = {}) {
  return { platform: 'darwin', env: {}, pid: 999, isPrimaryInstance: () => true, spawn, log: () => {}, ...overrides };
}

// Never leave a test's injected deps behind: the module is a process-wide singleton.
test.after(() => { keepAwake.configure(); });

test('a hub hello on darwin+primary spawns ONE `caffeinate -s -w <pid>` and REPORTs role=hub', () => {
  const logs = [];
  const spy = spawnSpy();
  keepAwake.configure(darwinPrimaryDeps(spy.spawn, { log: (line) => logs.push(String(line)) }));

  assert.deepEqual(keepAwake.noteBoxLinked(), { held: true, reason: 'spawned' });

  assert.equal(spy.calls.length, 1, 'exactly one child for the hub');
  const [file, args, opts] = spy.calls[0];
  assert.equal(file, keepAwake.CAFFEINATE_PATH);
  assert.equal(file, '/usr/bin/caffeinate');
  assert.deepEqual(args, ['-s', '-w', '999'], 'exactly [-s, -w, String(ctm pid)] — the hub\'s own pid');
  assert.equal(opts.stdio, 'ignore');
  assert.equal(opts.detached, false);
  assert.equal(spy.children[0].unrefCalls, 1, 'unref() so caffeinate never holds CTM\'s event loop');
  assert.equal(logs.length, 1, `one line, never a throw: ${JSON.stringify(logs)}`);
  assert.equal(logs[0], '[box-keep-awake] holding PreventSystemSleep (AC only) via caffeinate pid=4242 for ctm pid=999 (role=hub)');
  assert.deepEqual(keepAwake.status(), { held: true, pid: 4242, spawnCount: 1 });
});

test('ONE shared latch — repeats of either side never spawn a second child', () => {
  const spy = spawnSpy();
  keepAwake.configure(darwinPrimaryDeps(spy.spawn));

  assert.deepEqual(keepAwake.noteBoxLinked(), { held: true, reason: 'spawned' });
  assert.deepEqual(keepAwake.noteBoxLinked(), { held: true, reason: 'held' }, 'idempotent');
  assert.deepEqual(keepAwake.noteHubLinked(), { held: true, reason: 'held' }, 'the box side reads the HUB\'s latch');
  assert.equal(spy.calls.length, 1, 'two roles, one process, one caffeinate');
  assert.deepEqual(keepAwake.status(), { held: true, pid: 4242, spawnCount: 1 });

  // …and in the other order, the hub side reads the BOX's latch.
  const late = spawnSpy();
  keepAwake.configure(darwinPrimaryDeps(late.spawn));
  assert.deepEqual(keepAwake.noteHubLinked(), { held: true, reason: 'spawned' });
  assert.deepEqual(keepAwake.noteBoxLinked(), { held: true, reason: 'held' });
  assert.equal(late.calls.length, 1);
});

test('CTM_HUB_KEEP_AWAKE=0 disables the hub only — CTM_BOX_KEEP_AWAKE still governs the box only', () => {
  const spy = spawnSpy();

  keepAwake.configure(darwinPrimaryDeps(spy.spawn, { env: { CTM_HUB_KEEP_AWAKE: '0' }, pid: 7 }));
  assert.deepEqual(keepAwake.noteBoxLinked(), { held: false, reason: 'disabled' });
  assert.equal(spy.calls.length, 0, 'the hub kill switch is its own: no spawn');
  assert.deepEqual(keepAwake.status(), { held: false, pid: null, spawnCount: 0 });
  assert.deepEqual(keepAwake.noteHubLinked(), { held: true, reason: 'spawned' }, 'the BOX side is untouched by the hub flag');
  assert.equal(spy.calls.length, 1);

  // The mirror image: the box kill switch must not disarm the hub.
  const only = spawnSpy();
  keepAwake.configure(darwinPrimaryDeps(only.spawn, { env: { CTM_BOX_KEEP_AWAKE: '0' }, pid: 8 }));
  assert.deepEqual(keepAwake.noteHubLinked(), { held: false, reason: 'disabled' });
  assert.equal(only.calls.length, 0);
  assert.deepEqual(keepAwake.noteBoxLinked(), { held: true, reason: 'spawned' }, 'the HUB side is untouched by the box flag');
  assert.equal(only.calls.length, 1);
  // An unrelated value is not the switch ('0' is the only spelling that disables).
  const truthy = spawnSpy();
  keepAwake.configure(darwinPrimaryDeps(truthy.spawn, { env: { CTM_HUB_KEEP_AWAKE: '1' } }));
  assert.deepEqual(keepAwake.noteBoxLinked(), { held: true, reason: 'spawned' });
});

test('linux and a non-primary install spawn nothing, each with a named reason', () => {
  const spy = spawnSpy();

  keepAwake.configure(darwinPrimaryDeps(spy.spawn, { platform: 'linux', pid: 1 }));
  assert.deepEqual(keepAwake.noteBoxLinked(), { held: false, reason: 'not-darwin' });

  keepAwake.configure(darwinPrimaryDeps(spy.spawn, { isPrimaryInstance: () => false, pid: 2 }));
  assert.deepEqual(keepAwake.noteBoxLinked(), { held: false, reason: 'not-primary' });

  assert.equal(spy.calls.length, 0, 'never on linux, never on a dev/secondary install');
  assert.deepEqual(keepAwake.status(), { held: false, pid: null, spawnCount: 0 });
});

test('an exited (or errored) child is no longer the latch — the next call respawns', () => {
  const logs = [];
  const spy = spawnSpy();
  keepAwake.configure(darwinPrimaryDeps(spy.spawn, { log: (line) => logs.push(String(line)) }));

  keepAwake.noteBoxLinked();
  assert.equal(spy.calls.length, 1);

  // An exited child releases the latch...
  spy.children[0].exitCode = 0;
  spy.children[0].emit('exit', 0, null);
  assert.deepEqual(keepAwake.status(), { held: false, pid: null, spawnCount: 1 });
  assert.match(logs[logs.length - 1], /^\[box-keep-awake\] caffeinate exited code=0 signal=$/);

  // ...and the very next call — hub or box — respawns it.
  assert.deepEqual(keepAwake.noteBoxLinked(), { held: true, reason: 'spawned' });
  assert.equal(spy.calls.length, 2, 'the next hub hello respawns');
  assert.deepEqual(keepAwake.status(), { held: true, pid: 4243, spawnCount: 2 });

  // The same is true of an 'error' child (both events are named).
  spy.children[1].emit('error', new Error('caffeinate gone'));
  assert.deepEqual(keepAwake.status(), { held: false, pid: null, spawnCount: 2 });
  assert.deepEqual(keepAwake.noteHubLinked(), { held: true, reason: 'spawned' });
  assert.equal(spy.calls.length, 3);
});

test('meta-guard: the DEFAULT deps under the test runner can never spawn a real caffeinate', () => {
  keepAwake.configure(); // the real deps: process.platform / process.pid / the real spawn
  const result = keepAwake.noteBoxLinked();
  assert.equal(result.held, false);
  assert.equal(result.reason, process.platform === 'darwin' ? 'not-primary' : 'not-darwin');
  assert.deepEqual(keepAwake.status(), { held: false, pid: null, spawnCount: 0 }, 'nothing was spawned');
});

// The read-only `state()` the
// `hostSleep24h` diagnostics block reads — `{role, held, pid}`, where `role` is the `_hold()` role
// that spawned the LIVE child and is null whenever nothing is held. No behaviour change to status().
test('state() records the holding role and pid — null when nothing is held', () => {
  // NOTE the module's deliberate naming (see lib/box-keep-awake.js): `noteHubLinked()` is the BOX
  // side (role 'box') and `noteBoxLinked()` is the HUB side (role 'hub').
  const boxSpy = spawnSpy();
  keepAwake.configure(darwinPrimaryDeps(boxSpy.spawn, { pid: 5 }));

  assert.deepEqual(keepAwake.state(), { role: null, held: false, pid: null }, 'nothing held yet');

  keepAwake.noteHubLinked(); // the BOX side -> role 'box'
  assert.deepEqual(keepAwake.state(), { role: 'box', held: true, pid: 4242 });

  // A repeat of either side reads the SAME latch: still the spawner's role (one latch per process).
  keepAwake.noteHubLinked();
  assert.deepEqual(keepAwake.state(), { role: 'box', held: true, pid: 4242 });

  // A fresh process whose HUB side asks first records role 'hub'.
  const hubSpy = spawnSpy();
  keepAwake.configure(darwinPrimaryDeps(hubSpy.spawn));
  keepAwake.noteBoxLinked(); // the HUB side -> role 'hub'
  assert.deepEqual(keepAwake.state(), { role: 'hub', held: true, pid: 4242 });

  // An exited child clears both `held` and `role`.
  hubSpy.children[0].exitCode = 0;
  hubSpy.children[0].emit('exit', 0, null);
  assert.deepEqual(keepAwake.state(), { role: null, held: false, pid: null });
});
