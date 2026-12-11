'use strict';

// The engine's catalog reader — core's `packages/shared/plugin-install/catalog.json` plus the host config's
// `pluginCatalogs`, read on demand, never at boot.
//
// Hermetic: every source is a file this test wrote in a temp dir (never in-tree), and the two
// https cases inject `deps.fetch` (one rejection, one abort at a tiny `deps.catalogTimeoutMs`), so
// nothing here touches the network. The shape that matters most: a source that cannot be
// read/fetched is a WARN ROW, the call still resolves, and every other source's entries still come
// back. No real company names, hosts or emails — `acme` / `example.com` only.
//
// The CLI verb is exercised by spawning it (no static require), so it is declared as an input:
// @test-inputs: ../plugin-install/cli.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const engine = require('../plugin-install');
const { CORE_CATALOG } = require('../plugin-install/catalog');

const CLI = path.join(__dirname, '..', 'plugin-install', 'cli.js');

function tmpDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-catalog-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function layoutFor(base) {
  const root = path.join(base, 'inst');
  return { root, pluginsDir: path.join(root, 'plugins'), source: path.join(root, 'source') };
}

/**
 * The engine's deps, spelled the way packages/shared/plugin-install/cli.js realDeps() spells them.
 * Pass the layout under test so the engine resolves the host config the test wrote — the same
 * `MEMDA_PLUGINS_CONFIG` the installer sets — and never the real `~/.memda/config.json`.
 */
function depsFor(layout, overrides = {}) {
  return {
    fs,
    env: layout ? { MEMDA_PLUGINS_CONFIG: path.join(layout.pluginsDir, 'config.json') } : {},
    cwd: process.cwd(), execPath: process.execPath, now: () => 0, log() {}, warn() {}, ...overrides,
  };
}

function writeFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

/** A catalog file in a temp dir; `catalog` is an object (stringified) or a raw string. */
function writeCatalog(dir, name, catalog) {
  return writeFile(path.join(dir, `${name}.json`), typeof catalog === 'string' ? catalog : JSON.stringify(catalog, null, 2));
}

function writeHostConfig(layout, config) {
  return writeFile(path.join(layout.pluginsDir, 'config.json'), JSON.stringify(config, null, 2));
}

function writeManifest(layout, plugins) {
  return writeFile(path.join(layout.pluginsDir, 'memda-plugins.json'), JSON.stringify({ schema: 2, plugins }, null, 2));
}

// A company catalog. Deliberately no real vendor, host or person: `acme` / `example.com`.
const COMPANY = {
  schema: 1,
  name: 'acme',
  audience: 'company',
  plugins: [
    {
      id: 'dev-env',
      name: '@acme/dev-env',
      title: 'Dev environment',
      description: 'A throwaway dev environment plugin.',
      spec: 'git+https://example.com/plugins.git#dev-env-v0.1.0',
      homepage: 'https://example.com/dev-env',
      apiVersion: 1,
    },
    { id: 'voice', name: '@acme/voice', title: 'Voice', spec: 'git+https://example.com/plugins.git#voice-v0.2.0', apiVersion: 1 },
  ],
};

const OWNER = {
  schema: 1,
  name: 'owner-tools',
  audience: 'owner',
  plugins: [{ id: 'secret-tool', name: '@acme/secret-tool', spec: 'git+https://example.com/private.git#secret-tool-v1.0.0', apiVersion: 1 }],
};

const PUBLIC = {
  schema: 1,
  name: 'acme-public',
  audience: 'public',
  plugins: [{ id: 'hello', name: '@acme/hello', spec: 'git+https://example.com/plugins.git#hello-v0.1.0', apiVersion: 1 }],
};

// ── Core, local catalogs, audience and installed flags ───────────────────────────────────

test('core ships an empty public catalog and it is always the first source', async (t) => {
  const layout = layoutFor(tmpDir(t));
  const { entries, sources } = await engine.catalog(depsFor(layout), { layout });

  assert.deepEqual(entries, [], 'core ships no public plugins yet');
  assert.equal(sources.length, 1);
  assert.deepEqual(sources[0], { source: CORE_CATALOG, origin: 'core', name: 'core', audience: 'public', ok: true, count: 0 });
});

test('a local catalog in pluginCatalogs yields its entries with catalog/source/audience/origin/installed', async (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const file = writeCatalog(base, 'acme', COMPANY);
  writeHostConfig(layout, { plugins: [], pluginCatalogs: [file] });
  // One of the two entries is installed, so the flag has to come from the manifest.
  writeManifest(layout, [
    { spec: COMPANY.plugins[0].spec, name: '@acme/dev-env', status: 'installed' },
    { spec: 'git+https://example.com/plugins.git#gone-v9.9.9', name: '@acme/gone', status: 'failed' },
  ]);

  const { entries, sources } = await engine.catalog(depsFor(layout), { layout });

  assert.deepEqual(sources, [
    { source: CORE_CATALOG, origin: 'core', name: 'core', audience: 'public', ok: true, count: 0 },
    { source: file, origin: 'config', name: 'acme', audience: 'company', ok: true, count: 2 },
  ]);
  assert.equal(entries.length, 2);

  const [devEnv, voice] = entries;
  assert.equal(devEnv.name, '@acme/dev-env');
  assert.equal(devEnv.catalog, 'acme');
  assert.equal(devEnv.source, file);
  assert.equal(devEnv.audience, 'company');
  assert.equal(devEnv.origin, 'config');
  assert.equal(devEnv.installed, true);
  assert.equal(devEnv.trusted, true, 'a config catalog for company use is trusted');
  // The catalog row's own fields survive untouched.
  assert.equal(devEnv.title, 'Dev environment');
  assert.equal(devEnv.apiVersion, 1);
  assert.equal(devEnv.homepage, 'https://example.com/dev-env');

  assert.equal(voice.name, '@acme/voice');
  assert.equal(voice.installed, false, 'only an installed manifest entry marks an entry installed');
});

test('trust is per source+audience — a config public catalog is listed but never trusted', async (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const company = writeCatalog(base, 'acme', COMPANY);
  const owner = writeCatalog(base, 'owner-tools', OWNER);
  const publicCatalog = writeCatalog(base, 'acme-public', PUBLIC);
  writeHostConfig(layout, { pluginCatalogs: [publicCatalog, company, owner] });

  const { entries, sources } = await engine.catalog(depsFor(layout), { layout });

  assert.deepEqual(sources.map((s) => [s.origin, s.name, s.audience]), [
    ['core', 'core', 'public'],
    ['config', 'acme-public', 'public'],
    ['config', 'acme', 'company'],
    ['config', 'owner-tools', 'owner'],
  ]);
  const byName = new Map(entries.map((e) => [e.name, e]));
  assert.equal(byName.get('@acme/hello').trusted, false, 'a public catalog is never trusted, even from the config');
  assert.equal(byName.get('@acme/dev-env').trusted, true);
  assert.equal(byName.get('@acme/secret-tool').trusted, true);
  assert.deepEqual([...new Set(entries.map((e) => e.audience))], ['public', 'company', 'owner']);
});

test('a name two catalogs both list is kept once and the later source records what it shadowed', async (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const first = writeCatalog(base, 'first', { schema: 1, name: 'first', audience: 'owner', plugins: [{ id: 'dup', name: '@acme/dup', spec: 'git+https://example.com/a.git#v1' }] });
  const second = writeCatalog(base, 'second', {
    schema: 1,
    name: 'second',
    audience: 'company',
    plugins: [
      { id: 'dup', name: '@acme/dup', spec: 'git+https://example.com/b.git#v2' },
      { id: 'other', name: '@acme/other', spec: 'git+https://example.com/b.git#v1' },
    ],
  });
  writeHostConfig(layout, { pluginCatalogs: [first, second] });

  const { entries, sources } = await engine.catalog(depsFor(layout), { layout });

  assert.deepEqual(entries.map((e) => e.name), ['@acme/dup', '@acme/other']);
  assert.equal(entries[0].source, first, 'the first source wins the name');
  assert.equal(sources[1].count, 1, 'the first source kept the name');
  assert.equal(sources[1].shadowed, undefined, 'nothing was shadowed for the first source');
  assert.equal(sources[2].shadowed, 1);
  assert.equal(sources[2].count, 1);
});

test('an entry missing id/name/spec is dropped and counted once, and the rest still list', async (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const file = writeCatalog(base, 'partial', {
    schema: 1,
    name: 'partial',
    audience: 'company',
    plugins: [
      { id: 'ok', name: '@acme/ok', spec: 'git+https://example.com/p.git#v1' },
      { id: 'no-name', spec: 'git+https://example.com/p.git#v2' },
      { name: '@acme/no-spec', spec: '   ' },
      null,
      { id: 'no-name-2', name: '', spec: 'x' },
    ],
  });
  writeHostConfig(layout, { pluginCatalogs: [file] });

  const { entries, sources } = await engine.catalog(depsFor(layout), { layout });

  assert.deepEqual(entries.map((e) => e.name), ['@acme/ok']);
  assert.equal(sources[1].ok, true);
  assert.equal(sources[1].count, 1);
  assert.equal(sources[1].skipped, 4, 'the four unusable entries are counted once on the row');
});

// ── A broken source is a warn row, never a throw ──────────────────────────────────────────

test('a missing local file, a malformed one and a relative path each warn, and the good source still lists', async (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const good = writeCatalog(base, 'acme', COMPANY);
  const missing = path.join(base, 'gone.json');
  const malformed = writeCatalog(base, 'malformed', '{ "schema": 1, ');
  writeHostConfig(layout, {
    pluginCatalogs: [missing, malformed, 'relative/catalog.json', good],
  });

  const { entries, sources } = await engine.catalog(depsFor(layout), { layout });

  const rows = sources.slice(1);
  assert.deepEqual(rows.map((r) => r.code), ['catalog_unreadable', 'catalog_invalid', 'catalog_invalid', undefined]);
  assert.deepEqual(rows.map((r) => r.source), [missing, malformed, 'relative/catalog.json', good]);
  for (const row of rows.slice(0, 3)) {
    assert.equal(row.ok, false);
    assert.equal(row.level, 'warn');
    assert.equal(row.origin, 'config');
    assert.equal(typeof row.message, 'string');
  }
  assert.equal(rows[3].ok, true);
  // The whole point: the caller still got the usable catalog's entries.
  assert.deepEqual(entries.map((e) => e.name), ['@acme/dev-env', '@acme/voice']);
});

test('schema, audience and plugins are validated, and http:// is refused rather than fetched', async (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  writeHostConfig(layout, {
    pluginCatalogs: [
      writeCatalog(base, 'schema-2', { schema: 2, name: 'x', audience: 'company', plugins: [] }),
      writeCatalog(base, 'audience', { schema: 1, name: 'x', audience: 'stranger', plugins: [] }),
      writeCatalog(base, 'no-plugins', { schema: 1, name: 'x', audience: 'company' }),
      writeCatalog(base, 'array', '[]'),
      'http://example.com/catalog.json',
    ],
  });

  const fetchCalls = [];
  const { entries, sources } = await engine.catalog(depsFor(layout, { fetch: (...args) => { fetchCalls.push(args); throw new Error('should not be called'); } }), { layout });

  assert.deepEqual(entries, []);
  assert.deepEqual(fetchCalls, [], 'a non-https URL is never fetched');
  const codes = sources.slice(1).map((r) => r.code);
  assert.deepEqual(codes, ['catalog_invalid', 'catalog_invalid', 'catalog_invalid', 'catalog_invalid', 'catalog_insecure']);
  assert.match(sources[5].message, /not https/);
});

test('an unreachable https catalog is a warn row and the local source still lists', async (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const good = writeCatalog(base, 'acme', COMPANY);
  const url = 'https://example.com/company/catalog.json';
  writeHostConfig(layout, { pluginCatalogs: [url, good] });

  const deps = depsFor(layout, {
    async fetch() { throw new Error('getaddrinfo ENOTFOUND example.com'); },
  });
  const { entries, sources } = await engine.catalog(deps, { layout });

  assert.deepEqual(sources[1], {
    source: url,
    origin: 'config',
    ok: false,
    level: 'warn',
    code: 'catalog_fetch_failed',
    message: `${url} could not be fetched (getaddrinfo ENOTFOUND example.com)`,
  });
  assert.equal(sources[2].ok, true);
  assert.deepEqual(entries.map((e) => e.name), ['@acme/dev-env', '@acme/voice']);
});

test('a fetch that never settles is aborted by the timeout and reported as catalog_timeout', async (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const url = 'https://example.com/slow.json';
  writeHostConfig(layout, { pluginCatalogs: [url] });

  let sawSignal = null;
  const deps = depsFor(layout, {
    catalogTimeoutMs: 5,
    fetch(_url, options = {}) {
      sawSignal = options.signal || null;
      return new Promise((_resolve, reject) => {
        if (sawSignal) sawSignal.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })));
      });
    },
  });

  const { sources } = await engine.catalog(deps, { layout });
  assert.ok(sawSignal, 'the fetch is handed an AbortSignal so a hung URL cannot hang the tab');
  assert.equal(sawSignal.aborted, true);
  assert.equal(sources[1].code, 'catalog_timeout');
  assert.equal(sources[1].ok, false);
  assert.match(sources[1].message, /did not answer within 5 ms/);
});

test('a non-2xx response is catalog_fetch_failed, and an https catalog that parses is read', async (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  writeHostConfig(layout, { pluginCatalogs: ['https://example.com/missing.json', 'https://example.com/good.json'] });

  const seen = [];
  const deps = depsFor(layout, {
    async fetch(url) {
      seen.push(url);
      if (url.endsWith('missing.json')) return { ok: false, status: 404, text: async () => 'not found' };
      return { ok: true, status: 200, text: async () => JSON.stringify(COMPANY) };
    },
  });
  const { entries, sources } = await engine.catalog(deps, { layout });

  assert.deepEqual(seen, ['https://example.com/missing.json', 'https://example.com/good.json']);
  assert.equal(sources[1].code, 'catalog_fetch_failed');
  assert.match(sources[1].message, /HTTP 404/);
  assert.equal(sources[2].ok, true);
  assert.equal(sources[2].source, 'https://example.com/good.json');
  assert.deepEqual(entries.map((e) => e.name), ['@acme/dev-env', '@acme/voice']);
});

test('a host config that is unreadable JSON warns once and never throws', async (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  // Raw text: a hand-edited config.json is exactly how this happens in the field.
  writeFile(path.join(layout.pluginsDir, 'config.json'), '{ "pluginCatalogs": [');

  const { entries, sources } = await engine.catalog(depsFor(layout), { layout });

  assert.deepEqual(entries, []);
  assert.equal(sources.length, 2);
  assert.equal(sources[1].code, 'catalog_invalid');
  assert.equal(sources[1].origin, 'config');
  assert.match(sources[1].message, /config\.json/);
});

test('a catalog path that is a directory, and a pluginCatalogs that is not an array, warn and never throw', async (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const dir = path.join(base, 'a-directory.json');
  fs.mkdirSync(dir, { recursive: true });
  writeHostConfig(layout, { pluginCatalogs: [dir, 42, null] });

  const { sources } = await engine.catalog(depsFor(layout), { layout });

  assert.deepEqual(sources.slice(1).map((r) => r.code), ['catalog_unreadable', 'catalog_invalid', 'catalog_invalid']);

  // `pluginCatalogs` itself not being an array is not a catalog source at all — just no extras.
  writeHostConfig(layout, { pluginCatalogs: 'https://example.com/nope.json' });
  const { sources: none } = await engine.catalog(depsFor(layout, { fetch: () => { throw new Error('must not fetch'); } }), { layout });
  assert.equal(none.length, 1);
});

// ── ONE config file — the catalogs come from the file the host reads ────────────────────────

test('`pluginCatalogs` comes from the resolved host config, never a legacy <root>/plugins/config.json', async (t) => {
  const base = tmpDir(t);
  const layout = layoutFor(base);
  const hostCatalog = writeCatalog(base, 'host', { schema: 1, name: 'host', audience: 'company', plugins: [{ id: 'h', name: '@acme/from-host', spec: 'git+https://example.com/h.git#v1' }] });
  const legacyCatalog = writeCatalog(base, 'legacy', { schema: 1, name: 'legacy', audience: 'company', plugins: [{ id: 'l', name: '@acme/from-legacy', spec: 'git+https://example.com/l.git#v1' }] });
  // The older file, still beside the manifest, listing a DIFFERENT catalog set. The host never
  // reads it, so the engine must not either — otherwise `catalog` advertises what the host cannot load.
  writeFile(path.join(layout.pluginsDir, 'config.json'), JSON.stringify({ pluginCatalogs: [legacyCatalog] }));

  // (a) no MEMDA_PLUGINS_CONFIG: deps.home decides, as it does for the host's own `defaultConfigPath`.
  const homeDir = path.join(base, 'home');
  writeFile(path.join(homeDir, '.memda', 'config.json'), JSON.stringify({ pluginCatalogs: [hostCatalog] }));
  const byHome = await engine.catalog(depsFor(layout, { env: {}, home: homeDir }), { layout });
  assert.deepEqual(byHome.sources.filter((s) => s.origin === 'config').map((s) => s.name), ['host']);
  assert.deepEqual(byHome.entries.map((e) => e.name), ['@acme/from-host']);

  // (b) MEMDA_PLUGINS_CONFIG wins over deps.home — the installer's own spelling for an install root.
  const envConfig = path.join(base, 'env-config.json');
  writeFile(envConfig, JSON.stringify({ pluginCatalogs: [legacyCatalog] }));
  const byEnv = await engine.catalog(depsFor(layout, { env: { MEMDA_PLUGINS_CONFIG: envConfig }, home: homeDir }), { layout });
  assert.deepEqual(byEnv.sources.filter((s) => s.origin === 'config').map((s) => s.name), ['legacy']);
  assert.deepEqual(byEnv.entries.map((e) => e.name), ['@acme/from-legacy']);
});

// ── The CLI verb (`node packages/shared/plugin-install/cli.js catalog`) ─────────────────────────────

test('the CLI groups by audience, marks installed entries, warns on a dead source and exits 0', (t) => {
  const root = tmpDir(t);
  const pluginsDir = path.join(root, 'plugins');
  const company = writeCatalog(root, 'acme', COMPANY);
  const owner = writeCatalog(root, 'owner-tools', OWNER);
  const missing = path.join(root, 'gone.json');
  writeFile(path.join(pluginsDir, 'config.json'), JSON.stringify({ pluginCatalogs: [owner, missing, company] }));
  writeManifest({ pluginsDir }, [{ spec: COMPANY.plugins[0].spec, name: '@acme/dev-env', status: 'installed' }]);

  // The host config is the file `defaultConfigPath` resolves, so the test states it the way the
  // installer does — never the real `~/.memda/config.json` (no real state is read).
  const env = { ...process.env, MEMDA_PLUGINS_CONFIG: path.join(pluginsDir, 'config.json'), MEMDA_PLUGINS_PATH: pluginsDir };
  const run = (args) => childProcess.spawnSync(process.execPath, [CLI, ...args, '--root', root], { encoding: 'utf8', env });

  const human = run(['catalog']);
  assert.equal(human.status, 0, 'a warning source must not make `catalog` fail');
  const lines = human.stdout.split('\n');
  assert.equal(lines[0], 'owner:');
  assert.ok(lines.includes('  available  @acme/secret-tool  git+https://example.com/private.git#secret-tool-v1.0.0'), human.stdout);
  assert.ok(lines.includes('company:'));
  assert.ok(lines.includes('  installed  @acme/dev-env  git+https://example.com/plugins.git#dev-env-v0.1.0'), human.stdout);
  assert.ok(lines.includes('public:'), 'every audience is grouped, even when empty');
  assert.match(human.stderr, /^warning: \[config\] could not read .*gone\.json/m);

  const json = run(['catalog', '--json']);
  assert.equal(json.status, 0);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.entries.map((e) => e.name), ['@acme/secret-tool', '@acme/dev-env', '@acme/voice']);
  assert.equal(parsed.sources.length, 4);
  assert.equal(parsed.sources[0].origin, 'core');
  assert.equal(parsed.sources.filter((s) => s.ok === false).length, 1);

  // Usage: `catalog` takes no arguments and is in the usage text.
  const extra = run(['catalog', 'x']);
  assert.equal(extra.status, 2);
  assert.match(extra.stderr, /catalog takes no arguments/);
  const help = run(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stderr, /catalog\s+show the configured plugin catalogs/);
});

test('the CLI on a machine with no catalogs configured still exits 0 and prints the empty groups', (t) => {
  const root = tmpDir(t);
  const pluginsDir = path.join(root, 'plugins');
  fs.mkdirSync(pluginsDir, { recursive: true });
  const env = { ...process.env, MEMDA_PLUGINS_CONFIG: path.join(pluginsDir, 'config.json'), MEMDA_PLUGINS_PATH: pluginsDir };
  const res = childProcess.spawnSync(process.execPath, [CLI, 'catalog', '--root', root], { encoding: 'utf8', env });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /owner:\n {2}\(none\)\ncompany:\n {2}\(none\)\npublic:\n {2}\(none\)/);
  assert.equal(res.stderr, '');
});
