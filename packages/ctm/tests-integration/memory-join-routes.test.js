'use strict';

// The member CTM's JOIN
// front routes (lib/api/memory-sync-routes.js). The chunk and transfer routes do real file I/O in
// the injected data dir; import/status are verbatim proxies to the LOCAL Memda. The over-cap
// assertion runs against server.js's REAL body reader.
//
// Everything is written under a temp dir, never in-tree.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const { dispatchApi } = require('../lib/api-router');
const memorySyncApi = require('../lib/api/memory-sync-routes');
const { getHttpAuthRule } = require('../lib/auth-rules');
const { extractFunctionSource } = require('../tests/helpers/source-slice.js');

const SERVER_SOURCE = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const readerContext = { Buffer };
vm.runInNewContext(
  `${extractFunctionSource(SERVER_SOURCE, 'readJsonRequestBody', { kind: 'function' }).text}\nthis.readJsonRequestBody = readJsonRequestBody;`,
  readerContext,
);
const rawReader = readerContext.readJsonRequestBody;
assert.equal(typeof rawReader, 'function', 'server.js readJsonRequestBody was extracted');
const realReadJsonRequestBody = async (req, options) => JSON.parse(JSON.stringify(await rawReader(req, options)));

const CHUNK_BYTES = 4 * 1024 * 1024;
const JOIN_ID = 'join-ctm-1';

let testDir = null;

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
  const res = { status: null, body: null, raw: '', ended: false, headers: {} };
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

// The build brand every dial carries unless a test overrides it (or passes brand: null to
// send no header at all).
const BRAND = require('@memda/shared/storage-brand').STORAGE_BRAND;
const BRAND_HEADER = require('@memda/shared/storage-brand').STORAGE_BRAND_HEADER.toLowerCase();

let calls = [];
let bodyReads = 0; // Bodies actually read — the fence must refuse BEFORE the read.
function installMemda(responder, dataDir, deps = {}) {
  calls = [];
  bodyReads = 0;
  memorySyncApi.configure({
    dataDir,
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
    // The target is assigned to the authenticated source the existing fixtures present.
    responsibilities: memoryHome(JOIN_SOURCE),
    ...deps,
  });
}

memorySyncApi.register();

async function invoke(method, url, { chunks = [], headers = {}, brand = BRAND, ctmAuth = peerAuth(JOIN_SOURCE) } = {}) {
  const allHeaders = brand === null ? { ...headers } : { [BRAND_HEADER]: brand, ...headers };
  const res = makeRes();
  const req = makeReq({ method, chunks, headers: allHeaders });
  if (ctmAuth) req.ctmAuth = ctmAuth;
  const handled = await dispatchApi(req, res, new URL(url, 'http://127.0.0.1'));
  assert.equal(handled, true, `${method} ${url} is registered`);
  return res;
}

// The member's assigned memory home and the authenticated CTM source every pool caller carries
// (lib/auth-context.js, source `machine-pool`) — deliberately the same id, as production pairs them.
const JOIN_SOURCE = 'member-ctm-1';
const peerAuth = (peerInstanceId) => ({ authenticated: true, source: 'machine-pool', peerInstanceId, scopes: new Set(['sync', 'peer-control']) });
const memoryHome = (assignee) => () => ({ 'memory-home': assignee ? { name: 'memory-home', assigneeInstanceId: assignee, revision: 1, updatedAt: 1 } : null, 'fleet-updates': null });

function inboxFiles(dataDir = testDir, joinId = JOIN_ID) {
  const dir = path.join(dataDir, 'sync-inbox');
  return {
    dir,
    part: path.join(dir, `join-${joinId}.part`),
    sidecar: path.join(dir, `join-${joinId}.part.json`),
    final: path.join(dir, `join-${joinId}.db`),
  };
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// A file whose chunk 0 fills CHUNK_BYTES and chunk 1 is a short tail.
const tail = Buffer.from('tail-bytes-16b!!', 'utf8');
const fileBytes = CHUNK_BYTES + tail.length;
const head = crypto.randomBytes(CHUNK_BYTES);
const fileSha = sha256Hex(Buffer.concat([head, tail]));

function chunkBody(index) {
  const data = index === 0 ? head : tail;
  return JSON.stringify({
    joinId: JOIN_ID, index, total: 2, chunkBytes: data.length, fileBytes, fileSha256: fileSha, dataBase64: data.toString('base64'),
  });
}

test.before(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memory-join-routes-'));
  fs.mkdirSync(path.join(testDir, 'sync-inbox'), { recursive: true, mode: 0o700 });
});

test.after(() => {
  if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
});

test('a bad joinId is refused with 400 before any file work', async () => {
  installMemda(() => ({ status: 200, json: { ok: true } }), path.join(testDir, 'r1'));
  for (const joinId of ['', 'has/slash', 'x'.repeat(201), 'bad id']) {
    const res = await invoke('POST', '/api/sync/brain/v2/join/chunk', {
      chunks: [JSON.stringify({ joinId, index: 0, total: 1, chunkBytes: 1, fileBytes: 1, fileSha256: sha256Hex(Buffer.from('x')), dataBase64: Buffer.from('x').toString('base64') })],
    });
    assert.equal(res.status, 400, `joinId ${JSON.stringify(joinId)}`);
    assert.equal(res.body.error, 'invalid_join_id');
  }
  assert.equal(fs.existsSync(path.join(testDir, 'r1', 'sync-inbox')), false, 'nothing was created');
});

test('an index outside [0,total) is refused with 400', async () => {
  installMemda(() => ({ status: 200, json: { ok: true } }), path.join(testDir, 'r2'));
  const base = { joinId: JOIN_ID, total: 2, chunkBytes: 1, fileBytes: 2, fileSha256: sha256Hex(Buffer.from('ab')), dataBase64: Buffer.from('a').toString('base64') };
  for (const index of [-1, 2, 5, 1.5, 'x']) {
    const res = await invoke('POST', '/api/sync/brain/v2/join/chunk', { chunks: [JSON.stringify({ ...base, index })] });
    assert.equal(res.status, 400, `index ${index}`);
    assert.equal(res.body.error, 'index_out_of_range');
  }
});

test('an over-cap body is refused with 413 before any forward or file write', async () => {
  installMemda(() => ({ status: 200, json: { ok: true } }), path.join(testDir, 'r3'));
  const huge = `{"pad":"${'x'.repeat(8 * 1024 * 1024 + 64)}"}`;
  const res = await invoke('POST', '/api/sync/brain/v2/join/chunk', { chunks: [huge] });
  assert.equal(res.status, 413);
  assert.deepEqual(res.body, { ok: false, error: 'payload_too_large' });
  assert.equal(calls.length, 0, 'nothing was forwarded to Memda');
  assert.equal(fs.existsSync(path.join(testDir, 'r3', 'sync-inbox')), false, 'nothing was written');
});

test('a chunk beyond the declared file length is refused with 400', async () => {
  installMemda(() => ({ status: 200, json: { ok: true } }), path.join(testDir, 'r4'));
  const res = await invoke('POST', '/api/sync/brain/v2/join/chunk', {
    chunks: [JSON.stringify({ joinId: JOIN_ID, index: 1, total: 2, chunkBytes: 8, fileBytes: 4, fileSha256: sha256Hex(Buffer.alloc(4)), dataBase64: Buffer.alloc(8).toString('base64') })],
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'chunk_out_of_file');
});

test('the sidecar tracks received[] and re-sending an index is idempotent', async () => {
  const dataDir = path.join(testDir, 'r5');
  installMemda(() => ({ status: 200, json: { ok: true } }), dataDir);
  const files = inboxFiles(dataDir);

  const first = await invoke('POST', '/api/sync/brain/v2/join/chunk', { chunks: [chunkBody(0)] });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { ok: true, received: 0, complete: false });
  const sidecar1 = JSON.parse(fs.readFileSync(files.sidecar, 'utf8'));
  assert.deepEqual(sidecar1, { total: 2, fileBytes, fileSha256: fileSha, received: [0] });
  assert.equal(fs.statSync(files.part).size, CHUNK_BYTES);

  // Re-send index 0: same answer, same received[], same byte count.
  const again = await invoke('POST', '/api/sync/brain/v2/join/chunk', { chunks: [chunkBody(0)] });
  assert.deepEqual(again.body, { ok: true, received: 0, complete: false });
  assert.deepEqual(JSON.parse(fs.readFileSync(files.sidecar, 'utf8')).received, [0]);
  assert.equal(fs.statSync(files.part).size, CHUNK_BYTES);

  // The tail completes the file: sha256 matches, the .part is renamed, the sidecar is gone.
  const last = await invoke('POST', '/api/sync/brain/v2/join/chunk', { chunks: [chunkBody(1)] });
  assert.equal(last.status, 200);
  assert.equal(last.body.ok, true);
  assert.equal(last.body.complete, true);
  assert.equal(last.body.path, files.final);
  assert.equal(fs.readFileSync(files.final).length, fileBytes);
  assert.equal(sha256Hex(fs.readFileSync(files.final)), fileSha);
  assert.equal(fs.existsSync(files.part), false);
  assert.equal(fs.existsSync(files.sidecar), false);
});

test('a whole-file sha256 mismatch answers 422 and deletes both files', async () => {
  const dataDir = path.join(testDir, 'r6');
  installMemda(() => ({ status: 200, json: { ok: true } }), dataDir);
  const files = inboxFiles(dataDir);
  const bad = JSON.parse(chunkBody(0));
  bad.total = 1;
  bad.fileSha256 = sha256Hex(Buffer.from('not-the-file'));
  const res = await invoke('POST', '/api/sync/brain/v2/join/chunk', { chunks: [JSON.stringify(bad)] });
  assert.equal(res.status, 422);
  assert.deepEqual(res.body, { ok: false, error: 'sha256_mismatch' });
  assert.equal(fs.existsSync(files.part), false);
  assert.equal(fs.existsSync(files.sidecar), false);
});

test('insufficient free space answers 507', async () => {
  const dataDir = path.join(testDir, 'r7');
  calls = [];
  bodyReads = 0;
  memorySyncApi.configure({
    dataDir,
    statfs: () => ({ bavail: 1, bsize: 1 }),
    readJsonRequestBody: async (req, options) => { bodyReads += 1; return realReadJsonRequestBody(req, options); },
    sendJsonResponse: (res, status, payload) => {
      const body = JSON.stringify(payload || {});
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    },
    memdaClient: { requestJson: async () => ({ status: 200, json: { ok: true } }) },
    // The caller is the assigned home (the free-space path is reached only after the fence).
    responsibilities: memoryHome(JOIN_SOURCE),
  });
  const res = await invoke('POST', '/api/sync/brain/v2/join/chunk', { chunks: [chunkBody(0)] });
  assert.equal(res.status, 507);
  assert.deepEqual(res.body, { ok: false, error: 'insufficient_storage' });
  assert.equal(fs.existsSync(inboxFiles(dataDir).part), false, 'nothing was written');
});

test('GET transfer reports the shape the hub resumes from', async () => {
  const dataDir = path.join(testDir, 'r8');
  installMemda(() => ({ status: 200, json: { ok: true } }), dataDir);

  const empty = await invoke('GET', `/api/sync/brain/v2/join/transfer?joinId=${JOIN_ID}`);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { ok: true, joinId: JOIN_ID, total: 0, received: [], complete: false, path: null });

  await invoke('POST', '/api/sync/brain/v2/join/chunk', { chunks: [chunkBody(0)] });
  const partial = await invoke('GET', `/api/sync/brain/v2/join/transfer?joinId=${JOIN_ID}`);
  assert.deepEqual(partial.body, { ok: true, joinId: JOIN_ID, total: 2, received: [0], complete: false, path: null });

  const bad = await invoke('GET', '/api/sync/brain/v2/join/transfer?joinId=bad%20id');
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'invalid_join_id');
});

test('POST join/import forwards the body verbatim and returns Memda status + body', async () => {
  installMemda(() => ({ status: 202, json: { ok: true, state: 'importing' } }), path.join(testDir, 'r9'));
  const payload = { joinId: JOIN_ID, path: '/member/sync-inbox/join-x.db', sha256: fileSha, homeInstanceId: 'hub-inst' };
  const res = await invoke('POST', '/api/sync/brain/v2/join/import', { chunks: [JSON.stringify(payload)] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname, '/api/memda/sync/v2/join/import');
  assert.equal(calls[0].options.method, 'POST');
  assert.deepEqual(calls[0].options.body, payload);
  assert.equal(res.status, 202);
  assert.deepEqual(res.body, { ok: true, state: 'importing' });
});

test('GET join/status forwards verbatim, including a member 409/400', async () => {
  installMemda(() => ({ status: 200, json: { ok: true, joinId: JOIN_ID, state: 'done', table: 'memories', imported: 12, rekeyed: 1, error: null } }), path.join(testDir, 'r10'));
  const res = await invoke('GET', '/api/sync/brain/v2/join/status');
  assert.equal(calls[0].pathname, '/api/memda/sync/v2/join/status');
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(res.status, 200);
  assert.equal(res.body.state, 'done');

  installMemda(() => ({ status: 409, json: { ok: false, error: 'join_in_progress' } }), path.join(testDir, 'r10'));
  const busy = await invoke('POST', '/api/sync/brain/v2/join/import', { chunks: [JSON.stringify({ joinId: JOIN_ID, path: 'p', sha256: fileSha, homeInstanceId: 'hub-inst' })] });
  assert.equal(busy.status, 409);
  assert.deepEqual(busy.body, { ok: false, error: 'join_in_progress' });
});

test('an unreachable local Memda answers 503 memda_unreachable on both join proxies', async () => {
  installMemda(() => { throw new Error('ECONNREFUSED'); }, path.join(testDir, 'r11'));
  for (const [method, url] of [['GET', '/api/sync/brain/v2/join/status'], ['POST', '/api/sync/brain/v2/join/import']]) {
    const res = await invoke(method, url, method === 'POST' ? { chunks: [JSON.stringify({ joinId: JOIN_ID })] } : {});
    assert.equal(res.status, 503, `${method} ${url}`);
    assert.deepEqual(res.body, { ok: false, error: 'memda_unreachable' });
  }
});

// ------------------------------------------------------------------------------------------------
// The brand handshake on the four
// JOIN routes runs before any body read, file write or Memda forward.

const JOIN_ROUTES = [
  ['POST', '/api/sync/brain/v2/join/chunk', [JSON.stringify({ joinId: JOIN_ID, index: 0, total: 1, chunkBytes: 1, fileBytes: 1, fileSha256: 'a'.repeat(64), dataBase64: 'eA==' })]],
  ['GET', `/api/sync/brain/v2/join/transfer?joinId=${JOIN_ID}`],
  ['POST', '/api/sync/brain/v2/join/import', [JSON.stringify({ joinId: JOIN_ID, path: 'p', sha256: fileSha, homeInstanceId: 'hub-inst' })]],
  ['GET', '/api/sync/brain/v2/join/status'],
];

test('every join route refuses a missing or foreign brand with 409 before any file or forward', async () => {
  for (const brand of [null, 'other-brand']) {
    for (const [index, [method, url, chunks]] of JOIN_ROUTES.entries()) {
      const dataDir = path.join(testDir, `brand-${brand || 'none'}-${index}`);
      installMemda(() => ({ status: 200, json: { ok: true } }), dataDir, {
        statfs: () => ({ bavail: 1, bsize: 1 }), // any file write would be a 507, so a 409 proves none happened
      });
      const res = await invoke(method, url, { chunks, brand });
      assert.equal(res.status, 409, `${brand} ${method} ${url}: ${res.raw}`);
      assert.deepEqual(res.body, { ok: false, error: 'storage_brand_mismatch', mine: BRAND, theirs: brand }, `${brand} ${method} ${url}`);
      assert.equal(res.headers[BRAND_HEADER], BRAND, `${brand} ${method} ${url} stamps its brand`);
      assert.equal(calls.length, 0, `${brand} ${method} ${url} reached no Memda`);
      assert.equal(fs.existsSync(path.join(dataDir, 'sync-inbox')), false, `${brand} ${method} ${url} wrote no file`);
    }
  }
});

test('a matching brand still serves the join routes and the response carries the brand header', async () => {
  const dataDir = path.join(testDir, 'brand-match');
  installMemda(() => ({ status: 200, json: { ok: true } }), dataDir);
  const res = await invoke('GET', `/api/sync/brain/v2/join/transfer?joinId=${JOIN_ID}`);
  assert.equal(res.status, 200, res.raw);
  assert.equal(res.headers[BRAND_HEADER], BRAND);
});

test('the four join routes are sync-scope rows (the pool bearer carries sync), not peerControl rows', () => {
  const rows = [
    ['POST', '/api/sync/brain/v2/join/chunk', true],
    ['GET', '/api/sync/brain/v2/join/transfer', false],
    ['POST', '/api/sync/brain/v2/join/import', true],
    ['GET', '/api/sync/brain/v2/join/status', false],
  ];
  for (const [method, pathname, mutation] of rows) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} has a rule`);
    assert.ok(!rule.peerControl, `${method} ${pathname} needs no peerControl flag: sync scope authorizes the hub`);
    assert.equal(rule.scope, 'sync', `${method} ${pathname} scope`);
    assert.equal(rule.mutation, mutation, `${method} ${pathname} mutation`);
    assert.equal(rule.stepUp, 'never', `${method} ${pathname} stepUp`);
  }
});

// ------------------------------------------------------------------------------------------------
// The JOIN WRITES (chunk, import) require the target's assigned `memory-home` to be
// the AUTHENTICATED source, BEFORE any body read, file write or forward — a chunk carries no home
// header at all; transfer/status are reads and keep their current behavior.
const unassigned = () => ({ 'memory-home': null, 'fleet-updates': null });

test('join writes refuse an unassigned target 409 and a foreign source 403 before body read or file I/O', async () => {
  const cases = [
    ['unassigned target', unassigned, peerAuth(JOIN_SOURCE), 409, 'coordinator_assignment_required'],
    ['foreign source', memoryHome(JOIN_SOURCE), peerAuth('other-source'), 403, 'coordinator_mismatch'],
    ['owner loopback', memoryHome(JOIN_SOURCE), { authenticated: true, isLoopback: true, source: 'local', owner: true }, 403, 'coordinator_mismatch'],
  ];
  for (const [name, responsibilities, ctmAuth, status, code] of cases) {
    for (const url of ['/api/sync/brain/v2/join/chunk', '/api/sync/brain/v2/join/import']) {
      const dataDir = path.join(testDir, 'brand-gate');
      installMemda(() => ({ status: 200, json: { ok: true } }), dataDir, { responsibilities });
      const chunks = [url.endsWith('chunk') ? chunkBody(0) : JSON.stringify({ joinId: JOIN_ID, path: 'p' })];
      const res = await invoke('POST', url, { chunks, ctmAuth });
      assert.equal(res.status, status, `${name} ${url}: ${res.raw}`);
      assert.equal(res.body.error, code, `${name} ${url}`);
      assert.equal(calls.length, 0, `${name} ${url}: reached no Memda`);
      assert.equal(bodyReads, 0, `${name} ${url}: read no body`);
      assert.equal(fs.existsSync(path.join(dataDir, 'sync-inbox')), false, `${name} ${url}: wrote no file`);
    }
  }
});

test('the join TRANSFER/STATUS reads keep their current behavior with no assignment at all', async () => {
  const dataDir = path.join(testDir, 'join-reads');
  installMemda(() => ({ status: 200, json: { ok: true, state: 'done' } }), dataDir, { responsibilities: unassigned });
  const transfer = await invoke('GET', `/api/sync/brain/v2/join/transfer?joinId=${JOIN_ID}`, { ctmAuth: null });
  assert.equal(transfer.status, 200, transfer.raw);
  const status = await invoke('GET', '/api/sync/brain/v2/join/status', { ctmAuth: null });
  assert.equal(status.status, 200, status.raw);
  assert.equal(calls.length, 1, 'only the status proxy dialled Memda');
});
