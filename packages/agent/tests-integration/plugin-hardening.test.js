'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { discoverPluginCandidates, inspectPluginCandidate } = require('../plugins/discovery');
const { normalizePluginManifest } = require('../plugins/manifest-schema');
const { buildModelCatalog, normalizeModelId } = require('../plugins/model-catalog');
const { loadManifestFromDir } = require('../plugins/manifest-loader');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-plugin-hardening-'));
}

test('normalizePluginManifest validates activation, permissions, and model support', () => {
  const result = normalizePluginManifest({
    id: 'openai',
    kind: 'provider',
    version: '1.0.0',
    pluginApi: '*',
    modelPrefixes: ['gpt-'],
    activation: [{ type: 'provider' }],
    permissions: { network: true },
    modelSupport: { prefixes: ['gpt-'] },
    modelCatalog: [{ id: 'gpt-5', aliases: ['best'] }],
  }, { source: 'test' });

  assert.equal(result.valid, true, JSON.stringify(result.diagnostics));

  const invalid = normalizePluginManifest({
    id: 'bad',
    kind: 'provider',
    version: '1.0.0',
    pluginApi: '*',
    modelPrefixes: ['bad-'],
    activation: [{ type: 'teleport' }],
    permissions: { network: 'yes' },
    modelSupport: {},
  });
  assert.equal(invalid.valid, false);
  assert.ok(invalid.diagnostics.some(d => d.fieldPath === 'activation'));
  assert.ok(invalid.diagnostics.some(d => d.fieldPath === 'permissions.network'));
  assert.ok(invalid.diagnostics.some(d => d.fieldPath === 'modelSupport'));
});

test('discoverPluginCandidates reports safe plugin packages under roots', () => {
  const root = tmpDir();
  try {
    const pkg = path.join(root, 'demo');
    fs.mkdirSync(pkg);
    fs.writeFileSync(path.join(pkg, 'memda.plugin.json'), JSON.stringify({
      id: 'demo',
      kind: 'skill',
      version: '1.0.0',
      pluginApi: '*',
    }));
    const result = discoverPluginCandidates({ roots: [root], source: 'user' });
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].source, 'user');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('inspectPluginCandidate blocks oversized manifests', () => {
  const root = tmpDir();
  try {
    fs.writeFileSync(path.join(root, 'memda.plugin.json'), '{"id":"demo"}');
    const result = inspectPluginCandidate(root, { maxManifestBytes: 4 });
    assert.equal(result.ok, false);
    assert.ok(result.diagnostics.some(d => /too large/.test(d.message)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('loadManifestFromDir enforces manifest size before parsing', () => {
  const root = tmpDir();
  try {
    fs.writeFileSync(path.join(root, 'memda.plugin.json'), JSON.stringify({
      id: 'demo',
      kind: 'skill',
      version: '1.0.0',
      pluginApi: '*',
    }));
    const result = loadManifestFromDir(root, 'user', { maxManifestBytes: 10 });
    assert.equal(result.manifest, null);
    assert.ok(result.diagnostics[0].message.includes('too large'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('model catalog normalizes ids, aliases, and prefix inference', () => {
  assert.equal(normalizeModelId('openai', 'gpt-5'), 'openai/gpt-5');
  const catalog = buildModelCatalog([{
    id: 'openai',
    kind: 'provider',
    modelPrefixes: ['gpt-'],
    modelCatalog: [{
      id: 'gpt-5',
      displayName: 'GPT 5',
      aliases: ['fast-coder'],
      contextWindow: 200000,
      inputCostPer1M: 1.25,
      outputCostPer1M: 10,
    }],
  }]);

  assert.equal(catalog.resolve('fast-coder').id, 'openai/gpt-5');
  assert.equal(catalog.resolve('openai/gpt-5').contextWindow, 200000);
  assert.equal(catalog.resolve('gpt-5-mini').providerId, 'openai');
  assert.equal(catalog.list().length, 1);
});
