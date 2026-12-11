'use strict';

// A registry key has exactly one owner — the first plugin in load order that registers it. A
// loser is rolled back whole and named (`plugin_registry_conflict`); the first plugin keeps every
// registration it made, and the conflict matrix below pins that across load orders.

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const host = require('../plugin-host');

const silent = { log() {}, warn() {}, error() {} };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-conflict-matrix-'));
const EMPTY_REPO = path.join(tmp, 'no-repo');

function writePlugin(name, body) {
  const dir = path.join(tmp, 'fixtures', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js', memda: { apiVersion: 1, id: name } }));
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: ${JSON.stringify(name)}, apiVersion: 1, activate(api) {\n${body}\n} };\n`);
  return dir;
}

/** Deterministic shuffle so a failure names the exact order it ran with. */
function shuffled(list, seed) {
  const out = [...list];
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function load(order) {
  const cfg = path.join(tmp, 'matrix-config.json');
  fs.writeFileSync(cfg, JSON.stringify({ plugins: order }));
  return host.loadPlugins({ force: true, host: 'test', env: { MEMDA_PLUGINS_CONFIG: cfg }, home: tmp, logger: silent, repoRoot: EMPTY_REPO });
}

const codeOf = (code) => host.getDiagnostics().filter((d) => d.code === code);

beforeEach(() => host.resetPluginHost());
after(() => {
  host.resetPluginHost();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ── tool-key clash rollback ─────────────────────────────────
test('two plugins on one tool key — second rolled back, first keeps every tool', () => {
  const a = writePlugin('first', `api.tools.register({ name: 'shared', handler: async () => 1 });
    api.tools.register({ name: 'first_only', handler: async () => 2 });`);
  const b = writePlugin('second', `api.tools.register({ name: 'second_only', handler: async () => 3 });
    api.tools.register({ name: 'shared', handler: async () => 4 });`);
  const status = load([a, b]);

  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['first', 'active'], ['second', 'failed']]);
  assert.match(status.plugins[1].error, /tool "shared" is already registered by plugin "first"/);

  const [conflict] = codeOf('plugin_registry_conflict');
  assert.equal(conflict.level, 'error');
  assert.deepEqual([conflict.kind, conflict.key, conflict.winner, conflict.loser], ['tool', 'shared', 'first', 'second']);

  // The first plugin keeps ALL of its registrations; the loser left nothing behind.
  assert.deepEqual(host.listTools().map((t) => [t.name, t.pluginId]), [['shared', 'first'], ['first_only', 'first']]);
  assert.deepEqual(host.registrySnapshot().tools, [
    { key: 'shared', pluginId: 'first' },
    { key: 'first_only', pluginId: 'first' },
  ]);
});

// ── conflict matrix ────────────────────────────────────────────────────────
test('conflict matrix: 20 plugins on one tool key, one winner per key whatever the order', () => {
  const N = 20;
  const dirs = [];
  for (let i = 0; i < N; i += 1) {
    const id = `p${i}`;
    dirs.push(writePlugin(id, `api.prompts.addContextFragment('frag-${id}');
    api.network.addRestrictedHosts(['a${i}.acme.internal']);
    api.tools.register({ name: 'own_${id}', handler: async () => 1 });
    api.tools.register({ name: 'shared', handler: async () => 2 });`));
  }
  const orders = [[...dirs], [...dirs].reverse(), shuffled(dirs, 20261205), shuffled(dirs, 7), shuffled(dirs, 99)];

  for (const order of orders) {
    host.resetPluginHost();
    const status = load(order);
    const winner = path.basename(order[0]);
    const losers = order.slice(1).map((d) => path.basename(d));

    assert.deepEqual(
      status.plugins.map((p) => [p.id, p.status]),
      [[winner, 'active'], ...losers.map((id) => [id, 'failed'])],
      `winner is the earliest in order (${order.map((d) => path.basename(d)).join(',')})`,
    );

    // Exactly one owner per key, and it is the first plugin in order.
    const snapshot = host.registrySnapshot();
    assert.deepEqual(snapshot.tools, [
      { key: `own_${winner}`, pluginId: winner },
      { key: 'shared', pluginId: winner },
    ]);
    assert.deepEqual(snapshot.restrictedHosts, [{ key: `a${Number(winner.slice(1))}.acme.internal`, pluginId: winner }]);
    assert.deepEqual(snapshot.contextFragments, [{ key: `frag-${winner}`, pluginId: winner }]);
    assert.equal(host.listTools().length, 2, 'no loser tool survived');

    // One diagnostic per loser, naming both sides.
    const conflicts = codeOf('plugin_registry_conflict');
    assert.equal(conflicts.length, N - 1);
    assert.deepEqual(conflicts.map((d) => d.loser).sort(), [...losers].sort());
    assert.ok(conflicts.every((d) => d.winner === winner && d.kind === 'tool' && d.key === 'shared'));
  }
});

// ── every mapAdd kind reports the same shape ───────────────────────────────
const KIND_CASES = [
  {
    kind: 'tool',
    snapshot: 'tools',
    a: "api.tools.register({ name: 'shared', handler: async () => 1 });api.tools.register({ name: 'own_a', handler: async () => 1 });",
    b: "api.tools.register({ name: 'own_b', handler: async () => 1 });api.tools.register({ name: 'shared', handler: async () => 1 });",
    keysA: ['shared', 'own_a'],
    peers: ['shared', 'own_b'],
  },
  {
    kind: 'auth method',
    snapshot: 'authMethods',
    a: "api.auth.registerMethod({ id: 'shared', label: 'S' });api.auth.registerMethod({ id: 'own_a', label: 'A' });",
    b: "api.auth.registerMethod({ id: 'own_b', label: 'B' });api.auth.registerMethod({ id: 'shared', label: 'S' });",
    keysA: ['shared', 'own_a'],
    peers: ['shared', 'own_b'],
  },
  {
    kind: 'credential detector',
    snapshot: 'credentialDetectors',
    a: "api.credentials.registerDetector({ id: 'shared', detect: () => null });api.credentials.registerDetector({ id: 'own_a', detect: () => null });",
    b: "api.credentials.registerDetector({ id: 'own_b', detect: () => null });api.credentials.registerDetector({ id: 'shared', detect: () => null });",
    keysA: ['shared', 'own_a'],
    peers: ['shared', 'own_b'],
  },
  {
    kind: 'managed MCP server',
    snapshot: 'managedMcpServers',
    a: "api.mcp.registerManagedServer({ name: 'shared' });api.mcp.registerManagedServer({ name: 'own_a' });",
    b: "api.mcp.registerManagedServer({ name: 'own_b' });api.mcp.registerManagedServer({ name: 'shared' });",
    keysA: ['shared', 'own_a'],
    peers: ['shared', 'own_b'],
  },
  {
    // A host/suffix the registry already holds is a silent no-op (`if (!map.has(key)) mapAdd(...)`),
    // which is today's behaviour and predates this change: no rollback, so no conflict to report.
    kind: 'restricted host',
    snapshot: 'restrictedHosts',
    idempotent: true,
    a: "api.network.addRestrictedHosts(['shared.acme.internal']);api.network.addRestrictedHosts(['own-a.acme.internal']);",
    b: "api.network.addRestrictedHosts(['own-b.acme.internal']);api.network.addRestrictedHosts(['shared.acme.internal']);",
    keysA: ['shared.acme.internal', 'own-a.acme.internal'],
    peers: ['shared.acme.internal', 'own-b.acme.internal'],
  },
  {
    kind: 'dev allowlist host',
    snapshot: 'devAllowlist',
    idempotent: true,
    a: "api.network.addDevAllowlist(['shared.acme.internal']);api.network.addDevAllowlist(['own-a.acme.internal']);",
    b: "api.network.addDevAllowlist(['own-b.acme.internal']);api.network.addDevAllowlist(['shared.acme.internal']);",
    keysA: ['shared.acme.internal', 'own-a.acme.internal'],
    peers: ['shared.acme.internal', 'own-b.acme.internal'],
  },
  {
    kind: 'managed tunnel suffix',
    snapshot: 'managedTunnelSuffixes',
    idempotent: true,
    a: "api.network.addManagedTunnelSuffix('.shared.example.com');api.network.addManagedTunnelSuffix('.own-a.example.com');",
    b: "api.network.addManagedTunnelSuffix('.own-b.example.com');api.network.addManagedTunnelSuffix('.shared.example.com');",
    keysA: ['.shared.example.com', '.own-a.example.com'],
    peers: ['.shared.example.com', '.own-b.example.com'],
  },
  {
    kind: 'route rule',
    snapshot: 'routeRules',
    a: "api.routing.addRule({ name: 'shared', patterns: [/x/] });api.routing.addRule({ name: 'own_a', patterns: [/x/] });",
    b: "api.routing.addRule({ name: 'own_b', patterns: [/x/] });api.routing.addRule({ name: 'shared', patterns: [/x/] });",
    keysA: ['shared', 'own_a'],
    peers: ['shared', 'own_b'],
  },
  {
    kind: 'search provider',
    snapshot: 'searchProviders',
    a: "api.search.registerProvider({ id: 'shared', label: 'S', search: async () => [] });api.search.registerProvider({ id: 'own-a', label: 'A', search: async () => [] });",
    b: "api.search.registerProvider({ id: 'own-b', label: 'B', search: async () => [] });api.search.registerProvider({ id: 'shared', label: 'S', search: async () => [] });",
    keysA: ['shared', 'own-a'],
    peers: ['shared', 'own-b'],
  },
];

for (const [i, testCase] of KIND_CASES.entries()) {
  test(`a ${testCase.kind} ${testCase.idempotent ? 'repeat is a silent no-op' : 'clash is named and the loser rolled back'}`, () => {
    // A fresh pair per case: require() caches by path, so one file per clash kind.
    const winnerId = `ka${i}`;
    const loserId = `kb${i}`;
    const a = writePlugin(winnerId, testCase.a);
    const b = writePlugin(loserId, testCase.b);
    const status = load([a, b]);
    const expectStatus = testCase.idempotent ? 'active' : 'failed';
    assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [[winnerId, 'active'], [loserId, expectStatus]]);
    if (testCase.idempotent) {
      assert.deepEqual(codeOf('plugin_registry_conflict'), [], 'a repeat of a held key is a silent no-op');
    } else {
      const [conflict] = codeOf('plugin_registry_conflict');
      assert.deepEqual(
        [conflict.kind, conflict.key, conflict.winner, conflict.loser],
        [testCase.kind, testCase.peers[0], winnerId, loserId],
      );
    }

    const expectKeys = [
      ...testCase.keysA.map((key) => ({ key, pluginId: winnerId })),
      // A no-op registration never rolls the second plugin back, so its own distinct key stays too.
      ...(testCase.idempotent ? [{ key: testCase.peers[1], pluginId: loserId }] : []),
    ];
    assert.deepEqual(host.registrySnapshot()[testCase.snapshot], expectKeys);
  });
}

test('a plugin clashing with itself on a route is reported and rolled back whole', () => {
  // A route mount path is namespaced by the registering plugin's own id, so only a plugin can clash
  // with itself: the first plugin keeps its routes, the repeat is a conflict for the same plugin.
  const dup = writePlugin('dup', `api.http.registerRoutes({ host: 'ctm', access: 'local-only', routes: [
    { method: 'GET', path: '/keep', handler: () => 1 },
    { method: 'GET', path: '/shared', handler: () => 1 },
    { method: 'GET', path: '/shared', handler: () => 2 },
  ] });`);
  const status = load([dup]);

  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['dup', 'failed']]);
  const [conflict] = codeOf('plugin_registry_conflict');
  assert.deepEqual(
    [conflict.kind, conflict.key, conflict.winner, conflict.loser],
    ['route', 'GET /api/plugins/dup/shared', 'dup', 'dup'],
  );
  assert.deepEqual(host.listHttpRoutes('ctm'), [], 'the whole activation is rolled back');
  assert.deepEqual(host.registrySnapshot().httpRoutes, []);
});

test('the first plugin keeps its routes when a later plugin is rolled back for another reason', () => {
  const a = writePlugin('route-a', `api.http.registerRoutes({ host: 'ctm', access: 'local-only', routes: [
    { method: 'GET', path: '/one', handler: () => 1 },
    { method: 'POST', path: '/two', handler: () => 2 },
  ] });`);
  const b = writePlugin('route-b', `api.http.registerRoutes({ host: 'ctm', access: 'local-only', routes: [
    { method: 'GET', path: '/three', handler: () => 3 },
  ] });
  throw new Error('boom');`);
  const status = load([a, b]);
  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['route-a', 'active'], ['route-b', 'failed']]);
  assert.deepEqual(host.listHttpRoutes('ctm').map((r) => `${r.method} ${r.mountPath}`), [
    'GET /api/plugins/route-a/one',
    'POST /api/plugins/route-a/two',
  ]);
  assert.deepEqual(host.registrySnapshot().httpRoutes, [
    { key: 'GET /api/plugins/route-a/one', pluginId: 'route-a' },
    { key: 'POST /api/plugins/route-a/two', pluginId: 'route-a' },
  ]);
});

// ── per-plugin keys never clash (the registry is namespaced) ───────────────
test('registries keyed by plugin id do not clash between plugins', () => {
  const mk = (id) => writePlugin(id, `api.access.registerMethod({ id: 'same', status: () => ({ state: 'enrolled' }) });
    api.health.registerProbe({ id: 'same', run: () => ({}) });
    api.remote.registerOp({ name: 'same', owner: () => 'me', handler: () => 1 });`);
  const status = load([mk('one'), mk('two')]);
  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['one', 'active'], ['two', 'active']]);
  assert.deepEqual(codeOf('plugin_registry_conflict'), []);
  assert.deepEqual(host.registrySnapshot().accessMethods, [
    { key: 'one:same', pluginId: 'one' },
    { key: 'two:same', pluginId: 'two' },
  ]);
  assert.deepEqual(host.registrySnapshot().healthProbes.map((e) => e.key), ['one:same', 'two:same']);
  assert.deepEqual(host.registrySnapshot().remoteOps.map((e) => e.key), ['one:same', 'two:same']);
});

test('registrySnapshot returns copies: mutating one never reaches the live registry', () => {
  const a = writePlugin('solo', `api.tools.register({ name: 't', handler: async () => 1 });
    api.prompts.addContextFragment('frag');
    api.network.addRestrictedHosts(['r.acme.internal']);`);
  load([a]);
  const snap = host.registrySnapshot();
  snap.tools.push({ key: 'injected', pluginId: 'nobody' });
  snap.tools[0].key = 'renamed';
  snap.contextFragments[0].key = 'renamed';
  snap.contextFragments.push({ key: 'injected', pluginId: 'nobody' });
  snap.restrictedHosts.length = 0;
  assert.deepEqual(host.registrySnapshot().tools, [{ key: 't', pluginId: 'solo' }]);
  assert.deepEqual(host.registrySnapshot().contextFragments, [{ key: 'frag', pluginId: 'solo' }]);
  assert.deepEqual(host.registrySnapshot().restrictedHosts, [{ key: 'r.acme.internal', pluginId: 'solo' }]);
  assert.deepEqual(host.listTools().map((t) => t.name), ['t']);
  assert.deepEqual(host.listContextFragments(), ['frag']);
  assert.deepEqual(host.listRestrictedHosts(), ['r.acme.internal']);
});
