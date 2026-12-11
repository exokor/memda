'use strict';

// The core pointer an out-of-tree plugin needs: the host exports its own repo root as
// `MEMDA_CORE_DIR` before it requires any plugin, so a plugin checked out beside (not inside) the core
// tree can find `packages/shared/plugin-host/**` — its own `core-dir.js` walks up from the plugin dir,
// misses, and then reads exactly this variable. The fixture below reproduces that walk faithfully: it
// throws the real "core checkout not found … set MEMDA_CORE_DIR" error when the variable is unset.

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const host = require('../plugin-host');

const silent = { log() {}, warn() {}, error() {} };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-core-dir-'));
const SAVED_CORE_DIR = process.env.MEMDA_CORE_DIR;
// The real checkout this test runs from — what the host must export.
const REAL_ROOT = fs.realpathSync(path.resolve(__dirname, '..', '..', '..'));

// A faithful copy of a private plugin's `src/core-dir.js`: walk up for the host entry, else take
// MEMDA_CORE_DIR, else throw the exact message the dev instance showed.
const CORE_DIR_SOURCE = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
function findCore() {
  let dir = __dirname;
  for (;;) {
    if (fs.existsSync(path.join(dir, 'packages', 'shared', 'plugin-host', 'index.js'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (process.env.MEMDA_CORE_DIR) return path.resolve(process.env.MEMDA_CORE_DIR);
  throw new Error('core checkout not found (looked upward from ' + __dirname + '); set MEMDA_CORE_DIR');
}
module.exports = { findCore };
`;

function writeOutOfTreePlugin(dir, { id, tool }) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: id, version: '1.0.0', main: 'index.js', memda: { apiVersion: 1, id } }));
  fs.writeFileSync(path.join(dir, 'core-dir.js'), CORE_DIR_SOURCE);
  fs.writeFileSync(path.join(dir, 'index.js'), `'use strict';
const path = require('node:path');
const { findCore } = require('./core-dir');
module.exports = {
  id: ${JSON.stringify(id)},
  apiVersion: 1,
  activate(api) {
    const core = findCore();
    // The private-plugin contract: reach a core module through the exported root.
    globalThis.__coreDirFixture = { core, manifestCheckPath: require.resolve(path.join(core, 'packages', 'shared', 'plugin-host', 'manifest-check.js')) };
    api.tools.register({ name: ${JSON.stringify(tool)}, handler: async () => ${JSON.stringify(tool)} });
  },
};
`);
  return dir;
}

function load(spec) {
  return host.loadPlugins({
    force: true,
    host: 'test',
    env: { MEMDA_PLUGINS: spec },
    home: path.join(tmp, 'home'),
    configPath: path.join(tmp, 'no-config', 'config.json'),
    logger: silent,
    repoRoot: path.join(tmp, 'empty-repo'),
  });
}

const codeOf = (code) => host.getDiagnostics().filter((d) => d.code === code);

beforeEach(() => {
  host.resetPluginHost();
  delete globalThis.__coreDirFixture;
});

after(() => {
  host.resetPluginHost();
  delete globalThis.__coreDirFixture;
  if (SAVED_CORE_DIR === undefined) delete process.env.MEMDA_CORE_DIR;
  else process.env.MEMDA_CORE_DIR = SAVED_CORE_DIR;
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('an out-of-tree plugin finds core through the exported MEMDA_CORE_DIR and activates', () => {
  delete process.env.MEMDA_CORE_DIR;
  const dir = writeOutOfTreePlugin(path.join(tmp, 'out-of-tree'), { id: 'out-of-tree', tool: 'out_of_tree_tool' });

  const status = load(dir);

  assert.deepEqual(status.plugins.map((p) => [p.id, p.source, p.status]), [['out-of-tree', 'env', 'active']]);
  assert.deepEqual(host.listTools().map((t) => [t.name, t.pluginId]), [['out_of_tree_tool', 'out-of-tree']]);
  assert.equal(process.env.MEMDA_CORE_DIR, REAL_ROOT, 'the host exported its own repo root');
  assert.equal(globalThis.__coreDirFixture.core, REAL_ROOT, 'the plugin resolved core to that same root');
  assert.ok(fs.existsSync(globalThis.__coreDirFixture.manifestCheckPath), 'the core module the plugin required exists');

  const [diag] = codeOf('core_dir_exported');
  assert.equal(diag.level, 'info');
  assert.equal(diag.dir, REAL_ROOT);
  assert.deepEqual(host.getDiagnostics().filter((d) => d.level === 'error'), [], 'nothing failed');
});

test('never overrides a MEMDA_CORE_DIR the operator already set', () => {
  const core = path.join(tmp, 'preset-core');
  fs.mkdirSync(path.join(core, 'packages', 'shared', 'plugin-host'), { recursive: true });
  fs.writeFileSync(path.join(core, 'packages', 'shared', 'plugin-host', 'manifest-check.js'), 'module.exports = {};\n');
  process.env.MEMDA_CORE_DIR = core;

  const dir = writeOutOfTreePlugin(path.join(tmp, 'preset-plugin'), { id: 'preset-plugin', tool: 'preset_tool' });
  const status = load(dir);

  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['preset-plugin', 'active']]);
  assert.equal(process.env.MEMDA_CORE_DIR, core, 'the preset value is untouched');
  assert.equal(globalThis.__coreDirFixture.core, core, 'the plugin used the preset root');
  assert.deepEqual(codeOf('core_dir_exported'), [], 'no export is reported when the value was already set');
});

test('when the host cannot export its root, the plugin fails with the dev-instance message', () => {
  // The two guards in ensureCoreDirExported, driven through a real load: `S.resolveRepoRoot` is the
  // host's own root lookup (the same object the part reads), so stubbing it reproduces the two
  // layouts that must NOT export — an installed release (the lookup throws) and a tree that carries
  // no host entry file. Each case also pins the failure the plugin reports, which is exactly the one
  // the dev instance showed before this fix.
  const S = require('../plugin-host/index/state');
  const original = S.resolveRepoRoot;
  const dir = writeOutOfTreePlugin(path.join(tmp, 'unexported'), { id: 'unexported', tool: 'unexported_tool' });
  try {
    for (const [label, stub] of [
      ['throws REPO_ROOT_NOT_FOUND (an installed release)', () => { throw new Error('REPO_ROOT_NOT_FOUND: /somewhere'); }],
      ['returns a tree with no packages/shared/plugin-host/index.js', () => path.join(tmp, 'installed-layout', 'current')],
    ]) {
      delete process.env.MEMDA_CORE_DIR;
      host.resetPluginHost();
      S.resolveRepoRoot = stub;
      const status = load(dir);
      assert.equal(process.env.MEMDA_CORE_DIR, undefined, `no export when the lookup ${label}`);
      assert.deepEqual(codeOf('core_dir_exported'), [], `no core_dir_exported when the lookup ${label}`);
      assert.deepEqual(status.plugins.map((p) => p.status), ['failed'], `the plugin fails when the lookup ${label}`);
      const failure = host.getDiagnostics().find((d) => /core checkout not found/.test(d.message || ''));
      assert.ok(failure, `the plugin's own walk error is reported when the lookup ${label}`);
      assert.match(failure.message, /set MEMDA_CORE_DIR/);
    }
  } finally {
    S.resolveRepoRoot = original;
  }
});
