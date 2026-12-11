'use strict';

// @test-inputs: ../http/kv-pool-api.js ../http/pool-credentials-api.js ../../shared/config-scope.js ../../shared/internal-caller-proof.js ../../shared/provider-key-at-rest.js ../skills/_bundled/gws-workspace/setup.js

// (the pool-shared-configuration-v2 feature):
// the four Memda brain-kv routes the CTM pool's new `memdaKv` adapter dials through `memdaOwnerWrite`.
//
//   GET/PUT/DELETE round-trip a pool-scoped key (model_routing_policy_mode) against a temp brain.
//   A machine fact (installed_version, model_facts_sync:cursor) and a credential
//          (openai_api_key) are refused 403 kv_not_pool_scope on every verb.
//   `list` returns only the pool-scoped kv_store keys.
//   Only a loopback request carrying the internal-caller proof is served.
//
// Tier: UNIT. No server, no port: the handler is driven directly over a cloned temp brain
// (tests/helpers/temp-brain-db.js) with a real request stream, and every request carries the proof
// `memdaOwnerWrite` computes. The store is reached through a minimal four-method brain-kv face
// (getKv/setKv/deleteKv/getDb) rather than `require('../brain')`, so the file stays unit-tier while
// still exercising the real `kv_store` schema (tools/classify-test-tier.js).

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

const { cloneDb } = require('./helpers/temp-brain-db');
const { handleKvPoolApi, KV_PREFIX } = require('../http/kv-pool-api');
const { handlePoolCredentialsApi, POOL_CREDENTIALS_PREFIX } = require('../http/pool-credentials-api');
const { internalCallerProof, INTERNAL_CALLER_PROOF_HEADER } = require('@memda/shared/internal-caller-proof');
const providerKey = require('@memda/shared/provider-key-at-rest');

const TOKEN = 'test-memda-owner-token';
const POOL_KEY = 'model_routing_policy_mode';
const MACHINE_KEY = 'installed_version';
const FAMILY_KEY = 'model_facts_sync:cursor';
const SECRET_KEY = 'openai_api_key';

// The four brain methods the routes use (packages/agent/brain.js getKv/setKv/deleteKv/getDb), over the cloned
// store. Kept local so this unit-tier file never pulls the heavy brain module into its require graph.
function makeKvApi(db) {
  return {
    getKv: (key) => {
      const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(key);
      return row ? row.value : null;
    },
    setKv: (key, value) => {
      db.prepare(
        "INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now')) "
        + 'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime(\'now\')',
      ).run(key, value);
    },
    deleteKv: (key) => { db.prepare('DELETE FROM kv_store WHERE key = ?').run(key); },
    getDb: () => db,
  };
}

let dir;
let d;
let kvApi;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-kv-pool-api-'));
  d = cloneDb(dir);
  kvApi = makeKvApi(d);
});

after(() => {
  try { d.close(); } catch { /* expected: a setup failure may leave the handle already closed */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  d.exec('DELETE FROM kv_store');
});

// A real request stream carrying an optional JSON body, so readBody() sees exactly what an HTTP PUT
// would deliver.
function makeReq(method, { body, proof = true, token = TOKEN } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = Readable.from(chunks);
  req.method = method;
  req.headers = {};
  if (proof) req.headers[INTERNAL_CALLER_PROOF_HEADER] = internalCallerProof(token);
  return req;
}

// Drive the handler and capture the status + JSON body. The PUT path reads the body asynchronously,
// so the caller awaits one macrotask.
async function call(method, pathname, { search = '', body, isLoopback = true, proof = true, token = TOKEN } = {}) {
  const req = makeReq(method, { body, proof, token });
  let status = 0;
  let payload = null;
  const res = {
    writeHead(code) { status = code; },
    end(raw) { payload = raw ? JSON.parse(raw) : null; },
    setHeader() {},
    once() {},
    removeListener() {},
  };
  const handled = handleKvPoolApi(req, res, new URL(`http://localhost${pathname}${search}`), {
    isLoopbackRequest: () => isLoopback,
    brainApi: kvApi,
    token,
  });
  await new Promise((resolve) => setImmediate(resolve));
  return { handled, status, payload };
}

test('PUT then GET then DELETE round-trips a pool-scoped kv key', async () => {
  const put = await call('PUT', `${KV_PREFIX}/${POOL_KEY}`, { body: { value: '{"mode":"auto"}' } });
  assert.equal(put.handled, true);
  assert.equal(put.status, 200);
  assert.deepEqual(put.payload, { ok: true, key: POOL_KEY });
  assert.equal(kvApi.getKv(POOL_KEY), '{"mode":"auto"}', 'the value is stored verbatim (TEXT)');

  const got = await call('GET', `${KV_PREFIX}/${POOL_KEY}`);
  assert.equal(got.status, 200);
  assert.deepEqual(got.payload, { key: POOL_KEY, value: '{"mode":"auto"}' });

  const del = await call('DELETE', `${KV_PREFIX}/${POOL_KEY}`);
  assert.equal(del.status, 200);
  assert.deepEqual(del.payload, { ok: true, key: POOL_KEY });

  const gone = await call('GET', `${KV_PREFIX}/${POOL_KEY}`);
  assert.equal(gone.status, 200);
  assert.deepEqual(gone.payload, { key: POOL_KEY, value: null }, 'a deleted key reads back null (unset)');
});

test('a non-string PUT value is stored as JSON text so kv_store stays TEXT', async () => {
  const put = await call('PUT', `${KV_PREFIX}/${POOL_KEY}`, { body: { value: { mode: 'auto' } } });
  assert.equal(put.status, 200);
  assert.equal(kvApi.getKv(POOL_KEY), '{"mode":"auto"}');
});

test('a machine fact, a family key and a credential are refused 403 kv_not_pool_scope', async () => {
  for (const key of [MACHINE_KEY, FAMILY_KEY, SECRET_KEY]) {
    for (const method of ['GET', 'DELETE']) {
      const r = await call(method, `${KV_PREFIX}/${encodeURIComponent(key)}`);
      assert.equal(r.status, 403, `${method} ${key} is refused`);
      assert.equal(r.payload.code, 'kv_not_pool_scope');
    }
    const put = await call('PUT', `${KV_PREFIX}/${encodeURIComponent(key)}`, { body: { value: 'x' } });
    assert.equal(put.status, 403, `PUT ${key} is refused`);
    assert.equal(put.payload.code, 'kv_not_pool_scope');
  }
  assert.equal(kvApi.getKv(MACHINE_KEY), null, 'a refused key never reaches the store');
});

test('list returns only the pool-scoped kv_store keys', async () => {
  kvApi.setKv(POOL_KEY, '"auto"');
  kvApi.setKv('memda_model', '"anthropic/claude"');
  kvApi.setKv(MACHINE_KEY, '1.2.3');
  kvApi.setKv(FAMILY_KEY, '1699999999999');
  kvApi.setKv(SECRET_KEY, 'sk-live');

  const r = await call('GET', KV_PREFIX, { search: '?scope=pool' });
  assert.equal(r.handled, true);
  assert.equal(r.status, 200);
  assert.deepEqual([...r.payload.keys].sort(), [POOL_KEY, 'memda_model'].sort());
});

test('a non-loopback caller, or a loopback caller with no proof, is refused 403 kv_loopback_only', async () => {
  const offBox = await call('GET', `${KV_PREFIX}/${POOL_KEY}`, { isLoopback: false });
  assert.equal(offBox.status, 403);
  assert.equal(offBox.payload.code, 'kv_loopback_only');

  const unproven = await call('GET', `${KV_PREFIX}/${POOL_KEY}`, { proof: false });
  assert.equal(unproven.status, 403);
  assert.equal(unproven.payload.code, 'kv_loopback_only');

  const wrongToken = await call('GET', `${KV_PREFIX}/${POOL_KEY}`, { proof: false, token: 'other' });
  assert.equal(wrongToken.status, 403);
});

test('a PUT with no value is 400 kv_value_required', async () => {
  const r = await call('PUT', `${KV_PREFIX}/${POOL_KEY}`, { body: {} });
  assert.equal(r.status, 400);
  assert.equal(r.payload.error, 'kv_value_required');
  assert.equal(kvApi.getKv(POOL_KEY), null);
});

test('a path outside the four routes is not claimed (handled === false)', async () => {
  assert.equal(await call('POST', `${KV_PREFIX}/${POOL_KEY}`).then((r) => r.handled), false);
  assert.equal(await call('GET', '/api/other').then((r) => r.handled), false);
  assert.equal(await call('GET', `${KV_PREFIX}/`).then((r) => r.handled), false);
});

// ── The /api/memda/pool-credentials route family ─────────────
//
// Same family as the /api/memda/kv routes above: owner-loopback + internal-caller proof, driven
// directly with a real request stream over a temp gws store (MEMDA_GWS_PROFILES) and a temp
// provider-key + sqlite brain beside it. Only synthetic values — no real secret anywhere.
describe('the pool-credentials route family', () => {
  const TOKEN = 'test-pool-cred-owner-token';
  const EMAIL = 'shared.user@example.test';
  const CLIENT_ID = 'synthetic-client.apps.googleusercontent.com';
  const CLIENT_SECRET = 'synthetic-client-secret';
  const REFRESH = 'synthetic-refresh-token-abc123';
  const API_KEY = 'sk-synthetic-fake-key-0001';

  let tmpRoot;
  let tmpHome;
  let configDir;
  let db;
  let brainApi;
  let keyFile;
  let savedEnv;

  function writeClientSecret(dir, clientId, clientSecret) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(dir, 'client_secret.json'),
      JSON.stringify({ installed: { client_id: clientId, client_secret: clientSecret, project_id: 'synthetic-project' } }),
      { mode: 0o600 },
    );
  }

  function makeBrainApi(handle) {
    return {
      getDb: () => handle,
      upsertModelProvider: ({ id, name, type, baseUrl, apiKeyEncrypted, authMethod }) => {
        const sealed = apiKeyEncrypted ? providerKey.sealProviderKey(apiKeyEncrypted, { db: handle }) : null;
        handle.prepare(
          'INSERT INTO model_providers (id, name, type, base_url, api_key_encrypted, auth_method) VALUES (?, ?, ?, ?, ?, ?) '
          + 'ON CONFLICT(id) DO UPDATE SET name = excluded.name, type = excluded.type, base_url = excluded.base_url, '
          + 'api_key_encrypted = excluded.api_key_encrypted, auth_method = excluded.auth_method',
        ).run(id, name, type, baseUrl || null, sealed, authMethod || null);
      },
      getModelProvider: (id) => {
        const row = handle.prepare('SELECT * FROM model_providers WHERE id = ?').get(id);
        if (!row) return null;
        return { ...row, api_key_encrypted: row.api_key_encrypted ? providerKey.openProviderKey(row.api_key_encrypted, { db: handle }) : row.api_key_encrypted };
      },
      deleteModelProvider: (id) => handle.prepare('DELETE FROM model_providers WHERE id = ?').run(id).changes,
    };
  }

  function seedProvider({ id, name, type, baseUrl = null, apiKey = null, caPem = null }) {
    db.prepare(
      'INSERT INTO model_providers (id, name, type, base_url, api_key_encrypted, auth_method, ca_cert_pem) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, name, type, baseUrl, apiKey ? providerKey.sealProviderKey(apiKey, { db }) : null, 'api_key', caPem);
  }

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-pool-cred-api-'));
    tmpHome = path.join(tmpRoot, 'home');
    fs.mkdirSync(tmpHome, { recursive: true });
    configDir = path.join(tmpRoot, 'gws-config');

    savedEnv = {
      HOME: process.env.HOME,
      MEMDA_GWS_PROFILES: process.env.MEMDA_GWS_PROFILES,
      MEMDA_GWS_PROFILES_FILE: process.env.MEMDA_GWS_PROFILES_FILE,
    };
    process.env.HOME = tmpHome;
    writeClientSecret(configDir, CLIENT_ID, CLIENT_SECRET);
    process.env.MEMDA_GWS_PROFILES = JSON.stringify([{ id: 'test', label: 'Test gws', configDir }]);
    process.env.MEMDA_GWS_PROFILES_FILE = path.join(tmpHome, 'no-profiles.json');

    // A temp provider key + a sqlite brain beside it, so `{ db }` resolves the SAME key file.
    keyFile = path.join(tmpRoot, 'keys', 'provider.key');
    fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(keyFile, crypto.randomBytes(32), { mode: 0o600 });

    db = new Database(path.join(tmpRoot, 'brain.sqlite'));
    db.exec('CREATE TABLE IF NOT EXISTS model_providers (id TEXT PRIMARY KEY, name TEXT, type TEXT, base_url TEXT, api_key_encrypted TEXT, auth_method TEXT, ca_cert_pem TEXT)');
    brainApi = makeBrainApi(db);
  });

  after(() => {
    try { db.close(); } catch { /* expected: a setup failure may leave the handle already closed */ }
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    db.exec('DELETE FROM model_providers');
    fs.rmSync(path.join(configDir, 'accounts'), { recursive: true, force: true });
  });

  function makeCredReq(method, { body, proof = true, token = TOKEN } = {}) {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const req = Readable.from(chunks);
    req.method = method;
    req.headers = {};
    if (proof) req.headers[INTERNAL_CALLER_PROOF_HEADER] = internalCallerProof(token);
    return req;
  }

  async function callCred(method, pathname, { body, isLoopback = true, proof = true, token = TOKEN } = {}) {
    const req = makeCredReq(method, { body, proof, token });
    let status = 0;
    let payload = null;
    const res = {
      writeHead(code) { status = code; },
      end(raw) { payload = raw ? JSON.parse(raw) : null; },
      setHeader() {},
      once() {},
      removeListener() {},
    };
    const handled = handlePoolCredentialsApi(req, res, new URL(`http://localhost${pathname}`), {
      isLoopbackRequest: () => isLoopback,
      token,
      brainApi,
    });
    await new Promise((resolve) => setImmediate(resolve));
    return { handled, status, payload };
  }

  const pCred = (group, verb) => `${POOL_CREDENTIALS_PREFIX}/${group}/${verb}`;

  // The five route shapes, per group, with a minimal body where the verb needs one.
  const ALL_ROUTES = [
    ['GET', pCred('google', 'list'), undefined],
    ['POST', pCred('google', 'export'), { itemKey: `google:${EMAIL}` }],
    ['POST', pCred('google', 'import'), { itemKey: `google:${EMAIL}`, bundle: { email: EMAIL, authorized_user: { refresh_token: REFRESH } } }],
    ['POST', pCred('google', 'remove'), { itemKey: `google:${EMAIL}` }],
    ['GET', pCred('google', 'health'), undefined],
    ['GET', pCred('ai_keys', 'list'), undefined],
    ['POST', pCred('ai_keys', 'export'), { itemKey: 'ai_keys:openai-1' }],
    ['POST', pCred('ai_keys', 'import'), { itemKey: 'ai_keys:openai-1', bundle: { id: 'openai-1', type: 'openai', name: 'OpenAI', api_key: API_KEY } }],
    ['POST', pCred('ai_keys', 'remove'), { itemKey: 'ai_keys:openai-1' }],
    ['GET', pCred('ai_keys', 'health'), undefined],
  ];

  test('a non-loopback caller is refused 403 export_loopback_only on EVERY route', async () => {
    for (const [method, pathname, body] of ALL_ROUTES) {
      const out = await callCred(method, pathname, { body, isLoopback: false });
      assert.equal(out.handled, true, `${method} ${pathname} is claimed by this family`);
      assert.equal(out.status, 403, `${method} ${pathname} -> 403`);
      assert.equal(out.payload.code, 'export_loopback_only');
    }
  });

  test('a loopback caller WITHOUT the internal-caller proof is refused 403 on EVERY route', async () => {
    for (const [method, pathname, body] of ALL_ROUTES) {
      const out = await callCred(method, pathname, { body, proof: false });
      assert.equal(out.status, 403, `${method} ${pathname} -> 403`);
      assert.equal(out.payload.code, 'export_loopback_only');
    }
  });

  test('a loopback + proof caller is served, and an unclaimed path is not this family', async () => {
    const other = await callCred('GET', '/api/pool/config');
    assert.equal(other.handled, false);

    const health = await callCred('GET', pCred('google', 'health'));
    assert.equal(health.handled, true);
    assert.equal(health.status, 200);
    assert.equal(health.payload.group, 'google');
    assert.equal(health.payload.ok, true);
  });

  test('ai_keys import seals the key under this machine\'s key (v1:) and leaves provider.key bytes unchanged', async () => {
    const before = fs.readFileSync(keyFile);
    const imp = await callCred('POST', pCred('ai_keys', 'import'), {
      body: { itemKey: 'ai_keys:openai-1', bundle: { id: 'openai-1', type: 'openai', name: 'OpenAI', base_url: 'https://api.openai.com/v1', auth_method: 'api_key', api_key: API_KEY } },
    });
    assert.equal(imp.status, 200, JSON.stringify(imp.payload));
    assert.deepEqual(imp.payload, { ok: true, itemKey: 'ai_keys:openai-1' });

    const stored = db.prepare('SELECT api_key_encrypted FROM model_providers WHERE id = ?').get('openai-1');
    assert.match(stored.api_key_encrypted, /^v1:/, 'the stored value is sealed under this machine key');
    assert.notEqual(stored.api_key_encrypted, API_KEY, 'the plaintext is never stored');
    assert.equal(providerKey.openProviderKey(stored.api_key_encrypted, { db }), API_KEY, 'and it opens back to the same key');

    assert.deepEqual(fs.readFileSync(keyFile), before, 'keys/provider.key bytes are unchanged');
  });

  test('a local runtime and a CA/cert row are never listed or exported', async () => {
    seedProvider({ id: 'ollama-local', name: 'Ollama (Local)', type: 'ollama', baseUrl: 'http://127.0.0.1:11434' });
    seedProvider({ id: 'lmstudio', name: 'LM Studio', type: 'lmstudio', baseUrl: 'http://localhost:1234/v1' });
    seedProvider({ id: 'loopback-openai', name: 'Local OpenAI', type: 'openai', baseUrl: 'http://127.0.0.1:8080/v1', apiKey: API_KEY });
    seedProvider({ id: 'ca-row', name: 'Corp CA', type: 'openai', baseUrl: 'https://corp.example.test/v1', apiKey: API_KEY, caPem: '-----BEGIN CERTIFICATE-----\nsynthetic\n-----END CERTIFICATE-----' });
    seedProvider({ id: 'cloud-openai', name: 'OpenAI', type: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: API_KEY });

    const list = await callCred('GET', pCred('ai_keys', 'list'));
    assert.equal(list.status, 200);
    const keys = list.payload.items.map((i) => i.itemKey);
    assert.deepEqual(keys, ['ai_keys:cloud-openai'], 'only the real cloud provider is listed');

    for (const id of ['ollama-local', 'lmstudio', 'loopback-openai', 'ca-row']) {
      const ex = await callCred('POST', pCred('ai_keys', 'export'), { body: { itemKey: `ai_keys:${id}` } });
      assert.equal(ex.status, 404, `${id} is not exported`);
      assert.equal(ex.payload.code, 'not_exportable');
    }

    const ok = await callCred('POST', pCred('ai_keys', 'export'), { body: { itemKey: 'ai_keys:cloud-openai' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.payload.bundle.api_key, API_KEY, 'the real provider exports its plaintext key to a proven caller');
  });

  test('a google import makes listAccounts() (what the gws accounts route reads) list the email', async () => {
    const setup = require('../skills/_bundled/gws-workspace/setup');
    assert.ok(!setup.listAccounts().some((a) => a.email === EMAIL), 'not present before the import');

    const imp = await callCred('POST', pCred('google', 'import'), {
      body: {
        itemKey: `google:${EMAIL}`,
        bundle: { email: EMAIL, authorized_user: { refresh_token: REFRESH, client_id: CLIENT_ID, client_secret: CLIENT_SECRET }, client: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET } },
      },
    });
    assert.equal(imp.status, 200, JSON.stringify(imp.payload));

    const accounts = setup.listAccounts();
    assert.ok(accounts.some((a) => a.email === EMAIL), 'listAccounts() now lists the imported email');

    const list = await callCred('GET', pCred('google', 'list'));
    assert.ok(list.payload.items.some((i) => i.itemKey === `google:${EMAIL}`), 'the route lists it too');

    const ex = await callCred('POST', pCred('google', 'export'), { body: { itemKey: `google:${EMAIL}` } });
    assert.equal(ex.status, 200);
    assert.equal(ex.payload.bundle.authorized_user.refresh_token, REFRESH);
    assert.equal(ex.payload.bundle.client.client_id, CLIENT_ID);

    const rm = await callCred('POST', pCred('google', 'remove'), { body: { itemKey: `google:${EMAIL}` } });
    assert.equal(rm.status, 200);
    assert.equal(rm.payload.removed, true);
    assert.ok(!setup.listAccounts().some((a) => a.email === EMAIL), 'removed');
  });

  test('a refresh token bound to a DIFFERENT OAuth client is refused client_mismatch', async () => {
    const imp = await callCred('POST', pCred('google', 'import'), {
      body: {
        itemKey: `google:${EMAIL}`,
        bundle: { email: EMAIL, authorized_user: { refresh_token: REFRESH, client_id: 'other-client.apps.googleusercontent.com' }, client: { client_id: 'other-client.apps.googleusercontent.com' } },
      },
    });
    assert.equal(imp.status, 409, JSON.stringify(imp.payload));
    assert.equal(imp.payload.code, 'client_mismatch');
    assert.ok(!fs.existsSync(path.join(configDir, 'accounts', `${EMAIL}.json`)), 'nothing was written');
  });

  test('invalid inputs are refused with a named code', async () => {
    const badKey = await callCred('POST', pCred('ai_keys', 'export'), { body: { itemKey: 'nope' } });
    assert.equal(badKey.status, 400);
    assert.equal(badKey.payload.code, 'invalid_item_key');

    const badBundle = await callCred('POST', pCred('ai_keys', 'import'), { body: { itemKey: 'ai_keys:x', bundle: null } });
    assert.equal(badBundle.status, 400);
    assert.equal(badBundle.payload.code, 'invalid_bundle');

    const notFound = await callCred('POST', pCred('ai_keys', 'export'), { body: { itemKey: 'ai_keys:missing' } });
    assert.equal(notFound.status, 404);
  });

  // The export route hands a plaintext secret back in the RESPONSE only — never a log line.
  // A random canary makes the assertion unambiguous; console + stdout/stderr are captured for the call.
  test('the export route never logs its body (refresh-token / api-key canary)', async () => {
    const canaryEmail = `canary-${crypto.randomBytes(6).toString('hex')}@example.test`;
    const canaryRefresh = `canary-refresh-${crypto.randomBytes(12).toString('hex')}`;
    const canaryKey = `canary-key-${crypto.randomBytes(12).toString('hex')}`;

    await callCred('POST', pCred('google', 'import'), {
      body: { itemKey: `google:${canaryEmail}`, bundle: { email: canaryEmail, authorized_user: { refresh_token: canaryRefresh, client_id: CLIENT_ID, client_secret: CLIENT_SECRET }, client: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET } } },
    });
    await callCred('POST', pCred('ai_keys', 'import'), {
      body: { itemKey: 'ai_keys:canary', bundle: { id: 'canary', type: 'openai', name: 'Canary', base_url: 'https://api.openai.com/v1', api_key: canaryKey } },
    });

    const seen = [];
    const orig = {};
    for (const m of ['log', 'info', 'warn', 'error', 'debug']) { orig[m] = console[m]; console[m] = (...a) => { seen.push(a.map((x) => (x && x.stack) || String(x)).join(' ')); }; }
    const sw = process.stdout.write; const ew = process.stderr.write;
    process.stdout.write = (chunk) => { seen.push(String(chunk)); return true; };
    process.stderr.write = (chunk) => { seen.push(String(chunk)); return true; };
    let gEx; let kEx;
    try {
      gEx = await callCred('POST', pCred('google', 'export'), { body: { itemKey: `google:${canaryEmail}` } });
      kEx = await callCred('POST', pCred('ai_keys', 'export'), { body: { itemKey: 'ai_keys:canary' } });
    } finally {
      for (const m of ['log', 'info', 'warn', 'error', 'debug']) console[m] = orig[m];
      process.stdout.write = sw; process.stderr.write = ew;
    }

    assert.equal(gEx.status, 200);
    assert.equal(gEx.payload.bundle.authorized_user.refresh_token, canaryRefresh, 'the refresh token crosses only the response body');
    assert.equal(kEx.status, 200);
    assert.equal(kEx.payload.bundle.api_key, canaryKey, 'the api key crosses only the response body');
    const log = seen.join('\n');
    assert.ok(!log.includes(canaryRefresh), 'no captured log carries the refresh token');
    assert.ok(!log.includes(canaryKey), 'no captured log carries the api key');
  });
});
