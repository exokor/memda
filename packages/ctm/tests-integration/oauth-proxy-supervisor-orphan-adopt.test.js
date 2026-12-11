'use strict';

// OAuth-proxy orphan adoption.
//
// A CTM boot with `oauth-proxy/instance.json` missing while a HEALTHY proxy of this very checkout
// still held its loopback port: with no record there was nothing to adopt, so `start()` spawned a
// competitor; the fresh child overwrote the live proxy's `admin-secret` BEFORE it existed, died on
// EADDRINUSE, and was retried in a tight loop. Every `memda_delegate_implementation` then answered
// "oauth-proxy is not running (no admin secret)" while the proxy kept serving.
//
// The fix makes the LISTENER the adoption authority: probe /_health, ps-prove the pid is THIS
// checkout's oauth-proxy.js, rebuild the record, and run the existing `_finishAdoption`. Only an empty
// port reaches `_spawnFresh`. These cases run REAL `oauth-proxy.js` children on leased ports.
//
// INTEGRATION TIER: it spawns real children (and a plain-node foreign holder). Every child is
// killed in its own teardown.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { pickPortNumber } = require('../tests/helpers/server-fixture');
const { waitFor } = require('../../../tools/wait-for');
const instanceRecord = require('../lib/model-proxy/proxy-instance-record');

// A pid no host hands out: naming it can never signal a live process (the real `ps` reports it gone).
const FAKE_FOREIGN_PID = 0x7ffffffe;

function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err && err.code === 'EPERM'; }
}

function readProxyLog(dataDir) {
  try { return fs.readFileSync(instanceRecord.proxyLogPath(dataDir), 'utf8'); } catch { return ''; }
}

/** A bind probe: true when loopback `port` can be bound and released right now. */
function bindsLoopback(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/**
 * A port that PROVABLY binds right now.
 *
 * `pickPortNumber()`'s FIRST call in this process returns this file's `CTM_TEST_RESERVED_PORTS` lease
 * number with NO bind probe (`tests/helpers/server-fixture.js` pickPort(), first tier). That is right for
 * startServer(), which waits out a transient incumbent (tests-integration/server-fixture.test.js),
 * but this file hands the number to `supervisor.start({ port })`, whose fresh child dies EADDRINUSE (or,
 * when the stranger answers on the port, the holder probe finds a non-adoptable pid and no child is ever
 * recorded). That failure mode hangs the run until the file's own ceiling kills it anonymously. So this file
 * probes each candidate itself and keeps only one that really binds. Nothing is bound when the number is
 * returned (the same contract pickPort() itself has): the supervisor's child binds it a moment later.
 */
async function pickFreePort() {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const port = await pickPortNumber();
    if (await bindsLoopback(port)) return port;
  }
  throw new Error("pickFreePort: no bindable loopback port remains in this file's reserved block");
}

/**
 * A plain node HTTP server whose SCRIPT PATH is under a tmp dir but whose file name is `oauth-proxy.js`, so
 * a name-only check says "proxy" while this checkout's absolute path check says "not ours".
 */
const FOREIGN_HOLDER_SOURCE = [
  "'use strict';",
  "const http = require('node:http');",
  'const port = Number(process.argv[2]);',
  'const server = http.createServer((req, res) => {',
  "  if (req.url === '/_health') {",
  "    res.writeHead(200, { 'content-type': 'application/json' });",
  "    res.end(JSON.stringify({ pid: process.pid, generation: 1, protocol: 'proxy-v1', floor_version: 0 }));",
  '    return;',
  '  }',
  "  res.writeHead(404, { 'content-type': 'application/json' });",
  "  res.end('{}');",
  '});',
  "server.listen(port, '127.0.0.1', () => process.stdout.write('ready\\n'));",
].join('\n');

describe('the port holder is the adoption authority when the record is gone', () => {
  // Each case owns its own copy of the supervisor module (its child handle, admin secret and lead
  // registry are per-instance module state), its own mkdtemp data dir and its own probed-free port.
  function freshSupervisor(t) {
    delete require.cache[require.resolve('../lib/oauth-proxy-supervisor')];
    const instance = require('../lib/oauth-proxy-supervisor');
    // Never a real Memda feed, and never a real 10 s probe cadence inside a case.
    instance._internals._setRouteFetcherForTest(async () => []);
    instance._internals._setLivenessProbeMsForTest(3_600_000);
    t.after(() => {
      try { instance.stop(); } catch { /* expected: already stopped */ }
      // Anything the module still owns is killed by stop(); a reaped-or-adopted pid is already gone.
    });
    return instance;
  }

  // The env guard honours CTM_TEST_CHILD_DATA_DIR verbatim, so the child resolves exactly the directory
  // this case prepared (the record and the secret live under it).
  function pinChildDataDir(t, dataDir) {
    const saved = process.env.CTM_TEST_CHILD_DATA_DIR;
    process.env.CTM_TEST_CHILD_DATA_DIR = dataDir;
    t.after(() => {
      if (saved === undefined) delete process.env.CTM_TEST_CHILD_DATA_DIR;
      else process.env.CTM_TEST_CHILD_DATA_DIR = saved;
    });
  }

  function childDataDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-proxy-orphan-'));
    fs.chmodSync(dir, 0o700);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  function captureStderr(t) {
    const lines = [];
    t.mock.method(process.stderr, 'write', (chunk) => { lines.push(String(chunk)); return true; });
    return lines;
  }

  const spawnedLines = (lines) => lines.filter((line) => line.includes('spawned proxy pid='));

  /** Start a REAL proxy through the supervisor and wait for it to answer /_health. */
  async function startRealHolder(supervisor, port, dataDir) {
    const started = supervisor.start({ port, dataDir });
    assert.equal(started.ok, true, JSON.stringify(started));
    // A start with no adoptable record asks the LISTENER first and returns BEFORE the
    // decision, so the synchronous return is 'adopting' and names no pid. `_adoptionPromise` settles when
    // it is decided -- an empty port reaches the fresh spawn, which is this helper's case.
    assert.equal(started.mode, 'adopting');
    assert.equal(started.pid, null);
    await supervisor._internals._adoptionPromise;
    await waitFor(() => supervisor.waitForHealth({ port, timeoutMs: 250 }), { label: 'the holder proxy is healthy', intervalMs: 25 });
    const holderPid = supervisor._internals._child && supervisor._internals._child.pid;
    assert.ok(Number.isSafeInteger(holderPid) && holderPid > 0, `holder pid: ${holderPid}`);
    return holderPid;
  }

  function startForeignHolder(t, port) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-proxy-foreign-'));
    const script = path.join(dir, 'oauth-proxy.js');
    fs.writeFileSync(script, FOREIGN_HOLDER_SOURCE);
    const child = spawn(process.execPath, [script, String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { try { child.kill('SIGKILL'); } catch { /* expected: already gone */ } });
    let err = '';
    child.stderr.on('data', (chunk) => { err += chunk; });
    const ready = new Promise((resolve, reject) => {
      child.stdout.once('data', () => resolve());
      child.on('exit', (code) => reject(new Error(`foreign holder exited code=${code}: ${err.slice(0, 300)}`)));
    });
    ready.catch(() => { /* expected: reported by the case's own await */ });
    return { pid: child.pid, ready, script };
  }

  function answersHealth(port) {
    return fetch(`http://127.0.0.1:${port}/_health`).then((resp) => resp.json()).then((body) => body && body.pid).catch(() => null);
  }

  // ── The orphan is adopted, and _spawnFresh is never reached ──────────────────────────────────

  it('with no record and a valid secret, start() probes the port holder and adopts it in place', async (t) => {
    const dataDir = childDataDir(t);
    captureStderr(t);
    pinChildDataDir(t, dataDir);
    const supervisor = freshSupervisor(t);
    const port = await pickFreePort();
    const holderPid = await startRealHolder(supervisor, port, dataDir);

    // A dead-but-remembered foreign holder: the poll records it, so the case can prove the adoption clears it.
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ pid: FAKE_FOREIGN_PID }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    supervisor._internals._setOwnedIdentityForTest({ mode: 'child', pid: holderPid, port });
    await waitFor(async () => (await supervisor.waitForHealth({ port, timeoutMs: 300 })) === false
      && supervisor._internals._lastForeignHealthPid === FAKE_FOREIGN_PID, { label: 'a foreign answer is not ours' });
    assert.equal(supervisor._internals._lastForeignHealthPid, FAKE_FOREIGN_PID);
    globalThis.fetch = realFetch;
    // The CTM that saw that answer owns nothing now; the PROXY is untouched.
    supervisor._internals._setOwnedIdentityForTest(null);

    // The record is gone, and the proxy is very much alive.
    instanceRecord.unlinkInstanceRecord({ dataDir });
    assert.equal(instanceRecord.readInstanceRecord({ dataDir }), null);
    assert.equal(processAlive(holderPid), true);

    const res = supervisor.start({ port, dataDir });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'adopting', 'a record-less start is decided asynchronously');
    assert.equal(res.pid, null);
    await supervisor._internals._adoptionPromise;

    assert.equal(supervisor._internals._mode, 'adopted');
    assert.equal(supervisor._internals._child, null, '_spawnFresh was never reached');
    assert.deepEqual(
      { pid: supervisor._internals._adopted.pid, generation: supervisor._internals._adopted.generation, decision: supervisor._internals._adopted.decision },
      { pid: holderPid, generation: 1, decision: 'compatible' },
    );
    const status = await supervisor.status({ port });
    assert.equal(status.mode, 'adopted');
    assert.equal(status.pid, holderPid, 'the listener itself is the adopted identity');
    // A proxy of ours owns the port now, so the foreign holder is no longer the explanation.
    assert.equal(supervisor._internals._lastForeignHealthPid, null);
  });

  // ── A holder whose secret does not authenticate takes the EXISTING reject path ──────────────

  it('an unauthenticated holder is SIGTERMed by the existing reject path, then exactly one spawn', async (t) => {
    const dataDir = childDataDir(t);
    const stderr = captureStderr(t);
    pinChildDataDir(t, dataDir);
    const supervisor = freshSupervisor(t);
    const port = await pickFreePort();
    const holderPid = await startRealHolder(supervisor, port, dataDir);
    // The second act: the secret on disk is no longer the one the live holder authenticates with.
    instanceRecord.writeAdminSecret({ dataDir, secret: 'f'.repeat(64) });
    instanceRecord.unlinkInstanceRecord({ dataDir });
    // A foreign holder left over from an earlier poll: the ONE spawn below must clear it.
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ pid: FAKE_FOREIGN_PID }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    supervisor._internals._setOwnedIdentityForTest({ mode: 'child', pid: holderPid, port });
    await waitFor(async () => (await supervisor.waitForHealth({ port, timeoutMs: 300 })) === false
      && supervisor._internals._lastForeignHealthPid === FAKE_FOREIGN_PID, { label: 'a foreign answer is not ours' });
    assert.equal(supervisor._internals._lastForeignHealthPid, FAKE_FOREIGN_PID);
    globalThis.fetch = realFetch;
    supervisor._internals._setOwnedIdentityForTest(null);
    const spawnsBefore = spawnedLines(stderr).length;

    const res = supervisor.start({ port, dataDir });
    assert.equal(res.mode, 'adopting');
    await supervisor._internals._adoptionPromise;

    await waitFor(() => !processAlive(holderPid), { label: `the rejected holder pid ${holderPid} was signalled`, intervalMs: 25 });
    assert.equal(spawnedLines(stderr).length, spawnsBefore + 1, 'exactly one competitor was spawned');
    assert.equal(supervisor._internals._mode, 'child');
    assert.notEqual(supervisor._internals._child.pid, holderPid);
    assert.equal(supervisor._internals._lastForeignHealthPid, null, 'the spawn that took the port cleared the stale holder');
    await waitFor(() => supervisor.waitForHealth({ port, timeoutMs: 500 }), { label: 'the one spawn took the freed port' });
  });

  // ── An empty port still spawns, and does so immediately ─────────────────────────────────────

  it('an empty port is the one thing that reaches the fresh spawn, with no probe delay', async (t) => {
    const dataDir = childDataDir(t);
    const stderr = captureStderr(t);
    pinChildDataDir(t, dataDir);
    const supervisor = freshSupervisor(t);
    const port = await pickFreePort(); // probed free: nothing listening
    // The precondition: a secret left behind by an earlier proxy, no record.
    instanceRecord.writeAdminSecret({ dataDir, secret: 'a'.repeat(64) });

    const res = supervisor.start({ port, dataDir });
    assert.equal(res.mode, 'adopting');
    assert.equal(res.pid, null);
    await supervisor._internals._adoptionPromise;

    assert.equal(supervisor._internals._mode, 'child', 'nothing was there, so the spawn ran');
    assert.ok(Number.isSafeInteger(supervisor._internals._child.pid));
    assert.deepEqual(stderr.filter((line) => /reason=health_timeout/.test(line)), [], 'a refused probe decides at once: no timeout path');
    await waitFor(() => supervisor.waitForHealth({ port, timeoutMs: 500 }), { label: 'the proxy is healthy' });
    assert.deepEqual(stderr.filter((line) => line.includes('port holder not adoptable')), [], 'a free port names nobody');
  });

  // ── A foreign checkout's holder is named, never signalled, and the spawn proceeds ───────────

  it("a foreign checkout's holder is reported once and never signalled", async (t) => {
    const dataDir = childDataDir(t);
    const stderr = captureStderr(t);
    pinChildDataDir(t, dataDir);
    const supervisor = freshSupervisor(t);
    const port = await pickFreePort();
    const holder = startForeignHolder(t, port);
    await holder.ready;
    assert.equal(await answersHealth(port), holder.pid, 'precondition: the foreign holder answers /_health');
    instanceRecord.writeAdminSecret({ dataDir, secret: 'b'.repeat(64) });

    const res = supervisor.start({ port, dataDir });
    assert.equal(res.mode, 'adopting');
    await supervisor._internals._adoptionPromise;

    assert.deepEqual(
      stderr.filter((line) => line.includes('port holder not adoptable')).map((line) => line.trim()),
      [`[oauth-proxy-supervisor] port holder not adoptable pid=${holder.pid} reason=not_checkout_proxy`],
    );
    assert.equal(processAlive(holder.pid), true, 'the foreign holder is never signalled');
    assert.equal(await answersHealth(port), holder.pid, 'and it is still serving its port');
    // The spawn still happens (today's behaviour, governed by the back-off) -- what changed is
    // that it is no longer the FIRST move, and it can no longer be triggered while a holder of OURS lives.
    assert.equal(spawnedLines(stderr).length, 1);
    assert.notEqual(supervisor._internals._child.pid, holder.pid);
  });

  // ── Regression -- an adoptable holder keeps its credential byte-for-byte ───────────────

  it("an adoptable holder's admin-secret is byte-identical before and after start()", async (t) => {
    const dataDir = childDataDir(t);
    captureStderr(t);
    pinChildDataDir(t, dataDir);
    const supervisor = freshSupervisor(t);
    const port = await pickFreePort();
    const holderPid = await startRealHolder(supervisor, port, dataDir);
    const before = fs.readFileSync(instanceRecord.adminSecretPath(dataDir), 'utf8');
    instanceRecord.unlinkInstanceRecord({ dataDir });
    supervisor._internals._resetForTest();

    supervisor.start({ port, dataDir });
    await supervisor._internals._adoptionPromise;

    assert.equal(supervisor._internals._mode, 'adopted');
    assert.equal((await supervisor.status({ port })).pid, holderPid);
    assert.equal(
      fs.readFileSync(instanceRecord.adminSecretPath(dataDir), 'utf8'), before,
      'the live holder\'s credential was not overwritten by a spawn',
    );
  });

  // ── The meta-test: the incident, replayed end to end ───────────────────────────────────────────────

  it('meta: the incident replayed -- the orphan is adopted and no EADDRINUSE child is ever spawned', async (t) => {
    const dataDir = childDataDir(t);
    const stderr = captureStderr(t);
    pinChildDataDir(t, dataDir);
    const supervisor = freshSupervisor(t);
    const port = await pickFreePort();
    const holderPid = await startRealHolder(supervisor, port, dataDir);
    assert.equal(spawnedLines(stderr).length, 1);

    // The record disappears under a live proxy (what removed it is an open question; the adoption path makes it answerable).
    instanceRecord.unlinkInstanceRecord({ dataDir });
    // The CTM restarts: module state is cold, the orphan process is not.
    supervisor._internals._resetForTest();

    const again = supervisor.start({ port, dataDir });
    assert.equal(again.mode, 'adopting');
    await supervisor._internals._adoptionPromise;

    assert.equal(supervisor._internals._mode, 'adopted');
    assert.equal((await supervisor.status({ port })).pid, holderPid, 'the ORIGINAL pid is the proxy again');
    assert.equal(instanceRecord.readInstanceRecord({ dataDir }).pid, holderPid, 'the record was rebuilt from the listener');
    // No competitor was ever spawned into the held port, so there is no 26-line EADDRINUSE series.
    assert.equal(spawnedLines(stderr).length, 1, 'exactly one spawn -- the original one');
    assert.equal(readProxyLog(dataDir).includes('EADDRINUSE'), false, readProxyLog(dataDir).slice(-800));
  });
});
