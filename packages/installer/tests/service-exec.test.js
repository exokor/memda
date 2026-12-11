'use strict';

// The guarded exec and its
// tripwire, moved out of lib/cutover/switch.js into lib/service-exec.js so the migrator and the cutover
// driver share ONE definition of "may this service command reach the real manager?".
//
// The incident this file pins: `runMigrate({ verb: 'apply', homedir: <tmp> })` with no `exec` and no
// `sandbox` reached the real `systemctl --user stop ctm.service` and stopped a live unit.
//
//   makeServiceExec({ realHome: false, env: {} })('systemctl', ['--user','stop','x']) throws the
//          unchanged sandbox refusal.
//   With NODE_TEST_CONTEXT set (the node test runner sets it in every test process) and
//          `realHome: true`, a `stop` throws the refusal, while a read-only verb still reaches the
//          injected `run`.
//
// Safety: every case injects `run`, so no `systemctl`/`launchctl` is ever spawned -- which is exactly
// what the tripwire is about. The single non-injected case asserts on a command name that does not
// exist, so it can only report status 127.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { makeServiceExec, realMigrateExec, SERVICE_FILES, READ_ONLY_VERBS } = require('../lib/service-exec');
const { InstallError } = require('../lib/layout');

// A `run` that records instead of spawning: the injected seam every case here uses.
function recorder() {
  const calls = [];
  return { calls, run: (file, args = []) => { calls.push([file, ...args]); return { status: 0, stdout: 'recorded', stderr: '' }; } };
}

// A temp dir under os.tmpdir(), used as the "injected HOME" that must never reach the real manager.
function tmpHome(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'service-exec-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(path.dirname(dir), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  return dir;
}

// ---------------------------------------------------------------------------------------------
// The unchanged sandbox refusal
// ---------------------------------------------------------------------------------------------

test('without --real-home and no fake bin, a service file is refused with the sandbox refusal text', () => {
  const exec = makeServiceExec({ realHome: false, env: {} });
  assert.throws(
    () => exec('systemctl', ['--user', 'stop', 'x']),
    (error) => error instanceof InstallError
      && error.message === 'refusing to run systemctl: sandbox has no fake service manager; set CUTOVER_FAKE_SERVICE_BIN=<dir>',
  );
  assert.throws(() => exec('launchctl', ['bootout', 'gui/501/com.memda.server']), /launchctl: sandbox has no fake service manager/);
  assert.throws(() => exec('systemd-run', ['--user', 'true']), /systemd-run: sandbox has no fake service manager/);
});

test('a non-service file is not the guard\'s business: it runs through the injected `run` either way', () => {
  const { calls, run } = recorder();
  const exec = makeServiceExec({ realHome: false, env: {}, run });
  assert.deepEqual(exec('/usr/bin/git', ['status', '--porcelain']), { status: 0, stdout: 'recorded', stderr: '' });
  assert.deepEqual(calls, [['/usr/bin/git', 'status', '--porcelain']]);
});

// ---------------------------------------------------------------------------------------------
// The tripwire
// ---------------------------------------------------------------------------------------------

test('inside a test process a mutating verb is refused even with realHome, and a read-only verb runs', () => {
  const { calls, run } = recorder();
  const env = { NODE_TEST_CONTEXT: 'child-v8' };
  const exec = makeServiceExec({ realHome: true, env, run });

  for (const args of [['--user', 'stop', 'ctm.service'], ['--user', 'start', 'ctm.service'], ['--user', 'daemon-reload'], ['--user', 'disable', 'ctm.service']]) {
    assert.throws(
      () => exec('systemctl', args),
      (error) => error instanceof InstallError
        && error.message === `refusing to run systemctl ${args[1]} inside a test process; set CUTOVER_FAKE_SERVICE_BIN=<dir>`,
      `a test process must not reach ${args.join(' ')}`,
    );
  }
  // The verb is the first argument that is not a switch, so a flag before it does not hide it.
  assert.throws(() => exec('systemctl', ['--user', '-q', 'stop', 'ctm.service']), /refusing to run systemctl stop inside a test process/);
  assert.throws(() => exec('launchctl', ['bootout', 'gui/501/com.memda.server']), /refusing to run launchctl bootout inside a test process/);
  assert.equal(calls.length, 0, 'the run seam saw none of the refused commands');

  // The read-only probes are exactly what a test MAY ask a supervisor.
  for (const verb of READ_ONLY_VERBS) {
    assert.deepEqual(exec('systemctl', ['--user', verb, 'ctm.service']), { status: 0, stdout: 'recorded', stderr: '' });
  }
  assert.deepEqual(calls.map(([file, , verb]) => [path.basename(file), verb]), [...READ_ONLY_VERBS].map((verb) => ['systemctl', verb]));
  assert.equal(SERVICE_FILES.has('systemctl') && SERVICE_FILES.has('launchctl'), true);
});

test('the tripwire is live under the real test runner (NODE_TEST_CONTEXT is set here)', () => {
  // If this assertion ever fails, the runner stopped marking its child processes and has no
  // runtime signal left: the guard would silently fall back to "realHome decides".
  assert.equal(Boolean(process.env.NODE_TEST_CONTEXT), true, 'the node test runner marks its test processes');

  // The default env IS process.env, so an exec built with no env at all is refused here...
  const { calls, run } = recorder();
  const exec = makeServiceExec({ realHome: true, run });
  assert.throws(() => exec('systemctl', ['--user', 'stop', 'ctm.service']), /inside a test process/);
  // ...while the read-only probes still reach the run seam through that same default-env exec.
  exec('systemctl', ['--user', 'is-active', 'ctm.service']);
  assert.deepEqual(calls, [['systemctl', '--user', 'is-active', 'ctm.service']]);
});

test('CUTOVER_FAKE_SERVICE_BIN is the way out: the fake runs, by absolute path', (t) => {
  const home = tmpHome(t);
  const fakeDir = path.join(home, 'fake-bin');
  fs.mkdirSync(fakeDir, { recursive: true });
  fs.writeFileSync(path.join(fakeDir, 'systemctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const { calls, run } = recorder();
  const testProcess = { NODE_TEST_CONTEXT: 'child-v8' };

  // Without --real-home the fake is the sandbox escape (its own remedy), fake bin or not.
  const sandboxed = makeServiceExec({ realHome: false, env: { ...testProcess, CUTOVER_FAKE_SERVICE_BIN: fakeDir }, run });
  assert.deepEqual(sandboxed('systemctl', ['--user', 'stop', 'ctm.service']), { status: 0, stdout: 'recorded', stderr: '' });
  assert.deepEqual(calls, [[path.join(fakeDir, 'systemctl'), '--user', 'stop', 'ctm.service']]);

  // A fake dir without the basename is a refusal naming the dir, never a fall-through to the real one.
  const empty = path.join(home, 'empty-bin');
  fs.mkdirSync(empty, { recursive: true });
  assert.throws(
    () => makeServiceExec({ realHome: false, env: { CUTOVER_FAKE_SERVICE_BIN: empty }, run })('launchctl', ['bootout', 'x']),
    /CUTOVER_FAKE_SERVICE_BIN=.* has no launchctl/,
  );

  // With realHome the command is the caller's own, unchanged by the guard: the fake is NOT substituted,
  // which is why the remedy is written for a test that does not claim the real HOME.
  const real = makeServiceExec({ realHome: true, env: { ...testProcess, CUTOVER_FAKE_SERVICE_BIN: fakeDir }, run });
  assert.deepEqual(real('systemctl', ['--user', 'stop', 'ctm.service']), { status: 0, stdout: 'recorded', stderr: '' });
  assert.deepEqual(calls.at(-1), ['systemctl', '--user', 'stop', 'ctm.service']);
});

// ---------------------------------------------------------------------------------------------
// The exec the CLI hands the migrator
// ---------------------------------------------------------------------------------------------

test('realMigrateExec refuses a service file for an injected HOME or a sandbox, and never throws for anything else', (t) => {
  const home = tmpHome(t);
  const env = {};

  // An injected HOME is not this run's to change: the sandbox refusal, exactly as makeServiceExec has it.
  const injected = realMigrateExec({ homedir: home, sandbox: false, env });
  assert.throws(() => injected('systemctl', ['--user', 'stop', 'ctm.service']), /sandbox has no fake service manager/);
  // --sandbox is the same story even for the machine's own HOME.
  assert.throws(() => realMigrateExec({ sandbox: true, env })('systemctl', ['--user', 'stop', 'ctm.service']), /sandbox has no fake service manager/);
  // ...and the tripwire covers the real-HOME, non-sandbox case whenever this is a test process.
  const realHome = realMigrateExec({ homedir: os.homedir(), sandbox: false, env: { NODE_TEST_CONTEXT: 'child-v8' } });
  assert.throws(() => realHome('systemctl', ['--user', 'stop', 'ctm.service']), /inside a test process/);

  // A non-service file keeps the plain spawnSync behaviour: an unknown binary is status 127, not a throw.
  const missing = `cw-no-such-binary-${process.pid}`;
  assert.deepEqual(injected(missing, []), { status: 127, stdout: '', stderr: '' });
});
