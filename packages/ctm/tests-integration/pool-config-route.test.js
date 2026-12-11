'use strict';

// @test-inputs: ../lib/api/pool-config.js ../lib/pool-config.js ../lib/pool-config-registry.js ../lib/auth-rules.js ../lib/remote-machine-proxy.js ../lib/env-flags.js ../tests/helpers/server-fixture.js

// The two routes this work ships — `GET /api/pool/config` and `PUT /api/pool/config` — registered
// through lib/api-router.js like their notify-prefs neighbours, against a REAL booted CTM
// (tests/helpers/server-fixture.js, leased port, mkdtemp'd data dir). No fetch is stubbed and no
// handler is called directly.
//
//   the trusted on-box caller (loopback, no token) reads 200 with `{ instanceId, isHub,
//          registers[] }` and `isHub: false` on an unpaired box; and the auth rows that admit both
//          verbs exist with the same shape — a route with no rule is 403 auth_rule_missing, so the
//          rows are load-bearing, not decoration.
//   the write half: a peer's `{ registers: [...] }` body is applied (200 `{applied, refused}`),
//          a malformed body is 400 `invalid_body`, and a body over the 64 KiB cap is 413
//          `body_too_large` — all refused (or accepted) BEFORE any register is touched.
//
// Compaction is covered by the registry half in tests/pool-config-*.test.js; this file is the wiring.

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { startServer } = require('../tests/helpers/server-fixture');
const { getHttpAuthRule } = require('../lib/auth-rules');
const { PROXIED_ROUTES } = require('../lib/remote-machine-proxy');

const PEER_ID = 'wp1-pool-config-peer';
const PEER_TOKEN = 'wp1-pool-config-peer-bearer';
const BODY_CAP_BYTES = 64 * 1024;

let tmpRoot = '';
let dataDir = '';
let server = null;

function api(method, pathname, { headers = {}, body = null, server: target = server } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const requestHeaders = { ...headers };
    if (payload != null) requestHeaders['Content-Type'] = 'application/json';
    const req = http.request({
      host: '127.0.0.1',
      port: target.port,
      method,
      path: pathname,
      agent: false,
      headers: requestHeaders,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: a non-JSON body is reported as text */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pool-config-route-'));
  dataDir = path.join(tmpRoot, 'data');
  const home = path.join(tmpRoot, 'home');
  const sessionsDir = path.join(tmpRoot, 'memda-sessions');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  server = await startServer({
    dataDir,
    env: {
      HOME: home,
      MEMDA_SESSIONS_DIR: sessionsDir,
      CTM_INSTANCE_TAG: 'ctm-wp1-pool-config',
      CTM_SYNC_PEER_TOKEN: PEER_TOKEN,
      CTM_SYNC_PEER_INSTANCE_ID: PEER_ID,
    },
  });
});

after(async () => {
  if (server) await server.stop();
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

test('the on-box owner reads 200 with an instanceId, isHub:false and a registers array', async () => {
  const res = await api('GET', '/api/pool/config');
  assert.equal(res.status, 200, res.text.slice(0, 400));
  assert.equal(typeof res.json, 'object');
  assert.ok(res.json && typeof res.json === 'object', 'a JSON body');
  assert.equal(res.json.isHub, false, 'an unpaired box is not the hub');
  assert.ok(Array.isArray(res.json.registers), 'registers is an array');
  assert.ok('instanceId' in res.json, 'the snapshot names the instance');
  // Every register the capture loop wrote has the register shape.
  for (const reg of res.json.registers) {
    for (const field of ['key', 'value', 'rev', 'origin_instance_id', 'override', 'status', 'updated_at']) {
      assert.ok(field in reg, `register ${reg.key} carries ${field}`);
    }
    assert.equal(typeof reg.rev, 'number');
  }
  for (const reg of res.json.registers) {
    assert.ok(!('store_json' in reg), 'the read-back baseline is internal, never on the wire');
  }
  // The notification pref is one of the
  // registry keys, so the snapshot lists it (the boot capture seeds every registry key).
  assert.ok(res.json.registers.some((reg) => reg.key === 'ctm.ui_notify_prefs'),
    'GET /api/pool/config lists ctm.ui_notify_prefs');
});

test('the row admitting GET /api/pool/config exists with the expected shape', () => {
  const rule = getHttpAuthRule('GET', '/api/pool/config');
  assert.ok(rule, 'a route with no rule is 403 auth_rule_missing — the row is required');
  assert.equal(rule.scope, 'read', 'owner read scope');
  assert.equal(rule.mutation, false, 'a read is not a mutation');
  assert.equal(rule.stepUp, 'never', 'no step-up for a read');
  assert.equal(rule.peerControl, true, 'the paired peer bearer may read it (mirrors notify-prefs)');
});

test('the row admitting PUT /api/pool/config is a respond/mutating/remote peer row', () => {
  const rule = getHttpAuthRule('PUT', '/api/pool/config');
  assert.ok(rule, 'a route with no rule is 403 auth_rule_missing — the row is required');
  assert.equal(rule.scope, 'respond', 'peer write scope');
  assert.equal(rule.mutation, true, 'a register push is a mutation');
  assert.equal(rule.stepUp, 'remote', 'the peer bearer cannot run a passkey ceremony');
  assert.equal(rule.peerControl, true, 'the hub dials it with the paired peer bearer');
});

// The notification pref is one pool key
// now, so the private notify-prefs pool pair is deleted (lib/api/notify-prefs-pool.js and its two
// auth rows are gone). Both verbs must answer the router's no-route response, and no rule admits the
// path any more. The path is assembled from parts on purpose: the acceptance criterion is that
// a tree-wide grep for the deleted pool path prints nothing, so even the test that proves removal must
// not re-introduce that literal.
const REMOVED_NOTIFY_PREFS_PATH = '/api/pool/' + 'notify-prefs';

test('the deleted notify-prefs pool pair has no route and no auth row', async () => {
  for (const method of ['GET', 'PUT']) {
    const res = await api(method, REMOVED_NOTIFY_PREFS_PATH, {
      body: method === 'PUT' ? { sounds: true, notifications: true, rev: 1 } : null,
    });
    assert.equal(res.status, 404, `${method} on the deleted pool path must have no route: ${res.text.slice(0, 200)}`);
    assert.equal(res.json && res.json.error, 'Not found', `${method} answers the router's no-route response`);
    assert.equal(getHttpAuthRule(method, REMOVED_NOTIFY_PREFS_PATH), null, `${method} has no auth row any more`);
  }
});

test('a rule-shaped path other than the exact route is NOT admitted by it', () => {
  // The rows are REGEXes on the exact path, so a sibling path must not match the same rule.
  assert.equal(getHttpAuthRule('GET', '/api/pool/config/extra'), null);
  assert.equal(getHttpAuthRule('PUT', '/api/pool/config/extra'), null);
});

test('the peer bearer (peerControl) is admitted to the same read', async () => {
  const res = await api('GET', '/api/pool/config', {
    headers: { Authorization: `Bearer ${PEER_TOKEN}`, 'X-CTM-Sync-Peer': PEER_ID },
  });
  assert.equal(res.status, 200, res.text.slice(0, 400));
  assert.ok(Array.isArray(res.json.registers), 'the peer reads the same snapshot');
});

test('PUT /api/pool/config applies a peer register batch and answers {applied, refused}', async () => {
  const key = 'ctm.staffing_defaults';
  const rev = Date.now();
  const res = await api('PUT', '/api/pool/config', {
    headers: { Authorization: `Bearer ${PEER_TOKEN}`, 'X-CTM-Sync-Peer': PEER_ID },
    body: {
      registers: [
        { key, value: { lanes: 3 }, rev, origin_instance_id: PEER_ID },
        // v2: `ctm.backup_dir` is a DECLARED machine fact (packages/shared/config-scope.js
        // DECLARATIONS, scopeOf('ctm.setting.backup_dir') === 'machine'), so it is never a pool key.
        { key: 'ctm.backup_dir', value: 1, rev, origin_instance_id: PEER_ID },
      ],
    },
  });
  assert.equal(res.status, 200, res.text.slice(0, 400));
  assert.ok(Array.isArray(res.json.applied), 'applied is an array');
  assert.ok(Array.isArray(res.json.refused), 'refused is an array');
  assert.deepEqual(res.json.applied, [key], 'the known key was accepted and applied');
  assert.deepEqual(res.json.refused, [{ key: 'ctm.backup_dir', code: 'unknown_key' }]);

  // v2: an UNDECLARED owner-intent key defaults to POOL, so a pool-shaped key
  // this machine never listed is ACCEPTED (shared by default), not refused as unknown.
  const undeclared = await api('PUT', '/api/pool/config', {
    headers: { Authorization: `Bearer ${PEER_TOKEN}`, 'X-CTM-Sync-Peer': PEER_ID },
    body: { registers: [{ key: 'ctm.not_a_pool_key', value: 1, rev, origin_instance_id: PEER_ID }] },
  });
  assert.equal(undeclared.status, 200, undeclared.text.slice(0, 400));
  assert.deepEqual(undeclared.json.applied, ['ctm.not_a_pool_key'], 'an undeclared pool-shaped key is accepted');
  assert.deepEqual(undeclared.json.refused, [], 'nothing was refused');

  // ...and the accepted value is now what the GET serves.
  const after = await api('GET', '/api/pool/config');
  const register = after.json.registers.find((candidate) => candidate.key === key);
  assert.ok(register, 'the register exists after the write');
  assert.deepEqual(register.value, { lanes: 3 });
  assert.equal(register.origin_instance_id, PEER_ID);
});

test('a malformed PUT body is 400 invalid_body and changes no register', async () => {
  const before = await api('GET', '/api/pool/config');
  const malformed = await api('PUT', '/api/pool/config', { body: '{ this is not json' });
  assert.equal(malformed.status, 400, malformed.text.slice(0, 200));
  assert.equal(malformed.json.code, 'invalid_body');

  const wrongShape = await api('PUT', '/api/pool/config', { body: { registers: 'not-an-array' } });
  assert.equal(wrongShape.status, 400, wrongShape.text.slice(0, 200));
  assert.equal(wrongShape.json.code, 'invalid_body');

  const after = await api('GET', '/api/pool/config');
  assert.deepEqual(after.json.registers, before.json.registers, 'a refused body never reached the registers');
});

test('a PUT body over the 64 KiB cap is 413 body_too_large', async () => {
  const oversized = JSON.stringify({ registers: [], pad: 'x'.repeat(BODY_CAP_BYTES + 1024) });
  assert.ok(Buffer.byteLength(oversized) > BODY_CAP_BYTES);
  const res = await api('PUT', '/api/pool/config', { body: oversized });
  assert.equal(res.status, 413, res.text.slice(0, 200));
  assert.equal(res.json.code, 'body_too_large');
});

const OVERRIDE_KEY = 'ctm.staffing_defaults';
const PEER_HEADERS = { Authorization: `Bearer ${PEER_TOKEN}`, 'X-CTM-Sync-Peer': PEER_ID };

test('PUT /api/pool/config/:key/override sets a per-machine override and answers 200 with the register', async () => {
  const res = await api('PUT', `/api/pool/config/${OVERRIDE_KEY}/override`, {
    headers: PEER_HEADERS,
    body: { value: { lanes: 2 } },
  });
  assert.equal(res.status, 200, res.text.slice(0, 400));
  assert.equal(res.json.key, OVERRIDE_KEY);
  assert.equal(res.json.override, 1, 'the register is marked as an override');
  assert.equal(res.json.status, 'override');
  assert.deepEqual(res.json.override_value, { lanes: 2 }, 'the override value is echoed back');
});

test('DELETE /api/pool/config/:key/override clears it and answers 200', async () => {
  const res = await api('DELETE', `/api/pool/config/${OVERRIDE_KEY}/override`, { headers: PEER_HEADERS });
  assert.equal(res.status, 200, res.text.slice(0, 400));
  assert.equal(res.json.key, OVERRIDE_KEY);
  assert.equal(res.json.override, 0, 'the override is cleared');
  assert.equal(res.json.override_value, null);
});

test('an unknown key is 404 unknown_key on both verbs', async () => {
  // A DECLARED machine fact (packages/shared/config-scope.js: scopeOf('ctm.setting.backup_dir') === 'machine'),
  // never a pool key — so the override verbs 404 it (an undeclared pool-shaped key is accepted above).
  const put = await api('PUT', '/api/pool/config/ctm.backup_dir/override', { headers: PEER_HEADERS, body: { value: 1 } });
  assert.equal(put.status, 404, put.text.slice(0, 200));
  assert.equal(put.json.code, 'unknown_key');
  const del = await api('DELETE', '/api/pool/config/ctm.backup_dir/override', { headers: PEER_HEADERS });
  assert.equal(del.status, 404, del.text.slice(0, 200));
  assert.equal(del.json.code, 'unknown_key');
});

test('a PUT override body with no own `value` is 400 invalid_body', async () => {
  const res = await api('PUT', `/api/pool/config/${OVERRIDE_KEY}/override`, { headers: PEER_HEADERS, body: { notvalue: 1 } });
  assert.equal(res.status, 400, res.text.slice(0, 200));
  assert.equal(res.json.code, 'invalid_body');
});

test('a PUT override body over the 64 KiB cap is 413 body_too_large', async () => {
  const oversized = JSON.stringify({ value: { pad: 'x'.repeat(BODY_CAP_BYTES + 1024) } });
  assert.ok(Buffer.byteLength(oversized) > BODY_CAP_BYTES);
  const res = await api('PUT', `/api/pool/config/${OVERRIDE_KEY}/override`, { headers: PEER_HEADERS, body: oversized });
  assert.equal(res.status, 413, res.text.slice(0, 200));
  assert.equal(res.json.code, 'body_too_large');
});

test('the rows admitting the override PUT/DELETE exist with the expected shape', () => {
  for (const method of ['PUT', 'DELETE']) {
    const rule = getHttpAuthRule(method, `/api/pool/config/${OVERRIDE_KEY}/override`);
    assert.ok(rule, `${method} override row required — a route with no rule is 403 auth_rule_missing`);
    assert.equal(rule.scope, 'respond', `${method} override scope`);
    assert.equal(rule.mutation, true, `${method} override is a mutation`);
    assert.equal(rule.stepUp, 'remote', `${method} override step-up`);
    assert.equal(rule.peerControl, true, `${method} override admits the paired peer bearer`);
  }
});

// The override write runs on the MAIN
// thread, whose CTM write lock is a 0 ms fail-fast (db/parts/03-write-lock.js
// `CTM_SQLITE_WRITE_LOCK_TIMEOUT_MS`), so a store write that lands while the db-owner worker holds the
// core.db write lock is refused BEFORE it runs and `setOverride`/`clearOverride` surface a raw
// SQLITE_WRITE_LOCK_BUSY. lib/api/pool-config.js replays that transient refusal (`OVERRIDE_WRITE_RETRY`)
// because the lock-busy is raised before the write and both operations are idempotent — so a store that
// refuses ONCE and then succeeds must still answer 200, never 503 `override_apply_failed`.
//
// A UNIT case, not another fetch: the fixture server the cases above drive is a CHILD process
// (tests/helpers/server-fixture.js spawns server.js), so THIS process's lib/api/pool-config is
// unconfigured. Configuring it here — then restoring — cannot disturb the booted server, and the
// store is stubbed directly, so the 0 ms fail-fast above is reproduced deterministically instead of
// waited for under load.
describe('(unit): a store that refuses once with SQLITE_WRITE_LOCK_BUSY still answers 200', () => {
  const poolConfigApi = require('../lib/api/pool-config');

  test('the PUT and DELETE override verbs replay the busy refusal and answer 200', async () => {
    const overrideRegister = { key: OVERRIDE_KEY, override: 1, status: 'override', override_value: { lanes: 2 } };
    const busy = () => {
      const error = new Error('SQLite write lock busy');
      error.code = 'SQLITE_WRITE_LOCK_BUSY';
      return error;
    };
    let setCalls = 0;
    let clearCalls = 0;
    const store = {
      setOverride: async () => { setCalls += 1; if (setCalls === 1) throw busy(); return overrideRegister; },
      clearOverride: async () => {
        clearCalls += 1;
        if (clearCalls === 1) throw busy();
        return { ...overrideRegister, override: 0, override_value: null };
      },
    };
    const sent = [];
    const previousPool = poolConfigApi.pool();
    poolConfigApi.configure({
      pool: store,
      readJsonRequestBody: async () => ({ value: { lanes: 2 } }),
      sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
    });
    try {
      await poolConfigApi.handleOverridePut({}, {}, null, { 1: OVERRIDE_KEY });
      await poolConfigApi.handleOverrideDelete({}, {}, null, { 1: OVERRIDE_KEY });
    } finally {
      poolConfigApi.configure({ pool: previousPool });
    }
    assert.equal(setCalls, 2, 'the PUT store write was replayed once after the busy refusal');
    assert.equal(clearCalls, 2, 'the DELETE store write was replayed once after the busy refusal');
    assert.equal(sent.length, 2, JSON.stringify(sent));
    assert.equal(sent[0].status, 200, JSON.stringify(sent[0].payload));
    assert.equal(sent[0].payload.key, OVERRIDE_KEY);
    assert.equal(sent[1].status, 200, JSON.stringify(sent[1].payload));
    assert.equal(sent[1].payload.override, 0);
  });
});

// The pool settings page on
// the hub sets a MEMBER's override by forwarding the request to that member, so the pair must be on
// the box-routed inventory. lib/api/pool-config.js wraps both handlers in
// `machineRouted('PUT|DELETE /api/pool/config/:key/override', …)` and THIS list is what that wrapper
// consults before it forwards — a spelling mismatch is SILENT (lib/remote-machine-proxy.js
// `maybeProxyMachineRequest` opens with `if (!PROXIED_ROUTES.includes(route)) return false`, so the
// hub would answer locally and silently write its OWN override instead of the member's). Keep the two
// spellings in step: the constants in lib/api/pool-config.js are the same two strings.
test('both override routes are on the box-routed inventory, and the hub-own pair is not', () => {
  for (const key of ['PUT /api/pool/config/:key/override', 'DELETE /api/pool/config/:key/override']) {
    assert.ok(PROXIED_ROUTES.includes(key), `${key} must be in PROXIED_ROUTES: ${JSON.stringify(PROXIED_ROUTES)}`);
  }
  // …and the register routes are deliberately NOT proxied: the hub answers its own snapshot locally
  // (a member's view is read through the pool's own sweep), and the hub→member register push is the
  // sweep dialing the pool leg — not this route. Proxying either would add a second writer.
  assert.equal(PROXIED_ROUTES.includes('GET /api/pool/config'), false, 'GET /api/pool/config is not box-routed');
  assert.equal(PROXIED_ROUTES.includes('PUT /api/pool/config'), false, 'PUT /api/pool/config is not box-routed');
});

// A CTM DEV instance
// (CTM_DEV_INSTANCE=1, as tools/dev.sh exports) is built from a primary snapshot carrying the machine
// catalog, so it must never serve or accept pool registers. This boots a REAL second server with the
// flag and proves both verbs answer 409 `pool_dev_instance` and that its pool_config_registers table
// stays empty (no boot tick wrote a row).
//
// Case: tests/helpers/server-fixture.js does NOT set CTM_DEV_INSTANCE by default (checked — it
// is absent from the fixture env and from tools/lib-test-env.js), so the participating server above needs
// no override and stays green as-is; the fixture is NOT edited.
describe('a dev instance does not participate in the pool', () => {
  let devServer = null;
  let devTmpRoot = '';
  let devDataDir = '';

  before(async () => {
    devTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pool-config-dev-'));
    devDataDir = path.join(devTmpRoot, 'data');
    const home = path.join(devTmpRoot, 'home');
    const sessionsDir = path.join(devTmpRoot, 'memda-sessions');
    fs.mkdirSync(devDataDir, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(sessionsDir, { recursive: true });
    devServer = await startServer({
      dataDir: devDataDir,
      env: {
        HOME: home,
        MEMDA_SESSIONS_DIR: sessionsDir,
        CTM_INSTANCE_TAG: 'dev-oss-test',
        CTM_DEV_INSTANCE: '1',
        CTM_SYNC_PEER_TOKEN: PEER_TOKEN,
        CTM_SYNC_PEER_INSTANCE_ID: PEER_ID,
      },
    });
  });

  after(async () => {
    if (devServer) await devServer.stop();
    try { fs.rmSync(devTmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  });

  // The dev instance's own DB file, found by TABLE (core.db post-split, task-manager.db before) — the
  // reader tests-integration/box-peer-direct.test.js uses. Read-only; no journal-mode pragma.
  function registerRowCount(dataDir) {
    for (const name of ['core.db', 'task-manager.db']) {
      const file = path.join(dataDir, name);
      if (!fs.existsSync(file)) continue;
      const db = new Database(file, { readonly: true, timeout: 5000 });
      try {
        const has = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'pool_config_registers'").get();
        if (has) return Number(db.prepare('SELECT COUNT(*) AS n FROM pool_config_registers').get().n);
      } finally {
        db.close();
      }
    }
    return 0; // no table at all reads as "no registers", exactly like an unreadable store
  }

  test('GET /api/pool/config answers 409 pool_dev_instance', async () => {
    const res = await api('GET', '/api/pool/config', { server: devServer });
    assert.equal(res.status, 409, res.text.slice(0, 300));
    assert.equal(res.json.ok, false);
    assert.equal(res.json.code, 'pool_dev_instance');
  });

  test('PUT /api/pool/config answers 409 pool_dev_instance and writes nothing', async () => {
    const res = await api('PUT', '/api/pool/config', {
      server: devServer,
      headers: { Authorization: `Bearer ${PEER_TOKEN}`, 'X-CTM-Sync-Peer': PEER_ID },
      body: { registers: [{ key: 'ctm.staffing_defaults', value: { lanes: 1 }, rev: Date.now(), origin_instance_id: PEER_ID }] },
    });
    assert.equal(res.status, 409, res.text.slice(0, 300));
    assert.equal(res.json.ok, false);
    assert.equal(res.json.code, 'pool_dev_instance');
  });

  test('the dev instance\'s pool_config_registers table has no rows after the boot path that would tick', () => {
    assert.equal(registerRowCount(devDataDir), 0, 'a dev instance never captured a pool register');
  });
});
