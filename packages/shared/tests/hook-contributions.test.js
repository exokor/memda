'use strict';

// The host's static before-edit
// contribution reader. It reads `memda.hooks.preToolUse = { module, matcher }` out of each
// configured plugin's package.json WITHOUT requiring the plugin's main module, in the same order and
// over the same plugin set as loadPlugins, and skips an escaping/bad declaration with one
// `plugin_hook_invalid` diagnostic. A broken config yields [] and never throws.

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const host = require('../plugin-host');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-contrib-test-'));
// The named core fixture: denials live in the ctm integration fixture, referenced
// here so both tiers prove the same declaration.
const FIXTURE_DIR = path.resolve(__dirname, '../../ctm/tests/fixtures/plugins/fixture-deny-edits');

// A plugin directory with a package.json (carrying `memda`) plus a main module and one hook module,
// both written as files so `require.resolve` agrees with what the reader reports.
function writePlugin(name, { memda, mainBody = 'module.exports = {};', hookBody = 'module.exports.decide = () => null;' } = {}) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, 'hooks'), { recursive: true });
  const pkg = { name, version: '1.0.0', private: true, main: 'index.js' };
  if (memda !== undefined) pkg.memda = memda;
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
  fs.writeFileSync(path.join(dir, 'index.js'), mainBody);
  fs.writeFileSync(path.join(dir, 'hooks', 'pre-tool-use.js'), hookBody);
  return dir;
}

// One config entry, isolated from the developer's real config/overrides: MEMDA_PLUGINS is the whole
// set, the config path points at a file that does not exist, and in-tree discovery is off.
const listFrom = (dirs, event) => host.listHookContributions({
  event,
  env: { MEMDA_PLUGINS: [].concat(dirs).join(',') },
  home: tmp,
  configPath: path.join(tmp, 'no-such-config.json'),
  repoRoot: path.join(tmp, 'no-such-repo'),
});

const validHooks = { preToolUse: { module: './hooks/pre-tool-use.js', matcher: 'Write|Edit' } };

beforeEach(() => host.resetPluginHost());
after(() => {
  host.resetPluginHost();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('no config at all, an empty config, and a plugin with no memda.hooks each yield []', () => {
  assert.deepEqual(listFrom([]), [], 'no plugin configured');
  writePlugin('plain', { memda: { plugin: true, apiVersion: 1 } });
  assert.deepEqual(listFrom([path.join(tmp, 'plain')]), [], 'a plugin with no hooks declaration');
});

test('it reads the declaration from package.json without requiring the plugin main module', () => {
  const dir = writePlugin('static-read', {
    memda: { plugin: true, apiVersion: 1, id: 'static-read', hooks: validHooks },
    mainBody: "throw new Error('the main module must never be required by the reader');",
  });
  const list = listFrom([dir]);
  assert.equal(list.length, 1);
  assert.equal(list[0].pluginId, 'static-read');
  assert.equal(list[0].dir, dir);
  assert.equal(list[0].module, path.join(dir, 'hooks', 'pre-tool-use.js'));
  assert.equal(list[0].matcher, 'Write|Edit');
});

test('the named fixture plugin resolves to its declared hook module and matcher', () => {
  const list = listFrom([FIXTURE_DIR]);
  assert.deepEqual(list.map((c) => [c.pluginId, c.matcher]), [['fixture-deny-edits', 'Write|Edit']]);
  assert.equal(list[0].module, path.join(FIXTURE_DIR, 'hooks', 'pre-tool-use.js'));
});

test('a module that escapes the plugin dir is skipped with plugin_hook_invalid', () => {
  for (const badModule of ['../escape.js', '/abs/escape.js', './../escape.js']) {
    host.resetPluginHost();
    const dir = writePlugin(`escape-${badModule.replace(/[^a-z]/gi, '') || 'empty'}`, {
      memda: { plugin: true, apiVersion: 1, id: 'escape', hooks: { preToolUse: { module: badModule, matcher: 'Write' } } },
    });
    assert.deepEqual(listFrom([dir]), [], `module ${JSON.stringify(badModule)} must not contribute`);
    const codes = host.getDiagnostics().map((d) => d.code);
    assert.ok(codes.includes('plugin_hook_invalid'), `a diagnostic names the bad module (${JSON.stringify(badModule)})`);
  }
});

test('a non-object hooks block or a malformed event entry contributes nothing and is reported', () => {
  const cases = [
    [],
    'nope',
    { preToolUse: 'nope' },
    { preToolUse: { module: './hooks/pre-tool-use.js' } },
    { preToolUse: { matcher: 'Write' } },
    { preToolUse: { module: './hooks/pre-tool-use.js', matcher: '   ' } },
    { preToolUse: { module: '', matcher: 'Write' } },
    { unknownEvent: { module: './hooks/pre-tool-use.js', matcher: 'Write' } },
  ];
  for (const hooks of cases) {
    host.resetPluginHost();
    const dir = writePlugin(`bad-${Math.random().toString(36).slice(2, 8)}`, {
      memda: { plugin: true, apiVersion: 1, id: 'bad', hooks },
    });
    assert.deepEqual(listFrom([dir]), [], `hooks ${JSON.stringify(hooks)} must not contribute`);
  }
});

test('contributions come back in loadPlugins order and a repeated path is not read twice', () => {
  const a = writePlugin('order-a', { memda: { plugin: true, apiVersion: 1, id: 'order-a', hooks: validHooks } });
  const b = writePlugin('order-b', { memda: { plugin: true, apiVersion: 1, id: 'order-b', hooks: { preToolUse: { module: './hooks/pre-tool-use.js', matcher: 'Bash' } } } });
  assert.deepEqual(listFrom([a, b]).map((c) => c.pluginId), ['order-a', 'order-b']);
  assert.deepEqual(listFrom([b, a]).map((c) => c.pluginId), ['order-b', 'order-a']);
  assert.deepEqual(listFrom([a, a, b]).map((c) => c.pluginId), ['order-a', 'order-b'], 'a repeated path is loaded once');
});

test('an unknown event and a manifest the host would refuse both yield []', () => {
  const dir = writePlugin('eventless', { memda: { plugin: true, apiVersion: 1, id: 'eventless', hooks: validHooks } });
  assert.deepEqual(listFrom([dir], 'postToolUse'), []);
  const refused = writePlugin('refused', { memda: { plugin: true, apiVersion: 999, id: 'refused', hooks: validHooks } });
  assert.deepEqual(listFrom([refused]), [], 'an unsupported apiVersion contributes no hook');
});

test('a broken config file yields [] rather than throwing', () => {
  const broken = path.join(tmp, 'broken-config.json');
  fs.writeFileSync(broken, '{not json');
  assert.deepEqual(host.listHookContributions({ env: {}, home: tmp, configPath: broken, repoRoot: path.join(tmp, 'none') }), []);
});

test('validateHooksManifest accepts nothing/well-formed and refuses every malformed shape', () => {
  assert.equal(host.validateHooksManifest(undefined).ok, true);
  assert.equal(host.validateHooksManifest(null).ok, true);
  assert.equal(host.validateHooksManifest({}).ok, true);
  assert.equal(host.validateHooksManifest(validHooks).ok, true);
  for (const hooks of [[], 'x', { nope: {} }, { preToolUse: 5 }, { preToolUse: { module: '', matcher: 'W' } }, { preToolUse: { module: 'm', matcher: '' } }]) {
    const res = host.validateHooksManifest(hooks);
    assert.equal(res.ok, false, JSON.stringify(hooks));
    assert.equal(res.code, 'plugin_hook_invalid');
  }
});

test('HOST_FEATURES advertises hooks.pre-tool-use-v1 and checkManifest wires the rule in', () => {
  assert.ok(host.HOST_API_FEATURES.includes('hooks.pre-tool-use-v1'));
  assert.equal(host.checkManifest({ name: 'p', memda: { plugin: true, apiVersion: 1, id: 'p', hooks: validHooks } }).ok, true);
  const refused = host.checkManifest({ name: 'p', memda: { plugin: true, apiVersion: 1, id: 'p', hooks: { nope: {} } } });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'plugin_hook_invalid');
});
