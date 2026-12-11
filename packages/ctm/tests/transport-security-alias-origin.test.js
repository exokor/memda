'use strict';

// An HTTP request that arrives at
// a HELD relay ALIAS reports that alias as its origin, not the listener's own declared relay name.
// A phone paired at `https://box-b.relay.example.test` (served by a box whose own relay name is
// `box-a.relay.example.test`) must resolve `requestOrigin` to `https://box-b.relay.example.test`, so the More tab's
// `passkey_origin` section reads the device's recorded credential origin and reports `registered`
// instead of a bogus `origin_mismatch` that offers a doomed "Add passkey".
//
// The transport-security.js file itself is at its 1500-line cap, so these cases live here.
//
// Seam: a FIXTURE plugin registers an ingress listener (its trust policy is the only thing core
// reads for `trustedForwardedHost`), exactly as the tests in tests/transport-security.test.js
// do. Two listeners are registered on one plugin: `alias` carries a served set (`trust.hosts()`),
// `plain` does not (the earlier shape, whose served set is just its declared host).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pluginHost = require('@memda/shared/plugin-host');
const { INGRESS_PLUGIN } = require('../lib/plugin-ingress');
const { requestOrigin, trustedForwardedHost } = require('../lib/transport-security');
const { buildPhoneAccessHealth } = require('../lib/phone-access-health');
const { createPhoneAccessHealthRuntime } = require('../lib/phone-access-health-runtime');

const SILENT = { log() {}, warn() {}, error() {} };
const FIXED_TRUST = "clientIp: 'xff-first', scheme: 'https', originMustMatchHost: true, stepUpRequired: true, notLoopback: true";

// Register the fixture plugin once per test; its listeners read the mutable `globalThis.__wpFFixture`
// so a single registration covers every policy shape the acceptance criteria name.
function withIngressFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-f-alias-origin-'));
  t.after(() => {
    pluginHost.resetPluginHost();
    delete globalThis.__wpFFixture;
    pluginHost.loadPlugins({ host: 'ctm', force: true, logger: SILENT }); // restore the in-tree plugins
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, 'package.json'),
    JSON.stringify({ name: 'fixture-alias-origin', version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: 'fixture-alias-origin', apiVersion: 1, activate(api) {
    api.ingress.registerListener({
      id: 'alias',
      socketPath: (ctx) => require('node:path').join(ctx.dataDir, 'alias-origin', 'ingress.sock'),
      trust: { host: () => globalThis.__wpFFixture.host, hosts: () => globalThis.__wpFFixture.hosts(), ${FIXED_TRUST} },
      markerHeader: 'x-ctm-relay-tunnel',
    });
    api.ingress.registerListener({
      id: 'plain',
      socketPath: (ctx) => require('node:path').join(ctx.dataDir, 'alias-origin-plain', 'ingress.sock'),
      trust: { host: () => globalThis.__wpFFixture.plainHost, ${FIXED_TRUST} },
      markerHeader: 'x-ctm-relay-tunnel',
    });
  } };`);
  const status = pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_PLUGINS: dir }, home: dir, repoRoot: dir, logger: SILENT, force: true });
  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['fixture-alias-origin', 'active']]);
  return (headers, listenerId = 'alias') => ({
    headers,
    socket: { [INGRESS_PLUGIN]: Object.freeze({ pluginId: 'fixture-alias-origin', listenerId }) },
  });
}

test('an ingress request at a served alias reports that alias as its origin', (t) => {
  const marked = withIngressFixture(t);
  globalThis.__wpFFixture = { host: 'box-a.relay.example.test', hosts: () => ['box-a.relay.example.test', 'box-b.relay.example.test'] };

  // The alias the phone is paired at, and the box's own relay name — each reports itself.
  assert.equal(requestOrigin(marked({ host: 'box-b.relay.example.test' })), 'https://box-b.relay.example.test');
  assert.equal(requestOrigin(marked({ host: 'box-a.relay.example.test' })), 'https://box-a.relay.example.test');
  // Port stripped, hostname lower-cased before matching the served set.
  assert.equal(requestOrigin(marked({ host: 'box-b.relay.example.test:443' })), 'https://box-b.relay.example.test');
  assert.equal(requestOrigin(marked({ host: 'BOX-B.relay.example.test' })), 'https://box-b.relay.example.test');
  // The protocol is the relay ingress's https by construction — never a header.
  assert.equal(requestOrigin(marked({ host: 'box-b.relay.example.test', 'x-forwarded-proto': 'http' })), 'https://box-b.relay.example.test');
});

test('a Host outside the served set still resolves to the declared host', (t) => {
  const marked = withIngressFixture(t);
  const declared = 'https://box-a.relay.example.test';
  globalThis.__wpFFixture = { host: 'box-a.relay.example.test', hosts: () => ['box-a.relay.example.test', 'box-b.relay.example.test'] };

  // A forged/unserved Host, or a loopback Host, never becomes the origin.
  assert.equal(trustedForwardedHost(marked({ host: 'evil.example' })), 'box-a.relay.example.test');
  assert.equal(requestOrigin(marked({ host: 'evil.example' })), declared);
  assert.equal(trustedForwardedHost(marked({ host: '127.0.0.1' })), 'box-a.relay.example.test');
  assert.equal(requestOrigin(marked({ host: '127.0.0.1' })), declared);
  // A forwarded-host header never overrides the Host — the alias is not reachable that way.
  assert.equal(requestOrigin(marked({ host: 'evil.example', 'x-forwarded-host': 'box-b.relay.example.test' })), declared);
  assert.equal(trustedForwardedHost(marked({ host: 'box-a.relay.example.test:8080' })), 'box-a.relay.example.test');

  // A served set that throws is empty: the declared host is the only admission.
  globalThis.__wpFFixture = { host: 'box-a.relay.example.test', hosts: () => { throw new Error('boom'); } };
  assert.equal(trustedForwardedHost(marked({ host: 'box-b.relay.example.test' })), 'box-a.relay.example.test');
  assert.equal(requestOrigin(marked({ host: 'box-b.relay.example.test' })), declared);
  assert.equal(requestOrigin(marked({ host: 'box-a.relay.example.test' })), declared);

  // A served set that omits the alias refuses to echo it.
  globalThis.__wpFFixture = { host: 'box-a.relay.example.test', hosts: () => ['box-a.relay.example.test'] };
  assert.equal(requestOrigin(marked({ host: 'box-b.relay.example.test' })), declared);

  // A listener with no declared host at all is fail-closed at the resolver: '' whatever Host says.
  globalThis.__wpFFixture = { host: '', hosts: () => ['box-a.relay.example.test'] };
  assert.equal(trustedForwardedHost(marked({ host: 'box-a.relay.example.test' })), '');
  assert.equal(trustedForwardedHost(marked({ host: 'box-b.relay.example.test' })), '');
  globalThis.__wpFFixture = { host: '', hosts: () => { throw new Error('boom'); } };
  assert.equal(trustedForwardedHost(marked({ host: 'box-a.relay.example.test' })), '');
});

test('a listener with no hosts() behaves exactly as today', (t) => {
  const marked = withIngressFixture(t);
  // The earlier shape: only `host()`. Its served set is exactly [host()], so a Host equal to the
  // declared host returns that same value and any other Host resolves to the declared host.
  globalThis.__wpFFixture = { plainHost: 'box-a.relay.example.test' };
  assert.equal(trustedForwardedHost(marked({ host: 'box-a.relay.example.test' }, 'plain')), 'box-a.relay.example.test');
  assert.equal(requestOrigin(marked({ host: 'box-a.relay.example.test' }, 'plain')), 'https://box-a.relay.example.test');
  assert.equal(trustedForwardedHost(marked({ host: 'box-b.relay.example.test' }, 'plain')), 'box-a.relay.example.test');
  assert.equal(requestOrigin(marked({ host: 'box-b.relay.example.test' }, 'plain')), 'https://box-a.relay.example.test');
  assert.equal(trustedForwardedHost(marked({ host: 'evil.example' }, 'plain')), 'box-a.relay.example.test');
});

test('an alias request makes the More-tab passkey section read "registered"', async (t) => {
  const marked = withIngressFixture(t);
  globalThis.__wpFFixture = { host: 'box-a.relay.example.test', hosts: () => ['box-a.relay.example.test', 'box-b.relay.example.test'] };

  const runtime = createPhoneAccessHealthRuntime({
    getDb: () => ({ marker: 'db' }),
    publicAuthContext: () => ({
      authenticated: true,
      isLoopback: false,
      source: 'device-token',
      deviceId: 'device-1',
      scopes: ['read', 'respond'],
      stepUpFresh: true,
    }),
    remoteStatus: async () => ({ ok: true, configured: true, connected: false }),
    connectionHealth: async () => ({ methods: [] }),
    // The phone's passkey was recorded at the ALIAS origin — exactly what /api/auth/devices reports.
    readCredentials: async () => [{ origin: 'https://box-b.relay.example.test' }],
    pushStore: {
      ensureMobilePushSchema() {},
      getPushSettings: () => null,
      listDeviceSubscriptions: () => [],
    },
    requestOrigin, // the REAL resolver: the ingress listener's served-set rule is under test
    buildHealth: buildPhoneAccessHealth,
    now: () => 5000,
  });

  const health = await runtime(marked({ host: 'box-b.relay.example.test' }));
  assert.equal(health.current_origin, 'https://box-b.relay.example.test');
  assert.equal(health.passkey_origin.status, 'registered');
  assert.equal(health.passkey_origin.level, 'ok');
  assert.deepEqual(health.passkey_origin.meta.credential_origins, ['https://box-b.relay.example.test']);
  // The bogus "origin_mismatch" that offered a doomed "Add passkey" must not fire: the section is
  // not blocking, and no action offers a passkey re-registration this URL cannot complete.
  assert.equal(health.blocking_sections.some((section) => section.id === 'passkey_origin'), false);
  assert.equal(health.actions.some((action) => action.id === 'register-passkey'), false);
});
