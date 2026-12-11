'use strict';

// The ingress listener: a FIXTURE plugin registers one, and core must apply
// exactly the fixed trust rules (Host/XFF/scheme/Origin/step-up/not-loopback), surface a probe's own
// tunnel_block, and admit an upgrade at a served alias. Split out of tests/transport-security.test.js
// (at its 1500-line cap); the same fixture-plugin seam tests/transport-security-alias-origin.test.js
// uses. The transport-security.js file itself is elsewhere — this is the listener-trust half.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {
  classifyTunnelRequest,
  ingressTrustedHosts,
  isLoopbackRequest,
  rejectInvalidOriginUpgrade,
  requestClientIp,
} = require('../lib/transport-security');

// A FIXTURE plugin (not the relay) registers an ingress listener; core must apply exactly the
// relay's fixed trust rules to sockets marked with that listener, and nothing else.
test('a fixture plugin ingress listener gets the fixed trust rules', (t) => {
  const os = require('node:os');
  const path = require('node:path');
  const pluginHost = require('@memda/shared/plugin-host');
  const { INGRESS_PLUGIN } = require('../lib/plugin-ingress');
  const { trustedForwardedHost, forwardedClientIp, ingressPolicy, requestProtocol: proto } = require('../lib/transport-security');
  const { authorize } = require('../lib/auth-rules');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ingress-fixture-'));
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => {
    pluginHost.resetPluginHost();
    delete globalThis.__fixtureHost;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // The manifest value in package.json is required (the module export alone is not enough).
  fs.writeFileSync(path.join(dir, 'package.json'),
    JSON.stringify({ name: 'fixture-edge', version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: 'fixture-edge', apiVersion: 1, activate(api) {
    api.network.addManagedTunnelSuffix('.edge.example.test');
    api.ingress.registerListener({
      id: 'edge',
      socketPath: (ctx) => require('node:path').join(ctx.dataDir, 'edge', 'ingress.sock'),
      trust: { host: () => globalThis.__fixtureHost || '', clientIp: 'xff-first', scheme: 'https',
        originMustMatchHost: true, stepUpRequired: true, notLoopback: true },
      markerHeader: 'x-ctm-relay-tunnel',
    });
  } };`);
  const status = pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_PLUGINS: dir }, home: dir, repoRoot: dir, logger: silent, force: true });
  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['fixture-edge', 'active']]);
  const mark = { [INGRESS_PLUGIN]: Object.freeze({ pluginId: 'fixture-edge', listenerId: 'edge' }) };
  const marked = (headers = {}, socket = {}) => ({ headers, socket: { ...socket, ...mark } });

  // host from trust.host(); '' → fail closed (no trusted host, never a header value).
  globalThis.__fixtureHost = '';
  assert.equal(trustedForwardedHost(marked({ 'x-forwarded-host': '127.0.0.1' })), '');
  globalThis.__fixtureHost = 'box.edge.example.test';
  assert.equal(trustedForwardedHost(marked({ 'x-forwarded-host': '127.0.0.1' })), 'box.edge.example.test');
  // XFF first hop is the lockout key, never the socket path.
  assert.equal(forwardedClientIp(marked({ 'x-forwarded-for': '203.0.113.9, 10.0.0.1', 'x-real-ip': '198.51.100.1' })), '203.0.113.9');
  assert.equal(requestClientIp(marked({ 'x-forwarded-for': '203.0.113.9' }, { remoteAddress: '/tmp/x.sock' })), '203.0.113.9');
  assert.equal(requestClientIp(marked({})), '');
  // scheme https by construction.
  assert.equal(proto(marked({ 'x-forwarded-proto': 'http' })), 'https');
  // WS upgrade with the wrong Origin → refused; the exact Origin passes.
  const sink = () => ({ ended: null, end(v) { this.ended = v; }, destroy() {} });
  const wrong = sink();
  assert.equal(rejectInvalidOriginUpgrade(marked({ origin: 'https://evil.example.test' }), wrong), true);
  assert.match(wrong.ended, /403 Forbidden/);
  assert.equal(rejectInvalidOriginUpgrade(marked({ origin: 'https://box.edge.example.test', host: 'box.edge.example.test' }), sink()), false);
  globalThis.__fixtureHost = '';
  assert.equal(rejectInvalidOriginUpgrade(marked({ origin: 'https://' }), sink()), true, 'unenrolled host refuses every Origin');
  globalThis.__fixtureHost = 'box.edge.example.test';
  // Step-up (rule.stepUp / rule.ingressStepUp) was retired: an ingress caller
  // holding the row's scope is admitted with no passkey ceremony, whether or not the ingress flag is
  // set — `ingressStepUp` on the rule is dead weight now, so both branches admit.
  const stepRule = { scope: 'admin', mutation: true, stepUp: 'never', ingressStepUp: true };
  const adminAuth = { authenticated: true, source: 'device', scopes: new Set(['admin']), stepUpFresh: false };
  assert.deepEqual(authorize(adminAuth, stepRule, { ingressStepUp: true }), { ok: true });
  assert.equal(authorize(adminAuth, stepRule, { ingressStepUp: false }).ok, true);
  // a marked socket is never loopback, even from 127.0.0.1.
  assert.equal(isLoopbackRequest(marked({ host: 'localhost' }, { remoteAddress: '127.0.0.1' })), false);
  // an unmarked loopback request is unchanged.
  assert.equal(ingressPolicy({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }), null);
  assert.equal(isLoopbackRequest({ headers: { host: 'localhost' }, socket: { remoteAddress: '127.0.0.1' } }), true);
  // The historical relay alias is DE-ALIASED — the generic mark is the only one core
  // reads, so a socket carrying just the old symbol is an ordinary loopback request.
  const legacyRelayMark = Symbol.for('ctm.ingress.relay');
  assert.equal(ingressPolicy({ headers: {}, socket: { [legacyRelayMark]: true, remoteAddress: '127.0.0.1' } }), null);
  assert.equal(isLoopbackRequest({ headers: { host: 'localhost' }, socket: { [legacyRelayMark]: true, remoteAddress: '127.0.0.1' } }), true);
  // a forged marker header on a loopback TCP request → not loopback.
  assert.equal(isLoopbackRequest({ headers: { host: 'localhost', 'x-ctm-relay-tunnel': '1' }, socket: { remoteAddress: '127.0.0.1' } }), false);
  // the plugin's managed-tunnel suffix joins the tunnel families.
  assert.equal(classifyTunnelRequest(marked({ host: 'box.edge.example.test' })).kind, 'tunnel');
  // a marked socket whose listener is not registered fails closed (no trusted host, still https).
  const orphan = { headers: { 'x-forwarded-host': '127.0.0.1' }, socket: { [INGRESS_PLUGIN]: { pluginId: 'gone', listenerId: 'x' }, remoteAddress: '127.0.0.1' } };
  assert.equal(trustedForwardedHost(orphan), '');
  assert.equal(proto(orphan), 'https');
  // attachIngressListener (the socket half) is covered in tests-integration/relay-ingress.test.js.
});

test('with nothing registered there is no ingress listener', (t) => {
  const pluginHost = require('@memda/shared/plugin-host');
  const silent = { log() {}, warn() {}, error() {} };
  const { buildCtmListenerConfigs } = require('../lib/server-listeners');
  t.after(() => {
    // Restore the in-tree plugins the rest of this file relies on (the relay is a real
    // plugin in plugins/relay now; a forced load re-activates it alongside every other in-tree one).
    pluginHost.loadPlugins({ host: 'ctm', force: true, logger: silent });
  });
  pluginHost.resetPluginHost({ includeCore: true });
  pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_NO_PLUGINS: '1' }, force: true });
  assert.deepEqual(pluginHost.listIngressListeners(), []);
  assert.deepEqual(pluginHost.listManagedTunnelSuffixes(), []);
  const configs = buildCtmListenerConfigs({ host: '127.0.0.1', port: 3999, tlsEnabled: false, pluginIngress: true });
  assert.deepEqual(configs.filter((c) => c.ingress || c.path), []);
  assert.equal(classifyTunnelRequest({ headers: { host: 'x.r.memda.sh' }, socket: { remoteAddress: '203.0.113.5' } }).kind === 'tunnel', false);
});

// --- Registered plugin health probes join the record union (lives here, not in the
// frozen tests/connection-health.test.js) -------------------------------------------------------
// The relay's own probe moved onto the generic extension point (plugins/relay), so this
// is its parity proof: with the relay plugin DROPPED, a fixture plugin's probes must
// take its place between the two built-ins, and a throwing probe must degrade to an error record.
test('registered plugin health probes join the record union between microsoft and tailscale', async (t) => {
  const os = require('node:os');
  const path = require('node:path');
  const pluginHost = require('@memda/shared/plugin-host');
  const ch = require('../lib/connection-health');
  const microsoft = require('../lib/microsoft-dev-tunnel-setup');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-fixture-'));
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => {
    pluginHost.resetPluginHost();
    // The relay is a real in-tree plugin (plugins/relay) now, so restoring it is a forced
    // plugin-host load, not a core pseudo-plugin registration.
    require('@memda/shared/plugin-host').loadPlugins({ host: 'ctm', force: true, logger: silent });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // Same stubs tests/connection-health.test.js stubDeclaredProbes() installs: no real tunnel probe.
  t.mock.method(microsoft, 'detectMicrosoftDevTunnelSetup', async () => ({ installed: false, signed_in: false, mobile_url: '', managed_tunnel: { configured: false, running: false, access_mode: 'ctm_authenticated', public_probe: { checked: true, ctm_reachable: false } } }));
  t.mock.method(microsoft, 'probeMicrosoftDevTunnelPublicAccess', async () => ({ checked: true, ctm_reachable: false }));
  // The manifest value in package.json is required (the module export alone is not enough).
  fs.writeFileSync(path.join(dir, 'package.json'),
    JSON.stringify({ name: 'fixture-probes', version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: 'fixture-probes', apiVersion: 1, activate(api) {
    api.health.registerProbe({ id: 'edge', run: async () => ({ method: 'edge', state: 'ok', detail: 'fixture', origin: '', pairable: false, pairing_block_reason: '', origin_reachable: null }) });
    api.health.registerProbe({ id: 'boom', run: async () => { throw new Error('probe exploded'); } });
  } };`);
  // Drop every core pseudo-plugin (the relay is the only one) so no `memda` record can appear.
  pluginHost.resetPluginHost({ includeCore: true });
  const status = pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_PLUGINS: dir }, home: dir, repoRoot: dir, logger: silent, force: true });
  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['fixture-probes', 'active']]);

  const { methods } = await ch.getConnectionHealth({});
  const names = methods.map((m) => m.method);
  const edge = methods.find((m) => m.method === 'edge');
  const boom = methods.find((m) => m.method === 'boom');
  assert.equal(names.includes('memda'), false, `the relay probe went with its core plugin: ${JSON.stringify(names)}`);
  assert.equal(edge && edge.state, 'ok');
  assert.equal(edge && edge.detail, 'fixture');
  assert.equal(boom && boom.state, 'error');
  assert.equal(boom && boom.detail, 'probe exploded');
  const between = (name) => names.indexOf('microsoft') < names.indexOf(name) && names.indexOf(name) < names.indexOf('tailscale');
  assert.ok(between('edge'), `edge is not between microsoft and tailscale: ${JSON.stringify(names)}`);
  assert.ok(between('boom'), `boom is not between microsoft and tailscale: ${JSON.stringify(names)}`);
});

// --- A probe OWNS its tunnel block (lives here, not in the frozen
// tests/connection-health.test.js) --------------------------------------------------------------
// getConnectionHealth() must not know any probe by name: the top-level `tunnel_block` is read off
// the records, first registered-probe slot in `probes` order with a non-null block, unless the
// Dev Tunnels edge block already owns the card.
test('a registered probe\'s own tunnel_block is surfaced at the top level (no method-name lookup)', async (t) => {
  const os = require('node:os');
  const path = require('node:path');
  const pluginHost = require('@memda/shared/plugin-host');
  const ch = require('../lib/connection-health');
  const microsoft = require('../lib/microsoft-dev-tunnel-setup');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-fixture-'));
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => {
    pluginHost.resetPluginHost();
    // The relay is a real in-tree plugin (plugins/relay) now, so restoring it is a forced
    // plugin-host load, not a core pseudo-plugin registration.
    require('@memda/shared/plugin-host').loadPlugins({ host: 'ctm', force: true, logger: silent });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  t.mock.method(microsoft, 'detectMicrosoftDevTunnelSetup', async () => ({ installed: false, signed_in: false, mobile_url: '', managed_tunnel: { configured: false, running: false, access_mode: 'ctm_authenticated', public_probe: { checked: true, ctm_reachable: false } } }));
  t.mock.method(microsoft, 'probeMicrosoftDevTunnelPublicAccess', async () => ({ checked: true, ctm_reachable: false }));
  const block = { kind: 'account_quota', blocked_until: '2026-12-01T00:00:00.000Z', limiter: 'x-ctm-fixture' };
  // The manifest value in package.json is required (the module export alone is not enough).
  fs.writeFileSync(path.join(dir, 'package.json'),
    JSON.stringify({ name: 'fixture-block', version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: 'fixture-block', apiVersion: 1, activate(api) {
    api.health.registerProbe({ id: 'quiet', run: async () => ({ method: 'quiet', state: 'ok', detail: 'no block', origin: '', pairable: false, pairing_block_reason: '', origin_reachable: null, tunnel_block: null }) });
    api.health.registerProbe({ id: 'capped', run: async () => ({ method: 'capped', state: 'degraded', detail: 'over quota', origin: '', pairable: false, pairing_block_reason: 'quota_exceeded', origin_reachable: null, tunnel_block: ${JSON.stringify(block)} }) });
  } };`);
  pluginHost.resetPluginHost({ includeCore: true });
  pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_PLUGINS: dir }, home: dir, repoRoot: dir, logger: silent, force: true });

  const payload = await ch.getConnectionHealth({});
  assert.equal(payload.methods.find((m) => m.method === 'quiet').tunnel_block, null, 'a probe with no block reports null');
  assert.deepEqual(payload.methods.find((m) => m.method === 'capped').tunnel_block, block, 'the block rides the probe\'s own record');
  assert.deepEqual(payload.tunnel_block, block, 'the first registered probe record with a block owns the top-level card');
  // A probe registered BEFORE the capped one, with no block of its own, does not shadow it —
  // and nothing in core looks the block up by method name.
  assert.equal(payload.methods.filter((m) => m.tunnel_block).length, 1);
});

// A box serves its own relay name plus every held alias (`box-b.relay.example.test` on `box-a.relay.example.test`) —
// the listener's `trust.hosts()` set admits an alias upgrade, while a Host that disagrees with the
// Origin (or names a host the listener does not serve) is refused. A FIXTURE plugin registers it.
test('an ingress upgrade at a served alias is admitted; every mismatch is refused', (t) => {
  const os = require('node:os');
  const path = require('node:path');
  const pluginHost = require('@memda/shared/plugin-host');
  const { INGRESS_PLUGIN } = require('../lib/plugin-ingress');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alias-fixture-'));
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => {
    pluginHost.resetPluginHost();
    delete globalThis.__aliasFixture;
    pluginHost.loadPlugins({ host: 'ctm', force: true, logger: silent }); // restore the in-tree plugins
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, 'package.json'),
    JSON.stringify({ name: 'fixture-alias', version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: 'fixture-alias', apiVersion: 1, activate(api) {
    api.ingress.registerListener({
      id: 'alias',
      socketPath: (ctx) => require('node:path').join(ctx.dataDir, 'alias', 'ingress.sock'),
      trust: { host: () => globalThis.__aliasFixture.host, hosts: () => globalThis.__aliasFixture.hosts(),
        clientIp: 'xff-first', scheme: 'https', originMustMatchHost: true, stepUpRequired: true, notLoopback: true },
      markerHeader: 'x-ctm-relay-tunnel',
    });
  } };`);
  const status = pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_PLUGINS: dir }, home: dir, repoRoot: dir, logger: silent, force: true });
  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['fixture-alias', 'active']]);
  const trust = () => pluginHost.getIngressListener('fixture-alias', 'alias').trust;
  const marked = (headers) => ({ headers, socket: { [INGRESS_PLUGIN]: Object.freeze({ pluginId: 'fixture-alias', listenerId: 'alias' }) } });
  const sink = () => ({ ended: null, end(v) { this.ended = v; }, destroy() {} });
  const admitted = (headers) => assert.equal(rejectInvalidOriginUpgrade(marked(headers), sink()), false, JSON.stringify(headers));
  const refused = (headers) => {
    const socket = sink();
    assert.equal(rejectInvalidOriginUpgrade(marked(headers), socket), true, JSON.stringify(headers));
    assert.match(socket.ended, /^HTTP\/1\.1 403 Forbidden\r\n/);
  };

  // The served set is the own name first, then the held alias — each passes with its Origin.
  globalThis.__aliasFixture = { host: 'box-a.relay.example.test', hosts: () => ['box-a.relay.example.test', 'box-b.relay.example.test'] };
  assert.deepEqual(ingressTrustedHosts(trust()), ['box-a.relay.example.test', 'box-b.relay.example.test']);
  admitted({ host: 'box-a.relay.example.test', origin: 'https://box-a.relay.example.test' });
  admitted({ host: 'box-b.relay.example.test', origin: 'https://box-b.relay.example.test' });
  admitted({ host: 'box-b.relay.example.test:443', origin: 'https://box-b.relay.example.test' }); // port stripped
  admitted({ host: 'BOX-B.relay.example.test', origin: 'https://box-b.relay.example.test' });     // hostname lower-cased
  // A Host that disagrees with the Origin, an unserved name, a missing Origin.
  refused({ host: 'box-b.relay.example.test', origin: 'https://box-a.relay.example.test' });
  refused({ host: 'evil.example', origin: 'https://evil.example' });
  refused({ host: 'box-b.relay.example.test' });
  refused({});
  // The alias is not in the served set at all.
  globalThis.__aliasFixture = { host: 'box-a.relay.example.test', hosts: () => ['box-a.relay.example.test'] };
  refused({ host: 'box-b.relay.example.test', origin: 'https://box-b.relay.example.test' });
  admitted({ host: 'box-a.relay.example.test', origin: 'https://box-a.relay.example.test' });
  // A hosts() that throws is an empty served set — the host() rule is the whole admission.
  globalThis.__aliasFixture = { host: 'box-a.relay.example.test', hosts: () => { throw new Error('boom'); } };
  assert.deepEqual(ingressTrustedHosts(trust()), []);
  admitted({ host: 'box-a.relay.example.test', origin: 'https://box-a.relay.example.test' });
  refused({ host: 'box-b.relay.example.test', origin: 'https://box-b.relay.example.test' });
  // No trusted host at all ('') refuses every Origin, served name or not.
  globalThis.__aliasFixture = { host: '', hosts: () => ['box-a.relay.example.test'] };
  refused({ host: 'box-a.relay.example.test', origin: 'https://box-a.relay.example.test' });
  refused({ origin: 'https://' });
});

// `trust.hosts` is OPTIONAL — a function is frozen in, a non-function is a TypeError.
test('a listener trust may carry an optional hosts() function; a non-function is refused', (t) => {
  const os = require('node:os');
  const path = require('node:path');
  const pluginHost = require('@memda/shared/plugin-host');
  const silent = { log() {}, warn() {}, error() {} };
  const dirs = [];
  t.after(() => {
    pluginHost.resetPluginHost();
    pluginHost.loadPlugins({ host: 'ctm', force: true, logger: silent });
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  });
  // One dir per fixture: the module is `require`d by path, so a shared path would hand the next load the previous module.
  const write = (name, trust) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `trust-${name}-`));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'package.json'),
      JSON.stringify({ name, version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
    fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: '${name}', apiVersion: 1, activate(api) {
      api.ingress.registerListener({ id: 'edge', socketPath: () => '', trust: ${trust}, markerHeader: 'x-ctm-relay-tunnel' });
    } };`);
    return pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_PLUGINS: dir }, home: dir, repoRoot: dir, logger: silent, force: true });
  };
  const fixed = "clientIp: 'xff-first', scheme: 'https', originMustMatchHost: true, stepUpRequired: true, notLoopback: true";
  const ok = write('trust-hosts-ok', `{ host: () => 'a.example.test', hosts: () => ['a.example.test', 'b.example.test'], ${fixed} }`);
  assert.deepEqual(ok.plugins.map((p) => [p.id, p.status]), [['trust-hosts-ok', 'active']]);
  assert.deepEqual(pluginHost.listIngressListeners()[0].trust.hosts(), ['a.example.test', 'b.example.test']);
  pluginHost.resetPluginHost();
  const bad = write('trust-hosts-bad', `{ host: () => 'a.example.test', hosts: ['a.example.test'], ${fixed} }`);
  assert.deepEqual(bad.plugins.map((p) => [p.id, p.status]), [['trust-hosts-bad', 'failed']]);
  assert.deepEqual(pluginHost.listIngressListeners(), []);
  assert.ok(pluginHost.getDiagnostics().some((d) => /trust\.hosts must be a function/.test(d.message)),
    'the refusal names the offending policy field');
  pluginHost.resetPluginHost();
  const none = write('trust-hosts-none', `{ host: () => 'a.example.test', ${fixed} }`);
  assert.deepEqual(none.plugins.map((p) => [p.id, p.status]), [['trust-hosts-none', 'active']]);
  assert.equal(Object.prototype.hasOwnProperty.call(pluginHost.listIngressListeners()[0].trust, 'hosts'), false);
});
