'use strict';

// Route tests for packages/ctm/lib/api/setup-plugins.js: the routes, bodies, auth rows and
// error shapes, plus the enforcement gates.
//
// The handlers are driven DIRECTLY (they are the very functions lib/api/setup.js registers), with:
//
//   * one throwaway HOME per test, with `MEMDA_PLUGINS_CONFIG` under it, injected through
//     `configure({ env })` — the engine then writes its manifest, host config, npm project and 0600
//     secret file inside that directory and never in the developer's `~/.memda`. Same injection seam
//     lib/api/outcome-facts.js and tests/landing-owner-merge-route.test.js use for their handlers.
//   * a FAKE npm/tar at the `run`/`runLive` seam the engine's own CLI wires
//     (packages/shared/plugin-install/cli.js realDeps()), so no test touches the network, and the "installed"
//     package is materialised exactly where installInspected() requires it
//     (`<pluginsDir>/node_modules/<name>/package.json`).
//
// `MEMDA_NO_PLUGINS=1` is set for this file (in before, restored in after so the host's
// lazy `ensureLoaded()` — reached by listAuthMethods()/listToolRiskOverrides() — cannot require this
// checkout's plugins/* or read the developer's own `~/.memda/config.json`, while still stamping
// `bootedAt`, which is what the pending-restart verdict compares a manifest `changedAt` against.

const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const setupPlugins = require('../lib/api/setup-plugins');
const { authorize, getHttpAuthRule } = require('../lib/auth-rules');

// ── Fixtures ────────────────────────────────────────────────────────────────────────────────────

const VOICE = {
  spec: 'memda-plugin-voice@1.2.3',
  name: 'memda-plugin-voice',
  id: 'voice',
  version: '1.2.3',
  integrity: 'sha512-fixture-voice-integrity-0001',
  pkg: {
    name: 'memda-plugin-voice',
    version: '1.2.3',
    main: 'index.js',
    memda: {
      plugin: true,
      apiVersion: 1,
      id: 'voice',
      settings: {
        // A declared SECRET. Its value may only ever be written to the 0600 file and read back
        // through `api.secrets.get()`; every HTTP body reports `{ set: bool }`.
        demoKey: { type: 'string', title: 'Demo developer key', secret: true },
        tickMs: { type: 'number', title: 'Tick interval', default: 5000, minimum: 250 },
      },
    },
  },
};

// The host's own compat rule must refuse this one identically at install time.
const INCOMPAT = {
  spec: 'memda-plugin-incompat@2.0.0',
  name: 'memda-plugin-incompat',
  version: '2.0.0',
  integrity: 'sha512-fixture-incompat-integrity-0001',
  pkg: { name: 'memda-plugin-incompat', version: '2.0.0', memda: { plugin: true, apiVersion: 2 } },
};

// The fixture secret greps every response body. Assembled at run time from neutral words
// so the committed source carries no key-shaped literal for the repository's secret scanner.
const SECRET = ['fixture', 'plugin', 'secret', 'ac4d', 'value'].join('-');

function fixtureFor(spec) {
  const s = String(spec || '');
  if (s.includes('missing-package')) return null;
  if (s.includes('incompat')) return INCOMPAT;
  return VOICE;
}

// What `tar -xzf … -O package/package.json` last read out of the packed tarball, so the fake npm can
// write the same metadata into node_modules during the install step.
let lastPacked = VOICE;

function fakeRun(cmd, args = []) {
  if (cmd === 'npm' && args[0] === 'pack') {
    const fixture = fixtureFor(args[1]);
    if (!fixture) return { status: 1, stdout: '', stderr: 'npm error code E404' };
    const staging = args[args.indexOf('--pack-destination') + 1];
    const filename = `${fixture.name}-${fixture.version}.tgz`;
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(path.join(staging, filename), 'fixture tarball bytes');
    lastPacked = fixture;
    return {
      status: 0,
      stderr: '',
      stdout: JSON.stringify([{
        id: `${fixture.name}@${fixture.version}`,
        name: fixture.name,
        version: fixture.version,
        filename,
        integrity: fixture.integrity,
        shasum: 'fixture-shasum',
      }]),
    };
  }
  if (cmd === 'tar') return { status: 0, stderr: '', stdout: JSON.stringify(lastPacked.pkg) };
  return { status: 127, stdout: '', stderr: `setup-plugins-routes.test: unexpected command ${cmd}` };
}

function fakeRunLive(cmd, args = []) {
  const prefix = args.indexOf('--prefix') >= 0 ? args[args.indexOf('--prefix') + 1] : null;
  if (cmd === 'npm' && args[0] === 'install' && prefix) {
    const dir = path.join(prefix, 'node_modules', lastPacked.name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(lastPacked.pkg, null, 2));
    fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: ${JSON.stringify(lastPacked.pkg.memda.id || lastPacked.name)} };\n`);
    return { status: 0 };
  }
  if (cmd === 'npm' && args[0] === 'uninstall' && prefix) {
    fs.rmSync(path.join(prefix, 'node_modules', args[args.length - 1]), { recursive: true, force: true });
    return { status: 0 };
  }
  return { status: 127 };
}

// ── Request/response doubles ────────────────────────────────────────────────────────────────────

function fakeRes() {
  const res = {
    statusCode: null,
    headers: null,
    chunks: [],
    writeHead(status, headers) {
      res.statusCode = status;
      res.headers = headers || null;
      return res;
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) res.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
      return res;
    },
  };
  return res;
}

function bodyText(res) { return res.chunks.join(''); }
function bodyOf(res) { const text = bodyText(res); return text ? JSON.parse(text) : null; }

/**
 * A request whose body is delivered only when the test says so — the seam needs to hold one
 * mutation inside its body read while a second one is issued.
 */
function fakeReq(body) {
  const text = body === undefined || body === null ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
  const handlers = { data: [], end: [], error: [] };
  const req = {
    method: 'POST',
    on(type, fn) {
      if (!handlers[type]) handlers[type] = [];
      handlers[type].push(fn);
      return req;
    },
    deliver() {
      if (text) for (const fn of handlers.data) fn(Buffer.from(text, 'utf8'));
      for (const fn of handlers.end) fn();
      return req;
    },
  };
  return req;
}

const ORIGIN = 'http://127.0.0.1';

function urlFor(pathname, query) {
  return new URL(`${ORIGIN}${pathname}${query ? `?${query}` : ''}`);
}

/** Call a mutating handler: the listeners are attached synchronously, so the body lands right after. */
async function callPost(handler, pathname, body) {
  const res = fakeRes();
  const req = fakeReq(body);
  const pending = handler(req, res, urlFor(pathname));
  req.deliver();
  await pending;
  return res;
}

async function callGet(handler, pathname, query) {
  const res = fakeRes();
  await handler({ method: 'GET' }, res, urlFor(pathname, query));
  return res;
}

// ── Temp home per test ──────────────────────────────────────────────────────────────────────────

const homes = [];

function useTempHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-setup-plugins-'));
  homes.push(home);
  const pluginsDir = path.join(home, '.memda');
  setupPlugins.configure({
    env: { HOME: home, MEMDA_PLUGINS_CONFIG: path.join(pluginsDir, 'config.json') },
    run: fakeRun,
    runLive: fakeRunLive,
    log() {},
    warn() {},
  });
  return { home, pluginsDir };
}

/** Install the fixture plugin through the real route, and fail loudly if it did not work. */
async function installFixture(spec = VOICE.spec) {
  const res = await callPost(setupPlugins.handlePluginsInstall, '/api/setup/plugins/install', { spec, acknowledgeRisk: true });
  assert.equal(res.statusCode, 200, `fixture install failed: ${bodyText(res)}`);
  return bodyOf(res);
}

before(() => {
  process.env.MEMDA_NO_PLUGINS = '1';
});

after(() => {
  delete process.env.MEMDA_NO_PLUGINS;
  for (const home of homes) fs.rmSync(home, { recursive: true, force: true });
});

// ── Auth-row gate ───────────────────────────────────────────────────────────────────────────────

// The route table, exactly: 8 routes, each with its own auth row. `exact: true` for the two
// read rows; for the six mutating ones the row is the plugins-specific regex, asserted below to NOT
// be the generic `/^\/api\/setup\//` catch-all that would otherwise shadow a missing row. (The
// design's regex carries `settings` in its alternation for both verbs — the PUT row below is the only
// settings route in the table, so the POST alternative is inert, and is asserted only where it
// exists.)
const EXPECTED_ROUTES = [
  { method: 'GET', spec: '/api/setup/plugins', exact: true, scope: 'read', mutation: false, stepUp: 'never' },
  { method: 'GET', spec: '/api/setup/plugins/settings', exact: true, scope: 'read', mutation: false, stepUp: 'never' },
  { method: 'POST', spec: '/api/setup/plugins/inspect', exact: false, scope: 'admin', mutation: true, stepUp: 'remote' },
  { method: 'POST', spec: '/api/setup/plugins/install', exact: false, scope: 'admin', mutation: true, stepUp: 'remote' },
  { method: 'POST', spec: '/api/setup/plugins/update', exact: false, scope: 'admin', mutation: true, stepUp: 'remote' },
  { method: 'POST', spec: '/api/setup/plugins/remove', exact: false, scope: 'admin', mutation: true, stepUp: 'remote' },
  { method: 'POST', spec: '/api/setup/plugins/enabled', exact: false, scope: 'admin', mutation: true, stepUp: 'remote' },
  { method: 'PUT', spec: '/api/setup/plugins/settings', exact: false, scope: 'admin', mutation: true, stepUp: 'remote' },
];

// lib/api/setup.js registers its route table through lib/api-router.js, and a `tests/` file must not
// `require('../lib/api-router')` — tools/classify-test-tier.js reads that require as an integration
// signal (the same note as tests/landing-owner-merge-route.test.js:80 and
// tests/program-membership.test.js:374). So the router module is stubbed in require.cache for ONE
// registration and the group's real route table is captured: lib/api/setup.js is re-required against
// the stub (its `registerApiRoutes` binding is destructured at load time), and both cache entries are
// restored afterwards so no test after this one sees the stub or the second instance.
function registeredPluginRoutes() {
  const Module = require('node:module');
  const routerPath = require.resolve('../lib/api-router');
  const setupPath = require.resolve('../lib/api/setup');
  const savedRouter = require.cache[routerPath];
  const savedSetup = require.cache[setupPath];
  const captured = [];
  const stub = new Module(routerPath, null);
  stub.filename = routerPath;
  stub.loaded = true;
  stub.exports = { registerApiRoutes: (group, routes) => { for (const route of routes) captured.push({ group, ...route }); } };
  require.cache[routerPath] = stub;
  delete require.cache[setupPath];
  try {
    require('../lib/api/setup').register();
  } finally {
    if (savedRouter) require.cache[routerPath] = savedRouter; else delete require.cache[routerPath];
    if (savedSetup) require.cache[setupPath] = savedSetup; else delete require.cache[setupPath];
  }
  // The whole `setup` group also carries kind:'regex' rows (no `path`), so the surface is the
  // path-keyed rows only — and the prefix filter then keeps exactly that table.
  const rows = captured.filter((route) => typeof route.path === 'string' && route.path.startsWith('/api/setup/plugins'));
  return rows.map((route) => `${route.method} ${route.path}`);
}

test('every registered /api/setup/plugins route has a non-null, specific auth row', () => {
  const registered = registeredPluginRoutes();
  const expected = EXPECTED_ROUTES.map((route) => `${route.method} ${route.spec}`).sort();
  assert.deepEqual([...registered].sort(), expected, 'the registered surface must be exactly the route table');

  for (const route of EXPECTED_ROUTES) {
    const rule = getHttpAuthRule(route.method, route.spec);
    assert.ok(rule, `${route.method} ${route.spec} has no auth row (getHttpAuthRule returned null)`);
    assert.equal(rule.scope, route.scope, `${route.method} ${route.spec} scope`);
    assert.equal(rule.mutation, route.mutation, `${route.method} ${route.spec} mutation`);
    assert.equal(rule.stepUp, route.stepUp, `${route.method} ${route.spec} stepUp`);
    assert.equal(rule.exact, route.exact, `${route.method} ${route.spec} must be matched by ${route.exact ? 'its own exact row': 'the regex row'}`);
    if (route.exact) {
      assert.equal(rule.path, route.spec);
    } else {
      // A fall-through to the generic `/^\/api\/setup\//` row would answer this one too, so prove the
      // row that matched is the plugins-specific one: it must not match an unknown verb under it.
      assert.equal(new RegExp(rule.path).test('/api/setup/plugins/not-a-verb'), false, `${route.method} ${route.spec} matched a catch-all row, not the regex`);
      assert.equal(rule.bootstrapLocal, true);
      // Ingress step-up was retired: the row no longer carries the flag, and
      // authorize() no longer consults it. The bootstrapLocal gate above is the only ingress posture left.
      assert.equal(rule.ingressStepUp, undefined, 'ingress step-up retired 12-01');
    }
  }
});

// ── Remote mutation with the row scope is admitted (step-up retired 12-01) ────────────────

test('a non-loopback mutation with the row scope is admitted without a step-up', () => {
  // `enforceStepUp: true` is what the HTTP gate still passes (server/parts/11-authorize-ws.js); step-up
  // was retired 12-01 on owner request, so the option is inert and freshness no longer changes the answer.
  const options = { enforceStepUp: true };
  const remote = { authenticated: true, isLoopback: false, scopes: new Set(['admin']), stepUpFresh: false };

  for (const route of EXPECTED_ROUTES.filter((entry) => entry.mutation)) {
    const rule = getHttpAuthRule(route.method, route.spec);
    assert.deepEqual(
      authorize(remote, rule, options),
      { ok: true },
      `${route.method} ${route.spec} is admitted for a remote admin with no passkey ceremony`,
    );
    assert.deepEqual(authorize({ ...remote, stepUpFresh: true }, rule, options), { ok: true }, `${route.method} ${route.spec} with a fresh step-up`);
    assert.deepEqual(authorize({ ...remote, isLoopback: true }, rule, options), { ok: true }, `${route.method} ${route.spec} on loopback`);
    assert.equal(authorize({ authenticated: false, isLoopback: false, scopes: new Set() }, rule, options).code, 'unauthorized');
    assert.equal(authorize({ ...remote, scopes: new Set(['read']) }, rule, options).code, 'insufficient_scope');
  }

  // The two read routes stay readable from remote, and are not step-up gated.
  for (const route of EXPECTED_ROUTES.filter((entry) => !entry.mutation)) {
    const rule = getHttpAuthRule(route.method, route.spec);
    assert.deepEqual(authorize({ ...remote, scopes: new Set(['read']) }, rule, options), { ok: true });
    assert.equal(authorize({ authenticated: false, isLoopback: false, scopes: new Set() }, rule, options).code, 'unauthorized');
  }
});

// ── The documented shapes ────────────────────────────────────────────────────────────────

test('GET /api/setup/plugins keeps the host status body and adds installed/bootedAt/pendingRestart', async () => {
  useTempHome();
  const res = await callGet(setupPlugins.handlePluginsList, '/api/setup/plugins');
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Content-Type'], 'application/json');
  const body = bodyOf(res);
  // The earlier body (pluginHost.getStatus() + authMethods + toolRisk) is preserved.
  assert.equal(typeof body.loaded, 'boolean');
  assert.ok(Array.isArray(body.plugins));
  assert.ok(Array.isArray(body.authMethods));
  assert.ok(Array.isArray(body.toolRisk));
  // …and extended.
  assert.deepEqual(body.installed, []);
  assert.equal(typeof body.bootedAt, 'string');
  assert.equal(Number.isNaN(Date.parse(body.bootedAt)), false);
  assert.equal(body.pendingRestart, false);
  // The catalog is opt-in, so the default body must not carry the key at all.
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'catalog'), false);

  const withCatalog = bodyOf(await callGet(setupPlugins.handlePluginsList, '/api/setup/plugins', 'catalog=1'));
  // The opt-in body is the engine's `{ entries, sources }`; core's own catalog is
  // always the first source and ships no public plugins.
  assert.deepEqual(withCatalog.catalog.entries, [], 'core ships no public plugins yet');
  assert.equal(withCatalog.catalog.sources.length, 1);
  assert.equal(withCatalog.catalog.sources[0].origin, 'core');
  assert.equal(withCatalog.catalog.sources[0].name, 'core');
  assert.equal(withCatalog.catalog.sources[0].audience, 'public');
  assert.equal(withCatalog.catalog.sources[0].ok, true);
  assert.equal(withCatalog.catalog.sources[0].count, 0);
  assert.equal(path.basename(withCatalog.catalog.sources[0].source), 'catalog.json');
});

test('POST inspect answers the preview without the tarball path, and refuses with 400 {code,message}', async () => {
  const ctx = useTempHome();

  const ok = await callPost(setupPlugins.handlePluginsInspect, '/api/setup/plugins/inspect', { spec: VOICE.spec });
  assert.equal(ok.statusCode, 200);
  const preview = bodyOf(ok);
  assert.equal(preview.name, VOICE.name);
  assert.equal(preview.version, VOICE.version);
  assert.equal(preview.integrity, VOICE.integrity);
  assert.equal(Object.prototype.hasOwnProperty.call(preview, 'tarball'), false, 'a preview must not hand out a store path');
  assert.equal(preview.compat.ok, true);
  assert.deepEqual(preview.problems, []);
  assert.equal(preview.manifest.apiVersion, 1);
  assert.deepEqual(Object.keys(preview.manifest.settings), ['demoKey', 'tickMs']);
  const store = path.join(ctx.pluginsDir, '.store');
  assert.equal(fs.existsSync(store), true, 'the pack dir is created under <pluginsDir>/.store');
  assert.equal(fs.readdirSync(store).filter((name) => name.startsWith('.pack-')).length, 0, 'a preview leaves no staging dir behind');

  const noSpec = await callPost(setupPlugins.handlePluginsInspect, '/api/setup/plugins/inspect', {});
  assert.equal(noSpec.statusCode, 400);
  assert.equal(bodyOf(noSpec).code, 'plugin_spec_missing');

  const packFailed = await callPost(setupPlugins.handlePluginsInspect, '/api/setup/plugins/inspect', { spec: 'memda-missing-package' });
  assert.equal(packFailed.statusCode, 400);
  assert.equal(bodyOf(packFailed).code, 'plugin_pack_failed');
  assert.equal(typeof bodyOf(packFailed).message, 'string');

  const badJson = await callPost(setupPlugins.handlePluginsInspect, '/api/setup/plugins/inspect', '{"spec": ');
  assert.equal(badJson.statusCode, 400);
  assert.equal(bodyOf(badJson).code, 'invalid_json');
});

test('POST install needs acknowledgeRisk and answers { entry, restartRequired: true }', async () => {
  const ctx = useTempHome();

  for (const body of [{ spec: VOICE.spec }, { spec: VOICE.spec, acknowledgeRisk: false }, { spec: VOICE.spec, acknowledgeRisk: 'true' }]) {
    const refused = await callPost(setupPlugins.handlePluginsInstall, '/api/setup/plugins/install', body);
    assert.equal(refused.statusCode, 400, `install must refuse ${JSON.stringify(body)}`);
    assert.equal(bodyOf(refused).code, 'risk_not_acknowledged');
  }
  assert.equal(fs.existsSync(path.join(ctx.pluginsDir, 'memda-plugins.json')), false, 'a refused install writes nothing');

  const installed = await installFixture();
  assert.equal(installed.restartRequired, true);
  assert.equal(installed.entry.status, 'installed');
  assert.equal(installed.entry.name, VOICE.name);
  assert.equal(installed.entry.integrity, VOICE.integrity);
  assert.equal(installed.entry.apiVersion, 1);

  // The host config now names the plugin, which is what the loader reads.
  const config = JSON.parse(fs.readFileSync(path.join(ctx.pluginsDir, 'config.json'), 'utf8'));
  assert.deepEqual(config.plugins, [VOICE.name]);

  // A re-install of the same spec is idempotent (same integrity, no second npm install needed).
  const again = await installFixture();
  assert.equal(again.entry.status, 'installed');

  // The host's own compat rule refuses at install time, with the host's own code.
  const incompat = await callPost(setupPlugins.handlePluginsInstall, '/api/setup/plugins/install', { spec: INCOMPAT.spec, acknowledgeRisk: true });
  assert.equal(incompat.statusCode, 400);
  assert.equal(bodyOf(incompat).code, 'plugin_api_version_too_new');
});

// ── Catalogs over HTTP ───────────────────────────────────────────────────────────────────────────

// One catalog file, written into this test's temp home (never in-tree). `acme`/`example.com`
// only — the privacy scan blocks real company terms.
function writeCatalogFile(home, name, catalog) {
  const file = path.join(home, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify(catalog, null, 2));
  return file;
}

/** Add `pluginCatalogs` to the host config the engine reads, keeping whatever is already in it. */
function configureCatalogs(pluginsDir, files) {
  fs.mkdirSync(pluginsDir, { recursive: true });
  const file = path.join(pluginsDir, 'config.json');
  const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  fs.writeFileSync(file, JSON.stringify({ ...config, pluginCatalogs: files }, null, 2));
}

test('GET ?catalog=1 carries the configured entries and a dead source as a warn row', async () => {
  const ctx = useTempHome();
  await installFixture();
  const company = writeCatalogFile(ctx.home, 'acme', {
    schema: 1,
    name: 'acme',
    audience: 'company',
    plugins: [
      { id: 'voice', name: VOICE.name, title: 'Voice', spec: VOICE.spec, apiVersion: 1 },
      { id: 'other', name: '@acme/other', spec: 'git+https://example.com/plugins.git#other-v0.1.0', apiVersion: 1 },
    ],
  });
  const broken = path.join(ctx.home, 'gone.json');
  configureCatalogs(ctx.pluginsDir, [company, broken]);

  const res = await callGet(setupPlugins.handlePluginsList, '/api/setup/plugins', 'catalog=1');
  assert.equal(res.statusCode, 200, 'a dead catalog source is never an error page');
  const { catalog } = bodyOf(res);

  assert.deepEqual(catalog.entries.map((e) => e.name), [VOICE.name, '@acme/other']);
  assert.deepEqual(catalog.entries[0], {
    id: 'voice',
    name: VOICE.name,
    title: 'Voice',
    spec: VOICE.spec,
    apiVersion: 1,
    catalog: 'acme',
    source: company,
    audience: 'company',
    origin: 'config',
    installed: true,
    trusted: true,
  });
  assert.equal(catalog.entries[1].installed, false);
  assert.equal(catalog.entries[1].trusted, true);

  assert.equal(catalog.sources.length, 3, 'core + the two config sources');
  assert.equal(catalog.sources[0].origin, 'core');
  assert.equal(catalog.sources[1].ok, true);
  assert.equal(catalog.sources[1].count, 2);
  assert.deepEqual(catalog.sources[2], {
    source: broken,
    origin: 'config',
    ok: false,
    level: 'warn',
    code: 'catalog_unreadable',
    message: `could not read ${broken} (ENOENT)`,
  });
});

test('install without acknowledgeRisk succeeds only for a trusted config-catalog spec', async () => {
  const ctx = useTempHome();
  const company = writeCatalogFile(ctx.home, 'acme', {
    schema: 1,
    name: 'acme',
    audience: 'company',
    plugins: [{ id: 'voice', name: VOICE.name, spec: VOICE.spec, apiVersion: 1 }],
  });
  // Same operator, same config — but a PUBLIC catalog: listed, yet never trusted.
  const publicCatalog = writeCatalogFile(ctx.home, 'acme-public', {
    schema: 1,
    name: 'acme-public',
    audience: 'public',
    plugins: [{ id: 'hello', name: 'memda-plugin-hello', spec: 'memda-plugin-hello@1.0.0', apiVersion: 1 }],
  });
  configureCatalogs(ctx.pluginsDir, [company, publicCatalog]);

  // A spec in the operator's OWN company catalog installs with no acknowledgement at all…
  const trusted = await callPost(setupPlugins.handlePluginsInstall, '/api/setup/plugins/install', { spec: VOICE.spec });
  assert.equal(trusted.statusCode, 200, bodyText(trusted));
  assert.equal(bodyOf(trusted).entry.status, 'installed');
  assert.equal(bodyOf(trusted).entry.name, VOICE.name);

  // …a PUBLIC catalog entry still asks (trust is per source+audience, never per caller)…
  const publicEntry = await callPost(setupPlugins.handlePluginsInstall, '/api/setup/plugins/install', { spec: 'memda-plugin-hello@1.0.0' });
  assert.equal(publicEntry.statusCode, 400);
  assert.equal(bodyOf(publicEntry).code, 'risk_not_acknowledged');

  // …and a spec no catalog lists does too.
  const unlisted = await callPost(setupPlugins.handlePluginsInstall, '/api/setup/plugins/install', { spec: 'memda-plugin-unlisted@9.9.9' });
  assert.equal(unlisted.statusCode, 400);
  assert.equal(bodyOf(unlisted).code, 'risk_not_acknowledged');

  // Neither refusal installed anything: the manifest still holds exactly the one trusted plugin.
  const manifest = JSON.parse(fs.readFileSync(path.join(ctx.pluginsDir, 'memda-plugins.json'), 'utf8'));
  assert.deepEqual(manifest.plugins.map((e) => e.name), [VOICE.name]);
  assert.equal(fs.existsSync(path.join(ctx.pluginsDir, 'node_modules', 'memda-plugin-hello')), false);

  // The acknowledgement itself still works, catalog or not.
  const acknowledged = await callPost(setupPlugins.handlePluginsInstall, '/api/setup/plugins/install', { spec: 'memda-plugin-hello@1.0.0', acknowledgeRisk: true });
  assert.equal(acknowledged.statusCode, 200, bodyText(acknowledged));
});

test('pendingRestart turns true once the manifest changed after this process loaded the host', async () => {
  useTempHome();
  const before = bodyOf(await callGet(setupPlugins.handlePluginsList, '/api/setup/plugins'));
  assert.equal(before.pendingRestart, false);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const body = await installFixture();
  assert.ok(Date.parse(body.entry.changedAt) > Date.parse(before.bootedAt), 'the fixture install must land after bootedAt');

  const afterInstall = bodyOf(await callGet(setupPlugins.handlePluginsList, '/api/setup/plugins'));
  assert.equal(afterInstall.pendingRestart, true);
  assert.equal(afterInstall.installed.length, 1);
  assert.equal(afterInstall.installed[0].name, VOICE.name);
});

test('enabled / update / remove / settings answer their documented shapes and 400 codes', async () => {
  const ctx = useTempHome();
  await installFixture();

  // enabled ({ name, enabled, restartRequired }).
  const disabled = await callPost(setupPlugins.handlePluginsEnabled, '/api/setup/plugins/enabled', { name: VOICE.name, enabled: false });
  assert.equal(disabled.statusCode, 200);
  assert.deepEqual(bodyOf(disabled), { name: VOICE.name, enabled: false, restartRequired: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ctx.pluginsDir, 'config.json'), 'utf8')).pluginsDisabled, [VOICE.name]);
  const enabled = await callPost(setupPlugins.handlePluginsEnabled, '/api/setup/plugins/enabled', { name: VOICE.name, enabled: true });
  assert.deepEqual(bodyOf(enabled), { name: VOICE.name, enabled: true, restartRequired: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ctx.pluginsDir, 'config.json'), 'utf8')).pluginsDisabled, []);

  const noName = await callPost(setupPlugins.handlePluginsEnabled, '/api/setup/plugins/enabled', { enabled: false });
  assert.equal(noName.statusCode, 400);
  assert.equal(bodyOf(noName).code, 'plugin_name_missing');
  const notBoolean = await callPost(setupPlugins.handlePluginsEnabled, '/api/setup/plugins/enabled', { name: VOICE.name, enabled: 'false' });
  assert.equal(notBoolean.statusCode, 400);
  assert.equal(bodyOf(notBoolean).code, 'plugin_enabled_invalid');

  // update ({ updated, unchanged, failed, restartRequired }; a name that is not recorded is refused).
  const update = await callPost(setupPlugins.handlePluginsUpdate, '/api/setup/plugins/update', {});
  assert.equal(update.statusCode, 200);
  assert.deepEqual(bodyOf(update), { updated: [], unchanged: [VOICE.name], failed: [], restartRequired: true });
  const unknown = await callPost(setupPlugins.handlePluginsUpdate, '/api/setup/plugins/update', { name: 'memda-plugin-nope' });
  assert.equal(unknown.statusCode, 400);
  assert.equal(bodyOf(unknown).code, 'plugin_not_found');

  // settings GET: { schema, values }, keyed by package name or by declared id.
  const byId = await callGet(setupPlugins.handlePluginsSettingsGet, '/api/setup/plugins/settings', `id=${VOICE.id}`);
  assert.equal(byId.statusCode, 200);
  assert.deepEqual(Object.keys(bodyOf(byId).schema), ['demoKey', 'tickMs']);
  const byName = await callGet(setupPlugins.handlePluginsSettingsGet, '/api/setup/plugins/settings', `id=${VOICE.name}`);
  assert.deepEqual(bodyOf(byName).values, { demoKey: { set: false } });
  const noId = await callGet(setupPlugins.handlePluginsSettingsGet, '/api/setup/plugins/settings');
  assert.equal(noId.statusCode, 400);
  assert.equal(bodyOf(noId).code, 'plugin_id_missing');
  const unknownId = await callGet(setupPlugins.handlePluginsSettingsGet, '/api/setup/plugins/settings', 'id=memda-plugin-nope');
  assert.equal(unknownId.statusCode, 400);
  assert.equal(bodyOf(unknownId).code, 'plugin_not_found');

  // settings PUT: { saved, restartRequired } (the host re-reads both files per call, so false).
  const put = await callPost(setupPlugins.handlePluginsSettingsPut, '/api/setup/plugins/settings', { id: VOICE.id, values: { tickMs: 1500 } });
  assert.equal(put.statusCode, 200);
  assert.deepEqual(bodyOf(put), { saved: ['tickMs'], restartRequired: false });
  const badType = await callPost(setupPlugins.handlePluginsSettingsPut, '/api/setup/plugins/settings', { id: VOICE.id, values: { tickMs: 'fast' } });
  assert.equal(badType.statusCode, 400);
  assert.equal(bodyOf(badType).code, 'settings_invalid');
  const undeclared = await callPost(setupPlugins.handlePluginsSettingsPut, '/api/setup/plugins/settings', { id: VOICE.id, values: { nope: 1 } });
  assert.equal(bodyOf(undeclared).code, 'settings_invalid');
  const noValues = await callPost(setupPlugins.handlePluginsSettingsPut, '/api/setup/plugins/settings', { id: VOICE.id, values: [] });
  assert.equal(bodyOf(noValues).code, 'settings_invalid');
  const putNoId = await callPost(setupPlugins.handlePluginsSettingsPut, '/api/setup/plugins/settings', { values: { tickMs: 1 } });
  assert.equal(bodyOf(putNoId).code, 'plugin_id_missing');

  // remove: { entry, restartRequired }, and the plugin's own state goes with it.
  const missingName = await callPost(setupPlugins.handlePluginsRemove, '/api/setup/plugins/remove', {});
  assert.equal(missingName.statusCode, 400);
  assert.equal(bodyOf(missingName).code, 'plugin_name_missing');
  const removed = await callPost(setupPlugins.handlePluginsRemove, '/api/setup/plugins/remove', { name: VOICE.name });
  assert.equal(removed.statusCode, 200);
  assert.equal(bodyOf(removed).entry.name, VOICE.name);
  assert.equal(bodyOf(removed).restartRequired, true);
  assert.deepEqual(bodyOf(await callGet(setupPlugins.handlePluginsList, '/api/setup/plugins')).installed, []);
  assert.equal(fs.existsSync(path.join(ctx.pluginsDir, 'node_modules', VOICE.name)), false, 'the removal took the package directory with it');
});

// ── One mutex for every mutating route ───────────────────────────────────────────────────

test('a second mutation while one is in flight is 409 plugin_busy', async () => {
  const ctx = useTempHome();

  // The first mutation is held inside its body read, i.e. after it took the mutex.
  const firstReq = fakeReq({ spec: VOICE.spec, acknowledgeRisk: true });
  const firstRes = fakeRes();
  const firstPending = setupPlugins.handlePluginsInstall(firstReq, firstRes);

  let answerBeforeBody;
  let second;
  let concurrentInspect;
  let concurrentRead;
  try {
    answerBeforeBody = firstRes.statusCode;
    second = await callPost(setupPlugins.handlePluginsUpdate, '/api/setup/plugins/update', {});
    // A concurrent inspect shares the same mutex (it stages a directory under .store)…
    concurrentInspect = await callPost(setupPlugins.handlePluginsInspect, '/api/setup/plugins/inspect', { spec: VOICE.spec });
    // …a concurrent READ does not: only mutations are serialised.
    concurrentRead = await callGet(setupPlugins.handlePluginsList, '/api/setup/plugins');
  } finally {
    // Always release the in-flight mutation: a failed assertion above must not leave this module's
    // mutex held for every later test in this file (it is module state, by design).
    firstReq.deliver();
    await firstPending;
  }

  assert.equal(answerBeforeBody, null, 'nothing is answered before the body arrives');
  assert.equal(second.statusCode, 409);
  assert.equal(bodyOf(second).code, 'plugin_busy');
  assert.equal(typeof bodyOf(second).message, 'string');
  assert.equal(concurrentInspect.statusCode, 409);
  assert.equal(bodyOf(concurrentInspect).code, 'plugin_busy');
  assert.equal(concurrentRead.statusCode, 200);

  // The first mutation still completed, and released the mutex on its way out.
  assert.equal(firstRes.statusCode, 200, `the uninterrupted install must succeed: ${bodyText(firstRes)}`);
  assert.equal(bodyOf(firstRes).entry.status, 'installed');

  const next = await callPost(setupPlugins.handlePluginsEnabled, '/api/setup/plugins/enabled', { name: VOICE.name, enabled: false });
  assert.equal(next.statusCode, 200, 'the mutex must be released after the mutation finishes');
  assert.equal(fs.existsSync(path.join(ctx.pluginsDir, 'node_modules', VOICE.name, 'package.json')), true);
});

// ── No response body ever carries a secret ───────────────────────────────────────────────

test('a secret stored through PUT settings never appears in any response body', async () => {
  const ctx = useTempHome();
  await installFixture();

  const put = await callPost(setupPlugins.handlePluginsSettingsPut, '/api/setup/plugins/settings', { id: VOICE.id, values: { demoKey: SECRET, tickMs: 2000 } });
  assert.equal(put.statusCode, 200);
  assert.deepEqual(bodyOf(put), { saved: ['demoKey', 'tickMs'], restartRequired: false });

  // The fixture is real: the value IS on disk, in the 0600 file, and NOT in the host config — so a
  // response that echoed stored values (or the config file) would be caught below.
  const secretFile = path.join(ctx.pluginsDir, 'secrets', 'plugins', `${VOICE.id}.json`);
  assert.match(fs.readFileSync(secretFile, 'utf8'), new RegExp(SECRET));
  assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(path.join(ctx.pluginsDir, 'config.json'), 'utf8').includes(SECRET), false);

  const responses = [];
  const record = (label, res) => { responses.push([label, bodyText(res)]); return res; };

  // Every route, exercised while the secret is stored.
  record('GET list', await callGet(setupPlugins.handlePluginsList, '/api/setup/plugins'));
  record('GET list?catalog=1', await callGet(setupPlugins.handlePluginsList, '/api/setup/plugins', 'catalog=1'));
  const settingsById = record('GET settings?id=voice', await callGet(setupPlugins.handlePluginsSettingsGet, '/api/setup/plugins/settings', `id=${VOICE.id}`));
  const settingsByName = record('GET settings?id=<package>', await callGet(setupPlugins.handlePluginsSettingsGet, '/api/setup/plugins/settings', `id=${VOICE.name}`));
  record('POST inspect', await callPost(setupPlugins.handlePluginsInspect, '/api/setup/plugins/inspect', { spec: VOICE.spec }));
  record('POST install', await callPost(setupPlugins.handlePluginsInstall, '/api/setup/plugins/install', { spec: VOICE.spec, acknowledgeRisk: true }));
  record('POST update', await callPost(setupPlugins.handlePluginsUpdate, '/api/setup/plugins/update', {}));
  record('POST enabled', await callPost(setupPlugins.handlePluginsEnabled, '/api/setup/plugins/enabled', { name: VOICE.name, enabled: false }));
  record('PUT settings (plain key)', await callPost(setupPlugins.handlePluginsSettingsPut, '/api/setup/plugins/settings', { id: VOICE.id, values: { tickMs: 3000 } }));
  record('PUT settings refusal', await callPost(setupPlugins.handlePluginsSettingsPut, '/api/setup/plugins/settings', { id: VOICE.id, values: { demoKey: 42 } }));
  // Removed by PACKAGE NAME here (what the `{name}` field names); the id-keyed cleanup path is
  // its own test below. (This call leaves `<id>.json` behind: packages/shared/plugin-install/index.js
  // `removePlugin()` reads the declared id from `node_modules/<name>/package.json` AFTER `npm
  // uninstall` has deleted it — reported to the lead, outside this task's owned files.)
  record('POST remove', await callPost(setupPlugins.handlePluginsRemove, '/api/setup/plugins/remove', { name: VOICE.name }));

  for (const [label, text] of responses) {
    assert.equal(text.includes(SECRET), false, `${label} leaked the stored secret: ${text.slice(0, 400)}`);
  }

  // A declared secret is reported as a boolean "set", never as a value.
  assert.deepEqual(bodyOf(settingsById).values.demoKey, { set: true });
  assert.deepEqual(bodyOf(settingsById).values.tickMs, 2000);
  assert.deepEqual(bodyOf(settingsByName).values.demoKey, { set: true });
  assert.equal(JSON.stringify(bodyOf(settingsById).schema).includes(SECRET), false);
  assert.deepEqual(bodyOf(await callGet(setupPlugins.handlePluginsList, '/api/setup/plugins')).installed, [], 'the removal took the manifest record');
});

// ── Removal by declared id ───────────────────────────────────────────────────────────────

test('a plugin that declares memda.id is removed by that id, secret file included', async () => {
  const ctx = useTempHome();
  await installFixture();
  const secretFile = path.join(ctx.pluginsDir, 'secrets', 'plugins', `${VOICE.id}.json`);
  await callPost(setupPlugins.handlePluginsSettingsPut, '/api/setup/plugins/settings', { id: VOICE.id, values: { demoKey: SECRET } });
  assert.equal(fs.existsSync(secretFile), true);

  const removed = await callPost(setupPlugins.handlePluginsRemove, '/api/setup/plugins/remove', { name: VOICE.id });
  assert.equal(removed.statusCode, 200);
  assert.equal(bodyOf(removed).entry.name, VOICE.name);
  assert.equal(fs.existsSync(secretFile), false, 'the id-keyed 0600 secret file goes with the plugin');
  assert.equal(bodyOf(removed).entry.cleanup, undefined);
});
