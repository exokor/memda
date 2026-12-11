'use strict';

// Why: on 2026-11-08 a box CTM booted, found no `oauth-proxy/instance.json`, and spawned a FRESH proxy
// even though a healthy one was still holding the port -- and the log said nothing about why the record
// was not adopted (an adopt-skip and an unlink were both silent, and a ps failure was
// indistinguishable from "another process"). Every one of those paths now writes one line,
// and `stop()` no longer unlinks a record and a secret it never acted on (the one way to
// strand a live proxy with no record at all).
//
// UNIT TIER: no child process is ever created here. The only path out of start() that spawns is its
// fresh-spawn fall-through, which every case disarms through `suppressSpawn()` below; the ps probe is
// stubbed on the record module, exactly as the real call site resolves it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const supervisor = require('../lib/oauth-proxy-supervisor');
const instanceRecord = require('../lib/model-proxy/proxy-instance-record');

const internals = supervisor._internals;
// The record module's real functions, captured ONCE: a case may stub the same name twice (the adoption
// helper stubs the probe, then the case stubs it again), so restoring to the CURRENT value would leave
// the first stub behind for every later case in this process.
const REAL_PROBE = instanceRecord.probeProxyProcess;
const REAL_ALIVE = instanceRecord.isProcessAlive;
const REAL_OPEN_LOG_FD = instanceRecord.openProxyLogFd;
const PORT = 43217; // Nothing binds it: the ps probe and the spawn are both stubbed out.
const OTHER_PORT = 43999;
// A pid no host hands out (Linux caps pid_max far below this, macOS at 99998): naming it can never
// signal a live process, and the real `ps` would report it as gone.
const RECORD_PID = 0x7ffffffe;
const CLOSURE_HASH = 'b'.repeat(64);

function tmpDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-proxy-adopt-reasons-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function captureStderr(t) {
  const lines = [];
  t.mock.method(process.stderr, 'write', (chunk) => { lines.push(String(chunk)); return true; });
  return {
    lines,
    matching: (needle) => lines.filter((line) => line.includes(needle)),
    only: (needle) => {
      const hits = lines.filter((line) => line.includes(needle));
      assert.equal(hits.length, 1, `expected exactly one "${needle}" line, got ${JSON.stringify(lines)}`);
      return hits[0];
    },
  };
}

/**
 * Disarm `_spawnFresh` -- the ONE path out of start() that creates a process. This file is unit tier, so
 * the pre-spawn log descriptor is stubbed to a value `spawn` rejects SYNCHRONOUSLY, which sends
 * `_spawnFresh` down its own failure branch: start() still returns its normal `{ok:false}` answer and
 * `_child` stays null. Every case asserts that null, so "nothing was spawned" is checked, not assumed.
 */
function suppressSpawn(t) {
  instanceRecord.openProxyLogFd = () => 'no-child-process-in-unit-tier';
  t.after(() => { instanceRecord.openProxyLogFd = REAL_OPEN_LOG_FD; });
}

/** The ps probe, resolved off the module object exactly as the supervisor's call site does. */
function stubProbe(t, verdict) {
  instanceRecord.probeProxyProcess = verdict;
  t.after(() => { instanceRecord.probeProxyProcess = REAL_PROBE; });
}

function stubAlive(t, alive) {
  instanceRecord.isProcessAlive = () => alive;
  t.after(() => { instanceRecord.isProcessAlive = REAL_ALIVE; });
}

/**
 * A RECORD-LESS start() now asks the port holder next, and "free" is decided by the
 * connection being refused. Pinning that answer (rather than letting a real loopback fetch decide) is
 * what keeps the case deterministic on a host where the test port happens to be in use.
 */
function refuseFetch(t) {
  t.mock.method(globalThis, 'fetch', async () => {
    const err = new Error('fetch failed');
    err.cause = { code: 'ECONNREFUSED' };
    throw err;
  });
}

/** The synchronous half of a record-less start() -- the listener has not answered yet. */
function assertAdopting(res) {
  assert.equal(res.ok, true, 'precondition: the case runs the record-less port-holder path');
  assert.equal(res.running, true);
  assert.equal(res.mode, 'adopting', 'the port holder has not answered yet, so this is not a spawn');
  assert.equal(res.pid, null, 'no pid is known until the port-holder probe answers');
}

function freshState(t) {
  internals._resetForTest();
  t.after(() => internals._resetForTest());
  // Every spawn/adoption path in this module kicks off an un-awaited token replay; point it at an EMPTY
  // feed for the whole file so it can never reach the live Memda feed on 3457 (the runner gives each
  // file its own process, so this cannot leak into another file).
  internals._setRouteFetcherForTest(async () => []);
  internals._setLivenessProbeMsForTest(3_600_000);
}

function writeRecord(dataDir, port) {
  return instanceRecord.writeInstanceRecord({ dataDir, record: { v: 1, pid: RECORD_PID, port, protocol: 'proxy-v1', generation: 3 } });
}

// ── The adopt-skip reason line ───────────────────────────────────────────────────────

test('a record naming another port is adopt-skipped as record_port_mismatch', async (t) => {
  const dataDir = tmpDataDir(t);
  const stderr = captureStderr(t);
  suppressSpawn(t);
  refuseFetch(t);
  freshState(t);
  writeRecord(dataDir, OTHER_PORT);

  const res = supervisor.start({ port: PORT, dataDir });

  // No adoptable record, so the record is reaped (below) and the LISTENER is asked
  // next -- start() now returns the adopting shape instead of spawning over a possible holder.
  assertAdopting(res);
  await internals._adoptionPromise;
  assert.equal(internals._child, null, 'nothing was spawned: the port answered refused, so the spawn is disarmed');
  assert.equal(
    stderr.only('adopt skipped'),
    `[oauth-proxy-supervisor] adopt skipped reason=record_port_mismatch pid=${RECORD_PID} port=${PORT} ps_ms=- ps_error=-\n`,
  );
  // The stale record is still reaped, and now says so.
  assert.equal(
    stderr.only('record unlinked'),
    `[oauth-proxy-supervisor] record unlinked by=start pid=${RECORD_PID}\n`,
  );
  assert.equal(fs.existsSync(instanceRecord.instanceRecordPath(dataDir)), false, 'the unadoptable record is gone');
});

test('no record at all is adopt-skipped as record_missing, with nothing to unlink', async (t) => {
  const dataDir = tmpDataDir(t);
  const stderr = captureStderr(t);
  suppressSpawn(t);
  refuseFetch(t);
  freshState(t);

  const res = supervisor.start({ port: PORT, dataDir });

  assertAdopting(res);
  await internals._adoptionPromise;
  assert.equal(internals._child, null, 'nothing was spawned: the port answered refused, so the spawn is disarmed');
  assert.equal(
    stderr.only('adopt skipped'),
    `[oauth-proxy-supervisor] adopt skipped reason=record_missing pid=- port=${PORT} ps_ms=- ps_error=-\n`,
  );
  assert.deepEqual(stderr.matching('record unlinked'), [], 'there was no record to unlink');
});

test('a ps timeout reads as record_pid_not_proxy with ps_error=ETIMEDOUT and the probe time', async (t) => {
  const dataDir = tmpDataDir(t);
  const stderr = captureStderr(t);
  suppressSpawn(t);
  refuseFetch(t);
  freshState(t);
  writeRecord(dataDir, PORT);
  // The REAL probe, with only the ps call itself failing the way a boot-load timeout does.
  const realProbe = instanceRecord.probeProxyProcess;
  stubProbe(t, (pid) => realProbe(pid, {
    execFileImpl: () => {
      const err = new Error('ps ETIMEDOUT');
      err.code = 'ETIMEDOUT';
      throw err;
    },
  }));

  const res = supervisor.start({ port: PORT, dataDir });

  assertAdopting(res);
  await internals._adoptionPromise;
  assert.equal(internals._child, null, 'nothing was spawned: the port answered refused, so the spawn is disarmed');
  assert.match(
    stderr.only('adopt skipped'),
    new RegExp(`^\\[oauth-proxy-supervisor\\] adopt skipped reason=record_pid_not_proxy pid=${RECORD_PID} port=${PORT} ps_ms=\\d+ ps_error=ETIMEDOUT\\n$`),
  );
  assert.equal(
    stderr.only('record unlinked'),
    `[oauth-proxy-supervisor] record unlinked by=start pid=${RECORD_PID}\n`,
  );
});

test('a ps probe on a pid that is gone reports nonzero_exit, not a silent false', (t) => {
  // The original bug: `isProxyProcess` swallowed this into `false`. The reason line must name it.
  const started = instanceRecord.probeProxyProcess(0x7ffffffe, {
    execFileImpl: () => {
      const err = new Error('ps: process id too large');
      err.status = 1;
      throw err;
    },
  });
  assert.equal(started.isProxy, false);
  assert.equal(started.error, 'nonzero_exit');
  assert.equal(started.command, null);
  assert.ok(Number.isFinite(started.psMs));
  // An unusable pid never reaches ps at all.
  assert.deepEqual(instanceRecord.probeProxyProcess(0), { isProxy: false, command: null, psMs: 0, error: 'invalid_pid' });
  assert.deepEqual(instanceRecord.probeProxyProcess(null), { isProxy: false, command: null, psMs: 0, error: 'invalid_pid' });
  // The boolean projection keeps its old contract.
  assert.equal(instanceRecord.isProxyProcess(0), false);
  assert.equal(instanceRecord.isProxyProcess(process.pid), false, 'this test process is not a proxy');
});

// ── The unlink line, one per site ───────────────────────────────────────────────────────

test('start() logs the unlink of the record it rejected', (t) => {
  // Covered above; pinned separately so a future edit cannot drop the line itself.
  const dataDir = tmpDataDir(t);
  const stderr = captureStderr(t);
  suppressSpawn(t);
  freshState(t);
  writeRecord(dataDir, PORT);
  stubProbe(t, () => ({ isProxy: false, command: null, psMs: 4, error: null }));

  supervisor.start({ port: PORT, dataDir });

  assert.equal(
    stderr.only('record unlinked'),
    `[oauth-proxy-supervisor] record unlinked by=start pid=${RECORD_PID}\n`,
  );
});

test('_onProxyGone logs the unlink of the adopted record it reaps', (t) => {
  const dataDir = tmpDataDir(t);
  const stderr = captureStderr(t);
  freshState(t);
  writeRecord(dataDir, PORT);
  internals._setOwnedIdentityForTest({ mode: 'adopted', pid: RECORD_PID, port: PORT });

  internals._onProxyGone({ code: null, signal: 'adopted-pid-gone', port: PORT, dataDir });

  assert.equal(
    stderr.only('record unlinked'),
    `[oauth-proxy-supervisor] record unlinked by=onProxyGone pid=${RECORD_PID}\n`,
  );
  assert.equal(fs.existsSync(instanceRecord.instanceRecordPath(dataDir)), false);
});

test('_finishAdoption logs its unlink on the REJECTED branch', async (t) => {
  const dataDir = tmpDataDir(t);
  const stderr = captureStderr(t);
  suppressSpawn(t);
  freshState(t);
  writeRecord(dataDir, PORT);
  stubProbe(t, () => ({ isProxy: true, command: 'node oauth-proxy.js', psMs: 3, error: null }));
  // No admin secret on disk: adoption is refused with `admin_secret_missing` before any HTTP probe.
  supervisor.start({ port: PORT, dataDir });
  await internals._adoptionPromise;

  assert.equal(stderr.only('proxy record rejected').includes('admin_secret_missing'), true);
  assert.equal(
    stderr.only('record unlinked'),
    `[oauth-proxy-supervisor] record unlinked by=finishAdoption pid=${RECORD_PID}\n`,
  );
  assert.equal(fs.existsSync(instanceRecord.instanceRecordPath(dataDir)), false);
});

test('_finishAdoption logs its unlink on the FAILED branch', async (t) => {
  const dataDir = tmpDataDir(t);
  const stderr = captureStderr(t);
  suppressSpawn(t);
  freshState(t);
  writeRecord(dataDir, PORT);
  stubProbe(t, () => ({ isProxy: true, command: 'node oauth-proxy.js', psMs: 3, error: null }));
  // The secret read itself throws -- the catch branch reaps the record it could not judge.
  const realRead = instanceRecord.readAdminSecret;
  instanceRecord.readAdminSecret = () => { throw new Error('secret unreadable'); };
  t.after(() => { instanceRecord.readAdminSecret = realRead; });

  supervisor.start({ port: PORT, dataDir });
  await internals._adoptionPromise;

  assert.match(stderr.only('adoption failed'), /adoption failed: secret unreadable/);
  assert.equal(
    stderr.only('record unlinked'),
    `[oauth-proxy-supervisor] record unlinked by=finishAdoption pid=${RECORD_PID}\n`,
  );
  assert.equal(fs.existsSync(instanceRecord.instanceRecordPath(dataDir)), false);
});

// ── stop() keeps the files it did not act on ────────────────────────────────────────

/**
 * Put the supervisor in ADOPTED mode through start()'s real adoption path -- a record on this port, a ps
 * probe that proves it, an admin secret, and a /_health answer naming the same pid with a matching
 * closure hash. Nothing here spawns: adoption is the path that never does.
 */
async function adoptForTest(t, dataDir) {
  suppressSpawn(t);
  freshState(t);
  t.mock.method(globalThis, 'fetch', async (url) => {
    const body = String(url).endsWith('/_health')
      ? { pid: RECORD_PID, protocol: 'proxy-v1', floor_version: 0, closure_hash: CLOSURE_HASH, closure_files: [] }
      : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  internals._setProbeAdminSecretForTest(async () => true);
  internals._setHashClosureFilesForTest(() => CLOSURE_HASH);
  stubProbe(t, () => ({ isProxy: true, command: 'node oauth-proxy.js', psMs: 2, error: null }));
  writeRecord(dataDir, PORT);
  instanceRecord.writeAdminSecret({ dataDir, secret: 'a'.repeat(64) });
  const stderr = captureStderr(t);

  supervisor.start({ port: PORT, dataDir });
  await internals._adoptionPromise;
  assert.equal(internals._mode, 'adopted', 'precondition: the case must run in adopted mode');
  return stderr;
}

test('an alive pid ps could not prove is neither signalled nor unlinked', async (t) => {
  const dataDir = tmpDataDir(t);
  const stderr = await adoptForTest(t, dataDir);
  const signals = [];
  t.mock.method(process, 'kill', (pid, signal) => { signals.push([pid, signal]); return true; });
  stubProbe(t, () => ({ isProxy: false, command: null, psMs: 2000, error: 'ETIMEDOUT' }));
  stubAlive(t, true);

  const res = supervisor.stop();

  assert.equal(res.ok, true);
  assert.deepEqual(signals, [], 'a ps-unproven pid is never signalled');
  assert.equal(fs.existsSync(instanceRecord.instanceRecordPath(dataDir)), true, 'the record is KEPT, so the proxy stays adoptable');
  assert.equal(fs.existsSync(instanceRecord.adminSecretPath(dataDir)), true, 'the secret is kept with it');
  assert.equal(
    stderr.only('stop left record'),
    `[oauth-proxy-supervisor] stop left record: pid=${RECORD_PID} alive but ps unproven error=ETIMEDOUT\n`,
  );
  assert.deepEqual(stderr.matching('record unlinked'), [], 'nothing was acted on, so nothing is reported as removed');
});

test('a ps-proven adopted pid is signalled, and then both files are removed', async (t) => {
  const dataDir = tmpDataDir(t);
  const stderr = await adoptForTest(t, dataDir);
  const signals = [];
  t.mock.method(process, 'kill', (pid, signal) => { signals.push([pid, signal]); return true; });
  stubProbe(t, () => ({ isProxy: true, command: 'node oauth-proxy.js', psMs: 2, error: null }));
  stubAlive(t, false);

  const res = supervisor.stop();

  assert.equal(res.ok, true);
  assert.deepEqual(signals, [[RECORD_PID, 'SIGTERM']], 'the proven pid is the one thing this stop may end');
  assert.equal(fs.existsSync(instanceRecord.instanceRecordPath(dataDir)), false);
  assert.equal(fs.existsSync(instanceRecord.adminSecretPath(dataDir)), false);
  assert.equal(
    stderr.only('record unlinked'),
    `[oauth-proxy-supervisor] record unlinked by=stop pid=${RECORD_PID}\n`,
  );
  assert.deepEqual(stderr.matching('stop left record'), []);
});

test('a dead pid needs no probe to have its files removed', async (t) => {
  const dataDir = tmpDataDir(t);
  const stderr = await adoptForTest(t, dataDir);
  const signals = [];
  t.mock.method(process, 'kill', (pid, signal) => { signals.push([pid, signal]); return true; });
  stubProbe(t, () => ({ isProxy: false, command: null, psMs: 0, error: 'nonzero_exit' }));
  stubAlive(t, false);

  const res = supervisor.stop();

  assert.equal(res.ok, true);
  assert.deepEqual(signals, [], 'a dead pid is not signalled');
  assert.equal(fs.existsSync(instanceRecord.instanceRecordPath(dataDir)), false);
  assert.equal(fs.existsSync(instanceRecord.adminSecretPath(dataDir)), false);
  assert.equal(
    stderr.only('record unlinked'),
    `[oauth-proxy-supervisor] record unlinked by=stop pid=${RECORD_PID}\n`,
  );
  assert.deepEqual(stderr.matching('stop left record'), []);
});
