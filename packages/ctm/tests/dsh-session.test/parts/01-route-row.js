// @test-inputs: ../../fixtures/acp/dsh-0.2.1-rc.2-turn.jsonl
'use strict';
const S = require('../state');
const fs = require('node:fs');
const FAKE_DSH_BIN = '/opt/claude-tools/lib/node_modules/@deepseek-ai/dsh/bin/dsh';
const PINNED_NODE = '/pinned/node/v25.2.1/bin/node';
const ROUTE_ALIAS = 'portkey-int-example-modal';
const ROUTE_PORT = 4599;


function routeRow(overrides = {}) {
  return {
    id: ROUTE_ALIAS,
    base_url: 'https://portkey.example/v1',
    upstream_apis: ['anthropic-messages'],
    enabled: true,
    model_deployments: [{
      protocol: 'anthropic-messages',
      wireModelId: 'deepseek-v4p1-flash',
      factsRevision: S.ROUTE_FACTS,
      contextTokens: 131072,
      inputModalities: ['text', 'image'],
      reasoningLevels: ['low', 'high'],
    }],
    ...overrides,
  };
}
// The supervisor/readiness fakes this suite needs. `revoked` records every release so a test can assert
// "exactly once"; nothing here touches a real proxy, a real port or the real Memda feed.
function fakeRouteDeps({ routes = [routeRow()], getDataDir, token = S.ROUTE_TOKEN, port = ROUTE_PORT } = {}) {
  const calls = { revoked: [], registered: [], health: 0, pushed: [], probed: [] };
  const deps = {
    listRoutes: async () => routes,
    proxyPort: () => port,
    supervisor: {
      isRunning: () => true,
      async registerLeadToken(registration) { calls.registered.push(registration); return { ok: true, token }; },
      async revokeLeadToken(value) { calls.revoked.push(value); return { ok: true }; },
    },
    // A thunk, exactly as server.js hands readiness to a routed lead (`readiness: () => …`).
    readiness: () => ({
      async waitForProxyHealth() { calls.health += 1; },
      async pushRoutesIfNeeded(alias) { calls.pushed.push(alias); },
      async probeUpstream(input) { calls.probed.push(input); },
    }),
    getDataDir: () => getDataDir(),
  };
  return { deps, calls };
}

function tick() { return new Promise((resolve) => setImmediate(resolve)); }
async function settle(times = 4) { for (let i = 0; i < times; i += 1) await tick(); }

// JSON.stringify that cannot blow up the grep it feeds (a session row holds writers/handles).
function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch (error) {
    return `[unserializable: ${(error && error.message) || 'error'}] ${String(value)}`;
  }
}

// The canned ACP results, read straight off the golden wire fixture so a
// wire change on the fixture shows up here instead of in a hand-copied literal.
function goldenResults() {
  const records = fs.readFileSync(S.FIXTURE_PATH, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const resultFor = (id) => records
    .find((record) => record.dir === 'agent->client' && record.msg && record.msg.id === id && !record.msg.method)
    .msg.result;
  return { initialize: resultFor(1), newSession: resultFor(2) };
}

// --- fakes ------------------------------------------------------------------

// Child-process stand-in: EventEmitters for stdout/stderr, a Writable stdin that records what was
// written, and an ACP responder that answers requests from `GOLDEN`. No real process behind it.
function fakeChild(onRequest) {
  const child = new S.EventEmitter();
  child.stdout = new S.EventEmitter();
  child.stderr = new S.EventEmitter();
  const written = [];
  let buffer = '';
  child.stdin = new S.Writable({
    write(chunk, encoding, cb) {
      buffer += chunk.toString();
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        written.push(JSON.parse(line));
        onRequest(JSON.parse(line));
      }
      cb();
    },
  });
  child.written = written;
  child.stdinEnded = false;
  const realEnd = child.stdin.end.bind(child.stdin);
  child.stdin.end = (...args) => { child.stdinEnded = true; return realEnd(...args); };
  child.pid = 4242;
  child.kills = [];
  child.kill = (signal) => { child.kills.push(signal); return true; };
  return child;
}

// Injected timers: nothing fires until the test says so, and the runtime's `unref()` calls are no-ops.
function fakeTimers() {
  const scheduled = [];
  return {
    scheduled,
    setTimeout(fn, ms) {
      const handle = { unref() {} };
      scheduled.push({ handle, fn, ms, cleared: false });
      return handle;
    },
    clearTimeout(handle) {
      const entry = scheduled.find((item) => item.handle === handle);
      if (entry) entry.cleared = true;
    },
    fire(ms) {
      for (const entry of scheduled.filter((item) => !item.cleared && item.ms <= ms)) {
        entry.cleared = true;
        entry.fn();
      }
    },
  };
}

/**
 * @param {object} [opts]
 * @param {Function} [opts.resolveCliCommand]
 * @param {Function} [opts.realpath]
 * @param {(msg: object, child: object) => boolean} [opts.answer]  // return false to swallow a request
 * @param {object} [opts.initResult]  // the ACP `initialize` result this child answers with
 */
function harness(t, opts = {}) {
  const timers = fakeTimers();
  const spawnCalls = [];
  const logs = [];
  const exits = [];
  const answer = opts.answer || (() => true);
  const initResult = opts.initResult || S.GOLDEN.initialize;
  const child = fakeChild((msg) => {
    if (!answer(msg, child)) return;
    setImmediate(() => {
      const reply = (result) => child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`);
      if (msg.method === 'initialize') reply(initResult);
      else if (msg.method === 'session/new') reply(S.GOLDEN.newSession);
      else if (msg.method === 'session/resume') reply({ ...S.GOLDEN.newSession, sessionId: msg.params.sessionId });
      else if (msg.method === 'session/close') reply({});
      else child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })}\n`);
    });
  });
  const runtime = S.createDshSessionRuntime({
    resolveCliCommand: opts.resolveCliCommand || (() => FAKE_DSH_BIN),
    realpath: opts.realpath || ((p) => p),
    execPath: PINNED_NODE,
    spawnFn: (command, args, spawnOpts) => {
      spawnCalls.push({ command, args, spawnOpts });
      return child;
    },
    log: (entry) => logs.push(entry),
    onExit: (id, info) => exits.push({ id, info }),
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  t.after(() => { child.emit('close', null, 'SIGKILL'); });
  // Stopping awaits the child's real exit, so a test that is not asserting the signal ladder just
  // lets the fake child die once the stop has finished its session/close + stdin half.
  const stop = async (id, reason = 'test') => {
    const stopping = runtime.stop(id, { reason });
    await settle();
    child.emit('close', 0, null);
    return stopping;
  };
  return { runtime, child, timers, spawnCalls, logs, exits, stop };
}
exports.routeRow = routeRow;
exports.fakeRouteDeps = fakeRouteDeps;
exports.tick = tick;
exports.settle = settle;
exports.safeJson = safeJson;
exports.goldenResults = goldenResults;
exports.fakeChild = fakeChild;
exports.fakeTimers = fakeTimers;
exports.harness = harness;
