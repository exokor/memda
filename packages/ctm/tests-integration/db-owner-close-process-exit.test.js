'use strict';

// A real spawned CTM
// server, restarted via the same POST /api/restart/ctm path a human or restart-ctm.sh uses,
// while the DB-owner worker is wedged on a held write that outlives the close budget, must
// exit by SIGKILL (never a plain process.exit) and must ledger `db_close: 'timed_out'` in the
// clean-shutdown marker -- proving the "no exit() past a worker that didn't close clean"
// contract end to end, not just at the unit level. Same safe spawn pattern as
// tests-integration/restart-ledger-boot-and-diagnostics.test.js -- every port it binds is leased
// from this file's own broker reservation and the responder is proven to be this child, and it
// writes only into an isolated tmp data dir, never the primary (3456/3457).

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { waitFor } = require('../../../tools/wait-for');
const { pickPortNumber } = require('../tests/helpers/server-fixture');
const { testFetch } = require('../../../tools/test-http');

const ROOT = path.resolve(__dirname, '..');

let PORT;
let DATA_DIR;
let BASE_URL;
let serverProcess = null;
let serverLog = '';

// A boot that lost its port to a foreign binder is retried on FRESH leased ports; this bounds it.
const BOOT_ATTEMPTS = 3;

// A boot failure the fixture may retry on FRESH leased ports: the child lost the port (it exited
// before it served) or a foreign process is answering there. Anything else -- a genuine crash, a
// readiness timeout with the child alive -- is thrown as-is, so it is never masked by a retry (and
// never triples the file's time budget).
const RETRYABLE = Symbol('retryableBootFailure');
function bootFailure(message) {
  const err = new Error(message);
  err[RETRYABLE] = true;
  return err;
}

// One isolated child boot, resolved only once the responder PROVES it is this child.
//
// Two defects this closes:
//
//  (1) every port this child binds is now LEASED from this file's own broker reservation. The old
//      shape leased PORT and used unleased `PORT + 1` / `PORT + 2` for MEMDA_PORT / OAUTH_PROXY_PORT
//      -- numbers the broker never gave this file and may have given to a concurrent one.
//  (2) readiness is verified, not assumed. `waitFor(() => health.ok)` accepts ANY 2xx: a foreign CTM
//      on the port answers `/api/health` 200 just as ours does, so the very next request --
//      `POST /api/diagnostics/test/db-owner-wedge`, a route gated on `DEV_CTM_PORT` +
//      `CTM_TEST_DB_OWNER_WEDGE` -- 404s on that foreign server. That is the recorded failure exactly:
//      `404 !== 202`, 60 ms in, with `before()`'s health wait already satisfied. The manifest's
//      `ctm.pid` is the child's own pid, so the responder is now checked against it, and a child that
//      died before it served is reported with its log instead of being masked by a foreign 200.
//
// The child also carries CTM_EXIT_IF_ORPHANED (the same seam tests/helpers/server-fixture.js sets on
// every child it spawns): a test process killed before its after() would otherwise leave this child,
// and the ports it holds, alive for the rest of the run.
async function bootFixtureServer() {
  const ports = [await pickPortNumber(), await pickPortNumber(), await pickPortNumber()];
  const port = ports[0];
  const dataDir = path.join(os.tmpdir(), `ctm-db-owner-close-exit-${port}`);
  const baseUrl = `http://127.0.0.1:${port}`;
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  // This configured isolated server must skip first-run source-config seeding.
  fs.writeFileSync(path.join(dataDir, '.env'), '# Isolated DB-owner close fixture\n', { flag: 'wx' });
  serverLog = '';
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      CTM_PORT: String(ports[0]),
      MEMDA_PORT: String(ports[1]),
      OAUTH_PROXY_PORT: String(ports[2]),
      CTM_DATA_DIR: dataDir,
      CTM_TEST_CHILD_DATA_DIR: dataDir,
      MEMDA_DATA_DIR: dataDir,
      CTM_RESTART_LEDGER_PATH: path.join(dataDir, 'restart-ledger.jsonl'),
      // Same isolation rationale as CTM_RESTART_LEDGER_PATH above -- pin the marker to THIS
      // server's own dataDir explicitly rather than relying on getDataDir()'s CTM_DATA_DIR
      // resolution, so a concurrently-run sibling test file can never race this one onto a
      // shared path.
      CTM_CLEAN_SHUTDOWN_MARKER_PATH: path.join(dataDir, 'clean-shutdown.marker'),
      CTM_HOST: '127.0.0.1',
      CTM_TLS_CERT: '',
      CTM_TLS_KEY: '',
      CTM_INSTANCE_TAG: `db-owner-close-exit-${port}`,
      CTM_SKIP_DOTENV: '1',
      CTM_MANAGED_BY_LAUNCHD: '0',
      CTM_DEV_INSTANCE: '1',
      MEMDA_DISABLED: '1',
      MEMDA_SUPERVISOR_DISABLED: '1',
      CTM_DISABLE_UPDATE_CHECKS: '1',
      // Gates apiDiagnosticsTestDbOwnerWedge (server.js) -- the SAME test-only injection
      // path tests-integration/db-owner-worker-client.test.js and r3-worker-wedge.test.js
      // already use to hold a real write on the DB-owner worker; no new gate needed.
      DEV_CTM_PORT: '1',
      CTM_TEST_DB_OWNER_WEDGE: '1',
      // testHoldWriteLock is dispatched via requestClass:'bulk' (server.js's wedge route),
      // whose op-dispatch deadline (lib/db-owner-op-deadline.js) defaults to 10s -- an
      // isolation-recycle at that deadline would replace the wedged worker with a fresh, idle
      // one before this test's own restart-triggered close() ever observes it as stuck,
      // turning `timed_out` into a false `clean`. Raise the ceiling (existing, documented env
      // var; not a new flag) for this isolated instance only so the held write can safely
      // outlive the checkpoint + close budgets below without racing its own dispatch deadline.
      CTM_DB_OWNER_BULK_DEADLINE_MS: '120000',
      // This child is spawned directly, not through the fixture, so it must reap itself
      // within ~2 s of losing its parent (server.js's CTM_EXIT_IF_ORPHANED guard) -- otherwise a
      // test process killed before its after() leaks the child AND its leased ports into the rest
      // of the run, where the broker can re-grant them to a later file.
      CTM_EXIT_IF_ORPHANED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (chunk) => { serverLog += chunk.toString(); });
  proc.stderr.on('data', (chunk) => { serverLog += chunk.toString(); });
  let exit = null;
  proc.once('exit', (code, signal) => { exit = { code, signal }; });
  try {
    await waitFor(async () => {
      // A child that is already gone must end the wait at once: readiness only reads our own
      // listener, and a dead one leaves the poll spinning to the deadline pointing at nothing.
      if (exit) throw bootFailure(`fixture child exited before it served (code=${exit.code} signal=${exit.signal})`);
      try { return (await testFetch(`${baseUrl}/api/health`)).ok; }
      catch { return false; /* expected: connection refused until the child binds */ }
    }, { intervalMs: 100, label: `${baseUrl}/api/health` });
    // The responder must be OUR child, not a foreign CTM that answers the generic health 200.
    const manifest = await (await testFetch(`${baseUrl}/api/instance/manifest`)).json();
    const responderPid = manifest && manifest.ctm ? manifest.ctm.pid : null;
    if (responderPid !== proc.pid) {
      throw bootFailure(`fixture responder is not our child: manifest ctm.pid=${responderPid}, ours=${proc.pid}`);
    }
  } catch (err) {
    err.message += `\n${serverLog.slice(-4000)}`;
    try { proc.kill('SIGKILL'); } catch { /* expected: already gone */ }
    fs.rmSync(dataDir, { recursive: true, force: true });
    throw err;
  }
  return { proc, port, dataDir, baseUrl };
}

before(async () => {
  let lastError = null;
  for (let attempt = 1; attempt <= BOOT_ATTEMPTS; attempt += 1) {
    try {
      const boot = await bootFixtureServer();
      serverProcess = boot.proc;
      PORT = boot.port;
      DATA_DIR = boot.dataDir;
      BASE_URL = boot.baseUrl;
      return;
    } catch (err) {
      lastError = err;
      // Only a port-lifecycle failure is retried (on FRESH leased ports, so it can never be the
      // same collision twice); anything else is the answer.
      if (!(err && err[RETRYABLE] === true)) throw err;
    }
  }
  throw lastError;
});

after(async () => {
  if (serverProcess && serverProcess.exitCode == null && serverProcess.signalCode == null) {
    try { serverProcess.kill('SIGKILL'); } catch { /* expected: already gone */ }
  }
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test('a restart with a wedged DB-owner worker exits by SIGKILL and ledgers db_close: timed_out', async () => {
  // Longer than _closeDbForProcessExit's default 5000ms close budget -- the close() call
  // inside the restart teardown must time out against this hold. Generous margin (well past
  // the checkpoint + close-db-workers timeouts combined) so host CPU contention -- the
  // checkpoint step alone has been observed to run several seconds over its own configured
  // budget under a loaded shared host, and the DB-owner worker can spend a while draining
  // deferred boot repairs before this op even starts running -- can never let the hold finish
  // (or hit the raised CTM_DB_OWNER_BULK_DEADLINE_MS above) before close() gets to it.
  const wedgeResponse = await testFetch(`${BASE_URL}/api/diagnostics/test/db-owner-wedge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ durationMs: 60_000 }),
  });
  assert.equal(wedgeResponse.status, 202);

  // Poll for the op to actually become the worker's observed head op (rather than a fixed
  // sleep) -- deferred boot repairs queued ahead of it can otherwise delay dispatch by a
  // variable amount under host load, and firing the restart too early would just restart a
  // still-idle worker.
  await waitFor(async () => {
    try {
      const status = await (await testFetch(`${BASE_URL}/api/diagnostics/db-owner`)).json();
      return status?.worker?.workerActive === 'testHoldWriteLock';
    } catch { return false; /* expected: keep polling until the deadline */ }
  }, { intervalMs: 100, label: 'testHoldWriteLock to become the db-owner worker head op' });

  // The exit listener is attached BEFORE the restart is requested, so an exit that lands while
  // the restart response is still in flight cannot be missed.
  let exitCode = null;
  let exitSignal = null;
  let exited = false;
  serverProcess.once('exit', (code, signal) => { exitCode = code; exitSignal = signal; exited = true; });

  const restartResponse = await testFetch(`${BASE_URL}/api/restart/ctm?force=true&reason=db-owner-close-exit-test`, {
    method: 'POST',
    headers: { 'X-CTM-Restart-Requester': 'integration pid=1 tty=none session=fixture' },
  });
  assert.equal(restartResponse.status, 200);

  await waitFor(() => exited, {
    intervalMs: 100,
    label: `restart child did not exit; log:\n${serverLog.slice(-4000)}`,
  });

  assert.equal(exitCode, null, `an unclean close must exit by signal, not a numeric exit code; log:\n${serverLog.slice(-4000)}`);
  assert.equal(exitSignal, 'SIGKILL', `an unclean close must SIGKILL, never a plain exit(); log:\n${serverLog.slice(-4000)}`);
  assert.doesNotMatch(serverLog, /\bTerminated: worker\b/, 'no worker.terminate() call should ever run on the close path');
  assert.doesNotMatch(serverLog, /\[setup\] First-run setup complete/, 'an isolated configured server must not seed source config');
  assert.equal(fs.readFileSync(path.join(DATA_DIR, '.env'), 'utf8'), '# Isolated DB-owner close fixture\n');

  const markerPath = path.join(DATA_DIR, 'clean-shutdown.marker');
  const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  assert.equal(marker.reason, 'api-restart');
  assert.equal(marker.db_close, 'timed_out');

  serverProcess = null;
});
