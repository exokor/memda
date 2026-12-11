'use strict';

// Core ships NO default relay — the relay's tenant origin is PLUGIN config.
//
// The store's default is read at call time from the plugin host
// (`packages/shared/plugin-host` `defaultManagedTunnelOrigin()`, registered by a plugin through
// `api.network.addManagedTunnelSuffix(suffix, { label, defaultOrigin })`), so:
//   (a) a core build with no plugin stores '' and reports relay configured:false / 'unavailable';
//   (b) a plugin-supplied default seeds a NEW row and shows up in the status payload;
//   (c) an EXISTING row whose relay/mobile URL is '' (what the migrator leaves behind after it
//       rewrites the legacy default origin) is re-seeded from the plugin default and PERSISTED;
//   (d) a custom relay_url is never touched.
//
// Placement: `tests/remote-relay-store.test.js` is frozen at its ceiling in
// `lint/file-size-freeze.json` (frozen files only shrink), so these cases live in this
// integration-tier file instead. The relay-store cases below boot nothing: one temp sqlite file per
// case and an mkdtemp'd fixture plugin dir.
//
// Settled here for the same reason —
// `tests-integration/remote-relay.test.js` is frozen at 1686 lines, so its two cases were moved
// into this file. Those two DO boot a server on a scheduler-leased port, through the shared
// `startServer` fixture, exactly as that file does.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const pluginHost = require('@memda/shared/plugin-host');
const relayStore = require('../lib/remote-relay-store');
const remoteProtocol = require('../lib/remote-relay-protocol');
const mobileAuthStore = require('../lib/mobile-auth-store');
const dbModule = require('../db');
const tempDb = require('../tests/helpers/temp-db');
const { startServer } = require('../tests/helpers/server-fixture');
const { hangGuardMsFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

const silent = { info() {}, warn() {}, error() {} };
const FIXTURE_ORIGIN = 'https://relay.fixture.test';

const tmpRoots = [];
function mkTempRoot(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tmpRoots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  }
  pluginHost.resetPluginHost();
});

test.afterEach(() => {
  // No test may leak a host state into the next one; `force` re-reads the registries from
  // scratch, so each case starts from "nothing registered".
  pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_NO_PLUGINS: '1' }, force: true });
});

// A fresh temp sqlite file per case (the store creates its own tables on first use).
function relayDb(t) {
  const db = new Database(path.join(mkTempRoot('wp-p4h-db-'), 'relay.db'));
  t.after(() => db.close());
  return db;
}

// A FIXTURE plugin (never the relay) that supplies its own default origin. `repoRoot: dir`
// keeps the in-tree plugins out, so the fixture is the only registration in the process.
function loadFixtureOriginPlugin() {
  const dir = mkTempRoot('wp-p4h-origin-');
  // The manifest value in package.json is required (the module export alone is not enough).
  fs.writeFileSync(path.join(dir, 'package.json'),
    JSON.stringify({ name: 'fixture-relay', version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: 'fixture-relay', apiVersion: 1, activate(api) {
    api.network.addManagedTunnelSuffix('.relay.fixture.test', { label: 'fixture', defaultOrigin: ${JSON.stringify(FIXTURE_ORIGIN)} });
  } };`);
  pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_PLUGINS: dir }, home: dir, repoRoot: dir, logger: silent, force: true });
  assert.equal(pluginHost.defaultManagedTunnelOrigin(), FIXTURE_ORIGIN, 'the fixture is the only registration');
}

test('(a): with no plugin there is no default relay origin at all', (t) => {
  pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_NO_PLUGINS: '1' }, force: true });
  assert.equal(pluginHost.defaultManagedTunnelOrigin(), '', 'core supplies no origin of its own');
  const db = relayDb(t);

  const instance = relayStore.getOrCreateInstance(db);
  assert.equal(instance.relay_url, '');
  assert.equal(instance.mobile_url, '');
  assert.deepEqual(
    { ...db.prepare('SELECT relay_url, mobile_url FROM ctm_remote_instances').get() },
    { relay_url: '', mobile_url: '' },
    'the empty values are what is STORED — nothing is invented',
  );

  const status = relayStore.buildRemoteStatus(db);
  assert.equal(status.configured, false);
  assert.equal(status.relay.status, 'unavailable');
  assert.equal(status.relay.url, '');
  assert.equal(status.relay.mobile_url, '');
  assert.equal(status.instance.relay_url, '');
  assert.equal(status.instance.mobile_url, '');
  assert.equal(status.pairing.relay_url, '');
  assert.equal(status.pairing.mobile_url, '');
  assert.equal(Object.values(status.relay).includes(null), false, 'no null in the relay block');
});

test('the degraded (write-lock-busy) snapshot carries the same "" values, never null', (t) => {
  pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_NO_PLUGINS: '1' }, force: true });
  const busy = () => { const err = new Error('SQLITE_BUSY: database is locked'); err.code = 'SQLITE_BUSY'; throw err; };
  const status = relayStore.buildRemoteStatus({ exec: busy, prepare: busy });
  assert.equal(status.degraded, true);
  assert.equal(status.relay.status, 'unavailable');
  assert.equal(status.relay.url, '');
  assert.equal(status.relay.mobile_url, '');
  assert.equal(status.pairing.relay_url, '');
  assert.equal(status.pairing.mobile_url, '');
});

test('(b): a plugin-supplied default origin seeds a new row and the status', (t) => {
  loadFixtureOriginPlugin();
  const db = relayDb(t);

  const instance = relayStore.getOrCreateInstance(db);
  assert.equal(instance.relay_url, FIXTURE_ORIGIN);
  assert.equal(instance.mobile_url, FIXTURE_ORIGIN);

  const status = relayStore.buildRemoteStatus(db);
  assert.equal(status.configured, true);
  assert.equal(status.relay.url, FIXTURE_ORIGIN);
  assert.equal(status.relay.mobile_url, FIXTURE_ORIGIN);
  assert.equal(status.relay.status, 'local_ready');
  assert.equal(status.pairing.relay_url, FIXTURE_ORIGIN);
});

test('(c): an EXISTING empty row is re-seeded from the plugin default and persisted', (t) => {
  // What the migrator leaves behind: a row whose relay/mobile URL held the legacy default
  // origin and was rewritten to ''.
  pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_NO_PLUGINS: '1' }, force: true });
  const db = relayDb(t);
  const created = relayStore.getOrCreateInstance(db);
  assert.equal(created.relay_url, '');

  loadFixtureOriginPlugin();
  const seeded = relayStore.getOrCreateInstance(db);
  assert.equal(seeded.relay_url, FIXTURE_ORIGIN, 'an existing row is seeded, not only a new one');
  assert.equal(seeded.mobile_url, FIXTURE_ORIGIN);
  assert.deepEqual(
    { ...db.prepare('SELECT relay_url, mobile_url FROM ctm_remote_instances WHERE id = ?').get(created.id) },
    { relay_url: FIXTURE_ORIGIN, mobile_url: FIXTURE_ORIGIN },
    'the seed is PERSISTED, not just returned',
  );
});

test('(c/d): only the EMPTY column is seeded; a custom URL is never touched', (t) => {
  pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_NO_PLUGINS: '1' }, force: true });
  const db = relayDb(t);
  const created = relayStore.getOrCreateInstance(db, { relayUrl: 'https://custom.example.test' });
  assert.equal(created.relay_url, 'https://custom.example.test');
  assert.equal(created.mobile_url, '');

  loadFixtureOriginPlugin();
  const healed = relayStore.getOrCreateInstance(db);
  assert.equal(healed.relay_url, 'https://custom.example.test', 'a custom relay_url is left alone');
  assert.equal(healed.mobile_url, FIXTURE_ORIGIN, 'the empty mobile_url is seeded');

  const status = relayStore.buildRemoteStatus(db);
  assert.equal(status.instance.relay_url, 'https://custom.example.test');
  assert.equal(status.relay.url, 'https://custom.example.test');
  assert.equal(status.configured, true);
  assert.deepEqual(
    { ...db.prepare('SELECT relay_url, mobile_url FROM ctm_remote_instances WHERE id = ?').get(created.id) },
    { relay_url: 'https://custom.example.test', mobile_url: FIXTURE_ORIGIN },
  );
});

// ——— phone-wake-scope cases ———
// Moved out of `tests-integration/remote-relay.test.js`, which is frozen at 1686 lines
// (lint/file-size-freeze.json). Both cases exercise shipped code only: the first reads the real
// envelope registry and authorizer, the second drives the real HTTP ingress.
test('waking an existing session is reply-level, and a refused envelope names the missing scope', () => {
  const now = Date.now();
  const envelope = {
    id: 'ac-1a-activate',
    type: 'session.activate',
    version: 1,
    created_at: new Date(now).toISOString(),
    body: { session_id: 's1' },
  };
  const device = {
    authenticated: true,
    isLoopback: false,
    source: 'device-token',
    deviceId: 'device-ac-1a',
    stepUpFresh: false,
  };
  // Waking an EXISTING session is reply-level — a default read+respond phone drives it
  // (its cwd/cmd/args come from the stored row, never from the caller).
  const responded = remoteProtocol.authorizeRemoteEnvelope(envelope, { ...device, scopes: new Set(['read', 'respond']) }, now);
  assert.equal(responded.ok, true, JSON.stringify(responded));
  // The refusal carries the missing scope machine-readably (RFC 6750 `error`+`scope`).
  const refused = remoteProtocol.authorizeRemoteEnvelope(envelope, { ...device, scopes: new Set(['read']) }, now);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'insufficient_scope');
  assert.equal(refused.required_scope, 'respond');
  assert.equal(refused.status, 403);
  // The field is the ROW's scope, never a constant: an admin row names `admin` for the same caller.
  assert.equal(remoteProtocol.MESSAGE_REGISTRY['session.kill'].scope, 'admin');
  const killed = remoteProtocol.authorizeRemoteEnvelope(
    { ...envelope, id: 'ac-1a-kill', type: 'session.kill', body: { session_id: 's1' } },
    { ...device, scopes: new Set(['read', 'respond']) }, now,
  );
  assert.equal(killed.error, 'insufficient_scope');
  assert.equal(killed.required_scope, 'admin');
});

test('a refused remote envelope answers with the missing scope in the HTTP body', async (t) => {
  const dataDir = mkTempRoot('wp-1-remote-envelope-');
  const setupDb = tempDb.cloneDb(dataDir, { name: 'task-manager.db', dbModule });
  mobileAuthStore.ensureMobileAuthSchema(setupDb);
  relayStore.ensureRemoteRelaySchema(setupDb);
  relayStore.getOrCreateInstance(setupDb, { id: 'wp1-envelope-instance', relayAccountId: 'wp1-account' });
  const claim = mobileAuthStore.createDeviceClaim(setupDb, {
    label: 'Phone fixture',
    scopes: ['read', 'respond'],
    origin: 'https://wp1.fixture.invalid',
  });
  const finished = mobileAuthStore.finishDeviceClaim(setupDb, {
    claimId: claim.id,
    secret: claim.secret,
    rpId: 'wp1.fixture.invalid',
    origin: 'https://wp1.fixture.invalid',
    credential: { id: 'credential-wp1', publicKey: Buffer.from('fixture-public-key') },
    userAgent: 'envelope fixture',
  });
  // The server child opens its own handle on the same file: release this one before booting it.
  dbModule.closeDb({ checkpointMode: 'NONE' });
  const server = await startServer({
    dataDir,
    readyTimeoutMs: hangGuardMsFor(),
    env: { CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1', MEMDA_RELAY_ACCOUNT_ID: 'wp1-account' },
  });
  t.after(async () => {
    try { await server.stop(); } catch { /* expected: fixture teardown is best-effort */ }
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: the handle may already be closed */ }
  });

  async function post(message) {
    let response;
    try {
      response = await testFetch(`${server.url}/api/remote/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${finished.token}`,
          'x-ctm-test-remote': '1',
        },
        body: JSON.stringify({ message }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      assert.fail(`the fixture request never completed: ${err && err.message}`);
    }
    return { status: response.status, json: await response.json() };
  }

  // The transport route itself only demands `respond`; an envelope whose OWN row is higher
  // (`session.kill` → admin) is what reaches `authorizeRemoteEnvelope`, and its refusal now names
  // the scope the rule required, so the phone renders its copy from the server's answer.
  const denied = await post({
    id: 'wp1-activate-scope-denial',
    type: 'session.kill',
    version: 1,
    created_at: new Date().toISOString(),
    body: { session_id: 'missing-fixture-session' },
  });
  assert.equal(denied.status, 403, JSON.stringify(denied.json));
  assert.equal(denied.json.error, 'insufficient_scope', JSON.stringify(denied.json));
  assert.equal(denied.json.required_scope, 'admin', JSON.stringify(denied.json));

  // Additive: a refusal that is NOT about scope keeps its previous body — no `required_scope` key.
  const unknown = await post({
    id: 'wp1-unknown-type',
    type: 'not.a.real.type',
    version: 1,
    created_at: new Date().toISOString(),
    body: {},
  });
  assert.equal(unknown.status, 400, JSON.stringify(unknown.json));
  assert.equal(unknown.json.error, 'unknown_message_type', JSON.stringify(unknown.json));
  assert.equal(Object.prototype.hasOwnProperty.call(unknown.json, 'required_scope'), false,
    'a non-scope refusal gains no required_scope');
});
