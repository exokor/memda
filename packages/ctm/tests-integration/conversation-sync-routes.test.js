'use strict';

// The MEMBER front
// routes for transcription history (lib/api/conversation-sync-routes.js). Unlike the brain/v2 family
// in tests-integration/memory-sync-routes.test.js these three are NOT proxies: the hub speaks to a
// member's CTM directly, so the assertions are against CTM's own store (an in-memory fixture) rather
// than a Memda stub. Pinned here: the response shapes, the 8 MiB 413, the missing-source 400, and
// the three auth rows (scope `sync`, no step-up, and — the notable point — NOT peerControl).

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Database = require('better-sqlite3');
const crypto = require('node:crypto');

const { dispatchApi } = require('../lib/api-router');
const conversationSyncApi = require('../lib/api/conversation-sync-routes');
const { getHttpAuthRule } = require('../lib/auth-rules');
const { extractFunctionSource } = require('../tests/helpers/source-slice.js');

const store = require('../lib/conversation-store-v2');
const sync = require('../lib/conversation-sync');
// The GENUINE custody fixture — a real owner journal row, a real sealed window committed
// through the store's own writer, the real feed and the real stored-document readers. It is the same
// helper the two-DB replica contracts are registered from (tests-integration/conversation-sync.test.js),
// reused here so the configured-path case proves what the RECEIVER actually stored, not merely which
// arguments this route happened to forward.
const replicaFixture = require('./helpers/conversation-replica-custody-contracts');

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

function makeStore(instanceId) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE instance_identity (instance_id TEXT PRIMARY KEY, created_at TEXT, host_fingerprint TEXT, source TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
    CREATE TABLE conversation_projection_deletes_v2 (
      delete_id     INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id    TEXT NOT NULL,
      stable_key    TEXT,
      deleted_at_ms INTEGER NOT NULL,
      published_at_ms INTEGER
    ) STRICT;
  `);
  db.prepare('INSERT INTO instance_identity(instance_id, created_at, host_fingerprint, source) VALUES (?,?,?,?)')
    .run(instanceId, new Date().toISOString(), 'fp', 'test');
  store.ensureConversationStoreV2(db);
  return db;
}

function item({ sessionId, turnId, positionKey, text }) {
  const stableKey = crypto.createHash('sha256')
    .update(JSON.stringify([sessionId, turnId, positionKey, 'user_prompt', text])).digest('hex');
  return {
    stableKey, sessionId, turnId, kind: 'user_prompt', text, provenance: 'human', provider: 'claude',
    model: null, createdAtMs: 1_700_000_000_000, positionKey,
  };
}

let db = null;

// The routes no longer touch a
// handle — every handler awaits ONE owner action through the injected `runMutation`. Production
// injects server.js's `_runCtmDbWorkerOp('runDbMutation', …)`; this in-process file injects the
// same owner functions db.js's DB_OWNER_MUTATION_ACTIONS entries call, on its `:memory:` store.
const OWNER_ACTIONS = {
  conversationSyncVector: (store, opts) => sync.ownerVector(store, opts),
  conversationSyncChanges: (store, opts) => sync.ownerChanges(store, opts),
  conversationSyncApply: (store, opts) => sync.ownerApply(store, opts),
};

function ownerRunMutation(action, args) {
  const owner = OWNER_ACTIONS[action];
  assert.ok(owner, `unexpected owner action ${action}`);
  OWNER_CALLS.push({ action, args });
  return owner(db, args[0]);
}

// Every owner action this file dispatches, so a test can assert what crossed the seam
// (and, for a refusal, that NOTHING did).
let OWNER_CALLS = [];

function installStore(instanceId = 'box-1') {
  db = makeStore(instanceId);
  OWNER_CALLS = [];
  conversationSyncApi.configure({
    dbModule: { getDb: () => db, getSetting: brandSetting },
    readJsonRequestBody: realReadJsonRequestBody,
    sendJsonResponse: (res, status, payload) => {
      const body = JSON.stringify(payload || {});
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    },
    runMutation: ownerRunMutation,
  });
  return db;
}

/** No `runMutation`: the feed has no owner seam at all. */
function installStoreWithoutOwner(instanceId = 'box-1') {
  db = makeStore(instanceId);
  OWNER_CALLS = [];
  conversationSyncApi.configure({
    dbModule: { getDb: () => db },
    readJsonRequestBody: realReadJsonRequestBody,
    sendJsonResponse: (res, status, payload) => {
      const body = JSON.stringify(payload || {});
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    },
  });
  return db;
}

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

// The build brand every dial carries unless a test overrides it (or passes brand: null to
// send no header at all).
const BRAND = require('@memda/shared/storage-brand').STORAGE_BRAND;
const BRAND_HEADER = require('@memda/shared/storage-brand').STORAGE_BRAND_HEADER.toLowerCase();

// This host's storage brand, read the way production reads it: settings.storage_brand through the
// db module's getSetting, else the build brand.
function brandSetting(key, fallback) {
  if (key !== 'storage_brand') return fallback;
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('storage_brand');
  return row ? JSON.parse(row.value) : fallback;
}

function setBrand(value) {
  db.prepare(`INSERT INTO settings(key, value, updated_at) VALUES ('storage_brand', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify(value));
}

async function invoke(method, url, { chunks = [], headers = {}, brand = BRAND, auth = null } = {}) {
  const allHeaders = brand === null ? { ...headers } : { [BRAND_HEADER]: brand, ...headers };
  const res = makeRes();
  const req = makeReq({ method, chunks, headers: allHeaders });
  // The auth middleware attaches the resolved principal to the request; nothing in a test body or
  // header can substitute for it here either.
  if (auth) req.ctmAuth = auth;
  const handled = await dispatchApi(req, res, new URL(url, 'http://127.0.0.1'));
  assert.equal(handled, true, `${method} ${url} is registered`);
  return res;
}

conversationSyncApi.register();

test('GET vector answers CTM\'s own instance id, vector and seed verdict', async () => {
  installStore('box-1');
  const res = await invoke('GET', '/api/sync/conversation/v2/vector');
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.instanceId, 'box-1');
  assert.deepEqual(res.body.vector, {});
  assert.equal(res.body.seedDone, true, 'a store with no pre-existing rows has nothing to seed');
});

test('POST changes returns the entries/more/seedDone page shape for the caller\'s vector', async () => {
  const local = installStore('box-1');
  store.commitConversationBatchV2(local, {
    items: [item({ sessionId: 'sess-1', turnId: 't1', positionKey: '0001', text: 'hello route' })],
    cursor: { sourceId: 'js:session:sess-1', provider: 'claude', sourceFingerprint: 'fp', byteOffset: 9, sourceSize: 9, parserVersion: 1 },
  });
  const res = await invoke('POST', '/api/sync/conversation/v2/changes', { chunks: [JSON.stringify({ since: {}, limit: 10 })] });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.entries.length, 1);
  assert.equal(res.body.more, false);
  assert.equal(res.body.seedDone, true);
  const entry = res.body.entries[0];
  assert.equal(entry.origin, 'box-1');
  assert.equal(entry.originSeq, 1);
  assert.equal(entry.deleted, 0);
  assert.equal(entry.item.text, 'hello route');
  assert.equal(entry.item.positionKey, '0001');
});

test('POST changes with no body is still a well-formed empty page', async () => {
  installStore('box-1');
  const res = await invoke('POST', '/api/sync/conversation/v2/changes', { chunks: [''] });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.entries, []);
});

test('POST apply writes the page into the local store and echoes the applied/skipped/vector shape', async () => {
  const local = installStore('box-1');
  const sender = installStore('box-2');
  const it = item({ sessionId: 'sess-2', turnId: 't1', positionKey: '0001', text: 'from box-2' });
  store.commitConversationBatchV2(sender, {
    items: [it],
    cursor: { sourceId: 'js:session:sess-2', provider: 'claude', sourceFingerprint: 'fp', byteOffset: 8, sourceSize: 8, parserVersion: 1 },
  });
  const page = sync.conversationChangesSince(sender, { since: {} });
  installStore('box-1'); // the receiver: this test's db is the one the route writes to
  const res = await invoke('POST', '/api/sync/conversation/v2/apply', {
    chunks: [JSON.stringify({ sourceInstanceId: 'box-2', entries: page.entries })],
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.applied, 1);
  assert.equal(res.body.skipped, 0);
  assert.deepEqual(res.body.vector, { 'box-2': 1 });
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n, 1,
    'the route wrote into CTM\'s own store, not a proxy',
  );
  assert.equal(db.prepare('SELECT origin_instance_id FROM conversation_item_clock').get().origin_instance_id, 'box-2');
});

test('POST apply without a sourceInstanceId is 400 source_instance_required', async () => {
  installStore('box-1');
  const res = await invoke('POST', '/api/sync/conversation/v2/apply', { chunks: [JSON.stringify({ entries: [] })] });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { ok: false, error: 'source_instance_required' });
});

test('an over-cap request body is refused with 413 before any store work', async () => {
  const before = installStore('box-1');
  const huge = `{"pad":"${'x'.repeat(8 * 1024 * 1024 + 64)}"}`;
  const res = await invoke('POST', '/api/sync/conversation/v2/apply', { chunks: [huge] });
  assert.equal(res.status, 413);
  assert.deepEqual(res.body, { ok: false, error: 'payload_too_large' });
  assert.equal(before.prepare('SELECT COUNT(*) AS n FROM conversation_item_clock').get().n, 0, 'nothing was applied');
});

// ------------------------------------------------------------------------------------------------
// The brand-handshake contract on the three
// conversation routes: the brand handshake runs before any body read and before any owner action.

const CONVERSATION_ROUTES = [
  ['GET', '/api/sync/conversation/v2/vector'],
  ['POST', '/api/sync/conversation/v2/changes', [JSON.stringify({ since: {}, limit: 5 })]],
  ['POST', '/api/sync/conversation/v2/apply', [JSON.stringify({ sourceInstanceId: 'peer-x', entries: [] })]],
];

test('every conversation route refuses a missing or foreign brand with 409 before any store work', async () => {
  for (const brand of [null, 'other-brand']) {
    for (const [method, url, chunks] of CONVERSATION_ROUTES) {
      const local = installStore('box-1');
      const res = await invoke(method, url, { chunks, brand });
      assert.equal(res.status, 409, `${brand} ${method} ${url}: ${res.raw}`);
      assert.deepEqual(res.body, { ok: false, error: 'storage_brand_mismatch', mine: BRAND, theirs: brand }, `${brand} ${method} ${url}`);
      assert.equal(res.headers[BRAND_HEADER], BRAND, `${brand} ${method} ${url} stamps its brand`);
      assert.equal(local.prepare('SELECT COUNT(*) AS n FROM conversation_item_clock').get().n, 0, `${brand} ${method} ${url} wrote nothing`);
    }
  }
});

test('settings.storage_brand is the brand this host demands and stamps on the conversation feed', async () => {
  installStore('box-1');
  setBrand('other-brand');

  const refused = await invoke('GET', '/api/sync/conversation/v2/vector', { brand: BRAND });
  assert.equal(refused.status, 409, refused.raw);
  assert.deepEqual(refused.body, { ok: false, error: 'storage_brand_mismatch', mine: 'other-brand', theirs: BRAND });
  assert.equal(refused.headers[BRAND_HEADER], 'other-brand', 'the 409 names the brand the host actually holds');

  const served = await invoke('GET', '/api/sync/conversation/v2/vector', { brand: 'other-brand' });
  assert.equal(served.status, 200, served.raw);
  assert.equal(served.body.ok, true);
  assert.equal(served.body.instanceId, 'box-1');
  assert.equal(served.headers[BRAND_HEADER], 'other-brand', 'the 2xx carries the brand too');
});

test('the three conversation routes are sync-scope rows and NOT peerControl', () => {
  const rows = [
    ['GET', '/api/sync/conversation/v2/vector', false],
    ['POST', '/api/sync/conversation/v2/changes', true],
    ['POST', '/api/sync/conversation/v2/apply', true],
  ];
  for (const [method, pathname, mutation] of rows) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} has a rule`);
    assert.ok(!rule.peerControl, `${method} ${pathname} needs no peerControl flag: sync scope authorizes the hub, like /api/sync/brain/v2/*`);
    assert.equal(rule.scope, 'sync', `${method} ${pathname} scope`);
    assert.equal(rule.mutation, mutation, `${method} ${pathname} mutation`);
    assert.equal(rule.stepUp, 'never', `${method} ${pathname} stepUp`);
  }
});

// With no owner seam the feed must refuse rather than fall back to doing the work
// on the request thread — the fall-through is exactly the fault being guarded.
test('without a configured runMutation every route is 503 conversation_sync_owner_unavailable', async () => {
  installStoreWithoutOwner('box-1');
  const calls = [
    ['GET', '/api/sync/conversation/v2/vector', {}],
    ['POST', '/api/sync/conversation/v2/changes', { chunks: [JSON.stringify({ since: {}, limit: 10 })] }],
    ['POST', '/api/sync/conversation/v2/apply', { chunks: [JSON.stringify({ sourceInstanceId: 'peer-x', entries: [] })] }],
  ];
  for (const [method, path, options] of calls) {
    const res = await invoke(method, path, options);
    assert.equal(res.status, 503, `${method} ${path}: ${res.raw}`);
    assert.deepEqual(res.body, { ok: false, error: 'conversation_sync_owner_unavailable' }, `${method} ${path}`);
  }
  // Never on the main handle: nothing was seeded or written while the seam was missing.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_item_clock').get().n, 0);
});

// ------------------------------------------------------------------------------------------------
// The optional own-origin selector on the three conversation routes:
//   - GET /vector reads `scope=local-origin` or `originInstanceId=<id>` from the query and hands
//     the validated selector to the OWNER action (never doing the read itself);
//   - a duplicate, mixed, unknown or out-of-bounds selector value is 400 BEFORE any owner action;
//   - POST /changes and POST /apply pass scope / originInstanceId / responseOriginInstanceId
//     through intact, and a coded invalid-selector refusal from the owner maps to 400, never 500.

let ownerCalls = [];

// The same owner seam as installStore(), recording every action/args pair so a test can prove the
// selector reached the owner instead of being consumed (or dropped) on the request thread.
function installRecordingStore(instanceId = 'box-1') {
  db = makeStore(instanceId);
  ownerCalls = [];
  conversationSyncApi.configure({
    dbModule: { getDb: () => db, getSetting: brandSetting },
    readJsonRequestBody: realReadJsonRequestBody,
    sendJsonResponse: (res, status, payload) => {
      const body = JSON.stringify(payload || {});
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    },
    runMutation: (action, args) => {
      ownerCalls.push({ action, args });
      return ownerRunMutation(action, args);
    },
  });
  return db;
}

test('GET vector reads the selector from the query and hands it to the owner action', async () => {
  const local = installRecordingStore('box-1');
  store.commitConversationBatchV2(local, {
    items: [item({ sessionId: 'sess-scoped', turnId: 't1', positionKey: '0001', text: 'scoped' })],
    cursor: { sourceId: 'js:session:sess-scoped', provider: 'claude', sourceFingerprint: 'fp', byteOffset: 6, sourceSize: 6, parserVersion: 1 },
  });

  const scoped = await invoke('GET', '/api/sync/conversation/v2/vector?scope=local-origin');
  assert.equal(scoped.status, 200, scoped.raw);
  assert.equal(scoped.body.instanceId, 'box-1', 'the response keeps the LOCAL identity');
  assert.deepEqual(Object.keys(scoped.body.vector), ['box-1'], 'at most one origin in a sparse vector');
  assert.equal(ownerCalls.length, 1);
  assert.equal(ownerCalls[0].action, 'conversationSyncVector');
  assert.equal(ownerCalls[0].args[0].scope, 'local-origin', 'the selector reached the owner action');

  const byId = await invoke('GET', '/api/sync/conversation/v2/vector?originInstanceId=box-1');
  assert.equal(byId.status, 200, byId.raw);
  assert.deepEqual(Object.keys(byId.body.vector), ['box-1']);
  assert.equal(ownerCalls[1].args[0].originInstanceId, 'box-1');

  const plain = await invoke('GET', '/api/sync/conversation/v2/vector');
  assert.equal(plain.status, 200, plain.raw);
  assert.equal(ownerCalls[2].args[0].scope, undefined, 'the legacy call carries no selector');
  assert.equal(ownerCalls[2].args[0].originInstanceId, undefined);
});

test('a duplicate, mixed, unknown or out-of-bounds vector selector is 400 before the owner runs', async () => {
  installRecordingStore('box-1');
  const queries = [
    'scope=bogus',
    'scope=',
    'originInstanceId=',
    `originInstanceId=${'x'.repeat(161)}`,
    'scope=local-origin&originInstanceId=box-1',
    'scope=local-origin&scope=local-origin',
    'originInstanceId=box-1&originInstanceId=box-2',
  ];
  for (const query of queries) {
    const res = await invoke('GET', `/api/sync/conversation/v2/vector?${query}`);
    assert.equal(res.status, 400, `${query}: ${res.raw}`);
    assert.match(String(res.body.error || ''), /invalid_origin_selector$/i, `${query}: error ${res.body.error}`);
  }
  assert.equal(ownerCalls.length, 0, 'no invalid selector reached an owner action');
});

test('POST changes forwards the selector intact and maps a coded refusal to 400', async () => {
  const local = installRecordingStore('box-1');
  store.commitConversationBatchV2(local, {
    items: [item({ sessionId: 'sess-body', turnId: 't1', positionKey: '0001', text: 'body scoped' })],
    cursor: { sourceId: 'js:session:sess-body', provider: 'claude', sourceFingerprint: 'fp', byteOffset: 5, sourceSize: 5, parserVersion: 1 },
  });

  const scoped = await invoke('POST', '/api/sync/conversation/v2/changes', {
    chunks: [JSON.stringify({ since: {}, limit: 10, scope: 'local-origin' })],
  });
  assert.equal(scoped.status, 200, scoped.raw);
  assert.equal(ownerCalls[0].action, 'conversationSyncChanges');
  assert.equal(ownerCalls[0].args[0].scope, 'local-origin');
  assert.deepEqual([...new Set(scoped.body.entries.map((entry) => entry.origin))], ['box-1']);

  const byId = await invoke('POST', '/api/sync/conversation/v2/changes', {
    chunks: [JSON.stringify({ since: {}, limit: 10, originInstanceId: 'box-1' })],
  });
  assert.equal(byId.status, 200, byId.raw);
  assert.equal(ownerCalls[1].args[0].originInstanceId, 'box-1');

  // The storage layer refuses a bogus selector with its coded error; the route answers 400, never 500.
  const refused = await invoke('POST', '/api/sync/conversation/v2/changes', {
    chunks: [JSON.stringify({ since: {}, limit: 10, scope: 'bogus' })],
  });
  assert.equal(refused.status, 400, refused.raw);
  assert.match(String(refused.body.error || ''), /invalid_origin_selector$/i, `error: ${refused.body.error}`);
});

test('POST apply forwards responseOriginInstanceId and narrows the ACK', async () => {
  const sender = installStore('box-2');
  store.commitConversationBatchV2(sender, {
    items: [item({ sessionId: 'sess-wp2a-apply', turnId: 't1', positionKey: '0001', text: 'from box-2' })],
    cursor: { sourceId: 'js:session:sess-wp2a-apply', provider: 'claude', sourceFingerprint: 'fp', byteOffset: 10, sourceSize: 10, parserVersion: 1 },
  });
  const page = sync.conversationChangesSince(sender, { since: {} });

  const local = installRecordingStore('box-1');
  const res = await invoke('POST', '/api/sync/conversation/v2/apply', {
    chunks: [JSON.stringify({ sourceInstanceId: 'box-2', entries: page.entries, responseOriginInstanceId: 'box-2' })],
  });
  assert.equal(res.status, 200, res.raw);
  assert.equal(res.body.applied, 1);
  assert.deepEqual(Object.keys(res.body.vector), ['box-2'], 'the ACK carries at most the selected origin');
  assert.equal(ownerCalls[0].action, 'conversationSyncApply');
  assert.equal(ownerCalls[0].args[0].responseOriginInstanceId, 'box-2');
  assert.equal(local.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n, 1);

  const refused = await invoke('POST', '/api/sync/conversation/v2/apply', {
    chunks: [JSON.stringify({ sourceInstanceId: 'box-2', entries: [], responseOriginInstanceId: 7 })],
  });
  assert.equal(refused.status, 400, refused.raw);
  assert.match(String(refused.body.error || ''), /invalid_origin_selector$/i, `error: ${refused.body.error}`);
});

// ------------------------------------------------------------------------------------------------
// The shared population-data RECEIVER
// front on the CONVERSATION feed. Classification runs after the brand wall but BEFORE any body read or
// owner action; a configured request is whole-page inspected and bound before the owner runs, and the
// source stays ORIGINAL (no trim) on that configured path.

const { createDataReceiver } = require('../lib/population-data-receiver');
const { assignmentDigest: popDigestOf } = require('../lib/population-contract');
const { HEADER_SCOPE: POP_SCOPE_HEADER, HEADER_ASSIGNMENT: POP_ASSIGN_HEADER } = require('../lib/population-data-policy');

const C_POOL = 'conv-pool-1';
const C_PRIMARY = 'hub-ctm-9';
const C_STANDBY = 'standby-ctm-9';
const C_LEAF = 'leaf-ctm-9';
const C_ASSIGNMENT = { poolId: C_POOL, authorityId: 'auth-9', revision: 3, coordinatorIds: [C_PRIMARY, C_STANDBY] };
const C_DIGEST = popDigestOf(C_ASSIGNMENT);
const C_SCOPE_H = POP_SCOPE_HEADER.toLowerCase();
const C_ASSIGN_H = POP_ASSIGN_HEADER.toLowerCase();

function installConversationReceiver({ admitted = [C_LEAF], selfInstanceId = C_PRIMARY, boundOrigin } = {}) {
  const bindCalls = [];
  const receiver = createDataReceiver({
    db: { hubRoleStoreMutate: async () => ({}) },
    configuration: () => ({ configured: true, revision: 3, assignment: { ...C_ASSIGNMENT } }),
    poolId: () => C_POOL,
    selfInstanceId: () => selfInstanceId,
    role: () => ({ configured: true, enabled: true, historyMode: 'existing', revision: 3, coordinatorIds: [C_PRIMARY, C_STANDBY] }),
    responsibilities: () => ({ 'memory-home': { name: 'memory-home', assigneeInstanceId: C_PRIMARY, revision: 3 } }),
    runtime: () => ({ isAdmittedPeer: (id) => admitted.includes(id), snapshot: () => ({ acknowledgedTargets: [C_PRIMARY] }) }),
    originBinding: {
      bindOrigin: async (args) => { bindCalls.push({ ...args }); return { binding: { ...args } }; },
      readOrigin: async () => ({ binding: boundOrigin ? { poolId: C_POOL, domain: 'conversation', sourceInstanceId: C_LEAF, originInstanceId: boundOrigin } : null }),
    },
  });
  return { receiver, bindCalls };
}

/**
 * A store whose api is configured with BOTH the recording owner seam and the injected receiver —
 * `installRecordingStore()` alone would re-configure the module without a receiver and silently drop
 * it back onto the (legacy) process singleton.
 */
function installReceiverStore(instanceId, options = {}) {
  db = makeStore(instanceId);
  ownerCalls = [];
  const { receiver, bindCalls } = installConversationReceiver(options);
  conversationSyncApi.configure({
    dbModule: { getDb: () => db, getSetting: brandSetting },
    readJsonRequestBody: realReadJsonRequestBody,
    sendJsonResponse: (res, status, payload) => {
      const body = JSON.stringify(payload || {});
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    },
    runMutation: (action, args) => {
      ownerCalls.push({ action, args });
      return ownerRunMutation(action, args);
    },
    populationReceiver: receiver,
  });
  return { db, bindCalls, receiver };
}

function installLegacyReceiverStore(instanceId = 'box-1') {
  db = makeStore(instanceId);
  ownerCalls = [];
  conversationSyncApi.configure({
    dbModule: { getDb: () => db, getSetting: brandSetting },
    readJsonRequestBody: realReadJsonRequestBody,
    sendJsonResponse: (res, status, payload) => {
      const body = JSON.stringify(payload || {});
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    },
    runMutation: (action, args) => {
      ownerCalls.push({ action, args });
      return ownerRunMutation(action, args);
    },
  });
  return db;
}

function popReq(peerInstanceId, scope) {
  return { ctmAuth: { authenticated: true, source: 'machine-pool', peerInstanceId, scopes: new Set(['sync']) }, headers: { [C_SCOPE_H]: scope, [C_ASSIGN_H]: C_DIGEST } };
}

async function invokeAs(method, url, { peerInstanceId, scope, chunks = [] } = {}) {
  const { ctmAuth, headers } = popReq(peerInstanceId, scope);
  const res = makeRes();
  const req = makeReq({ method, chunks, headers: { [BRAND_HEADER]: BRAND, ...headers } });
  req.ctmAuth = ctmAuth;
  const handled = await dispatchApi(req, res, new URL(url, 'http://127.0.0.1'));
  assert.equal(handled, true, `${method} ${url} is registered`);
  return res;
}

test('a configured own-origin conversation apply binds ONCE and keeps the source ORIGINAL (no trim)', async () => {
  // The SOURCE store speaks for the leaf CTM identity, so its page entries carry that origin and the
  // policy's whole-page guard accepts them for the leaf's own-origin upload.
  const sender = makeStore(C_LEAF);
  store.commitConversationBatchV2(sender, {
    items: [item({ sessionId: 'sess-wp5d-apply', turnId: 't1', positionKey: '0001', text: 'from the leaf' })],
    cursor: { sourceId: 'js:session:sess-wp5d-apply', provider: 'claude', sourceFingerprint: 'fp', byteOffset: 10, sourceSize: 10, parserVersion: 1 },
  });
  const page = sync.conversationChangesSince(sender, { since: {} });
  const { db: local, bindCalls } = installReceiverStore('box-1');
  const res = await invokeAs('POST', '/api/sync/conversation/v2/apply', {
    peerInstanceId: C_LEAF,
    scope: 'own-origin',
    chunks: [JSON.stringify({ sourceInstanceId: C_LEAF, responseOriginInstanceId: C_LEAF, entries: page.entries })],
  });
  assert.equal(res.status, 200, res.raw);
  assert.equal(bindCalls.length, 1, 'one constant binding for the page');
  assert.deepEqual(bindCalls[0], { ...bindCalls[0], poolId: C_POOL, domain: 'conversation', sourceInstanceId: C_LEAF, originInstanceId: C_LEAF });
  assert.equal(ownerCalls[0].action, 'conversationSyncApply');
  assert.equal(ownerCalls[0].args[0].sourceInstanceId, C_LEAF, 'the configured path never trims the source');
  assert.equal(sender.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n, 1, 'the sender store is never written');
  assert.equal(local.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n, 1);
});

test('a CONFIGURED apply admits the GENUINE authority and stores the AUTHENTICATED peer receipt', async () => {
  // A REAL leaf CTM store produces the page (owner journal row written by recordPromptOrigin, window
  // sealed by the real binder, committed through the store's own writer, read back through the real
  // feed), and this host is the receiver. The assertions below are on the RECEIVER's own stored state:
  // forwarding the right arguments is not enough, because a genuinely negotiated page can still lose
  // every proof on the owner half and this case must fail when it does.
  const sender = replicaFixture.replicaWorld(C_LEAF);
  try {
    replicaFixture.commitWindow(sender, {
      journalRow: replicaFixture.genuineJournalRow(sender, { originId: 'o-configured-custody' }),
    });
    const page = replicaFixture.feedPage(sender);
    assert.equal(page.origin_schema, 1, 'the leaf store owns the v63 custody column and negotiates 1');
    assert.equal(page.entries.length, 2, 'the window offers the proved prompt and its closing answer');
    const promptEntry = page.entries.find((entry) => entry.stableKey === replicaFixture.PROMPT_KEY);
    assert.equal(JSON.parse(promptEntry.authority).state, 'proved', 'the fixture really holds an owner proof');

    const { db: local, bindCalls } = installReceiverStore('box-1');
    const res = await invokeAs('POST', '/api/sync/conversation/v2/apply', {
      peerInstanceId: C_LEAF,
      scope: 'own-origin',
      chunks: [JSON.stringify({
        sourceInstanceId: C_LEAF,
        responseOriginInstanceId: C_LEAF,
        entries: page.entries,
        // Every one of these is request-supplied and must NOT be able to choose the custody kind or the
        // negotiation: the context is derived from `req.ctmAuth` alone, and the schema flag the owner
        // transport reads is the camelCase `originSchema` this route forwards — never a raw wire field.
        context: { kind: 'paired-ctm-service', peer_instance_id: 'forged-1' },
        ctmAuth: { authenticated: true, source: 'machine-pool', peerInstanceId: 'forged-1' },
        actor: 'owner',
        origin_schema: 1,
      })],
    });
    assert.equal(res.status, 200, res.raw);
    assert.equal(res.body.applied, 2, 'both items of the genuine window really reached the receiver store');
    assert.equal(bindCalls.length, 1, 'the legitimate page bound its origin exactly once');
    assert.equal(bindCalls[0].sourceInstanceId, C_LEAF);

    const apply = ownerCalls.find((call) => call.action === 'conversationSyncApply');
    assert.ok(apply, 'the owner apply ran');
    assert.deepEqual(apply.args[0].context, { kind: 'paired-ctm-service', peer_instance_id: C_LEAF },
      'the context is the one derived from req.ctmAuth, never the body value');
    assert.equal(apply.args[0].originSchema, 1, 'the page\'s negotiated flag travels untouched');
    assert.equal(apply.args[0].sourceInstanceId, C_LEAF, 'the configured path never trims the source');
    assert.equal(apply.args[0].responseOriginInstanceId, C_LEAF, 'the ACK selector still reaches the owner');

    // The RECEIVER's own store — the point of the case. The genuine document is admitted verbatim, and
    // the receipt is the principal THIS host authenticated.
    assert.equal(replicaFixture.rawCustody(local, replicaFixture.PROMPT_KEY).authority_json, promptEntry.authority,
      'the receiver keeps the EXACT admitted bytes, never a re-serialization');
    const proved = JSON.parse(replicaFixture.rawCustody(local, replicaFixture.PROMPT_KEY).authority_json);
    assert.equal(proved.state, 'proved');
    assert.equal(proved.origin.actor, 'owner');
    assert.equal(replicaFixture.rawReceipt(local, replicaFixture.PROMPT_KEY), C_LEAF,
      'the receipt is the AUTHENTICATED peer, never the forged body label');
    // The closing answer of the same window keeps its retained binding as an honest unknown.
    const answer = JSON.parse(replicaFixture.rawCustody(local, replicaFixture.ANSWER_KEY).authority_json);
    assert.equal(answer.state, 'unknown');
    assert.notEqual(answer.binding, null, 'an unknown keeps the binding it was admitted with');
    // The receiver's OWN source-scope resolver — the production read that answers "unknown" when the
    // negotiated flag was dropped to 0 anywhere between the wire and the owner half.
    const scoped = replicaFixture.scopeLookup(local);
    assert.deepEqual([scoped.state, scoped.basis, scoped.actor], ['proved', 'paired_journal', 'owner'],
      `the admitted prompt proves through the authenticated receipt (${scoped.reason || 'proved'})`);
    assert.equal(local.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n, 2,
      'exactly the two items of the genuine window were written');
  } finally { sender.close(); }
});

test('a CONFIGURED page whose source contradicts the authenticated peer costs ZERO owner and ZERO binding calls', async () => {
  // The peer the credential authenticates IS C_LEAF and it is admitted, so classification and the
  // typed-scope header both pass — the ONLY thing wrong with this page is the source it claims.
  const { db: local, bindCalls } = installReceiverStore('box-1');
  const res = await invokeAs('POST', '/api/sync/conversation/v2/apply', {
    peerInstanceId: C_LEAF,
    scope: 'own-origin',
    chunks: [JSON.stringify({ sourceInstanceId: C_PRIMARY, responseOriginInstanceId: C_LEAF, entries: [] })],
  });
  assert.equal(res.status, 403, res.raw);
  assert.deepEqual(res.body, { ok: false, error: 'sync_source_peer_mismatch' });
  assert.equal(ownerCalls.length, 0, 'a mismatched source never reaches an owner action');
  assert.equal(bindCalls.length, 0, 'a mismatched source never writes an origin binding either');
  assert.equal(ownerCalls.some((call) => call.action === 'conversationSyncApply'), false);
  assert.equal(local.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n, 0,
    'and nothing at all was written on the receive side');
});

test('a configured refusal happens BEFORE the owner runs (zero apply/ACK)', async () => {
  installReceiverStore('box-1', { admitted: [] });
  const res = await invokeAs('POST', '/api/sync/conversation/v2/apply', {
    peerInstanceId: C_LEAF,
    scope: 'own-origin',
    chunks: [JSON.stringify({ sourceInstanceId: C_LEAF, responseOriginInstanceId: C_LEAF, entries: [] })],
  });
  assert.equal(res.status, 403, res.raw);
  assert.equal(res.body.error, 'population_source_unknown');
  assert.equal(ownerCalls.length, 0, 'no owner action ran');
});

test('a configured conversation VECTOR read requires the exact origin selector', async () => {
  installReceiverStore('box-1');
  const bare = await invokeAs('GET', '/api/sync/conversation/v2/vector', { peerInstanceId: C_LEAF, scope: 'own-origin' });
  assert.equal(bare.status, 400, bare.raw);
  assert.equal(bare.body.error, 'population_read_selector_required');
  assert.equal(ownerCalls.length, 0);

  const scoped = await invokeAs('GET', `/api/sync/conversation/v2/vector?scope=local-origin&originInstanceId=${C_LEAF}`, { peerInstanceId: C_LEAF, scope: 'own-origin' });
  assert.equal(scoped.status, 400, scoped.raw);
  assert.equal(ownerCalls.length, 0);

  const ok = await invokeAs('GET', `/api/sync/conversation/v2/vector?originInstanceId=${C_LEAF}`, { peerInstanceId: C_LEAF, scope: 'own-origin' });
  assert.equal(ok.status, 200, ok.raw);
  assert.equal(ownerCalls.length, 1);
  assert.equal(ownerCalls[0].action, 'conversationSyncVector');
});

test('a replica read is ONE full vector, and no untyped bulk selector may be smuggled in', async () => {
  installReceiverStore('box-1', { admitted: [], selfInstanceId: C_STANDBY });
  const full = await invokeAs('GET', '/api/sync/conversation/v2/vector', { peerInstanceId: C_PRIMARY, scope: 'replica' });
  assert.equal(full.status, 200, full.raw);
  assert.equal(ownerCalls.length, 1);
  assert.equal(ownerCalls[0].args[0].scope, undefined, 'the full replica read carries no per-origin selector');

  const widened = await invokeAs('GET', `/api/sync/conversation/v2/vector?originInstanceId=${C_PRIMARY}`, { peerInstanceId: C_PRIMARY, scope: 'replica' });
  assert.equal(widened.status, 400, widened.raw);
  assert.equal(ownerCalls.length, 1, 'no second owner action');
});

test('an unconfigured conversation feed keeps today\'s legacy path (no selector, no classification)', async () => {
  installLegacyReceiverStore('box-1');
  const res = await invoke('POST', '/api/sync/conversation/v2/apply', {
    chunks: [JSON.stringify({ sourceInstanceId: ' box-2 ', entries: [] })],
  });
  assert.equal(res.status, 200, res.raw);
  assert.equal(ownerCalls.length, 1);
  assert.equal(ownerCalls[0].args[0].sourceInstanceId, 'box-2', 'the legacy path still trims');
});

// ------------------------------------------------------------------------------------------------
// Corrections 1/2/5: the CONFIGURED conversation CHANGES read carries the same
// typed-origin guard as /vector, and a REPLICA apply notes the producer only after a real 2xx ok:true
// owner success.

const populationData = require('../lib/population-data');

function installProducer(runtimeSnapshot) {
  populationData.configure({ runtime: () => ({ snapshot: () => ({ ...runtimeSnapshot }) }) });
  return populationData;
}

test('correction 2: a configured conversation CHANGES read takes its selector from the BODY only', async () => {
  const { db: local } = installReceiverStore('box-1');
  const post = (url, body, scope = 'own-origin', peer = C_LEAF) => invokeAs('POST', url, {
    peerInstanceId: peer,
    scope,
    chunks: [JSON.stringify(body)],
  });

  // (a) BLOCKER: a query-only origin must not authorize a body that does not carry it.
  const queryOnly = await post(`/api/sync/conversation/v2/changes?originInstanceId=${C_LEAF}`, { since: {}, limit: 10 });
  assert.equal(queryOnly.status, 400, queryOnly.raw);
  assert.equal(queryOnly.body.error, 'population_read_selector_required');
  assert.equal(ownerCalls.length, 0, 'a query-only origin never reached the owner');

  // (b) Contradictory query/body is refused (query selector presence is rejected outright).
  const contradictory = await post(`/api/sync/conversation/v2/changes?originInstanceId=other-1`, { originInstanceId: C_LEAF, since: { [C_LEAF]: 1 }, limit: 10 });
  assert.equal(contradictory.status, 400, contradictory.raw);
  assert.equal(ownerCalls.length, 0);

  // (c) No selector at all is refused before the owner.
  const noOrigin = await post('/api/sync/conversation/v2/changes', { since: {}, limit: 10 });
  assert.equal(noOrigin.status, 400, noOrigin.raw);
  assert.equal(ownerCalls.length, 0);

  // (d) A roster-shaped `since` map is refused before the owner.
  const multiKey = await post('/api/sync/conversation/v2/changes', { originInstanceId: C_LEAF, since: { [C_LEAF]: 2, 'other-1': 5 }, limit: 10 });
  assert.equal(multiKey.status, 400, multiKey.raw);
  assert.equal(ownerCalls.length, 0, 'a roster-shaped since map never reaches the owner');

  // (e) A body `scope` is refused.
  const bodyScope = await post('/api/sync/conversation/v2/changes', { originInstanceId: C_LEAF, scope: 'local-origin', since: {}, limit: 10 });
  assert.equal(bodyScope.status, 400, bodyScope.raw);
  assert.equal(ownerCalls.length, 0);

  // (f) The EXACT accepted body reaches the owner unchanged.
  const ok = await post('/api/sync/conversation/v2/changes', { originInstanceId: C_LEAF, since: { [C_LEAF]: 2 }, limit: 10 });
  assert.equal(ok.status, 200, ok.raw);
  assert.equal(ownerCalls.length, 1);
  assert.equal(ownerCalls[0].action, 'conversationSyncChanges');
  assert.equal(ownerCalls[0].args[0].originInstanceId, C_LEAF);
  assert.deepEqual(ownerCalls[0].args[0].since, { [C_LEAF]: 2 });
  assert.equal(local.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n, 0, 'a read writes nothing');
});

test('correction 2: an own-origin body origin that contradicts the durable binding is refused', async () => {
  installReceiverStore('box-1', { boundOrigin: 'other-1' });
  const res = await invokeAs('POST', '/api/sync/conversation/v2/changes', {
    peerInstanceId: C_LEAF,
    scope: 'own-origin',
    chunks: [JSON.stringify({ originInstanceId: C_LEAF, since: { [C_LEAF]: 1 }, limit: 10 })],
  });
  assert.equal(res.status, 409, res.raw);
  assert.equal(res.body.error, 'population_origin_mismatch');
  assert.equal(ownerCalls.length, 0, 'a wrong-origin read never reached the owner');
});

test('correction 1: a configured REPLICA changes read is the permitted full page (no selector)', async () => {
  installReceiverStore('box-1', { admitted: [], selfInstanceId: C_STANDBY });
  const full = await invokeAs('POST', '/api/sync/conversation/v2/changes', {
    peerInstanceId: C_PRIMARY,
    scope: 'replica',
    chunks: [JSON.stringify({ since: {}, limit: 500 })],
  });
  assert.equal(full.status, 200, full.raw);
  assert.equal(ownerCalls.length, 1);
  assert.equal(ownerCalls[0].args[0].scope, undefined);

  const widened = await invokeAs('POST', `/api/sync/conversation/v2/changes?originInstanceId=${C_PRIMARY}`, {
    peerInstanceId: C_PRIMARY,
    scope: 'replica',
    chunks: [JSON.stringify({ since: {}, limit: 500 })],
  });
  assert.equal(widened.status, 400, widened.raw);
  assert.equal(ownerCalls.length, 1, 'no second owner action');

  const smuggled = await invokeAs('POST', '/api/sync/conversation/v2/changes', {
    peerInstanceId: C_PRIMARY,
    scope: 'replica',
    chunks: [JSON.stringify({ originInstanceId: C_PRIMARY, since: {}, limit: 500 })],
  });
  assert.equal(smuggled.status, 400, smuggled.raw);
  assert.equal(ownerCalls.length, 1, 'a replica read carries no per-origin selector');
});

test('correction 5: a conversation replica apply notes the producer only after a 2xx ok:true owner success', async () => {
  const producer = installProducer({ configured: true, assignmentDigest: C_DIGEST, roots: [C_PRIMARY, C_STANDBY], self: C_STANDBY });
  installReceiverStore('box-1', { admitted: [], selfInstanceId: C_STANDBY });

  // (a) A refusal (unadmitted source) never reaches the owner and never notes.
  installReceiverStore('box-1', { admitted: [], selfInstanceId: C_STANDBY });
  const refused = await invokeAs('POST', '/api/sync/conversation/v2/apply', {
    peerInstanceId: C_LEAF,
    scope: 'replica',
    chunks: [JSON.stringify({ sourceInstanceId: C_LEAF, entries: [] })],
  });
  assert.equal(refused.status, 403, refused.raw);
  assert.equal(producer.snapshot().replication.conversation.complete, false);

  // (b) A real replica apply that the owner accepted IS the note, with the explicit marker.
  const applied = await invokeAs('POST', '/api/sync/conversation/v2/apply', {
    peerInstanceId: C_PRIMARY,
    scope: 'replica',
    chunks: [JSON.stringify({ sourceInstanceId: C_PRIMARY, entries: [], populationMore: false })],
  });
  assert.equal(applied.status, 200, applied.raw);
  assert.equal(producer.snapshot().replication.conversation.complete, true);

  // (c) A malformed page (non-array entries) is refused by the whole-page guard BEFORE the owner, and
  // notes nothing.
  producer.configure({ runtime: () => ({ snapshot: () => ({ configured: true, assignmentDigest: C_DIGEST }) }) });
  const before = ownerCalls.length;
  const malformed = await invokeAs('POST', '/api/sync/conversation/v2/apply', {
    peerInstanceId: C_PRIMARY,
    scope: 'replica',
    chunks: [JSON.stringify({ sourceInstanceId: C_PRIMARY, entries: 'not-an-array' })],
  });
  assert.equal(malformed.status, 400, malformed.raw);
  assert.equal(malformed.body.error, 'population_batch_invalid');
  assert.equal(ownerCalls.length, before, 'a malformed page never reached the owner');
  assert.equal(producer.snapshot().replication.conversation.complete, false, 'a malformed page is never readiness');
});

// ── the custody context ───────────
// The custody context is derived from the SERVER's own resolved principal (`req.ctmAuth`), never from
// a body field, a header or an actor label. A paired service attests the facts it SERVES, so the page
// it sends must name it — and that comparison happens before any owner action.

function pairedAuth(peerInstanceId, overrides = {}) {
  return {
    authenticated: true, isLoopback: false, source: 'machine-pool',
    scopes: new Set(['sync', 'peer-control']),
    peerInstanceId, peer_instance_id: peerInstanceId,
    ...overrides,
  };
}

test('a paired principal whose body names ANOTHER instance is 403 sync_source_peer_mismatch before any owner op', async () => {
  installStore('box-1');
  const res = await invoke('POST', '/api/sync/conversation/v2/apply', {
    chunks: [JSON.stringify({ sourceInstanceId: 'box-9', entries: [] })],
    auth: pairedAuth('box-2'),
  });
  assert.equal(res.status, 403, res.raw);
  assert.deepEqual(res.body, { ok: false, error: 'sync_source_peer_mismatch' });
  assert.deepEqual(OWNER_CALLS, [], 'the refusal happens before any owner action');
});

test('the owner args carry the context derived from the ACTUAL principal — never from the body', async () => {
  installStore('box-1');
  const res = await invoke('POST', '/api/sync/conversation/v2/apply', {
    chunks: [JSON.stringify({
      sourceInstanceId: 'box-2',
      entries: [],
      // Every one of these is a body value that must NOT be able to choose the custody kind.
      context: { kind: 'paired-ctm-service', peer_instance_id: 'forged' },
      ctmAuth: { authenticated: true, source: 'machine-pool', peerInstanceId: 'forged' },
      actor: 'owner',
      origin_schema: 1,
    })],
    auth: pairedAuth('box-2'),
  });
  assert.equal(res.status, 200, res.raw);
  const apply = OWNER_CALLS.find((call) => call.action === 'conversationSyncApply');
  assert.ok(apply, 'the owner action ran');
  assert.deepEqual(apply.args[0].context, { kind: 'paired-ctm-service', peer_instance_id: 'box-2' });
  assert.equal(apply.args[0].originSchema, 1, 'the negotiated literal travels untouched');
  assert.equal(apply.args[0].sourceInstanceId, 'box-2');
});

test('a legacy non-peer caller still applies text and carries NO custody context', async () => {
  installStore('box-1');
  const res = await invoke('POST', '/api/sync/conversation/v2/apply', {
    chunks: [JSON.stringify({
      sourceInstanceId: 'box-1',
      entries: [],
      context: { kind: 'paired-ctm-service', peer_instance_id: 'box-1' },
      origin_schema: 1,
    })],
    auth: { authenticated: true, isLoopback: true, source: 'loopback', scopes: new Set(['sync']) },
  });
  assert.equal(res.status, 200, res.raw);
  const apply = OWNER_CALLS.find((call) => call.action === 'conversationSyncApply');
  assert.equal(apply.args[0].context, null, 'a body-carried context can never become a custody context');
  assert.equal(apply.args[0].originSchema, 1, 'the flag is transport data, not authority');
});

test('the principal is read the way the middleware really writes it — Set or array scopes, both id spellings', async () => {
  for (const auth of [
    pairedAuth('box-2'),
    pairedAuth('box-2', { scopes: ['sync', 'peer-control'] }),
    pairedAuth('', { peerInstanceId: undefined, peer_instance_id: 'box-2' }),
    pairedAuth('box-2', { source: 'sync-peer-token' }),
  ]) {
    installStore('box-1');
    const res = await invoke('POST', '/api/sync/conversation/v2/apply', {
      chunks: [JSON.stringify({ sourceInstanceId: 'box-2', entries: [] })],
      auth,
    });
    assert.equal(res.status, 200, res.raw);
    const apply = OWNER_CALLS.find((call) => call.action === 'conversationSyncApply');
    assert.deepEqual(apply.args[0].context, { kind: 'paired-ctm-service', peer_instance_id: 'box-2' });
  }
  // An unauthenticated or non-paired principal derives nothing at all.
  for (const auth of [
    { authenticated: false, source: 'machine-pool', scopes: new Set(['sync']), peerInstanceId: 'box-2' },
    { authenticated: true, source: 'invalid-token', scopes: new Set(['sync']), peerInstanceId: 'box-2' },
    { authenticated: true, source: 'machine-pool', scopes: new Set(['read']), peerInstanceId: 'box-2' },
    { authenticated: true, source: 'machine-pool', scopes: new Set(['sync']), peerInstanceId: '' },
  ]) {
    installStore('box-1');
    const res = await invoke('POST', '/api/sync/conversation/v2/apply', {
      chunks: [JSON.stringify({ sourceInstanceId: 'box-2', entries: [] })],
      auth,
    });
    assert.equal(res.status, 200, res.raw);
    const apply = OWNER_CALLS.find((call) => call.action === 'conversationSyncApply');
    assert.equal(apply.args[0].context, null);
  }
});

test('a PAIRED caller whose source claim is only PADDED is refused — the EXACT claim is what is compared', async () => {
  // The legacy path trims the claim for the owner call, and an UNPAIRED legacy caller keeps exactly
  // that contract (pinned by the 'an unconfigured conversation feed keeps today's legacy path' test
  // above). A PAIRED caller must name the authenticated peer byte for byte: surrounding whitespace is
  // not a normalization, it is a different claim, and it never reaches an owner action.
  installStore('box-1');
  const res = await invoke('POST', '/api/sync/conversation/v2/apply', {
    chunks: [JSON.stringify({ sourceInstanceId: ` ${C_LEAF} `, entries: [] })],
    auth: pairedAuth(C_LEAF),
  });
  assert.equal(res.status, 403, res.raw);
  assert.deepEqual(res.body, { ok: false, error: 'sync_source_peer_mismatch' });
  assert.deepEqual(OWNER_CALLS, [], 'a padded paired claim costs zero owner actions');
});

test('the /changes page carries the negotiation flag it was read under', async () => {
  installStore('box-1');
  const res = await invoke('POST', '/api/sync/conversation/v2/changes', { chunks: [JSON.stringify({ since: {}, limit: 5 })] });
  assert.equal(res.status, 200, res.raw);
  assert.equal(res.body.origin_schema, 1, 'this store owns the v63 custody column');
});
