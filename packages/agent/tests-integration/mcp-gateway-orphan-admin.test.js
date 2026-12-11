'use strict';
// Unit coverage for the worker's local orphan-grace watch + /_admin/* auth,
// against the REAL forked worker (port 0, no live 3456/3457/3458 ever
// touched). mcp-gateway-survival-soak.test.js covers the CLIENT-side probe-
// and-adopt/EADDRINUSE flows end to end; this file stays narrowly on the
// worker's own admin/orphan bookkeeping.
//
// Clock- and load-independent tests: no
// sleep, no elapsed-time assertion and no short wait deadline lives here.
// Every wait is an event (ready/exit) or a tools/wait-for.js poll on the
// asserted state with the tier hang guard. Races against a production timer
// are one-sided: the orphan-grace "keeps serving" check runs under the
// production 10-minute grace, and the grace-expiry and parent-death checks
// assert the exit code and log line their own path produces.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { waitFor } = require('../../../tools/wait-for');

const WORKER_PATH = path.join(__dirname, '..', 'workers', 'mcp-gateway-process.js');

function writeConfig(dir, config) {
  const configPath = path.join(dir, 'mcp-gateway.json');
  fs.writeFileSync(configPath, JSON.stringify(config));
  return configPath;
}

function spawnGateway(configPath, extraEnv = {}) {
  const child = fork(WORKER_PATH, [configPath], {
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    serialization: 'json',
  });
  // Drain both pipes (an unread pipe can stall the worker) and keep the text
  // so a test can assert which shutdown path produced the exit.
  child.output = '';
  child.stdout.on('data', (c) => { child.output += c; });
  child.stderr.on('data', (c) => { child.output += c; });
  // 'exit' AND both pipes closed, so child.output is complete when an exit
  // assertion reads it. Not ChildProcess 'close': after a parent-side
  // child.disconnect() Node never emits it (observed: exit + both stdio
  // 'close' events fire, ChildProcess 'close' does not).
  child.exited = Promise.all([
    once(child, 'exit'),
    once(child.stdout, 'close'),
    once(child.stderr, 'close'),
  ]).then(([[code, signal]]) => ({ code, signal }));
  return child;
}

// Resolves on the worker's 'ready' message; rejects on the competing terminal
// event (exit before ready). No deadline: a hang fails on the tier hang guard.
function waitForReady(child) {
  return new Promise((resolve, reject) => {
    child.once('message', (message) => {
      if (message?.type === 'ready') resolve(message);
      else reject(new Error(`unexpected first message: ${JSON.stringify(message)}`));
    });
    child.exited.then(({ code, signal }) => reject(new Error(`child exited before ready (${code ?? signal})`)));
  });
}

function httpGet(port, requestPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: requestPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
  });
}

function httpPost(port, requestPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: requestPath, method: 'POST', headers: { 'content-length': 0, ...headers } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

// Teardown: graceful IPC shutdown while the channel is up, SIGTERM (the
// worker's own shutdown(0) handler) once a test has severed it; then await the
// exit event. A worker that ignores both fails on the tier hang guard.
async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (child.connected) child.send({ type: 'shutdown' });
  else child.kill('SIGTERM');
  await child.exited;
}

async function getStatus(port, headers = {}) {
  const res = await httpGet(port, '/_status', headers);
  return JSON.parse(res.body);
}

test('/_admin/* is 403 without a token, 403 with the wrong token, 200 with the correct token', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-admin-'));
  const configPath = writeConfig(dir, { port: 0 });
  const tokenFile = path.join(dir, 'admin.token');
  const child = spawnGateway(configPath, { MEMDA_MCP_GATEWAY_ADMIN_TOKEN_FILE: tokenFile });
  t.after(async () => { await stopChild(child); fs.rmSync(dir, { recursive: true, force: true }); });
  const { port } = await waitForReady(child);

  await waitFor(() => fs.existsSync(tokenFile), { intervalMs: 20, label: 'admin token file written' });
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  assert.ok(token.length >= 32, 'admin token must be a real random value, not empty/trivial');

  const noAuth = await httpPost(port, '/_admin/adopt');
  assert.equal(noAuth.status, 403);

  const wrongAuth = await httpPost(port, '/_admin/adopt', { Authorization: 'Bearer wrong-token' });
  assert.equal(wrongAuth.status, 403);

  const rightAuth = await httpPost(port, '/_admin/adopt', { Authorization: `Bearer ${token}` });
  assert.equal(rightAuth.status, 200);
  const body = JSON.parse(rightAuth.body);
  assert.equal(body.ok, true);
  assert.equal(typeof body.pid, 'number');
  assert.equal(typeof body.generation, 'string');
});

test('admin token is required even when MEMDA_MCP_GATEWAY_TOKEN (the general bearer token) is unset', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-admin-'));
  const configPath = writeConfig(dir, { port: 0 });
  const tokenFile = path.join(dir, 'admin.token');
  // Deliberately no MEMDA_MCP_GATEWAY_TOKEN set — /_status and /_healthz are
  // wide open, but /_admin/* must still demand its OWN token.
  const child = spawnGateway(configPath, { MEMDA_MCP_GATEWAY_ADMIN_TOKEN_FILE: tokenFile });
  t.after(async () => { await stopChild(child); fs.rmSync(dir, { recursive: true, force: true }); });
  const { port } = await waitForReady(child);

  const statusNoAuth = await httpGet(port, '/_status');
  assert.equal(statusNoAuth.status, 200, '/_status stays open with no general token configured');

  const adminNoAuth = await httpPost(port, '/_admin/shutdown');
  assert.equal(adminNoAuth.status, 403, '/_admin/* still demands its own token');
});

test('flag OFF: no /_admin/* endpoint exists at all (404, not 403)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-admin-'));
  const configPath = writeConfig(dir, { port: 0 });
  const tokenFile = path.join(dir, 'admin.token');
  const child = spawnGateway(configPath, { MEMDA_MCP_GATEWAY_SURVIVE: '0', MEMDA_MCP_GATEWAY_ADMIN_TOKEN_FILE: tokenFile });
  t.after(async () => { await stopChild(child); fs.rmSync(dir, { recursive: true, force: true }); });
  const { port } = await waitForReady(child);

  assert.equal(fs.existsSync(tokenFile), false, 'flag OFF must never write an admin token file');

  const res = await httpPost(port, '/_admin/adopt', { Authorization: 'Bearer whatever' });
  assert.equal(res.status, 404, 'flag OFF: /_admin/* falls through to the plain 404 route, no admin gate at all');
});

test('an orphaned worker keeps serving inside the orphan-grace window instead of self-killing on the first disconnect', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-admin-'));
  const configPath = writeConfig(dir, { port: 0 });
  const tokenFile = path.join(dir, 'admin.token');
  // Production grace (10 min, no override): the window cannot lapse while this
  // test observes it, so "still serving" is a one-sided check, not a race.
  const child = spawnGateway(configPath, { MEMDA_MCP_GATEWAY_ADMIN_TOKEN_FILE: tokenFile });
  t.after(async () => { await stopChild(child); fs.rmSync(dir, { recursive: true, force: true }); });
  const { port } = await waitForReady(child);

  // The parent (this test) severs the IPC channel — the worker's own
  // 'disconnect' listener (installOrphanWatch) fires, starting the grace
  // window instead of self-killing immediately.
  child.disconnect();

  // Causal barrier: /_status reports orphaned only after the worker handled
  // the disconnect, so "still serving" below is observed AFTER the signal.
  await waitFor(async () => (await getStatus(port)).orphaned === true, { label: '/_status orphaned after disconnect' });
  const stillUp = await httpGet(port, '/_healthz');
  assert.equal(stillUp.status, 200, 'worker must keep serving during the orphan-grace window, not self-kill on the first signal');
  assert.equal(child.exitCode, null, 'worker must still be running after the first disconnect');
  // The log line crosses a pipe, so poll for it rather than reading once.
  await waitFor(() => /parent gone \(disconnect\) — orphan grace 600000ms, continuing to serve/.test(child.output),
    { label: 'orphan-grace log line for the first disconnect' });
});

test('orphan grace expires and self-shuts-down when unadopted (RED-FIRST companion: flag OFF self-kills on the FIRST disconnect)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-admin-'));
  const configPath = writeConfig(dir, { port: 0 });
  const tokenFile = path.join(dir, 'admin.token');
  // Testing the grace timer itself: the competing event (an adopt) never
  // happens, so expiry is the only way this worker exits (one-sided race).
  const child = spawnGateway(configPath, {
    MEMDA_MCP_GATEWAY_ADMIN_TOKEN_FILE: tokenFile,
    MEMDA_MCP_GATEWAY_ORPHAN_GRACE_MS: '400',
  });
  t.after(async () => { await stopChild(child); fs.rmSync(dir, { recursive: true, force: true }); });
  await waitForReady(child);

  child.disconnect();

  // Grace expires with no adoption -> self-shutdown.
  const { code } = await child.exited;
  assert.equal(code, 0, 'the worker must exit cleanly once its orphan-grace window lapses unadopted');
  assert.match(child.output, /parent gone \(disconnect\) — orphan grace 400ms/);
  assert.match(child.output, /orphaned for >= 400ms with no adoption — shutting down/,
    'the exit must come from the orphan-grace expiry path');
});

test('RED-FIRST: flag OFF self-kills on the FIRST parent-gone signal (pins the pre-change behavior; proves the flag gates the orphan watch)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-admin-'));
  const configPath = writeConfig(dir, { port: 0 });
  const child = spawnGateway(configPath, { MEMDA_MCP_GATEWAY_SURVIVE: '0' });
  t.after(async () => { await stopChild(child); fs.rmSync(dir, { recursive: true, force: true }); });
  const { port } = await waitForReady(child);

  // Causal check: the worker is up and serving right before the FIRST (and
  // only) disconnect, so that disconnect is the only trigger for the exit.
  assert.equal((await httpGet(port, '/_healthz')).status, 200);
  assert.equal(child.exitCode, null);
  child.disconnect();
  const { code, signal } = await child.exited;

  // lib/parent-death.js exits 0 when onShutdown settles and exit(1) with a
  // "forcing exit" line when its shutdownDeadlineMs fires first. Code 0 with
  // no such line proves the graceful path ran, not the deadline.
  assert.equal(code, 0);
  assert.equal(signal, null);
  assert.doesNotMatch(child.output, /\[parent-death:mcp-gateway\] onShutdown did not finish/,
    'flag OFF must self-kill via the graceful parent-death path, not its forced-exit deadline');
  assert.doesNotMatch(child.output, /orphan grace/, 'flag OFF must not install the orphan-grace watch');
});

test('the gateway relies on parent-death\'s default shutdown deadline (3000 ms) and that deadline path exits 1', () => {
  // In-process seam: the flag-OFF gateway calls installParentDeathWatch
  // without shutdownDeadlineMs, so the DEFAULT is what bounds its shutdown.
  // Injected timers record the scheduled deadline without waiting on it.
  // eslint-disable-next-line global-require
  const { installParentDeathWatch } = require('../lib/parent-death');
  const timeouts = [];
  const exits = [];
  let disconnect = null;
  installParentDeathWatch({
    hasIpc: true,
    env: {},
    proc: { on: (event, fn) => { if (event === 'disconnect') disconnect = fn; } },
    onShutdown: () => new Promise(() => {}), // never settles: only the deadline can exit
    exit: (code) => exits.push(code),
    logger: { error() {} },
    setIntervalImpl: () => ({}),
    clearIntervalImpl: () => {},
    setTimeoutImpl: (fn, ms) => { timeouts.push({ fn, ms }); return {}; },
    clearTimeoutImpl: () => {},
  });

  disconnect();
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].ms, 3000, 'DEFAULT_SHUTDOWN_DEADLINE_MS must stay 3000');
  assert.deepEqual(exits, []);
  timeouts[0].fn();
  assert.deepEqual(exits, [1], 'the deadline path exits 1 — the code RED-FIRST asserts it did NOT take');
});

// child.disconnect() (used above) only closes the IPC pipe — it does NOT
// reparent the worker at the OS level, because the REAL parent (this test
// process) stays alive. Testing a genuine re-orphan cycle needs the worker's
// actual OS parent to die so process.ppid really becomes 1 (macOS/Linux
// reparent orphans to launchd/init, and that never reverses) — a fake
// "standin parent" process that forks the worker and then exits gives us
// that for real, without ever killing this test process itself.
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

test('adopt clears the orphan clock; a later (REAL) parent death re-arms it (multiple cycles)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-admin-'));
  const configPath = writeConfig(dir, { port: 0 });
  const tokenFile = path.join(dir, 'admin.token');
  const workerEnv = {
    ...process.env,
    MEMDA_MCP_GATEWAY_ADMIN_TOKEN_FILE: tokenFile,
    MEMDA_MCP_GATEWAY_ORPHAN_GRACE_MS: '600000', // long enough that only adopt/re-orphan matter, not expiry
    MEMDA_MCP_GATEWAY_ORPHAN_PPID_POLL_MS: '150', // fast re-detection for the test
  };
  const standinScript = writeStandinParentScript(dir, WORKER_PATH, [configPath], workerEnv);
  const standin = fork(standinScript, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let workerPid = null;
  t.after(async () => {
    // Best-effort teardown: the worker is no longer standin's/this test's
    // direct child by the time this runs — go through the admin endpoint
    // (we hold the token) and fall back to a direct signal.
    try {
      const token = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim() : null;
      const status = await getStatus(port).catch(() => null);
      if (token && status) await httpPost(port, '/_admin/shutdown', { Authorization: `Bearer ${token}` });
    } catch { /* expected: best-effort cleanup only */ }
    if (workerPid) { try { process.kill(workerPid, 'SIGKILL'); } catch { /* expected: already gone */ } }
    try { standin.kill('SIGKILL'); } catch { /* expected: already gone */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let relayedReady = null;
  let standinExitCode = null;
  standin.on('message', (m) => { if (m?.type === 'ready') relayedReady = m; });
  standin.once('exit', (code) => { standinExitCode = code; });
  await waitFor(() => relayedReady || standinExitCode !== null, {
    intervalMs: 25,
    label: 'relayed ready',
  });
  if (!relayedReady) throw new Error(`standin exited before relaying ready (${standinExitCode})`);
  const ready = relayedReady;
  const port = ready.port;
  await waitFor(() => fs.existsSync(tokenFile), { intervalMs: 20, label: 'admin token file written' });
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  workerPid = (await getStatus(port)).pid;
  assert.ok(workerPid > 0);

  // Real parent death: the standin exits, so the worker's process.ppid
  // genuinely becomes 1 (reparented to launchd/init) — not a simulated
  // IPC-only disconnect.
  standin.send({ type: 'die-now' });
  await waitFor(async () => (await getStatus(port)).orphaned === true, { intervalMs: 20, label: 'orphaned after real parent death' });

  const adoptRes = await httpPost(port, '/_admin/adopt', { Authorization: `Bearer ${token}` });
  assert.equal(adoptRes.status, 200);
  const afterAdopt = await getStatus(port);
  assert.equal(afterAdopt.orphaned, false, 'adopt must clear the orphan clock');
  assert.equal(afterAdopt.adoptedCount, 1);

  // Cycle 2: process.ppid is STILL 1 (real reparenting never reverses) — the
  // next fast ppid-poll tick re-detects it and re-arms orphan state on its
  // own, proving a SECOND orphan cycle works without a fresh parent death.
  await waitFor(async () => (await getStatus(port)).orphaned === true, { intervalMs: 20, label: 'orphaned again on the next ppid poll' });

  const adoptRes2 = await httpPost(port, '/_admin/adopt', { Authorization: `Bearer ${token}` });
  assert.equal(adoptRes2.status, 200);
  const afterAdopt2 = await getStatus(port);
  assert.equal(afterAdopt2.orphaned, false, 'the second adopt must ALSO clear the orphan clock');
  assert.equal(afterAdopt2.adoptedCount, 2, 'adoptedCount must increment across cycles');
});
