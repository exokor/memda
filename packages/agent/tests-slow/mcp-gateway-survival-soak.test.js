'use strict';
// End-to-end survival soak — the whole point is ":3458 stays bound
// across a Memda bounce". Every port here is OS-assigned (0) and every
// worker/admin-token path lives under a temp dir; nothing ever touches
// 3456/3457/3458.
//
// Parent-death simulation: a REAL "standin parent" process (a tiny forked
// script, see writeStandinParentScript()) forks the actual worker and then
// exits — this gives the worker a GENUINE OS-level orphaning (process.ppid
// really becomes 1) rather than a same-process IPC-channel-close simulation,
// which is what mcp-gateway-orphan-admin.test.js's simpler tests use for the
// worker-only cases that don't need it. This file needs the real thing
// because it also drives a real McpGatewayClient's probe-and-adopt against
// the orphaned worker.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { fork } = require('node:child_process');
const { McpGatewayClient } = require('../lib/mcp-gateway-client');
const { waitFor } = require('../../../tools/wait-for');
const { pickPortNumber } = require('../tests/helpers/reserved-ports');
const { registerNativeCensusTests } = require('../tests/helpers/mcp-census-harness');

// Credentialed CLI/plugin compatibility is native qualification, not fast config proof.
// Missing prerequisites refuse qualification; never authenticate or skip to green.
registerNativeCensusTests(test);

// Shared "wait for the standin/worker's relayed ready message, or bail if it
// exits first" idiom used by every test below that forks a standin parent.
async function waitForRelayedReady(emitter, { label = 'relayed ready', timeoutMs = 5000 } = {}) {
  let readyMsg = null;
  let exitCode = null;
  emitter.on('message', (m) => { if (m?.type === 'ready') readyMsg = m; });
  emitter.once('exit', (code) => { exitCode = code; });
  await waitFor(() => readyMsg || exitCode !== null, { timeoutMs, intervalMs: 25, label });
  if (!readyMsg) throw new Error(`${label}: process exited before relaying ready (${exitCode})`);
  return readyMsg;
}

const WORKER_PATH = path.join(__dirname, '..', 'workers', 'mcp-gateway-process.js');

// This test deliberately races two forks for the SAME pre-known port
// (that's the point of the "fixedPort" scenario below) -- take the number
// from a lease rather than a probe-then-close bind.
function getFreePort() {
  return pickPortNumber();
}

function writeConfig(dir, config) {
  const configPath = path.join(dir, 'mcp-gateway.json');
  fs.writeFileSync(configPath, JSON.stringify(config));
  return configPath;
}

function writeStandinParentScript(dir, workerPath, workerArgs, workerEnv) {
  const scriptPath = path.join(dir, 'standin-parent.js');
  const code = `
'use strict';
const { fork } = require('node:child_process');
const child = fork(${JSON.stringify(workerPath)}, ${JSON.stringify(workerArgs)}, {
  env: ${JSON.stringify(workerEnv)},
  stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  serialization: 'json',
});
child.on('message', (m) => { try { process.send(m); } catch { /* expected: grandparent's channel may already be gone by the time a late message arrives */ } });
process.on('message', (m) => { if (m && m.type === 'die-now') process.exit(0); });
`;
  fs.writeFileSync(scriptPath, code);
  return scriptPath;
}

function httpGet(port, requestPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: requestPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', () => resolve({ status: 0, body: '' }));
  });
}

async function getStatus(port) {
  const res = await httpGet(port, '/_status');
  if (res.status !== 200) return null;
  return JSON.parse(res.body);
}

async function stopWorkerByAdmin(port, tokenFile) {
  if (!fs.existsSync(tokenFile)) return;
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  await new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/_admin/shutdown', method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Length': 0 } },
      (res) => { res.resume(); res.on('end', resolve); },
    );
    req.on('error', () => resolve());
    req.end();
  });
}

test('orphaned worker keeps serving; a fresh client ADOPTS it (same pid, zero forks)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-soak-'));
  const configPath = writeConfig(dir, { port: 0 });
  const tokenFile = path.join(dir, 'admin.token');
  const workerEnv = { ...process.env, MEMDA_MCP_GATEWAY_ADMIN_TOKEN_FILE: tokenFile };
  const standinScript = writeStandinParentScript(dir, WORKER_PATH, [configPath], workerEnv);
  const standin = fork(standinScript, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let port = null;
  const forkCalls = [];
  const countingFork = (...args) => { forkCalls.push(args); return fork(...args); };
  let client = null;
  t.after(async () => {
    if (client) await client.stop().catch(() => {});
    if (port) await stopWorkerByAdmin(port, tokenFile).catch(() => {});
    try { standin.kill('SIGKILL'); } catch { /* expected: already gone */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const ready = await waitForRelayedReady(standin);
  port = ready.port;
  await waitFor(() => fs.existsSync(tokenFile), { label: 'admin token file written' });
  const statusBefore = await getStatus(port);
  const originalPid = statusBefore.pid;
  assert.ok(originalPid > 0);

  // Real parent death.
  standin.send({ type: 'die-now' });
  await waitFor(async () => {
    const s = await getStatus(port);
    return s && s.orphaned === true;
  }, { label: 'worker re-marks itself orphaned' });

  // Continuity assertion: a driving-client loop of /_healthz every
  // 100ms must see zero ECONNREFUSED (status === 0 here) through the whole
  // orphan+adopt cycle below. 503s (never actually emitted by this worker)
  // would be fine too — only a hard connection
  // refusal is disallowed.
  let sawRefused = false;
  const continuityPoll = setInterval(async () => {
    const res = await httpGet(port, '/_healthz');
    if (res.status === 0) sawRefused = true;
  }, 100);

  try {
    // Poll for 2s proving /_healthz stays ok while orphaned and unadopted.
    const twoSecDeadline = Date.now() + 2000;
    while (Date.now() < twoSecDeadline) {
      const res = await httpGet(port, '/_healthz');
      assert.equal(res.status, 200, '/_healthz must stay 200 through the whole orphan-grace window');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    client = new McpGatewayClient({
      workerPath: WORKER_PATH,
      configPath,
      forkImpl: countingFork,
      env: { ...process.env, MEMDA_MCP_GATEWAY_PORT: String(port), MEMDA_MCP_GATEWAY_ADMIN_TOKEN_FILE: tokenFile },
    });
    const startedAt = Date.now();
    await client.start();
    const adoptLatencyMs = Date.now() - startedAt;
    console.log(`[soak-test] measured adopt-path start() latency: ${adoptLatencyMs}ms`);

    const status = client.status();
    assert.equal(status.running, true);
    assert.equal(status.pid, originalPid, 'the adopted process must be the SAME pid — no fork happened');
    assert.equal(forkCalls.length, 0, 'a successful adoption must never call fork()');

    const statusAfter = await getStatus(port);
    assert.equal(statusAfter.orphaned, false, 'adoption must clear the orphan clock');
    assert.equal(statusAfter.adoptedCount, 1);
  } finally {
    clearInterval(continuityPoll);
  }

  assert.equal(sawRefused, false, 'the driving-client health-poll loop must never see a hard connection refusal during the adopt cycle');
});

test('generation mismatch — the squatter is shut down and the client forks fresh (fork called exactly once)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-soak-'));
  const configPath = writeConfig(dir, { port: 0 });
  const tokenFile = path.join(dir, 'admin.token');

  // The OLD worker instance is a byte-different copy of the real worker
  // file — this alone changes computeGeneration()'s hash, simulating "a
  // different (stale) code version is squatting on the port". It MUST live
  // under workers/ (not a tmp dir) so its own relative `require('../lib/…')`
  // calls still resolve; it's a real temp file cleaned up in `t.after`.
  const oldWorkerPath = path.join(
    path.dirname(WORKER_PATH),
    `mcp-gateway-process.gen-test-${process.pid}-${Date.now()}.js`,
  );
  fs.writeFileSync(oldWorkerPath, `${fs.readFileSync(WORKER_PATH, 'utf8')}\n// old-generation marker\n`);

  const oldChild = fork(oldWorkerPath, [configPath], {
    env: { ...process.env, MEMDA_MCP_GATEWAY_ADMIN_TOKEN_FILE: tokenFile },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    serialization: 'json',
  });
  let oldReadyMsg = null;
  let oldChildExitCode = null;
  oldChild.once('message', (m) => { oldReadyMsg = m; });
  oldChild.once('exit', (code) => { oldChildExitCode = code; });
  await waitFor(() => oldReadyMsg || oldChildExitCode !== null, {
    timeoutMs: 5000,
    intervalMs: 25,
    label: 'old worker ready',
  });
  if (!oldReadyMsg) throw new Error(`old worker exited before ready (${oldChildExitCode})`);
  const oldReady = oldReadyMsg;
  const port = oldReady.port;
  const oldPid = oldChild.pid;

  const forkCalls = [];
  const countingFork = (...args) => { forkCalls.push(args); return fork(...args); };
  let client = null;
  t.after(async () => {
    if (client) await client.stop().catch(() => {});
    if (!oldChild.killed && oldChild.exitCode === null) { try { oldChild.kill('SIGKILL'); } catch { /* expected: already gone */ } }
    try { fs.rmSync(oldWorkerPath, { force: true }); } catch { /* expected: best-effort cleanup of the temp worker-copy file */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  client = new McpGatewayClient({
    workerPath: WORKER_PATH, // the CURRENT (real) worker — different generation than oldWorkerPath
    configPath,
    forkImpl: countingFork,
    env: { ...process.env, MEMDA_MCP_GATEWAY_PORT: String(port), MEMDA_MCP_GATEWAY_ADMIN_TOKEN_FILE: tokenFile },
  });

  await client.start();

  assert.equal(forkCalls.length, 1, 'a generation mismatch must fork exactly once (after tearing down the squatter)');
  const status = client.status();
  assert.equal(status.running, true);
  assert.notEqual(status.pid, oldPid, 'the fresh fork must be a DIFFERENT process than the old squatter');

  // The old squatter must actually be gone (its port answer, if any, is now
  // the NEW process — confirmed by the differing pid above; also assert the
  // old pid no longer signals).
  await waitFor(() => {
    try { process.kill(oldPid, 0); return false; } catch { return true; }
  }, { label: 'the old squatter process is gone' });
});

test('EADDRINUSE adopt-once — two clients racing to fork the SAME port; the loser adopts the winner instead of failing/reforking', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-soak-'));
  const configPath = writeConfig(dir, { port: 0 }); // ignored: env MEMDA_MCP_GATEWAY_PORT below wins in resolvePort()
  const tokenFile = path.join(dir, 'admin.token');
  const fixedPort = await getFreePort();

  const forkCallsA = [];
  const forkCallsB = [];
  const env = {
    ...process.env,
    MEMDA_MCP_GATEWAY_PORT: String(fixedPort),
    MEMDA_MCP_GATEWAY_ADMIN_TOKEN_FILE: tokenFile,
  };
  const clientA = new McpGatewayClient({
    workerPath: WORKER_PATH, configPath, env,
    forkImpl: (...args) => { forkCallsA.push(args); return fork(...args); },
  });
  const clientB = new McpGatewayClient({
    workerPath: WORKER_PATH, configPath, env,
    forkImpl: (...args) => { forkCallsB.push(args); return fork(...args); },
  });
  t.after(async () => {
    await Promise.allSettled([clientA.stop(), clientB.stop()]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Both clients start CONCURRENTLY against the same fixed port with
  // nothing listening yet — neither's initial pre-fork probe finds
  // anything, so both proceed to fork(). Exactly one fork wins the real
  // OS-level bind; the other's worker exits with the real EADDRINUSE log
  // line (the no-port-hopping guard) — THAT fast pre-ready exit
  // must trigger one probe-and-adopt attempt (finding the winner, same
  // generation) instead of failing start() or reforking a second time.
  const [resultA, resultB] = await Promise.allSettled([clientA.start(), clientB.start()]);
  assert.equal(resultA.status, 'fulfilled', `clientA.start() must not reject: ${resultA.reason}`);
  assert.equal(resultB.status, 'fulfilled', `clientB.start() must not reject: ${resultB.reason}`);

  const statusA = clientA.status();
  const statusB = clientB.status();
  assert.equal(statusA.running, true);
  assert.equal(statusB.running, true);
  assert.equal(statusA.pid, statusB.pid, 'both clients must converge on the SAME single bound worker process');

  const totalForkAttempts = forkCallsA.length + forkCallsB.length;
  assert.equal(
    totalForkAttempts, 2,
    'exactly 2 fork attempts total (the winner\'s successful one + the loser\'s single failed EADDRINUSE one) — '
    + 'the loser must adopt instead of reforking a second time',
  );
});

// RED-FIRST: pins today's flag-off behavior so
// this soak file also proves the flag genuinely GATES
// survival, not just that survival exists when it's on.
test('RED-FIRST: flag OFF — a real parent death still self-kills the worker within ~10s (legacy behavior)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-soak-'));
  const configPath = writeConfig(dir, { port: 0 });
  const workerEnv = { ...process.env, MEMDA_MCP_GATEWAY_SURVIVE: '0' };
  const standinScript = writeStandinParentScript(dir, WORKER_PATH, [configPath], workerEnv);
  const standin = fork(standinScript, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  t.after(() => { try { standin.kill('SIGKILL'); } catch { /* expected: already gone */ } fs.rmSync(dir, { recursive: true, force: true }); });

  const ready = await waitForRelayedReady(standin);
  const { port } = ready;

  standin.send({ type: 'die-now' });

  await waitFor(async () => {
    const res = await httpGet(port, '/_healthz');
    return res.status === 0; // ECONNREFUSED-shaped: worker is gone
  }, { label: 'the flag-OFF worker self-kills after parent death' });
});

// Guard: adoption is HTTP-level — the worker's OS parent stays
// init (ppid 1), so its ppid poll re-marks it orphaned on every tick and ONLY
// the client's heartbeat re-adopt (POST /_admin/adopt from
// _armAdoptedHealthWatch) keeps clearing the orphan-grace clock. If that
// watch ever regresses to a bare /_healthz GET, the adopted worker hits the
// grace deadline and self-shuts-down despite having a live owner — exactly
// what this test makes fail: it holds an adoption across MULTIPLE short
// grace windows and asserts the worker never dies. (Red proof by inversion:
// the "orphan grace expiry" test in mcp-gateway-orphan-admin.test.js already
// pins that WITHOUT adopt calls the worker exits inside one grace window.)
test('an ADOPTED worker survives well past the orphan-grace window while its owner heartbeats', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-soak-'));
  const configPath = writeConfig(dir, { port: 0 });
  const tokenFile = path.join(dir, 'admin.token');
  const GRACE_MS = 700;
  const workerEnv = {
    ...process.env,
    MEMDA_MCP_GATEWAY_ADMIN_TOKEN_FILE: tokenFile,
    MEMDA_MCP_GATEWAY_ORPHAN_GRACE_MS: String(GRACE_MS),
    MEMDA_MCP_GATEWAY_ORPHAN_PPID_POLL_MS: '100',
  };
  const standinScript = writeStandinParentScript(dir, WORKER_PATH, [configPath], workerEnv);
  const standin = fork(standinScript, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let port = null;
  let client = null;
  t.after(async () => {
    if (client) await client.stop().catch(() => {});
    if (port) await stopWorkerByAdmin(port, tokenFile).catch(() => {});
    try { standin.kill('SIGKILL'); } catch { /* expected: already gone */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const ready = await waitForRelayedReady(standin);
  port = ready.port;
  await waitFor(() => fs.existsSync(tokenFile), { label: 'admin token file written' });
  const originalPid = (await getStatus(port)).pid;

  standin.send({ type: 'die-now' });
  await waitFor(async () => (await getStatus(port)).orphaned === true, { label: 'worker re-marks itself orphaned' });

  client = new McpGatewayClient({
    workerPath: WORKER_PATH,
    configPath,
    adoptedHealthPollMs: 150, // heartbeat ~4-5x per grace window
    env: { ...process.env, MEMDA_MCP_GATEWAY_PORT: String(port), MEMDA_MCP_GATEWAY_ADMIN_TOKEN_FILE: tokenFile },
  });
  await client.start();
  assert.equal(client.status().pid, originalPid, 'sanity: adopted, not forked');

  // Hold the adoption across >3 grace windows. With a healthz-only watch the
  // worker would have exited ~GRACE_MS after its first post-adopt re-orphan.
  // Poll continuously through the whole window (never a blind sleep) so a
  // premature death is caught as soon as it happens, not only at the end.
  const holdDeadlineMs = Date.now() + GRACE_MS * 3 + 300;
  while (Date.now() < holdDeadlineMs) {
    const s = await getStatus(port);
    assert.equal(s.pid, originalPid, 'adopted worker must still be the same live process while holding the adoption');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const statusAfter = await getStatus(port);
  assert.equal(statusAfter.pid, originalPid, 'adopted worker must still be the same live process after 3+ grace windows');
  assert.equal(client.status().running, true, 'owning client must still consider the adopted gateway running');
});
