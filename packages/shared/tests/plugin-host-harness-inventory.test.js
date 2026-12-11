'use strict';

// @test-inputs: ../plugin-host/harness-inventory.js

// Harness parity — the harness-plugin inventory reader
//
//   `harnessInventory({ host })` answers the inventory rows — `{ id, plugin, marketplace, version,
//                enabled, source }` — for the Claude Code (`installed_plugins.json` + `settings.json`)
//                and Codex (`config.toml` `[plugins."x@y"]`) layouts.
//   Rules        a MISSING file is `[]`; an UNREADABLE or UNPARSABLE file throws a coded error; the
//                reader is READ-ONLY and never spawns a CLI.
//
// Tier: UNIT. Every path is a TEMP directory (or an injected `readFile`); the real `~/.claude` and
// `~/.codex` are never touched. Ids are neutral placeholders (`acme-market`, `wsx-plugin`) — never a
// real plugin, marketplace or company.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const inv = require('../plugin-host/harness-inventory');

/** A fresh temp config dir; the caller writes only inside it. */
function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'harness-inventory-'));
}

function writeJson(dir, rel, value) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
  return file;
}

function writeText(dir, rel, text) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

// ==================================================================================================
// Claude Code
// ==================================================================================================

test('claude: a config dir with no files reads [] (a harness with no plugins configured is normal)', () => {
  const dir = tempDir();
  assert.deepEqual(inv.harnessInventory({ host: 'claude', configDir: dir }), []);
});

test('claude: installed_plugins.json names the plugins; settings.json decides enabled', () => {
  const dir = tempDir();
  writeJson(dir, 'plugins/installed_plugins.json', {
    version: 2,
    plugins: {
      'wsx-plugin@acme-market': [{ version: '1.2.3', source: 'https://example.invalid/acme-market.git' }],
      'wsx-core@acme-market': [{ version: '0.4.0' }],
      'wsx-off@other-market': [{ version: '9.9.9' }],
    },
  });
  writeJson(dir, 'settings.json', { enabledPlugins: { 'wsx-core@acme-market': false, 'wsx-off@other-market': true } });

  assert.deepEqual(inv.harnessInventory({ host: 'claude', configDir: dir }), [
    { id: 'wsx-core@acme-market', plugin: 'wsx-core', marketplace: 'acme-market', version: '0.4.0', enabled: false, source: 'registry' },
    { id: 'wsx-off@other-market', plugin: 'wsx-off', marketplace: 'other-market', version: '9.9.9', enabled: true, source: 'registry' },
    { id: 'wsx-plugin@acme-market', plugin: 'wsx-plugin', marketplace: 'acme-market', version: '1.2.3', enabled: true, source: 'https://example.invalid/acme-market.git' },
  ]);
});

test('claude: an enabled plugin settings.json names but installed_plugins.json does not is NOT invented', () => {
  const dir = tempDir();
  writeJson(dir, 'plugins/installed_plugins.json', { version: 2, plugins: { 'wsx-plugin@acme-market': [{ version: '1.0.0' }] } });
  writeJson(dir, 'settings.json', { enabledPlugins: { 'wsx-plugin@acme-market': true, 'wsx-ghost@acme-market': true } });
  const rows = inv.harnessInventory({ host: 'claude', configDir: dir });
  assert.deepEqual(rows.map((row) => row.id), ['wsx-plugin@acme-market']);
});

test('claude: a version-less entry reads version null (never undefined)', () => {
  const dir = tempDir();
  writeJson(dir, 'plugins/installed_plugins.json', { version: 2, plugins: { 'wsx-plugin@acme-market': [{}] } });
  const [row] = inv.harnessInventory({ host: 'claude', configDir: dir });
  assert.equal(row.version, null);
  assert.ok(Object.prototype.hasOwnProperty.call(row, 'version'));
});

test('claude: an UNPARSABLE json file throws harness_inventory_unparsable', () => {
  const dir = tempDir();
  writeText(dir, 'plugins/installed_plugins.json', '{ not json');
  assert.throws(
    () => inv.harnessInventory({ host: 'claude', configDir: dir }),
    (error) => error.code === 'harness_inventory_unparsable',
  );
});

test('claude: an UNREADABLE file (not ENOENT) throws harness_inventory_unreadable', () => {
  const readFile = (filePath) => {
    if (filePath.endsWith('installed_plugins.json')) {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  };
  assert.throws(
    () => inv.harnessInventory({ host: 'claude', configDir: '/nowhere', readFile }),
    (error) => error.code === 'harness_inventory_unreadable',
  );
});

test('claude: $CLAUDE_CONFIG_DIR is the default dir when configDir is not given', () => {
  const dir = tempDir();
  writeJson(dir, 'plugins/installed_plugins.json', { version: 2, plugins: { 'wsx-plugin@acme-market': [{ version: '1.0.0' }] } });
  const rows = inv.harnessInventory({ host: 'claude', env: { CLAUDE_CONFIG_DIR: dir } });
  assert.deepEqual(rows.map((row) => row.id), ['wsx-plugin@acme-market']);
});

test('claude: a source carrying URL userinfo falls back to the credential-free placeholder', () => {
  const dir = tempDir();
  writeJson(dir, 'plugins/installed_plugins.json', {
    version: 2,
    plugins: { 'wsx-plugin@acme-market': [{ version: '1.0.0', source: 'https://user:pass@example.invalid/acme.git' }] },
  });
  const [row] = inv.harnessInventory({ host: 'claude', configDir: dir });
  assert.equal(row.source, inv.SOURCE_FALLBACK);
});

// ==================================================================================================
// Codex
// ==================================================================================================

const CODEX_TOML = [
  '# a comment line',
  '[plugins."wsx-plugin@acme-market"]',
  'version = "2.1.0"',
  'enabled = true',
  'source = "https://example.invalid/acme-market.git"',
  '',
  '[plugins."wsx-core@acme-market"]',
  'version = "0.1.0"',
  'enabled = false # switched off',
  '',
  '[plugins.nested]',
  'version = "9.9.9"',
  '',
  '[other]',
  'version = "1.0.0"',
  '',
].join('\n');

test('codex: config.toml [plugins."x@y"] tables read as rows, in id order', () => {
  const dir = tempDir();
  writeText(dir, 'config.toml', CODEX_TOML);
  assert.deepEqual(inv.harnessInventory({ host: 'codex', configDir: dir }), [
    { id: 'wsx-core@acme-market', plugin: 'wsx-core', marketplace: 'acme-market', version: '0.1.0', enabled: false, source: 'registry' },
    { id: 'wsx-plugin@acme-market', plugin: 'wsx-plugin', marketplace: 'acme-market', version: '2.1.0', enabled: true, source: 'https://example.invalid/acme-market.git' },
  ]);
});

test('codex: a missing config.toml reads []', () => {
  const dir = tempDir();
  assert.deepEqual(inv.harnessInventory({ host: 'codex', configDir: dir }), []);
});

test('codex: a nested table [plugins.a.b] and an unrelated table are not plugin entries', () => {
  const dir = tempDir();
  writeText(dir, 'config.toml', '[plugins.nested]\nversion = "9.9.9"\n\n[other]\nversion = "1.0.0"\n');
  assert.deepEqual(inv.harnessInventory({ host: 'codex', configDir: dir }), []);
});

test('codex: $CODEX_HOME is the default dir when configDir is not given', () => {
  const dir = tempDir();
  writeText(dir, 'config.toml', '[plugins."wsx-plugin@acme-market"]\nversion = "3.0.0"\n');
  const rows = inv.harnessInventory({ host: 'codex', env: { CODEX_HOME: dir } });
  assert.deepEqual(rows, [
    { id: 'wsx-plugin@acme-market', plugin: 'wsx-plugin', marketplace: 'acme-market', version: '3.0.0', enabled: true, source: 'registry' },
  ]);
});

test('codex: an UNREADABLE config.toml throws harness_inventory_unreadable', () => {
  const readFile = () => { throw Object.assign(new Error('io error'), { code: 'EIO' }); };
  assert.throws(
    () => inv.harnessInventory({ host: 'codex', configDir: '/nowhere', readFile }),
    (error) => error.code === 'harness_inventory_unreadable',
  );
});

test('codex: the reader is read-only (never asks for a write)', () => {
  const dir = tempDir();
  writeText(dir, 'config.toml', '[plugins."wsx-plugin@acme-market"]\n');
  const before = fs.statSync(path.join(dir, 'config.toml')).mtimeMs;
  inv.harnessInventory({ host: 'codex', configDir: dir });
  assert.equal(fs.statSync(path.join(dir, 'config.toml')).mtimeMs, before);
});

// ==================================================================================================
// host dispatch
// ==================================================================================================

test('an unknown host throws harness_host_unknown', () => {
  assert.throws(() => inv.harnessInventory({ host: 'gemini' }), (error) => error.code === 'harness_host_unknown');
  assert.throws(() => inv.harnessInventory({}), (error) => error.code === 'harness_host_unknown');
});

test('HOSTS is the closed set the pool supports', () => {
  assert.deepEqual([...inv.HOSTS], ['claude', 'codex']);
});
