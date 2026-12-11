'use strict';

// One rule, two callers. `manifest-check.checkManifest` is the host's compat rule, and the load
// path (packages/shared/plugin-host/index.js `activateOne`) plus the coming install engine both call it. The
// "one-rule meta-test" below pins that: every fixture is loaded through the REAL host and its
// refusal must carry exactly the code/message `checkManifest` produced for the same manifest, so a
// re-inlined check on either side fails here.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const manifestCheck = require('../plugin-host/manifest-check');
const host = require('../plugin-host');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-manifest-check-'));
const silent = { log() {}, warn() {}, error() {} };

after(() => {
  host.resetPluginHost();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ── (a) the fixture table: one manifest per refusal code, plus the valid one ───────────────
//
// `memda` is the package.json `memda` block (undefined = no block at all); `apiVersion` /
// `requiredFeatures` are what the plugin MODULE exports (undefined = the module omits them).
// `options` overrides what the caller passes to checkManifest; `meta: false` marks a fixture the
// real host cannot reproduce (its own supported list has no gap), so the meta-test skips it only
// for that stated reason.
const FIXTURES = [
  {
    name: 'ok',
    memda: { apiVersion: 1 },
    apiVersion: 1,
    expect: { ok: true, apiVersion: 1, requiredFeatures: [] },
  },
  {
    name: 'ok-package-json-only',
    memda: { apiVersion: 1, requiredFeatures: ['config'] },
    apiVersion: undefined,
    expect: { ok: true, apiVersion: 1, requiredFeatures: ['config'] },
  },
  {
    name: 'missing-api-version',
    memda: undefined,
    apiVersion: 1,
    expect: {
      ok: false,
      code: 'plugin_api_version_missing',
      message: 'plugin_api_version_missing: package.json memda.apiVersion is missing; declare it (this host supports 1)',
    },
  },
  {
    name: 'api-version-mismatch',
    memda: { apiVersion: 2 },
    apiVersion: 1,
    expect: {
      ok: false,
      code: 'plugin_api_version_mismatch',
      message: 'module exports apiVersion 1 but package.json memda.apiVersion is 2; make them agree',
    },
  },
  {
    name: 'api-version-invalid',
    memda: { apiVersion: '1' },
    apiVersion: undefined,
    expect: {
      ok: false,
      code: 'plugin_api_version_invalid',
      message: 'apiVersion must be a non-negative integer, got "1"',
    },
  },
  {
    name: 'api-version-too-old',
    memda: { apiVersion: 0 },
    apiVersion: undefined,
    expect: {
      ok: false,
      code: 'plugin_api_version_too_old',
      message: 'targets apiVersion 0, which is older than the oldest this host supports (1); update the plugin',
    },
  },
  {
    name: 'api-version-too-new',
    memda: { apiVersion: 2 },
    apiVersion: undefined,
    expect: {
      ok: false,
      code: 'plugin_api_version_too_new',
      message: 'targets apiVersion 2, which is newer than this host supports (up to 1); update Memda / CTM (create-memda update) or use an older plugin release',
    },
  },
  {
    name: 'api-version-unsupported',
    memda: { apiVersion: 2 },
    apiVersion: undefined,
    options: { supported: [1, 3] },
    meta: false, // this host supports [1] only, so its own list has no gap to fall into
    expect: {
      ok: false,
      code: 'plugin_api_version_unsupported',
      message: 'targets apiVersion 2, which this host does not support (supported: 1, 3)',
    },
  },
  {
    name: 'features-invalid-package-json',
    memda: { apiVersion: 1, requiredFeatures: 'config' },
    apiVersion: undefined,
    expect: {
      ok: false,
      code: 'plugin_features_invalid',
      message: 'requiredFeatures in package.json memda.requiredFeatures must be an array of feature names',
    },
  },
  {
    name: 'features-invalid-entry-export',
    memda: { apiVersion: 1 },
    apiVersion: 1,
    requiredFeatures: ['Config'],
    expect: {
      ok: false,
      code: 'plugin_features_invalid',
      message: 'invalid requiredFeatures entry "Config" in the module export',
    },
  },
  {
    name: 'features-mismatch',
    memda: { apiVersion: 1, requiredFeatures: ['config'] },
    apiVersion: 1,
    requiredFeatures: ['storage'],
    expect: {
      ok: false,
      code: 'plugin_features_mismatch',
      message: 'module exports requiredFeatures [storage] but package.json memda.requiredFeatures is [config]; make them agree',
    },
  },
  {
    name: 'feature-unsupported',
    memda: { apiVersion: 1, requiredFeatures: ['quantum-relay-v9'] },
    apiVersion: 1,
    expect: {
      ok: false,
      code: 'plugin_feature_unsupported',
      message: 'plugin_feature_unsupported: requires host feature quantum-relay-v9, which this host does not implement',
    },
  },
  // `memda.id` is optional, and when declared the module's exported id must
  // agree with it — the host keys `api.config`/`api.secrets` by the EXPORTED id, while the CLI and
  // the routes may name the plugin by PACKAGE NAME, so the two disagreeing would silently key
  // settings on a name nothing writes.
  {
    name: 'id-agrees',
    exportId: 'voice',
    memda: { apiVersion: 1, id: 'voice' },
    apiVersion: 1,
    expect: { ok: true, apiVersion: 1, requiredFeatures: [] },
  },
  {
    name: 'id-mismatch',
    exportId: 'memda-plugin-voice',
    memda: { apiVersion: 1, id: 'voice' },
    apiVersion: 1,
    expect: {
      ok: false,
      code: 'plugin_id_mismatch',
      message: 'module exports id "memda-plugin-voice" but package.json memda.id is "voice"; make them agree',
    },
  },
  {
    name: 'features-unsupported-plural',
    memda: { apiVersion: 1, requiredFeatures: ['quantum-relay-v9', 'warp-drive-v2'] },
    apiVersion: 1,
    expect: {
      ok: false,
      code: 'plugin_feature_unsupported',
      message: 'plugin_feature_unsupported: requires host features quantum-relay-v9, warp-drive-v2, which this host does not implement',
    },
  },
];

function pkgJsonFor(fixture) {
  const pkg = { name: fixture.name, version: '1.0.0', main: 'index.js' };
  if (fixture.memda !== undefined) pkg.memda = fixture.memda;
  return pkg;
}

// `exportId` is the id the MODULE exports when it must differ from the fixture's name.
const exportIdOf = (fixture) => (fixture.exportId === undefined ? fixture.name : fixture.exportId);

function exportedFor(fixture) {
  return { id: exportIdOf(fixture), apiVersion: fixture.apiVersion, requiredFeatures: fixture.requiredFeatures };
}

test('(a) checkManifest: one fixture per refusal code, exact code and message', () => {
  const seen = new Set();
  for (const fixture of FIXTURES) {
    const result = manifestCheck.checkManifest(pkgJsonFor(fixture), { exported: exportedFor(fixture), ...fixture.options });
    if (fixture.expect.ok) {
      assert.deepEqual(result, fixture.expect, `${fixture.name}: a valid manifest is accepted`);
      assert.equal(typeof result.apiVersion, 'number');
      continue;
    }
    assert.equal(result.ok, false, `${fixture.name}: refused`);
    assert.equal(result.code, fixture.expect.code, `${fixture.name}: machine code`);
    assert.equal(result.message, fixture.expect.message, `${fixture.name}: message is the earlier one verbatim`);
    seen.add(result.code);
  }
  // every refusal code in MANIFEST_CODES except settings_invalid (settings are not a manifest-level
  // check) is pinned by at least one fixture above.
  const pinned = [...seen].sort();
  assert.deepEqual(pinned, [
    'plugin_api_version_invalid',
    'plugin_api_version_mismatch',
    'plugin_api_version_missing',
    'plugin_api_version_too_new',
    'plugin_api_version_too_old',
    'plugin_api_version_unsupported',
    'plugin_feature_unsupported',
    'plugin_features_invalid',
    'plugin_features_mismatch',
    'plugin_id_mismatch',
  ]);
});

test('(a) checkManifest without `exported` (install time) skips the export-agreement checks', () => {
  // The engine reads a packed package.json and never requires the module, so an install-time check
  // must not invent an export to disagree with.
  assert.deepEqual(manifestCheck.checkManifest({ memda: { apiVersion: 1, requiredFeatures: ['config'] } }), {
    ok: true, apiVersion: 1, requiredFeatures: ['config'],
  });
  assert.equal(manifestCheck.checkManifest(null).code, 'plugin_api_version_missing');
  assert.equal(manifestCheck.checkManifest({}).code, 'plugin_api_version_missing');
  assert.equal(manifestCheck.checkManifest({ memda: { apiVersion: 2 } }, { supported: [1, 3] }).code, 'plugin_api_version_unsupported');
});

// ── (b) the one-rule meta-test: the real host refuses each fixture identically ─────────────

function writeFixturePlugin(fixture) {
  const dir = path.join(tmp, `plugin-${fixture.name}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkgJsonFor(fixture)));
  const apiVersion = fixture.apiVersion === undefined ? '' : `apiVersion: ${JSON.stringify(fixture.apiVersion)}, `;
  const requiredFeatures = fixture.requiredFeatures === undefined ? '' : `requiredFeatures: ${JSON.stringify(fixture.requiredFeatures)}, `;
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: ${JSON.stringify(exportIdOf(fixture))}, ${apiVersion}${requiredFeatures}activate() {} };\n`);
  const configPath = path.join(tmp, `config-${fixture.name}.json`);
  fs.writeFileSync(configPath, JSON.stringify({ plugins: [dir] }));
  return { dir, configPath };
}

test('(b) one-rule meta-test: the host load path refuses every fixture exactly as checkManifest does', () => {
  let checked = 0;
  for (const fixture of FIXTURES) {
    if (fixture.meta === false) continue;
    const { configPath } = writeFixturePlugin(fixture);
    // MEMDA_PLUGINS_CONFIG is isolated per fixture and passed through the loader's env, never set
    // on process.env; `home` and `repoRoot` point at an empty temp dir so nothing else is discovered.
    const status = host.loadPlugins({
      host: 'test', env: { MEMDA_PLUGINS_CONFIG: configPath }, home: tmp, logger: silent, repoRoot: tmp, force: true,
    });
    const compat = manifestCheck.checkManifest(pkgJsonFor(fixture), {
      exported: exportedFor(fixture), supported: [...host.SUPPORTED_API_VERSIONS], features: status.features,
    });
    assert.equal(status.plugins.length, 1, `${fixture.name}: exactly one plugin`);
    const [record] = status.plugins;
    if (compat.ok) {
      assert.equal(record.status, 'active', `${fixture.name}: ${compat.message || 'accepted'}`);
      assert.equal(record.apiVersion, compat.apiVersion);
      assert.deepEqual(record.requiredFeatures, compat.requiredFeatures);
      checked += 1;
      continue;
    }
    assert.equal(record.status, 'failed', `${fixture.name}: refused by the host`);
    assert.equal(record.code, compat.code, `${fixture.name}: the host reports the same code`);
    // The host names the plugin by its EXPORTED id (that is the name it keys settings with).
    assert.equal(record.error, `plugin ${exportIdOf(fixture)}: ${compat.message}`, `${fixture.name}: the host reports the same message`);
    const [diagnostic] = host.getDiagnostics().filter((entry) => entry.pluginId === exportIdOf(fixture));
    assert.equal(diagnostic.code, compat.code, `${fixture.name}: the diagnostic carries the code`);
    assert.equal(diagnostic.message, record.error, `${fixture.name}: the diagnostic carries the message`);
    if (compat.apiVersion !== undefined) {
      assert.equal(record.apiVersion, compat.apiVersion, `${fixture.name}: a plugin refused after the version check keeps its apiVersion`);
    } else {
      assert.equal(record.apiVersion, undefined, `${fixture.name}: a version refusal records no apiVersion`);
    }
    checked += 1;
  }
  assert.equal(checked, FIXTURES.filter((fixture) => fixture.meta !== false).length);
  assert.equal(checked, FIXTURES.length - 1, 'only the unsupported-gap fixture is host-unreproducible');
});

// ── (c) validateSettingsSchema, one case per rule ─────────────────────────────────

function assertOneProblem(settings, pattern) {
  const problems = manifestCheck.validateSettingsSchema(settings);
  assert.equal(problems.length, 1, `exactly one problem for ${JSON.stringify(settings)} (got ${JSON.stringify(problems)})`);
  assert.equal(problems[0].code, 'settings_invalid');
  assert.match(problems[0].message, pattern);
}

test('(c) validateSettingsSchema: no declaration is not a problem', () => {
  assert.deepEqual(manifestCheck.validateSettingsSchema(undefined), []);
  assert.deepEqual(manifestCheck.validateSettingsSchema(null), []);
  assert.deepEqual(manifestCheck.validateSettingsSchema({}), []);
});

test('(c) validateSettingsSchema: the canonical example (secret + pattern, default, boolean) is valid', () => {
  assert.deepEqual(manifestCheck.validateSettingsSchema({
    omiKey: {
      type: 'string', title: 'Demo developer key', secret: true, required: true,
      description: 'From the vendor console. Starts with omi_dev_.', pattern: '^omi_dev_',
    },
    owner: { type: 'string', title: 'Machine that stores voice data', default: '' },
    enabled: { type: 'boolean', title: 'Sync from demo', default: true },
    interval: { type: 'number', title: 'Seconds', default: 60, minimum: 5, maximum: 3600, enum: [5, 60, 3600] },
  }), []);
});

test('(c) validateSettingsSchema: the container itself', () => {
  assertOneProblem('nope', /memda\.settings must be an object/);
  assertOneProblem(['nope'], /memda\.settings must be an object/);
});

test('(c) validateSettingsSchema: setting names', () => {
  assertOneProblem({ '1bad': { type: 'string', title: 'x' } }, /setting name "1bad" must match/);
  assertOneProblem({ 'has-dash': { type: 'string', title: 'x' } }, /setting name "has-dash" must match/);
  assertOneProblem({ bad: 'not an object' }, /memda\.settings\.bad must be an object/);
  assertOneProblem({ bad: null }, /memda\.settings\.bad must be an object/);
  assertOneProblem({ bad: ['x'] }, /memda\.settings\.bad must be an object/);
  assert.deepEqual(manifestCheck.validateSettingsSchema({ A1_: { type: 'string', title: 'x' } }), []);
});

test('(c) validateSettingsSchema: unknown keys and the required type/title', () => {
  assertOneProblem({ x: { type: 'string', title: 'x', extra: 1 } }, /unknown key "extra"/);
  assertOneProblem({ x: { title: 'x' } }, /"type" is required/);
  assertOneProblem({ x: { type: 'object', title: 'x' } }, /"type" must be one of string, number, boolean/);
  assertOneProblem({ x: { type: 'string' } }, /"title" is required/);
  assertOneProblem({ x: { type: 'string', title: '' } }, /"title" must be a non-empty string/);
  assertOneProblem({ x: { type: 'string', title: 7 } }, /"title" must be a non-empty string/);
});

test('(c) validateSettingsSchema: field types', () => {
  assertOneProblem({ x: { type: 'string', title: 'x', description: 7 } }, /"description" must be a string/);
  assertOneProblem({ x: { type: 'string', title: 'x', required: 'yes' } }, /"required" must be a boolean/);
  assertOneProblem({ x: { type: 'string', title: 'x', secret: 'yes' } }, /"secret" must be a boolean/);
  assertOneProblem({ x: { type: 'number', title: 'x', default: 'nope' } }, /"default" must be a number/);
  assertOneProblem({ x: { type: 'boolean', title: 'x', default: 1 } }, /"default" must be a boolean/);
  assert.deepEqual(manifestCheck.validateSettingsSchema({ x: { type: 'boolean', title: 'x', default: false } }), []);
});

test('(c) validateSettingsSchema: secret requires a string and forbids a default', () => {
  assertOneProblem({ x: { type: 'number', title: 'x', secret: true } }, /"secret" requires type "string"/);
  assertOneProblem({ x: { type: 'string', title: 'x', secret: true, default: 'x' } }, /"default" is not allowed on a secret setting/);
  assert.deepEqual(manifestCheck.validateSettingsSchema({ x: { type: 'string', title: 'x', secret: true, required: true } }), []);
});

test('(c) validateSettingsSchema: enum, pattern and bounds', () => {
  assertOneProblem({ x: { type: 'string', title: 'x', enum: 'a' } }, /"enum" must be a non-empty array/);
  assertOneProblem({ x: { type: 'string', title: 'x', enum: [] } }, /"enum" must be a non-empty array/);
  assertOneProblem({ x: { type: 'string', title: 'x', enum: ['a', 1] } }, /every "enum" entry must be a string/);
  assertOneProblem({ x: { type: 'number', title: 'x', pattern: '^a' } }, /"pattern" is only allowed on a string setting/);
  assertOneProblem({ x: { type: 'string', title: 'x', pattern: 7 } }, /"pattern" must be a string/);
  assertOneProblem({ x: { type: 'string', title: 'x', pattern: '([' } }, /"pattern" must compile as a regular expression/);
  assertOneProblem({ x: { type: 'string', title: 'x', minimum: 1 } }, /"minimum" is only allowed on a number setting/);
  assertOneProblem({ x: { type: 'number', title: 'x', maximum: '1' } }, /"maximum" must be a number/);
  assertOneProblem({ x: { type: 'number', title: 'x', minimum: 10, maximum: 1 } }, /"minimum" must not exceed "maximum"/);
  assert.deepEqual(manifestCheck.validateSettingsSchema({ x: { type: 'number', title: 'x', minimum: 1, maximum: 10 } }), []);
});

test('(c) validateSettingsSchema: problems accumulate in declaration order, all code settings_invalid', () => {
  const problems = manifestCheck.validateSettingsSchema({
    first: { type: 'nope' },
    second: { type: 'string', title: 'x', extra: true },
  });
  assert.equal(problems.length, 3);
  assert.deepEqual([...new Set(problems.map((p) => p.code))], ['settings_invalid']);
  assert.match(problems[0].message, /memda\.settings\.first: "type" must be one of/);
  assert.match(problems[1].message, /memda\.settings\.first: "title" is required/);
  assert.match(problems[2].message, /memda\.settings\.second: unknown key "extra"/);
});

// ── (d) `memda.id` is optional and checked as a PURE function ────────────────
//
// The engine resolves a plugin's id from `memda.id` with the package name as the fallback, and the
// host keys `api.config`/`api.secrets` by the module's EXPORTED id. The two are compared here (and
// through `checkManifest`, above) so neither side can drift into keying settings on a name the
// other never writes.

test('(d) checkPluginId: no declared id is fine, present or absent export', () => {
  for (const pkgJson of [{}, null, undefined, { name: 'x' }, { memda: {} }, { memda: { apiVersion: 1 } }]) {
    assert.deepEqual(manifestCheck.checkPluginId(pkgJson, { exported: { id: 'anything', apiVersion: 1 } }), { ok: true }, JSON.stringify(pkgJson));
  }
  // A JSON `null` id is "not declared", not the id `null`.
  assert.deepEqual(manifestCheck.checkPluginId({ memda: { id: null } }, { exported: { id: 'x' } }), { ok: true });
  // A non-object `memda` block is "not declared" too (the host reports the block itself elsewhere).
  assert.deepEqual(manifestCheck.checkPluginId({ memda: true }, { exported: { id: 'x' } }), { ok: true });
});

test('(d) checkPluginId: a declared id with no module loaded (install time) is not a mismatch', () => {
  // Installing never requires the plugin's code, so install time can only record the declared id.
  assert.deepEqual(manifestCheck.checkPluginId({ memda: { id: 'voice' } }), { ok: true, id: 'voice' });
  assert.deepEqual(manifestCheck.checkPluginId({ memda: { id: 'voice' } }, { exported: null }), { ok: true, id: 'voice' });
});

test('(d) checkPluginId: the exported id must equal a declared one, and the refusal is plugin_id_mismatch', () => {
  assert.deepEqual(manifestCheck.checkPluginId({ memda: { id: 'voice' } }, { exported: { id: 'voice' } }), { ok: true, id: 'voice' });
  assert.deepEqual(
    manifestCheck.checkPluginId({ memda: { id: 'memda-plugin-voice' } }, { exported: { id: 'memda-plugin-voice' } }),
    { ok: true, id: 'memda-plugin-voice' },
  );

  const refused = manifestCheck.checkPluginId({ memda: { id: 'voice' } }, { exported: { id: 'memda-plugin-voice' } });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'plugin_id_mismatch');
  assert.match(refused.message, /^module exports id "memda-plugin-voice" but package\.json memda\.id is "voice"; make them agree$/);

  // A module that exports no id at all is the host's own "must export { id, apiVersion, activate }"
  // refusal (index.js), not this one: `checkManifest` never reports a missing export.
  assert.equal(manifestCheck.checkPluginId({ memda: { id: 'voice' } }, { exported: {} }).code, 'plugin_id_mismatch');
  assert.equal(manifestCheck.checkPluginId({ memda: { id: 'voice' } }, { exported: { id: undefined } }).code, 'plugin_id_mismatch');
});

// ── (e) validateMigrateSchema — the `memda.migrate` home declaration ───────────
//
// Core classifies the plugin HOST's
// own state by generic name, and a plugin declares its OWN extra home files here. `home` is the only
// key, an action is `copy` or `skip` (never `db`, `rename` or `transform`, which carry core
// semantics: an engine read, a brand rename, a JSON rewrite), a name is one path segment that is not
// `.`, `..` or `data` (the data area's own root), and a reason is at most 300 characters.
//
// The migrator may require only node: builtins and its siblings, so it re-reads this shape itself
// (packages/installer/lib/migrate/plugin-classes.js). packages/installer/tests/migrate-plugin-classes.test.js feeds
// one fixture table to both readers, so the two statements of the rule cannot drift.

function assertOneMigrateProblem(migrate, pattern) {
  const problems = manifestCheck.validateMigrateSchema(migrate);
  assert.equal(problems.length, 1, `exactly one problem for ${JSON.stringify(migrate)} (got ${JSON.stringify(problems)})`);
  assert.equal(problems[0].code, 'migrate_invalid');
  assert.match(problems[0].message, pattern);
}

test('(e) validateMigrateSchema: no declaration is not a problem', () => {
  assert.deepEqual(manifestCheck.validateMigrateSchema(undefined), []);
  assert.deepEqual(manifestCheck.validateMigrateSchema(null), []);
  assert.deepEqual(manifestCheck.validateMigrateSchema({}), []);
  assert.deepEqual(manifestCheck.validateMigrateSchema({ home: undefined }), []);
  assert.deepEqual(manifestCheck.validateMigrateSchema({ home: {} }), []);
});

test('(e) validateMigrateSchema: the canonical example is valid, and does not disturb the compat rule', () => {
  assert.deepEqual(manifestCheck.validateMigrateSchema({
    home: {
      'demo-dev-key': { action: 'copy', reason: 'legacy hand-placed key file (0600); copy keeps the mode' },
      'acme-cache': { action: 'skip' },
    },
  }), []);
  assert.deepEqual(manifestCheck.checkManifest({
    name: 'memda-plugin-demo',
    memda: { apiVersion: 1, id: 'demo', migrate: { home: { 'demo-dev-key': { action: 'copy' } } } },
  }), { ok: true, apiVersion: 1, requiredFeatures: [] });
});

test('(e) validateMigrateSchema: the container itself, and the only allowed key', () => {
  assertOneMigrateProblem('nope', /memda\.migrate must be an object/);
  assertOneMigrateProblem(['nope'], /memda\.migrate must be an object/);
  assertOneMigrateProblem({ files: {} }, /unknown key "files"/);
  assertOneMigrateProblem({ home: true }, /memda\.migrate\.home must be an object/);
  assertOneMigrateProblem({ home: [] }, /memda\.migrate\.home must be an object/);
});

test('(e) validateMigrateSchema: a home name is one path segment', () => {
  assertOneMigrateProblem({ home: { '..': { action: 'copy' } } }, /home\.\.\.: the name must be one path segment/);
  assertOneMigrateProblem({ home: { '.': { action: 'copy' } } }, /home\.\.: the name must be one path segment/);
  assertOneMigrateProblem({ home: { 'a/b': { action: 'copy' } } }, /home\.a\/b: the name must be one path segment/);
  assertOneMigrateProblem({ home: { data: { action: 'copy' } } }, /home\.data: the name must be one path segment/);
  assertOneMigrateProblem({ home: { 'a b': { action: 'copy' } } }, /must be one path segment/);
  assert.deepEqual(manifestCheck.validateMigrateSchema({ home: { 'A.b-c_d': { action: 'copy' } } }), []);
});

test('(e) validateMigrateSchema: copy, skip and db (with its column manifest) only — the core actions are not a plugin\'s to ask for', () => {
  // `db` is a plugin's own nested database, migrated through the manifest `classes` names.
  assertOneMigrateProblem({ home: { 'demo-dev-key': { action: 'db' } } }, /a "db" entry needs "classes"/);
  assertOneMigrateProblem({ home: { 'demo-dev-key': { action: 'copy', classes: 'm.json' } } }, /only a "db" entry takes "classes"/);
  assert.deepEqual(manifestCheck.validateMigrateSchema({ home: { 'demo-store.db': { action: 'db', classes: 'migrate/columns.json' } } }), []);
  assertOneMigrateProblem({ home: { 'demo-dev-key': { action: 'rename' } } }, /"action" must be one of copy, skip, db/);
  assertOneMigrateProblem({ home: { 'demo-dev-key': { action: 'transform' } } }, /"action" must be one of copy, skip, db/);
  assertOneMigrateProblem({ home: { 'demo-dev-key': { action: { transform: 'dotenv' } } } }, /"action" must be one of copy, skip, db/);
  assertOneMigrateProblem({ home: { 'demo-dev-key': {} } }, /"action" must be one of copy, skip, db/);
  assertOneMigrateProblem({ home: { 'demo-dev-key': 'copy' } }, /must be an object/);
  assertOneMigrateProblem({ home: { 'demo-dev-key': null } }, /must be an object/);
});

test('(e) validateMigrateSchema: the reason, and unknown keys', () => {
  assertOneMigrateProblem({ home: { 'demo-dev-key': { action: 'copy', reason: 7 } } }, /"reason" must be a string/);
  assertOneMigrateProblem({ home: { 'demo-dev-key': { action: 'copy', reason: 'x'.repeat(301) } } }, /"reason" must be a string/);
  assertOneMigrateProblem({ home: { 'demo-dev-key': { action: 'copy', mode: '0600' } } }, /unknown key "mode"/);
  assert.deepEqual(manifestCheck.validateMigrateSchema({
    home: { 'demo-dev-key': { action: 'copy', reason: 'x'.repeat(300) } },
  }), []);
});

test('(e) validateMigrateSchema reports one problem per violation, all carrying migrate_invalid', () => {
  const problems = manifestCheck.validateMigrateSchema({
    home: { 'demo-dev-key': { action: 'db' }, 'a/b': { action: 'copy' } },
  });
  assert.equal(problems.length, 2);
  assert.deepEqual([...new Set(problems.map((problem) => problem.code))], ['migrate_invalid']);
});
