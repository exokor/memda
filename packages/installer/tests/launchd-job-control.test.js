'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// lib/launchd-job-control.js. Every effect is injected, so no launchctl runs and
// nothing under the real home is touched. The exec is scripted: it records calls and answers from a
// queue, which is how a launchd that is slow to settle, or already gone, is modelled.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('./helpers');
const serviceUnit = require('../lib/service-unit');
const launchd = require('../lib/launchd-job-control');

const SVC = 'gui/501/com.memda.server';
// A fixture-root plist path: the plist is only ever handed to the scripted exec, never read.
const PLIST = path.join(__dirname, 'fixtures', 'example-home', 'Library', 'LaunchAgents', 'com.memda.server.plist');

// An exec whose answers come from a queue; once the queue is empty it repeats the last result. Every
// `launchctl` call is recorded, so a test can assert the exact verb sequence.
function scriptedExec(results) {
  const calls = [];
  let last = results[results.length - 1];
  return {
    calls,
    exec: (file, args = []) => {
      calls.push([file, ...args]);
      const next = results.length ? results.shift() : last;
      last = next;
      return next;
    },
  };
}

function clockDeps() {
  let clock = 0;
  return { now: () => clock, sleep: async (ms) => { clock += ms; } };
}

const LOADED = { status: 0, stdout: 'gui/501/com.memda.server = { pid = 42 }\n', stderr: '' };
const GONE = { status: 113, stdout: '', stderr: 'Could not find service "com.memda.server" in domain for user gui: 501\n' };

test('launchdDomain is gui/<uid>', () => {
  assert.equal(launchd.launchdDomain(501), 'gui/501');
  assert.equal(launchd.launchdDomain(0), 'gui/0');
});

test('holdServiceRespawn writes the sentinel 0600, then release removes it', (t) => {
  const home = tmpDir(t);
  const sentinel = serviceUnit.sentinelPath(home);
  assert.equal(fs.existsSync(sentinel), false);
  const hold = launchd.holdServiceRespawn({ home, fs });
  assert.equal(hold.held, true);
  assert.equal(hold.preexisting, false);
  assert.equal(hold.path, sentinel);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), '');
  assert.equal(fs.statSync(sentinel).mode & 0o777, 0o600);
  hold.release();
  assert.equal(fs.existsSync(sentinel), false);
  hold.release(); // idempotent, and never throws
});

test('a pre-existing sentinel is not rewritten, and release leaves it alone', (t) => {
  const home = tmpDir(t);
  const sentinel = serviceUnit.sentinelPath(home);
  fs.mkdirSync(path.dirname(sentinel), { recursive: true });
  fs.writeFileSync(sentinel, 'PRE', { mode: 0o644 });
  const before = fs.statSync(sentinel);
  const hold = launchd.holdServiceRespawn({ home, fs });
  assert.equal(hold.preexisting, true);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'PRE', 'the hold did not overwrite it');
  assert.equal(fs.statSync(sentinel).mode & 0o777, before.mode & 0o777, 'nor touched its mode');
  hold.release();
  assert.equal(fs.existsSync(sentinel), true, 'a sentinel the hold did not create is not its to remove');
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'PRE');
});

test('release still removes the sentinel when the caller passes a brand', (t) => {
  const home = tmpDir(t);
  const brand = require('../lib/brand');
  const sentinel = serviceUnit.sentinelPath(home, brand.legacy);
  const hold = launchd.holdServiceRespawn({ home, brand: brand.legacy, fs });
  assert.equal(hold.path, sentinel);
  assert.equal(fs.existsSync(sentinel), true);
  hold.release();
  assert.equal(fs.existsSync(sentinel), false);
});

test('waitLaunchdJobGone polls until print reports it gone', async () => {
  const { calls, exec } = scriptedExec([LOADED, LOADED, GONE]);
  const deps = clockDeps();
  await launchd.waitLaunchdJobGone({ exec, svc: SVC, now: deps.now, sleep: deps.sleep });
  assert.deepEqual(calls, [
    ['launchctl', 'print', SVC],
    ['launchctl', 'print', SVC],
    ['launchctl', 'print', SVC],
  ]);
});

test('waitLaunchdJobGone throws "still loaded after" once the bound passes', async () => {
  const { exec } = scriptedExec([LOADED]); // always loaded
  const deps = clockDeps();
  await assert.rejects(
    launchd.waitLaunchdJobGone({ exec, svc: SVC, now: deps.now, sleep: deps.sleep, boundMs: 1000, intervalMs: 250 }),
    new RegExp(`launchd job ${SVC.replace(/[/]/g, '\\/')} still loaded after 1000 ms`),
  );
});

test('bootoutAndSettle treats "No such process" / status 3 / 113 as already gone', async () => {
  const deps = clockDeps();
  const noSuch = scriptedExec([GONE, { status: 3, stdout: '', stderr: 'No such process\n' }, GONE]);
  const r1 = await launchd.bootoutAndSettle({ exec: noSuch.exec, svc: SVC, now: deps.now, sleep: deps.sleep });
  assert.equal(r1.wasLoaded, false);
  assert.deepEqual(noSuch.calls.slice(0, 2), [['launchctl', 'print', SVC], ['launchctl', 'bootout', SVC]]);

  const byText = scriptedExec([LOADED, { status: 0, stdout: '', stderr: 'No such process\n' }, GONE]);
  assert.equal((await launchd.bootoutAndSettle({ exec: byText.exec, svc: SVC, now: deps.now, sleep: deps.sleep })).wasLoaded, true);
});

test('bootoutAndSettle reports wasLoaded true and rethrows a real bootout failure', async () => {
  const deps = clockDeps();
  const { exec } = scriptedExec([LOADED, { status: 1, stdout: '', stderr: 'Operation not permitted\n' }]);
  await assert.rejects(
    launchd.bootoutAndSettle({ exec, svc: SVC, now: deps.now, sleep: deps.sleep }),
    /launchctl bootout failed: Operation not permitted/,
  );
});

test('startConverged bootstraps a job that is not loaded, and does not bootout', async () => {
  const deps = clockDeps();
  const { calls, exec } = scriptedExec([GONE, { status: 0, stdout: '', stderr: '' }]);
  await launchd.startConverged({ exec, domain: 'gui/501', svc: SVC, plist: PLIST, now: deps.now, sleep: deps.sleep });
  assert.deepEqual(calls, [['launchctl', 'print', SVC], ['launchctl', 'bootstrap', 'gui/501', PLIST]]);
});

test('startConverged boots out a loaded job first', async () => {
  const deps = clockDeps();
  const { calls, exec } = scriptedExec([LOADED, LOADED, { status: 0, stdout: '', stderr: '' }, GONE, { status: 0, stdout: '', stderr: '' }]);
  await launchd.startConverged({ exec, domain: 'gui/501', svc: SVC, plist: PLIST, now: deps.now, sleep: deps.sleep });
  assert.deepEqual(calls, [
    ['launchctl', 'print', SVC],
    ['launchctl', 'print', SVC],
    ['launchctl', 'bootout', SVC],
    ['launchctl', 'print', SVC],
    ['launchctl', 'bootstrap', 'gui/501', PLIST],
  ]);
});

test('startConverged throws "bootstrap failed" with the trimmed stderr', async () => {
  const deps = clockDeps();
  const { exec } = scriptedExec([GONE, { status: 5, stdout: '', stderr: '  Invalid property list \n' }]);
  await assert.rejects(
    launchd.startConverged({ exec, domain: 'gui/501', svc: SVC, plist: PLIST, now: deps.now, sleep: deps.sleep }),
    /launchctl bootstrap failed: Invalid property list/,
  );
});

test('isNotLoaded: any non-zero print exit, launchd text, or a missing result reads as not loaded', () => {
  assert.equal(launchd.isNotLoaded(undefined), true);
  assert.equal(launchd.isNotLoaded(null), true);
  assert.equal(launchd.isNotLoaded('nope'), true);
  assert.equal(launchd.isNotLoaded({ status: 0 }), false);
  assert.equal(launchd.isNotLoaded({ status: 1 }), true, 'rehearse.js reads print as not-running on any non-zero exit');
  assert.equal(launchd.isNotLoaded({ status: 3 }), true);
  assert.equal(launchd.isNotLoaded({ status: 113 }), true);
  assert.equal(launchd.isNotLoaded({ status: 1, stderr: 'No such process' }), true);
  assert.equal(launchd.isNotLoaded({ status: 0, stdout: 'Could not find service "x"' }), true);
});

test('isAlreadyGone: only launchd\'s not-found answers count -- another non-zero bootout is a failure', () => {
  assert.equal(launchd.isAlreadyGone({ status: 3 }), true);
  assert.equal(launchd.isAlreadyGone({ status: 113 }), true);
  assert.equal(launchd.isAlreadyGone({ status: 1, stderr: 'No such process' }), true);
  assert.equal(launchd.isAlreadyGone({ status: 1, stdout: 'Could not find service "x"' }), true);
  assert.equal(launchd.isAlreadyGone({ status: 1, stderr: 'Operation not permitted' }), false);
  assert.equal(launchd.isAlreadyGone({ status: 0 }), false);
});

test('a print that fails for an unrelated reason (status 1) still settles: the job is not loaded', async () => {
  const deps = clockDeps();
  const { calls, exec } = scriptedExec([{ status: 1, stdout: '', stderr: 'some other failure\n' }]);
  await launchd.waitLaunchdJobGone({ exec, svc: SVC, now: deps.now, sleep: deps.sleep, boundMs: 1000 });
  assert.deepEqual(calls, [['launchctl', 'print', SVC]], 'it returns on the first non-zero exit, with no sleep');
});
