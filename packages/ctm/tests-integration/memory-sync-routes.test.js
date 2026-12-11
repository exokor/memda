'use strict';

// The box-side MEMBER front
// routes (lib/api/memory-sync-routes.js). Each is a thin verbatim proxy to the LOCAL Memda; these
// pin the forward shape (method / body / query), the pass-through status, the memda_unreachable 503,
// the 8 MiB 413 and the four auth rows.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { dispatchApi } = require('../lib/api-router');
const memorySyncApi = require('../lib/api/memory-sync-routes');
const { getHttpAuthRule } = require('../lib/auth-rules');
const { extractFunctionSource } = require('../tests/helpers/source-slice.js');

const SERVER_SOURCE = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
// The REAL server.js reader (drains the body, then refuses an oversized one) — so the 413 assertion
// is against production behaviour, not a stub.
const readerContext = { Buffer };
vm.runInNewContext(
  `${extractFunctionSource(SERVER_SOURCE, 'readJsonRequestBody', { kind: 'function' }).text}\nthis.readJsonRequestBody = readJsonRequestBody;`,
  readerContext,
);
const rawReader = readerContext.readJsonRequestBody;
assert.equal(typeof rawReader, 'function', 'server.js readJsonRequestBody was extracted');
// The reader runs in its own vm realm, so the objects it parses carry that realm's Object.prototype
// and assert.deepStrictEqual (which compares prototypes) would refuse them. Re-home the parsed value
// into this realm — the reader's own behaviour, including the over-cap rejection, is untouched.
const realReadJsonRequestBody = async (req, options) => JSON.parse(JSON.stringify(await rawReader(req, options)));

function makeReq({ method = 'GET', headers = {}, chunks = [] } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = headers;
  req.socket = { remoteAddress: '127.0.0.1' };
  setImmediate(() => {
    for (const chunk of chunks) req.emit('data', Buffer.from(chunk));
    req.emit('end');
  });
  req.destroy = () => {};
  return req;
}

function makeRes() {
  const res = { status: null, body: null, raw: '', ended: false, headers: {}, headersSent: false };
  // The real http.ServerResponse keeps headers set earlier and merges them into the writeHead
  // call — the brand gate stamps the brand with setHeader() and the handler then writeHead()s.
  res.setHeader = (key, value) => { res.headers[String(key).toLowerCase()] = value; return res; };
  res.writeHead = (status, headers) => { res.status = status; res.headers = { ...res.headers, ...(headers || {}) }; res.headersSent = true; return res; };
  res.end = (chunk) => {
    if (chunk) res.raw += chunk;
    res.ended = true;
    try { res.body = JSON.parse(res.raw || 'null'); } catch { res.body = null; }
  };
  res.headersSent = false;
  return res;
}

let calls = [];
let bodyReads = 0; // Bodies actually read — the fence must refuse BEFORE the read.
// The build brand every dial carries unless a test overrides it (or passes brand: null to
// send no header at all).
const BRAND = require('@memda/shared/storage-brand').STORAGE_BRAND;
const BRAND_HEADER = require('@memda/shared/storage-brand').STORAGE_BRAND_HEADER.toLowerCase();

function installMemda(responder, deps = {}) {
  calls = [];
  bodyReads = 0;
  memorySyncApi.configure({
    readJsonRequestBody: async (req, options) => { bodyReads += 1; return realReadJsonRequestBody(req, options); },
    sendJsonResponse: (res, status, payload) => {
      const body = JSON.stringify(payload || {});
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    },
    memdaClient: {
      requestJson: async (pathname, options = {}) => {
        calls.push({ pathname, options });
        return responder(pathname, options);
      },
    },
    ...deps,
  });
}

memorySyncApi.register();

async function invoke(method, url, { chunks = [], headers = {}, brand = BRAND, ctmAuth } = {}) {
  const allHeaders = brand === null ? { ...headers } : { [BRAND_HEADER]: brand, ...headers };
  const res = makeRes();
  const req = makeReq({ method, chunks, headers: allHeaders });
  if (ctmAuth) req.ctmAuth = ctmAuth;
  const handled = await dispatchApi(req, res, new URL(url, 'http://127.0.0.1'));
  assert.equal(handled, true, `${method} ${url} is registered`);
  return res;
}

const peerAuth = (peerInstanceId) => ({ authenticated: true, source: 'machine-pool', peerInstanceId, scopes: new Set(['sync', 'peer-control']) });

test('GET vector forwards to the local Memda vector route and returns its status/body verbatim', async () => {
  installMemda(() => ({ status: 200, json: { ok: true, instanceId: 'box-1', vector: { 'box-1': 4 }, clockSeedDone: true } }));
  const res = await invoke('GET', '/api/sync/brain/v2/vector');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname, '/api/memda/sync/v2/vector');
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true, instanceId: 'box-1', vector: { 'box-1': 4 }, clockSeedDone: true });
});

test('POST changes forwards the parsed body and a 409 clock_seed_pending verbatim', async () => {
  installMemda(() => ({ status: 409, json: { ok: false, error: 'clock_seed_pending' } }));
  const res = await invoke('POST', '/api/sync/brain/v2/changes', { chunks: [JSON.stringify({ since: { 'hub-1': 3 }, limit: 500 })] });
  assert.equal(calls[0].pathname, '/api/memda/sync/v2/changes');
  assert.equal(calls[0].options.method, 'POST');
  assert.deepEqual(calls[0].options.body, { since: { 'hub-1': 3 }, limit: 500 });
  assert.equal(res.status, 409);
  assert.deepEqual(res.body, { ok: false, error: 'clock_seed_pending' });
});

test('POST apply forwards the sourceInstanceId + entries and returns the applied/skipped counts', async () => {
  installMemda(() => ({ status: 200, json: { ok: true, applied: 2, skipped: 1, conflicts: 0, vector: { 'hub-1': 5 } } }));
  const entry = { table: 'entities', rowId: 'e1', origin: 'hub-1', originSeq: 5, updatedAt: '2026-01-01T00:00:00.000Z', deleted: 0, payload: { id: 'e1' } };
  const res = await invoke('POST', '/api/sync/brain/v2/apply', { chunks: [JSON.stringify({ sourceInstanceId: 'hub-1', entries: [entry] })] });
  assert.equal(calls[0].pathname, '/api/memda/sync/v2/apply');
  assert.deepEqual(calls[0].options.body, { sourceInstanceId: 'hub-1', entries: [entry] });
  assert.equal(res.status, 200);
  assert.equal(res.body.applied, 2);
  assert.equal(calls[0].options.headers, undefined, 'no home header in, none forwarded');
});

test('POST apply forwards the calling home (X-CTM-Memory-Sync-Home) so the member Memda records its membership', async () => {
  // A CLAIM-bearing apply needs the target's memory-home assigned to the authenticated source.
  installMemda(() => ({ status: 200, json: { ok: true, applied: 0, skipped: 0, conflicts: 0, vector: {} } }), { responsibilities: memoryHome('hub-1') });
  await invoke('POST', '/api/sync/brain/v2/apply', {
    chunks: [JSON.stringify({ sourceInstanceId: 'hub-1', entries: [] })],
    headers: { 'x-ctm-memory-sync-home': 'hub-1' },
    ctmAuth: peerAuth('hub-1'),
  });
  assert.deepEqual(calls[0].options.headers, { 'X-CTM-Memory-Sync-Home': 'hub-1' });
});

test('GET digest forwards the same table query and returns Memda 400 unchanged', async () => {
  installMemda(() => ({ status: 400, json: { ok: false, error: 'brain_sync_digest_unknown_table: nope' } }));
  const res = await invoke('GET', '/api/sync/brain/v2/digest?table=memories');
  assert.equal(calls[0].pathname, '/api/memda/sync/v2/digest?table=memories');
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(res.status, 400);
  assert.match(res.body.error, /unknown_table/);
});

test('a local Memda that cannot be reached answers 503 memda_unreachable', async () => {
  installMemda(() => { throw new Error('ECONNREFUSED'); });
  const res = await invoke('GET', '/api/sync/brain/v2/vector');
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { ok: false, error: 'memda_unreachable' });
});

test('an over-cap request body is refused with 413 before any forward', async () => {
  installMemda(() => ({ status: 200, json: { ok: true } }));
  const huge = `{"pad":"${'x'.repeat(8 * 1024 * 1024 + 64)}"}`;
  const res = await invoke('POST', '/api/sync/brain/v2/changes', { chunks: [huge] });
  assert.equal(res.status, 413);
  assert.deepEqual(res.body, { ok: false, error: 'payload_too_large' });
  assert.equal(calls.length, 0, 'nothing was forwarded to Memda');
});

// ------------------------------------------------------------------------------------------------
// The brand handshake: every route
// in both families carries the storage-brand handshake.

const BRAND_ROUTES = [
  ['GET', '/api/sync/brain/v2/vector'],
  ['POST', '/api/sync/brain/v2/changes', [JSON.stringify({ since: {}, limit: 1 })]],
  ['POST', '/api/sync/brain/v2/apply', [JSON.stringify({ sourceInstanceId: 'hub-1', entries: [] })]],
  ['GET', '/api/sync/brain/v2/digest?table=memories'],
  ['POST', '/api/sync/brain/v2/join/chunk', [JSON.stringify({ joinId: 'j1', index: 0, total: 1, chunkBytes: 1, fileBytes: 1, fileSha256: 'a'.repeat(64), dataBase64: 'eA==' })]],
  ['GET', '/api/sync/brain/v2/join/transfer?joinId=j1'],
  ['POST', '/api/sync/brain/v2/join/import', [JSON.stringify({ joinId: 'j1' })]],
  ['GET', '/api/sync/brain/v2/join/status'],
];

test('every brain/join route refuses a request with no brand with 409 theirs:null, before any forward', async () => {
  for (const [method, url, chunks] of BRAND_ROUTES) {
    installMemda(() => ({ status: 200, json: { ok: true } }));
    const res = await invoke(method, url, { chunks, brand: null });
    assert.equal(res.status, 409, `${method} ${url}: ${res.raw}`);
    assert.deepEqual(res.body, { ok: false, error: 'storage_brand_mismatch', mine: BRAND, theirs: null }, `${method} ${url}`);
    assert.equal(res.headers[BRAND_HEADER], BRAND, `${method} ${url} stamps its brand on the 409`);
    assert.equal(calls.length, 0, `${method} ${url} reached no Memda`);
  }
});

test('every brain/join route refuses a foreign brand with 409 mine/theirs, before any forward', async () => {
  for (const [method, url, chunks] of BRAND_ROUTES) {
    installMemda(() => ({ status: 200, json: { ok: true } }));
    const res = await invoke(method, url, { chunks, brand: 'other-brand' });
    assert.equal(res.status, 409, `${method} ${url}: ${res.raw}`);
    assert.deepEqual(res.body, { ok: false, error: 'storage_brand_mismatch', mine: BRAND, theirs: 'other-brand' }, `${method} ${url}`);
    assert.equal(res.headers[BRAND_HEADER], BRAND, `${method} ${url} stamps its brand on the 409`);
    assert.equal(calls.length, 0, `${method} ${url} reached no Memda`);
  }
});

test('the refusal precedes the body read (an over-cap foreign-brand body is 409, never 413)', async () => {
  installMemda(() => ({ status: 200, json: { ok: true } }));
  const huge = `{"pad":"${'x'.repeat(8 * 1024 * 1024 + 64)}"}`;
  const res = await invoke('POST', '/api/sync/brain/v2/join/chunk', { chunks: [huge], brand: 'other-brand' });
  assert.equal(res.status, 409, res.raw);
  assert.equal(res.body.error, 'storage_brand_mismatch');
  assert.equal(calls.length, 0);
});

test('a matching brand serves the route and the response still carries the brand header', async () => {
  installMemda(() => ({ status: 200, json: { ok: true, instanceId: 'box-1' } }));
  const res = await invoke('GET', '/api/sync/brain/v2/vector');
  assert.equal(res.status, 200, res.raw);
  assert.equal(res.headers[BRAND_HEADER], BRAND);
  assert.equal(calls.length, 1, 'the matching-brand request was forwarded');
});

test('settings.storage_brand (through the db module) is the brand this host demands and stamps', async () => {
  installMemda(() => ({ status: 200, json: { ok: true } }), {
    dbModule: { getSetting: (key, fallback) => (key === 'storage_brand' ? 'my-brand' : fallback) },
  });
  const refused = await invoke('GET', '/api/sync/brain/v2/vector', { brand: BRAND });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body, { ok: false, error: 'storage_brand_mismatch', mine: 'my-brand', theirs: BRAND });
  assert.equal(refused.headers[BRAND_HEADER], 'my-brand');

  const served = await invoke('GET', '/api/sync/brain/v2/vector', { brand: 'my-brand' });
  assert.equal(served.status, 200, served.raw);
  assert.equal(served.headers[BRAND_HEADER], 'my-brand');
  assert.equal(calls.length, 1, 'only the matching-brand request was forwarded');
});

test('an injected storageBrand (the control snapshot) wins over the db module — the db is never consulted', async () => {
  // The request-zone tripwire (CTM_MAIN_DB_REQUEST_FORBIDDEN) is why production passes the control
  // snapshot instead of this module: reading settings here would run a main-DB statement on the
  // request thread. A dbModule whose getSetting THROWS is the strongest form of "not consulted" —
  // if it were, resolveStorageBrand's catch would fall back to the build brand.
  installMemda(() => ({ status: 200, json: { ok: true } }), {
    storageBrand: { getSetting: () => 'other-brand' },
    dbModule: { getSetting: () => { throw new Error('main-DB statement on the request thread'); } },
  });
  const refused = await invoke('GET', '/api/sync/brain/v2/vector', { brand: BRAND });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body, { ok: false, error: 'storage_brand_mismatch', mine: 'other-brand', theirs: BRAND });
  assert.equal(refused.headers[BRAND_HEADER], 'other-brand');

  const served = await invoke('GET', '/api/sync/brain/v2/vector', { brand: 'other-brand' });
  assert.equal(served.status, 200, served.raw);
  assert.equal(served.headers[BRAND_HEADER], 'other-brand');
  assert.equal(calls.length, 1, 'only the matching-brand request was forwarded');
});

test('the four front routes are sync-scope rows (the pool bearer carries sync), not peerControl rows', () => {
  const rows = [
    ['GET', '/api/sync/brain/v2/vector', false],
    ['POST', '/api/sync/brain/v2/changes', true],
    ['POST', '/api/sync/brain/v2/apply', true],
    ['GET', '/api/sync/brain/v2/digest', false],
  ];
  for (const [method, pathname, mutation] of rows) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} has a rule`);
    assert.ok(!rule.peerControl, `${method} ${pathname} needs no peerControl flag: sync scope authorizes the hub, like /api/sync/apply`);
    assert.equal(rule.scope, 'sync', `${method} ${pathname} scope`);
    assert.equal(rule.mutation, mutation, `${method} ${pathname} mutation`);
    assert.equal(rule.stepUp, 'never', `${method} ${pathname} stepUp`);
  }
});

// ------------------------------------------------------------------------------------------------
// The MEMBER front carries the optional own-origin selector to the local Memda:
//   - GET /vector forwards ONLY the two allowed selector keys (scope, originInstanceId); any other
//     query parameter or path is dropped, never forwarded;
//   - a duplicate, mixed, unknown or out-of-bounds selector value is 400 BEFORE any forward;
//   - POST /changes and POST /apply pass their body selectors through verbatim, so Memda's own
//     coded refusal stays truthful (its status and body are returned unchanged).

test('GET vector forwards only the allowed selector keys to the local Memda', async () => {
  installMemda(() => ({ status: 200, json: { ok: true, instanceId: 'box-1', vector: { 'box-1': 4 } } }));

  const scoped = await invoke('GET', '/api/sync/brain/v2/vector?scope=local-origin');
  assert.equal(calls[0].pathname, '/api/memda/sync/v2/vector?scope=local-origin');
  assert.equal(scoped.status, 200, scoped.raw);

  await invoke('GET', '/api/sync/brain/v2/vector?originInstanceId=hub-2');
  assert.equal(calls[1].pathname, '/api/memda/sync/v2/vector?originInstanceId=hub-2');

  // Any other parameter (or a path-shaped one) is dropped, never forwarded.
  await invoke('GET', '/api/sync/brain/v2/vector?foo=bar');
  assert.equal(calls[2].pathname, '/api/memda/sync/v2/vector');
  await invoke('GET', '/api/sync/brain/v2/vector?path=%2Fetc%2Fpasswd&limit=5');
  assert.equal(calls[3].pathname, '/api/memda/sync/v2/vector');
  await invoke('GET', '/api/sync/brain/v2/vector?scope=local-origin&foo=1');
  assert.equal(calls[4].pathname, '/api/memda/sync/v2/vector?scope=local-origin', 'the allowed key survives, the rest is dropped');
});

test('a duplicate, mixed, unknown or out-of-bounds vector selector is 400 before any forward', async () => {
  installMemda(() => ({ status: 200, json: { ok: true } }));
  const queries = [
    'scope=bogus',
    'scope=',
    `originInstanceId=${'x'.repeat(161)}`,
    'scope=local-origin&originInstanceId=hub-2',
    'scope=local-origin&scope=local-origin',
    'originInstanceId=hub-1&originInstanceId=hub-2',
  ];
  for (const query of queries) {
    const res = await invoke('GET', `/api/sync/brain/v2/vector?${query}`);
    assert.equal(res.status, 400, `${query}: ${res.raw}`);
    assert.deepEqual(res.body, { ok: false, error: 'invalid_origin_selector' }, `${query}`);
    assert.equal(res.headers[BRAND_HEADER], BRAND, `${query} still stamps the brand`);
  }
  assert.equal(calls.length, 0, 'no invalid selector reached Memda');

  // An explicitly empty originInstanceId is a value too — a refusal, not a silent fullfeed dial.
  const empty = await invoke('GET', '/api/sync/brain/v2/vector?originInstanceId=');
  assert.equal(empty.status, 400, empty.raw);
  assert.equal(calls.length, 0);
});

test('POST changes and apply forward their body selectors, and Memda errors stay truthful', async () => {
  installMemda(() => ({ status: 200, json: { ok: true, entries: [], more: false } }));
  await invoke('POST', '/api/sync/brain/v2/changes', { chunks: [JSON.stringify({ since: {}, limit: 500, scope: 'local-origin' })] });
  assert.deepEqual(calls[0].options.body, { since: {}, limit: 500, scope: 'local-origin' }, 'the body selector is forwarded verbatim');

  await invoke('POST', '/api/sync/brain/v2/changes', { chunks: [JSON.stringify({ since: {}, originInstanceId: 'hub-2' })] });
  assert.deepEqual(calls[1].options.body, { since: {}, originInstanceId: 'hub-2' });

  const entry = { table: 'entities', rowId: 'e1', origin: 'hub-1', originSeq: 5, updatedAt: '2026-01-01T00:00:00.000Z', deleted: 0, payload: { id: 'e1' } };
  await invoke('POST', '/api/sync/brain/v2/apply', {
    chunks: [JSON.stringify({ sourceInstanceId: 'hub-1', entries: [entry], responseOriginInstanceId: 'hub-1' })],
  });
  assert.deepEqual(
    calls[2].options.body,
    { sourceInstanceId: 'hub-1', entries: [entry], responseOriginInstanceId: 'hub-1' },
    'the ACK selector is forwarded verbatim',
  );

  // A refusal by Memda itself (the storage entrypoint validated the selector) is passed through
  // unchanged: the front never invents a different status or a different error name.
  installMemda(() => ({ status: 400, json: { ok: false, error: 'invalid_origin_selector' } }));
  const refused = await invoke('GET', '/api/sync/brain/v2/vector?scope=local-origin');
  assert.equal(refused.status, 400, refused.raw);
  assert.deepEqual(refused.body, { ok: false, error: 'invalid_origin_selector' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname, '/api/memda/sync/v2/vector?scope=local-origin');
});

// ------------------------------------------------------------------------------------------------
// The CLAIM-bearing apply fence. A home claim is an OPAQUE brain home id
// validated raw and forwarded UNCHANGED; the AUTHORITY is the target's `memory-home` row compared with
// the AUTHENTICATED CTM source (req.ctmAuth.peerInstanceId) — a different namespace, never compared
// with the home id (an apply with no claim keeps today's non-claiming delta behavior).
const CTM_SOURCE = 'ctm-source-1';
const BRAIN_HOME = 'brain-home-1';
const memoryHome = (assignee) => () => ({ 'memory-home': assignee ? { name: 'memory-home', assigneeInstanceId: assignee, revision: 1, updatedAt: 1 } : null, 'fleet-updates': null });
const claim = (home, ctmAuth, responsibilities = memoryHome(CTM_SOURCE)) => {
  installMemda(() => ({ status: 200, json: { ok: true, applied: 1, skipped: 0, conflicts: 0 } }), { responsibilities });
  return invoke('POST', '/api/sync/brain/v2/apply', { chunks: [JSON.stringify({ sourceInstanceId: 'hub-1', entries: [] })], headers: { 'x-ctm-memory-sync-home': home }, ctmAuth });
};

test('an assigned source applies with a home claim whose CTM/brain ids differ — forwarded unchanged', async () => {
  const res = await claim(BRAIN_HOME, peerAuth(CTM_SOURCE));
  assert.equal(res.status, 200, res.raw);
  assert.deepEqual(calls[0].options.headers, { 'X-CTM-Memory-Sync-Home': BRAIN_HOME }, 'verbatim — the CTM assignee is never substituted for the brain home id');
});

test('a claim-bearing apply refuses an unassigned target, a foreign source or a malformed home before any body read or forward', async () => {
  const cases = [
    ['unassigned target', memoryHome(null), peerAuth(CTM_SOURCE), BRAIN_HOME, 409, 'coordinator_assignment_required'],
    ['foreign source', memoryHome(CTM_SOURCE), peerAuth('other-source'), BRAIN_HOME, 403, 'coordinator_mismatch'],
    ['owner loopback', memoryHome(CTM_SOURCE), { authenticated: true, isLoopback: true, source: 'local', owner: true }, BRAIN_HOME, 403, 'coordinator_mismatch'],
    ['unauthenticated caller', memoryHome(CTM_SOURCE), { authenticated: false, peerInstanceId: CTM_SOURCE }, BRAIN_HOME, 403, 'coordinator_mismatch'],
    ['empty home', memoryHome(CTM_SOURCE), peerAuth(CTM_SOURCE), '', 400, 'invalid_memory_home'],
    ['non-string home', memoryHome(CTM_SOURCE), peerAuth(CTM_SOURCE), ['a', 'b'], 400, 'invalid_memory_home'],
    ['over-long home', memoryHome(CTM_SOURCE), peerAuth(CTM_SOURCE), 'x'.repeat(161), 400, 'invalid_memory_home'],
    ['padded home', memoryHome(CTM_SOURCE), peerAuth(CTM_SOURCE), ` ${BRAIN_HOME} `, 400, 'invalid_memory_home'],
    ['trailing-space home', memoryHome(CTM_SOURCE), peerAuth(CTM_SOURCE), `${BRAIN_HOME} `, 400, 'invalid_memory_home'],
    ['blank home', memoryHome(CTM_SOURCE), peerAuth(CTM_SOURCE), '   ', 400, 'invalid_memory_home'],
  ];
  for (const [name, responsibilities, ctmAuth, home, status, code] of cases) {
    const res = await claim(home, ctmAuth, responsibilities);
    assert.equal(res.status, status, `${name}: ${res.raw}`);
    assert.equal(res.body.error, code, name);
    assert.equal(calls.length, 0, name);
    assert.equal(bodyReads, 0, `${name}: the authority/claim check runs before the body read`);
  }
  // A claim at the 160-char bound is a legal opaque identity: forwarded byte-for-byte, never sliced.
  const longest = 'h'.repeat(160);
  const ok = await claim(longest, peerAuth(CTM_SOURCE));
  assert.equal(ok.status, 200, ok.raw);
  assert.deepEqual(calls[0].options.headers, { 'X-CTM-Memory-Sync-Home': longest });

  // …and so is an opaque home with INTERNAL spaces: the Memda `parseMemoryHome` rule accepts any value
  // that equals its own trim(), so the CTM front forwards it unchanged rather than rejecting it.
  const inner = 'brain home 1';
  const spaced = await claim(inner, peerAuth(CTM_SOURCE));
  assert.equal(spaced.status, 200, spaced.raw);
  assert.deepEqual(calls[0].options.headers, { 'X-CTM-Memory-Sync-Home': inner }, 'byte-for-byte, never re-shaped');
});

// ------------------------------------------------------------------------------------------------
// The shared population-data
// RECEIVER front. Every route classifies BEFORE any body read / file write / Memda forward, and a
// CONFIGURED request is whole-page inspected and bound to its durable origin before the forward.
// The unconfigured (legacy) behaviour asserted above is untouched — these cases inject a receiver.

const { createDataReceiver } = require('../lib/population-data-receiver');
const { assignmentDigest: digestOf } = require('../lib/population-contract');
const { HEADER_SCOPE, HEADER_ASSIGNMENT } = require('../lib/population-data-policy');

const POP_POOL = 'pop-pool-1';
const POP_PRIMARY = 'hub-ctm-1';
const POP_STANDBY = 'standby-ctm-1';
const POP_LEAF = 'leaf-ctm-1';
const POP_ASSIGNMENT = { poolId: POP_POOL, authorityId: 'auth-1', revision: 7, coordinatorIds: [POP_PRIMARY, POP_STANDBY] };
const POP_DIGEST = digestOf(POP_ASSIGNMENT);
const SCOPE_H = HEADER_SCOPE.toLowerCase();
const ASSIGN_H = HEADER_ASSIGNMENT.toLowerCase();

/** A receiver wired with a cached context (this box = the assignment's primary) + recording binding. */
function installPopulationReceiver({ admitted = [POP_LEAF], acknowledged = [POP_PRIMARY], selfInstanceId = POP_PRIMARY, bindImpl, boundOrigin } = {}) {
  const bindCalls = [];
  const receiver = createDataReceiver({
    db: { hubRoleStoreMutate: async () => ({}) },
    configuration: () => ({ configured: true, revision: 7, assignment: { ...POP_ASSIGNMENT } }),
    poolId: () => POP_POOL,
    selfInstanceId: () => selfInstanceId,
    role: () => ({ configured: true, enabled: true, historyMode: 'existing', revision: 7, coordinatorIds: [POP_PRIMARY, POP_STANDBY] }),
    responsibilities: () => ({ 'memory-home': { name: 'memory-home', assigneeInstanceId: POP_PRIMARY, revision: 7 } }),
    runtime: () => ({
      isAdmittedPeer: (id) => admitted.includes(id),
      snapshot: () => ({ acknowledgedTargets: [...acknowledged] }),
    }),
    originBinding: {
      bindOrigin: async (args) => {
        bindCalls.push({ ...args });
        if (bindImpl) return bindImpl(args);
        return { binding: { ...args } };
      },
      readOrigin: async () => ({ binding: boundOrigin ? { poolId: POP_POOL, domain: 'brain', sourceInstanceId: POP_LEAF, originInstanceId: boundOrigin } : null }),
    },
  });
  return { receiver, bindCalls };
}

const popHeaders = (scope) => ({ [SCOPE_H]: scope, [ASSIGN_H]: POP_DIGEST });
const popPage = (origin, entries = []) => JSON.stringify({ sourceInstanceId: origin, responseOriginInstanceId: origin, entries });

test('a configured own-origin brain apply binds its origin ONCE and forwards with no home claim', async () => {
  const { receiver, bindCalls } = installPopulationReceiver();
  installMemda(() => ({ status: 200, json: { ok: true, applied: 1, skipped: 0 } }), { populationReceiver: receiver });
  const res = await invoke('POST', '/api/sync/brain/v2/apply', {
    chunks: [popPage(POP_LEAF, [{ origin: POP_LEAF }])],
    headers: popHeaders('own-origin'),
    ctmAuth: peerAuth(POP_LEAF),
  });
  assert.equal(res.status, 200, res.raw);
  assert.equal(bindCalls.length, 1, 'one constant binding for the whole page');
  assert.deepEqual(bindCalls[0], { ...bindCalls[0], poolId: POP_POOL, domain: 'brain', sourceInstanceId: POP_LEAF, originInstanceId: POP_LEAF });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.headers, undefined, 'the primary never claims a brain membership home on its own-origin upload');
});

test('a configured own-origin brain apply REFUSES any home-claim header, before the body read', async () => {
  const { receiver, bindCalls } = installPopulationReceiver();
  installMemda(() => ({ status: 200, json: { ok: true } }), { populationReceiver: receiver });
  const res = await invoke('POST', '/api/sync/brain/v2/apply', {
    chunks: [popPage(POP_LEAF, [])],
    headers: { ...popHeaders('own-origin'), 'x-ctm-memory-sync-home': POP_LEAF },
    ctmAuth: peerAuth(POP_LEAF),
  });
  assert.equal(res.status, 409, res.raw);
  assert.equal(res.body.error, 'population_home_claim_forbidden');
  assert.equal(calls.length, 0);
  assert.equal(bodyReads, 0, 'refused before the body read');
  assert.equal(bindCalls.length, 0);
});

test('a MIXED-origin configured page is refused as a WHOLE — zero forwards, zero bindings', async () => {
  const { receiver, bindCalls } = installPopulationReceiver();
  installMemda(() => ({ status: 200, json: { ok: true } }), { populationReceiver: receiver });
  const res = await invoke('POST', '/api/sync/brain/v2/apply', {
    chunks: [popPage(POP_LEAF, [{ origin: POP_LEAF }, { origin: 'foreign-1' }])],
    headers: popHeaders('own-origin'),
    ctmAuth: peerAuth(POP_LEAF),
  });
  assert.equal(res.status, 409, res.raw);
  assert.equal(res.body.error, 'population_origin_mismatch');
  assert.equal(calls.length, 0, 'nothing is filtered out and forwarded');
  assert.equal(bindCalls.length, 0);
});

test('a configured replica apply requires its home claim to be EXACTLY the page origin', async () => {
  // A replica is received by the assignment's STANDBY (a primary never replicates to itself).
  const { receiver } = installPopulationReceiver({ admitted: [], selfInstanceId: POP_STANDBY });
  installMemda(() => ({ status: 200, json: { ok: true, applied: 1 } }), {
    populationReceiver: receiver,
    responsibilities: memoryHome(POP_PRIMARY),
  });
  const mismatch = await invoke('POST', '/api/sync/brain/v2/apply', {
    chunks: [popPage(POP_PRIMARY, [])],
    headers: { ...popHeaders('replica'), 'x-ctm-memory-sync-home': 'other-home' },
    ctmAuth: peerAuth(POP_PRIMARY),
  });
  assert.equal(mismatch.status, 409, mismatch.raw);
  assert.equal(mismatch.body.error, 'population_home_claim_mismatch');
  assert.equal(calls.length, 0);
});

test('a configured brain VECTOR read demands the exact origin selector and never dials on a bulk one', async () => {
  const { receiver } = installPopulationReceiver();
  installMemda(() => ({ status: 200, json: { ok: true, instanceId: POP_PRIMARY, vector: {} } }), { populationReceiver: receiver });
  const bare = await invoke('GET', '/api/sync/brain/v2/vector', { headers: popHeaders('own-origin'), ctmAuth: peerAuth(POP_LEAF) });
  assert.equal(bare.status, 400, bare.raw);
  assert.equal(bare.body.error, 'population_read_selector_required');
  assert.equal(calls.length, 0, 'an untyped bulk dial never reaches Memda');

  const local = await invoke('GET', `/api/sync/brain/v2/vector?scope=local-origin&originInstanceId=${POP_LEAF}`, { headers: popHeaders('own-origin'), ctmAuth: peerAuth(POP_LEAF) });
  assert.equal(local.status, 400, local.raw);
  assert.equal(local.body.error, 'population_read_selector_required');
  assert.equal(calls.length, 0);
});

test('includeMembership=1 is forwarded verbatim; a duplicate or wrong value is 400 before the forward', async () => {
  const { receiver } = installPopulationReceiver();
  installMemda(() => ({ status: 200, json: { ok: true, instanceId: POP_PRIMARY, vector: {}, membership: { homeInstanceId: null, role: null } } }), { populationReceiver: receiver });
  const ok = await invoke('GET', `/api/sync/brain/v2/vector?includeMembership=1&originInstanceId=${POP_LEAF}`, { headers: popHeaders('own-origin'), ctmAuth: peerAuth(POP_LEAF) });
  assert.equal(ok.status, 200, ok.raw);
  // The selector keys are emitted in their own fixed order, then the optional membership flag.
  assert.equal(calls[0].pathname, `/api/memda/sync/v2/vector?originInstanceId=${POP_LEAF}&includeMembership=1`);

  const wrong = await invoke('GET', `/api/sync/brain/v2/vector?originInstanceId=${POP_LEAF}&includeMembership=0`, { headers: popHeaders('own-origin'), ctmAuth: peerAuth(POP_LEAF) });
  assert.equal(wrong.status, 400, wrong.raw);
  assert.equal(wrong.body.error, 'invalid_origin_selector');
  const dup = await invoke('GET', `/api/sync/brain/v2/vector?originInstanceId=${POP_LEAF}&includeMembership=1&includeMembership=1`, { headers: popHeaders('own-origin'), ctmAuth: peerAuth(POP_LEAF) });
  assert.equal(dup.status, 400, dup.raw);
  assert.equal(dup.body.error, 'invalid_origin_selector');
  assert.equal(calls.length, 1, 'neither malformed dial reached Memda');
});

test('a configured REPLICA read is the ONE full-vector standby read and carries no per-origin selector', async () => {
  const { receiver } = installPopulationReceiver({ admitted: [], selfInstanceId: POP_STANDBY });
  installMemda(() => ({ status: 200, json: { ok: true, instanceId: POP_PRIMARY, vector: { [POP_PRIMARY]: 3 } } }), { populationReceiver: receiver });
  const full = await invoke('GET', '/api/sync/brain/v2/vector', { headers: popHeaders('replica'), ctmAuth: peerAuth(POP_PRIMARY) });
  assert.equal(full.status, 200, full.raw);
  assert.equal(calls[0].pathname, '/api/memda/sync/v2/vector');

  const widened = await invoke('GET', `/api/sync/brain/v2/vector?originInstanceId=${POP_PRIMARY}`, { headers: popHeaders('replica'), ctmAuth: peerAuth(POP_PRIMARY) });
  assert.equal(widened.status, 400, widened.raw);
  assert.equal(widened.body.error, 'population_read_selector_required');
  assert.equal(calls.length, 1, 'the widened dial never reached Memda');
});

test('the snapshot JOIN family is replica-only — a configured own-origin join is refused BEFORE the body read', async () => {
  const { receiver } = installPopulationReceiver();
  installMemda(() => ({ status: 200, json: { ok: true } }), { populationReceiver: receiver });
  const chunk = await invoke('POST', '/api/sync/brain/v2/join/chunk', {
    chunks: [JSON.stringify({ joinId: 'j1', index: 0, total: 1, chunkBytes: 0, fileBytes: 0, fileSha256: 'a'.repeat(64), dataBase64: '' })],
    headers: popHeaders('own-origin'),
    ctmAuth: peerAuth(POP_LEAF),
  });
  assert.equal(chunk.status, 409, chunk.raw);
  assert.equal(chunk.body.error, 'population_join_direction_refused');
  assert.equal(bodyReads, 0, 'refused before any body read');
  assert.equal(calls.length, 0);

  const status = await invoke('GET', '/api/sync/brain/v2/join/status', { headers: popHeaders('own-origin'), ctmAuth: peerAuth(POP_LEAF) });
  assert.equal(status.status, 409, status.raw);
  assert.equal(calls.length, 0);
});

test('an unconfigured receiver leaves every legacy route byte-for-byte as before', async () => {
  // No receiver injected at all: the module singleton is UNWIRED in this process ⇒ legacy.
  installMemda(() => ({ status: 200, json: { ok: true, applied: 2, skipped: 0 } }));
  const res = await invoke('POST', '/api/sync/brain/v2/apply', {
    chunks: [JSON.stringify({ sourceInstanceId: 'hub-1', entries: [] })],
    ctmAuth: peerAuth(POP_LEAF),
  });
  assert.equal(res.status, 200, res.raw);
  assert.equal(calls.length, 1);
});

// ------------------------------------------------------------------------------------------------
// A CONFIGURED changes read is guarded like the vector read
// (exact single origin, no `scope`, single-key `since`, durable-binding compare + current re-check),
// and a REPLICA apply notes the producer ONLY after an actual 2xx ok:true owner success.

const populationData = require('../lib/population-data');

function installProducer(runtimeSnapshot) {
  populationData.configure({ runtime: () => ({ snapshot: () => ({ ...runtimeSnapshot }) }) });
  return populationData;
}

test('a configured CHANGES read takes its selector from the BODY only', async () => {
  const { receiver } = installPopulationReceiver();
  installMemda(() => ({ status: 200, json: { ok: true, entries: [], more: false } }), { populationReceiver: receiver });
  const post = (url, body, scope = 'own-origin') => invoke('POST', url, {
    chunks: [JSON.stringify(body)],
    headers: popHeaders(scope),
    ctmAuth: peerAuth(POP_LEAF),
  });

  // (a) No selector at all: the untyped/old full feed is refused before the forward.
  const noOrigin = await post('/api/sync/brain/v2/changes', { since: {}, limit: 10 });
  assert.equal(noOrigin.status, 400, noOrigin.raw);
  assert.equal(noOrigin.body.error, 'population_read_selector_required');
  assert.equal(calls.length, 0);

  // (b) BLOCKER: a QUERY-only origin must NOT authorize a body it is not in — the owner would run the
  // full/wrong feed. The query selector is refused outright, before the body read and the forward.
  const readsBefore = bodyReads;
  const queryOnly = await post(`/api/sync/brain/v2/changes?originInstanceId=${POP_LEAF}`, { since: {}, limit: 10 });
  assert.equal(queryOnly.status, 400, queryOnly.raw);
  assert.equal(queryOnly.body.error, 'population_read_selector_required');
  assert.equal(calls.length, 0, 'a query-only origin never reached Memda');
  assert.equal(bodyReads, readsBefore, 'the query selector is refused before the body read');

  // (c) Contradictory query/body: still refused (the query selector is presence-rejected).
  const contradictory = await post(`/api/sync/brain/v2/changes?originInstanceId=other-1`, { originInstanceId: POP_LEAF, since: { [POP_LEAF]: 1 }, limit: 10 });
  assert.equal(contradictory.status, 400, contradictory.raw);
  assert.equal(calls.length, 0);

  // (d) A query `scope` is refused too.
  const scoped = await post(`/api/sync/brain/v2/changes?scope=local-origin`, { originInstanceId: POP_LEAF, since: {}, limit: 10 });
  assert.equal(scoped.status, 400, scoped.raw);
  assert.equal(calls.length, 0);

  // (e) A body `scope` is refused (own-origin speaks one typed contract and no untyped selector).
  const bodyScope = await post('/api/sync/brain/v2/changes', { originInstanceId: POP_LEAF, scope: 'local-origin', since: {}, limit: 10 });
  assert.equal(bodyScope.status, 400, bodyScope.raw);
  assert.equal(calls.length, 0);

  // (f) A roster-shaped `since` map is refused before the forward.
  const rosterSince = await post('/api/sync/brain/v2/changes', { originInstanceId: POP_LEAF, since: { [POP_LEAF]: 3, 'other-1': 9 }, limit: 10 });
  assert.equal(rosterSince.status, 400, rosterSince.raw);
  assert.equal(calls.length, 0, 'a multi-origin since map is refused before the forward');

  // (g) The EXACT accepted body — one origin, single-key `since` — is what the owner receives.
  const ok = await post('/api/sync/brain/v2/changes', { originInstanceId: POP_LEAF, since: { [POP_LEAF]: 3 }, limit: 10 });
  assert.equal(ok.status, 200, ok.raw);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].options.body, { originInstanceId: POP_LEAF, since: { [POP_LEAF]: 3 }, limit: 10 });
});

test('an own-origin body origin that contradicts the durable binding is refused', async () => {
  const { receiver } = installPopulationReceiver({ boundOrigin: 'other-1' });
  installMemda(() => ({ status: 200, json: { ok: true, entries: [], more: false } }), { populationReceiver: receiver });
  const res = await invoke('POST', '/api/sync/brain/v2/changes', {
    chunks: [JSON.stringify({ originInstanceId: POP_LEAF, since: { [POP_LEAF]: 1 }, limit: 10 })],
    headers: popHeaders('own-origin'),
    ctmAuth: peerAuth(POP_LEAF),
  });
  assert.equal(res.status, 409, res.raw);
  assert.equal(res.body.error, 'population_origin_mismatch');
  assert.equal(calls.length, 0, 'a wrong-origin read never reached Memda');
});

test('a configured REPLICA changes read is the permitted full page (no selector)', async () => {
  const { receiver } = installPopulationReceiver({ admitted: [], selfInstanceId: POP_STANDBY });
  installMemda(() => ({ status: 200, json: { ok: true, entries: [], more: false } }), { populationReceiver: receiver });
  const full = await invoke('POST', '/api/sync/brain/v2/changes', {
    chunks: [JSON.stringify({ since: {}, limit: 500 })],
    headers: popHeaders('replica'),
    ctmAuth: peerAuth(POP_PRIMARY),
  });
  assert.equal(full.status, 200, full.raw);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname, '/api/memda/sync/v2/changes');

  const smuggled = await invoke('POST', '/api/sync/brain/v2/changes', {
    chunks: [JSON.stringify({ originInstanceId: POP_PRIMARY, since: {}, limit: 500 })],
    headers: popHeaders('replica'),
    ctmAuth: peerAuth(POP_PRIMARY),
  });
  assert.equal(smuggled.status, 400, smuggled.raw);
  assert.equal(calls.length, 1, 'a replica read carries no per-origin selector');
});

test('a replica apply notes the producer ONLY after a 2xx ok:true owner success', async () => {
  const { receiver } = installPopulationReceiver({ admitted: [], selfInstanceId: POP_STANDBY });
  const producer = installProducer({ configured: true, assignmentDigest: POP_DIGEST, roots: [POP_PRIMARY, POP_STANDBY], self: POP_STANDBY });

  // (a) A refusal from the local owner (409) must NOT note anything.
  installMemda(() => ({ status: 409, json: { ok: false, error: 'clock_seed_pending' } }), { populationReceiver: receiver });
  const refused = await invoke('POST', '/api/sync/brain/v2/apply', {
    chunks: [JSON.stringify({ sourceInstanceId: POP_PRIMARY, entries: [], populationMore: false })],
    headers: popHeaders('replica'),
    ctmAuth: peerAuth(POP_PRIMARY),
  });
  assert.equal(refused.status, 409, refused.raw);
  assert.equal(producer.snapshot().replication.brain.complete, false, 'a refused apply is never readiness');

  // (b) A 2xx success with the explicit `populationMore:false` marker IS complete.
  installMemda(() => ({ status: 200, json: { ok: true, applied: 1, skipped: 0 } }), { populationReceiver: receiver });
  const applied = await invoke('POST', '/api/sync/brain/v2/apply', {
    chunks: [JSON.stringify({ sourceInstanceId: POP_PRIMARY, entries: [], populationMore: false })],
    headers: popHeaders('replica'),
    ctmAuth: peerAuth(POP_PRIMARY),
  });
  assert.equal(applied.status, 200, applied.raw);
  assert.equal(producer.snapshot().replication.brain.complete, true);

  // (c) A 2xx success with NO marker (already caught up is signalled by the mark) is NOT complete.
  producer.configure({ runtime: () => ({ snapshot: () => ({ configured: true, assignmentDigest: POP_DIGEST }) }) });
  const markerless = await invoke('POST', '/api/sync/brain/v2/apply', {
    chunks: [JSON.stringify({ sourceInstanceId: POP_PRIMARY, entries: [] })],
    headers: popHeaders('replica'),
    ctmAuth: peerAuth(POP_PRIMARY),
  });
  assert.equal(markerless.status, 200, markerless.raw);
  assert.equal(producer.snapshot().replication.brain.complete, false, 'an ACK alone is not readiness');
});
