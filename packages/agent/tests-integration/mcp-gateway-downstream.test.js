'use strict';
// Unit coverage for
// packages/agent/lib/mcp-gateway-downstream.js
// against real (fixture) stdio MCP children — no mocked SDK transport, no
// user servers (npx context7/playwright, codebase-memory binary) are ever
// spawned here. One worker-integration test lives at the bottom, forking the
// real packages/agent/workers/mcp-gateway-process.js with a `servers` config pointing
// at the echo fixture.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { fork } = require('node:child_process');
const { createDownstreamManager } = require('../lib/mcp-gateway-downstream');
const { waitFor } = require('../../../tools/wait-for');

const FIXTURES = path.join(__dirname, '..', 'tests', 'fixtures');
const ECHO = path.join(FIXTURES, 'mcp-downstream-echo-server.js');
const CRASHY = path.join(FIXTURES, 'mcp-downstream-crashy-server.js');
const SLOW = path.join(FIXTURES, 'mcp-downstream-slow-server.js');
const FAT = path.join(FIXTURES, 'mcp-downstream-fat-server.js');
const LIST_CHANGED = path.join(FIXTURES, 'mcp-downstream-list-changed-server.js');
const NODE = process.execPath;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-downstream-'));
}

// Waits here are tools/wait-for.js `waitFor(predicate, { label })` with NO
// deadline: the enclosing test's hang guard is the only
// ceiling. Their predicates poll REAL manager state transitions (child spawn ->
// 'warm', reap -> 'cold'), which are genuine subprocess-scheduling work, not a
// fixed sleep standing in for an event — a per-call ceiling is exactly what
// made this file load-dependent (a busy 16-core host can take seconds, not
// milliseconds, to schedule a spawned child).

// Every test builds its own manager so idle timers / RSS pollers from one
// test can never leak into the next; `t.after` always shuts it down.
function makeManager(t, options) {
  const manager = createDownstreamManager(options);
  t.after(async () => { await manager.shutdown(); });
  return manager;
}

test('lazy gate: inventory() with a primed cache returns tools with ZERO children spawned; first callTool spawns exactly one', async (t) => {
  const dir = tmpDir();
  const inventoryCachePath = path.join(dir, 'inventory.json');
  const cachedTools = [{ name: 'echo', description: 'primed', inputSchema: { type: 'object', properties: {} } }];
  fs.writeFileSync(inventoryCachePath, JSON.stringify({ echo1: { serverName: 'echo1', tools: cachedTools, cachedAt: Date.now() } }));

  const manager = makeManager(t, {
    servers: { echo1: { class: 'shared', command: NODE, args: [ECHO], idleMs: 600000 } },
    inventoryCachePath,
    minIdleMs: 0,
  });

  const tools = await manager.inventory('echo1');
  assert.deepEqual(tools, cachedTools);
  assert.equal(manager._debug.keyStates.size, 0, 'inventory() must not have created any downstream key state at all');

  const result = await manager.callTool('echo1', 'sess-1', { name: 'echo', arguments: { value: 'first-call' } });
  assert.match(result.content[0].text, /first-call/);
  assert.equal(manager._debug.keyStates.size, 1, 'exactly one downstream child key after the first callTool');
  const [state] = [...manager._debug.keyStates.values()];
  assert.equal(state.state, 'warm');
  assert.ok(state.pid > 0);
});

test("FAILING-WITHOUT-FIX proof (per-session scope): serving inventory through ensureWarm (the bug the guard forbids) DOES spawn — inventory() alone still doesn't for 'per-session' servers", async (t) => {
  // This scopes the "warm on cold inventory" behavior to 'shared'
  // servers only (see mcp-gateway-downstream.js's inventory(), file header).
  // 'per-session' servers have no single "the server" child to warm without
  // a sessionId, so the original no-spawn guard for inventory() still
  // applies to them — this test now demonstrates that guard on a
  // 'per-session' server instead of 'shared' (which this deliberately
  // changed, see the next test below).
  const dir = tmpDir();
  const inventoryCachePath = path.join(dir, 'inventory.json'); // no cache primed
  const manager = makeManager(t, {
    servers: { iso1: { class: 'per-session', command: NODE, args: [ECHO], idleMs: 600000 } },
    inventoryCachePath,
    minIdleMs: 0,
  });

  const tools = await manager.inventory('iso1'); // real (fixed) code path
  assert.deepEqual(tools, [], "'per-session' inventory() still returns [] cold, unchanged by this change");
  assert.equal(manager._debug.keyStates.size, 0, 'the real inventory() path spawns nothing for per-session servers');

  // The naive "inventory-through-ensureWarm" path: ask for a tool call just
  // to force a warm child, the way a buggy tools/list handler would.
  await manager.callTool('iso1', 'naive-probe', { name: 'echo', arguments: {} });
  assert.equal(manager._debug.keyStates.size, 1, 'the naive path DOES spawn — proving the assertion above is meaningful, not vacuous');
});

test('cold-no-inventory on a shared server now warms itself and returns the REAL list instead of []', async (t) => {
  const dir = tmpDir();
  const inventoryCachePath = path.join(dir, 'inventory.json');
  const manager = makeManager(t, {
    servers: { echo1: { class: 'shared', command: NODE, args: [ECHO], idleMs: 600000 } },
    inventoryCachePath,
    minIdleMs: 0,
  });

  assert.equal(fs.existsSync(inventoryCachePath), false, 'no cache file should exist yet');

  const tools = await manager.inventory('echo1');
  assert.equal(tools.length, 1, 'cold inventory() now warms and returns the real tool list, not []');
  assert.equal(tools[0].name, 'echo');
  assert.equal(manager._debug.keyStates.size, 1, 'exactly one child was warmed to answer the cold inventory() call');

  const persisted = JSON.parse(fs.readFileSync(inventoryCachePath, 'utf8'));
  assert.equal(persisted.echo1.tools.length, 1);
  assert.equal(persisted.echo1.tools[0].name, 'echo');
  assert.equal(typeof persisted.echo1.cachedAt, 'number');

  // A second inventory() call now hits the cache — no additional spawn.
  const again = await manager.inventory('echo1');
  assert.equal(again.length, 1);
  assert.equal(manager._debug.keyStates.size, 1, 'a cache hit never spawns a second child');
});

test('cold-no-inventory throws MCP_GATEWAY_COLD_NO_INVENTORY (not []) when the shared server cannot be warmed', async (t) => {
  const dir = tmpDir();
  const manager = makeManager(t, {
    servers: { broken1: { class: 'shared', command: path.join(dir, 'does-not-exist-binary'), idleMs: 600000 } },
    inventoryCachePath: path.join(dir, 'inventory.json'),
    minIdleMs: 0,
  });

  await assert.rejects(manager.inventory('broken1'), (error) => {
    assert.equal(error.code, 'MCP_GATEWAY_COLD_NO_INVENTORY');
    return true;
  });
  assert.equal(fs.existsSync(path.join(dir, 'inventory.json')), false, 'a failed warm must never fabricate a cache entry');
});

test('idle reap + re-warm; an in-flight call blocks reap', async (t) => {
  const dir = tmpDir();
  const manager = makeManager(t, {
    servers: { slow1: { class: 'shared', command: NODE, args: [SLOW], env: { SLOW_MS: '900' }, idleMs: 150 } },
    inventoryCachePath: path.join(dir, 'inventory.json'),
    minIdleMs: 0,
  });

  const callPromise = manager.callTool('slow1', 'sess-1', { name: 'echo', arguments: {} });
  // Wait for the spawn itself to land (node startup can take >150ms on its
  // own) before timing the idle window against the call, so the idle timer
  // firing mid-call isn't confused with "still spawning".
  await waitFor(() => {
    const state = manager._debug.keyStates.get('slow1');
    return Boolean(state && state.state === 'warm');
  }, { label: "gateway child slow1 reaches 'warm'" });
  // REPLACE_SLEEP_WITH_WAITFOR: the idle timer (150ms) must fire well
  // before the 900ms call finishes. Rather than bounding the poll to a fixed
  // sub-900ms wall-clock window (load-dependent: both the idle timer and the
  // call's own completion are equally subject to host-scheduling delay, so a
  // tight budget doesn't prove ordering, it just proves "the host was fast
  // enough today"), race the flag against the call settling and assert the
  // STRUCTURAL order directly: the flag must flip before the call resolves.
  let callSettledFirst = false;
  callPromise.then(() => { callSettledFirst = true; }, () => { callSettledFirst = true; });
  await waitFor(() => manager._debug.keyStates.get('slow1')?.pendingIdleReap === true, {
    label: 'the idle timer fires and is deferred by the in-flight call',
  });
  const stateDuringCall = manager._debug.keyStates.get('slow1');
  assert.equal(callSettledFirst, false, 'the idle-reap flag must be observed before the in-flight call settles, not after');
  assert.equal(stateDuringCall.state, 'warm', 'in-flight call must still be warm — reap was deferred, not skipped-forever');
  assert.equal(stateDuringCall.pendingIdleReap, true, 'the idle timer fired but was deferred because inFlight > 0');

  const firstPid = stateDuringCall.pid;
  await callPromise;

  // Once inFlight hit 0, the deferred reap should fire (maybeReapAfterCall).
  await waitFor(() => manager._debug.keyStates.get('slow1').state === 'cold', {
    label: 'the deferred idle reap lands once inFlight returns to 0',
  });

  const result2 = await manager.callTool('slow1', 'sess-2', { name: 'echo', arguments: {} });
  assert.ok(result2.content[0].text);
  const secondPid = manager._debug.keyStates.get('slow1').pid;
  assert.notEqual(firstPid, secondPid, 'a fresh spawn after reap must be a different process');
});

test('crash mid-call rejects the in-flight call; next call re-warms and succeeds', async (t) => {
  const dir = tmpDir();
  const manager = makeManager(t, {
    servers: { slow2: { class: 'shared', command: NODE, args: [SLOW], env: { SLOW_MS: '2000' }, idleMs: 600000 } },
    inventoryCachePath: path.join(dir, 'inventory.json'),
    minIdleMs: 0,
  });

  const callPromise = manager.callTool('slow2', 'sess-1', { name: 'echo', arguments: {} });
  await waitFor(() => {
    const state = manager._debug.keyStates.get('slow2');
    return Boolean(state && state.state === 'warm' && state.pid);
  }, { label: "gateway child slow2 reaches 'warm' with a pid" });
  const pid = manager._debug.keyStates.get('slow2').pid;
  process.kill(pid, 'SIGKILL');

  await assert.rejects(callPromise, /crashed mid-call/);

  await waitFor(() => manager._debug.keyStates.get('slow2').state === 'cold', {
    label: 'the SIGKILLed child is observed cold',
  });
  const state = manager._debug.keyStates.get('slow2');
  assert.equal(state.crashes, 1);
  assert.equal(state.backoff.failures, 0, 'a runtime crash must NOT feed the spawn-failure backoff counter');

  // Next call transparently re-warms (no eager respawn happened above —
  // process count only grows again because we call again here).
  const result = await manager.callTool('slow2', 'sess-2', { name: 'echo', arguments: {} });
  assert.ok(result.content[0].text);
});

test('spawn-fail backoff: nonexistent command errors, immediate retry also backs off, success after the window resets it', async (t) => {
  const dir = tmpDir();
  // The backoff window is a production clock read — lib/mcp-gateway-downstream.js:450
  // and :481 both call Date.now() directly — so drive it with a mocked Date
  // (the "production timer in-process" row) instead of waiting out
  // the real 60 ms window. Only `Date` is faked: the manager's other guards
  // (withTimeout's real setTimeout, the idle/reap timers) keep running on the
  // real event loop, which is what the spawned child needs.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const servers = { flaky: { class: 'shared', command: '/nonexistent/mcp-gateway-fixture-binary', args: [], idleMs: 600000 } };
  const manager = makeManager(t, {
    servers,
    inventoryCachePath: path.join(dir, 'inventory.json'),
    minIdleMs: 0,
    backoffBaseMs: 60,
    backoffMaxMs: 400,
  });

  await assert.rejects(
    manager.callTool('flaky', 'sess-1', { name: 'echo', arguments: {} }),
    /ENOENT|no such file/i,
  );
  const state = manager._debug.keyStates.get('flaky');
  assert.equal(state.backoff.failures, 1);

  // Immediate retry, still inside the backoff window: fails fast without a
  // second spawn attempt, and mentions retry-after.
  const before = state.crashes;
  await assert.rejects(
    manager.callTool('flaky', 'sess-1', { name: 'echo', arguments: {} }),
    /retry-after/,
  );
  assert.equal(state.crashes, before, 'a backoff-gated call must not attempt (and fail) a second real spawn');

  // "switchable via env/file": mutate the SAME server config object the
  // manager was constructed with — the manager always reads command fresh
  // per spawn attempt, so this simulates the underlying binary becoming
  // available without reconstructing the manager.
  servers.flaky.command = NODE;
  servers.flaky.args = [ECHO];

  // Advance the mocked clock past the armed window — one tick, no wall-clock
  // wait, so this ordering is exact at any host load.
  t.mock.timers.tick(Math.max(1, state.backoff.nextAt - Date.now()));
  assert.ok(Date.now() >= state.backoff.nextAt, 'the mocked clock is now past the backoff window');
  const result = await manager.callTool('flaky', 'sess-1', { name: 'echo', arguments: {} });
  assert.ok(result.content[0].text);
  assert.equal(state.backoff.failures, 0, 'success resets the backoff counter');
});

test('RSS watchdog: an over-budget child is flagged, finishes its in-flight call, then is recycled once idle', async (t) => {
  const dir = tmpDir();
  let rssSamples = 0;
  const manager = makeManager(t, {
    servers: {
      fat1: {
        class: 'shared',
        command: NODE,
        args: [FAT],
        env: { FAT_MB: '48', FAT_CALL_DELAY_MS: '250' },
        idleMs: 100,
        maxRssMb: 8, // deliberately tiny — the 48MB ballast blows through it
      },
    },
    inventoryCachePath: path.join(dir, 'inventory.json'),
    minIdleMs: 0,
    rssPollMs: 40,
    execFile: (_command, _args, callback) => {
      rssSamples += 1;
      callback(null, String(48 * 1024));
    },
  });

  const callPromise = manager.callTool('fat1', 'sess-1', { name: 'echo', arguments: {} });
  // Same structural-ordering fix as the idle-reap test above: race the
  // recyclePending flag against the call settling instead of bounding the
  // poll to a fixed wall-clock window that both events are equally subject
  // to host-load dilation under.
  let callSettledFirst = false;
  callPromise.then(() => { callSettledFirst = true; }, () => { callSettledFirst = true; });
  await waitFor(() => manager._debug.keyStates.get('fat1').recyclePending === true, {
    label: 'the RSS watchdog flags the over-budget child',
  });
  const stateDuringCall = manager._debug.keyStates.get('fat1');
  assert.equal(callSettledFirst, false, 'the RSS-recycle flag must be observed before the in-flight call settles, not after');
  assert.equal(stateDuringCall.state, 'warm', 'flagged-but-in-flight child must NOT be killed mid-call');
  const firstPid = stateDuringCall.pid;

  await callPromise; // the in-flight call must complete normally despite the flag

  await waitFor(() => manager._debug.keyStates.get('fat1').state === 'cold', {
    label: 'the flagged child is reaped once idle',
  });
  assert.equal(manager._debug.keyStates.get('fat1').recyclePending, false);

  const result2 = await manager.callTool('fat1', 'sess-2', { name: 'echo', arguments: {} });
  assert.ok(result2.content[0].text);
  assert.ok(rssSamples > 0, 'the watchdog must use the injected sampler so the contract is hermetic');
  const secondPid = manager._debug.keyStates.get('fat1').pid;
  assert.notEqual(firstPid, secondPid, 'recycle must produce a fresh child on the next call');
});

test('list_changed: a real downstream notification refreshes the cache and fires the hub callback', async (t) => {
  const dir = tmpDir();
  const inventoryCachePath = path.join(dir, 'inventory.json');
  const manager = makeManager(t, {
    servers: { changer: { class: 'shared', command: NODE, args: [LIST_CHANGED], idleMs: 600000 } },
    inventoryCachePath,
    minIdleMs: 0,
  });

  const notified = [];
  manager.onToolListChanged((serverName) => notified.push(serverName));

  await manager.callTool('changer', 'sess-1', { name: 'echo', arguments: {} });
  let tools = await manager.inventory('changer');
  assert.equal(tools.length, 1);

  await manager.callTool('changer', 'sess-1', { name: 'bump', arguments: {} });
  await waitFor(() => notified.length > 0, {
    label: 'the list_changed notification reaches the hub callback',
  });
  assert.deepEqual(notified, ['changer']);

  tools = await manager.inventory('changer');
  assert.equal(tools.length, 2);
  assert.ok(tools.some((tool) => tool.name === 'bonus'));

  const persisted = JSON.parse(fs.readFileSync(inventoryCachePath, 'utf8'));
  assert.equal(persisted.changer.tools.length, 2);
});

test('per-session class: distinct sessionIds get distinct downstream keys and distinct pids', async (t) => {
  const dir = tmpDir();
  const manager = makeManager(t, {
    servers: { iso: { class: 'per-session', command: NODE, args: [ECHO], idleMs: 600000 } },
    inventoryCachePath: path.join(dir, 'inventory.json'),
    minIdleMs: 0,
  });

  await manager.callTool('iso', 'session-a', { name: 'echo', arguments: {} });
  await manager.callTool('iso', 'session-b', { name: 'echo', arguments: {} });

  assert.equal(manager._debug.keyStates.size, 2);
  assert.ok(manager._debug.keyStates.has('iso session-a'));
  assert.ok(manager._debug.keyStates.has('iso session-b'));
  const pidA = manager._debug.keyStates.get('iso session-a').pid;
  const pidB = manager._debug.keyStates.get('iso session-b').pid;
  assert.notEqual(pidA, pidB);

  const status = manager.getStatus('iso');
  assert.equal(status.class, 'per-session');
  assert.equal(status.sessions, 2);
});

test('crashy fixture: crash-after-reply while idle marks cold without eager respawn; next call re-warms transparently', async (t) => {
  const dir = tmpDir();
  const manager = makeManager(t, {
    servers: { crashy: { class: 'shared', command: NODE, args: [CRASHY], env: { CRASH_AFTER_CALLS: '1' }, idleMs: 600000 } },
    inventoryCachePath: path.join(dir, 'inventory.json'),
    minIdleMs: 0,
  });

  const first = await manager.callTool('crashy', 'sess-1', { name: 'echo', arguments: {} });
  assert.ok(first.content[0].text);

  // The fixture exits ~30ms after replying — wait for the close to land.
  await waitFor(() => manager._debug.keyStates.get('crashy').state === 'cold', {
    label: 'the crashy child exit is observed as cold',
  });
  const state = manager._debug.keyStates.get('crashy');
  assert.equal(state.crashes, 1);
  assert.equal(state.backoff.failures, 0, 'no eager respawn/backoff after an idle crash');

  const second = await manager.callTool('crashy', 'sess-2', { name: 'echo', arguments: {} });
  assert.ok(second.content[0].text);
});

test('per-call log line is metadata-only — a distinctive argument/result string never appears in it', async (t) => {
  const dir = tmpDir();
  const manager = makeManager(t, {
    servers: { echoLog: { class: 'shared', command: NODE, args: [ECHO], idleMs: 600000 } },
    inventoryCachePath: path.join(dir, 'inventory.json'),
    minIdleMs: 0,
  });

  // The echo fixture (fixtures/mcp-downstream-echo-server.js) round-trips
  // whatever `value` is sent straight back inside the result's text content —
  // so this string appears in BOTH the call's arguments and its result. If
  // the log line ever leaked either, this exact string would show up
  // in the captured console.log lines.
  const secretMarker = 'SECRET-ARG-CONTENT-b7f2c9';

  const lines = [];
  const originalLog = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  let result;
  try {
    result = await manager.callTool('echoLog', 'session-abcdef12', { name: 'echo', arguments: { value: secretMarker } });
  } finally {
    console.log = originalLog;
  }
  // Sanity: the marker really did round-trip through the result (proving the
  // assertion below is meaningful, not vacuous — the content was THERE to leak).
  assert.match(result.content[0].text, new RegExp(secretMarker));

  const callLines = lines.filter((line) => line.startsWith('[mcp-gateway:call]'));
  assert.equal(callLines.length, 1, 'exactly one per-call log line, not per-chunk');
  const line = callLines[0];

  // Grep-audit: the secret argument/result content must NEVER appear
  // in the log line.
  assert.equal(line.includes(secretMarker), false, 'the log line must never contain call argument/result content');

  // Format assertion: server, an 8-char session-id prefix (not the full id),
  // tool name, integer ms, ok boolean, approx result byte count.
  assert.match(
    line,
    /^\[mcp-gateway:call\] server=echoLog session=session- tool=echo ms=\d+ ok=true bytes=\d+$/,
  );
  assert.equal(line.includes('session-abcdef12'), false, 'session id must be truncated to an 8-char prefix, not logged in full');

  const bytesMatch = line.match(/bytes=(\d+)/);
  assert.ok(Number(bytesMatch[1]) > 0, 'bytes should reflect the (non-empty) serialized result size');
});

test('a failing call (spawn failure) logs ok=false with the error class/message, still no argument echo', async (t) => {
  const dir = tmpDir();
  const manager = makeManager(t, {
    servers: { echoLog2: { class: 'shared', command: '/nonexistent/mcp-gateway-fixture-binary', idleMs: 600000 } },
    inventoryCachePath: path.join(dir, 'inventory.json'),
    minIdleMs: 0,
  });

  const secretMarker = 'SECRET-ARG-ON-FAILURE-91a4';
  const lines = [];
  const originalLog = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  try {
    // The configured command doesn't exist, so ensureWarm's spawn rejects —
    // no downstream child is ever reached, exercising the ok=false branch.
    await assert.rejects(
      manager.callTool('echoLog2', 'sess-fail', { name: 'echo', arguments: { value: secretMarker } }),
    );
  } finally {
    console.log = originalLog;
  }

  const callLines = lines.filter((line) => line.startsWith('[mcp-gateway:call]'));
  assert.equal(callLines.length, 1);
  const line = callLines[0];
  assert.equal(line.includes(secretMarker), false, 'failure log must never echo call arguments');
  assert.match(line, /^\[mcp-gateway:call\] server=echoLog2 session=sess-fai tool=echo ms=\d+ ok=false bytes=0 err=/);
});

// ---- worker integration ("real forked worker, config.servers pointing
// at the echo fixture; SDK client end-to-end through hub+downstream; /_status
// shows warm state and counters") ----------------------------------------

const WORKER_PATH = path.join(__dirname, '..', 'workers', 'mcp-gateway-process.js');

function spawnGateway(configPath) {
  return fork(WORKER_PATH, [configPath], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], serialization: 'json' });
}

// No deadline of its own: both events this promise can settle on are
// terminal — the child's first message, or its exit — so the wait is
// event-driven and the enclosing test's hang guard is the only ceiling.
function waitForReady(child) {
  return new Promise((resolve, reject) => {
    child.once('message', (message) => {
      if (message?.type === 'ready') resolve(message);
      else reject(new Error(`unexpected first message: ${JSON.stringify(message)}`));
    });
    child.once('exit', (code, signal) => {
      reject(new Error(`child exited before ready (${code ?? signal})`));
    });
  });
}

function httpGet(port, requestPath) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: requestPath }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

function httpPostJson(port, requestPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, path: requestPath, method: 'POST',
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

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try { child.send({ type: 'shutdown' }); } catch { try { child.kill('SIGKILL'); } catch {} }
  try {
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, {
      label: 'child exit after shutdown',
    });
  } catch {
    try { child.kill('SIGKILL'); } catch { /* expected: already exited before the force-kill deadline */ }
  }
}

test('worker integration: real forked gateway + config.servers echo fixture, SDK-shaped round trip, /_status shows warm + counters', async (t) => {
  const dir = tmpDir();
  const configPath = path.join(dir, 'mcp-gateway.json');
  fs.writeFileSync(configPath, JSON.stringify({
    port: 0,
    servers: { echoIntegration: { class: 'shared', command: NODE, args: [ECHO], idleMs: 600000 } },
    inventoryCachePath: path.join(dir, 'inventory.json'),
  }));
  const child = spawnGateway(configPath);
  t.after(async () => { await stopChild(child); fs.rmSync(dir, { recursive: true, force: true }); });
  const { port } = await waitForReady(child);

  const initResponse = await httpPostJson(port, '/mcp/echoIntegration', {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'downstream-integration', version: '1.0.0' } },
  });
  assert.equal(initResponse.status, 200);
  const sessionId = initResponse.headers['mcp-session-id'];
  assert.ok(sessionId);

  const callResponse = await httpPostJson(port, '/mcp/echoIntegration', {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { value: 'through-downstream' } },
  }, { 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-11-25' });
  assert.equal(callResponse.status, 200);
  assert.match(callResponse.body, /through-downstream/);

  const status = await httpGet(port, '/_status');
  const body = JSON.parse(status.body);
  const server = body.servers.echoIntegration;
  assert.equal(server.sessions, 1); // hub-side session counter
  assert.equal(server.toolCalls, 1); // hub-side counter
  assert.ok(server.downstream, 'downstream backend status must be nested under `downstream`');
  assert.equal(server.downstream.class, 'shared');
  assert.equal(server.downstream.state, 'warm');
  assert.ok(server.downstream.pid > 0);
  assert.equal(server.downstream.toolCalls, 1);
});

// ---------------------------------------------------------------------------
// Causal cases for the cfg.cwd forwarding contract.
//
// The strict "literal absolute command + explicit absolute cwd" rule belongs to
// NEW THIRD-PARTY CLIENT MIGRATION (proved at the migration boundary, not here).
// Downstream keeps the existing manual/curated gateway contract: a PATH command
// or an omitted cwd still spawns, and only a SUPPLIED invalid cwd is refused.
// ---------------------------------------------------------------------------

test('a supplied absolute cwd is forwarded to the real SDK-spawned child (declared cwd, complete argv, selected env only)', async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const declaredCwd = fs.realpathSync(tmpDir());

  const manager = makeManager(t, {
    servers: {
      echoCwd: {
        class: 'shared',
        command: NODE,
        args: [ECHO, '--fixture-flag', 'positional'],
        cwd: declaredCwd,
        env: {
          // Only these two names are allowed to be read back; the second one is
          // deliberately NOT defined, so its absence is asserted too.
          FIXTURE_REPORT_ENV: 'FIXTURE_DECLARED_ONE,FIXTURE_UNDECLARED_PROBE',
          FIXTURE_DECLARED_ONE: 'declared-value',
        },
        idleMs: 600000,
      },
    },
    inventoryCachePath: path.join(dir, 'inventory.json'),
    minIdleMs: 0,
  });

  const result = await manager.callTool('echoCwd', 'sess-cwd', { name: 'echo', arguments: { value: 'cwd-check' } });
  const facts = JSON.parse(result.content[0].text);

  // cwd: the declared absolute directory, exactly.
  assert.equal(fs.realpathSync(facts.cwd), declaredCwd, 'the child runs in the supplied cwd');

  // argv: the COMPLETE declared process launch (script + args), unchanged and
  // in order. The fixture reports `process.argv.slice(1)`, which IS that full
  // launch — slicing again here would compare against the wrong list.
  assert.deepEqual(facts.argv, [ECHO, '--fixture-flag', 'positional']);

  // env: only the declared name is present with its declared literal value; the
  // undeclared name is reported as absent. The report is a name allowlist, never
  // a dump of process.env.
  assert.deepEqual(facts.env, { FIXTURE_DECLARED_ONE: 'declared-value' });
  assert.deepEqual(Object.keys(facts.env), ['FIXTURE_DECLARED_ONE']);
  assert.ok(!Object.prototype.hasOwnProperty.call(facts.env, 'FIXTURE_UNDECLARED_PROBE'));
  assert.ok(!Object.prototype.hasOwnProperty.call(facts.env, 'PATH'), 'the report never echoes the environment');

  // No unrelated inherited secret can be reconstructed from the answer.
  assert.ok(!result.content[0].text.includes('FIXTURE_REPORT_ENV='));
});

test('an omitted cwd keeps the legacy manual-gateway behavior (PATH command, no cwd)', async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // `command: 'node'` is a PATH command with NO cwd: the legacy manual/curated
  // gateway shape. It must still spawn and answer — the migration-only strict
  // subset is never imposed on manually authored downstream configs.
  const manager = makeManager(t, {
    servers: {
      echoLegacy: { class: 'shared', command: 'node', args: [ECHO], idleMs: 600000 },
    },
    inventoryCachePath: path.join(dir, 'inventory.json'),
    minIdleMs: 0,
  });

  const result = await manager.callTool('echoLegacy', 'sess-legacy', { name: 'echo', arguments: { value: 'legacy' } });
  assert.match(result.content[0].text, /legacy/);
  const facts = JSON.parse(result.content[0].text);
  assert.ok(facts.pid > 0, 'a real child was spawned for the legacy shape');
});

test('a supplied invalid cwd is a typed refusal with ZERO spawn (NUL and relative included)', async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  for (const badCwd of ['relative/cwd', '', 'C:\\windows\\style', `nul\u0000before`]) {
    const manager = makeManager(t, {
      servers: {
        echoBadCwd: { class: 'shared', command: NODE, args: [ECHO], cwd: badCwd, idleMs: 600000 },
      },
      inventoryCachePath: path.join(dir, 'inventory.json'),
      minIdleMs: 0,
    });

    await assert.rejects(
      () => manager.callTool('echoBadCwd', 'sess-bad', { name: 'echo', arguments: {} }),
      (error) => /refused by config validation/.test(String(error && error.message)),
      JSON.stringify(badCwd),
    );
    // The refusal happens BEFORE any child exists: a per-call key state may be
    // allocated, but it never reaches a spawn (no pid, never 'warm') and the
    // typed config error is recorded for the operator.
    for (const state of manager._debug.keyStates.values()) {
      assert.equal(state.pid, null, `${JSON.stringify(badCwd)} must not spawn a child`);
      assert.equal(state.state, 'cold');
      assert.equal(state.toolCalls, 0);
    }
    assert.equal(manager._debug.keyStates.size, 1, 'exactly one per-call key state, never a warm child');
    assert.match(String(manager._debug.configErrors.get('echoBadCwd')), /invalid cwd/);
  }
});
