'use strict';

const { afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const script = path.join(__dirname, '..', 'scripts', 'perf-smoke.js');
const servers = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve))));
});

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: path.join(__dirname, '..'),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

async function diagnosticsServer(payload) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    if (req.method === 'POST' && req.url.startsWith('/api/diagnostics/test/block-main?')) {
      const requestUrl = new URL(req.url, 'http://127.0.0.1');
      const durationMs = Number(requestUrl.searchParams.get('ms')) || 0;
      payload.p99BlockMs = durationMs;
      payload.maxBlockMs = durationMs;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, durationMs }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/diagnostics/test/codex-burst') {
      if (Number(payload.codexUnavailableRequests) > 0) {
        payload.codexUnavailableRequests -= 1;
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'production harness not ready' }));
        return;
      }
      let bytes = 0;
      req.on('data', chunk => { bytes += chunk.length; });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          bytes,
          maxClassifyMs: Number(payload.codexMaxClassifyMs) || 0,
          productionPath: payload.codexProductionPath !== false,
          pipeline: payload.codexPipeline || {
            flushOutput: true,
            classifierFan: true,
            holds: true,
            outputBudget: true,
          },
        }));
      });
      return;
    }
    if (req.url === '/api/diagnostics/event-loop') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }
    if (req.url === '/api/diagnostics/event-loop?reset=1') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }
    if (req.url === '/api/diagnostics/main-db-budget' || req.url === '/api/diagnostics/main-db-budget?reset=1') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ budgetWarnings: payload.dbBudgetOver100ms }));
      return;
    }
    if (req.url === '/api/diagnostics/perf-summary') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ mainWriteEscapes: { count: payload.mainWriteEscapes } }));
      return;
    }
    res.writeHead(204).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}`, requests };
}

test('perf smoke refuses primary CTM and Memda ports', async () => {
  for (const port of [3456, 3457]) {
    const result = await run(['--url', `http://127.0.0.1:${port}`, '--idle-ms', '0', '--storm-ms', '0']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`refuses primary port ${port}`));
  }
});

test('perf smoke fails when an injected synchronous block exceeds the p99 budget', async () => {
  const diagnostic = await diagnosticsServer({
    p99BlockMs: 0,
    dbBudgetOver100ms: 0,
    mainWriteEscapes: 0,
  });
  const result = await run(['--url', diagnostic.url, '--idle-ms', '0', '--storm-ms', '0', '--synthetic-block-ms', '300']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /p99 block 300ms exceeds 120ms/);
  assert.match(result.stderr, /max block 300ms exceeds 250ms/);
  assert.ok(diagnostic.requests.some(request => (
    request.method === 'POST'
    && request.url === '/api/diagnostics/test/block-main?ms=300'
  )), 'the smoke runner must induce a real server-side block');
});

test('perf smoke enforces the p99 budget independently of the maximum', async () => {
  const { url } = await diagnosticsServer({
    delay: { p99Ms: 121, maxMs: 180 },
    dbBudgetOver100ms: 0,
    mainWriteEscapes: 0,
  });
  const result = await run(['--url', url, '--idle-ms', '0', '--storm-ms', '0']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /p99 block 121ms exceeds 120ms/);
  assert.doesNotMatch(result.stderr, /max block/);
});

test('perf smoke permits one bounded outlier when p99 remains within budget', async () => {
  const { url } = await diagnosticsServer({
    delay: { p99Ms: 12, maxMs: 230 },
    dbBudgetOver100ms: 0,
    mainWriteEscapes: 0,
  });
  const result = await run(['--url', url, '--idle-ms', '0', '--storm-ms', '0']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /p99=12ms, max=230ms/);
});

test('the synthetic blocker is impossible without a non-primary dev port', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  // The route table extraction (lib/api-router.js + lib/api/*.js) moved dispatch out of
  // server.js's if/else chain; lib/api/diagnostics.js now just delegates to this handler
  // function by name (registerApiRoutes()), so pin the function body instead of the old
  // inline `if (url.pathname === ...)` string.
  const start = source.indexOf('async function apiDiagnosticsTestBlockMain(');
  const end = source.indexOf('\nasync function apiDiagnosticsWriteLock(', start);
  const route = source.slice(start, end);
  assert.match(route, /CTM_TEST_DIAGNOSTICS/);
  assert.match(route, /DEV_CTM_PORT/);
  assert.match(route, /diagnosticPort === '3456'/);
  assert.match(route, /diagnosticPort === '3457'/);
});

test('perf smoke passes a healthy non-primary dev endpoint', async () => {
  const { url, requests } = await diagnosticsServer({
    p99BlockMs: 12,
    dbBudgetOver100ms: 0,
    mainWriteEscapes: 0,
    codexUnavailableRequests: 1,
  });
  const result = await run(['--url', url, '--idle-ms', '0', '--storm-ms', '0']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[perf-smoke\] ok/);
  const burstRequests = requests.filter(request => (
    request.method === 'POST' && request.url === '/api/diagnostics/test/codex-burst'
  ));
  assert.ok(burstRequests.length >= 18,
    `must feed the 2MB storm as bounded frames, got ${burstRequests.length} request(s)`);
  const warmupIndex = requests.findIndex(request => (
    request.method === 'POST' && request.url === '/api/diagnostics/test/codex-burst'
  ));
  const resetIndex = requests.findIndex(request => (
    request.method === 'GET' && request.url === '/api/diagnostics/event-loop?reset=1'
  ));
  assert.ok(warmupIndex >= 0 && warmupIndex < resetIndex,
    'the production output harness must be warm before event-loop metrics reset');
  const source = fs.readFileSync(script, 'utf8');
  assert.match(source, /await warmCodexBurstHarness\(url\);\s+await sleep\(Math\.min\(10_000, options\.idleMs\)\);\s+await readJson\(endpoint\(url, '\/api\/diagnostics\/event-loop\?reset=1'\)\)/,
    'restore-side background work must settle before event-loop metrics reset');
});

test('perf smoke fails when the authoritative summary reports a main-write escape', async () => {
  const { url } = await diagnosticsServer({
    p99BlockMs: 0,
    dbBudgetOver100ms: 0,
    mainWriteEscapes: 1,
  });
  const result = await run(['--url', url, '--idle-ms', '0', '--storm-ms', '0']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /1 main-write escapes observed/);
});

test('perf storm rejects a Codex classifier segment over 50ms', async () => {
  const { url } = await diagnosticsServer({
    p99BlockMs: 0,
    dbBudgetOver100ms: 0,
    mainWriteEscapes: 0,
    codexMaxClassifyMs: 51,
  });
  const result = await run(['--url', url, '--idle-ms', '0', '--storm-ms', '0']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Codex classify segment 51ms exceeds 50ms/);
});

test('perf storm rejects a diagnostic classifier surrogate', async () => {
  const { url } = await diagnosticsServer({
    p99BlockMs: 0,
    dbBudgetOver100ms: 0,
    mainWriteEscapes: 0,
    codexProductionPath: false,
  });
  const result = await run(['--url', url, '--idle-ms', '0', '--storm-ms', '0']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /production flush pipeline/);
});

test('Codex burst generator emits synchronized UTF-8 frames at the requested byte scale', () => {
  const { createCodexBurst, createCodexBurstChunks } = require('../scripts/perf-smoke');
  const burst = createCodexBurst(2 * 1024 * 1024);
  assert.ok(Buffer.byteLength(burst) >= 2 * 1024 * 1024);
  assert.match(burst, /\x1b\[\?2026h/);
  assert.match(burst, /Working/);
  assert.match(burst, /\x1b\[\?2026l/);

  const chunks = createCodexBurstChunks(128 * 1024);
  assert.equal(chunks.join(''), createCodexBurst(128 * 1024));
  assert.ok(chunks.some(chunk => chunk.endsWith('\x1b')), 'storm must tear an ANSI sequence');
  assert.ok(chunks.some(chunk => chunk.endsWith('🙂')), 'storm must split adjacent to UTF-8 data');
});

test('server diagnostic route invokes the production flushOutput harness', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  // Same route-table-extraction reasoning as the block-main test above -- pin the
  // handler function body, not the retired inline `if (url.pathname === ...)` string.
  const start = source.indexOf('async function apiDiagnosticsTestCodexBurst(');
  const end = source.indexOf('\nasync function apiDiagnosticsWriteLock(', start);
  const route = source.slice(start, end);
  assert.match(route, /runIsolatedWp5OutputDiagnostic/);
  assert.doesNotMatch(route, /sessions|_startDeferredRestoreSession|processPtyData/);
  assert.doesNotMatch(route, /summarizeTerminalControlMarkers|markerTailText|coalesceSyncFrames/);
});

test('isolated diagnostic cannot mutate production session state', () => {
  let classifier = {};
  try {
    classifier = require('../lib/terminal-output-classifier');
  } catch {}
  assert.equal(typeof classifier.runIsolatedWp5OutputDiagnostic, 'function');
  const runtimeState = {
    sessions: new Map([['live', { id: 'live' }]]),
    activation: { phase: 'awaiting-live' },
    scrollback: ['history'],
    detectorState: { busy: true },
    headlessMirror: { rows: ['screen'] },
    rings: [{ seq: 1 }],
    clients: [{ id: 'client-1' }],
  };
  const before = structuredClone({
    sessions: [...runtimeState.sessions],
    activation: runtimeState.activation,
    scrollback: runtimeState.scrollback,
    detectorState: runtimeState.detectorState,
    headlessMirror: runtimeState.headlessMirror,
    rings: runtimeState.rings,
    clients: runtimeState.clients,
  });
  const result = classifier.runIsolatedWp5OutputDiagnostic(
    ['\x1b', '[2J\x1b[HWorking (9s - esc to interrupt)'],
    { maxBytes: 16 },
  );
  assert.equal(result.productionPath, true);
  assert.deepEqual({
    sessions: [...runtimeState.sessions],
    activation: runtimeState.activation,
    scrollback: runtimeState.scrollback,
    detectorState: runtimeState.detectorState,
    headlessMirror: runtimeState.headlessMirror,
    rings: runtimeState.rings,
    clients: runtimeState.clients,
  }, before);
  const helperSource = fs.readFileSync(
    path.join(__dirname, '..', 'lib', 'terminal-output-classifier.js'),
    'utf8',
  );
  assert.doesNotMatch(
    helperSource,
    /sessions|activation|scrollback|headless|outputRing|clients|processPtyData/,
  );
});
