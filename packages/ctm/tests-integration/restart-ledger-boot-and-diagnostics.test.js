'use strict';

// A real boot on a fresh
// (marker-less) data dir must log `[boot] build=... prev=unclean` and ledger a
// method=launchd-respawn entry, and GET /api/diagnostics/restarts must list ledger entries
// through the router seam. Same safe spawn pattern as tests-integration/server-boot-smoke.test.js
// -- an isolated random port + isolated tmp data dir, never the primary.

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

// Real OS-assigned ephemeral port (H-3: never Math.random() -- it collides
// under concurrent test-file execution). This test needs the SAME port across
// two boots (restart scenario), so it leases its own port once up front via
// the shared helper's pickPortNumber() rather than a local probe-then-close.
// startServer() DOES support pinning a caller-leased port across two
// lifetimes via `port: reusePort` -- this file spawns server.js directly for
// its custom env/args, not because pinning is unsupported.
function pickEphemeralPort() {
  return pickPortNumber();
}

let PORT;
let DATA_DIR;
let BASE_URL;
let serverProcess = null;
let serverLog = '';

async function startServer({ preserveData = false } = {}) {
  if (!preserveData) fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // Keep each configured test boot out of source-tree first-run setup.
  const fixtureEnv = path.join(DATA_DIR, '.env');
  if (!fs.existsSync(fixtureEnv)) {
    fs.writeFileSync(fixtureEnv, '# Isolated restart-ledger fixture\n', { flag: 'wx' });
  }
  serverLog = '';
  serverProcess = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      CTM_PORT: String(PORT),
      MEMDA_PORT: String(PORT + 1),
      CTM_DATA_DIR: DATA_DIR,
      CTM_TEST_CHILD_DATA_DIR: DATA_DIR,
      MEMDA_DATA_DIR: DATA_DIR,
      // This test asserts an EXACT ledger entry count. run-test-suite.js sets
      // CTM_RESTART_LEDGER_PATH to ONE shared per-run path for every concurrently
      // spawned child process (same rationale as CTM_PARK_JOURNAL_PATH) -- fine for
      // "never leak into the real ~/.memda", but wrong for a test that counts entries,
      // since another concurrently-spawned server's boot would append to the same
      // file. Override it to a path scoped to THIS server's own isolated DATA_DIR.
      CTM_RESTART_LEDGER_PATH: path.join(DATA_DIR, 'restart-ledger.jsonl'),
      // Pin the clean-shutdown marker to THIS server's own DATA_DIR -- the
      // path cleanShutdownMarkerPath() would resolve anyway (CTM_DATA_DIR above), but
      // pinned explicitly so a stray CTM_CLEAN_SHUTDOWN_MARKER_PATH in the parent env
      // can never point the marker at a shared path. Same rationale as the sibling
      // tests-integration/db-owner-close-process-exit.test.js.
      CTM_CLEAN_SHUTDOWN_MARKER_PATH: path.join(DATA_DIR, 'clean-shutdown.marker'),
      CTM_HOST: '127.0.0.1',
      CTM_TLS_CERT: '',
      CTM_TLS_KEY: '',
      CTM_INSTANCE_TAG: `restart-ledger-boot-${PORT}`,
      CTM_SKIP_DOTENV: '1',
      CTM_MANAGED_BY_LAUNCHD: '0',
      CTM_DEV_INSTANCE: '1',
      MEMDA_DISABLED: '1',
      MEMDA_SUPERVISOR_DISABLED: '1',
      CTM_DISABLE_UPDATE_CHECKS: '1',
      OAUTH_PROXY_PORT: String(PORT + 2),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProcess.stdout.on('data', (chunk) => { serverLog += chunk.toString(); });
  serverProcess.stderr.on('data', (chunk) => { serverLog += chunk.toString(); });
  // A server that exits during startup is a terminal event: both waits below fail fast on it
  // instead of running to the hang guard.
  const startup = new AbortController();
  serverProcess.once('exit', (code, signal) => startup.abort(new Error(`server exited during startup code=${code} signal=${signal}`)));
  try {
    // waitFor() (tools/wait-for.js) propagates a predicate rejection immediately
    // instead of retrying, so a connection-refused while the server is still
    // starting must be swallowed to "not yet ready" rather than thrown.
    await waitFor(async () => {
      try {
        return (await testFetch(`${BASE_URL}/api/health`)).ok;
      } catch {
        return false; /* expected: keep polling until the deadline */
      }
    }, {
      intervalMs: 100,
      label: `${BASE_URL}/api/health`,
      signal: startup.signal,
    });
    // The [boot] line prints synchronously during _runBootSequence, which fires once the
    // listeners are up -- health-check readiness already implies it has run, but the stdout
    // pipe may not have flushed the buffered chunk into serverLog yet.
    await waitFor(() => /\[boot\] build=/.test(serverLog), {
      intervalMs: 100,
      label: 'boot log line',
      signal: startup.signal,
    });
  } catch (err) {
    err.message += `\n${serverLog.slice(-4000)}`;
    throw err;
  }
}

async function stopServer() {
  if (!serverProcess) return;
  serverProcess.kill('SIGTERM');
  let exited = serverProcess.exitCode != null;
  if (!exited) {
    serverProcess.once('exit', () => { exited = true; });
    try {
      // Ends on the exit event; only a server that ignores SIGTERM reaches the hang guard.
      await waitFor(() => exited, { intervalMs: 50, label: 'server process exit' });
    } catch { /* expected: not exited within the hang guard -- SIGKILL below */ }
  }
  if (serverProcess.exitCode == null) serverProcess.kill('SIGKILL');
  serverProcess = null;
}

// Every boot ALSO appends ONE attribution row recording the sha it
// booted (`reason: 'boot_validated_check'`) -- see lib/restart-ledger.js recordBootValidatedCheck(),
// called fire-and-forget from server/parts/60-run-boot.js after the listeners are up. The guard is
// gone, but this row survives as pure observability (it carries the read-only validated/ahead-of-V
// verdict). It is NOT the unclean-boot entry this file counts: it exists for a boot whose shutdown
// marker carried no request-time verdict. Filter it out so each assertion stays about the
// marker-less-boot entry it names, and stays robust to the row's fire-and-forget timing.
function uncleanBootRespawnEntries(entries) {
  return entries.filter((e) => e.method === 'launchd-respawn' && e.reason !== 'boot_validated_check');
}

before(async () => {
  PORT = await pickEphemeralPort();
  DATA_DIR = path.join(os.tmpdir(), `ctm-restart-ledger-boot-${PORT}`);
  BASE_URL = `http://127.0.0.1:${PORT}`;
  await startServer();
});

after(async () => {
  await stopServer();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test('a boot with no clean-shutdown marker logs prev=unclean and ledgers a launchd-respawn entry', async () => {
  assert.doesNotMatch(serverLog, /\[setup\] First-run setup complete/, 'an isolated configured server must not seed source config');
  assert.equal(fs.readFileSync(path.join(DATA_DIR, '.env'), 'utf8'), '# Isolated restart-ledger fixture\n');
  assert.match(serverLog, /\[boot\] build=\S+ node=\S+ prev=unclean/, `boot log:\n${serverLog.slice(-2000)}`);

  const res = await testFetch(`${BASE_URL}/api/diagnostics/restarts?limit=10`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.ok(Array.isArray(body.entries));
  const respawnEntries = uncleanBootRespawnEntries(body.entries);
  assert.equal(respawnEntries.length, 1, `expected exactly one launchd-respawn entry: ${JSON.stringify(body.entries)}`);
  assert.match(respawnEntries[0].reason, /no clean-shutdown marker/);
});

test('one restart receipt spans request, quiesce, old exit, new process, and listener readiness', async () => {
  // Wait for the boot-time restart gate to CLEAR before requesting the restart. `S._restoreInProgress`
  // is true from module init until boot restore completes, and the guard reports it as a blocker
  // (server/parts/52-restart-guard.js:102 pushes `{ id: 'boot-restore', kind: 'restore_in_progress' }`),
  // so a POST made too early is refused with 409 `restore_in_progress` -- never a 200, and never a
  // startup failure. Neither wait in startServer() implies restore finished: /api/health is up and the
  // `[boot] build=` line prints before restore does. The read-only gate is the one signal for it
  // (52-restart-guard.js#apiInstanceUpdateGate: `ok:true` / `gate:'clear'` when nothing blocks, and
  // 409 + `reason:'restore_in_progress'` while it does), so poll THAT instead of racing the boot.
  // A nightly-run failure this fixes: a `409 !== 200` at this file's poll, in well under a second.
  await waitFor(async () => {
    try {
      const gate = await testFetch(`${BASE_URL}/api/instance/update-gate`);
      return (await gate.json()).ok === true;
    } catch {
      return false; /* expected: keep polling until the gate clears */
    }
  }, { intervalMs: 100, label: 'restart gate clear (boot restore done)' });

  const oldProcess = serverProcess;
  const oldPid = oldProcess.pid;
  const response = await testFetch(`${BASE_URL}/api/restart/ctm?reason=receipt-integration`, {
    method: 'POST',
    headers: { 'X-CTM-Restart-Requester': 'integration pid=1 tty=none session=fixture' },
  });
  assert.equal(response.status, 200);
  const accepted = await response.json();
  assert.match(accepted.restart_id, /^restart-/);
  assert.match(accepted.receipt_url, /restart_id=/);

  let oldExitCode;
  let oldExited = false;
  oldProcess.once('exit', (code) => { oldExitCode = code; oldExited = true; });
  await waitFor(() => oldExited, { intervalMs: 100, label: 'old CTM process did not exit' });
  const exitCode = oldExitCode;
  assert.equal(exitCode, 42, `restart child exited unexpectedly; log:\n${serverLog.slice(-8000)}`);
  serverProcess = null;

  await startServer({ preserveData: true });
  const diagnosticsResponse = await testFetch(
    `${BASE_URL}/api/diagnostics/restarts?limit=20&restart_id=${encodeURIComponent(accepted.restart_id)}`,
  );
  assert.equal(diagnosticsResponse.status, 200);
  const diagnostics = await diagnosticsResponse.json();
  assert.equal(diagnostics.receiptCount, 1);
  const [receipt] = diagnostics.receipts;
  assert.equal(receipt.verdict, 'restarted');
  assert.equal(receipt.oldProcess.pid, oldPid);
  assert.equal(receipt.oldProcess.exitCause, 'exit-42');
  assert.notEqual(receipt.newProcess.pid, oldPid);
  assert.equal(receipt.readiness.ok, true);
  assert.equal(receipt.readiness.source, 'ctm-listener');
  assert.match(receipt.quiesce.checkpoint.mode, /^(?:primary|fallback)$/);
  assert.match(receipt.quiesce.checkpoint.reason, /^(?:ok|error|timeout)$/);
  assert.equal(receipt.rollback.verdict, 'not_required');
  assert.deepEqual(receipt.stages.map((stage) => stage.stage), [
    'requested', 'quiesced', 'old_process_exiting', 'new_process_started', 'ready',
  ]);
  assert.match(receipt.trace.traceId, /^[0-9a-f]{32}$/);
  assert.doesNotMatch(serverLog, /launchctl (?:kickstart|start)/);
});

// --- a graceful SIGTERM stop is a clean exit --------------------------------
// RUN ORDER MATTERS: this test stops the server the previous test left running
// (on the SAME DATA_DIR) with a plain SIGTERM, exactly what systemd/launchd does,
// then reads the marker BEFORE any next boot can consume it. The test after this
// one boots again to prove the boot line + ledger read it as clean.
const MARKER_PATH = () => path.join(DATA_DIR, 'clean-shutdown.marker');

test('a graceful SIGTERM stop exits 0 and writes the clean-shutdown marker', async () => {
  const stopping = serverProcess;
  const stoppedPid = stopping.pid;
  let exitCode = null;
  let exitSignal = null;
  stopping.once('exit', (code, signal) => { exitCode = code; exitSignal = signal; });

  await stopServer();

  assert.equal(exitCode, 0, `SIGTERM stop must exit 0 (not a signal kill); log:\n${serverLog.slice(-4000)}`);
  assert.equal(exitSignal, null);

  const markerPath = MARKER_PATH();
  assert.ok(fs.existsSync(markerPath), `expected a clean-shutdown marker at ${markerPath}; log:\n${serverLog.slice(-4000)}`);
  const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  assert.equal(marker.exitCode, 0);
  assert.equal(marker.reason, 'shutdown:SIGTERM');
  assert.equal(marker.db_close, 'clean');
  assert.equal(marker.oldPid, stoppedPid);
  // No restart was requested on this path: the marker carries no restart identity
  // (writeCleanShutdownMarker's boundedId() writes '' for an absent id, never a
  // restart-* value -- so `|| null` normalizes '' and undefined alike).
  assert.equal(marker.restartId || null, null);
  // _collectInFlightSessionsForShutdown() is unchanged and its result rides the
  // marker -- an array, empty for a server that never created a session.
  assert.ok(Array.isArray(marker.inFlight), `inFlight must be an array: ${JSON.stringify(marker)}`);
  assert.deepEqual(marker.inFlight, []);
});

test('the next boot reads prev=shutdown:SIGTERM and ledgers no new launchd-respawn entry', async () => {
  const markerPath = MARKER_PATH();
  assert.ok(fs.existsSync(markerPath), 'the marker must still be on disk before this boot consumes it');

  await startServer({ preserveData: true });

  assert.match(
    serverLog,
    /\[boot\] build=\S+ node=\S+ prev=shutdown:SIGTERM \(exitCode=0\)/,
    `boot log:\n${serverLog.slice(-2000)}`,
  );
  // Consumed by the boot, exactly like the exit-42 marker.
  assert.equal(fs.existsSync(markerPath), false, 'the boot must consume (delete) the marker');

  const res = await testFetch(`${BASE_URL}/api/diagnostics/restarts?limit=20`);
  assert.equal(res.status, 200);
  const body = await res.json();
  const respawnEntries = uncleanBootRespawnEntries(body.entries);
  // Only the very first boot of this data dir (marker-less) may ledger one; the
  // exit-42 restart boot and this SIGTERM boot both read a marker and must not.
  assert.equal(respawnEntries.length, 1, `expected exactly one launchd-respawn entry: ${JSON.stringify(body.entries)}`);
  assert.match(respawnEntries[0].reason, /no clean-shutdown marker/);
});
