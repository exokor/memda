'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  PLUGIN_API_VERSION,
  parseSemver,
  semverCompare,
  semverSatisfies,
  validateManifest,
} = require('../plugins/manifest-validator');
const {
  loadManifestFromDir,
  loadManifestsFromDir,
  loadSiblingManifest,
  loadSiblingManifestsFromDir,
} = require('../plugins/manifest-loader');
const { Registry } = require('../plugins/registry-base');

// ─── parseSemver / semverCompare / semverSatisfies ─────────────

test('parseSemver: accepts valid semvers', () => {
  assert.deepStrictEqual(parseSemver('1.2.3'), { major: 1, minor: 2, patch: 3 });
  assert.deepStrictEqual(parseSemver('0.0.0'), { major: 0, minor: 0, patch: 0 });
  assert.deepStrictEqual(parseSemver('10.20.30'), { major: 10, minor: 20, patch: 30 });
});

test('parseSemver: rejects garbage', () => {
  assert.strictEqual(parseSemver('1.2'), null);
  assert.strictEqual(parseSemver('1.2.3-beta'), null);
  assert.strictEqual(parseSemver('v1.2.3'), null);
  assert.strictEqual(parseSemver(''), null);
  assert.strictEqual(parseSemver(123), null);
});

test('semverCompare: ordering', () => {
  const a = parseSemver('1.0.0');
  const b = parseSemver('1.0.1');
  const c = parseSemver('2.0.0');
  assert.strictEqual(semverCompare(a, b), -1);
  assert.strictEqual(semverCompare(b, a), 1);
  assert.strictEqual(semverCompare(a, a), 0);
  assert.strictEqual(semverCompare(b, c), -1);
});

test('semverSatisfies: exact match', () => {
  assert.strictEqual(semverSatisfies('1.2.3', '1.2.3'), true);
  assert.strictEqual(semverSatisfies('1.2.4', '1.2.3'), false);
});

test('semverSatisfies: caret (^) — same major', () => {
  assert.strictEqual(semverSatisfies('1.5.0', '^1.2.3'), true);
  assert.strictEqual(semverSatisfies('1.2.3', '^1.2.3'), true);
  assert.strictEqual(semverSatisfies('1.2.2', '^1.2.3'), false); // earlier patch
  assert.strictEqual(semverSatisfies('2.0.0', '^1.2.3'), false); // major bump
});

test('semverSatisfies: tilde (~) — same major.minor', () => {
  assert.strictEqual(semverSatisfies('1.2.5', '~1.2.3'), true);
  assert.strictEqual(semverSatisfies('1.3.0', '~1.2.3'), false); // minor bump
  assert.strictEqual(semverSatisfies('1.2.2', '~1.2.3'), false); // earlier patch
});

test('semverSatisfies: >=', () => {
  assert.strictEqual(semverSatisfies('2.0.0', '>=1.2.3'), true);
  assert.strictEqual(semverSatisfies('1.2.3', '>=1.2.3'), true);
  assert.strictEqual(semverSatisfies('1.2.2', '>=1.2.3'), false);
});

test('semverSatisfies: range "X.Y.Z - A.B.C"', () => {
  assert.strictEqual(semverSatisfies('1.5.0', '1.0.0 - 2.0.0'), true);
  assert.strictEqual(semverSatisfies('2.0.0', '1.0.0 - 2.0.0'), true);
  assert.strictEqual(semverSatisfies('0.9.0', '1.0.0 - 2.0.0'), false);
});

test('semverSatisfies: wildcard "*"', () => {
  assert.strictEqual(semverSatisfies('1.2.3', '*'), true);
  assert.strictEqual(semverSatisfies('99.99.99', '*'), true);
  assert.strictEqual(semverSatisfies('garbage', '*'), false); // version still must parse
});

// ─── validateManifest ──────────────────────────────────────────

test('validateManifest: valid manifest passes', () => {
  const m = {
    id: 'anthropic',
    kind: 'provider',
    version: '1.0.0',
    pluginApi: '^0.1.0',
    modelPrefixes: ['claude-'],
  };
  const r = validateManifest(m);
  assert.strictEqual(r.valid, true);
  assert.strictEqual(r.diagnostics.filter((d) => d.level === 'error').length, 0);
});

test('validateManifest: missing required field', () => {
  const r = validateManifest({ kind: 'skill', version: '1.0.0', pluginApi: '*' });
  assert.strictEqual(r.valid, false);
  assert.ok(r.diagnostics.some((d) => d.fieldPath === 'id' && d.level === 'error'));
});

test('validateManifest: unknown kind', () => {
  const r = validateManifest({
    id: 'foo',
    kind: 'spaceship',
    version: '1.0.0',
    pluginApi: '*',
  });
  assert.strictEqual(r.valid, false);
  assert.ok(r.diagnostics.some((d) => d.fieldPath === 'kind'));
});

test('validateManifest: invalid version semver', () => {
  const r = validateManifest({
    id: 'foo',
    kind: 'skill',
    version: 'v1',
    pluginApi: '*',
  });
  assert.strictEqual(r.valid, false);
  assert.ok(r.diagnostics.some((d) => d.fieldPath === 'version'));
});

test('validateManifest: pluginApi out of range', () => {
  const r = validateManifest({
    id: 'foo',
    kind: 'skill',
    version: '1.0.0',
    pluginApi: '^99.0.0', // way out of range
  });
  assert.strictEqual(r.valid, false);
  const diag = r.diagnostics.find((d) => d.fieldPath === 'pluginApi');
  assert.ok(diag);
  assert.match(diag.message, /does not satisfy/);
});

test('validateManifest: provider must declare modelPrefixes', () => {
  const r = validateManifest({
    id: 'anthropic',
    kind: 'provider',
    version: '1.0.0',
    pluginApi: '*',
  });
  assert.strictEqual(r.valid, false);
  assert.ok(r.diagnostics.some((d) => d.fieldPath === 'modelPrefixes'));
});

test('validateManifest: provider accepts empty modelPrefixes (ollama/mlx case)', () => {
  // Empty array is the "claims no models" sentinel — used by local
  // providers like ollama/mlx whose tag-style names cannot collide
  // with any prefix-matching provider.
  const r = validateManifest({
    id: 'ollama',
    kind: 'provider',
    version: '1.0.0',
    pluginApi: '*',
    modelPrefixes: [],
  });
  assert.strictEqual(r.valid, true, JSON.stringify(r.diagnostics));
});

test('validateManifest: provider rejects non-array modelPrefixes', () => {
  const r = validateManifest({
    id: 'anthropic',
    kind: 'provider',
    version: '1.0.0',
    pluginApi: '*',
    modelPrefixes: 'claude-',
  });
  assert.strictEqual(r.valid, false);
  assert.ok(r.diagnostics.some((d) => d.fieldPath === 'modelPrefixes'));
});

test('validateManifest: provider rejects modelPrefixes with empty strings', () => {
  const r = validateManifest({
    id: 'anthropic',
    kind: 'provider',
    version: '1.0.0',
    pluginApi: '*',
    modelPrefixes: ['claude-', ''],
  });
  assert.strictEqual(r.valid, false);
  assert.ok(r.diagnostics.some((d) => d.fieldPath === 'modelPrefixes'));
});

test('validateManifest: PLUGIN_API_VERSION is itself a valid semver', () => {
  assert.ok(parseSemver(PLUGIN_API_VERSION), 'PLUGIN_API_VERSION must be a valid semver');
});

test('validateManifest: skill kind is fine without modelPrefixes', () => {
  const r = validateManifest({
    id: 'morning-briefing',
    kind: 'skill',
    version: '1.0.0',
    pluginApi: '*',
  });
  assert.strictEqual(r.valid, true);
});

// ─── loadManifestFromDir / loadSiblingManifest ─────────────────

test('loadManifestFromDir: loads a valid manifest', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-plugin-test-'));
  try {
    fs.writeFileSync(
      path.join(tmp, 'memda.plugin.json'),
      JSON.stringify({
        id: 'demo',
        kind: 'skill',
        version: '1.0.0',
        pluginApi: '*',
      })
    );
    const r = loadManifestFromDir(tmp, 'bundled');
    assert.ok(r.manifest);
    assert.strictEqual(r.manifest.id, 'demo');
    assert.strictEqual(r.manifest.source, 'bundled');
    assert.strictEqual(r.diagnostics.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('loadManifestFromDir: missing file returns null without diagnostics', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-plugin-test-'));
  try {
    const r = loadManifestFromDir(tmp, 'bundled');
    assert.strictEqual(r.manifest, null);
    assert.strictEqual(r.diagnostics.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('loadManifestFromDir: invalid JSON yields error diagnostic', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-plugin-test-'));
  try {
    fs.writeFileSync(path.join(tmp, 'memda.plugin.json'), '{not json');
    const r = loadManifestFromDir(tmp, 'user');
    assert.strictEqual(r.manifest, null);
    assert.strictEqual(r.diagnostics.length, 1);
    assert.strictEqual(r.diagnostics[0].level, 'error');
    assert.match(r.diagnostics[0].message, /Invalid JSON/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('loadManifestsFromDir: scans subdirs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-plugin-root-'));
  try {
    const aDir = path.join(root, 'a');
    fs.mkdirSync(aDir);
    fs.writeFileSync(
      path.join(aDir, 'memda.plugin.json'),
      JSON.stringify({ id: 'a', kind: 'skill', version: '1.0.0', pluginApi: '*' })
    );
    const bDir = path.join(root, 'b');
    fs.mkdirSync(bDir);
    fs.writeFileSync(
      path.join(bDir, 'memda.plugin.json'),
      JSON.stringify({ id: 'b', kind: 'skill', version: '1.0.0', pluginApi: '*' })
    );
    // Underscore-prefixed dirs are skipped (matches _bundled, _templates convention)
    const skipDir = path.join(root, '_internal');
    fs.mkdirSync(skipDir);
    fs.writeFileSync(
      path.join(skipDir, 'memda.plugin.json'),
      JSON.stringify({ id: 'should-skip', kind: 'skill', version: '1.0.0', pluginApi: '*' })
    );

    const r = loadManifestsFromDir(root, 'workspace');
    assert.strictEqual(r.manifests.length, 2);
    const ids = r.manifests.map((m) => m.id).sort();
    assert.deepStrictEqual(ids, ['a', 'b']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('loadSiblingManifest: reads sibling .plugin.json', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sibling-test-'));
  try {
    const entryFile = path.join(tmp, 'foo.js');
    fs.writeFileSync(entryFile, 'module.exports = {};');
    fs.writeFileSync(
      path.join(tmp, 'foo.plugin.json'),
      JSON.stringify({
        id: 'foo',
        kind: 'provider',
        version: '1.0.0',
        pluginApi: '*',
        modelPrefixes: ['foo-'],
      })
    );
    const r = loadSiblingManifest(entryFile, 'bundled');
    assert.ok(r.manifest);
    assert.strictEqual(r.manifest.id, 'foo');
    assert.strictEqual(r.manifest.entryFile, entryFile);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('loadSiblingManifestsFromDir: scans flat dir', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sib-root-'));
  try {
    fs.writeFileSync(path.join(tmp, 'p1.js'), 'module.exports = {};');
    fs.writeFileSync(
      path.join(tmp, 'p1.plugin.json'),
      JSON.stringify({
        id: 'p1',
        kind: 'channel',
        version: '1.0.0',
        pluginApi: '*',
      })
    );
    fs.writeFileSync(path.join(tmp, 'p2.js'), 'module.exports = {};');
    fs.writeFileSync(
      path.join(tmp, 'p2.plugin.json'),
      JSON.stringify({
        id: 'p2',
        kind: 'channel',
        version: '1.0.0',
        pluginApi: '*',
      })
    );
    const r = loadSiblingManifestsFromDir(tmp, 'bundled');
    assert.strictEqual(r.manifests.length, 2);
    const ids = r.manifests.map((m) => m.id).sort();
    assert.deepStrictEqual(ids, ['p1', 'p2']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── Registry primitive ────────────────────────────────────────

test('Registry: register/get/has/list/size', () => {
  const r = new Registry('test');
  assert.strictEqual(r.size(), 0);
  r.register({ id: 'a', value: 1 });
  r.register({ id: 'b', value: 2 });
  assert.strictEqual(r.size(), 2);
  assert.strictEqual(r.has('a'), true);
  assert.strictEqual(r.has('c'), false);
  assert.deepStrictEqual(r.get('a'), { id: 'a', value: 1 });
  assert.deepStrictEqual(r.list().map((e) => e.id), ['a', 'b']);
});

test('Registry: register throws on duplicate id without replace', () => {
  const r = new Registry('test');
  r.register({ id: 'a' });
  assert.throws(() => r.register({ id: 'a' }), /already registered/);
});

test('Registry: register replace=true overwrites', () => {
  const r = new Registry('test');
  r.register({ id: 'a', v: 1 });
  r.register({ id: 'a', v: 2 }, { replace: true });
  assert.strictEqual(r.get('a').v, 2);
});

test('Registry: deregister closure removes entry', () => {
  const r = new Registry('test');
  const dereg = r.register({ id: 'a' });
  assert.strictEqual(r.has('a'), true);
  const removed = dereg();
  assert.strictEqual(removed, true);
  assert.strictEqual(r.has('a'), false);
});

test('Registry: register requires id field', () => {
  const r = new Registry('test');
  assert.throws(() => r.register({}), /id is required/);
  assert.throws(() => r.register({ id: '' }), /id is required/);
  assert.throws(() => r.register({ id: 123 }), /id is required/);
});

test('Registry: ids() and clear()', () => {
  const r = new Registry('test');
  r.register({ id: 'a' });
  r.register({ id: 'b' });
  assert.deepStrictEqual(r.ids().sort(), ['a', 'b']);
  r.clear();
  assert.strictEqual(r.size(), 0);
});
