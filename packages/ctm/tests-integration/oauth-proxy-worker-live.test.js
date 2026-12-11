'use strict';

// An adopted worker survives a restart.
//
// The premise is that the model proxy is a SEPARATE process that usually survives the CTM that
// spawned it: a new CTM adopts it and the worker token minted by the previous CTM is still live in the
// survivor's memory. This file proves the two answers that decision needs against a REAL proxy child:
//
//   * after adoption, `supervisor.getWorkerBudget(<sessionId>, <generation>)` reports `live === true`;
//   * after `supervisor.stopWorkerBudget(<sessionId>, {generation, kind:'worker_exited'})` the
//     same call reports `live === false`, and the token no longer authorizes a routed request.
//
// Integration tier: the case spawns real node processes (a "spawner" that starts the proxy and exits,
// leaving it behind, and then the adopter), so it lives here, not in tests/.
//
// The layout in tests-integration/oauth-proxy-supervisor.test.js is the model for the spawn/adopt
// scaffolding below; that file is frozen by lint/file-size-freeze.json, so this case lives on its own.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { pickAdjacentPorts } = require('../tests/helpers/server-fixture');
const { waitFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

const ALIAS = 'wp0-live-route';
const MODEL = 'wp0-live-model';
const SESSION = '5e55c3fc-5e55-4883-8f47-a74dae258d8d';
const SUPERVISOR_PATH = path.join(__dirname, '..', 'lib', 'oauth-proxy-supervisor.js');

function waitForProxyHealthy(supervisor, port, label) {
  return waitFor(() => supervisor.waitForHealth({ port, timeoutMs: 500 }), { label });
}

// The spawner: a SECOND node process that starts the proxy through the supervisor, mints one generation-1
// worker token with a real policy (so the entry carries a binding AND a durable budget), prints one JSON
// line and then HOLDS until its stdin gets a byte. The survivor is never this process's child.
const SPAWNER_SOURCE = [
  "'use strict';",
  'const supervisor = require(process.env.TEST_SUPERVISOR_PATH);',
  'const [portArg, dataDir] = process.argv.slice(1);',
  'const port = Number(portArg);',
  "supervisor._internals._setRouteFetcherForTest(async () => JSON.parse(process.env.TEST_ROUTES || '[]'));",
  '(async () => {',
  '  const started = supervisor.start({ port, dataDir });',
  '  const healthy = await supervisor.waitForHealth({ port, timeoutMs: 15000 });',
  '  await supervisor.pushRoutesNow({ port });',
  '  const token = await supervisor.mintWorkerToken({',
  '    ctmSessionId: process.env.TEST_SESSION, aliases: [process.env.TEST_ALIAS], ttlMs: 300000,',
  '    generation: 1, modelId: process.env.TEST_MODEL, routeId: process.env.TEST_ALIAS, harness: "claude-code",',
  '    policyRevision: "wp0-live-v1",',
  '    policy: { maxProviderRequests: 8, maxOutputTokensTotal: 32768, maxConsecutiveTruncationsNoAction: 2, maxOutputTokensPerRequest: 16384, deadlineMs: 600000 },',
  '    port,',
  '  });',
  "  process.stdout.write(JSON.stringify({ pid: started.pid, mode: started.mode, healthy, token }) + '\\n');",
  '  process.stdin.resume();',
  "  process.stdin.once('data', () => process.exit(0));",
  "})().catch((err) => { process.stderr.write('[wp0-live-spawner] ' + String((err && err.stack) || err) + '\\n'); process.exit(1); });",
].join('\n');

// A real upstream: one anthropic message, whole. The routed request only has to be refused BEFORE it is
// ever forwarded, so a body that would succeed while the token is live is the honest control.
function steadyUpstream(t, body) {
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
    });
  });
  // Bind port 0 and report the port the kernel actually gave us: pick-then-bind released the probed
  // number before this listen, so any concurrent test process could take it (listen EADDRINUSE).
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    t.after(() => { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); server.close(); });
    resolve(server.address().port);
  }));
}

// The route row carries a real deployment: a routed request resolves its alias to the deployment facts
// (alias / wireModelId / harness / factsRevision) that the token is authorized against.
function anthropicRouteRow(upstreamPort) {
  const deployment = {
    version: 1, providerId: ALIAS, routeId: ALIAS, wireModelId: MODEL, identityId: 'wp0/model',
    factsRevision: 'c'.repeat(64), protocol: 'anthropic-messages', contextTokens: 200000,
    inputTokens: null, maxOutputTokens: 4096, limitsSource: 'vendor', sourceKey: 'fixture',
    observedAt: '2026-11-06T00:00:00.000Z', inputModalities: ['text'], toolCalling: null, reasoningLevels: [],
  };
  const { modelDeploymentsHash } = require('@memda/shared/coding-model-deployment');
  return {
    id: ALIAS, type: 'anthropic', base_url: `http://127.0.0.1:${upstreamPort}/v1`, headers: {},
    upstream_apis: ['anthropic-messages'], max_output_tokens: 4096,
    reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    model_deployments: [deployment], metadata_revision: modelDeploymentsHash([deployment]),
  };
}

function messageBody(text) {
  return JSON.stringify({
    type: 'message', id: 'msg_wp0_live', role: 'assistant', model: MODEL,
    content: [{ type: 'text', text }], stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

function startSpawner(t, { dataDir, port, routes }) {
  const child = spawn(process.execPath, ['-e', SPAWNER_SOURCE, String(port), dataDir], {
    env: {
      ...process.env,
      TEST_SUPERVISOR_PATH: SUPERVISOR_PATH,
      TEST_ROUTES: JSON.stringify(routes),
      TEST_ALIAS: ALIAS,
      TEST_MODEL: MODEL,
      TEST_SESSION: SESSION,
      CTM_TEST_CHILD_DATA_DIR: dataDir,
      // The survivor is meant to outlive its spawner: env-guard's parent-death watchdog (inherited via
      // NODE_OPTIONS into every descendant) would otherwise reap it 2 s after the spawner exits.
      CTM_TEST_PARENT_WATCHDOG_MS: '600000',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  let pendingLine = null;
  const printed = new Promise((resolve, reject) => { pendingLine = { resolve, reject }; });
  printed.catch(() => { /* expected: reported by the case's own await of `printed`/`exited` */ });
  child.stdout.on('data', (chunk) => {
    out += chunk;
    if (!pendingLine) return;
    const last = out.trim().split('\n').filter(Boolean).pop();
    if (!last) return;
    try {
      pendingLine.resolve(JSON.parse(last));
      pendingLine = null;
    } catch {
      // expected: a partial line -- the next chunk completes it
    }
  });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const exited = new Promise((resolve, reject) => {
    child.on('exit', (code) => {
      const line = out.trim().split('\n').filter(Boolean).pop();
      let info = null;
      try { info = JSON.parse(line); } catch { info = null; }
      if (pendingLine && !info) {
        pendingLine.reject(new Error(`wp0 spawner exited code=${code} without printing its JSON line: stderr=${err.slice(0, 400)}`));
        pendingLine = null;
      } else if (pendingLine) {
        pendingLine.resolve(info);
        pendingLine = null;
      }
      if (code !== 0) {
        reject(new Error(`wp0 spawner exited code=${code}: ${err.slice(0, 600)}`));
        return;
      }
      resolve(info);
    });
  });
  t.after(async () => {
    try { child.stdin.end('\n'); } catch { /* expected: stdin already closed */ }
    try {
      await waitFor(() => child.exitCode !== null, { label: 'wp0 spawner exited during teardown', intervalMs: 50 });
    } catch {
      try { child.kill('SIGKILL'); } catch { /* expected: already gone */ }
    }
    const info = (await printed.catch(() => null)) || (await exited.catch(() => null));
    if (info && Number.isSafeInteger(info.pid)) {
      try { process.kill(info.pid, 'SIGTERM'); } catch { /* expected: already stopped */ }
    }
  });
  return {
    child,
    printed,
    exited,
    exitSpawner: () => { try { child.stdin.end('\n'); } catch { /* expected: the spawner is already gone */ } },
  };
}

describe('the proxy answers whether a worker credential is live, and revokes it by binding', () => {
  const ALIAS_MODEL = MODEL;

  function freshSupervisor(t) {
    delete require.cache[require.resolve('../lib/oauth-proxy-supervisor')];
    const instance = require('../lib/oauth-proxy-supervisor');
    t.after(() => { try { instance.stop(); } catch { /* expected: already stopped */ } });
    return instance;
  }

  function childDataDir(t) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-proxy-live-'));
    fs.chmodSync(dataDir, 0o700);
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    return dataDir;
  }

  function routedMessage(port, token) {
    return testFetch(`http://127.0.0.1:${port}/r/${ALIAS}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: ALIAS_MODEL, max_tokens: 16, messages: [{ role: 'user', content: 'wp0-live' }] }),
    });
  }

  it('a token minted by process 1 reads live:true through the adopter, and worker_exited turns it false and stops authorizing', async (t) => {
    const dataDir = childDataDir(t);
    const { port } = pickAdjacentPorts();
    const upstreamPort = await steadyUpstream(t, messageBody('wp0-live'));
    const spawner = startSpawner(t, { dataDir, port, routes: [anthropicRouteRow(upstreamPort)] });
    spawner.exitSpawner();
    const info = await spawner.exited;
    assert.match(info.token, /^ctmw_[0-9a-f]{32}$/);

    // The adopter is a DIFFERENT process (this one): it never minted this token and never replayed it.
    const supervisor = freshSupervisor(t);
    supervisor.start({ port, dataDir });
    await waitForProxyHealthy(supervisor, port, 'the adopted proxy is healthy');
    assert.equal(supervisor._internals._mode, 'adopted');

    // The survivor's own table says the credential is live.
    const before = await supervisor.getWorkerBudget(SESSION, 1, { port });
    assert.equal(before.live, true, JSON.stringify(before));
    assert.equal(before.budget.generation, 1, 'the 200 body still carries the budget');

    // The worker exited, so CTM revokes by binding over the existing stop route. `accepted:true`
    // can only ride a 200: the route writes that body on the `stopped.accepted ? 200 : ...` branch
    // (oauth-proxy.js:439) and nothing else, so the mapping needs no edit.
    const stopped = await supervisor.stopWorkerBudget(SESSION, { generation: 1, kind: 'worker_exited', mode: 'now', requestedBy: 'ctm-exit' }, { port });
    assert.equal(stopped.accepted, true, JSON.stringify(stopped));
    assert.equal(stopped.stop.kind, 'worker_exited', 'the stop record names the cause');

    // The same question now answers false, and the credential no longer authorizes a routed request.
    const after = await supervisor.getWorkerBudget(SESSION, 1, { port });
    assert.equal(after.live, false, JSON.stringify(after));
    const refused = await routedMessage(port, info.token);
    assert.equal(refused.status, 401, await refused.text());
  });
});
