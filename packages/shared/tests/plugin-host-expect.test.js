'use strict';

// A config-listed plugin with no directory is named (`plugin_expected_absent`), a missing config
// beside a legacy-brand sibling is reported once (`config_brand_mismatch`), no config at all is silent —
// plus the CLI surface a caller polls after a restart (`status --expect`, `config-path`).

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const host = require('../plugin-host');
// The brand table's own legacy home directory name (packages/installer/lib/brand.js `LEGACY`), so the
// test never introduces a second literal for it — the sibling tests do the same
// (tests/plugin-host-legacy-config-hint.test.js).
const { LEGACY } = require('create-memda/lib/brand.js');

const silent = { log() {}, warn() {}, error() {} };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-host-expect-'));
const EMPTY_REPO = path.join(tmp, 'no-repo');
const CLI = path.join(__dirname, '..', 'plugin-host', 'cli.js');

function writePlugin(dir, { name, id, tool }) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js', memda: { apiVersion: 1, id } }));
  fs.writeFileSync(path.join(dir, 'index.js'),
    `module.exports = { id: ${JSON.stringify(id)}, apiVersion: 1, activate(api) { api.tools.register({ name: ${JSON.stringify(tool)}, handler: async () => 1 }); } };\n`);
  return dir;
}

const codeOf = (code) => host.getDiagnostics().filter((d) => d.code === code);

function load(env) {
  return host.loadPlugins({ force: true, host: 'test', env, home: path.join(tmp, 'home'), logger: silent, repoRoot: EMPTY_REPO });
}

/** Run the CLI in a child with a scratch HOME and nothing inherited that could point at real state. */
function cli(args, env = {}) {
  const home = path.join(tmp, 'cli-home');
  fs.mkdirSync(home, { recursive: true });
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: home, ...env },
  });
}

beforeEach(() => host.resetPluginHost());
after(() => {
  host.resetPluginHost();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ── expected-plugin resolution ──────────────────────────────────────
test('a config-listed plugin whose directory is missing is named with plugin_expected_absent', () => {
  const cfg = path.join(tmp, 'cfg-absent', 'config.json');
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ plugins: [path.join(tmp, 'gone', 'acme-dir')] }));
  const status = load({ MEMDA_PLUGINS_CONFIG: cfg });

  assert.deepEqual(status.plugins.map((p) => p.status), ['failed'], 'the free-text failure record is unchanged');
  assert.match(status.plugins[0].error, /cannot resolve plugin/);
  const [diag] = codeOf('plugin_expected_absent');
  assert.equal(diag.level, 'warn');
  assert.equal(diag.id, 'acme-dir');
  assert.equal(diag.expectedBy, cfg);
  assert.equal(diag.source, 'config');
});

test('an env-listed spec names MEMDA_PLUGINS as what expected it', () => {
  load({ MEMDA_PLUGINS: path.join(tmp, 'gone', 'env-dir') });
  const [diag] = codeOf('plugin_expected_absent');
  assert.equal(diag.id, 'env-dir');
  assert.equal(diag.expectedBy, 'MEMDA_PLUGINS');
  assert.equal(diag.source, 'env');
});

// ── legacy-brand config reporting ───────────────────────────────────
test('a legacy-brand config beside the missing default one is reported, and never read', () => {
  const home = path.join(tmp, 'migrated-home');
  const sibling = path.join(home, LEGACY.homeDirName);
  fs.mkdirSync(sibling, { recursive: true });
  const decoy = writePlugin(path.join(tmp, 'decoy'), { name: 'decoy', id: 'decoy', tool: 'decoy_tool' });
  fs.writeFileSync(path.join(sibling, 'config.json'), JSON.stringify({ plugins: [decoy] }));

  const status = host.loadPlugins({ force: true, host: 'test', env: {}, home, logger: silent, repoRoot: EMPTY_REPO });
  const [diag] = codeOf('config_brand_mismatch');
  assert.equal(diag.level, 'warn');
  assert.equal(diag.found, path.join(sibling, 'config.json'));
  assert.equal(diag.read, path.join(home, '.memda', 'config.json'));
  assert.deepEqual(status.plugins, [], 'the legacy-brand file is a report, never a source');
  assert.deepEqual(host.listTools(), []);
});

test('an explicit config path has no brand sibling, so nothing is reported', () => {
  const home = path.join(tmp, 'explicit-home');
  fs.mkdirSync(path.join(home, LEGACY.homeDirName), { recursive: true });
  fs.writeFileSync(path.join(home, LEGACY.homeDirName, 'config.json'), JSON.stringify({ plugins: [] }));
  const cfg = path.join(tmp, 'explicit', 'config.json');
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ plugins: [] }));

  load({ MEMDA_PLUGINS_CONFIG: cfg });
  assert.deepEqual(codeOf('config_brand_mismatch'), []);
});

// ── silent load with no config ──────────────────────────────────────
test('with no config at all the load is silent', () => {
  const home = path.join(tmp, 'bare-home');
  fs.mkdirSync(home, { recursive: true });
  const status = host.loadPlugins({ force: true, host: 'test', env: {}, home, logger: silent, repoRoot: EMPTY_REPO });
  assert.deepEqual(status.diagnostics, []);
  assert.deepEqual(status.plugins, []);
});

test('an absent config for a MEMDA_PLUGINS_CONFIG path is also silent about brands', () => {
  const cfg = path.join(tmp, 'never-written', 'config.json');
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  load({ MEMDA_PLUGINS_CONFIG: cfg });
  assert.deepEqual(host.getDiagnostics(), []);
});

// ── CLI ────────────────────────────────────────────────────────────────────
test('cli config-path prints the resolved config file and loads nothing', () => {
  const home = path.join(tmp, 'cli-path-home');
  const bare = spawnSync(process.execPath, [CLI, 'config-path'], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home } });
  assert.equal(bare.status, 0);
  assert.equal(bare.stdout.trim(), path.join(home, '.memda', 'config.json'));

  const cfg = path.join(tmp, 'cli-path-cfg', 'config.json');
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ plugins: [] }));
  const explicit = cli(['config-path'], { MEMDA_PLUGINS_CONFIG: cfg });
  assert.equal(explicit.status, 0);
  assert.equal(explicit.stdout.trim(), cfg);
});

test('cli status --expect exits 3 while a named plugin is not active, 0 once it is', () => {
  const cfg = path.join(tmp, 'cli-status', 'config.json');
  const good = writePlugin(path.join(tmp, 'cli-status', 'good-plugin'), { name: 'good-plugin', id: 'good', tool: 'good_tool' });
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ plugins: [good] }));

  const plain = cli(['status'], { MEMDA_PLUGINS_CONFIG: cfg });
  assert.equal(plain.status, 0);
  assert.deepEqual(JSON.parse(plain.stdout).plugins.map((p) => [p.id, p.status]), [['good', 'active']]);

  const ok = cli(['status', '--expect', 'good'], { MEMDA_PLUGINS_CONFIG: cfg });
  assert.equal(ok.status, 0);

  const bad = cli(['status', '--expect', 'good,ghost'], { MEMDA_PLUGINS_CONFIG: cfg });
  assert.equal(bad.status, 3);
  assert.match(bad.stderr, /expected plugin\(s\) not active: ghost/);
  assert.equal(JSON.parse(bad.stdout).plugins.some((p) => p.id === 'ghost'), false);

  const equals = cli(['status', '--expect=ghost', '--json'], { MEMDA_PLUGINS_CONFIG: cfg });
  assert.equal(equals.status, 3);
});

test('cli dev-allowlist keeps its shape and unknown commands exit 2', () => {
  const cfg = path.join(tmp, 'cli-allowlist', 'config.json');
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ plugins: [] }));
  const list = cli(['dev-allowlist'], { MEMDA_PLUGINS_CONFIG: cfg });
  assert.equal(list.status, 0);
  assert.equal(list.stdout, '\n');
  const bad = cli(['nope'], { MEMDA_PLUGINS_CONFIG: cfg });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /usage: cli\.js/);
});
