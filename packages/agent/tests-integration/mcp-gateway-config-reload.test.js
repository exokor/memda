'use strict';
// The gateway's config hot-reload — IPC {type:'reload'} verb and
// fs.watch-driven auto-reload, both validate-then-swap (nginx-style): a bad
// or missing config never tears down a working backend, it just flags
// configError/configMissing in /_status. Every test binds port 0 (OS-
// assigned) — nothing here ever touches 3456/3457/3458.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { fork } = require('node:child_process');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');

const WORKER_PATH = path.join(__dirname, '..', 'workers', 'mcp-gateway-process.js');
const ECHO_SERVER = path.join(__dirname, '..', 'tests', 'fixtures', 'mcp-downstream-echo-server.js');
const SLOW_SERVER = path.join(__dirname, '..', 'tests', 'fixtures', 'mcp-downstream-slow-server.js');

function writeConfig(configPath, config) {
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
}

// Atomic rewrite (write tmp -> rename over target) — the same mechanics
// atomicWriteFileSync (packages/agent/lib/client-config-lock.js) uses in production,
// which is exactly what the fs.watch path (test 'd' below) needs to prove it
// re-attaches across a rename rather than just a naive fs.watch that would
// keep working with an in-place edit.
function atomicRewriteConfig(configPath, config) {
  const tmpPath = `${configPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2));
  fs.renameSync(tmpPath, configPath);
}

function spawnGateway(configPath, extraEnv = {}) {
  return fork(WORKER_PATH, [configPath], {
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    serialization: 'json',
  });
}

// Already event-driven (child.once('message')/('exit')), never a sleep — and
// the deadline is the file's hang guard, not a verdict: forking a real
// worker process and having it load its modules can legitimately take much
// longer than any fixed short ceiling on a busy host, while a genuine hang
// still rejects with this label just under the file-level runner timeout.
function waitForReady(child, timeoutMs = hangGuardMsFor(__filename)) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for ready')), timeoutMs);
    child.once('message', (message) => {
      clearTimeout(timer);
      if (message?.type === 'ready') resolve(message);
      else reject(new Error(`unexpected first message: ${JSON.stringify(message)}`));
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`child exited before ready (${code ?? signal})`));
    });
  });
}

function httpGet(port, requestPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: requestPath }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
  });
}

async function getStatus(port) {
  const res = await httpGet(port, '/_status');
  assert.equal(res.status, 200);
  return JSON.parse(res.body);
}

function httpPostJson(port, requestPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: requestPath,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'content-length': Buffer.byteLength(payload),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function initSession(port, serverName) {
  const initResponse = await httpPostJson(port, `/mcp/${serverName}`, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'reload-test', version: '1.0.0' } },
  });
  assert.equal(initResponse.status, 200, `initialize against /mcp/${serverName} must 200`);
  const sessionId = initResponse.headers['mcp-session-id'];
  assert.ok(sessionId, 'must mint a session id');
  return sessionId;
}

function callEcho(port, serverName, sessionId, value) {
  return httpPostJson(port, `/mcp/${serverName}`, {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { value } },
  }, { 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-11-25' });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try { child.send({ type: 'shutdown' }); } catch { try { child.kill('SIGKILL'); } catch { /* expected */ } }
  try {
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, {
      intervalMs: 25,
      label: 'child exit after shutdown',
    });
  } catch {
    try { child.kill('SIGKILL'); } catch { /* expected: already exited before the force-kill deadline */ }
  }
}

test('reload verb: /_status reflects the new server set and reloadCount after {type:"reload"}', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-reload-'));
  const configPath = path.join(dir, 'mcp-gateway.json');
  writeConfig(configPath, { port: 0, servers: { svcA: { command: process.execPath, args: [ECHO_SERVER] } } });
  const child = spawnGateway(configPath);
  t.after(async () => { await stopChild(child); fs.rmSync(dir, { recursive: true, force: true }); });
  const { port } = await waitForReady(child);

  const before = await getStatus(port);
  assert.ok('svcA' in before.servers);
  assert.equal(before.reloadCount, 0);
  assert.equal(before.configMissing, false);
  assert.equal(before.configError, null);
  assert.equal(before.configPath, configPath);

  writeConfig(configPath, { port: 0, servers: { svcB: { command: process.execPath, args: [ECHO_SERVER] } } });
  child.send({ type: 'reload' });

  const after = await waitFor(async () => {
    const status = await getStatus(port);
    return status.reloadCount >= 1 ? status : null;
  }, { label: 'the reload verb applies the new server set' });
  assert.ok('svcB' in after.servers, 'new server set must include svcB');
  assert.ok(!('svcA' in after.servers), 'old server set must be gone after reload');
  assert.equal(after.reloadCount, 1);
  assert.equal(after.configError, null);

  // The NEW server actually works end-to-end post-reload.
  const sessionId = await initSession(port, 'svcB');
  const callResponse = await callEcho(port, 'svcB', sessionId, 'post-reload');
  assert.equal(callResponse.status, 200);
  assert.match(callResponse.body, /post-reload/);
});

test('corrupt config on reload: old backend keeps serving, configError is flagged', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-reload-corrupt-'));
  const configPath = path.join(dir, 'mcp-gateway.json');
  writeConfig(configPath, { port: 0, servers: { svcA: { command: process.execPath, args: [ECHO_SERVER] } } });
  const child = spawnGateway(configPath);
  t.after(async () => { await stopChild(child); fs.rmSync(dir, { recursive: true, force: true }); });
  const { port } = await waitForReady(child);

  // Prove svcA actually works BEFORE the corrupt reload attempt.
  const sessionId = await initSession(port, 'svcA');
  const preResponse = await callEcho(port, 'svcA', sessionId, 'before-corrupt');
  assert.equal(preResponse.status, 200);

  fs.writeFileSync(configPath, '{ this is not valid json');
  child.send({ type: 'reload' });

  const afterInvalid = await waitFor(async () => {
    const status = await getStatus(port);
    return status.configError ? status : null;
  }, { label: 'the corrupt reload flags configError' });
  assert.equal(afterInvalid.reloadCount, 0, 'a rejected reload must not bump reloadCount');
  assert.ok('svcA' in afterInvalid.servers, 'the OLD backend must still be reported/serving');
  assert.equal(afterInvalid.configMissing, false);

  // The old backend must still actually work — not just still be LISTED.
  const postResponse = await callEcho(port, 'svcA', sessionId, 'after-corrupt');
  assert.equal(postResponse.status, 200);
  assert.match(postResponse.body, /after-corrupt/);
});

test('missing config on reload: configMissing is flagged, old backend keeps serving', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-reload-missing-'));
  const configPath = path.join(dir, 'mcp-gateway.json');
  writeConfig(configPath, { port: 0, servers: { svcA: { command: process.execPath, args: [ECHO_SERVER] } } });
  const child = spawnGateway(configPath);
  t.after(async () => { await stopChild(child); fs.rmSync(dir, { recursive: true, force: true }); });
  const { port } = await waitForReady(child);

  const sessionId = await initSession(port, 'svcA');
  await callEcho(port, 'svcA', sessionId, 'before-delete'); // warms svcA

  fs.rmSync(configPath);
  child.send({ type: 'reload' });

  const afterMissing = await waitFor(async () => {
    const status = await getStatus(port);
    return status.configMissing ? status : null;
  }, { label: 'the missing reload flags configMissing' });
  assert.equal(afterMissing.reloadCount, 0, 'a missing config must not bump reloadCount');
  assert.ok('svcA' in afterMissing.servers, 'the OLD backend must still be reported/serving');

  const postResponse = await callEcho(port, 'svcA', sessionId, 'after-delete');
  assert.equal(postResponse.status, 200);
  assert.match(postResponse.body, /after-delete/);
});

test('fs.watch: an atomic config rewrite with NO IPC message still reloads within ~2s', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-reload-watch-'));
  const configPath = path.join(dir, 'mcp-gateway.json');
  writeConfig(configPath, { port: 0, servers: { svcA: { command: process.execPath, args: [ECHO_SERVER] } } });
  const child = spawnGateway(configPath);
  t.after(async () => { await stopChild(child); fs.rmSync(dir, { recursive: true, force: true }); });
  const { port } = await waitForReady(child);

  const before = await getStatus(port);
  assert.equal(before.reloadCount, 0);

  atomicRewriteConfig(configPath, { port: 0, servers: { svcC: { command: process.execPath, args: [ECHO_SERVER] } } });
  // Deliberately no IPC message — this must reload purely off fs.watch.

  const after = await waitFor(async () => {
    const status = await getStatus(port);
    return status.reloadCount >= 1 ? status : null;
  }, { label: 'the fs.watch-driven reload applies the new server set' });
  assert.ok('svcC' in after.servers, 'fs.watch-driven reload must pick up the new server set');
  assert.equal(after.reloadCount, 1);
});

test('gate can be disabled: MEMDA_GATEWAY_CONFIG_RELOAD=0 disables both the IPC verb watcher install and fs.watch', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-reload-gated-'));
  const configPath = path.join(dir, 'mcp-gateway.json');
  writeConfig(configPath, { port: 0, servers: { svcA: { command: process.execPath, args: [ECHO_SERVER] } } });
  const child = spawnGateway(configPath, { MEMDA_GATEWAY_CONFIG_RELOAD: '0' });
  t.after(async () => { await stopChild(child); fs.rmSync(dir, { recursive: true, force: true }); });
  const { port } = await waitForReady(child);

  atomicRewriteConfig(configPath, { port: 0, servers: { svcB: { command: process.execPath, args: [ECHO_SERVER] } } });
  child.send({ type: 'reload' }); // must be a no-op — gate is off, no listener installed

  // No wait needed: with the gate off, workers/mcp-gateway-process.js never
  // installs a 'reload' message listener at all (it's a startup-time
  // conditional, not a race against processing time), so the message is
  // inert by construction — there is nothing to await before checking.
  const status = await getStatus(port);
  assert.equal(status.reloadCount, 0);
  assert.ok('svcA' in status.servers, 'gate OFF must keep serving the ORIGINAL config');
  assert.ok(!('svcB' in status.servers));
});

test('reload never interrupts an in-flight call: a slow call started before reload completes normally', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-reload-inflight-'));
  const configPath = path.join(dir, 'mcp-gateway.json');
  writeConfig(configPath, {
    port: 0,
    servers: { svcSlow: { command: process.execPath, args: [SLOW_SERVER], env: { SLOW_MS: '1200' } } },
  });
  const child = spawnGateway(configPath);
  t.after(async () => { await stopChild(child); fs.rmSync(dir, { recursive: true, force: true }); });
  const { port } = await waitForReady(child);

  const sessionId = await initSession(port, 'svcSlow');

  // Kick off a slow call (1.2s) but don't await it yet.
  const inFlight = callEcho(port, 'svcSlow', sessionId, 'in-flight-value');

  // Wait for the call to actually be IN FLIGHT (the gateway's own per-server
  // toolCalls counter is bumped the moment the tools/call reaches svcSlow —
  // its handler then sleeps 1.2s), then reload mid-call — to a DIFFERENT
  // server name, so the reload swaps the backend the in-flight call's own
  // manager instance is NOT part of the new routing table at all. A fixed
  // sleep here would be a load-dependent window.
  await waitFor(async () => {
    const status = await getStatus(port);
    return status.servers?.svcSlow?.toolCalls >= 1;
  }, { label: 'the slow call is in flight at svcSlow' });
  writeConfig(configPath, {
    port: 0,
    servers: { svcOther: { command: process.execPath, args: [ECHO_SERVER] } },
  });
  child.send({ type: 'reload' });

  const afterReload = await waitFor(async () => {
    const status = await getStatus(port);
    return status.reloadCount >= 1 ? status : null;
  }, { label: 'the mid-call reload swaps the routing table' });
  assert.ok('svcOther' in afterReload.servers);
  assert.ok(!('svcSlow' in afterReload.servers), 'reload must have already swapped the routing table');

  // The call that started against the OLD backend must still complete
  // successfully — reload must never kill it mid-flight.
  const result = await inFlight;
  assert.equal(result.status, 200, 'in-flight call must complete successfully despite the reload');
  assert.match(result.body, /in-flight-value/);
});

// ── A filesystem event table can overflow and fs.watch can silently
// stop delivering events, so a config change would never be applied. Both
// config watchers (packages/agent/lib/config-watcher.js and this
// worker's installConfigWatcher) carry a stat-poll backstop beside fs.watch.
// That backstop's `fs.watchFile` — whose shared StatWatcher
// was the old tests' causal peer barrier — was replaced with the applied-stamp poll in
// packages/agent/lib/applied-file-stamp.js, driven by `setInterval`. The barrier below
// is rewritten accordingly; there is no sleep and no timing assumption. These
// tests stub fs.watch so it never fires, and prove: the poll alone still drives
// the debounced change handler, the two paths collapse into ONE handler
// call, the default stays 5000 ms, and stop() unregisters the poll.

const { ConfigWatcher } = require('../lib/config-watcher');
const { readStamped } = require('../lib/applied-file-stamp');
const { installConfigWatcher } = require('../workers/mcp-gateway-process');

// A watcher handle whose events never arrive — exactly the failure mode an
// fseventsd event-table overflow produces.
function deafWatcher() {
  return { on() { return this; }, close() {} };
}

// Records the applied-stamp poll's registration without changing its
// behaviour: the real setInterval still runs (so the watcher polls exactly as
// in production), and the handle it returns is the exact one stop() must clear
// — the causal replacement for the old shared-StatWatcher peer barrier.
function recordPollIntervals(t) {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const polls = { ms: [], handles: [], cleared: [] };
  t.mock.method(globalThis, 'setInterval', (fn, ms) => {
    const handle = realSetInterval(fn, ms);
    polls.ms.push(ms);
    polls.handles.push(handle);
    return handle;
  });
  t.mock.method(globalThis, 'clearInterval', (handle) => {
    polls.cleared.push(handle);
    return realClearInterval(handle);
  });
  return polls;
}

// With the mock clock on, `waitFor` must not be used (it polls through
// setTimeout). The poll tick's fs.stat is REAL (libuv threadpool), so its
// callback lands after an unknown number of event-loop turns -- a turn budget
// failed under a loaded commit gate. Await the callback itself instead:
// the test resolves when the poll has actually reported, and a genuine hang is
// caught by the file timeout.
function signal() {
  let fire;
  const fired = new Promise((resolve) => { fire = resolve; });
  return { fire, fired };
}

test('ConfigWatcher reloads via the applied-stamp poll when fs.watch is deaf', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-config-watcher-poll-'));
  const configPath = path.join(dir, 'memda-config.json');
  const polls = recordPollIntervals(t);
  t.mock.method(fs, 'watch', () => deafWatcher()); // never emits

  const watcher = new ConfigWatcher({ configPath, pollMs: 200 }); // fast poll for the test
  t.after(() => { watcher.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  watcher.start();
  assert.equal(
    watcher.getConfig(),
    null,
    'no config has been read yet: the initial file is still missing (expected diagnostic)',
  );
  assert.deepEqual(polls.ms, [200], 'start() registers exactly one poll, at the requested interval');

  const reloads = [];
  watcher.on('change', (config) => reloads.push(config));

  writeConfig(configPath, { intervals: { tick: 1000 } });
  const created = await waitFor(() => reloads[0], {
    label: 'the applied-stamp poll loads the newly created config',
  });
  assert.equal(created.intervals.tick, 1000);

  atomicRewriteConfig(configPath, { intervals: { tick: 2000 }, padding: 'x'.repeat(64) });
  const reloaded = await waitFor(() => reloads[1], {
    label: 'the applied-stamp poll reloads the changed config',
  });
  assert.equal(reloaded.intervals.tick, 2000);

  // After stop() the poll is unregistered. The proof is causal — the
  // handle clearInterval received is the very one setInterval returned — since
  // the shared StatWatcher the old proof rode does not exist any more.
  watcher.stop();
  assert.equal(polls.cleared.length, 1, 'stop() must unregister the poll exactly once');
  assert.equal(polls.cleared[0], polls.handles[0], 'the handle cleared is the one setInterval returned');
  assert.equal(watcher._poller, null, 'the poll is released');
  assert.equal(reloads.length, 2, 'no handler call may arrive after stop()');
});

test('a change seen by both fs.watch and the applied-stamp poll calls the handler exactly once', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-config-watcher-both-'));
  const configPath = path.join(dir, 'memda-config.json');
  writeConfig(configPath, { intervals: { tick: 1 } });

  let watchCallback = null;
  t.mock.method(fs, 'watch', (watchedPath, callback) => { watchCallback = callback; return deafWatcher(); });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const watcher = new ConfigWatcher({ configPath, pollMs: 200 });
  t.after(() => watcher.stop());
  watcher.start();
  const calls = [];
  watcher.on('change', () => calls.push(1));

  // Both paths funnel through the ONE debounce; counting the calls into it is
  // how the poll path — whose fs.stat is real — is observed to have landed.
  let schedules = 0;
  const pollLanded = signal();
  const scheduleChange = watcher._scheduleChange.bind(watcher);
  watcher._scheduleChange = () => { schedules += 1; if (schedules === 2) pollLanded.fire(); scheduleChange(); };

  writeConfig(configPath, { intervals: { tick: 2 }, padding: 'y'.repeat(64) });
  watchCallback('change'); // fs.watch path fires...
  t.mock.timers.tick(200); // ...and the poll's interval sees the same rewrite
  await pollLanded.fired;
  assert.equal(schedules, 2, 'the poll tick must report the same rewrite the fs.watch path saw');

  t.mock.timers.tick(499); // still inside the single debounce window
  assert.equal(calls.length, 0, 'neither path may call the handler inside the debounce window');
  t.mock.timers.tick(1); // the watcher's own debounce window elapses
  assert.equal(calls.length, 1, 'the debounce must collapse both paths into one handler call');
  t.mock.timers.tick(5000);
  assert.equal(calls.length, 1, 'no second call may follow the debounce');
});

test('both config watchers poll every 5000ms by default (override is opt-in)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-config-watcher-default-'));
  const configPath = path.join(dir, 'memda-config.json');
  writeConfig(configPath, {});
  const polls = recordPollIntervals(t);
  t.mock.method(fs, 'watch', () => deafWatcher());
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const watcher = new ConfigWatcher({ configPath }); // pollMs omitted -> default
  watcher.start();
  const gatewayWatcher = installConfigWatcher(configPath, () => undefined); // pollMs omitted -> default
  t.after(() => { watcher.stop(); gatewayWatcher.stop(); });

  assert.equal(polls.ms.length, 2, 'both watchers must register exactly one poll');
  assert.deepEqual(polls.ms, [5000, 5000], 'the default poll interval is 5000ms for both');
  // No-arg construction still watches the real memda-config.json.
  assert.equal(new ConfigWatcher()._configPath, path.join(__dirname, '..', 'memda-config.json'));

  // "Registered ONCE, not on every reattach": re-entering start() (what
  // _reattach() does after an atomic write) must not stack a second poll.
  watcher.start();
  assert.equal(polls.ms.length, 2, 're-entering start() must not register a second poll');
});

test('the mcp-gateway config watcher also reloads via the applied-stamp poll', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-reload-poll-'));
  const configPath = path.join(dir, 'mcp-gateway.json');
  const polls = recordPollIntervals(t);
  t.mock.method(fs, 'watch', () => deafWatcher()); // never emits

  const reloads = [];
  const watcher = installConfigWatcher(configPath, () => reloads.push(Date.now()), 200);
  t.after(() => { watcher.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(polls.ms, [200], 'the gateway watcher registers exactly one poll, at the requested interval');

  // Starts against a missing config (main() would normally hand the watcher the
  // stamp of the bytes it applied; the default here is 'missing', as for a
  // first-ever run), then that path is created and rewritten — only the poll
  // can see either.
  writeConfig(configPath, { port: 0, servers: { svcA: { command: process.execPath, args: [ECHO_SERVER] } } });
  await waitFor(() => reloads.length === 1, {
    label: 'creating the missing config file drives the gateway onChange',
  });

  atomicRewriteConfig(configPath, {
    port: 0,
    servers: { svcB: { command: process.execPath, args: [ECHO_SERVER] } },
    padding: 'x'.repeat(64),
  });
  await waitFor(() => reloads.length >= 2, {
    label: 'the applied-stamp poll drives the gateway onChange',
  });
  assert.equal(reloads.length, 2, 'the file creation and one atomic rewrite must each produce exactly one onChange');

  watcher.stop();
  assert.equal(polls.cleared.length, 1, 'stop() must unregister the gateway poll');
  assert.equal(polls.cleared[0], polls.handles[0], 'the handle cleared is the one setInterval returned');
});

test('the gateway watcher collapses both paths into one onChange', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-reload-both-'));
  const configPath = path.join(dir, 'mcp-gateway.json');
  writeConfig(configPath, {});

  let watchCallback = null;
  t.mock.method(fs, 'watch', (watchedPath, callback) => { watchCallback = callback; return deafWatcher(); });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const calls = [];
  // The stamp the caller applied, and a count of the distinct stamps the poll
  // evaluated — the observable proof that the poll tick really saw the rewrite.
  let appliedStamp = readStamped(configPath).stamp;
  let observed = 0;
  const evaluated = signal();
  const watcher = installConfigWatcher(configPath, () => calls.push(1), 200, () => {
    observed += 1;
    evaluated.fire();
    return appliedStamp;
  });
  t.after(() => watcher.stop());

  writeConfig(configPath, { servers: { svcA: { command: process.execPath, args: [ECHO_SERVER] } } });
  watchCallback('change'); // fs.watch path fires...
  t.mock.timers.tick(200); // ...and the poll's interval sees the same rewrite
  await evaluated.fired;
  assert.equal(observed, 1, 'the poll tick must evaluate the rewritten stamp exactly once');

  t.mock.timers.tick(399); // still inside the gateway's own debounce window
  assert.equal(calls.length, 0, 'neither path may call onChange inside the debounce window');
  t.mock.timers.tick(1);
  assert.equal(calls.length, 1, 'the debounce must collapse both paths into one onChange');
  t.mock.timers.tick(5000);
  assert.equal(calls.length, 1, 'no second onChange may follow the debounce');
});

