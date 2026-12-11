'use strict';

// Shared live-server fixture for the request-zone conformance files
// (tests-integration/request-zone-conformance.test.js and request-zone-kill-switch.test.js):
// spawns server.js in CTM_MAIN_DB_REQUEST_MODE=throw on a leased port with a private data dir,
// and offers the HTTP/WebSocket helpers both files drive it with.

const { execFileSync } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const assert = require('node:assert/strict');
const { waitFor: sharedWaitFor } = require('../../../../tools/wait-for');
const { startServer } = require('./server-fixture');
const { listHostRecords } = require('../../lib/host-registry');
const { encodeFrame } = require('../../lib/host-control-protocol');

function createRequestZoneServer() {
  const ROOT = path.resolve(__dirname, '..', '..');

  // The shared server fixture leases the CTM port and owns its child process. This fixture
  // supplies request-zone-specific env while retaining the same port/data dir on restarts.

  let PORT;
  let DATA_DIR;
  let BASE_URL;
  const PNG = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]),
    Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]),
  ]);

  let serverProcess;
  let serverFixture;
  let serverLog = '';
  let ws;

  function redactSensitiveLines(value) {
    return String(value).replace(/^.*(?:auth(?:entication)? token\s*:|remote token\s*:|remote:\s*\S*[?&]token=).*$/gim, '[redacted sensitive startup line]');
  }

  function childFailure(proc, label) {
    if (proc.exitCode === null && proc.signalCode === null) return;
    const reason = proc.signalCode ? `signal ${proc.signalCode}` : `exit ${proc.exitCode}`;
    throw new Error(`${label}: owned server child exited with ${reason}\n${redactSensitiveLines(serverFixture?.getLog?.().slice(-3000) || '')}`);
  }

  // Readiness is the child's OWN http answer, never a boot-banner line.
  //
  // server/parts/60-run-boot.js prints `  Bind:   <url>/` ONCE, with a
  // " (pending — interface not currently available; background retry active)" suffix when the
  // primary listener is not yet `listening` at that instant (`primaryReady` at :52-60). A wait for
  // the exact clean bind line is therefore UNSATISFIABLE for such a boot, and the failure it records
  // is exactly that: "owned child bind line   Bind:   http://N.N.N.N:N/ not satisfied within Nms;
  // last=false --- observed Bind lines --- … (pending — …)". The banner is quoted beside a failure as
  // evidence; it is not the condition.
  //
  // `startServer` (tests/helpers/server-fixture.js) has already refused a foreign responder — it
  // requires the manifest to name OUR child (polled on the auto-picked path, checked once on a
  // caller-pinned one) — so "our child answers /api/health" is the readiness this fixture owns.
  async function waitForOwnedHealth(fixture) {
    await sharedWaitFor(async () => {
      childFailure(fixture.proc, `request-zone health on ${fixture.url}`);
      try {
        const response = await fetch(`${fixture.url}/api/health`);
        return response.ok;
      } catch {
        return false; /* expected: owned listener may still be completing startup */
      }
    }, { intervalMs: 100, label: `owned child /api/health on ${fixture.url}` })
      .catch(error => {
        const log = fixture.getLog();
        const observed = log.split(/\r?\n/).filter(line => line.includes('Bind:'));
        error.message = `${error.message}\n--- observed Bind lines ---\n${redactSensitiveLines(observed.join('\n'))}\n--- server log tail (owned health) ---\n${redactSensitiveLines(log.slice(-3000))}`;
        throw error;
      });
  }

  // waitFor() (tools/wait-for.js) propagates a predicate rejection immediately
  // instead of retrying, so a transient rejection (e.g. fetch against a server
  // still starting up) must be swallowed to "not yet ready" rather than thrown.
  // A timeout names the condition and carries the server log tail, so a failure under load
  // says which wait it was and what the server was doing. An omitted `timeoutMs` is the
  // calling test file's hang guard (tools/wait-for.js default).
  async function waitFor(fn, timeoutMs = undefined, label = 'request-zone-conformance condition') {
    try {
      return await sharedWaitFor(async () => {
        try {
          return await fn();
        } catch {
          return false; /* expected: keep polling until the deadline */
        }
      }, { timeoutMs, intervalMs: 100, label });
    } catch (error) {
      // REPORT: rethrow with the condition's label and the server log tail attached.
      const log = serverFixture?.getLog?.() || serverLog;
      error.message = `${error.message}\n--- server log tail (${label}) ---\n${redactSensitiveLines(log.slice(-3000))}`;
      throw error;
    }
  }

  function waitForMessage(predicate) {
    return waitFor(() => ws._messages.find(predicate), undefined, 'websocket message');
  }

  async function expectStatus(responsePromise, status, label) {
    const response = await responsePromise;
    const raw = await response.text();
    assert.equal(response.status, status, `${label}: ${raw}`);
    return raw ? JSON.parse(raw) : {};
  }

  async function createSession() {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
      ws._messages = [];
      ws.on('message', raw => {
        try { ws._messages.push(JSON.parse(raw.toString())); } catch {}
      });
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      const hello = await waitForMessage(message => message.type === 'hello');
      ws.send(JSON.stringify({
        type: 'client-info',
        terminalProtocol: Number(hello.terminalProtocol),
        assetEpoch: String(hello.appVersion?.assetEpoch || ''),
        surface: 'request-zone-conformance',
      }));
    }
    const id = `request-zone-${Date.now().toString(36)}`;
    ws.send(JSON.stringify({
      type: 'create',
      id,
      label: 'Request Zone Image Test',
      cmd: process.execPath,
      // Just an event-loop keep-alive tick for this dummy session process (the test never
      // waits on this timer to fire, only kills the process directly) -- the interval
      // length is otherwise arbitrary.
      args: ['-e', 'setInterval(() => {}, 200)'],
      cwd: ROOT,
    }));
    await waitForMessage(message => message.type === 'created' && message.id === id);
    return id;
  }

  function draftUrl(sessionId, suffix = '', params = '') {
    return `${BASE_URL}/api/sessions/${encodeURIComponent(sessionId)}/image-drafts${suffix}${params}`;
  }

  function pidAlive(pid) {
    try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
  }

  // Session hosts are designed to outlive a server SIGTERM, so stopping the server alone
  // orphans the host and its PTY children. Reap exactly the hosts recorded in THIS run's
  // DATA_DIR registry through the host's own control-socket shutdown (the message the
  // server's orphan reaper sends) -- never by process-name pattern.
  async function reapSessionHosts() {
    let records = [];
    try { records = await listHostRecords(DATA_DIR); } catch { return; /* expected: no registry dir yet */ }
    for (const record of records) {
      if (!record?.socketPath || !Number.isInteger(Number(record.pid))) continue;
      const conn = net.createConnection(record.socketPath);
      // EVENT: the frame's write callback, or the socket's error/close, ends the send attempt.
      await new Promise((resolve) => {
        conn.on('connect', () => conn.write(encodeFrame(
          record.kind === 'pool' ? { type: 'shutdown-all', intent: 'user' } : { type: 'shutdown', intent: 'user' },
        ), () => resolve()));
        conn.on('error', () => resolve()); /* expected: host already gone */
        conn.on('close', () => resolve());
      });
      conn.destroy();
      await sharedWaitFor(() => !pidAlive(Number(record.pid)), {
        intervalMs: 100, label: `session host ${record.hostId} exit`,
      }).catch((error) => { console.warn(`[request-zone-server] ${error.message}`); });
    }
  }

  // `keepData` restarts on the existing data dir (otherwise it is wiped); `extraEnv` overrides
  // the server's environment. `requestGuardAssert` / `requestGuardBaseline` are the teardown
  // knobs: this fixture forwards them straight to startServer() so a caller can
  // prove the assertion fires (default) or seed the tuple it is allowed to see.
  async function start({
    mediaWriteBehind = '1', keepData = false, extraEnv = {},
    requestGuardAssert = true, requestGuardBaseline = undefined,
  } = {}) {
    if (!keepData) {
      await reapSessionHosts();
      if (DATA_DIR) fs.rmSync(DATA_DIR, { recursive: true, force: true });
    }
    fs.mkdirSync(DATA_DIR, { recursive: true });
    try {
      const fixture = await startServer({
        dataDir: DATA_DIR,
        port: serverFixture ? serverFixture.port : undefined,
        requestGuardAssert,
        requestGuardBaseline,
        env: (port, url) => ({
          MEMDA_PORT: String(port + 1),
          MEMDA_DATA_DIR: DATA_DIR,
          CTM_HOST: '127.0.0.1',
          CTM_INSTANCE_TAG: `request-zone-${port}`,
          CTM_SKIP_DOTENV: '1',
          CTM_MAIN_DB_REQUEST_MODE: 'throw',
          CTM_MEDIA_WRITE_BEHIND: mediaWriteBehind,
          CTM_SESSION_OWNERSHIP_PROJECTION_TTL_MS: '250',
          CTM_IMAGE_CANARY_START_DELAY_MS: '50',
          CTM_IMAGE_CANARY_INTERVAL_MS: '600000',
          MEMDA_DISABLED: '1',
          MEMDA_SUPERVISOR_DISABLED: '1',
          ...extraEnv,
        }),
      });
      serverFixture = fixture;
      PORT = fixture.port;
      BASE_URL = fixture.url;
      serverProcess = fixture.proc;
      serverLog = fixture.getLog();
      await waitForOwnedHealth(fixture);
    } catch (error) {
      if (serverFixture) {
        serverLog = serverFixture.getLog();
        // This is the HEALTH-CHECK failure path, not a normal teardown -- the child started
        // but never became healthy. Tear it down with the non-asserting primitive: a request-guard
        // snapshot here could reject (or hit its 5 s bound) and replace the real boot/health error
        // and its retry marker that we are about to rethrow. Normal teardown (dispose) still asserts.
        await serverFixture.stopNonAsserting();
      }
      error.message = redactSensitiveLines(error.message);
      throw error;
    }
  }

  // The child's own request-zone snapshot, forwarded so a caller can name the tuple a
  // teardown is about to reject on (and so a collect pass can read what a child recorded).
  function requestGuardTuples() {
    if (!serverFixture || typeof serverFixture.requestGuardTuples !== 'function') {
      return Promise.resolve({ status: 'unavailable', reason: 'no live fixture server' });
    }
    return serverFixture.requestGuardTuples();
  }

  async function stop() {
    if (ws?.readyState === WebSocket.OPEN) ws.close();
    ws = null;
    // serverFixture.stop() ASSERTS and can reject. The handle's own state must still be reset,
    // so a later crash() never dereferences a child that is already gone.
    try {
      if (serverFixture) await serverFixture.stop();
    } finally {
      serverProcess = null;
    }
  }

  // Simulates a server crash. A graceful SIGTERM tears the session's PTY down inside
  // shutdown(), and the exit handler RETIRES the startup_tasks row of a non-resumable session
  // (the dummy `node -e` session: sessionExitPersistenceDecision -> 'clean-exit'), so whether
  // a restart sees any session is a race. A hard kill leaves the persisted row as a crash
  // would. The server's own PTY children (found by the server pid this fixture spawned, and
  // by the dummy command line) are killed with it so nothing is orphaned.
  async function crash() {
    if (ws?.readyState === WebSocket.OPEN) ws.close();
    ws = null;
    const child = serverProcess;
    const ptyPids = [];
    try {
      for (const line of execFileSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' }).split('\n')) {
        const pid = Number(line.trim());
        if (!pid) continue;
        const command = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
        if (command.includes('setInterval(() => {}, 200)')) ptyPids.push(pid);
      }
    } catch { /* expected: pgrep exits 1 when the server has no children */ }
    // EVENT: the owned child's own exit, not a poll with a deadline.
    const exited = child.exitCode != null || child.signalCode != null
      ? Promise.resolve()
      : new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;
    if (serverFixture) await serverFixture.stop();
    serverProcess = null;
    for (const pid of ptyPids) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* expected: already gone */ }
    }
  }

  // Leases the port and data dir, then starts the server; call once from before().
  async function init(options) {
    DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-request-zone-'));
    await start(options);
  }

  // Stops the server and removes the data dir; call once from after().
  //
  // stop() now ASSERTS the child's request-zone tuples against the baseline,
  // so it can reject. Cleanup must still happen — a rejected teardown that skipped it would leak the
  // data dir and the session hosts — so the failure is captured, cleanup runs, and only then is the
  // assertion failure rethrown.
  async function dispose() {
    let failure = null;
    try {
      await stop();
    } catch (error) {
      failure = error;
    }
    if (DATA_DIR) {
      await reapSessionHosts();
      fs.rmSync(DATA_DIR, { recursive: true, force: true });
      DATA_DIR = null;
    }
    if (failure) throw failure;
  }

  return {
    PNG,
    init,
    dispose,
    start,
    stop,
    requestGuardTuples,
    crash,
    waitFor,
    waitForMessage,
    expectStatus,
    createSession,
    draftUrl,
    get baseUrl() { return BASE_URL; },
    get dataDir() { return DATA_DIR; },
    get log() { return serverFixture?.getLog?.() || serverLog; },
    get ws() { return ws; },
  };
}

module.exports = { createRequestZoneServer };
