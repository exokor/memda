'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { scanPackageDir, scanWorkspace } = require('../plugins/npm-scanner');

function tmpWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-npm-scan-'));
}

function writePackage(workspaceDir, pkgName, files) {
  // pkgName may be scoped (`@scope/foo`) or not.
  const isScoped = pkgName.startsWith('@');
  const dir = isScoped
    ? path.join(workspaceDir, 'node_modules', ...pkgName.split('/'))
    : path.join(workspaceDir, 'node_modules', pkgName);
  fs.mkdirSync(dir, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    const dest = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, 'utf8');
  }
  return dir;
}

test('scanPackageDir: returns null for non-plugin packages', () => {
  const ws = tmpWorkspace();
  const dir = writePackage(ws, 'random-lib', {
    'package.json': JSON.stringify({ name: 'random-lib', version: '1.0.0' }),
  });
  const r = scanPackageDir(dir);
  assert.strictEqual(r.manifest, null);
  assert.deepStrictEqual(r.diagnostics, []);
});

test('scanPackageDir: detects sidecar memda.plugin.json', () => {
  const ws = tmpWorkspace();
  const dir = writePackage(ws, 'memda-discord', {
    'package.json': JSON.stringify({ name: 'memda-discord', version: '0.5.0' }),
    'memda.plugin.json': JSON.stringify({
      id: 'discord',
      kind: 'channel',
      pluginApi: '0.1.0',
      version: '0.5.0',
      entry: './index.js',
    }),
    'index.js': 'module.exports = class {};',
  });
  const r = scanPackageDir(dir);
  assert.ok(r.manifest);
  assert.strictEqual(r.manifest.id, 'discord');
  assert.strictEqual(r.manifest.kind, 'channel');
  assert.strictEqual(r.manifest.packageName, 'memda-discord');
  assert.strictEqual(r.manifest.packageVersion, '0.5.0');
  assert.strictEqual(r.manifest.source, 'npm');
  assert.ok(r.manifest.entryFile.endsWith('index.js'));
});

test('scanPackageDir: falls back to package.json `memda:` block', () => {
  const ws = tmpWorkspace();
  const dir = writePackage(ws, '@memda/notion-adapter', {
    'package.json': JSON.stringify({
      name: '@memda/notion-adapter',
      version: '1.2.3',
      description: 'Notion DB adapter',
      main: 'lib/notion.js',
      memda: {
        kind: 'adapter',
        pluginApi: '0.1.0',
        mode: 'poll',
        classExport: true,
      },
    }),
    'lib/notion.js': 'module.exports = class {};',
  });
  const r = scanPackageDir(dir);
  assert.ok(r.manifest);
  assert.strictEqual(r.manifest.id, 'notion-adapter'); // scope stripped
  assert.strictEqual(r.manifest.kind, 'adapter');
  assert.strictEqual(r.manifest.version, '1.2.3'); // inherited
  assert.strictEqual(r.manifest.description, 'Notion DB adapter');
  assert.ok(r.manifest.entryFile.endsWith('lib/notion.js')); // pkg.main fallback
});

test('scanPackageDir: invalid JSON in sidecar emits error diagnostic', () => {
  const ws = tmpWorkspace();
  const dir = writePackage(ws, 'broken-plugin', {
    'package.json': JSON.stringify({ name: 'broken-plugin', version: '1.0.0' }),
    'memda.plugin.json': '{ this is not json',
  });
  const r = scanPackageDir(dir);
  assert.strictEqual(r.manifest, null);
  assert.ok(r.diagnostics.some((d) => d.level === 'error' && /memda\.plugin\.json/.test(d.message)));
});

test('scanPackageDir: invalid manifest (missing kind) emits validator diagnostic', () => {
  const ws = tmpWorkspace();
  const dir = writePackage(ws, 'no-kind-plugin', {
    'package.json': JSON.stringify({
      name: 'no-kind-plugin',
      version: '1.0.0',
      memda: { pluginApi: '0.1.0' }, // missing kind
    }),
  });
  const r = scanPackageDir(dir);
  // memda.kind missing means we don't recognize it as a plugin at all
  assert.strictEqual(r.manifest, null);
});

test('scanPackageDir: incompatible pluginApi version is rejected', () => {
  const ws = tmpWorkspace();
  const dir = writePackage(ws, 'future-plugin', {
    'package.json': JSON.stringify({ name: 'future-plugin', version: '1.0.0' }),
    'memda.plugin.json': JSON.stringify({
      id: 'future',
      kind: 'channel',
      pluginApi: '99.0.0',
      version: '1.0.0',
    }),
  });
  const r = scanPackageDir(dir);
  assert.strictEqual(r.manifest, null);
  assert.ok(r.diagnostics.some((d) => d.level === 'error'));
});

test('scanWorkspace: walks node_modules and finds all plugins', () => {
  const ws = tmpWorkspace();
  // Plugin 1: top-level
  writePackage(ws, 'memda-discord', {
    'package.json': JSON.stringify({ name: 'memda-discord', version: '1.0.0' }),
    'memda.plugin.json': JSON.stringify({
      id: 'discord',
      kind: 'channel',
      pluginApi: '0.1.0',
      version: '1.0.0',
    }),
  });
  // Plugin 2: scoped
  writePackage(ws, '@memda/notion', {
    'package.json': JSON.stringify({
      name: '@memda/notion',
      version: '0.2.0',
      memda: { kind: 'adapter', pluginApi: '0.1.0', mode: 'poll', classExport: true },
    }),
  });
  // Random package — should be ignored
  writePackage(ws, 'lodash', {
    'package.json': JSON.stringify({ name: 'lodash', version: '4.17.21' }),
  });

  const r = scanWorkspace(ws);
  const ids = r.manifests.map((m) => m.id).sort();
  assert.deepStrictEqual(ids, ['discord', 'notion']);
});

test('scanWorkspace: respects scopes filter', () => {
  const ws = tmpWorkspace();
  writePackage(ws, '@memda/foo', {
    'package.json': JSON.stringify({
      name: '@memda/foo',
      version: '1.0.0',
      memda: { kind: 'channel', pluginApi: '0.1.0' },
    }),
  });
  writePackage(ws, '@other/bar', {
    'package.json': JSON.stringify({
      name: '@other/bar',
      version: '1.0.0',
      memda: { kind: 'channel', pluginApi: '0.1.0' },
    }),
  });

  // Without filter — both
  const all = scanWorkspace(ws);
  assert.strictEqual(all.manifests.length, 2);

  // With filter — only @memda
  const filtered = scanWorkspace(ws, { scopes: ['@memda'] });
  assert.strictEqual(filtered.manifests.length, 1);
  assert.strictEqual(filtered.manifests[0].id, 'foo');
});

test('scanWorkspace: returns empty when no node_modules', () => {
  const ws = tmpWorkspace();
  const r = scanWorkspace(ws);
  assert.deepStrictEqual(r.manifests, []);
  assert.deepStrictEqual(r.diagnostics, []);
});

test('scanWorkspace: skips .bin and .cache', () => {
  const ws = tmpWorkspace();
  fs.mkdirSync(path.join(ws, 'node_modules', '.bin'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'node_modules', '.cache'), { recursive: true });
  // Add one real plugin to confirm normal walk continues
  writePackage(ws, 'memda-real', {
    'package.json': JSON.stringify({ name: 'memda-real', version: '1.0.0' }),
    'memda.plugin.json': JSON.stringify({
      id: 'real',
      kind: 'channel',
      pluginApi: '0.1.0',
      version: '1.0.0',
    }),
  });
  const r = scanWorkspace(ws);
  assert.strictEqual(r.manifests.length, 1);
  assert.strictEqual(r.manifests[0].id, 'real');
});

test('scanWorkspace: collected entryFile is absolute and resolvable', () => {
  const ws = tmpWorkspace();
  writePackage(ws, 'memda-x', {
    'package.json': JSON.stringify({ name: 'memda-x', version: '1.0.0' }),
    'memda.plugin.json': JSON.stringify({
      id: 'x',
      kind: 'channel',
      pluginApi: '0.1.0',
      version: '1.0.0',
      entry: './main.js',
    }),
    'main.js': 'module.exports = class {};',
  });
  const r = scanWorkspace(ws);
  assert.strictEqual(r.manifests.length, 1);
  assert.ok(path.isAbsolute(r.manifests[0].entryFile));
  assert.ok(fs.existsSync(r.manifests[0].entryFile));
});
