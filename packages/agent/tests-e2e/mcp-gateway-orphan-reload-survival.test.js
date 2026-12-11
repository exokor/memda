'use strict';
// Proves the specific defect fixed by
// this change — an adopted gateway worker used to kill itself on its FIRST
// config reload after adoption, because process.send() (called from
// sendStatus()) throws ERR_IPC_CHANNEL_CLOSED once the real OS parent is
// gone, and that throw had no uncaughtException handler.
//
// Parent-death simulation follows tests-e2e/mcp-gateway-survival-soak.test.js:
// a REAL "standin parent" process (a tiny forked script) forks the actual
// worker and then exits — this gives the worker a GENUINE OS-level
// disconnect (process.connected really flips to false) rather than a
// same-process simulation. The bug this change fixes only reproduces with a
// truly dead channel: `process.send` stays a function after disconnect, so
// only a live standin-parent exit (not `child.disconnect()`) proves it.
//
// Every port here is OS-assigned (0); every worker/admin-token/HOME path
// lives under a temp dir. Nothing ever touches 3456/3457/3458.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { fork } = require('node:child_process');
const { waitFor } = require('../../../tools/wait-for');

const WORKER_PATH = path.join(__dirname, '..', 'workers', 'mcp-gateway-process.js');
const STUB_BACKEND_PATH = path.join(__dirname, '..', 'tests', 'fixtures', 'mcp-gateway-stub-backend.js');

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
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: requestPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', () => resolve({ status: 0, body: '' }));
  });
}

function httpPost(port, requestPath, headers = {}) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: requestPath, method: 'POST', headers: { ...headers, 'Content-Length': 0 } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', () => resolve({ status: 0, body: '' }));
    req.end();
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
  await httpPost(port, '/_admin/shutdown', { Authorization: `Bearer ${token}` });
}

const SURVIVOR_PATH = path.join(__dirname, '..', 'lib', 'mcp-gateway-survivor.js');

test('structural: the worker has NO direct process.send( site; the survivor lib has exactly one', () => {
  const worker = fs.readFileSync(WORKER_PATH, 'utf8');
  const lib = fs.readFileSync(SURVIVOR_PATH, 'utf8');
  assert.equal((worker.match(/process\.send\(/g) || []).length, 0, 'every worker send must route through sendToParent()');
  assert.equal((lib.match(/process\.send\(/g) || []).length, 1, 'sendToParent() is the single process.send call site');
  assert.match(worker, /sendToParent\(\{\s*type: 'status'/, 'sendStatus routes through sendToParent');
  assert.match(worker, /sendToParent\(\{\s*type: 'ready'/, 'the ready message routes through sendToParent');
  assert.match(worker, /installSurvivorGuards\(\);/, 'survivor guards are installed in the survive branch');
});

test('an adopted worker survives its FIRST post-adoption config reload (dead IPC channel)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-reload-survival-'));
  const configPath = writeConfig(dir, { port: 0 });
  const tokenFile = path.join(dir, 'admin.token');
  const workerEnv = { ...process.env, MEMDA_MCP_GATEWAY_ADMIN_TOKEN_FILE: tokenFile };
  const standinScript = writeStandinParentScript(dir, WORKER_PATH, [configPath], workerEnv);
  const standin = fork(standinScript, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let port = null;
  t.after(async () => {
    if (port) await stopWorkerByAdmin(port, tokenFile).catch(() => {});
    try { standin.kill('SIGKILL'); } catch { /* expected: already gone */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let relayedReady = null;
  let standinExitCode = null;
  standin.on('message', (m) => { if (m?.type === 'ready') relayedReady = m; });
  standin.once('exit', (code) => { standinExitCode = code; });
  // No deadline: the wait ends on the relayed ready message or on the standin's
  // exit (its own terminal event), and the e2e hang guard bounds a genuine hang.
  await waitFor(() => relayedReady || standinExitCode !== null, {
    intervalMs: 25,
    label: 'relayed ready',
  });
  if (!relayedReady) throw new Error(`standin exited before relaying ready (${standinExitCode})`);
  port = relayedReady.port;
  await waitFor(() => fs.existsSync(tokenFile), { label: 'admin token file written' });

  // Real parent death: the standin process itself exits, which is the only
  // way to make process.connected really flip to false in the worker (see
  // module header comment — child.disconnect() would NOT reproduce the bug).
  standin.send({ type: 'die-now' });
  await waitFor(async () => {
    const s = await getStatus(port);
    return s && s.orphaned === true;
  }, { label: 'worker re-marks itself orphaned' });

  // Now rewrite the config with a real change while the worker is orphaned
  // (no live parent). Before this change, reloadConfig()'s sendStatus() call
  // here would throw ERR_IPC_CHANNEL_CLOSED uncaught and silently kill the
  // worker.
  fs.writeFileSync(configPath, JSON.stringify({ port: 0, servers: {} }));

  await waitFor(async () => {
    const s = await getStatus(port);
    return s && s.reloadCount === 1;
  }, { label: 'the orphaned worker applies its config reload' });

  const healthAfterReload = await httpGet(port, '/_healthz');
  assert.equal(healthAfterReload.status, 200, 'the worker must still be alive and serving after its first post-adoption reload');

  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  const adoptRes = await httpPost(port, '/_admin/adopt', { Authorization: `Bearer ${token}` });
  assert.equal(adoptRes.status, 200);
  const statusAfterAdopt = await getStatus(port);
  assert.equal(statusAfterAdopt.adoptedCount, 1);
  assert.equal(statusAfterAdopt.orphaned, false);

  const shutdownRes = await httpPost(port, '/_admin/shutdown', { Authorization: `Bearer ${token}` });
  assert.equal(shutdownRes.status, 200);
  await waitFor(async () => (await httpGet(port, '/_healthz')).status === 0, { label: 'worker stops serving after admin shutdown' });
});

test('a genuinely uncaught error in a surviving worker appends one crash-log line and exits(1)', async (t) => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-crashlog-home-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-crashlog-'));
  const configPath = writeConfig(dir, { port: 0, backendModule: STUB_BACKEND_PATH });
  const workerEnv = {
    ...process.env,
    HOME: tempHome,
    MEMDA_TEST_MCP_GATEWAY_STUB_THROW_MS: '250',
  };
  const child = fork(WORKER_PATH, [configPath], {
    env: workerEnv,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    serialization: 'json',
  });
  t.after(() => {
    if (child.exitCode === null && !child.killed) { try { child.kill('SIGKILL'); } catch { /* expected: already gone */ } }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  {
    let readyMsg = null;
    let exitedEarly = null;
    child.once('message', (m) => { if (m?.type === 'ready') readyMsg = m; });
    child.once('exit', (code) => { exitedEarly = code; });
    // No deadline: the ready message or the child's exit ends the wait first.
    await waitFor(() => readyMsg || exitedEarly !== null, { intervalMs: 25, label: 'worker ready' });
    if (!readyMsg) throw new Error(`worker exited before ready (${exitedEarly})`);
  }

  let workerExitCode = null;
  child.once('exit', (code) => { workerExitCode = code; });
  // No deadline: the forced crash is the terminal event, and the e2e hang guard
  // bounds the wait if the worker never exits.
  await waitFor(() => workerExitCode !== null, {
    intervalMs: 25,
    label: 'forced crash exit',
  });
  const exitCode = workerExitCode;
  assert.equal(exitCode, 1, 'an uncaught exception must still exit(1) — never keep the process alive');

  const crashLogPath = path.join(tempHome, '.memda', 'logs', 'mcp-gateway-crash.log');
  await waitFor(() => fs.existsSync(crashLogPath), { label: 'crash log written' });
  const lines = fs.readFileSync(crashLogPath, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 1, 'exactly one crash-log line for the one forced crash');
  const entry = JSON.parse(lines[0]);
  assert.equal(typeof entry.ts, 'string');
  assert.equal(entry.pid, child.pid);
  assert.ok(entry.message.includes('forced throwOnTimerMs crash'));
  assert.ok(entry.stack, 'stack must be recorded');
});
