'use strict';

// the dev route fixture's own contract, run against the REAL script as a child
// process -- the refusal ladder (nothing may be sent before the guards pass) and one happy
// path against an in-test fake CTM (the only listener in this file; no dev instance, no port
// 3456/3457, no Memda).
//
// The in-test listeners bind `0` and read back their own `.address().port` (preference 1: the
// number is only ever used in-process, as the spawned script's `--ctm-port`), and are closed in
// after(); nothing is written to disk. The one case that needs a number with NOTHING listening (the
// "no listener at all" refusal) uses the tree's FIXED dead port instead of a leased one -- a lease
// is not a promise that nothing listens (see CHILD_DEAD_PORT below).

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { waitFor } = require('../../../tools/wait-for');
// CHILD_DEAD_PORT is server-fixture's FIXED dead port (loopback TCP 1): nothing unprivileged may
// bind it, and it draws NOTHING from this file's lease or reserved pool.
const { CHILD_DEAD_PORT } = require('../tests/helpers/server-fixture');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'dev-route-fixture.js');
// The script's own defaults -- pinned here so a default change is a visible test diff.
const ROUTE_ID = 'dev-synthetic';
const MODEL = 'fixture/m-route';
const API_KEY = 'dev-synthetic-not-a-secret';
// packages/agent/http/model-admin.js:77 MODEL_REGISTRY_POST_ALLOWED_FIELDS -- POST /api/models/registry
// answers 400 `unknown field: <key>` for anything outside this set, so the script's body may carry
// no other key.
const REGISTRY_ALLOWED_FIELDS = new Set([
  'id', 'providerId', 'modelId', 'displayName', 'capabilities', 'enabled',
  'maxContextTokens', 'maxOutputTokens', 'costPer1mInput', 'costPer1mOutput',
  'costPer1mCacheRead', 'costPer1mCacheWrite', 'speedTier', 'source', 'verificationStatus',
]);
const PRIMARY_PORTS = [3456, 3457];

const listeners = [];

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

// One recorded-request HTTP listener on an OS-assigned loopback port. `handler` answers; `requests`
// is the record.
//
// preference (1) -- "the live server's own `.address().port` when the port only needs to be
// known in-process". Nothing here ever binds this number again: this file passes it to the spawned
// script only as `--ctm-port` (a client address). The listener therefore binds `0` and reads back
// the number the OS handed it -- an ATOMIC bind with no lease-then-bind window.
//
// The old shape leased a number with `pickPortNumber()` (which binds nothing) and bound it a moment
// later, so any binder that took the number in that window failed the whole file with EADDRINUSE on
// a port the file had been told was its own. A number a run's block hands out to a concurrent
// fixture can equally let a foreign process poll into this file's sentinel record. Binding
// `0` is immune to both: the OS assigns and then HOLDS the number for the life of this bind, so it
// is never idle between being chosen and being used and no other fixture can be dereferencing
// it.
async function startListener(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const pathname = new URL(req.url || '/', 'http://fixture.invalid').pathname;
      let body = null;
      // expected: a body that is not JSON is recorded raw with body === null; every route this file
      // serves is answered from the path alone.
      try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
      requests.push({ method: req.method, url: req.url, path: pathname, raw, body });
      handler({ req, res, path: pathname, body, raw });
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const listener = { server, port: server.address().port, requests };
  listeners.push(listener);
  return listener;
}

// A listener that must never be reached: it answers 503 to everything and records what it saw.
function startSentinel() {
  return startListener(({ res }) => sendJson(res, 503, { error: 'not_a_dev_ctm' }));
}

// The fake dev CTM. The coding catalog lists the seeded route only from the SECOND read on, so the
// script's 1 s poll loop (not just a single read) is what the happy-path case exercises.
function startFakeCtm() {
  const state = { catalogReads: 0 };
  return startListener(({ req, res, path: pathname, body }) => {
    if (req.method === 'GET' && pathname === '/api/services/status') {
      return sendJson(res, 200, { ok: true, ctm: { running: true, pid: process.pid } });
    }
    if (req.method === 'POST' && pathname === '/api/models/providers') {
      return sendJson(res, 200, { ok: true, id: body?.id });
    }
    if (req.method === 'POST' && pathname === '/api/models/registry') {
      return sendJson(res, 200, { ok: true, id: body?.id });
    }
    if (req.method === 'DELETE' && pathname === `/api/models/providers/${ROUTE_ID}`) {
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && pathname === '/api/models/coding-catalog') {
      state.catalogReads += 1;
      const models = state.catalogReads >= 2 ? [catalogItem()] : [];
      return sendJson(res, 200, {
        models, next_page_token: '', total_size: models.length, catalog_status: 'ok', catalog_warnings: [],
      });
    }
    return sendJson(res, 404, { error: 'not_found', path: pathname });
  }).then((listener) => Object.assign(listener, { catalogReads: () => state.catalogReads }));
}

function catalogItem() {
  return {
    catalog_id: `${ROUTE_ID}|${MODEL}`,
    route_count: 1,
    routes: [{
      provider_id: ROUTE_ID, provider_name: 'Dev synthetic', model_id: MODEL,
      connection_kind: 'openai-compatible', source: 'synthetic', has_key: true,
    }],
  };
}

// Spawn the real script and collect its two streams; `exited` resolves with the exit code.
function spawnFixture(args) {
  const child = spawn(process.execPath, [SCRIPT, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => { out.stdout += String(chunk); });
  child.stderr.on('data', (chunk) => { out.stderr += String(chunk); });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  return { child, out, exited };
}

// exit 2, and NOT ONE request to the sentinel (the guards run before any fetch).
async function expectRefusal(args, sentinel) {
  const before = sentinel.requests.length;
  const run = spawnFixture(args);
  const { code } = await run.exited;
  assert.equal(code, 2, `expected exit 2 for ${JSON.stringify(args)}, stderr: ${run.out.stderr}`);
  assert.equal(sentinel.requests.length, before,
    `nothing may be sent before the guards pass (${JSON.stringify(args)}): `
    + JSON.stringify(sentinel.requests.slice(before)));
  assert.match(run.out.stderr, /dev-route-fixture: refusing:/);
}

test('a primary or missing --ctm-port, and a primary --memda-port, refuse with exit 2 and no request', async () => {
  const sentinel = await startSentinel();
  await expectRefusal(['--ctm-port', String(PRIMARY_PORTS[0])], sentinel);
  await expectRefusal(['--ctm-port', String(PRIMARY_PORTS[1])], sentinel);
  await expectRefusal([], sentinel);
  // The --memda-port guard runs before the status probe, so even a reachable --ctm-port sends nothing.
  await expectRefusal(['--ctm-port', String(sentinel.port), '--memda-port', '3456'], sentinel);
});

test('a port that is not a running dev CTM refuses with exit 2 after only the status probe', async () => {
  const sentinel = await startSentinel(); // answers 503 to everything
  const run = spawnFixture(['--ctm-port', String(sentinel.port)]);
  const { code } = await run.exited;
  assert.equal(code, 2, run.out.stderr);
  assert.deepEqual(sentinel.requests.map((request) => `${request.method} ${request.path}`),
    ['GET /api/services/status'], 'only the status probe may run -- no write before it');
  assert.equal(run.out.stdout, '', 'a refusal prints nothing on stdout');
});

// the "nothing is listening" refusal. The port must genuinely have NO listener, and a LEASED
// number does not promise that: in the gate the launcher hands this file its `CTM_TEST_RESERVED_PORTS`
// lease un-probed (server-fixture.js pickPort()'s first tier), so an orphaned fixture server still
// holding that number could make the script dial a foreign CTM and exit 4 instead of 2. The fixed
// dead port has no such window.
test('a port with no listener at all refuses with exit 2', async () => {
  const run = spawnFixture(['--ctm-port', String(CHILD_DEAD_PORT)]);
  const { code } = await run.exited;
  assert.equal(code, 2, run.out.stderr);
  assert.match(run.out.stderr, /\/api\/services\/status failed/);
});

test('the happy path seeds provider + registry, waits for the catalog route, prints the JSON line, and deletes on SIGTERM', async () => {
  const ctm = await startFakeCtm();
  const run = spawnFixture(['--ctm-port', String(ctm.port)]);
  try {
    // The DEFAULT hang guard is the deadline (no shorter literal deadline here) -- this
    // condition lands in ~1.2 s (status probe, two writes, one 1 s catalog poll), and a slow host
    // must not turn that into a verdict about the fixture.
    await waitFor(() => (run.out.stdout.includes('\n') ? true : null),
      { label: "dev-route-fixture's JSON line on stdout" });
    const line = run.out.stdout.split('\n').find((candidate) => candidate.trim().startsWith('{'));
    assert.ok(line, `no JSON line printed; stdout=${JSON.stringify(run.out.stdout)} stderr=${run.out.stderr}`);
    const printed = JSON.parse(line);
    assert.equal(printed.ctm_port, ctm.port);
    assert.equal(printed.route_id, ROUTE_ID);
    assert.equal(printed.model, MODEL);
    assert.ok(Number.isInteger(printed.upstream_port) && printed.upstream_port > 0,
      `upstream_port must be a real port (${JSON.stringify(printed.upstream_port)})`);
    assert.ok(!PRIMARY_PORTS.includes(printed.upstream_port), 'the synthetic upstream never binds a primary port');
    assert.ok(Array.isArray(printed.requests_log), 'requests_log is the upstream request log');
    assert.ok(ctm.catalogReads() >= 2, 'the catalog is polled until the item appears, not read once');

    const providerPost = ctm.requests.find((request) => request.method === 'POST' && request.path === '/api/models/providers');
    assert.ok(providerPost, 'POST /api/models/providers must arrive');
    // The raw upsert route's own camelCase field names (packages/agent/brain/models.js upsertModelProvider).
    assert.deepEqual(providerPost.body, {
      id: ROUTE_ID,
      name: 'Dev synthetic',
      type: 'openai-compatible',
      baseUrl: `http://127.0.0.1:${printed.upstream_port}/v1`,
      apiKeyEncrypted: API_KEY,
      enabled: 1,
    });

    const registryPost = ctm.requests.find((request) => request.method === 'POST' && request.path === '/api/models/registry');
    assert.ok(registryPost, 'POST /api/models/registry must arrive');
    for (const key of Object.keys(registryPost.body)) {
      assert.ok(REGISTRY_ALLOWED_FIELDS.has(key), `registry write carried a non-allowlisted field: ${key}`);
    }
    assert.equal(registryPost.body.providerId, ROUTE_ID);
    assert.equal(registryPost.body.modelId, MODEL);
    assert.equal(registryPost.body.enabled, 1);

    // The printed upstream port really serves the model the route was seeded with.
    const modelsResponse = await fetch(`http://127.0.0.1:${printed.upstream_port}/v1/models`);
    assert.equal(modelsResponse.status, 200);
    const models = await modelsResponse.json();
    assert.equal(models.data[0].id, MODEL);

    run.child.kill('SIGTERM');
    const { code } = await run.exited;
    assert.equal(code, 0, `expected a clean exit after SIGTERM, stderr: ${run.out.stderr}`);
    assert.ok(ctm.requests.some((request) => request.method === 'DELETE'
      && request.path === `/api/models/providers/${ROUTE_ID}`), 'the teardown DELETE must arrive');
  } finally {
    run.child.kill('SIGKILL'); // never leave the spawned fixture running
  }
});

test.after(async () => {
  for (const listener of listeners) {
    await new Promise((resolve) => {
      listener.server.closeAllConnections?.();
      listener.server.close(() => resolve());
    });
  }
});
