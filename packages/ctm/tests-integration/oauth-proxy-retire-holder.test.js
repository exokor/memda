'use strict';

// lib/oauth-proxy-supervisor.js against a REAL oauth-proxy.js child process on a leased port.
//
// What this reproduces: a CTM boots with NO record and NO admin secret while a healthy proxy of the same
// checkout still holds the port -- two past states. Before start
// spawned a competitor straight over the holder (the record-less short-circuit): the competitor died on
// EADDRINUSE and the holder stayed unauthenticated until its own linger exit (~28 and ~30 minutes). After
// the listener is asked first, `ps` proves the pid is this checkout's proxy, and the pid CTM cannot
// authenticate to is retired -- and only THEN is its successor spawned (no same-tick spawn race).
//
// Port hygiene: the HTTP/native pair comes from pickAdjacentPorts(). This file never touches 3456, 3457 or
// 3459, and never reads or writes ~/.memda.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { pickAdjacentPorts } = require('../tests/helpers/server-fixture');
const nativeTls = require('../lib/native-lead-tls');
const instanceRecord = require('../lib/model-proxy/proxy-instance-record');
const { waitFor } = require('../../../tools/wait-for');

// Is this OS process still there? stop() flips child.killed immediately, so the supervisor's own
// isRunning() reports false before the process is actually gone (and before its port is released).
// An unexpected probe error is REPORTED, never read as "the process exited".
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'ESRCH') return false;
    throw new Error(`liveness probe for pid ${pid} failed unexpectedly: ${(err && (err.code || err.message)) || err}`);
  }
}

describe('oauth-proxy retire unauthenticated holder', () => {
  let supervisor;
  let port;
  let dataDir;
  let stderrText = '';
  const origWrite = process.stderr.write;
  const savedEnv = {};

  before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-proxy-retire-holder-'));
    fs.chmodSync(dataDir, 0o700);
    // The child's strict listener loads this directory, so the fixture prepares a REAL local authority
    // (generated in the temp dir; no host data and no credential of the user's).
    const tlsDir = path.join(dataDir, 'native-lead-tls');
    fs.mkdirSync(tlsDir, { mode: 0o700 });
    const candidate = path.join(tlsDir, 'ab'.repeat(16));
    fs.mkdirSync(candidate, { mode: 0o700 });
    await nativeTls.ensureNativeLeadAuthority({ dataDir, candidate });
    for (const key of ['CTM_DATA_DIR', 'MEMDA_DATA_DIR', 'CTM_TEST_CHILD_DATA_DIR']) savedEnv[key] = process.env[key];
    process.env.CTM_DATA_DIR = dataDir;
    process.env.MEMDA_DATA_DIR = dataDir;
    // tests/env-guard.js honours this verbatim, so the child is pinned to the very directory the
    // authority was generated in rather than to a fresh authority-less one.
    process.env.CTM_TEST_CHILD_DATA_DIR = dataDir;
    ({ port } = pickAdjacentPorts());
    process.stderr.write = (chunk, ...rest) => {
      stderrText += chunk.toString();
      return origWrite.call(process.stderr, chunk, ...rest);
    };
    delete require.cache[require.resolve('../lib/oauth-proxy-supervisor')];
    supervisor = require('../lib/oauth-proxy-supervisor');
    // The admin channel is what this case calls; the Memda provider feed is not part of the contract.
    supervisor._internals._setRouteFetcherForTest(async () => []);
  });

  after(async () => {
    // stop() only signals the child. Register its exit barrier before signalling, then remove
    // its data only after it can no longer write its shutdown record (the ENOTEMPTY race).
    const child = supervisor && supervisor._internals._child;
    const childExit = child && child.exitCode === null && child.signalCode === null
      ? new Promise((resolve) => child.once('exit', resolve)) : null;
    try {
      if (supervisor) {
        const stopped = supervisor.stop();
        assert.equal(stopped.ok, true, `fixture stop failed: ${stopped.error || 'unknown'}`);
      }
      if (childExit) await childExit;
      if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
    } finally {
      // A failed stop must propagate without deleting files beneath a live writer.
      process.stderr.write = origWrite;
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('a record-less, secret-less start() retires the live holder before its successor answers', async (t) => {
    // 1. A real proxy of THIS checkout is holding the port (the state a crash left behind).
    const first = supervisor.start({ port, dataDir });
    assert.equal(first.ok, true);
    await waitFor(() => supervisor.waitForHealth({ port, timeoutMs: 500 }), { label: 'the holder proxy is healthy', intervalMs: 25 });
    const holderPid = supervisor._internals._child.pid;
    assert.equal(typeof holderPid, 'number', 'the first start() spawned a real child');
    t.after(async () => {
      // Defensive: the case asserts the holder is gone, so this is normally a no-op.
      if (processAlive(holderPid)) process.kill(holderPid, 'SIGTERM');
      try { await waitFor(() => !processAlive(holderPid), { timeoutMs: 10_000, label: `holder pid ${holderPid} exited` }); } catch { /* expected: already gone */ }
    });

    // 2. CTM reboots with no memory of it: module state forgotten, and BOTH files gone. This is exactly
    //    the boot that used to spawn a competitor over a healthy holder.
    supervisor._internals._resetForTest();
    supervisor._internals._setRouteFetcherForTest(async () => []);
    fs.rmSync(instanceRecord.instanceRecordPath(dataDir), { force: true });
    fs.rmSync(instanceRecord.adminSecretPath(dataDir), { force: true });

    // 3. start(): no record, no secret -> the LISTENER decides, and the unauthenticated holder is retired.
    const startedAt = Date.now();
    const second = supervisor.start({ port, dataDir });
    assert.equal(second.ok, true, 'start() succeeds');
    assert.equal(second.mode, 'adopting', 'the port holder has not answered yet -- this is not a spawn');
    assert.equal(second.pid, null, 'no pid is known until the port-holder probe answers');

    await waitFor(() => supervisor.waitForHealth({ port, timeoutMs: 500 }), { label: 'the successor proxy is healthy', intervalMs: 25 });
    const elapsedMs = Date.now() - startedAt;

    // 4. A NEW pid answers /_health, and the old one is gone.
    const successorPid = supervisor._internals._child.pid;
    assert.equal(typeof successorPid, 'number', 'the successor is a real child');
    assert.notEqual(successorPid, holderPid, 'a NEW pid answers /_health');
    assert.equal(processAlive(holderPid), false, `the unauthenticated holder ${holderPid} is gone`);
    assert.equal(supervisor._internals._mode, 'child');

    // 5. The successor's admin channel REALLY authenticates: a stale or absent secret would be a 401.
    const pushed = await supervisor.pushRoutesNow({ port });
    assert.deepEqual(pushed, { ok: true, count: 0 });

    // 6. The retire's own measured wait.
    const retiredLine = stderrText.split('\n').find((line) => line.includes(`retired holder pid=${holderPid} `));
    assert.ok(retiredLine, `expected a "retired holder pid=${holderPid}" line; stderr was:\n${stderrText}`);
    const waitedMs = Number(retiredLine.match(/waited_ms=(\d+)/)[1]);
    assert.ok(Number.isSafeInteger(waitedMs), `waited_ms must be a number in: ${retiredLine}`);
    // The recovery time is REPORTED, never asserted: the bound that matters is
    // its own 5 s exit wait, pinned by the unit cases with an injected clock.
    console.log(`retire-then-spawn recovered in ${elapsedMs} ms; ${retiredLine.trim()} (successor pid=${successorPid})`);
  });
});
