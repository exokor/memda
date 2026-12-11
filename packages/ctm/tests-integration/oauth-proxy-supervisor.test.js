'use strict';

// lib/oauth-proxy-supervisor.js against the REAL oauth-proxy.js child process on a leased
// port -- proves the stdin secret handoff, route push, and mint/extend/revoke admin calls
// end to end, and that the secret never appears in status() or the child's captured output.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Readable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const { pickPortNumber, pickAdjacentPorts } = require('../tests/helpers/server-fixture');
const nativeTls = require('../lib/native-lead-tls');
const instanceRecord = require('../lib/model-proxy/proxy-instance-record');
const https = require('node:https');
const net = require('node:net');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
// one connection per request. The predecessor calls
// closeIdleConnections() the moment the handoff is handed over (lib/model-proxy/handoff.js), so a pooled
// keep-alive socket to it is exactly what a request after requestHandoff() must never reuse.
const { testFetch } = require('../../../tools/test-http');
const routesMod = require('../lib/model-proxy/routes');
const generationProbe = require('../lib/model-proxy/generation-probe');
const { createCodexNativeHistoryControl } = require('../lib/native-history-control');
const { CODEX_CONTROL_ADAPTER, LATEST_QUALIFIED_CODEX_VERSION } = require('../lib/codex-harness-qualification');

// Hang guard (integration tier) for a waitForHealth() call that must stay
// pending until the test itself makes /_health answer -- never a verdict.
const HEALTH_HANG_GUARD_MS = hangGuardMsFor(__filename);
// The real timer, captured before any test enables mock.timers: a test's own waitFor polls
// keep running on it while the code under test runs on the fake clock.
const realSetTimeout = setTimeout;

function waitForProxyHealthy(supervisor, port, label) {
  return waitFor(() => supervisor.waitForHealth({ port, timeoutMs: 500 }), { label });
}

// a start() with no adoptable record asks the port HOLDER first, so it returns
// { mode: 'adopting', pid: null } BEFORE the decision is made and the fresh spawn happens asynchronously.
// The health wait below settles it (waitForHealth awaits the adoption), and the settled identity is what
// this helper hands back.
async function startAndAwaitChild(supervisor, { port, dataDir }, label = 'the proxy is healthy') {
  const started = supervisor.start({ port, dataDir });
  assert.equal(started.ok, true, JSON.stringify(started));
  // An already-running child is the one synchronous answer with no mode field: nothing was decided here.
  if (!started.alreadyRunning) assert.equal(started.mode, 'adopting', JSON.stringify(started));
  await waitFor(() => supervisor.waitForHealth({ port, timeoutMs: 500 }), { label });
  const settled = await supervisor.status({ port });
  return { ...started, pid: settled.pid, mode: settled.mode };
}

// stop() only SIGTERMs the child and returns synchronously (child.killed flips
// before the OS process is gone). Capture the live child's pid first and wait
// for the process itself to exit -- which is also what releases its port.
async function stopProxyAndWaitExit(supervisor, port) {
  const { pid } = await supervisor.status({ port });
  supervisor.stop();
  if (typeof pid === 'number') {
    await waitFor(() => !processAlive(pid), { label: `proxy stopped (child pid ${pid} exited)` });
  }
}

// A port this test HOLDS that never answers: accepts every connection and immediately destroys
// it, so probes fail like a refused connect (`connections()` counts them). With no port the OS
// assigns one, read back from this listener's own address(), so no test can steal it.
async function holdDeadPort(port = 0) {
  let connections = 0;
  const server = net.createServer((socket) => { connections += 1; socket.destroy(); });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    connections: () => connections,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function writeFakeNativeHistoryCli(dir, mode = 'complete') {
  const executablePath = path.join(dir, 'fake-codex');
  const statePath = path.join(dir, 'native-state.json');
  const rolePath = path.join(dir, 'native-roles.jsonl');
  const eventPath = path.join(dir, 'native-child-events.jsonl');
  const sourceThreadId = '11111111-1111-4111-8111-111111111111';
  const targetThreadId = '22222222-2222-4222-8222-222222222222';
  const lastTurnId = 'turn-fixture-complete';
  const script = `#!/usr/bin/env node
'use strict';
const fs=require('node:fs');
const readline=require('node:readline');
const statePath=${JSON.stringify(statePath)},rolePath=${JSON.stringify(rolePath)},eventPath=${JSON.stringify(eventPath)},mode=${JSON.stringify(mode)};
const sourceThreadId=${JSON.stringify(sourceThreadId)},targetThreadId=${JSON.stringify(targetThreadId)},lastTurnId=${JSON.stringify(lastTurnId)};
process.on('exit',()=>fs.appendFileSync(eventPath,JSON.stringify({event:'exit',pid:process.pid})+'\\n'));
process.on('SIGTERM',()=>process.exit(0));
fs.appendFileSync(eventPath,JSON.stringify({event:'start',pid:process.pid})+'\\n');
// The role row is the readiness marker tests wait on: write it only after the handlers and start event exist.
fs.appendFileSync(rolePath,JSON.stringify({role:process.env.CTM_PROCESS_ROLE||null,pid:process.pid})+'\\n');
const lines=readline.createInterface({input:process.stdin});
lines.on('line',line=>{
  let message;try{message=JSON.parse(line)}catch{return}
  if(mode!=='complete'&&message.method==='initialize')return;
  let result={};
  // A full-history hydration is the whole thread in one frame; the adapter must never ask for it.
  if((message.method==='thread/fork'||message.method==='thread/resume')&&message.params.excludeTurns!==true){
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:message.id,error:{code:-32602,message:'full-history hydration requested'}})+'\\n');
    return;
  }
  if(message.method==='thread/fork'){
    const state={targetThreadId,lastTurnId,sourceThreadId:message.params.threadId};
    fs.writeFileSync(statePath,JSON.stringify(state));
    result={thread:{id:targetThreadId}};
  }else if(message.method==='thread/resume'){
    const state=JSON.parse(fs.readFileSync(statePath,'utf8'));
    result={thread:{id:state.targetThreadId}};
  }else if(message.method==='thread/turns/list'){
    const state=JSON.parse(fs.readFileSync(statePath,'utf8'));
    // Two pages, newest first: the checkpoint is found by following nextCursor.
    result=message.params.cursor==='page-2'
      ?{data:[{id:state.lastTurnId,status:'completed',items:[]}],nextCursor:null,backwardsCursor:null}
      :{data:[{id:'newer-turn',status:'completed',items:[]}],nextCursor:'page-2',backwardsCursor:null};
  }
  if(message.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:message.id,result})+'\\n');
});
`;
  fs.writeFileSync(executablePath, script, { mode: 0o700 });
  return { executablePath, statePath, rolePath, eventPath, sourceThreadId, targetThreadId, lastTurnId };
}

// The worker-route contract shape: what Memda's
// internal feed (packages/agent/llm/worker-route.js buildWorkerRoute) actually returns --
// routable + upstream_apis + a ready-to-send `headers` map, never api_key/
// custom_headers/enabled.
function contractRow(overrides) {
  return Object.assign(
    {
      id: 'test-route',
      type: 'openai-compatible',
      routable: true,
      upstream_apis: ['openai-chat'],
      base_url: 'http://127.0.0.1:1/v1',
      headers: { authorization: 'Bearer sk-fixture-not-real' },
      reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    },
    overrides,
  );
}

// A valid ctml_<32 hex> lead token built from one repeated byte pair: distinct,
// REGISTERABLE tokens without any randomness in the test.
function leadToken(bytePair) {
  return 'ctml_' + bytePair.repeat(16);
}

// Is this OS process still there? stop() flips child.killed immediately, so the
// supervisor's own isRunning() reports false before the process is actually gone (and
// before its listener/port is released). An unexpected probe error is reported, never
// read as "the process exited".
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'ESRCH') return false;
    throw new Error(`liveness probe for pid ${pid} failed unexpectedly: ${(err && (err.code || err.message)) || err}`);
  }
}

// a child the supervisor spawns writes its own stdout/stderr to
// <dataDir>/oauth-proxy/oauth-proxy.log -- there is no pipe and no relay into CTM any more -- so a test
// that needs a line the PROXY printed reads it from there. A missing file is no output yet.
function readProxyLog(dataDir) {
  try {
    return fs.readFileSync(instanceRecord.proxyLogPath(dataDir), 'utf8');
  } catch {
    // expected: no proxy has logged in this directory yet
    return '';
  }
}

describe('oauth-proxy-supervisor', () => {
  let supervisor;
  let port;
  let nativePort;
  let providerServer;
  let modelServer;
  let providerPort;
  let modelPort;
  let providerRows = [];
  let modelProbe = { status: 200, body: { choices: [{ message: { role: 'assistant', content: 'OK' } }], model: 'stub-model' } };
  let lastModelRequest = null;
  let capturedOutput = '';
  let budgetDataDir;
  // The child needs a REAL local authority (the mtls-v1 acknowledgment waits for the strict
  // listener, which loads this directory) and a leased ADJACENT port pair (its native port is exactly
  // `port + 1`), so the fixture prepares both instead of relying on a synthetic fingerprint against a
  // directory with no authority.
  let nativeAuthority;
  let nativeClient;
  const origWrite = process.stderr.write;
  const origMemdaPort = process.env.MEMDA_PORT;
  const origDataDir = process.env.CTM_DATA_DIR;
  const origMemdaDataDir = process.env.MEMDA_DATA_DIR;
  // The env guard (tests/env-guard.js, inherited via NODE_OPTIONS) honours
  // CTM_TEST_CHILD_DATA_DIR verbatim and otherwise replaces the child's CTM_DATA_DIR with a fresh
  // authority-less directory. Every child start in this file therefore opts into that EXISTING contract
  // explicitly, and the inherited value is restored in after().
  const origChildDataDir = process.env.CTM_TEST_CHILD_DATA_DIR;

  before(async () => {
    budgetDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-proxy-invocation-'));
    fs.chmodSync(budgetDataDir, 0o700);
    // The authority lives under the very directory the child is pinned to, so the child's listener can
    // become ready for real. Generated by the unowned library; no host data, no credential.
    const tlsDir = path.join(budgetDataDir, 'native-lead-tls');
    fs.mkdirSync(tlsDir, { mode: 0o700 });
    const candidate = path.join(tlsDir, 'ab'.repeat(16));
    fs.mkdirSync(candidate, { mode: 0o700 });
    nativeAuthority = await nativeTls.ensureNativeLeadAuthority({ dataDir: budgetDataDir, candidate });
    nativeClient = await nativeTls.issueNativeLeadClient({ authority: nativeAuthority });
    process.env.CTM_DATA_DIR = budgetDataDir;
    process.env.MEMDA_DATA_DIR = budgetDataDir;
    // The child must resolve the SAME root the fixture prepared the authority in — opt into the existing
    // explicit-child contract (see the origChildDataDir comment above); the env guard would otherwise
    // strip this and hand the child an authority-less directory.
    process.env.CTM_TEST_CHILD_DATA_DIR = budgetDataDir;
    // A stub for GET /api/memda/internal/model-proxy-providers -- the internal feed
    // pushRoutesNow() reads (packages/agent/api-memda.js).
    providerServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ providers: providerRows }));
    });
    providerPort = await pickPortNumber();
    await new Promise((resolve) => providerServer.listen(providerPort, '127.0.0.1', resolve));
    process.env.MEMDA_PORT = String(providerPort);

    modelServer = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'models-only' }] }));
        return;
      }
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
        lastModelRequest = { method: req.method, path: req.url, headers: req.headers, body };
        res.writeHead(modelProbe.status, {
          'Content-Type': 'application/json',
          'X-Provider-Secret': 'header-secret-fixture',
        });
        res.end(JSON.stringify(modelProbe.body));
      });
    });
    modelPort = await pickPortNumber();
    await new Promise((resolve) => modelServer.listen(modelPort, '127.0.0.1', resolve));

    // The child's HTTP port and its native port are ONE brokered adjacent pair.
    ({ port, nativePort } = pickAdjacentPorts());
    // Capture stderr to prove the admin secret never appears in what the SUPERVISOR writes; the child's
    // own lines go to its log file from its own start (readProxyLog() above), so this covers the other half.
    process.stderr.write = (chunk, ...rest) => {
      capturedOutput += chunk.toString();
      return origWrite.call(process.stderr, chunk, ...rest);
    };
    delete require.cache[require.resolve('../lib/oauth-proxy-supervisor')];
    supervisor = require('../lib/oauth-proxy-supervisor');
    supervisor.start({ port, dataDir: budgetDataDir });
    // Wait for the real health probe to succeed (rejects with the label otherwise).
    await waitForProxyHealthy(supervisor, port, 'oauth proxy healthy (proxy did not become healthy)');
  });

  it('qualifies native history control initialize, fork, cold readback, cancellation, deadline, and child close with a fake CLI', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-history-control-contract-'));
    const sandboxPolicy = { type: 'workspace-write', networkAccess: false, writableRootsRevision: null, allowedDomainsRevision: null };
    const makeControl = (fixture) => createCodexNativeHistoryControl({
      sourceRecipe: {
        controlAdapterVersion: CODEX_CONTROL_ADAPTER, programVersion: LATEST_QUALIFIED_CODEX_VERSION,
        executablePath: fixture.executablePath, codexHome: dir, homeDir: dir,
        workingDirectory: dir, tmpDir: dir, cyberAccessProgram: null,
        approvalPolicy: 'never', sandboxPolicy,
      },
      targetRecipe: {
        harness: 'codex-cli', harnessVersion: LATEST_QUALIFIED_CODEX_VERSION, providerId: 'fixture-provider',
        providerName: 'Fixture Provider', proxyPort: 1, alias: 'fixture-model',
        authEnvKey: 'CTM_WORKER_TOKEN', modelId: 'fixture-model', approvalPolicy: 'never',
        sandboxMode: 'workspace-write', cyberAccessProgram: null, sandboxPolicy, catalogPath: null,
      },
    });
    try {
      const fixture = writeFakeNativeHistoryCli(dir);
      const result = await makeControl(fixture).forkCheckpoint({
        sourceThreadId: fixture.sourceThreadId, lastTurnId: fixture.lastTurnId, sourceGeneration: 'generation-fixture',
      });
      assert.equal(result.targetThreadId, fixture.targetThreadId);
      assert.equal(result.coldResumeVerified, true);
      assert.equal(result.restoredCheckpoint.turnId, fixture.lastTurnId);
      assert.equal(JSON.parse(fs.readFileSync(fixture.statePath, 'utf8')).sourceThreadId, fixture.sourceThreadId);
      const roles = fs.readFileSync(fixture.rolePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      assert.equal(roles.length, 2, 'fork creator and cold reader are separate child lifetimes');
      assert.ok(roles.every((row) => row.role === 'ctm-native-history-control'));
      const events = fs.readFileSync(fixture.eventPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      assert.deepEqual(events.map((row) => row.event), ['start', 'exit', 'start', 'exit']);
      assert.notEqual(events[0].pid, events[2].pid, 'cold readback uses a distinct child process');
      assert.equal(events[1].pid, events[0].pid, 'fork creator exited before the cold reader started');
      assert.equal(events[3].pid, events[2].pid, 'cold reader child closed before return');

      const cancelDir = path.join(dir, 'cancel'); fs.mkdirSync(cancelDir);
      const cancelFixture = writeFakeNativeHistoryCli(cancelDir, 'hang');
      const cancelController = new AbortController();
      const cancelled = makeControl(cancelFixture).forkCheckpoint({
        sourceThreadId: cancelFixture.sourceThreadId, lastTurnId: cancelFixture.lastTurnId,
        sourceGeneration: 'generation-cancel',
      }, { signal: cancelController.signal });
      await waitFor(() => fs.existsSync(cancelFixture.rolePath), { label: 'native control child startup before cancel' });
      cancelController.abort();
      await assert.rejects(cancelled, (error) => error.code === 'transition_cancelled');
      assert.equal(fs.readFileSync(cancelFixture.rolePath, 'utf8').trim().split('\n').length, 1);
      assert.deepEqual(fs.readFileSync(cancelFixture.eventPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line).event), ['start', 'exit']);

      const deadlineDir = path.join(dir, 'deadline'); fs.mkdirSync(deadlineDir);
      const deadlineFixture = writeFakeNativeHistoryCli(deadlineDir, 'hang');
      await assert.rejects(makeControl(deadlineFixture).forkCheckpoint({
        sourceThreadId: deadlineFixture.sourceThreadId, lastTurnId: deadlineFixture.lastTurnId,
        sourceGeneration: 'generation-deadline',
        // one-sided: the 'hang' fixture never answers initialize, so only the deadline can settle this.
      }, { timeoutMs: 500 }), (error) => error.code === 'native_rpc_deadline'); /* timing-keep: one-sided; the hang fixture never answers initialize */
      // The deadline counts from spawn, so under host load it can fire before the fake child has
      // written anything; the contract is no respawn and no child outliving the call, not that the
      // child reached its first line.
      const readRows = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
      assert.ok(readRows(deadlineFixture.rolePath).length <= 1, 'the deadline path never respawns the child');
      for (const row of readRows(deadlineFixture.eventPath).filter((r) => r.event === 'start')) {
        assert.throws(() => process.kill(row.pid, 0), { code: 'ESRCH' }, `native control child ${row.pid} closed before the deadline rejection returned`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  after(async () => {
    await stopProxyAndWaitExit(supervisor, port);
    process.stderr.write = origWrite;
    // Drain before close(), like every other server here: close() alone waits on still-open sockets (exit-hang).
    for (const srv of [providerServer, modelServer]) { srv.closeAllConnections(); await new Promise((resolve) => srv.close(resolve)); }
    if (origMemdaPort === undefined) delete process.env.MEMDA_PORT;
    else process.env.MEMDA_PORT = origMemdaPort;
    if (origDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = origDataDir;
    if (origMemdaDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = origMemdaDataDir;
    if (origChildDataDir === undefined) delete process.env.CTM_TEST_CHILD_DATA_DIR;
    else process.env.CTM_TEST_CHILD_DATA_DIR = origChildDataDir;
    fs.rmSync(budgetDataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    providerRows = [contractRow({ base_url: `http://127.0.0.1:${modelPort}/v1` })];
    modelProbe = { status: 200, body: { choices: [{ message: { role: 'assistant', content: 'OK' } }], model: 'stub-model' } };
    lastModelRequest = null;
  });

  it('status() never exposes the admin secret, before or after a spawn', async () => {
    const status = await supervisor.status({ port });
    assert.equal(JSON.stringify(status).includes('X-CTM-Proxy-Admin'), false);
    // The secret itself is 64 hex chars; nothing that shape should appear in status().
    assert.doesNotMatch(JSON.stringify(status), /^[0-9a-f]{64}$/m);
  });

  it('the admin secret never appears in the child process output captured so far', () => {
    // capturedOutput accumulates the whole suite's [oauth-proxy] stdout/stderr lines.
    assert.doesNotMatch(capturedOutput, /admin[_-]?secret/i);
  });

  it('pushRoutesNow() replaces the route table from the Memda internal provider feed', async () => {
    const result = await supervisor.pushRoutesNow({ port });
    assert.equal(result.ok, true);
    assert.equal(result.count, 1);
  });

  it('listWorkerRoutes() exposes exact capabilities to delegation without credentials', async () => {
    const deployment = {
      version: 1, providerId: 'modal-route', routeId: 'modal-route', wireModelId: 'glm-5-3', identityId: 'zai/glm-5.3',
      factsRevision: 'a'.repeat(64), protocol: 'openai-chat', contextTokens: 128000, inputTokens: null,
      maxOutputTokens: 98304, limitsSource: 'vendor', sourceKey: 'model-facts-provider-api',
      observedAt: '2026-01-02T00:00:00.000Z', inputModalities: ['text'], toolCalling: null, reasoningLevels: [],
    };
    const { modelDeploymentsHash } = require('@memda/shared/coding-model-deployment');
    const metadataRevision = modelDeploymentsHash([deployment]);
    providerRows = [contractRow({
      id: 'modal-route',
      worker_capabilities: [{ model_id: 'glm-5-3', harness: 'claude-code', state: 'conformant', revision: 3 }],
      execution_profiles: { 'glm-5-3': { 'claude-code': { max_turns: 90 } } },
      max_output_tokens_facts: { 'glm-5-3': 98304 },
      model_deployments: [deployment], metadata_revision: metadataRevision,
    })];
    const rows = await supervisor.listWorkerRoutes();
    assert.deepEqual(rows, [{
      id: 'modal-route', enabled: true, routable: true,
      base_url: 'http://127.0.0.1:1/v1', upstream_apis: ['openai-chat'],
      worker_capabilities: [{ model_id: 'glm-5-3', harness: 'claude-code', state: 'conformant', revision: 3 }],
      execution_profiles: { 'glm-5-3': { 'claude-code': { max_turns: 90 } } },
      max_output_tokens_facts: { 'glm-5-3': 98304 },
      // display-only per-model pricing travels alongside the facts
      // (empty here — the fixture row carries no pricing).
      pricing: {},
      max_output_tokens: null,
      model_deployments: [deployment], metadata_revision: metadataRevision,
    }]);
    assert.equal(JSON.stringify(rows).includes('sk-fixture-not-real'), false);
  });

  it('pushRoutesNow() is a full replace -- re-pushing with a different provider set changes the count', async () => {
    providerRows = [
      contractRow({ id: 'route-a', headers: { authorization: 'Bearer k' } }),
      contractRow({ id: 'route-b', headers: { authorization: 'Bearer k' } }),
    ];
    const first = await supervisor.pushRoutesNow({ port });
    assert.equal(first.count, 2);
    providerRows = [contractRow({ id: 'route-a', headers: { authorization: 'Bearer k' } })];
    const second = await supervisor.pushRoutesNow({ port });
    assert.equal(second.count, 1);
  });

  it('generation probe distinguishes /models reachability from a valid inference and sends the fixed request', async () => {
    providerRows = [contractRow({
      base_url: `http://127.0.0.1:${modelPort}/v1`,
      upstream_apis: ['anthropic-messages', 'openai-responses', 'openai-chat'],
    })];
    await supervisor.pushRoutesNow({ port });
    const reachability = await supervisor.probeRoute('test-route', { port });
    assert.equal(reachability.reachable, true);
    assert.equal(reachability.status, 200);

    modelProbe = { status: 200, body: { data: [{ id: 'models-only' }] } };
    const unrelated = await supervisor.probeRouteGeneration('test-route', { model: 'fixture-model', port });
    assert.equal(unrelated.generation_succeeded, false);
    assert.equal(unrelated.http_status, 200);

    modelProbe = { status: 200, body: { choices: [{ message: { role: 'assistant', content: 'OK' } }], model: 'served-fixture' } };
    const result = await supervisor.probeRouteGeneration('test-route', { model: 'fixture-model', port });
    // Every probe result now also names the wire it dialled and how many wires
    // the route offers; with no face the wire is still the legacy chat preference (3 APIs advertised).
    assert.deepEqual(result, {
      generation_succeeded: true, http_status: 200, upstream_model: 'served-fixture',
      probe_wire: 'openai-chat', route_wire_count: 3,
    });
    assert.equal(lastModelRequest.method, 'POST');
    assert.equal(lastModelRequest.path, '/v1/chat/completions');
    assert.deepEqual(lastModelRequest.body, {
      model: 'fixture-model',
      messages: [{ role: 'user', content: 'Reply OK.' }],
      max_tokens: 16,
      stream: false,
    });
    assert.equal(lastModelRequest.headers.authorization, 'Bearer sk-fixture-not-real');

    modelProbe = {
      status: 200,
      body: { choices: [{ message: { role: 'assistant', content: null, reasoning_content: 'thinking', }, finish_reason: 'length' }] },
    };
    const truncated = await supervisor.probeRouteGeneration('test-route', { model: 'fixture-model', port });
    assert.equal(truncated.generation_succeeded, true);
  });

  it('generation probe requires an explicit model and rejects unknown and built-in OAuth routes', async () => {
    await supervisor.pushRoutesNow({ port });
    const missingModel = await supervisor.probeRouteGeneration('test-route', { port });
    assert.equal(missingModel.error, 'model_required');
    const unknown = await supervisor.probeRouteGeneration('missing-route', { model: 'fixture-model', port });
    assert.equal(unknown.error, 'route_unknown');
    const unsupported = await supervisor.probeRouteGeneration('anthropic-oauth', { model: 'fixture-model', port });
    assert.equal(unsupported.error, 'generation_probe_unsupported');
    // the optional `face` is a closed set. Anything else is refused before any probe.
    const invalidFace = await supervisor.probeRouteGeneration('test-route', { model: 'fixture-model', port, face: 'bogus' });
    assert.equal(invalidFace.error, 'invalid_face');
    assert.equal(invalidFace.http_status, 400);
    assert.equal(lastModelRequest, null);
  });

  it('generation probe reports quota classification and never returns upstream secrets', async () => {
    await supervisor.pushRoutesNow({ port });
    modelProbe = {
      status: 429,
      body: { code: 1308, message: 'provider-key-secret Your limit will reset at 2099-01-01T00:00:00Z body-secret-fixture' },
    };
    const result = await supervisor.probeRouteGeneration('test-route', { model: 'fixture-model', port });
    assert.equal(result.generation_succeeded, false);
    assert.equal(result.http_status, 429);
    assert.equal(result.failure.class, 'quota');
    assert.equal(result.failure.code, '1308');
    assert.equal(typeof result.failure.retry_after_ms, 'number');
    assert.ok(result.failure.retry_after_ms >= 0);
    assert.equal(result.failure.message, 'Generation probe failed');
    assert.doesNotMatch(JSON.stringify(result), /provider-key-secret|body-secret-fixture|header-secret-fixture/);
  });

  it('generation probe follows configured wire preference and recognizes messages and Responses outputs', async () => {
    await supervisor.pushRoutesNow({ port });
    providerRows = [contractRow({
      base_url: `http://127.0.0.1:${modelPort}/v1`,
      upstream_apis: ['anthropic-messages', 'openai-responses'],
    })];
    await supervisor.pushRoutesNow({ port });
    modelProbe = { status: 200, body: { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'OK' }] } };
    const anthropic = await supervisor.probeRouteGeneration('test-route', { model: 'fixture-model', port });
    assert.equal(anthropic.generation_succeeded, true);
    assert.equal(lastModelRequest.path, '/v1/messages');
    assert.equal(lastModelRequest.headers['anthropic-version'], '2023-06-01');
    assert.deepEqual(lastModelRequest.body, {
      model: 'fixture-model', max_tokens: 16, messages: [{ role: 'user', content: 'Reply OK.' }], stream: false,
    });

    providerRows = [contractRow({
      base_url: `http://127.0.0.1:${modelPort}/v1`,
      upstream_apis: ['anthropic-messages'],
      headers: { authorization: 'Bearer fixture', 'Anthropic-Version': '2024-06-15' },
    })];
    await supervisor.pushRoutesNow({ port });
    const versioned = await supervisor.probeRouteGeneration('test-route', { model: 'fixture-model', port });
    assert.equal(versioned.generation_succeeded, true);
    assert.equal(lastModelRequest.headers['anthropic-version'], '2024-06-15');

    providerRows = [contractRow({
      base_url: `http://127.0.0.1:${modelPort}/v1`,
      upstream_apis: ['openai-responses'],
    })];
    await supervisor.pushRoutesNow({ port });
    modelProbe = { status: 200, body: { object: 'response', status: 'completed', output: [] } };
    const responses = await supervisor.probeRouteGeneration('test-route', { model: 'fixture-model', port });
    assert.equal(responses.generation_succeeded, true);
    assert.equal(lastModelRequest.path, '/v1/responses');
    assert.deepEqual(lastModelRequest.body, {
      model: 'fixture-model', input: 'Reply OK.', max_output_tokens: 16, stream: false,
    });
  });

  it('generation probe accepts a null Responses error field and rejects oversized provider bodies safely', async () => {
    await supervisor.pushRoutesNow({ port });
    providerRows = [contractRow({
      base_url: `http://127.0.0.1:${modelPort}/v1`,
      upstream_apis: ['openai-responses'],
    })];
    await supervisor.pushRoutesNow({ port });
    modelProbe = { status: 200, body: { object: 'response', status: 'completed', output: [], error: null } };
    const response = await supervisor.probeRouteGeneration('test-route', { model: 'fixture-model', port });
    assert.equal(response.generation_succeeded, true);

    modelProbe = { status: 200, body: 'oversized-secret-fixture'.repeat(4000) };
    const oversized = await supervisor.probeRouteGeneration('test-route', { model: 'fixture-model', port });
    assert.equal(oversized.generation_succeeded, false);
    assert.equal(oversized.failure.code, 'probe_response_too_large');
    assert.equal(oversized.failure.message, 'Generation probe failed');
    assert.doesNotMatch(JSON.stringify(oversized), /oversized-secret-fixture/);
  });

  it('generation probe fails closed for a route with no supported wire', async () => {
    providerRows = [contractRow({
      base_url: `http://127.0.0.1:${modelPort}/v1`,
      upstream_apis: ['unsupported-wire'],
    })];
    await supervisor.pushRoutesNow({ port });
    const rejectedRoute = await supervisor.probeRouteGeneration('test-route', { model: 'fixture-model', port });
    assert.equal(rejectedRoute.error, 'route_unknown');

    const result = await generationProbe.probeGeneration({
      baseUrl: `http://127.0.0.1:${modelPort}/v1`,
      headers: {},
      caPem: null,
      upstreamApis: ['unsupported-wire'],
    }, { model: 'fixture-model' });
    assert.equal(result.generation_succeeded, false);
    assert.equal(result.failure.code, 'probe_unsupported_wire');
    assert.equal(lastModelRequest, null);
  });

  // The pipeline pushRoutesNow() actually drives is Memda row -> _rowToAdminRoute()
  // (posted as body.routes) -> the child's routes.setRoutes()/getRoute()
  // (lib/model-proxy/routes.js, proven directly against the real module
  // above by tests/model-proxy-translate.test.js). Composing the two real
  // functions here proves the whole round-trip without needing a debug
  // surface into the child process's own module memory.
  it('a row with max_output_tokens/reasoning_field/reasoning_effort_default=low round-trips through _rowToAdminRoute -> buildRoute, and headers reach the proxy verbatim (no api_key on the contract at all)', () => {
    const row = contractRow({
      id: 'effort-row-low',
      headers: { authorization: 'Bearer k' },
      max_output_tokens: 4096, reasoning_field: 'reasoning_content', reasoning_effort_default: 'low',
    });
    const adminRoute = supervisor._internals._rowToAdminRoute(row);
    assert.equal('api_key' in adminRoute, false);
    assert.deepEqual(adminRoute.headers, { authorization: 'Bearer k' });
    const built = routesMod.buildRoute(adminRoute);
    assert.equal(built.maxOutputTokens, 4096);
    assert.equal(built.reasoningField, 'reasoning_content');
    assert.equal(built.reasoningEffortDefault, 'low');
    assert.deepEqual(built.headers, { authorization: 'Bearer k' });
  });

  it('a row with reasoning_effort_default NULL normalizes to medium; "off" stays "off"', () => {
    const nullRow = contractRow({ id: 'effort-row-null', headers: { authorization: 'Bearer k' } });
    const nullBuilt = routesMod.buildRoute(supervisor._internals._rowToAdminRoute(nullRow));
    assert.equal(nullBuilt.reasoningEffortDefault, 'medium');

    const offRow = contractRow({ id: 'effort-row-off', headers: { authorization: 'Bearer k' }, reasoning_effort_default: 'off' });
    const offBuilt = routesMod.buildRoute(supervisor._internals._rowToAdminRoute(offRow));
    assert.equal(offBuilt.reasoningEffortDefault, 'off');
  });

  it('mintWorkerToken() fails closed with a named error when the proxy is down', async () => {
    await stopProxyAndWaitExit(supervisor, port);
    try {
      await assert.rejects(
        () => supervisor.mintWorkerToken({ ctmSessionId: 'x', aliases: ['test-route'], port }),
        (err) => { assert.equal(err.code, 'proxy_not_running'); return true; },
      );
    } finally {
      // Restart for the remaining tests in this file.
      supervisor.start({ port, dataDir: budgetDataDir });
      await waitForProxyHealthy(supervisor, port, 'oauth proxy healthy (proxy did not come back up)');
    }
  });

  it('mintWorkerToken() fails closed with a named error when the port never answers', async (t) => {
    const dead = await holdDeadPort();
    t.after(() => dead.close());
    await assert.rejects(
      () => supervisor.mintWorkerToken({ ctmSessionId: 'x', aliases: ['test-route'], port: dead.port }),
      (err) => { assert.equal(err.code, 'proxy_unreachable'); return true; },
    );
  });

  it('mint -> token is accepted by the routed face (no 401); revoke -> the same token is rejected 401 revoked', async () => {
    await supervisor.pushRoutesNow({ port });
    const token = await supervisor.mintWorkerToken({ ctmSessionId: 'ctm-session-1', aliases: ['test-route'], ttlMs: 60_000, port });
    assert.match(token, /^ctmw_[0-9a-f]{32}$/);

    const before = await httpJson('POST', `http://127.0.0.1:${port}/r/test-route/v1/messages`, {
      headers: { authorization: `Bearer ${token}` },
      body: {},
    });
    // Token accepted (route lookup / upstream error may still fire, but never a token 401).
    assert.notEqual(before.status, 401);

    await supervisor.revokeWorkerToken(token, { port });
    const after = await httpJson('POST', `http://127.0.0.1:${port}/r/test-route/v1/messages`, {
      headers: { authorization: `Bearer ${token}` },
      body: {},
    });
    assert.equal(after.status, 401);
    assert.match(after.json?.error?.message || '', /revoked/);
  });

  it('carries the receipt invocation through supervisor, admin handler and the real proxy journal', async () => {
    await supervisor.pushRoutesNow({ port });
    const ctmSessionId = '5e5565ea-5e55-4fb9-8ac4-6e01b33e726b';
    const delegationInvocationId = 'supervisor-invocation-2';
    const generation = 2;
    const token = await supervisor.mintWorkerToken({ ctmSessionId, aliases: ['test-route'], ttlMs: 60_000,
      generation, modelId: 'fixture-model', routeId: 'test-route', harness: 'claude-code',
      policyRevision: 'exec-profile-v1', delegationInvocationId,
      policy: { revision: 'exec-profile-v1', maxProviderRequests: 1, maxOutputTokensTotal: 1000,
        maxOutputTokensPerRequest: 128, maxConsecutiveTruncationsNoAction: 2, deadlineMs: 60_000 }, port });
    const response = await httpJson('POST', `http://127.0.0.1:${port}/r/test-route/v1/messages`, {
      headers: { authorization: `Bearer ${token}` },
      body: { model: 'fixture-model', max_tokens: 64, messages: [{ role: 'user', content: 'identity test' }] },
    });
    assert.equal(response.status, 200);
    const exhausted = await httpJson('POST', `http://127.0.0.1:${port}/r/test-route/v1/messages`, {
      headers: { authorization: `Bearer ${token}` },
      body: { model: 'fixture-model', max_tokens: 64, messages: [{ role: 'user', content: 'second request' }] },
    });
    assert.equal(exhausted.status, 400, 'the proxy admission budget is active through supervisor minting without an authentication error');
    const file = path.join(budgetDataDir, 'worker-request-budgets', `${ctmSessionId}.${generation}.jsonl`);
    const completion = await waitFor(() => {
      if (!fs.existsSync(file)) return false;
      return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
        .find((record) => record.type === 'complete') || false;
    }, { intervalMs: 25, label: 'proxied completion journal' }).catch((error) => {
      const files = fs.existsSync(budgetDataDir) ? fs.readdirSync(budgetDataDir, { recursive: true }) : [];
      throw new Error(`${error.message}; dataFiles=${JSON.stringify(files)}`);
    });
    assert.equal(completion.generation, generation);
    assert.equal(completion.invocationId, delegationInvocationId);
    assert.match(completion.requestId, /^2-\d+$/, 'budget request ID stays numeric and generation-scoped');
  });

  it('extendWorkerToken() keeps a token valid past what a short TTL alone would allow', async () => {
    await supervisor.pushRoutesNow({ port });
    const token = await supervisor.mintWorkerToken({ ctmSessionId: 'ctm-session-2', aliases: ['test-route'], ttlMs: 2000, port });
    await supervisor.extendWorkerToken(token, { ttlMs: 60_000, port });
    // Causal barrier: a control token minted AFTER the target with the same short
    // TTL. Once the proxy child rejects it as expired (on the child's own clock),
    // the target's original 2000ms TTL has passed too.
    const control = await supervisor.mintWorkerToken({ ctmSessionId: 'ctm-session-2-control', aliases: ['test-route'], ttlMs: 2000, port });
    const send = (bearer) => httpJson('POST', `http://127.0.0.1:${port}/r/test-route/v1/messages`, {
      headers: { authorization: `Bearer ${bearer}` },
      body: {},
    });
    await waitFor(async () => (await send(control)).status === 401, { label: 'control token (minted after target, same short TTL) expired' });
    const resp = await send(token);
    assert.notEqual(resp.status, 401);
  });

  // waitForHealth() must POLL, not single-shot-probe -- during a real child's
  // cold start (just after spawn(), before its listener binds) a connect is refused instantly,
  // so a single fetch returns false in milliseconds instead of waiting out the caller's
  // budget. These two use their own stub server (never the real oauth-proxy child spawned in
  // before()) so they can control exactly when -- or whether -- /_health starts answering.
  describe('waitForHealth polling', () => {
    it('resolves true once a late-binding /_health starts answering within the timeout', async () => {
      // A held port nothing answers on: two probes reaching it prove the poller kept polling.
      const failing = await holdDeadPort();
      const healthyPromise = supervisor.waitForHealth({ port: failing.port, timeoutMs: HEALTH_HANG_GUARD_MS });
      try {
        await waitFor(() => failing.connections() >= 2, { label: 'waitForHealth kept polling across failed probes' });
      } finally {
        await failing.close();
      }
      const lateServer = http.createServer((req, res) => {
        if (req.url === '/_health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } else {
          res.writeHead(404);
          res.end();
        }
      });
      await new Promise((resolve) => lateServer.listen(failing.port, '127.0.0.1', resolve));
      try {
        const healthy = await healthyPromise;
        assert.equal(healthy, true);
      } finally {
        await new Promise((resolve) => lateServer.close(resolve));
      }
    });

    it('resolves false at timeoutMs (after polling, not on the first failed probe) when /_health never answers', async (t) => {
      const failing = await holdDeadPort();
      // FAKE: waitForHealth runs in this process and reads Date.now() plus a global
      // setTimeout between probes (lib/oauth-proxy-supervisor.js:289-308), so the test owns its
      // clock. The probes themselves stay real sockets; the test's own polls use the real timer.
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
      try {
        let settled = false;
        const healthyPromise = supervisor.waitForHealth({ port: failing.port, timeoutMs: HEALTH_HANG_GUARD_MS })
          .finally(() => { settled = true; });
        // Advance the 100 ms inter-probe sleep until a second probe reaches the stub.
        await waitFor(() => {
          t.mock.timers.tick(100);
          return failing.connections() >= 2;
        }, { label: 'waitForHealth polled a second failed probe', setTimeoutFn: realSetTimeout });
        // Then jump the fake clock past the deadline: the only way the wait can settle.
        await waitFor(() => {
          t.mock.timers.tick(HEALTH_HANG_GUARD_MS);
          return settled;
        }, { label: 'waitForHealth settled at its fake deadline', setTimeoutFn: realSetTimeout });
        const healthy = await healthyPromise;
        assert.equal(healthy, false);
        assert.ok(failing.connections() >= 2,
          `waitForHealth must poll out the full deadline, not resolve on the first failed probe (connections=${failing.connections()})`);
      } finally {
        t.mock.timers.reset();
        await failing.close();
      }
    });
  });

  // Regression: the cold-start lead-token adoption race. An adoption can be refused with
  // admin_rejected while the proxy child (spawned by that very adopt) is still starting,
  // and the failure path DELETED the token from the replay registry -- so the adopted PTY
  // stayed 401 "token missing" forever, even after Claude /login. adoptLeadToken() must
  // wait out real readiness and require the admin acknowledgment before it reports ok.
  //
  // A forged identity field on a native Claude message is the safe local authorization
  // probe: a valid native token reaches the purpose-specific validator and returns 400,
  // while an unknown token returns 401. The validator rejects before OAuth resolution or
  // any upstream call, and this test never grants the native token Codex /models access.
  describe('cold-start lead-token adoption', () => {
    const LEAD_ALIAS = 'anthropic-oauth';
    const nativeOwner = (ctmSessionId, processGeneration = 1) => ({
      ctmSessionId, aliases: [LEAD_ALIAS], bindings: [], processGeneration,
      purpose: 'native-claude-passthrough', delegateScope: false, harness: 'claude-code',
      providerThreadId: `native-thread-${ctmSessionId}-${processGeneration}`,
    });

    // A REAL strict-HTTPS request through the child's own native listener, carrying the issued client leaf.
    // The session header is deliberately NOT the owner's provider thread: the answer is therefore a bounded
    // authorization refusal that proves the whole ingress — handshake, live-owner resolution, carrier and
    // thread predicate — without ever forwarding anything upstream (so this stays hermetic).
    function nativeTlsProbe({ sessionId = 'deliberately-not-the-owner-thread' } = {}) {
      return new Promise((resolve, reject) => {
        const request = https.request({
          host: '127.0.0.1',
          port: nativePort,
          path: '/native-lead/v1/v1/messages',
          method: 'POST',
          agent: false, // one connection per request; see the testFetch note at the top of the file
          ca: nativeAuthority.caPem,
          cert: nativeClient.certPem,
          key: nativeClient.keyPem,
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer sk-ant-' + 'oat-synthetic-fixture',
            'x-claude-code-session-id': sessionId,
          },
        }, (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        });
        request.on('error', reject);
        request.end(JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 1, messages: [{ role: 'user', content: 'probe' }] }));
      });
    }

    // Every test here stops/restarts the shared child and owns the module-level registry
    // (and the pending-revoke set), so it snapshots and restores both.
    function isolate(t) {
      const { _leadTokens: registry, _pendingLeadRevokes: pending } = supervisor._internals;
      const savedRegistry = new Map(registry);
      const savedPending = new Set(pending);
      t.after(() => {
        registry.clear();
        for (const [token, entry] of savedRegistry) registry.set(token, entry);
        pending.clear();
        for (const token of savedPending) pending.add(token);
      });
      registry.clear();
      pending.clear();
      return registry;
    }

    // stop() sets child.killed synchronously, so isRunning() goes false before the OS
    // process is gone. Capture the real pid first and wait for the process itself to
    // disappear (which is also what releases its listener/port for the next start()).
    async function stopChild() {
      const { pid } = await supervisor.status({ port });
      assert.equal(typeof pid, 'number', 'a running child must report its pid');
      supervisor.stop();
      await waitFor(() => !processAlive(pid), { label: `proxy child pid ${pid} exited` });
    }

    function probe(token) {
      return httpJson('POST', `http://127.0.0.1:${port}/r/${LEAD_ALIAS}/v1/messages`, {
        headers: { authorization: `Bearer ${token}` },
        body: { model: 'native-probe-model', processGeneration: 1, max_tokens: 1,
          messages: [{ role: 'user', content: 'authorization only' }] },
      });
    }

    // Hold the response of every fetch call matching `match` (the request itself still
    // goes out, so the child has already acted by the time the test releases it).
    // Everything else -- other health probes, the revoke's admin DELETE -- reaches the
    // real child unmodified, and the real fetch is restored when the test ends. The
    // release is also registered as a teardown hook: a failed assertion or a stranded
    // wait must never leave an in-flight request held (or an adoption promise dangling)
    // while the child is torn down.
    function deferFetch(t, match) {
      const realFetch = globalThis.fetch;
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      let calls = 0;
      t.mock.method(globalThis, 'fetch', (url, init) => {
        if (!match(String(url), init)) return realFetch(url, init);
        calls += 1;
        const sent = realFetch(url, init);
        return gate.then(() => sent);
      });
      t.after(release);
      return { release, calls: () => calls };
    }

    it('refuses an invalid token or binding up front, without touching the registry or the child', async (t) => {
      const registry = isolate(t);
      const { pid } = await supervisor.status({ port });
      assert.equal(typeof pid, 'number', 'the shared child is running');

      assert.deepEqual(await supervisor.adoptLeadToken({ token: 'not-a-lead-token', ctmSessionId: 'refused-session', aliases: [LEAD_ALIAS], port }),
        { ok: false, reason: 'invalid_token' });
      // The proxy's own registerLeadToken() constraints, checked before the entry joins
      // the registry: a hard-invalid adoption is refused here rather than retained for
      // every future replay to fail on.
      const validNative = nativeOwner('refused-session');
      for (const binding of [
        { ...validNative, ctmSessionId: '' },
        { ...validNative, aliases: [] },
        { ...validNative, aliases: [''] },
        { ...validNative, aliases: [LEAD_ALIAS, 7] },
        { ...validNative, providerThreadId: 'native thread with spaces' },
        { ...validNative, processGeneration: 0 },
      ]) {
        assert.deepEqual(await supervisor.adoptLeadToken({ token: leadToken('e5'), ...binding, port }),
          { ok: false, reason: 'invalid_binding' }, JSON.stringify(binding));
      }

      assert.equal(registry.size, 0, 'a refused adoption never joins the registry');
      assert.equal(supervisor._internals._pendingLeadRevokes.size, 0);
      assert.equal((await supervisor.status({ port })).pid, pid, 'a refused adoption must not start or replace a child');
    });

    // the transport
    // carrier and its public certificate fingerprint are immutable registration identity. These are
    // registry/admin contracts only — the reserved mTLS listener does not exist yet (adds it), so
    // nothing here claims which request path may later authorize an mtls-v1 owner.
    it('records an mtls-v1 native owner, refuses a carrier, certificate or settings-reference rebind, and leaves a legacy owner byte-identical', async (t) => {
      const registry = isolate(t);
      const { pid } = await supervisor.status({ port });
      assert.equal(typeof pid, 'number', 'the shared child is running');

      // The REAL issued client leaf: an mtls-v1 registration now waits for the strict listener to become
      // ready, so the fixture uses a leaf the generated authority actually signed.
      const fingerprint = nativeClient.fingerprint;
      const settingsRef = '3b'.repeat(16);
      const mtlsToken = leadToken('e7');
      const mtlsOwner = { ...nativeOwner('carrier-mtls', 7), nativeTransport: 'mtls-v1',
        nativeCertFingerprint: fingerprint, nativeSettingsRef: settingsRef };
      assert.deepEqual(await supervisor.adoptLeadToken({ token: mtlsToken, ...mtlsOwner, port }), { ok: true });
      assert.deepEqual(registry.get(mtlsToken), mtlsOwner,
        'the acknowledged registration keeps the carrier, certificate and settings locator the caller named');
      // The acknowledgment is only meaningful if the certificate lane really answers it: one REAL TLS
      // request through the child, whose bounded refusal proves the peer certificate resolved to THIS owner.
      const probed = await nativeTlsProbe();
      assert.equal(probed.status, 403, probed.text);
      assert.match(probed.text, /native_thread_mismatch/);
      // Replaying an owner on its own identity is idempotent...
      assert.deepEqual(await supervisor.adoptLeadToken({ token: mtlsToken, ...mtlsOwner, port }), { ok: true });
      // ...while the other carrier is a rebind, never an in-place upgrade or downgrade.
      assert.deepEqual(await supervisor.adoptLeadToken({ token: mtlsToken, ...mtlsOwner, nativeTransport: 'legacy-bearer',
        nativeCertFingerprint: undefined, nativeSettingsRef: undefined, port }),
        { ok: false, reason: 'conflicting_binding' }, 'the same token cannot switch carrier');
      // ...and so is a different certificate on the same carrier.
      assert.deepEqual(await supervisor.adoptLeadToken({ token: mtlsToken, ...mtlsOwner, nativeCertFingerprint: '8'.repeat(64), port }),
        { ok: false, reason: 'conflicting_binding' }, 'the same token cannot switch certificate');
      // ...and so is a different reserved settings directory on the same carrier and certificate.
      assert.deepEqual(await supervisor.adoptLeadToken({ token: mtlsToken, ...mtlsOwner, nativeSettingsRef: '4b'.repeat(16), port }),
        { ok: false, reason: 'conflicting_binding' }, 'the same token cannot switch reserved directory');
      // An mTLS owner is replayed with the locator it recorded, never a defaulted or invented one.
      assert.equal(registry.get(mtlsToken).nativeSettingsRef, settingsRef);
      assert.deepEqual(registry.get(mtlsToken), mtlsOwner, 'a refused rebind leaves the owner untouched');

      // A native owner registered before this feature names no carrier at all and keeps its exact entry.
      const legacyToken = leadToken('18');
      const legacyOwner = nativeOwner('carrier-legacy', 8);
      assert.deepEqual(await supervisor.adoptLeadToken({ token: legacyToken, ...legacyOwner, port }), { ok: true });
      assert.deepEqual(registry.get(legacyToken), legacyOwner);
      assert.equal('nativeTransport' in registry.get(legacyToken), false, 'absence is the legacy lane');
      assert.equal('nativeCertFingerprint' in registry.get(legacyToken), false, 'and the legacy lane has no certificate');
      assert.equal('nativeSettingsRef' in registry.get(legacyToken), false, 'and no reserved settings directory');
      // Naming the legacy lane explicitly is the SAME registration as omitting it.
      assert.deepEqual(await supervisor.adoptLeadToken({ token: legacyToken, ...legacyOwner, nativeTransport: 'legacy-bearer',
        nativeSettingsRef: undefined, port }),
        { ok: true });
      assert.deepEqual(registry.get(legacyToken), legacyOwner, 'the default is resolved, not stored as a second identity');
    });

    it('refuses an unknown carrier, a malformed fingerprint, a malformed settings reference, and native fields on a routed-primary owner', async (t) => {
      const registry = isolate(t);
      const { pid } = await supervisor.status({ port });
      const owner = nativeOwner('carrier-invalid', 9);
      const fingerprint = '9'.repeat(64);
      for (const nativeTransport of ['plaintext', '', 'MTLS-V1', 'endpoint-v1', ['mtls-v1'], new String('mtls-v1')]) {
        assert.deepEqual(await supervisor.adoptLeadToken({ token: leadToken('19'), ...owner, nativeTransport,
          nativeCertFingerprint: fingerprint, nativeSettingsRef: '5b'.repeat(16), port }),
          { ok: false, reason: 'invalid_binding' }, JSON.stringify(nativeTransport));
      }
      const settingsRef = '6b'.repeat(16);
      // mtls-v1 without a certificate, and a certificate on the legacy carrier, are both refused — and the
      // same pairing holds for the public settings locator.
      for (const overrides of [{ nativeTransport: 'mtls-v1', nativeSettingsRef: settingsRef },
        { nativeCertFingerprint: fingerprint, nativeSettingsRef: settingsRef },
        { nativeTransport: 'legacy-bearer', nativeCertFingerprint: fingerprint, nativeSettingsRef: settingsRef },
        { nativeTransport: 'mtls-v1', nativeCertFingerprint: '9'.repeat(63), nativeSettingsRef: settingsRef },
        { nativeTransport: 'mtls-v1', nativeCertFingerprint: 'G'.repeat(64), nativeSettingsRef: settingsRef },
        { nativeTransport: 'mtls-v1', nativeCertFingerprint: fingerprint },
        { nativeTransport: 'mtls-v1', nativeCertFingerprint: fingerprint, nativeSettingsRef: '' },
        { nativeTransport: 'mtls-v1', nativeCertFingerprint: fingerprint, nativeSettingsRef: settingsRef.toUpperCase() },
        { nativeTransport: 'mtls-v1', nativeCertFingerprint: fingerprint, nativeSettingsRef: settingsRef.slice(0, 31) },
        { nativeTransport: 'mtls-v1', nativeCertFingerprint: fingerprint, nativeSettingsRef: `${settingsRef}0` },
        { nativeTransport: 'mtls-v1', nativeCertFingerprint: fingerprint, nativeSettingsRef: `g${settingsRef.slice(1)}` },
        { nativeTransport: 'mtls-v1', nativeCertFingerprint: fingerprint, nativeSettingsRef: fingerprint },
        { nativeTransport: 'mtls-v1', nativeCertFingerprint: fingerprint, nativeSettingsRef: 7 },
        // Regression: a single-element array coerces to
        // its digest under a bare `.test()`, so it used to be normalized and recorded as the owner's
        // certificate. The normalizer now requires a primitive string first.
        { nativeTransport: 'mtls-v1', nativeCertFingerprint: [fingerprint], nativeSettingsRef: settingsRef },
        { nativeCertFingerprint: [fingerprint], nativeSettingsRef: settingsRef },
        { nativeTransport: 'mtls-v1', nativeCertFingerprint: new String(fingerprint), nativeSettingsRef: settingsRef },
        // The same primitive-string boundary applies to the settings locator itself.
        { nativeTransport: 'mtls-v1', nativeCertFingerprint: fingerprint, nativeSettingsRef: [settingsRef] },
        { nativeTransport: 'mtls-v1', nativeCertFingerprint: fingerprint, nativeSettingsRef: new String(settingsRef) },
        { nativeSettingsRef: settingsRef }]) {
        assert.deepEqual(await supervisor.adoptLeadToken({ token: leadToken('39'), ...owner, ...overrides, port }),
          { ok: false, reason: 'invalid_binding' }, JSON.stringify(overrides));
      }
      // A routed-primary owner has no native carrier: supplied fields are refused, never ignored.
      assert.deepEqual(await supervisor.adoptLeadToken({ token: leadToken('29'), port,
        ctmSessionId: 'carrier-routed', aliases: ['routed-route'],
        bindings: [{ alias: 'routed-route', wireModelId: 'm', harness: 'claude-code', metadataRevision: 'a'.repeat(64) }],
        processGeneration: 9, purpose: 'routed-primary', delegateScope: true, harness: 'claude-code',
        nativeTransport: 'mtls-v1', nativeCertFingerprint: fingerprint, nativeSettingsRef: settingsRef }),
      { ok: false, reason: 'invalid_binding' });
      assert.equal(registry.size, 0, 'a refused carrier never joins the registry');
      assert.equal((await supervisor.status({ port })).pid, pid, 'a refused carrier must not replace the child');
    });

    it('adopts several tokens while the child is cold-starting and every one authorizes the moment adopt() resolves', async (t) => {
      const registry = isolate(t);
      await stopChild();
      // Spawn the child and adopt in the same tick: its listener is not bound yet, which
      // is exactly the window the old code turned into a permanent token deletion.
      assert.equal(supervisor.start({ port, dataDir: budgetDataDir }).ok, true);
      const tokens = [leadToken('a1'), leadToken('b2'), leadToken('c3')];

      const adopted = await Promise.all(tokens.map((token, index) => supervisor.adoptLeadToken({
        token, ...nativeOwner(`cold-start-session-${index}`, index + 1), port,
      })));
      assert.deepEqual(adopted, tokens.map(() => ({ ok: true })));
      assert.equal(registry.size, tokens.length, 'every adopted token stays in the replay registry');

      // Deliberately NO polling between adopt() resolving and these probes: an ok that
      // only becomes true later is the falsely early success this regression is about.
      for (const token of tokens) {
        const resp = await probe(token);
        assert.equal(resp.status, 400, `adopted native token must authorize then reject forged body identity (got ${resp.status}: ${resp.text})`);
        assert.match(resp.json?.error?.code || '', /invalid_model/);
      }
      const unknown = await probe(leadToken('ff'));
      assert.equal(unknown.status, 401, 'an unknown token must stay 401');
      assert.equal(unknown.json?.error?.message, 'token missing', 'the production symptom is a proxy 401 token missing');
      assert.equal(lastModelRequest, null, 'authorization probes do not reach the configured model upstream');
    });

    it('adopting while the child is down reports ok only after the registration landed', async (t) => {
      isolate(t);
      await stopChild();
      const token = leadToken('d4');

      const adopted = await supervisor.adoptLeadToken({
        token, ...nativeOwner('down-child-session', 4), port,
      });
      assert.deepEqual(adopted, { ok: true });
      const resp = await probe(token);
      assert.equal(resp.status, 400, `the child must have acknowledged the native registration before returning the authorization rejection (got ${resp.status}: ${resp.text})`);
      assert.equal(lastModelRequest, null, 'the safe native probe never reaches the upstream');
    });

    // The replay half of the carrier contract: a fresh child starts empty, so start()'s replay must
    // re-register the SAME recorded carrier and certificate rather than a defaulted identity
    // ("no cross-carrier upgrade" for the mTLS lane).
    it('replays the recorded mtls carrier and certificate into a fresh child', async (t) => {
      isolate(t);
      await stopChild();
      const token = leadToken('4a');
      // The real issued leaf, so the replayed owner is one the restarted child can actually authorize.
      const fingerprint = nativeClient.fingerprint;
      const settingsRef = 'b8'.repeat(16);
      const owner = { ...nativeOwner('carrier-replay', 10), nativeTransport: 'mtls-v1',
        nativeCertFingerprint: fingerprint, nativeSettingsRef: settingsRef };
      assert.equal(owner.nativeCertFingerprint.length, 64, 'sanity: the fixture is a 64-character digest');
      assert.equal(owner.nativeSettingsRef.length, 32, 'sanity: the fixture is a 32-character settings locator');
      assert.equal(supervisor.start({ port, dataDir: budgetDataDir }).ok, true);
      assert.deepEqual(await supervisor.adoptLeadToken({ token, ...owner, port }), { ok: true });

      const realFetch = globalThis.fetch;
      // The fence is the ACKNOWLEDGMENT, not the initiation. The wrapper keeps
      // the caller's own real fetch promise (so the supervisor still receives the original response, body
      // intact) and records a replay ACK ONLY once that response is an HTTP 200. The record carries BOTH
      // halves explicitly, because they are different things: `sentBody` is the owner union this process
      // SENT (from `init.body`), while `ackBody` is what the child deliberately answers with — `{token}`
      // only (oauth-proxy's admin ACK). Asserting the owner fields against the ACK was conflation, not a
      // contract; the production ACK is NOT expanded to carry them.
      const replayAcks = [];
      t.mock.method(globalThis, 'fetch', (url, init) => {
        const pending = realFetch(url, init);
        if (!String(url).endsWith('/_admin/tokens') || !init || init.method !== 'POST') return pending;
        let sentBody = null;
        try { sentBody = JSON.parse(init.body); } catch { sentBody = null; }
        return pending.then(async (response) => {
          // `clone()` reads the body without consuming the response the caller is about to use.
          let ackBody = null;
          try { ackBody = await response.clone().json(); } catch { ackBody = null; }
          replayAcks.push({ status: response.status, ackBody, sentBody });
          return response;
        });
      });
      await stopChild();
      assert.equal(supervisor.start({ port, dataDir: budgetDataDir }).ok, true);
      await waitFor(() => replayAcks.some((ack) => ack.status === 200
        && ack.ackBody && ack.ackBody.token === token
        && ack.sentBody && ack.sentBody.token === token),
        { label: 'the replayed native carrier was ACKNOWLEDGED with HTTP 200 by the fresh child' });
      const ack = replayAcks.find((row) => row.status === 200
        && row.ackBody && row.ackBody.token === token
        && row.sentBody && row.sentBody.token === token);
      assert.equal(ack.status, 200, 'the replay registration was acknowledged, not merely initiated');
      // The ACK is exactly the documented shape: the token, nothing more.
      assert.deepEqual(ack.ackBody, { token }, 'the admin ACK carries the token and no owner fields');
      // ...and the SENT registration body is where the replayed owner union is asserted.
      assert.equal(ack.sentBody.nativeTransport, 'mtls-v1');
      assert.equal(ack.sentBody.nativeCertFingerprint, fingerprint);
      assert.equal(ack.sentBody.nativeSettingsRef, settingsRef,
        'the replayed owner names the directory it reserved, not a defaulted or invented one');
      assert.equal(ack.sentBody.purpose, 'native-claude-passthrough');
      assert.equal(ack.sentBody.harness, 'claude-code');
      await waitFor(() => supervisor.waitForHealth({ port, timeoutMs: 500 }), { label: 'replay child health' });
      // ...and the replayed owner works through the RESTARTED child, not merely as an outgoing POST: a real
      // TLS request on the restarted child's native port resolves the certificate to the replayed owner.
      // The replay's own registration is asynchronous, so the listener may still be binding: this waits on
      // the CONDITION (a real bounded authorization answer) instead of assuming the bind already happened.
      await waitFor(async () => {
        try {
          const probed = await nativeTlsProbe();
          return probed.status === 403 && /native_thread_mismatch/.test(probed.text);
        } catch {
          return false; // expected: the strict listener has not finished binding yet
        }
      }, { label: 'the restarted child authorizes the replayed owner over real TLS' });
    });

    // The other half of the incident: a readiness failure is reported honestly, is bounded
    // by the existing 5 s budget, and is transient-only -- the binding stays in the trusted
    // replay registry, so the token that production lost forever is recoverable by adopting
    // the same token against the child that actually answers.
    it('keeps the binding through a bounded readiness failure and the same token authorizes after a real adopt', async (t) => {
      const registry = isolate(t);
      const token = leadToken('28');
      const owner = nativeOwner('readiness-failure', 5);
      // A held port nothing answers on (a stolen port can answer the probe).
      const dead = await holdDeadPort();
      t.after(() => dead.close());
      // The suite child is running; this adoption targets a port where nothing can answer.
      const failed = await supervisor.adoptLeadToken({
        token, ...owner, port: dead.port,
      });
      assert.equal(failed.ok, false);
      assert.equal(failed.reason, 'proxy_unavailable');
      assert.equal(typeof failed.error, 'string');
      // The registry a later start()/replay registers from must still hold the binding.
      assert.deepEqual(registry.get(token), owner);
      // Deliberately no "still unauthorized before the retry" probe: a concurrent
      // start()'s background replay awaits pushRoutesNow(), then iterates the LIVE registry
      // and may already have restored this retained token -- desired recovery, not a bug,
      // and not something to schedule around. The contract under test is that THIS failed
      // admin attempt is reported honestly as proxy_unavailable (not a rejection), that the
      // binding survives for that replay/retry to use, and that the same token's explicit
      // adoption below is acknowledged and immediately authorizing.

      // Same token, the real child: ok only after its acknowledgment, and authorized
      // immediately -- no polling between adopt() resolving and this probe.
      assert.deepEqual(await supervisor.adoptLeadToken({
        token, ...owner, port,
      }), { ok: true });
      assert.deepEqual(registry.get(token), owner);
      const authorized = await probe(token);
      assert.equal(authorized.status, 400, `the recovered native token authorizes immediately and rejects forged body identity (got ${authorized.status}: ${authorized.text})`);
      assert.equal(lastModelRequest, null, 'neither readiness failure nor recovery causes provider inference');
    });

    // The awaited adoption opened a new window: the entry is in the registry, the child
    // is not yet registering it, and a revoke can land in between. The registration that
    // follows must not resurrect it.
    it('never resurrects a token revoked while the adoption was still waiting for readiness', async (t) => {
      isolate(t);
      await stopChild();
      const token = leadToken('f6');
      const owner = nativeOwner('revoke-race', 6);
      assert.equal(supervisor.start({ port, dataDir: budgetDataDir }).ok, true);
      // A genuinely live token first, so the revoke below has something real to revoke.
      assert.deepEqual(await supervisor.adoptLeadToken({ token, ...owner, port }), { ok: true });
      assert.equal((await probe(token)).status, 400);

      // Hold THIS adoption's readiness answer until the revoke has landed.
      const held = deferFetch(t, (url) => url.endsWith('/_health'));
      const adopting = supervisor.adoptLeadToken({ token, ...owner, port });
      await waitFor(() => held.calls() > 0, { label: 'in-flight adoption reached its readiness probe' });

      assert.deepEqual(await supervisor.revokeLeadToken(token, { port }), { ok: true, proxyReached: true });
      assert.equal(supervisor._internals._leadTokens.has(token), false);

      held.release();
      const adopted = await adopting;
      assert.equal(adopted.ok, false, 'an adoption whose token was revoked while it waited must not report ok');
      assert.equal(adopted.reason, 'revoked');
      assert.equal(supervisor._internals._leadTokens.has(token), false, 'a revoked token must not rejoin the registry');
      const resp = await probe(token);
      assert.equal(resp.status, 401, 'the child must not be left authorizing a revoked token');
      assert.match(resp.json?.error?.message || '', /revoked/);
    });

    // The mirror window: the child registers the token, the revoke lands before the
    // acknowledgment is read, and the late registration has to be reaped -- not reported
    // as ok and not left live on the child.
    it('reaps a registration acknowledged after a concurrent revoke instead of reporting ok', async (t) => {
      isolate(t);
      await stopChild();
      const token = leadToken('17');
      const owner = nativeOwner('reap-race', 7);
      const dead = await holdDeadPort(); // held, so the revoke's DELETE cannot land
      t.after(() => dead.close());
      assert.equal(supervisor.start({ port, dataDir: budgetDataDir }).ok, true);
      assert.deepEqual(await supervisor.adoptLeadToken({ token, ...owner, port }), { ok: true });
      assert.equal((await probe(token)).status, 400);

      // Hold this adoption's REGISTRATION answer only (the revoke's DELETE must pass
      // through): the child has already registered the token when the revoke runs.
      const held = deferFetch(t, (url, init) => url.endsWith('/_admin/tokens') && init?.method === 'POST');
      const adopting = supervisor.adoptLeadToken({ token, ...owner, port });
      await waitFor(() => held.calls() > 0, { label: 'in-flight adoption reached its registration' });

      const revoked = await supervisor.revokeLeadToken(token, { port: dead.port });
      assert.deepEqual(revoked, { ok: false, reason: 'revoke_pending', error: revoked.error });
      assert.equal(supervisor._internals._pendingLeadRevokes.has(token), true);

      held.release();
      const adopted = await adopting;
      assert.equal(adopted.ok, false, 'a registration acknowledged after a revoke must never be reported as ok');
      assert.equal(adopted.reason, 'revoked');
      assert.equal(supervisor._internals._leadTokens.has(token), false);
      assert.equal(supervisor._internals._pendingLeadRevokes.size, 0, 'the late registration is reaped through the existing revoke path');
      const resp = await probe(token);
      assert.equal(resp.status, 401);
      assert.match(resp.json?.error?.message || '', /revoked/);
    });

    // the TLS listener's refusals are countable too, and the line carries only the
    // existing finite reason code -- never the certificate digest, the bearer, or any header value.
    it('a native-listener denial writes exactly one refused line with its finite reason, and no credential bytes', async (t) => {
      isolate(t);
      const token = leadToken('9f');
      const owner = { ...nativeOwner('refusal-owner', 1), nativeTransport: 'mtls-v1',
        nativeCertFingerprint: nativeClient.fingerprint, nativeSettingsRef: '5c'.repeat(16) };
      assert.deepEqual(await supervisor.adoptLeadToken({ token, ...owner, port }), { ok: true });

      const before = readProxyLog(budgetDataDir).length;
      // A real mTLS request on the strict lane whose session header is not the owner's provider
      // thread: the answer is the listener's own 403 `native_thread_mismatch` denial.
      const probed = await nativeTlsProbe();
      assert.equal(probed.status, 403, probed.text);
      assert.match(probed.text, /native_thread_mismatch/);
      await waitFor(() => readProxyLog(budgetDataDir).slice(before).includes('[model-proxy] refused status=403 reason=native_thread_mismatch'),
        { label: 'the native denial line was written to the proxy log', intervalMs: 25 });
      const delta = readProxyLog(budgetDataDir).slice(before);
      assert.equal(delta.split('[model-proxy] refused status=403 reason=native_thread_mismatch').length - 1, 1, delta);
      const refused = delta.split('\n').filter((line) => line.includes('[model-proxy] refused'));
      assert.equal(refused.length, 1, delta);
      assert.equal(delta.includes(nativeClient.fingerprint), false, 'no certificate digest bytes');
      assert.equal(delta.includes('sk-ant-' + 'oat-synthetic-fixture'), false, 'no Authorization header value');
    });
  });

  // ── the pinned data directory and the TLS-ready acknowledgment ──
  describe('pinned data directory and the TLS-ready acknowledgment', () => {
    function isolateRegistry(t) {
      const { _leadTokens: registry, _pendingLeadRevokes: pending } = supervisor._internals;
      const savedRegistry = new Map(registry);
      const savedPending = new Set(pending);
      t.after(() => {
        registry.clear();
        for (const [token, entry] of savedRegistry) registry.set(token, entry);
        pending.clear();
        for (const token of savedPending) pending.add(token);
      });
      registry.clear();
      pending.clear();
      return registry;
    }

    async function stopChild() {
      const { pid } = await supervisor.status({ port });
      assert.equal(typeof pid, 'number', 'a running child must report its pid');
      supervisor.stop();
      await waitFor(() => !processAlive(pid), { label: `proxy child pid ${pid} exited` });
    }

    async function startChild(dataDir) {
      // Source-confirmed by tests/env-guard.js:66-82: the env guard rides
      // NODE_OPTIONS into every spawned child and honours CTM_TEST_CHILD_DATA_DIR verbatim -- when it is
      // absent the guard DELETES CTM_DATA_DIR and hands the child a fresh `ctm-child-data-*` directory, so
      // a child started with an explicit, authority-bearing directory silently resolved a root with no
      // authority (`[native-authority-diagnostic] code=native_tls_authority_missing root=ctm-data
      // exists=false`). This is the EXISTING explicit-child contract, not a new one: opt in per start, and
      // restore the inherited value afterwards so a later start really uses the root it asked for.
      process.env.CTM_TEST_CHILD_DATA_DIR = dataDir;
      return startAndAwaitChild(supervisor, { port, dataDir }, 'proxy child healthy');
    }

    // The inherited value is saved ONCE for this describe and restored in its after() hook (see below), so
    // every start in this file opts in consistently and no other file observes a leaked override.
    let savedChildDataDir;

    // A native mtls-v1 owner as the admin handler accepts it, with the caller's own fingerprint.
    const mtlsOwnerBody = (token, fingerprint) => ({
      kind: 'lead', token, ctmSessionId: `pinned-${token.slice(-4)}`,
      aliases: ['anthropic-oauth'], bindings: [], processGeneration: 1,
      purpose: 'native-claude-passthrough', delegateScope: false, harness: 'claude-code',
      providerThreadId: `pinned-thread-${token.slice(-4)}`,
      nativeTransport: 'mtls-v1', nativeCertFingerprint: fingerprint, nativeSettingsRef: 'aa'.repeat(16),
    });

    // The safe authorization probe: a valid native token reaches the purpose validator and gets a bounded
    // non-401 answer, an unknown token gets 401 'token missing'. That difference is how "no grant was
    // created on the child" is observed from outside the proxy.
    function probe(token) {
      return httpJson('POST', `http://127.0.0.1:${port}/r/anthropic-oauth/v1/messages`, {
        headers: { authorization: `Bearer ${token}` },
        body: { model: 'native-probe-model', processGeneration: 1, max_tokens: 1, messages: [{ role: 'user', content: 'authorization only' }] },
      });
    }

    it('start() resolves ONE canonical directory and refuses a different one while the child is running', async (t) => {
      isolateRegistry(t);
      const started = await startChild(budgetDataDir);
      assert.equal(supervisor._internals._activeChildDataDir, budgetDataDir,
        'the resolved directory is captured at spawn, not re-derived later');
      const { pid } = await supervisor.status({ port });
      const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-proxy-other-data-dir-'));
      try {
        const refused = supervisor.start({ port, dataDir: otherDir });
        assert.equal(refused.ok, false);
        assert.equal(refused.reason, 'data_dir_mismatch');
        assert.equal(refused.running, true);
        assert.equal(refused.pid, pid, 'a directory mismatch never restarts or replaces the live child');
        assert.equal((await supervisor.status({ port })).pid, pid, 'and the child is still the same process');
        // The SAME directory is still the old idempotent answer, so nothing about the existing callers changed.
        assert.deepEqual(supervisor.start({ port, dataDir: budgetDataDir }),
          { ok: true, running: true, port, pid, alreadyRunning: true });
        assert.equal(started.pid, pid);
      } finally {
        fs.rmSync(otherDir, { recursive: true, force: true });
      }
    });

    it('an mtls-v1 registration is acknowledged only after the strict listener is ready: no authority in the pinned directory means a bounded refusal and NO grant', async (t) => {
      isolateRegistry(t);
      const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-proxy-no-authority-'));
      try {
        await stopChild();
        await startChild(emptyDir);
        const token = leadToken('b1');
        const fingerprint = 'b1'.repeat(32);
        const rejected = await supervisor.adoptLeadToken({ token, ...mtlsOwnerBody(token, fingerprint), port });
        assert.equal(rejected.ok, false);
        assert.equal(rejected.reason, 'admin_rejected');
        assert.match(String(rejected.error || ''), /native_lead_listener_authority_unavailable/);
        // The child really has no grant: its own /r/ lane reports the token as missing, not merely refused.
        const probed = await probe(token);
        assert.equal(probed.status, 401);
        assert.equal(probed.json?.error?.message, 'token missing', 'a listener that never became ready created no owner');

        // A concurrent identical replay is refused the same way, and still creates nothing.
        const replay = await supervisor.adoptLeadToken({ token, ...mtlsOwnerBody(token, fingerprint), port });
        assert.equal(replay.ok, false);
        assert.equal((await probe(token)).status, 401);
      } finally {
        await stopChild();
        await startChild(budgetDataDir);
        fs.rmSync(emptyDir, { recursive: true, force: true });
      }
    });

    it('legacy registration never initializes the transport: a legacy-bearer native owner is acknowledged on a child with no authority at all', async (t) => {
      isolateRegistry(t);
      const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-proxy-legacy-no-authority-'));
      try {
        await stopChild();
        await startChild(emptyDir);
        const token = leadToken('c2');
        const adopted = await supervisor.adoptLeadToken({
          token, ctmSessionId: 'legacy-pinned', aliases: ['anthropic-oauth'], bindings: [],
          processGeneration: 1, purpose: 'native-claude-passthrough', delegateScope: false,
          harness: 'claude-code', providerThreadId: 'legacy-pinned-thread', port,
        });
        assert.deepEqual(adopted, { ok: true });
        // The token IS live on the child, and it is on the legacy lane: the request reaches the native
        // purpose validator (400 invalid_model for a forged body identity) rather than 401 token missing.
        const probed = await probe(token);
        assert.equal(probed.status, 400, `legacy registration must not initialize TLS (got ${probed.status}: ${probed.text})`);
        assert.match(probed.json?.error?.code || '', /invalid_model/);
        assert.equal(supervisor._internals._activeChildDataDir, emptyDir);
      } finally {
        await stopChild();
        await startChild(budgetDataDir);
        fs.rmSync(emptyDir, { recursive: true, force: true });
      }
    });
  });
});

// ── open_streams accounting ──
// The truth surfaces. open_streams is the number this whole design is judged on, so it is proved
// against a REAL child on a leased port pair with a REAL upstream that holds its response open --
// never against a stubbed counter.
describe('open_streams accounting and the counted SIGTERM exit', () => {
  const ALIAS = 'streams';
  const MODEL = 'streams-model';
  const BINDING = { alias: ALIAS, wireModelId: MODEL, harness: 'claude-code', metadataRevision: 'a'.repeat(64) };

  // Each case owns its own copy of the supervisor module (its child handle, admin secret and lead
  // registry are per-instance module state), its own mkdtemp data dir and its own leased port pair.
  function freshSupervisor(t) {
    delete require.cache[require.resolve('../lib/oauth-proxy-supervisor')];
    const instance = require('../lib/oauth-proxy-supervisor');
    t.after(() => { try { instance.stop(); } catch { /* expected: already stopped */ } });
    return instance;
  }

  // Opt into the env guard's explicit-child contract (see the note in the describe above): the
  // child resolves exactly the directory this case prepared, and the inherited value is restored.
  function pinChildDataDir(t, dataDir) {
    const saved = process.env.CTM_TEST_CHILD_DATA_DIR;
    process.env.CTM_TEST_CHILD_DATA_DIR = dataDir;
    t.after(() => {
      if (saved === undefined) delete process.env.CTM_TEST_CHILD_DATA_DIR;
      else process.env.CTM_TEST_CHILD_DATA_DIR = saved;
    });
  }

  function childDataDir(t) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-proxy-streams-'));
    fs.chmodSync(dataDir, 0o700);
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    return dataDir;
  }

  // A real upstream that accepts the request and holds its response open until the test releases it:
  // the proxy's own client response is then genuinely in flight, which is exactly what is counted.
  async function holdOpenUpstream(t) {
    const port = await pickPortNumber();
    const held = [];
    const server = http.createServer((req, res) => {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      held.push({ release });
      gate.then(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          type: 'message', id: 'msg_streams', role: 'assistant', model: MODEL,
          content: [{ type: 'text', text: 'held' }], stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        }));
      });
    });
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    const release = () => { for (const entry of held) entry.release(); };
    t.after(() => {
      release();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close();
    });
    return { port, held, release };
  }

  // The route row carries a real deployment: a routed-primary lead token is authorized against the
  // deployment facts (alias / wireModelId / harness / factsRevision), never against a bare alias.
  function routeRow(baseUrl) {
    const deployment = {
      version: 1, providerId: ALIAS, routeId: ALIAS, wireModelId: MODEL, identityId: 'streams/model',
      factsRevision: BINDING.metadataRevision, protocol: 'anthropic-messages', contextTokens: 200000,
      inputTokens: null, maxOutputTokens: 4096, limitsSource: 'vendor', sourceKey: 'streams-fixture',
      observedAt: '2026-10-22T00:00:00.000Z', inputModalities: ['text'], toolCalling: null, reasoningLevels: [],
    };
    const { modelDeploymentsHash } = require('@memda/shared/coding-model-deployment');
    return {
      id: ALIAS, type: 'anthropic', base_url: baseUrl, headers: {},
      upstream_apis: ['anthropic-messages'], max_output_tokens: 4096,
      reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
      model_deployments: [deployment], metadata_revision: modelDeploymentsHash([deployment]),
    };
  }

  async function startChildWithRoute(t, dataDir) {
    const upstream = await holdOpenUpstream(t);
    const supervisor = freshSupervisor(t);
    pinChildDataDir(t, dataDir);
    const { port } = pickAdjacentPorts();
    supervisor._internals._setRouteFetcherForTest(async () => [routeRow(`http://127.0.0.1:${upstream.port}/v1`)]);
    const started = supervisor.start({ port, dataDir });
    assert.equal(started.ok, true, JSON.stringify(started));
    await waitFor(() => supervisor.waitForHealth({ port, timeoutMs: 500 }), { label: 'proxy child healthy' });
    await supervisor.pushRoutesNow({ port });
    const reg = await supervisor.registerLeadToken({
      ctmSessionId: 'streams', aliases: [ALIAS], bindings: [BINDING], processGeneration: 1, port,
    });
    assert.equal(reg.ok, true, JSON.stringify(reg));
    return { supervisor, port, token: reg.token, upstream };
  }

  function streamMessage(port, token) {
    return testFetch(`http://127.0.0.1:${port}/r/${ALIAS}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: MODEL, max_tokens: 1, messages: [{ role: 'user', content: 'hold' }] }),
    });
  }

  function healthFields(port) {
    return testFetch(`http://127.0.0.1:${port}/_health`).then((resp) => resp.json());
  }

  it('a held-open stream reads open_streams:1 and 0 once it ends, with the process identity fields', async (t) => {
    const dataDir = childDataDir(t);
    const { supervisor, port, token, upstream } = await startChildWithRoute(t, dataDir);
    const pid = (await supervisor.status({ port })).pid;

    assert.equal((await healthFields(port)).open_streams, 0, 'an idle proxy holds no open stream');

    const pending = streamMessage(port, token);
    await waitFor(async () => (await healthFields(port)).open_streams === 1, { label: 'the held-open stream is counted', intervalMs: 50 });
    await waitFor(() => upstream.held.length === 1, { label: 'the upstream received the held request', intervalMs: 50 });

    const health = await healthFields(port);
    assert.equal(health.ok, true);
    assert.equal(health.pid, pid);
    assert.equal(health.generation, 1);
    assert.equal(health.protocol, 'proxy-v1');
    assert.equal(health.floor_version, 0);
    assert.equal(health.draining, false);
    assert.equal(health.open_streams, 1);
    assert.equal(typeof health.started_at, 'string');
    assert.ok(Number.isFinite(Date.parse(health.started_at)), health.started_at);
    // The fields that were already there keep their names and types.
    assert.equal(typeof health.routes, 'number');
    assert.equal(typeof health.aborted_streams, 'number');
    assert.equal(typeof health.oauth_token_present, 'boolean');

    upstream.release();
    const resp = await pending;
    assert.equal(resp.status, 200);
    await resp.json();
    await waitFor(async () => (await healthFields(port)).open_streams === 0, { label: 'the finished stream is no longer counted' });
  });

  it('SIGTERM with two held-open streams writes one exit record and one exit line, and exits 143', async (t) => {
    const dataDir = childDataDir(t);
    const { supervisor, port, token, upstream } = await startChildWithRoute(t, dataDir);
    const pid = (await supervisor.status({ port })).pid;

    // The handler is attached at creation, so a connection cut by the exit can never surface as an
    // unhandled rejection in this process.
    const pending = [streamMessage(port, token), streamMessage(port, token)]
      .map((p) => p.catch((err) => ({ error: String((err && err.code) || err) })));
    await waitFor(async () => (await healthFields(port)).open_streams === 2, { label: 'both streams are open', intervalMs: 50 });
    await waitFor(() => upstream.held.length === 2, { label: 'the upstream received both held requests', intervalMs: 50 });

    // No CTM-side token may be replayed by the supervisor's crash auto-restart: this case observes the
    // exit of THIS child, and the recovery decision belongs to the successor path.
    supervisor._internals._leadTokens.clear();

    process.kill(pid, 'SIGTERM');
    await waitFor(() => !processAlive(pid), { label: `proxy child pid ${pid} exited on SIGTERM`, intervalMs: 10 });

    // the child's own line, in its log file, now carrying the writer's identity prefix.
    const exitLine = new RegExp(`\\[model-proxy\\] \\d{4}-\\d\\d-\\d\\dT[^ ]+Z pid=${pid} exit reason=SIGTERM open_streams=2`);
    await waitFor(() => exitLine.test(readProxyLog(dataDir)), { label: 'the exit line, prefixed with the writer pid, was written to the proxy log', intervalMs: 25 });
    assert.equal((readProxyLog(dataDir).match(new RegExp(exitLine.source, 'g')) || []).length, 1, 'exactly one exit line');

    const recordPath = path.join(dataDir, 'oauth-proxy', 'last-exit.json');
    const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    assert.deepEqual(record, { v: 1, at: record.at, pid, reason: 'SIGTERM', openStreams: 2 });
    assert.ok(Number.isFinite(Date.parse(record.at)), record.at);
    assert.equal(fs.statSync(recordPath).mode & 0o777, 0o600, 'the exit record is owner-only');

    const status = await supervisor.status({ port });
    assert.equal(status.running, false);
    assert.equal(status.last_error, 'exited code=143', 'the supervisor still classifies a SIGTERM as a non-zero-code exit');

    // The held client requests are cut, exactly as they are today (owns drain): nothing waits.
    await Promise.all(pending);
    upstream.release();
  });
});

// ── the proxy survives the process that spawned it, and the next CTM adopts it ──
// Every case below stands up the SAME shape: a SECOND node process (the "spawner") starts the proxy
// through the supervisor and then exits, leaving a detached proxy behind whose stdout/stderr IS its own
// log file; the test process then plays the next CTM. The spawner prints one JSON line -- the proxy pid
// and a worker token it minted -- and then waits for a byte on stdin, so a case can hold it alive while
// it starts a request that has to span the exit.
const SURVIVOR_SPAWNER_SOURCE = [
  "'use strict';",
  'const supervisor = require(process.env.PROXY_SUPERVISOR_PATH);',
  'const [portArg, dataDir] = process.argv.slice(1);',
  'const port = Number(portArg);',
  "supervisor._internals._setRouteFetcherForTest(async () => JSON.parse(process.env.PROXY_ROUTES_JSON || '[]'));",
  '(async () => {',
  '  supervisor.start({ port, dataDir }); // Decides asynchronously -- the wait below settles it',
  '  const healthy = await supervisor.waitForHealth({ port, timeoutMs: 15000 });',
  '  const settled = await supervisor.status({ port });',
  '  await supervisor.pushRoutesNow({ port });',
  "  const token = await supervisor.mintWorkerToken({ ctmSessionId: 'survivor-adopt', aliases: [process.env.PROXY_ALIAS], ttlMs: 300000, port });",
  "  process.stdout.write(JSON.stringify({ pid: settled.pid, mode: settled.mode, healthy, token }) + '\\n');",
  '  process.stdin.resume();',
  "  process.stdin.once('data', () => process.exit(0));",
  "})().catch((err) => { process.stderr.write('[spawner] ' + String((err && err.stack) || err) + '\\n'); process.exit(1); });",
].join('\n');

describe('the proxy survives its spawner and the next CTM adopts it', () => {
  const ALIAS = 'survivor-route';
  const MODEL = 'survivor-model';
  const SUPERVISOR_PATH = path.join(__dirname, '..', 'lib', 'oauth-proxy-supervisor.js');

  // Each case owns its own copy of the supervisor module (its child handle, admin secret and lead
  // registry are per-instance module state), its own mkdtemp data dir and its own leased port pair.
  function freshSupervisor(t) {
    delete require.cache[require.resolve('../lib/oauth-proxy-supervisor')];
    const instance = require('../lib/oauth-proxy-supervisor');
    t.after(() => { try { instance.stop(); } catch { /* expected: already stopped */ } });
    return instance;
  }

  // The env guard honours CTM_TEST_CHILD_DATA_DIR verbatim, so the child resolves exactly the directory
  // this case prepared (the record and the secret live under it).
  function pinChildDataDir(t, dataDir) {
    const saved = process.env.CTM_TEST_CHILD_DATA_DIR;
    process.env.CTM_TEST_CHILD_DATA_DIR = dataDir;
    t.after(() => {
      if (saved === undefined) delete process.env.CTM_TEST_CHILD_DATA_DIR;
      else process.env.CTM_TEST_CHILD_DATA_DIR = saved;
    });
  }

  function childDataDir(t) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-proxy-survivor-'));
    fs.chmodSync(dataDir, 0o700);
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    return dataDir;
  }

  function psField(pid, field) {
    return execFileSync('ps', ['-o', `${field}=`, '-p', String(pid)], { encoding: 'utf8' }).trim();
  }

  // The route row carries a real deployment: a routed request resolves its alias to the deployment facts
  // (alias / wireModelId / harness / factsRevision) that the token is authorized against.
  function anthropicRouteRow(upstreamPort) {
    const deployment = {
      version: 1, providerId: ALIAS, routeId: ALIAS, wireModelId: MODEL, identityId: 'survivor/model',
      factsRevision: 'c'.repeat(64), protocol: 'anthropic-messages', contextTokens: 200000,
      inputTokens: null, maxOutputTokens: 4096, limitsSource: 'vendor', sourceKey: 'survivor-fixture',
      observedAt: '2026-10-22T00:00:00.000Z', inputModalities: ['text'], toolCalling: null, reasoningLevels: [],
    };
    const { modelDeploymentsHash } = require('@memda/shared/coding-model-deployment');
    return {
      id: ALIAS, type: 'anthropic', base_url: `http://127.0.0.1:${upstreamPort}/v1`, headers: {},
      upstream_apis: ['anthropic-messages'], max_output_tokens: 4096,
      reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
      model_deployments: [deployment], metadata_revision: modelDeploymentsHash([deployment]),
    };
  }

  // A real upstream: one anthropic message, whole.
  async function steadyUpstream(t, body) {
    const port = await pickPortNumber();
    const server = http.createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
      });
    });
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    t.after(() => { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); server.close(); });
    return port;
  }

  function messageBody(text) {
    return JSON.stringify({
      type: 'message', id: 'msg_survivor', role: 'assistant', model: MODEL,
      content: [{ type: 'text', text }], stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  }

  // The spawner: a second node process that starts the proxy, prints one JSON line and then HOLDS (it
  // exits when its stdin is closed). Two promises describe it -- `printed` settles on that line, so a case
  // can read the proxy pid and token while the spawner is still alive, and `exited` settles when the
  // process itself is gone. `exitSpawner()` releases it. The survivor is never this process's child, so
  // the teardown kills it by pid (a proxy the case adopted was already stopped by it).
  function startSpawner(t, { dataDir, port, routes }) {
    const child = spawn(process.execPath, ['-e', SURVIVOR_SPAWNER_SOURCE, String(port), dataDir], {
      env: {
        ...process.env,
        PROXY_SUPERVISOR_PATH: SUPERVISOR_PATH,
        PROXY_ROUTES_JSON: JSON.stringify(routes),
        PROXY_ALIAS: ALIAS,
        CTM_TEST_CHILD_DATA_DIR: dataDir,
        // The survivor is meant to outlive its spawner: env-guard's parent-death watchdog (inherited via
        // NODE_OPTIONS into every descendant) would otherwise reap it 2 s after the spawner exits, which
        // is the very survival this case is here to prove. The interval is its documented test seam.
        CTM_TEST_PARENT_WATCHDOG_MS: '600000',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let pendingLine = null;
    const printed = new Promise((resolve, reject) => { pendingLine = { resolve, reject }; });
    // A case that only reads `printed` must never see an unhandled rejection: this is the teardown guard.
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
          pendingLine.reject(new Error(`spawner exited code=${code} without printing its JSON line: stderr=${err.slice(0, 400)}`));
          pendingLine = null;
        } else if (pendingLine) {
          pendingLine.resolve(info);
          pendingLine = null;
        }
        if (code !== 0) {
          reject(new Error(`spawner exited code=${code}: ${err.slice(0, 600)}`));
          return;
        }
        resolve(info);
      });
    });
    t.after(async () => {
      try { child.stdin.end('\n'); } catch { /* expected: stdin already closed */ }
      try {
        // The hang guard is the deadline; the SIGKILL below is the
        // fallback, so a wedged spawner fails this case rather than hanging the file.
        await waitFor(() => child.exitCode !== null, { label: 'spawner exited during teardown', intervalMs: 50 });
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

  function routedMessage(port, token) {
    return testFetch(`http://127.0.0.1:${port}/r/${ALIAS}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: MODEL, max_tokens: 16, messages: [{ role: 'user', content: 'survivor' }] }),
    });
  }

  it('start() spawns the proxy detached with its own log file, and it outlives the process that spawned it', async (t) => {
    const dataDir = childDataDir(t);
    const { port } = pickAdjacentPorts();
    const upstreamPort = await steadyUpstream(t, messageBody('survivor-a'));
    const spawner = startSpawner(t, { dataDir, port, routes: [anthropicRouteRow(upstreamPort)] });
    spawner.exitSpawner();
    const info = await spawner.exited;

    assert.equal(info.mode, 'child', 'the spawner spawned (never adopted)');
    assert.equal(info.healthy, true, 'the spawned proxy answered /_health');
    assert.ok(Number.isSafeInteger(info.pid) && info.pid > 0, `proxy pid: ${info.pid}`);

    // The child's stdout/stderr ARE oauth-proxy.log: the relay is gone, so the listening line lands there.
    await waitFor(() => /\[oauth-proxy\] \S+Z pid=\d+ listening/.test(readProxyLog(dataDir)), { label: 'the proxy log received the listening line', intervalMs: 25 });
    assert.equal(readProxyLog(dataDir).includes('EADDRINUSE'), false, readProxyLog(dataDir).slice(-1000));

    // Detached proof: the survivor is its own session/group leader and, once its spawner is gone, is
    // re-parented to an orphan parent -- pid 1, or on Linux the `systemd --user` subreaper --
    // neither is true of a plain child.
    const { orphanParentPids } = require('@memda/shared/orphan-parents');
    const orphanParents = orphanParentPids();
    await waitFor(() => orphanParents.has(Number(psField(info.pid, 'ppid'))), { label: `the survivor was re-parented to an orphan parent (${[...orphanParents].join('/')})`, intervalMs: 25 });
    assert.equal(psField(info.pid, 'pgid'), String(info.pid), 'the survivor leads its own process group');
    assert.equal(processAlive(info.pid), true);
  });

  it('the next CTM adopts the survivor instead of spawning a second proxy', async (t) => {
    const dataDir = childDataDir(t);
    const { port } = pickAdjacentPorts();
    const upstreamPort = await steadyUpstream(t, messageBody('survivor-b'));
    const spawner = startSpawner(t, { dataDir, port, routes: [anthropicRouteRow(upstreamPort)] });
    spawner.exitSpawner();
    const info = await spawner.exited;

    const supervisor = freshSupervisor(t);
    const started = supervisor.start({ port, dataDir });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.mode, 'adopting', 'a ps-verified record is decided asynchronously');
    assert.equal(started.pid, info.pid);

    await waitForProxyHealthy(supervisor, port, 'the adopted proxy is healthy');
    assert.equal(supervisor._internals._mode, 'adopted');
    assert.deepEqual(
      { pid: supervisor._internals._adopted.pid, generation: supervisor._internals._adopted.generation, decision: supervisor._internals._adopted.decision },
      { pid: info.pid, generation: 1, decision: 'compatible' },
    );
    const status = await supervisor.status({ port });
    assert.equal(status.mode, 'adopted');
    assert.equal(status.pid, info.pid);
    assert.equal(status.generation, 1);
    assert.equal(typeof status.closureHash, 'string');
    assert.equal(status.closureHash.length, 64);
    // One proxy, not two: the address was never re-bound by a fresh child.
    assert.equal(readProxyLog(dataDir).includes('EADDRINUSE'), false, readProxyLog(dataDir).slice(-1000));
    await waitFor(() => instanceRecord.readInstanceRecord({ dataDir }).pid === info.pid, { label: 'the record still names the survivor' });
  });

  it('a stream in flight across the spawner\'s exit completes byte-for-byte under the adopter', async (t) => {
    const dataDir = childDataDir(t);
    const { port } = pickAdjacentPorts();
    // One byte per 250 ms for 3 s, as SLICES of one exact body: the client must receive every byte.
    const body = messageBody('s'.repeat(1200));
    const per = Math.ceil(body.length / 12);
    const slices = [];
    for (let i = 0; i < body.length; i += per) slices.push(body.slice(i, i + per));
    let written = 0;
    const upstreamPort = await pickPortNumber();
    const upstream = http.createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        let index = 0;
        const tick = () => {
          if (index >= slices.length) { res.end(); return; }
          res.write(slices[index]);
          written += 1;
          index += 1;
          realSetTimeout(tick, 250);
        };
        tick();
      });
    });
    await new Promise((resolve) => upstream.listen(upstreamPort, '127.0.0.1', resolve));
    t.after(() => { if (typeof upstream.closeAllConnections === 'function') upstream.closeAllConnections(); upstream.close(); });

    const spawner = startSpawner(t, { dataDir, port, routes: [anthropicRouteRow(upstreamPort)] });
    const info = await spawner.printed;
    const pending = routedMessage(port, info.token);
    // The stream is genuinely mid-flight when the spawner leaves: its first slice is already written.
    await waitFor(() => written >= 1, { label: 'the upstream sent the first slice', intervalMs: 25 });
    spawner.exitSpawner();
    await spawner.exited;

    const supervisor = freshSupervisor(t);
    assert.equal(supervisor.start({ port, dataDir }).mode, 'adopting');
    await waitForProxyHealthy(supervisor, port, 'the adopted proxy is healthy');
    assert.equal(supervisor._internals._mode, 'adopted');

    const resp = await pending;
    assert.equal(resp.status, 200);
    const received = await resp.text();
    assert.equal(received, body, 'every byte of the in-flight stream arrived, in order');
    assert.equal(written, slices.length, 'the upstream finished its 12 slices across the adoption');
  });

  it('a ctmw_ token minted through the spawner still authorizes after adoption, with no replay', async (t) => {
    const dataDir = childDataDir(t);
    const { port } = pickAdjacentPorts();
    const upstreamPort = await steadyUpstream(t, messageBody('survivor-d'));
    const spawner = startSpawner(t, { dataDir, port, routes: [anthropicRouteRow(upstreamPort)] });
    spawner.exitSpawner();
    const info = await spawner.exited;
    assert.match(info.token, /^ctmw_[0-9a-f]{32}$/);

    const supervisor = freshSupervisor(t);
    supervisor.start({ port, dataDir });
    await waitForProxyHealthy(supervisor, port, 'the adopted proxy is healthy');

    // No replay stands behind this: the adopter's own lead-token registry is empty, and the minted token
    // exists only in the survivor's memory -- the 200 can come from nowhere else.
    assert.equal(supervisor._internals._leadTokens.size, 0, 'nothing was replayed into the adopted proxy');
    const resp = await routedMessage(port, info.token);
    assert.equal(resp.status, 200, await resp.text());
  });

  it('a record naming a dead pid is reaped and a fresh proxy is spawned with a new secret', async (t) => {
    const dataDir = childDataDir(t);
    const { port } = pickAdjacentPorts();
    const upstreamPort = await steadyUpstream(t, messageBody('survivor-e1'));
    // A pid that has certainly exited: this is the "CTM died, so did its proxy" case.
    const doomed = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    await new Promise((resolve) => doomed.on('exit', resolve));
    instanceRecord.writeInstanceRecord({
      dataDir,
      record: {
        v: 1, pid: doomed.pid, port, nativePort: port + 1, protocol: 'proxy-v1', floorVersion: 0,
        closureHash: 'a'.repeat(64), closureFiles: [], generation: 1, predecessorPid: null,
        startedAt: new Date().toISOString(), draining: false,
      },
    });
    instanceRecord.writeAdminSecret({ dataDir, secret: 'seeded-by-the-previous-boot' });

    const supervisor = freshSupervisor(t);
    pinChildDataDir(t, dataDir);
    supervisor._internals._setRouteFetcherForTest(async () => [anthropicRouteRow(upstreamPort)]);
    const started = supervisor.start({ port, dataDir }); // a secret on disk -> probe the port, then spawn
    assert.deepEqual([started.mode, started.pid], ['adopting', null], JSON.stringify(started));
    await waitForProxyHealthy(supervisor, port, 'the freshly spawned proxy is healthy');
    const childPid = supervisor._internals._child.pid; assert.notEqual(childPid, doomed.pid);
    assert.notEqual(instanceRecord.readAdminSecret({ dataDir }), 'seeded-by-the-previous-boot');
    assert.match(instanceRecord.readAdminSecret({ dataDir }), /^[0-9a-f]{64}$/);
    assert.equal(instanceRecord.readInstanceRecord({ dataDir }).pid, childPid);
  });

  it('a record naming a live foreign pid is reaped without signalling it, then a fresh proxy is spawned', async (t) => {
    const dataDir = childDataDir(t);
    const { port } = pickAdjacentPorts();
    const upstreamPort = await steadyUpstream(t, messageBody('survivor-e2'));
    // This process is alive, and its ps command line does not name oauth-proxy.js: the pid-reuse case.
    assert.equal(instanceRecord.isProxyProcess(process.pid), false, 'precondition: this test process is not a proxy');
    instanceRecord.writeInstanceRecord({
      dataDir,
      record: {
        v: 1, pid: process.pid, port, nativePort: port + 1, protocol: 'proxy-v1', floorVersion: 0,
        closureHash: 'b'.repeat(64), closureFiles: [], generation: 1, predecessorPid: null,
        startedAt: new Date().toISOString(), draining: false,
      },
    });
    let signalled = false;
    const onSigterm = () => { signalled = true; };
    process.on('SIGTERM', onSigterm);
    t.after(() => process.removeListener('SIGTERM', onSigterm));

    const supervisor = freshSupervisor(t);
    pinChildDataDir(t, dataDir);
    supervisor._internals._setRouteFetcherForTest(async () => [anthropicRouteRow(upstreamPort)]);
    const started = supervisor.start({ port, dataDir });
    assert.equal(started.mode, 'adopting', JSON.stringify(started));
    await waitForProxyHealthy(supervisor, port, 'the freshly spawned proxy is healthy');
    const childPid = supervisor._internals._child.pid;
    assert.notEqual(childPid, process.pid);
    assert.equal(signalled, false, 'a pid the ps probe did not recognise is never signalled');
    assert.equal(processAlive(process.pid), true);
    await waitFor(() => instanceRecord.readInstanceRecord({ dataDir }).pid === childPid,
      { label: 'the stale record was replaced by the fresh spawn', intervalMs: 25 });
  });

  it('stop() in adopted mode ends the survivor, unlinks the record and the secret, and reports not running', async (t) => {
    const dataDir = childDataDir(t);
    const { port } = pickAdjacentPorts();
    const upstreamPort = await steadyUpstream(t, messageBody('survivor-f'));
    const spawner = startSpawner(t, { dataDir, port, routes: [anthropicRouteRow(upstreamPort)] });
    spawner.exitSpawner();
    const info = await spawner.exited;

    const supervisor = freshSupervisor(t);
    supervisor.start({ port, dataDir });
    await waitForProxyHealthy(supervisor, port, 'the adopted proxy is healthy');
    assert.equal(supervisor._internals._mode, 'adopted');

    const stopped = supervisor.stop();
    assert.deepEqual(stopped, { ok: true, running: false, mode: 'adopted' });
    await waitFor(() => !processAlive(info.pid), { label: `the adopted proxy pid ${info.pid} exited`, intervalMs: 10 });
    assert.equal(fs.existsSync(instanceRecord.instanceRecordPath(dataDir)), false, 'no record survives an explicit stop');
    assert.equal(fs.existsSync(instanceRecord.adminSecretPath(dataDir)), false, 'no secret survives an explicit stop');
    assert.equal(supervisor.isRunning(), false);
  });

  it('the survivor keeps serving after 1,000 /_health requests, and its log keeps growing', async (t) => {
    const dataDir = childDataDir(t);
    const { port } = pickAdjacentPorts();
    const upstreamPort = await steadyUpstream(t, messageBody('survivor-g'));
    const spawner = startSpawner(t, { dataDir, port, routes: [anthropicRouteRow(upstreamPort)] });
    spawner.exitSpawner();
    const info = await spawner.exited;

    const statuses = [];
    for (let done = 0; done < 1000; done += 25) {
      const batch = await Promise.all(Array.from({ length: 25 }, () =>
        testFetch(`http://127.0.0.1:${port}/_health`).then((resp) => resp.status).catch(() => 0)));
      statuses.push(...batch);
    }
    assert.equal(statuses.length, 1000);
    assert.deepEqual([...new Set(statuses)], [200], 'every health probe answered 200');

    // The write path is the point: a request line goes to a FILE, not to a pipe whose reader is gone.
    const before = fs.statSync(instanceRecord.proxyLogPath(dataDir)).size;
    const resp = await routedMessage(port, info.token);
    assert.equal(resp.status, 200, await resp.text());
    await waitFor(() => fs.statSync(instanceRecord.proxyLogPath(dataDir)).size > before,
      { label: 'the log grew after the spawner was gone', intervalMs: 25 });
    assert.equal(readProxyLog(dataDir).includes('[model-proxy] req alias='), true);
    assert.equal(processAlive(info.pid), true, 'the survivor is still alive');
  });

  it('the shutdown hook registers SIGINT only — no exit and no SIGTERM listener', async (t) => {
    const dataDir = childDataDir(t);
    const { port } = pickAdjacentPorts();
    const supervisor = freshSupervisor(t);
    pinChildDataDir(t, dataDir);
    const before = {
      exit: process.listeners('exit').length,
      sigterm: process.listeners('SIGTERM').length,
      sigint: process.listeners('SIGINT').length,
    };
    const started = supervisor.start({ port, dataDir });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(process.listeners('exit').length, before.exit, 'a CTM exit is a reconnect for the proxy');
    assert.equal(process.listeners('SIGTERM').length, before.sigterm, 'a CTM SIGTERM is a reconnect too');
    assert.equal(process.listeners('SIGINT').length, before.sigint + 1, 'SIGINT is the one operator stop');
    await waitForProxyHealthy(supervisor, port, 'the freshly spawned proxy is healthy');
  });
});

// ── the code on disk changed, so the RUNNING proxy
// spawns its successor from that disk, passes over its two LISTENING sockets and the memory-only state
// that has no other authority, waits for `ready`, stops accepting, drains its in-flight streams and
// exits 0 ──
describe('the proxy hands its listening sockets and its memory to a successor it spawns', () => {
  const ALIAS = 'handoff-route';
  const MODEL = 'handoff-model';
  const BINDING = { alias: ALIAS, wireModelId: MODEL, harness: 'claude-code', metadataRevision: 'd'.repeat(64) };

  function freshSupervisor(t) {
    delete require.cache[require.resolve('../lib/oauth-proxy-supervisor')];
    const instance = require('../lib/oauth-proxy-supervisor');
    t.after(() => { try { instance.stop(); } catch { /* expected: already stopped */ } });
    return instance;
  }

  function pinChildDataDir(t, dataDir) {
    const saved = process.env.CTM_TEST_CHILD_DATA_DIR;
    process.env.CTM_TEST_CHILD_DATA_DIR = dataDir;
    t.after(() => {
      if (saved === undefined) delete process.env.CTM_TEST_CHILD_DATA_DIR;
      else process.env.CTM_TEST_CHILD_DATA_DIR = saved;
    });
  }

  function childDataDir(t) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-proxy-handoff-'));
    fs.chmodSync(dataDir, 0o700);
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    return dataDir;
  }

  // A successor is a grandchild that OUTLIVES the predecessor which spawned it, so the env guard's
  // parent-death watchdog (inherited through NODE_OPTIONS into every descendant) would otherwise reap it
  // 2 s after the predecessor exits -- the very survival these cases exist to prove. Its interval is the
  // documented test seam, exactly as the survivor path uses it. Nothing else owns this process: it is
  // killed by pid in killPid() below.
  function holdParentWatchdogOpen(t) {
    const saved = process.env.CTM_TEST_PARENT_WATCHDOG_MS;
    process.env.CTM_TEST_PARENT_WATCHDOG_MS = '600000';
    t.after(() => {
      if (saved === undefined) delete process.env.CTM_TEST_PARENT_WATCHDOG_MS;
      else process.env.CTM_TEST_PARENT_WATCHDOG_MS = saved;
    });
  }

  function killPid(t, pid) {
    t.after(() => { try { process.kill(pid, 'SIGTERM'); } catch { /* expected: already gone */ } });
  }

  // The route row carries a real deployment: a routed-primary lead token is authorized against the
  // deployment facts (alias / wireModelId / harness / factsRevision), never against a bare alias.
  function routeRow(upstreamPort) {
    const deployment = {
      version: 1, providerId: ALIAS, routeId: ALIAS, wireModelId: MODEL, identityId: 'handoff/model',
      factsRevision: BINDING.metadataRevision, protocol: 'anthropic-messages', contextTokens: 200000,
      inputTokens: null, maxOutputTokens: 4096, limitsSource: 'vendor', sourceKey: 'handoff-fixture',
      observedAt: '2026-10-22T00:00:00.000Z', inputModalities: ['text'], toolCalling: null, reasoningLevels: [],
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
      type: 'message', id: 'msg_handoff', role: 'assistant', model: MODEL,
      content: [{ type: 'text', text }], stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  }

  // A real upstream: one whole anthropic message, immediately.
  async function steadyUpstream(t, text) {
    const port = await pickPortNumber();
    const server = http.createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(messageBody(text));
      });
    });
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    t.after(() => { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); server.close(); });
    return port;
  }

  // One byte every 250 ms for ≥3 s, as SLICES of one exact body: the client must receive every byte.
  async function sliceUpstream(t, { slices = 12, intervalMs = 250 } = {}) {
    const port = await pickPortNumber();
    const body = messageBody('s'.repeat(1200));
    const per = Math.ceil(body.length / slices);
    const parts = [];
    for (let i = 0; i < body.length; i += per) parts.push(body.slice(i, i + per));
    let opened = 0;
    let finished = 0;
    const server = http.createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        opened += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        let index = 0;
        const tick = () => {
          if (index >= parts.length) { finished += 1; res.end(); return; }
          res.write(parts[index]);
          index += 1;
          realSetTimeout(tick, intervalMs);
        };
        tick();
      });
    });
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    t.after(() => { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); server.close(); });
    return { port, body, parts: parts.length, opened: () => opened, finished: () => finished };
  }

  function healthFields(port) {
    return testFetch(`http://127.0.0.1:${port}/_health`).then((resp) => resp.json());
  }

  function routedRequest(port, token, { model = MODEL } = {}) {
    return testFetch(`http://127.0.0.1:${port}/r/${ALIAS}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: 'user', content: 'handoff' }] }),
    });
  }

  function adminGet(port, pathName, secret) {
    return httpJson('GET', `http://127.0.0.1:${port}${pathName}`, { headers: { 'x-ctm-proxy-admin': secret } });
  }

  // The successor is spawned DETACHED, so while the predecessor waits for it its parent is still the
  // predecessor. That parent link is how a case can name the process the predecessor is waiting for.
  function proxyChildrenOf(parentPid) {
    const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).split('\n');
    const pids = [];
    for (const line of rows) {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
      if (!match) continue;
      if (Number(match[2]) === parentPid && /oauth-proxy\.js/.test(match[3])) pids.push(Number(match[1]));
    }
    return pids;
  }

  // A real child of the supervisor with one routed alias, a lead token and (optionally) a worker token.
  async function startManagedChild(t, dataDir, upstreamPort, { worker = false } = {}) {
    const supervisor = freshSupervisor(t);
    pinChildDataDir(t, dataDir);
    const { port } = pickAdjacentPorts();
    supervisor._internals._setRouteFetcherForTest(async () => [routeRow(upstreamPort)]);
    // A fresh directory has no record to adopt, so the choice is asynchronous: this await is
    // what turns the start into the real child whose pid every caller of this helper hands to the handoff.
    await startAndAwaitChild(supervisor, { port, dataDir }, 'handoff proxy child healthy');
    await supervisor.pushRoutesNow({ port });
    const pid = (await supervisor.status({ port })).pid;
    const reg = await supervisor.registerLeadToken({
      ctmSessionId: 'handoff-session', aliases: [ALIAS], bindings: [BINDING], processGeneration: 1,
      delegateScope: true, port,
    });
    assert.equal(reg.ok, true, JSON.stringify(reg));
    const workerToken = worker
      ? await supervisor.mintWorkerToken({ ctmSessionId: 'handoff-session', aliases: [ALIAS], ttlMs: 300000, port })
      : null;
    return { supervisor, port, pid, leadToken: reg.token, workerToken };
  }

  it('20 streams in flight cross the handoff byte-for-byte, and the old pid exits 0 right after the last one', async (t) => {
    holdParentWatchdogOpen(t);
    const dataDir = childDataDir(t);
    const upstream = await sliceUpstream(t);
    const { supervisor, port, pid: oldPid, leadToken } = await startManagedChild(t, dataDir, upstream.port);

    // The handler is attached at creation, so a stream the drain could cut can never surface here as an
    // unhandled rejection.
    const pending = Array.from({ length: 20 }, () =>
      routedRequest(port, leadToken).catch((err) => ({ error: String((err && err.code) || err) })));
    await waitFor(() => upstream.opened() === 20, { label: 'the upstream received all 20 requests', intervalMs: 25 });
    await waitFor(async () => (await healthFields(port)).open_streams === 20, {
      label: 'all 20 streams are counted as open', intervalMs: 25,
    });

    // A 202 is itself the proof that `ready` arrived inside HANDOFF_READY_DEADLINE_MS: past it the proxy
    // answers 409 successor_not_ready, so no wall-clock measurement is taken here.
    const handed = await supervisor.requestHandoff({ port });
    assert.equal(handed.ok, true, JSON.stringify(handed));
    assert.equal(handed.generation, 2, 'the successor is one generation on');
    assert.ok(Number.isSafeInteger(handed.successorPid) && handed.successorPid > 0, `successor pid: ${handed.successorPid}`);
    assert.ok(Number.isSafeInteger(handed.handoffMs) && handed.handoffMs >= 0, `handoffMs is the proxy's own measurement: ${handed.handoffMs}`);
    killPid(t, handed.successorPid);

    // The successor is already serving when the 202 lands: a NEW request is answered by it.
    const after = await healthFields(port);
    assert.equal(after.pid, handed.successorPid, 'the port now belongs to the successor');
    assert.equal(after.generation, 2);
    assert.equal(after.draining, false);

    // Every byte of every stream crosses the handoff, in order.
    const responses = await Promise.all(pending);
    for (const resp of responses) {
      assert.equal(resp.status, 200, JSON.stringify(resp).slice(0, 200));
      assert.equal(await resp.text(), upstream.body, 'the whole body arrived, byte-for-byte');
    }

    // The predecessor leaves as soon as the counter reaches zero -- never waiting for a poll. The "within 2 s" bound is an intended bound, not a measured promise; here the file's hang guard bounds the wait, as every
    // wait in this file does, so a loaded host cannot turn the exit into a flake.
    await waitFor(() => !processAlive(oldPid), {
      label: `draining predecessor pid ${oldPid} exited once the last stream ended`, intervalMs: 10,
    });
    await waitFor(() => readProxyLog(dataDir).includes('drain_forced_cuts=0'), {
      label: 'the clean drain line was written to the proxy log', intervalMs: 25,
    });
    const record = instanceRecord.readInstanceRecord({ dataDir });
    assert.equal(record.pid, handed.successorPid, 'the record names the successor');
    assert.equal(record.predecessorPid, oldPid, 'and the process it took over from');
    assert.equal(record.generation, 2);
    assert.equal(record.draining, false);
    assert.equal(readProxyLog(dataDir).includes('EADDRINUSE'), false, readProxyLog(dataDir).slice(-2000));
  });

  it('a successor that never answers ready is killed, and the old proxy keeps serving unchanged', async (t) => {
    const saved = process.env.CTM_TEST_HANDOFF_SUCCESSOR_HOLD_READY;
    process.env.CTM_TEST_HANDOFF_SUCCESSOR_HOLD_READY = '1';
    t.after(() => {
      if (saved === undefined) delete process.env.CTM_TEST_HANDOFF_SUCCESSOR_HOLD_READY;
      else process.env.CTM_TEST_HANDOFF_SUCCESSOR_HOLD_READY = saved;
    });
    const dataDir = childDataDir(t);
    const upstreamPort = await steadyUpstream(t, 'handoff-b');
    const { supervisor, port, pid: oldPid, leadToken } = await startManagedChild(t, dataDir, upstreamPort);

    // The PRODUCTION deadline, deliberately: HANDOFF_READY_DEADLINE_MS (15 s) is the bound this case is about
    // and a shrunk one would race the successor's spawn on a loaded host (it must be visible to `ps`
    // below before the predecessor kills it). The refusal reason is the verdict; no clock is read.
    const refusal = supervisor.requestHandoff({ port }).then(
      () => null,
      (err) => err,
    );
    // Name the held successor while the predecessor is still waiting for it, so its death can be proved.
    let successorPid = null;
    await waitFor(() => { const kids = proxyChildrenOf(oldPid); if (kids.length) successorPid = kids[0]; return kids.length > 0; }, {
      label: 'the held successor is a live child of the old proxy', intervalMs: 25,
    });
    const err = await refusal;
    assert.ok(err, 'the handoff was refused rather than reported as done');
    assert.equal(err.reason, 'successor_not_ready');
    await waitFor(() => !processAlive(successorPid), {
      label: `held successor pid ${successorPid} was killed`, intervalMs: 10,
    });

    // The old proxy is untouched: same identity, not draining, still authorizing requests.
    const health = await healthFields(port);
    assert.equal(health.pid, oldPid);
    assert.equal(health.generation, 1);
    assert.equal(health.draining, false);
    const resp = await routedRequest(port, leadToken);
    assert.equal(resp.status, 200, await resp.text());
    const record = instanceRecord.readInstanceRecord({ dataDir });
    assert.equal(record.draining, false, 'the record no longer claims a drain');
    assert.equal(record.pid, oldPid, 'and it names the process that is really serving');
    assert.equal(record.generation, 1);
    assert.equal(record.predecessorPid, null);
    // The abort left nothing armed: the proxy is not draining (above), so a later handoff would be
    // admitted again rather than answered 409 already_draining -- the record's `draining:false` IS that
    // flag's on-disk truth, and a second 15 s refusal would prove nothing more.
  });

  it('worker and lead tokens and the last lead model survive the handoff, with no replay', async (t) => {
    holdParentWatchdogOpen(t);
    const dataDir = childDataDir(t);
    const upstreamPort = await steadyUpstream(t, 'handoff-d');
    const { supervisor, port, leadToken, workerToken } = await startManagedChild(t, dataDir, upstreamPort, { worker: true });
    assert.match(workerToken, /^ctmw_[0-9a-f]{32}$/);
    assert.match(leadToken, /^ctml_[0-9a-f]{32}$/);

    // The lead's own default model, learned by the proxy from one real request: it is memory-only state,
    // and the successor can only serve it if the handoff carried it.
    const seeded = await routedRequest(port, leadToken);
    assert.equal(seeded.status, 200, await seeded.text());
    // A pick row for a DIFFERENT session: it makes the readback non-trivial without giving this token a
    // pick, so a `memda-worker` request must resolve through the last-lead-model memory.
    const otherPick = { ctmSessionId: 'other-session', processGeneration: 1, harness: 'claude-code',
      revision: 1, alias: ALIAS, model: MODEL, metadataRevision: BINDING.metadataRevision };
    assert.deepEqual(await supervisor.pushLeadWorkerPicks([otherPick], { port }), { ok: true });
    const secret = instanceRecord.readAdminSecret({ dataDir });
    const before = await adminGet(port, '/_admin/lead-worker-picks', secret);
    assert.equal(before.status, 200);
    assert.deepEqual({ count: before.json.count, sessions: before.json.sessions }, { count: 1, sessions: ['other-session'] });

    // No replay stands behind what follows: CTM's own registry is emptied, so the only place these
    // tokens can still exist is the successor's inherited memory.
    supervisor._internals._leadTokens.clear();
    const handed = await supervisor.requestHandoff({ port });
    assert.equal(handed.ok, true, JSON.stringify(handed));
    killPid(t, handed.successorPid);
    assert.equal((await healthFields(port)).pid, handed.successorPid);
    assert.equal(supervisor._internals._leadTokens.size, 0, 'nothing was replayed into the successor');
    // before ANY new push the successor serves this alias from the carried table; the earlier
    // behaviour was the terminal 404 `unknown route alias`.
    const inherited = await routedRequest(port, leadToken);
    assert.equal(inherited.status, 200, `the successor inherited the route table: ${await inherited.text()}`);

    // Routes now travel WITH the handoff: the successor already holds this row, carried
    // from the predecessor's table. CTM's own push stays the authority, and this is it -- the production
    // path pushes one line after the 202, inside `_performUpgradeHandoff` -> `_replayLeadTokens` ->
    // `pushRoutesNow`. Here the push is written out directly, because THIS supervisor is in `child` mode:
    // the predecessor it spawned has exited, so its own admin channel is closed while the successor (a
    // detached process) is up. Token state is a different thing, and its registry is still empty above:
    // nothing here restores a token.
    const routePush = await httpJson('POST', `http://127.0.0.1:${port}/_admin/routes`, {
      headers: { 'x-ctm-proxy-admin': secret },
      body: { routes: [routeRow(upstreamPort)] },
    });
    assert.ok(routePush.status === 200 || routePush.status === 204, `${routePush.status} ${routePush.text}`);

    const leadResp = await routedRequest(port, leadToken);
    assert.equal(leadResp.status, 200, await leadResp.text());
    const workerResp = await routedRequest(port, workerToken);
    assert.equal(workerResp.status, 200, await workerResp.text());
    // this session has no pick row and carries no cleared mark, so `memda-worker` is
    // REFUSED -- a retryable 503, never the silent fall back to the lead's own model.
    const refused = await routedRequest(port, leadToken, { model: 'memda-worker' });
    assert.equal(refused.status, 503); assert.match(await refused.text(), /subagent_pick_unavailable/);
    // CTM marks it cleared with its next table push, and the mark travels WITH the table: the SAME request
    // now resolves through the inherited per-token last-lead-model memory (swapped to the seeded model).
    assert.equal((await httpJson('POST', `http://127.0.0.1:${port}/_admin/lead-worker-picks`, {
      headers: { 'x-ctm-proxy-admin': secret }, body: { picks: [otherPick], cleared: ['handoff-session'] },
    })).status, 200);
    const swapped = await routedRequest(port, leadToken, { model: 'memda-worker' });
    assert.equal(swapped.status, 200, await swapped.text());
    await waitFor(() => readProxyLog(dataDir).includes('alias=' + ALIAS) === true, {
      label: 'the successor logged a routed request', intervalMs: 25,
    });
    // The pick table is CTM's (row 5), and the successor CARRIED it and its marks:
    // both readbacks agree on count/sessions, so the 200 above is the table's answer, not an empty one.
    const after = await adminGet(port, '/_admin/lead-worker-picks', secret);
    assert.equal(after.status, 200, 'the inherited admin secret still opens the admin surface');
    assert.deepEqual({ count: before.json.count, sessions: before.json.sessions }, { count: 1, sessions: ['other-session'] });
    assert.deepEqual({ count: after.json.count, sessions: after.json.sessions }, { count: 1, sessions: ['other-session'] }, 'the successor carried the table');
    // CTM re-pushes its own copy (the production path does it inside `_performUpgradeHandoff` ->
    // `_replayLeadTokens` right after the 202), and then the surface answers the SAME table it did before
    // the handoff. Written out over the wire for the same reason the route push above is: this supervisor
    // is in `child` mode, so its own admin channel died with the predecessor it spawned.
    const repushed = await httpJson('POST', `http://127.0.0.1:${port}/_admin/lead-worker-picks`, {
      headers: { 'x-ctm-proxy-admin': secret }, body: { picks: [otherPick] },
    });
    assert.equal(repushed.status, 200, repushed.text);
    const restored = await adminGet(port, '/_admin/lead-worker-picks', secret);
    assert.deepEqual({ count: restored.json.count, sessions: restored.json.sessions }, { count: 1, sessions: ['other-session'] }, 'the pick table reads back as it did before the handoff');
  });

  it('a stream that never ends is cut at drainDeadlineMs, and the old pid still exits 0', async (t) => {
    holdParentWatchdogOpen(t);
    const dataDir = childDataDir(t);
    const upstreamPort = await pickPortNumber();
    const held = [];
    const upstream = http.createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        held.push(res);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"type":"message"'); // never ends: only the drain can settle this
      });
    });
    await new Promise((resolve) => upstream.listen(upstreamPort, '127.0.0.1', resolve));
    t.after(() => {
      for (const res of held) { try { res.destroy(); } catch { /* expected: already gone */ } }
      if (typeof upstream.closeAllConnections === 'function') upstream.closeAllConnections();
      upstream.close();
    });
    const { supervisor, port, pid: oldPid, leadToken } = await startManagedChild(t, dataDir, upstreamPort);

    const outcome = routedRequest(port, leadToken).then(
      async (resp) => { try { await resp.text(); return 'completed'; } catch { return 'cut'; } },
      () => 'cut',
    );
    await waitFor(async () => (await healthFields(port)).open_streams === 1, {
      label: 'the never-ending stream is open', intervalMs: 25,
    });

    /* timing-keep: the deadline under test; the upstream never ends its stream, so only the drain deadline can settle the case */
    const handed = await supervisor.requestHandoff({ port, drainDeadlineMs: 1500 });
    assert.equal(handed.ok, true, JSON.stringify(handed));
    killPid(t, handed.successorPid);
    assert.equal(await outcome, 'cut', 'the deadline cut the stream instead of waiting for it');
    await waitFor(() => readProxyLog(dataDir).includes('drain_forced_cuts=1'), {
      label: 'the forced cut was counted at the deadline', intervalMs: 25,
    });
    await waitFor(() => !processAlive(oldPid), {
      label: `predecessor pid ${oldPid} exited 0 after the forced cut`, intervalMs: 10,
    });
    assert.equal((await supervisor.status({ port })).last_error, null, 'a drain exit is not a failure');
    const health = await healthFields(port);
    assert.equal(health.pid, handed.successorPid, 'the successor serves on');
    assert.equal(health.generation, 2);
  });

  it('an upgrade-pending adoption performs the handoff once and reports action handoff', async (t) => {
    holdParentWatchdogOpen(t);
    const dataDir = childDataDir(t);
    const { port } = pickAdjacentPorts();
    // The proxy the next CTM finds: started HERE, so this test is not its supervisor. It publishes its
    // own record; the secret file is the one CTM would have written for it.
    const secret = 'e'.repeat(64);
    const proxy = spawn(process.execPath, [path.join(__dirname, '..', 'oauth-proxy.js')], {
      stdio: ['pipe', 'ignore', 'ignore'],
      env: {
        ...process.env, CTM_DATA_DIR: dataDir, MEMDA_DATA_DIR: dataDir,
        CTM_TEST_CHILD_DATA_DIR: dataDir, OAUTH_PROXY_PORT: String(port),
      },
    });
    t.after(() => { try { proxy.kill('SIGKILL'); } catch { /* expected: already gone */ } });
    proxy.stdin.write(secret + '\n');
    instanceRecord.writeAdminSecret({ dataDir, secret });
    await waitFor(() => { const record = instanceRecord.readInstanceRecord({ dataDir }); return !!record && record.pid === proxy.pid; }, {
      label: 'the pre-existing proxy published its own record', intervalMs: 25,
    });

    const supervisor = freshSupervisor(t);
    // A disk-side closure hash that cannot match this build's: the adoption reads `upgrade-pending`
    // (a differing hash is ADOPTABLE, never a refusal), which is what schedules the handoff.
    supervisor._internals._setHashClosureFilesForTest(() => 'f'.repeat(64));
    // This CTM holds NO lead token (a freshly booted one has none yet) and the proxy it adopts was never
    // pushed a table, so the handoff carries no routes: CTM's own push is still what fills the successor,
    // and the fetcher being called at all is the proof -- the earlier replay skipped a CTM with nothing
    // to replay. The stub never reaches Memda.
    let routeFetches = 0;
    supervisor._internals._setRouteFetcherForTest(async () => { routeFetches += 1; return []; });
    assert.equal(supervisor._internals._leadTokens.size, 0, 'precondition: nothing to replay');
    const started = supervisor.start({ port, dataDir });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.mode, 'adopting', 'a ps-verified record is decided asynchronously');
    assert.equal(started.pid, proxy.pid);
    await supervisor._internals._adoptionPromise;
    await waitFor(() => supervisor._internals._mode === 'adopted', { label: 'the adoption (and its handoff) finished' });

    const adopted = supervisor._internals._adopted;
    assert.notEqual(adopted.pid, proxy.pid, 'the adopted proxy is the SUCCESSOR, not the pre-handoff process');
    assert.equal(adopted.generation, 2);
    assert.equal(adopted.decision, 'upgrade-pending');
    assert.equal(supervisor._internals._mode, 'adopted');
    killPid(t, adopted.pid);
    assert.equal(routeFetches, 1, 'CTM pushed its route table into the successor once, with no lead token registered');

    const outcome = supervisor.lastRestartOutcome();
    assert.deepEqual(Object.keys(outcome), ['action', 'reason', 'pid', 'generation', 'openStreamsAtExit', 'handoffMs',
      'drainForcedCuts', 'previousPid', 'previousExitAt'], 'the same nine keys, in the same order');
    assert.equal(outcome.action, 'handoff');
    assert.equal(outcome.pid, adopted.pid);
    assert.equal(outcome.generation, 2);
    assert.ok(Number.isFinite(outcome.handoffMs) && outcome.handoffMs >= 0, `handoffMs: ${outcome.handoffMs}`);
    // The drain finishes later, in the OLD proxy's own process: its count is only in that log line.
    assert.equal(outcome.drainForcedCuts, null);
    assert.equal(outcome.openStreamsAtExit, null);
    assert.equal(outcome.previousPid, null);

    const health = await healthFields(port);
    assert.equal(health.pid, adopted.pid, 'the successor answers on the same port');
    assert.equal(health.generation, 2);
    // status() kept reporting the PREDECESSOR's hash after a handoff while
    // /_health had the successor's. The adopted identity is the process now answering.
    assert.equal(adopted.closureHash, health.closure_hash, 'the adopted identity carries the successor\'s closure hash');

    const again = supervisor.start({ port, dataDir });
    assert.equal(again.ok, true);
    assert.equal(again.alreadyRunning, true, 'a start() during the drain is alreadyRunning, never a second proxy');
    assert.equal(again.pid, adopted.pid);
    const status = await supervisor.status({ port });
    assert.equal(status.mode, 'adopted');
    assert.equal(status.pid, adopted.pid);
    assert.equal(status.generation, 2);

    await waitFor(() => !processAlive(proxy.pid), { label: 'the pre-handoff proxy exited', intervalMs: 10 });
    assert.equal(proxy.exitCode, 0, 'a drained predecessor exits 0');
    await waitFor(() => instanceRecord.readInstanceRecord({ dataDir }).pid === adopted.pid, {
      label: 'the record names the successor', intervalMs: 25,
    });
  });

  // Regression: `_replayLeadTokens` runs INSIDE `_finishAdoption`, and until
  // it waited through `waitForHealth()`, which awaits the adoption promise -- a wait on itself.
  // cases never held a lead token at adoption time, so the self-wait only showed once the handoff path
  // replayed unconditionally. This is the compatible-adoption half: a CTM that DOES hold a lead token
  // adopts, replays it, and finishes.
  it('a compatible adoption with a lead token to replay finishes, and the replayed token authorizes', async (t) => {
    holdParentWatchdogOpen(t);
    const dataDir = childDataDir(t);
    const { port } = pickAdjacentPorts();
    const upstreamPort = await steadyUpstream(t, 'replay');
    const secret = 'a'.repeat(64);
    const proxy = spawn(process.execPath, [path.join(__dirname, '..', 'oauth-proxy.js')], {
      stdio: ['pipe', 'ignore', 'ignore'],
      env: {
        ...process.env, CTM_DATA_DIR: dataDir, MEMDA_DATA_DIR: dataDir,
        CTM_TEST_CHILD_DATA_DIR: dataDir, OAUTH_PROXY_PORT: String(port),
      },
    });
    t.after(() => { try { proxy.kill('SIGKILL'); } catch { /* expected: already gone */ } });
    proxy.stdin.write(secret + '\n');
    instanceRecord.writeAdminSecret({ dataDir, secret });
    await waitFor(() => { const record = instanceRecord.readInstanceRecord({ dataDir }); return !!record && record.pid === proxy.pid; }, {
      label: 'the pre-existing proxy published its own record', intervalMs: 25,
    });

    const supervisor = freshSupervisor(t);
    supervisor._internals._setRouteFetcherForTest(async () => [routeRow(upstreamPort)]);
    // The lead token CTM remembers from before its restart; the adopted proxy never saw it.
    const token = `ctml_${'5'.repeat(32)}`;
    supervisor._internals._leadTokens.set(token, {
      ctmSessionId: 'replay-lead', aliases: [ALIAS], bindings: [BINDING], processGeneration: 1,
      purpose: 'routed-primary', delegateScope: true, harness: 'claude-code',
    });
    const started = supervisor.start({ port, dataDir });
    assert.equal(started.mode, 'adopting', JSON.stringify(started));
    await supervisor._internals._adoptionPromise;
    assert.equal(supervisor._internals._mode, 'adopted', 'the adoption finished instead of waiting on itself');
    assert.equal(supervisor._internals._adopted.pid, proxy.pid, 'compatible: the same process was adopted');
    assert.equal(supervisor._internals._adopted.decision, 'compatible');
    const resp = await routedRequest(port, token);
    assert.equal(resp.status, 200, await resp.text());
  });

  // ── the CONTROL transport
  // not the data path. The failure mode: the upgrade-pending handoff was followed by the lead
  // replay failing `native_lead_listener_closed` and four adopted native sessions answering 401
  // `native_owner_unknown`. The reading (REPRODUCED deterministically below): the replay had
  // been delivered over a POOLED control socket the PREDECESSOR was still on the other end of, because a
  // handoff stops it ACCEPTING but never stops it answering connections it already accepted, so the
  // successor holding the port never learned the owner. ──

  // The two native identities this block needs, each a REAL leaf the child's own authority signed.
  function mtlsOwner(client, ctmSessionId, processGeneration, settingsRef) {
    return {
      ctmSessionId, aliases: ['anthropic-oauth'], bindings: [], processGeneration,
      purpose: 'native-claude-passthrough', delegateScope: false, harness: 'claude-code',
      providerThreadId: `native-thread-${ctmSessionId}-${processGeneration}`,
      nativeTransport: 'mtls-v1', nativeCertFingerprint: client.fingerprint, nativeSettingsRef: settingsRef,
    };
  }

  // A child data dir carrying a REAL native mTLS authority (an mtls-v1 registration waits for the strict
  // listener to bind from it) plus two DISTINCT trusted leaves: `pre` is presented by an owner registered
  // before the handoff, `post` by one registered after it.
  async function nativeChildFixture(t) {
    const dataDir = childDataDir(t);
    const tlsDir = path.join(dataDir, 'native-lead-tls');
    fs.mkdirSync(tlsDir, { mode: 0o700 });
    const candidate = path.join(tlsDir, 'ab'.repeat(16));
    fs.mkdirSync(candidate, { mode: 0o700 });
    const authority = await nativeTls.ensureNativeLeadAuthority({ dataDir, candidate });
    const pre = await nativeTls.issueNativeLeadClient({ authority });
    const post = await nativeTls.issueNativeLeadClient({ authority });
    assert.notEqual(pre.fingerprint, post.fingerprint, 'the two leaves are distinct identities');
    return { dataDir, authority, pre, post };
  }

  // One REAL strict-TLS request on the child's native listener with a deliberately invalid path: the
  // listener resolves the peer certificate to a live owner BEFORE it looks at the path, so 404
  // `native_endpoint_invalid` means THIS certificate resolved to THIS process's owner table, and 401
  // `native_owner_unknown` means it did not. The peer certificate is the whole carrier -- no bearer header
  // is sent, and nothing is forwarded, so no external call can happen.
  function nativeOwnerLookupProbe({ nativePort, authority, client }) {
    return new Promise((resolve, reject) => {
      const request = https.request({
        host: '127.0.0.1', port: nativePort, path: '/owner-lookup-invalid-path', method: 'GET',
        agent: false, ca: authority.caPem, cert: client.certPem, key: client.keyPem,
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      });
      request.on('error', reject);
      request.end();
    });
  }

  // A pooled keepalive client for the supervisor's control calls: ONE socket, kept alive, exactly as a
  // client pool behaves. Every `init` the production code passes (headers, body, signal) is forwarded
  // verbatim to `http.request` against the shared agent, so the ONE thing deciding whether that socket may
  // carry the next control call is the supervisor's own `Connection: close` header. `testFetch` is
  // deliberately NOT installed as the production transport: its `agent: false` would give every request a
  // fresh connection and hide the defect this case exists to pin.
  //
  // The transport reports the IDENTITY of the client socket each request was given (`req.on('socket')`), one
  // entry per request in order -- so the list is also the request count. That is what makes the assertion
  // meaningful: a pooled client hands the SAME identity to a later request, so counting responses proves
  // nothing.
  function pooledControlTransport(t) {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    t.after(() => agent.destroy());
    const identities = [];
    t.mock.method(globalThis, 'fetch', (input, init = {}) => {
      const url = new URL(String(input));
      const payload = init.body === undefined || init.body === null ? null : Buffer.from(String(init.body));
      const headers = {};
      for (const [name, value] of new Headers(init.headers || {})) headers[name] = value;
      return new Promise((resolve, reject) => {
        const req = http.request(url, { method: init.method || 'GET', headers, agent, signal: init.signal }, (res) => {
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            for (const one of Array.isArray(value) ? value : [value]) responseHeaders.append(name, one);
          }
          const noBody = res.statusCode === 204 || res.statusCode === 304 || String(init.method || 'GET').toUpperCase() === 'HEAD';
          if (noBody) res.resume();
          resolve(new Response(noBody ? null : Readable.toWeb(res), {
            status: res.statusCode, statusText: res.statusMessage, headers: responseHeaders,
          }));
        });
        // The socket the client CHOSE for this request, cached or fresh: an agent that reuses the
        // predecessor's connection reports the very same identity here.
        req.on('socket', (socket) => identities.push(socket));
        req.on('error', reject);
        req.end(payload || undefined);
      });
    });
    return { identities: () => identities };
  }

  // An upstream that writes a 200 and never ends the body, so a request through it can only be settled by
  // the drain -- and the PREDECESSOR stays alive (and answering) across the handoff.
  async function neverEndingUpstream(t) {
    const port = await pickPortNumber();
    const held = [];
    const server = http.createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        held.push(res);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"type":"message"');
      });
    });
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    t.after(() => {
      for (const res of held) { try { res.destroy(); } catch { /* expected: already gone */ } }
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close();
    });
    return { port };
  }

  it('a control request issued after the handoff reaches the successor over a deliberately pooled keepalive transport, and the native owner it registers authorizes', async (t) => {
    holdParentWatchdogOpen(t);
    const { dataDir, authority, pre, post } = await nativeChildFixture(t);
    const { port, nativePort } = pickAdjacentPorts();
    const upstream = await neverEndingUpstream(t);
    const supervisor = freshSupervisor(t);
    pinChildDataDir(t, dataDir);
    supervisor._internals._setRouteFetcherForTest(async () => [routeRow(upstream.port)]);
    const transport = pooledControlTransport(t);

    // Every control request made inside `run()` must be served by a connection that did not exist before it,
    // and no two of them may share one. The window is indexed by the transport's own identity list (one entry
    // per request, in order) and never by a count of responses: a pooled client reports the SAME identity to a
    // later request, which is exactly what must not happen here.
    async function assertOwnConnections(label, run) {
      const seen = new Set(transport.identities());
      const from = transport.identities().length;
      const result = await run();
      const window = transport.identities().slice(from);
      assert.ok(window.length >= 1, `${label}: the call issued at least one control request`);
      assert.equal(new Set(window).size, window.length,
        `${label}: ${window.length} request(s) shared one connection (${new Set(window).size} distinct)`);
      assert.equal(window.some((socket) => seen.has(socket)), false,
        `${label}: a control request reused a connection that existed before it`);
      return result;
    }

    const { pid: predecessorPid } = await startAndAwaitChild(supervisor, { port, dataDir }, 'streams proxy child healthy');
    await supervisor.pushRoutesNow({ port });

    // The FIFTH control path, status()'s own /_health probe, before the handoff: its connection is its own
    // (same seam, same identity rule) and the health it reports is the running child's.
    const statusBefore = await assertOwnConnections('status() before the handoff', () => supervisor.status({ port }));
    assert.equal(statusBefore.running, true);
    assert.equal(statusBefore.health && statusBefore.health.pid, predecessorPid);

    // An owner registered BEFORE the handoff travels inside the handoff's own state, so it proves nothing
    // about the transport; it is here as the control that the mTLS lane works in this fixture at all.
    const preOwner = await supervisor.adoptLeadToken({
      token: leadToken('0a'), ...mtlsOwner(pre, 'streams-native-before', 1, 'a1'.repeat(16)), port,
    });
    assert.deepEqual(preOwner, { ok: true });
    const preProbe = await nativeOwnerLookupProbe({ nativePort, authority, client: pre });
    assert.equal(preProbe.status, 404, `the pre-handoff owner must resolve on the native lane: ${preProbe.text}`);

    // A routed stream held open across the handoff: the predecessor keeps SERVING (draining) instead of
    // exiting, which is the state the live incident was in when the replay was misdelivered.
    const routed = await supervisor.registerLeadToken({
      ctmSessionId: 'streams-session', aliases: [ALIAS], bindings: [BINDING], processGeneration: 1,
      delegateScope: true, harness: 'claude-code', port,
    });
    assert.equal(routed.ok, true, JSON.stringify(routed));
    routedRequest(port, routed.token).then(
      async (resp) => { try { await resp.text(); return 'completed'; } catch { return 'cut'; } },
      () => 'cut',
    );
    await waitFor(async () => (await healthFields(port)).open_streams === 1, {
      label: 'the streams session is open across the handoff', intervalMs: 25,
    });

    const handed = await supervisor.requestHandoff({ port });
    assert.equal(handed.ok, true, JSON.stringify(handed));
    killPid(t, handed.successorPid);
    assert.notEqual(handed.successorPid, predecessorPid, 'the successor is a distinct process');
    // The successor owns the listening socket now, and this read is on a FRESH connection (testFetch).
    assert.equal((await healthFields(port)).pid, handed.successorPid, 'the successor is the process answering the port');
    assert.equal(processAlive(predecessorPid), true, 'precondition: the predecessor is still draining, so its socket is still answerable');

    // Leaf `post` is trusted by the same authority and holds no owner yet: the negative control that makes
    // the probe below mean something.
    const unregistered = await nativeOwnerLookupProbe({ nativePort, authority, client: post });
    assert.equal(unregistered.status, 401, unregistered.text);
    assert.match(unregistered.text, /native_owner_unknown/);

    // THE control request under test: the same call `_performUpgradeHandoff` -> `_replayLeadTokens` makes,
    // issued while the predecessor is still answering the socket the pool opened before the handoff. Its
    // connection must be one that did not exist before it: the pooled transport holds exactly ONE socket, so a
    // request that reused the predecessor's would repeat an identity the transport already reported.
    const registered = await assertOwnConnections('the post-handoff registration', () => supervisor.adoptLeadToken({
      token: leadToken('0b'), ...mtlsOwner(post, 'streams-native-after', 2, 'b2'.repeat(16)), port,
    }));
    assert.deepEqual(registered, { ok: true }, 'the CURRENT listener accepted the registration');

    // ...and the process that owns the native port is the process that holds the owner: only a request
    // delivered to the CURRENT listener can make this certificate resolve.
    const afterRegistration = await nativeOwnerLookupProbe({ nativePort, authority, client: post });
    assert.equal(afterRegistration.status, 404,
      `the process serving the native port never learned the owner registered after the handoff: ${afterRegistration.text}`);
    assert.match(afterRegistration.text, /native_endpoint_invalid/);
    // The pre-handoff owner is still authorized by the successor too: its state travelled with the handoff.
    assert.equal((await nativeOwnerLookupProbe({ nativePort, authority, client: pre })).status, 404);

    // ...and status() after the handoff as well: its probe must arrive on a connection of its own and describe
    // the process that really serves the port -- identity and stream accounting are the successor's, while the
    // one stream this case holds open belongs to the predecessor still draining.
    const statusAfter = await assertOwnConnections('status() after the handoff', () => supervisor.status({ port }));
    assert.equal(statusAfter.running, true);
    assert.equal(statusAfter.health && statusAfter.health.pid, handed.successorPid, 'status() reads the successor');
    assert.equal(statusAfter.health.open_streams, 0, 'the successor holds no stream of its own');
  });

  it('a successor the probe cannot confirm is a bounded refusal, never a successful handoff, and the serving successor is left alone', async (t) => {
    holdParentWatchdogOpen(t);
    const dataDir = childDataDir(t);
    const { port } = pickAdjacentPorts();
    const secret = 'e'.repeat(64);
    const proxy = spawn(process.execPath, [path.join(__dirname, '..', 'oauth-proxy.js')], {
      stdio: ['pipe', 'ignore', 'ignore'],
      env: {
        ...process.env, CTM_DATA_DIR: dataDir, MEMDA_DATA_DIR: dataDir,
        CTM_TEST_CHILD_DATA_DIR: dataDir, OAUTH_PROXY_PORT: String(port),
      },
    });
    t.after(() => { try { proxy.kill('SIGKILL'); } catch { /* expected: already gone */ } });
    proxy.stdin.write(secret + '\n');
    instanceRecord.writeAdminSecret({ dataDir, secret });
    await waitFor(() => { const record = instanceRecord.readInstanceRecord({ dataDir }); return !!record && record.pid === proxy.pid; }, {
      label: 'the pre-existing proxy published its own record', intervalMs: 25,
    });

    const supervisor = freshSupervisor(t);
    // A disk-side closure hash that cannot match this build's: the adoption reads `upgrade-pending`, which is
    // what schedules the handoff this case is about.
    supervisor._internals._setHashClosureFilesForTest(() => 'f'.repeat(64));
    supervisor._internals._setRouteFetcherForTest(async () => []);

    // Deterministic seam: everything is passed through, and the FIRST /_health probe issued after the
    // handoff ACK is answered with a pid the acknowledgment did not name. The mismatch is injected at the
    // transport boundary, so the production branch under test is the real one -- and the probe that decides
    // the adoption itself (before the handoff) still sees the truth.
    const realFetch = globalThis.fetch;
    let acknowledged = false;
    let rewrote = 0;
    t.mock.method(globalThis, 'fetch', (url, init) => {
      const target = String(url);
      const pending = realFetch(url, init);
      if (target.endsWith('/_admin/handoff')) {
        return pending.then((response) => { if (response.status === 202) acknowledged = true; return response; });
      }
      if (!acknowledged || rewrote > 0 || !target.endsWith('/_health')) return pending;
      rewrote += 1;
      return pending.then(async (response) => {
        // The real response is DISCARDED here, so its body is consumed (never cloned and left unread).
        const health = await response.json();
        return new Response(JSON.stringify({ ...health, pid: health.pid + 1 }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      });
    });
    const reported = [];
    const priorWrite = process.stderr.write;
    process.stderr.write = (chunk, ...rest) => {
      reported.push(String(chunk));
      return priorWrite.call(process.stderr, chunk, ...rest);
    };
    t.after(() => { process.stderr.write = priorWrite; });

    const started = supervisor.start({ port, dataDir });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.mode, 'adopting', 'a ps-verified record is decided asynchronously');
    await supervisor._internals._adoptionPromise;
    await waitFor(() => supervisor._internals._mode === 'adopted', { label: 'the adoption (and its refused handoff) finished' });

    const adopted = supervisor._internals._adopted;
    assert.equal(rewrote, 1, 'exactly one probe was answered out of band');
    // The refusal is TYPED (`upgrade-pending-unverified`) and it publishes no identity it could not confirm.
    assert.equal(adopted.decision, 'upgrade-pending-unverified');
    assert.equal(adopted.closureHash, null, 'no closure identity is published for an unverified successor');
    assert.equal(adopted.handoffMs, null, 'no handoff timing is reported for an unconfirmed handoff');
    // ...while the identity that IS truthfully known -- the successor the predecessor handed its sockets to,
    // and the process the liveness probe must watch -- is preserved, never the predecessor it replaced.
    const health = await healthFields(port);
    assert.equal(adopted.pid, health.pid, 'the published identity is the process really answering the port');
    assert.notEqual(adopted.pid, proxy.pid, 'and it is the successor, not the drained predecessor');
    assert.equal(adopted.generation, 2);
    // Nothing was killed and nothing was spawned over the serving successor: it is still there, and start()
    // sees it as already running rather than replacing it.
    assert.equal(processAlive(adopted.pid), true, 'the serving successor was never signalled');
    const again = supervisor.start({ port, dataDir });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.alreadyRunning, true, 'a start() here is alreadyRunning, never a second proxy');
    assert.equal(again.pid, adopted.pid);
    // The ledger never calls this a successful handoff...
    const outcome = supervisor.lastRestartOutcome();
    assert.equal(outcome.action, 'adopt');
    assert.equal(outcome.handoffMs, null);
    assert.equal(outcome.pid, adopted.pid);
    // ...and the refusal is reported once, in its bounded vocabulary, with no success line beside it.
    const logged = reported.join('');
    assert.equal(logged.includes('[oauth-proxy-supervisor] proxy handoff unverified: successor_identity_mismatch'), true, logged);
    assert.equal(logged.includes('[oauth-proxy-supervisor] proxy handoff generation='), false,
      'a refused handoff is never reported as a successful one');
    await waitFor(() => !processAlive(proxy.pid), { label: 'the drained predecessor exited', intervalMs: 10 });
  });

  // ── the adopted proxy's liveness ──
  // An ADOPTED proxy is a process this CTM never spawned, so no 'exit' event can report its death and the
  // proxy has no parent left to notice CTM going away: both directions of from-below/from-above liveness
  // are new. These cases live INSIDE this block because they need its fixtures verbatim (a real CLI child,
  // leased ports, one mkdtemp directory, the watchdog/pid/kill seams) -- a second copy of them would be
  // exactly the parallel fixture this file's convention forbids.
  describe('adopted-mode liveness, the proxy\'s own linger, and the preflight proxy surface', () => {
    // A proxy THIS TEST spawned itself, never through the supervisor: the record on disk is the only thing
    // the next CTM can see, which is precisely the adopted case. `exited` is attached at spawn so a case
    // can read the real exit code without racing the 'exit' event.
    async function spawnRecordedProxy(t, { dataDir, port, secret, lingerMs = null }) {
      // stdout/stderr are the proxy's own log file, exactly as the supervisor gives a spawned child: the
      // linger cases read it back, and a proxy that refuses to start says why there.
      const logFd = instanceRecord.openProxyLogFd(dataDir);
      const proxy = spawn(process.execPath, [path.join(__dirname, '..', 'oauth-proxy.js')], {
        stdio: ['pipe', logFd, logFd],
        env: {
          ...process.env, CTM_DATA_DIR: dataDir, MEMDA_DATA_DIR: dataDir,
          CTM_TEST_CHILD_DATA_DIR: dataDir, OAUTH_PROXY_PORT: String(port),
          // test seam, read in proxy-cli.js exactly as CTM_TEST_HANDOFF_SUCCESSOR_HOLD_READY is.
          // A case that passes none gets the production 15 minutes and can never linger-exit here.
          ...(lingerMs == null ? {} : { CTM_TEST_PROXY_LINGER_MS: String(lingerMs) }),
        },
      });
      killPid(t, proxy.pid);
      instanceRecord.closeProxyLogFd(logFd); // the child holds its own copy of the descriptor
      const exited = new Promise((resolve) => proxy.on('exit', (code, signal) => resolve({ code, signal })));
      t.after(() => { try { proxy.kill('SIGKILL'); } catch { /* expected: already gone */ } });
      proxy.stdin.write(secret + '\n');
      instanceRecord.writeAdminSecret({ dataDir, secret });
      // Either the record names this process (the case will then observe it live) or the process is already
      // gone (an idle-window case: its own linger line and exit record are the evidence). Waiting on the
      // record alone would make this helper miss a proxy whose whole window elapsed before the poll ran.
      await waitFor(() => {
        const record = instanceRecord.readInstanceRecord({ dataDir });
        if (record && record.pid === proxy.pid) return true;
        return proxy.exitCode !== null || proxy.signalCode !== null;
      }, { label: 'the recorded proxy published its own identity', intervalMs: 25 });
      return { proxy, exited };
    }

    // The route table and the lead token go in over the wire: this proxy is its own process, so there is no
    // supervisor admin channel to use. Every call here IS contact, so a case that wants to observe
    // an IDLE window must not make one.
    async function wireRouteAndLeadToken({ port, secret, upstreamPort, bytePair }) {
      const pushed = await httpJson('POST', `http://127.0.0.1:${port}/_admin/routes`, {
        headers: { 'x-ctm-proxy-admin': secret }, body: { routes: [routeRow(upstreamPort)] },
      });
      assert.ok(pushed.status === 200 || pushed.status === 204, `routes push: ${pushed.status} ${pushed.text}`);
      const token = leadToken(bytePair);
      const reg = await httpJson('POST', `http://127.0.0.1:${port}/_admin/tokens`, {
        headers: { 'x-ctm-proxy-admin': secret },
        body: {
          kind: 'lead', token, ctmSessionId: 'linger-session', aliases: [ALIAS], bindings: [BINDING],
          processGeneration: 1, purpose: 'routed-primary', harness: 'claude-code', delegateScope: true,
        },
      });
      assert.equal(reg.status, 200, reg.text);
      return token;
    }

    // The supervisor runs IN this process, so its diagnostics land on this process's stderr, not in the
    // child's log file. The capture is chained and restored exactly, and `t.after` restores it even when a
    // case fails mid-way.
    function captureSupervisorStderr(t) {
      const original = process.stderr.write;
      let text = '';
      process.stderr.write = (chunk, ...rest) => {
        text += chunk.toString();
        return original.call(process.stderr, chunk, ...rest);
      };
      t.after(() => { process.stderr.write = original; });
      return () => text;
    }

    // One authenticated admin read that leaves NO socket behind (`agent: false` + `connection: close`), so
    // a case can attribute the proxy's survival to the contact and to nothing else.
    function adminOnce(port, pathName, secret) {
      return new Promise((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1', port, path: pathName, method: 'GET', agent: false,
          headers: { 'x-ctm-proxy-admin': secret, connection: 'close' },
        }, (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
      });
    }

    it('the probe notices a SIGKILLed adopted proxy, drops it, and spawns exactly one fresh child', async (t) => {
      holdParentWatchdogOpen(t);
      const dataDir = childDataDir(t);
      const { port } = pickAdjacentPorts();
      const upstreamPort = await steadyUpstream(t, 'liveness');
      const { proxy } = await spawnRecordedProxy(t, { dataDir, port, secret: 'a'.repeat(64) });

      const supervisor = freshSupervisor(t);
      pinChildDataDir(t, dataDir);
      supervisor._internals._setRouteFetcherForTest(async () => [routeRow(upstreamPort)]);
      // bound is "within 10 s". The cadence is overridden through the seam so the same decision is
      // observed in a fraction of a second; the production constant is asserted below, where it lives.
      supervisor._internals._setLivenessProbeMsForTest(200);
      const started = supervisor.start({ port, dataDir });
      assert.equal(started.mode, 'adopting', JSON.stringify(started));
      assert.equal(started.pid, proxy.pid, 'the pre-existing proxy is the one being adopted');
      await supervisor._internals._adoptionPromise;
      assert.equal(supervisor._internals._mode, 'adopted');
      assert.equal(supervisor._internals._adopted.pid, proxy.pid);
      assert.equal(supervisor.PROXY_LIVENESS_MS, 10_000, 'the production cadence equals the restart rate limit');

      const stderr = captureSupervisorStderr(t);
      const reg = await supervisor.registerLeadToken({
        ctmSessionId: 'liveness', aliases: [ALIAS], bindings: [BINDING], processGeneration: 1, port,
      });
      assert.equal(reg.ok, true, JSON.stringify(reg));

      // SIGKILL, not SIGTERM: an adopted process owns no handle here, so no 'exit' event can be the signal
      // -- only CTM's own probe can see this.
      process.kill(proxy.pid, 'SIGKILL');
      await waitFor(() => !processAlive(proxy.pid), { label: `the adopted proxy pid ${proxy.pid} is gone`, intervalMs: 10 });
      await waitFor(() => stderr().includes(`[oauth-proxy-supervisor] adopted proxy pid=${proxy.pid} gone`), {
        label: 'the adopted-gone line was written', intervalMs: 25,
      });

      // Exactly ONE fresh child, through the SAME rate-limited auto-restart the child-mode exit uses.
      await waitFor(() => supervisor._internals._mode === 'child', { label: 'a fresh child was spawned', intervalMs: 25 });
      const freshPid = (await supervisor.status({ port })).pid;
      assert.notEqual(freshPid, proxy.pid, 'the fresh child is a new process');
      assert.equal(processAlive(freshPid), true, 'and it is alive');
      assert.equal(supervisor._internals._adopted, null, 'the adopted identity was dropped');
      await waitFor(() => {
        const record = instanceRecord.readInstanceRecord({ dataDir });
        return !!record && record.pid === freshPid;
      }, { label: 'the stale record was replaced by the fresh spawn', intervalMs: 25 });

      // a second death inside the window is DEFERRED onto one armed retry, never dropped.
      process.kill(freshPid, 'SIGKILL');
      await waitFor(() => !processAlive(freshPid), { label: `the fresh child pid ${freshPid} is gone`, intervalMs: 10 });
      await waitFor(() => stderr().includes('model-proxy-restart-deferred delayMs='), { label: 'the second death was deferred, not dropped', intervalMs: 25 });
      const deferred = await supervisor.status({ port });
      assert.equal(deferred.deferred_restart_armed, true, `the deferred retry is armed: ${JSON.stringify(deferred)}`);
      assert.equal(supervisor.isRunning(), false, 'a deferred restart leaves nothing running yet');
      assert.deepEqual([supervisor.stop().ok, supervisor._internals._deferredRestartTimer], [true, null], 'stop() drops the armed retry, so no timer fires later');
    });

    it('an idle proxy exits 0 in its linger window, records reason=linger, and leaves no record', async (t) => {
      holdParentWatchdogOpen(t);
      const LINGER_MS = 1500;
      const dataDir = childDataDir(t);
      const { port } = pickAdjacentPorts();
      // No admin request and no client connection anywhere in this case: that IS the idle condition.
      const { proxy, exited } = await spawnRecordedProxy(t, { dataDir, port, secret: 'b'.repeat(64), lingerMs: LINGER_MS });

      await waitFor(() => !processAlive(proxy.pid), { label: `the idle proxy pid ${proxy.pid} exited on its own`, intervalMs: 25 });
      assert.deepEqual(await exited, { code: 0, signal: null }, 'a linger exit is exit code 0');
      const log = readProxyLog(dataDir);
      // It really did come up and publish before it left: the linger timer is armed AFTER the record is
      // published, so this line and the one below together prove the record existed and was removed.
      assert.match(log, /\[oauth-proxy\] \S+Z pid=\d+ listening on http:\/\/127\.0\.0\.1:/);
      await waitFor(() => readProxyLog(dataDir).includes('exit reason=linger'), {
        label: 'the linger line was written to the proxy log', intervalMs: 25,
      });
      const line = readProxyLog(dataDir).split('\n').find((row) => row.includes('exit reason=linger'));
      assert.match(line, /^\[model-proxy\] \S+Z pid=\d+ exit reason=linger idle_ms=\d+$/, line);
      assert.equal(fs.existsSync(instanceRecord.instanceRecordPath(dataDir)), false, 'the record left with the process');
      const record = JSON.parse(fs.readFileSync(path.join(dataDir, 'oauth-proxy', 'last-exit.json'), 'utf8'));
      assert.equal(record.reason, 'linger');
      assert.equal(record.pid, proxy.pid);
      assert.equal(record.openStreams, 0, 'nothing was in flight when it left');
    });

    it('one open streaming connection outlives the window; the proxy leaves only after it ends', async (t) => {
      holdParentWatchdogOpen(t);
      const LINGER_MS = 1500;
      const dataDir = childDataDir(t);
      const { port } = pickAdjacentPorts();
      // 20 slices x 250 ms: the stream is still open well past the two windows asserted below.
      const upstream = await sliceUpstream(t, { slices: 20, intervalMs: 250 });
      const secret = 'c'.repeat(64);
      const { proxy, exited } = await spawnRecordedProxy(t, { dataDir, port, secret, lingerMs: LINGER_MS });
      const token = await wireRouteAndLeadToken({ port, secret, upstreamPort: upstream.port, bytePair: '1b' });

      const pending = routedRequest(port, token);
      await waitFor(async () => (await healthFields(port)).open_streams === 1, { label: 'the routed stream is open', intervalMs: 25 });
      const openedAt = Date.now();
      // Two whole windows with the byte stream still arriving: the idle proxy of case (i) is long gone by
      // now, and the tick that would have ended it has already run at least once.
      await waitFor(() => Date.now() - openedAt >= LINGER_MS * 2, { label: 'two linger windows elapsed with the stream open', intervalMs: 25 });
      assert.equal(processAlive(proxy.pid), true, 'a live connection keeps the proxy up past its window');
      assert.equal(readProxyLog(dataDir).includes('exit reason=linger'), false);
      assert.equal(fs.existsSync(instanceRecord.instanceRecordPath(dataDir)), true, 'its record is still the truth');

      const payload = await pending;
      assert.equal(payload.status, 200, 'the routed stream was answered');
      const text = await payload.text();
      assert.equal(text, upstream.body, 'every byte arrived');

      // Stream over and no further contact: the next idle window ends the process.
      await waitFor(() => !processAlive(proxy.pid), { label: `the now-idle proxy pid ${proxy.pid} exited`, intervalMs: 25 });
      assert.deepEqual(await exited, { code: 0, signal: null });
      await waitFor(() => readProxyLog(dataDir).includes('exit reason=linger'), {
        label: 'the linger line was written', intervalMs: 25,
      });
    });

    it('an authenticated admin request inside the window resets it', async (t) => {
      holdParentWatchdogOpen(t);
      const LINGER_MS = 6000;
      const dataDir = childDataDir(t);
      const { port } = pickAdjacentPorts();
      const secret = 'd'.repeat(64);
      const { proxy, exited } = await spawnRecordedProxy(t, { dataDir, port, secret, lingerMs: LINGER_MS });
      const armedAt = Date.now();

      // A third of the way into the window, one authenticated admin read -- the same call CTM's boot probe
      // makes. Without it the first tick would find the proxy idle AND connectionless and end it; with it
      // the window restarts. `agent: false` matters: a pooled keep-alive socket would hold the proxy open on
      // its own and the case would pass whether or not the contact was noticed.
      await waitFor(() => Date.now() - armedAt >= LINGER_MS / 3, { label: 'a third of the linger window elapsed', intervalMs: 25 });
      const contact = await adminOnce(port, '/_admin/lead-worker-picks', secret);
      assert.equal(contact.status, 200, contact.text);

      // Past the ORIGINAL window and its tick: an un-reset idle proxy is already gone by now.
      await waitFor(() => Date.now() - armedAt >= LINGER_MS + LINGER_MS / 3, { label: 'the original window and a tick elapsed', intervalMs: 25 });
      assert.equal(processAlive(proxy.pid), true, 'the admin contact reset the idle window');

      // ...and it still leaves, on the reset window rather than never.
      await waitFor(() => !processAlive(proxy.pid), { label: `the reset-idle proxy pid ${proxy.pid} exited`, intervalMs: 25 });
      assert.deepEqual(await exited, { code: 0, signal: null });
      await waitFor(() => readProxyLog(dataDir).includes('exit reason=linger'), {
        label: 'the linger line was written', intervalMs: 25,
      });
    });

    it('proxyPreflight() answers none when nothing runs, and handoff when the live child\'s closure differs', async (t) => {
      const dataDir = childDataDir(t);
      const { port } = pickAdjacentPorts();
      const upstreamPort = await steadyUpstream(t, 'preflight');
      // The preflight reads the RECORD and /_health, not this module instance, so the idle answer comes
      // from a supervisor that owns nothing -- exactly the boot-time question.
      const idleSupervisor = freshSupervisor(t);
      pinChildDataDir(t, dataDir);

      const idle = await idleSupervisor.proxyPreflight({ port, dataDir });
      assert.deepEqual(idle, { action: 'none', pid: null, openStreams: null, closureDiffers: null });

      const child = await startManagedChild(t, dataDir, upstreamPort);
      // `_setHashClosureFilesForTest` is the same seam the adoption decision reads: a disk hash that
      // disagrees with the child's loaded one is exactly the `upgrade-pending` boot. Set it on the very
      // instance that spawned the child, so the seam and the call cannot describe different builds.
      child.supervisor._internals._setHashClosureFilesForTest(() => 'f'.repeat(64));
      const live = await child.supervisor.proxyPreflight({ port: child.port, dataDir });
      assert.equal(live.action, 'handoff', JSON.stringify(live));
      assert.equal(live.closureDiffers, true);
      assert.equal(live.pid, child.pid, 'the pid answering on the port');
      assert.equal(typeof live.openStreams, 'number', 'open_streams is reported as a number');

      child.supervisor._internals._setHashClosureFilesForTest(null);
      const same = await child.supervisor.proxyPreflight({ port: child.port, dataDir });
      assert.equal(same.action, 'adopt', 'identical code is an adoption, not a handoff');
      assert.equal(same.closureDiffers, false);
    });

    // the boot-start gate read only MEMDA_AUTH_METHOD, which a normal
    // boot does not set (the proxy may be started later by the setup surface) -- so a proxy that survived
    // the restart was never adopted and the restore_complete
    // row said `spawn`. The gate now also asks for a live recorded survivor; this is the sync question it asks.
    it('hasLiveSurvivor() names a recorded, live proxy on this port and nothing else', async (t) => {
      holdParentWatchdogOpen(t);
      const dataDir = childDataDir(t);
      const { port } = pickAdjacentPorts();
      const supervisor = freshSupervisor(t);
      assert.equal(supervisor.hasLiveSurvivor({ port, dataDir }), false, 'no record: nothing to adopt');
      const { proxy } = await spawnRecordedProxy(t, { dataDir, port, secret: 'e'.repeat(64) });
      assert.equal(supervisor.hasLiveSurvivor({ port, dataDir }), true, 'a recorded, live proxy is a survivor');
      assert.equal(supervisor.hasLiveSurvivor({ port: port + 7, dataDir }), false, 'a record for another port is not');
      process.kill(proxy.pid, 'SIGKILL');
      await waitFor(() => !processAlive(proxy.pid), { label: `the recorded proxy pid ${proxy.pid} is gone`, intervalMs: 10 });
      assert.equal(supervisor.hasLiveSurvivor({ port, dataDir }), false, 'a stale record names no survivor');
    });

    // ── the lingering-proxy renewal window ──
    // The rationale: the proxy's
    // linger ends it 15 min after the last AUTHENTICATED ADMIN request, and the supervisor never sent one,
    // so a CTM-spawned proxy left under a live CTM and its code-0 exit was never restarted. These cases run
    // a REAL supervisor-spawned child with both windows shrunk: the renewal window through
    // CTM_TEST_PROXY_LINGER_MS (the proxy's own env seam) and the probe cadence through
    // _setLivenessProbeMsForTest -- then the same heartbeat on an ADOPTED proxy.

    // The env seam is set INSIDE the case (never at module top level) so a sibling case in the same process
    // never inherits it, and the restored value is exactly the one that was there before.
    function withLingerMs(t, lingerMs) {
      const saved = process.env.CTM_TEST_PROXY_LINGER_MS;
      process.env.CTM_TEST_PROXY_LINGER_MS = String(lingerMs);
      t.after(() => {
        if (saved === undefined) delete process.env.CTM_TEST_PROXY_LINGER_MS;
        else process.env.CTM_TEST_PROXY_LINGER_MS = saved;
      });
    }

    // Count every renewal through the seam, calling the REAL probe so the lease is genuinely
    // renewed (a fake would count ticks while the proxy still lingered out).
    function countHeartbeats(supervisor) {
      const real = supervisor._internals._probeAdminSecret;
      let count = 0;
      supervisor._internals._setProbeAdminSecretForTest((args) => { count += 1; return real(args); });
      return () => count;
    }

    it('the renewal heartbeat keeps a supervisor-spawned child alive across many linger windows', async (t) => {
      holdParentWatchdogOpen(t);
      const LINGER_MS = 1500;
      withLingerMs(t, LINGER_MS);
      const dataDir = childDataDir(t);
      const { port } = pickAdjacentPorts();
      const upstreamPort = await steadyUpstream(t, 'heartbeat');
      const supervisor = freshSupervisor(t);
      pinChildDataDir(t, dataDir);
      supervisor._internals._setRouteFetcherForTest(async () => [routeRow(upstreamPort)]);
      supervisor._internals._setLivenessProbeMsForTest(200);
      const heartbeats = countHeartbeats(supervisor);

      const { pid } = await startAndAwaitChild(supervisor, { port, dataDir }, 'the spawned proxy is healthy');

      // Four whole linger windows with no client traffic and no admin read from the test: the ONLY thing
      // that can keep this child up is the supervisor's own renewal.
      const armedAt = Date.now();
      await waitFor(() => Date.now() - armedAt >= LINGER_MS * 4, { label: 'four linger windows elapsed', intervalMs: 25 });

      assert.equal(processAlive(pid), true, 'the heartbeat kept the child alive past four linger windows');
      assert.equal((await supervisor.status({ port })).pid, pid, 'it is still the same child');
      assert.equal(supervisor._internals._mode, 'child');
      assert.equal(readProxyLog(dataDir).includes('exit reason=linger'), false, 'the proxy never lingered out');

      // Meta: the renewal really ran, many times, over the span...
      const seen = heartbeats();
      const elapsed = Date.now() - armedAt;
      assert.ok(seen >= 20, `at least 20 renewals in ${elapsed} ms, saw ${seen}`);
      // ...at the ONE cadence. A second armed timer would fire twice per interval and double this rate.
      assert.ok(seen <= 45, `no second timer is firing (that would double the rate); saw ${seen} in ${elapsed} ms`);
      // ...and the single armed handle is an unref()d timer, so it never holds CTM's loop open. A tick nulls
      // the handle while its admin read is in flight, so assert on the handle waitFor OBSERVED: re-reading the
      // field is a fresh sample the in-flight null can land in (a loaded gate can leave the armed handle null).
      const timer = await waitFor(() => supervisor._internals._livenessTimer || null, { label: 'the next probe is armed', intervalMs: 5 });
      assert.ok(timer && typeof timer.hasRef === 'function', 'exactly one timer handle is armed');
      assert.equal(timer.hasRef(), false, 'and it is unref()d');
    });

    it('the same renewal heartbeat keeps an ADOPTED proxy alive across many linger windows', async (t) => {
      holdParentWatchdogOpen(t);
      const LINGER_MS = 1500;
      withLingerMs(t, LINGER_MS);
      const dataDir = childDataDir(t);
      const { port } = pickAdjacentPorts();
      const upstreamPort = await steadyUpstream(t, 'heartbeat-adopted');
      // A proxy THIS TEST spawned (never through the supervisor): the record on disk is the only identity
      // the next CTM can see, so this is exactly the adopted case. It already reads the shrunk linger.
      const { proxy } = await spawnRecordedProxy(t, { dataDir, port, secret: 'f'.repeat(64), lingerMs: LINGER_MS });

      const supervisor = freshSupervisor(t);
      pinChildDataDir(t, dataDir);
      supervisor._internals._setRouteFetcherForTest(async () => [routeRow(upstreamPort)]);
      supervisor._internals._setLivenessProbeMsForTest(200);
      const heartbeats = countHeartbeats(supervisor);

      const started = supervisor.start({ port, dataDir });
      assert.equal(started.mode, 'adopting', JSON.stringify(started));
      assert.equal(started.pid, proxy.pid, 'the pre-existing proxy is the one being adopted');
      await supervisor._internals._adoptionPromise;
      assert.equal(supervisor._internals._mode, 'adopted');

      const armedAt = Date.now();
      await waitFor(() => Date.now() - armedAt >= LINGER_MS * 4, { label: 'four linger windows elapsed', intervalMs: 25 });

      assert.equal(processAlive(proxy.pid), true, 'the adopted proxy is alive past four linger windows');
      const seen = heartbeats();
      assert.ok(seen >= 20, `at least 20 renewals in ${Date.now() - armedAt} ms, saw ${seen}`);
      assert.equal(readProxyLog(dataDir).includes('exit reason=linger'), false, 'the adopted proxy never lingered out');
    });

    it('stop() leaves no timer armed and no further heartbeat is attempted', async (t) => {
      holdParentWatchdogOpen(t);
      withLingerMs(t, 1500);
      const dataDir = childDataDir(t);
      const { port } = pickAdjacentPorts();
      const upstreamPort = await steadyUpstream(t, 'heartbeat-stop');
      const supervisor = freshSupervisor(t);
      pinChildDataDir(t, dataDir);
      supervisor._internals._setRouteFetcherForTest(async () => [routeRow(upstreamPort)]);
      supervisor._internals._setLivenessProbeMsForTest(200);
      const heartbeats = countHeartbeats(supervisor);

      const { pid } = await startAndAwaitChild(supervisor, { port, dataDir }, 'the spawned proxy is healthy');
      await waitFor(() => heartbeats() >= 2, { label: 'the heartbeat was running before the stop', intervalMs: 25 });

      supervisor.stop();
      assert.equal(supervisor._internals._livenessTimer, null, 'stop() left no liveness timer armed');
      await waitFor(() => !processAlive(pid), { label: `the stopped child pid ${pid} exited`, intervalMs: 10 });
      // Settled AFTER the exit, so a probe already in flight when stop() landed has long since resolved.
      const settled = heartbeats();
      const settledAt = Date.now();
      await waitFor(() => Date.now() - settledAt >= 600, { label: 'three cadences elapsed with the timer cleared', intervalMs: 25 });
      assert.equal(heartbeats(), settled, 'no further heartbeat is attempted after stop()');
      assert.equal(supervisor._internals._livenessTimer, null);
      assert.equal(supervisor.isRunning(), false, 'nothing was restarted');
    });

    it('a code-0 exit the supervisor did not ask for is reported, and the proxy comes back', async (t) => {
      holdParentWatchdogOpen(t);
      const LINGER_MS = 1500;
      withLingerMs(t, LINGER_MS);
      const dataDir = childDataDir(t);
      const { port } = pickAdjacentPorts();
      const upstreamPort = await steadyUpstream(t, 'permanent');
      const supervisor = freshSupervisor(t);
      pinChildDataDir(t, dataDir);
      supervisor._internals._setRouteFetcherForTest(async () => [routeRow(upstreamPort)]);
      // Renewal effectively OFF: one tick every 60 s, so the child really does linger out inside this case.
      supervisor._internals._setLivenessProbeMsForTest(60_000);

      const { pid: firstPid } = await startAndAwaitChild(supervisor, { port, dataDir }, 'the spawned proxy is healthy');
      const reg = await supervisor.registerLeadToken({
        ctmSessionId: 'permanent', aliases: [ALIAS], bindings: [BINDING], processGeneration: 1, delegateScope: true, port,
      });
      assert.equal(reg.ok, true, JSON.stringify(reg));

      const stderr = captureSupervisorStderr(t);
      const exitLine = `[oauth-proxy-supervisor] proxy pid=${firstPid} exited code=0 without stop()`;

      await waitFor(() => !processAlive(firstPid), { label: `the idling child pid ${firstPid} exited on its own`, intervalMs: 25 });
      await waitFor(() => stderr().includes(exitLine), { label: 'the unrequested code-0 exit was reported', intervalMs: 25 });

      // Exactly ONE fresh child, through the SAME rate-limited auto-restart a crash uses.
      await waitFor(() => supervisor._internals._mode === 'child', { label: 'a fresh child was spawned', intervalMs: 25 });
      const freshPid = (await supervisor.status({ port })).pid;
      assert.notEqual(freshPid, firstPid, 'the fresh child is a new process');
      assert.equal(processAlive(freshPid), true, 'and it is alive');
      await waitFor(() => supervisor.waitForHealth({ port, timeoutMs: 2000 }), { label: 'the fresh child became healthy' });
    });

    it('the same code-0 exit with NO lead token spawns nothing', async (t) => {
      holdParentWatchdogOpen(t);
      const LINGER_MS = 1500;
      withLingerMs(t, LINGER_MS);
      const dataDir = childDataDir(t);
      const { port } = pickAdjacentPorts();
      const upstreamPort = await steadyUpstream(t, 'permanent-none');
      const supervisor = freshSupervisor(t);
      pinChildDataDir(t, dataDir);
      supervisor._internals._setRouteFetcherForTest(async () => [routeRow(upstreamPort)]);
      supervisor._internals._setLivenessProbeMsForTest(60_000);

      const { pid: firstPid } = await startAndAwaitChild(supervisor, { port, dataDir }, 'the spawned proxy is healthy');
      // Nobody holds a token on this proxy, so its exit strands no lead -- and no restart is due.
      assert.equal(supervisor.leadTokenCount(), 0);

      const stderr = captureSupervisorStderr(t);
      await waitFor(() => !processAlive(firstPid), { label: `the idling child pid ${firstPid} exited on its own`, intervalMs: 25 });
      await waitFor(() => stderr().includes(`[oauth-proxy-supervisor] proxy pid=${firstPid} exited code=0 without stop()`), {
        label: 'the unrequested code-0 exit was reported', intervalMs: 25,
      });
      // Several beats after the exit: nothing may be spawned without a token to protect.
      const exitedAt = Date.now();
      await waitFor(() => Date.now() - exitedAt >= 600, { label: 'the restart window elapsed with nothing spawned', intervalMs: 25 });
      assert.equal(supervisor.isRunning(), false, 'nothing is spawned for a proxy nobody holds a token on');
      assert.equal(supervisor._internals._mode, 'stopped');
    });

    it('stop() with a lead token registered spawns nothing', async (t) => {
      holdParentWatchdogOpen(t);
      withLingerMs(t, 1500);
      const dataDir = childDataDir(t);
      const { port } = pickAdjacentPorts();
      const upstreamPort = await steadyUpstream(t, 'permanent-stop');
      const supervisor = freshSupervisor(t);
      pinChildDataDir(t, dataDir);
      supervisor._internals._setRouteFetcherForTest(async () => [routeRow(upstreamPort)]);
      supervisor._internals._setLivenessProbeMsForTest(200);

      const { pid } = await startAndAwaitChild(supervisor, { port, dataDir }, 'the spawned proxy is healthy');
      const reg = await supervisor.registerLeadToken({
        ctmSessionId: 'permanent-stop', aliases: [ALIAS], bindings: [BINDING], processGeneration: 1, delegateScope: true, port,
      });
      assert.equal(reg.ok, true, JSON.stringify(reg));

      const stderr = captureSupervisorStderr(t);
      supervisor.stop();
      await waitFor(() => !processAlive(pid), { label: `the stopped child pid ${pid} exited`, intervalMs: 10 });
      await waitFor(() => supervisor._internals._mode === 'stopped', { label: 'the exit handler ran', intervalMs: 10 });
      // _stopping opts the deliberate stop out of the restart, exactly as before.
      const stoppedAt = Date.now();
      await waitFor(() => Date.now() - stoppedAt >= 600, { label: 'the restart window elapsed with nothing spawned', intervalMs: 25 });
      assert.equal(supervisor.isRunning(), false, 'a stop() is never a restart');
      assert.equal(supervisor._internals._mode, 'stopped');
      assert.equal(stderr().includes('exited code=0 without stop()'), false, 'a stop() is not an unrequested exit');
    });
  });
});

function httpJson(method, url, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      url,
      {
        method,
        agent: false, // one connection per request; see the testFetch note at the top of the file
        headers: Object.assign(
          payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {},
          headers,
        ),
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch { json = null; }
          resolve({ status: res.statusCode, json, text });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
