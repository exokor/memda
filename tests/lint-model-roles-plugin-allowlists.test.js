'use strict';

// Declarations live beside the files they cover — a plugin's plugins/<name>/lint-allowlists.json
// or a lint-allowlists.json anywhere under a core scan tree — instead of being named in
// tools/lint-model-roles.js. These fixtures keep the discovery, the declaring-directory prefixing,
// the stale checks and the override semantics honest without touching the real tree.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { scanTree, discoverPlugins, CORE_SCAN_ROOTS } = require('../tools/lint-model-roles.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const ROLES_LINT = require('../packages/shared/repo-root').binScript('lint-model-roles.js', __dirname);
const MODEL_LITERAL = "const DEFAULT_MODEL = 'claude-haiku-4-5';\n";
const ALLOW_ENTRY = { rule: 'R-4', path: 'src/train.js', reason: 'training script for a named model family' };
const CORE_ENTRY = { rule: 'R-4', path: 'train.js', reason: 'training script for a named model family' };

const roots = [];
test.after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

function fixture(files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-roles-plugin-')));
  roots.push(root);
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  return root;
}

function pluginConfig(section) {
  return JSON.stringify({ 'lint-model-roles': section });
}

function findings(files, options) {
  return scanTree(fixture(files), [], undefined, options).findings;
}

test('a plugin-declared scanRoot is scanned and findings stay repo-relative', () => {
  const found = findings({
    'plugins/demo/lint-allowlists.json': pluginConfig({ scanRoots: ['src'] }),
    'plugins/demo/src/train.js': MODEL_LITERAL,
  });
  assert.deepEqual(found.map((f) => `${f.file}:${f.line} ${f.rule}`), ['plugins/demo/src/train.js:1 R-4']);
});

test('a plugin-declared allow entry suppresses its finding', () => {
  const found = findings({
    'plugins/demo/lint-allowlists.json': pluginConfig({ scanRoots: ['src'], allow: [ALLOW_ENTRY] }),
    'plugins/demo/src/train.js': MODEL_LITERAL,
  });
  assert.deepEqual(found, []);
});

test('stale plugin entries are findings: a missing file, and an entry that matched nothing', () => {
  const gone = findings({
    'plugins/demo/lint-allowlists.json': pluginConfig({ scanRoots: ['src'], allow: [{ rule: 'R-4', path: 'src/gone.js', reason: 'moved away' }] }),
    'plugins/demo/src/train.js': 'module.exports = 1;\n',
  });
  assert.equal(gone.length, 1);
  assert.equal(gone[0].file, 'plugins/demo/src/gone.js');
  assert.match(gone[0].excerpt, /path no longer exists/);

  const unmatched = findings({
    'plugins/demo/lint-allowlists.json': pluginConfig({ scanRoots: ['src'], allow: [ALLOW_ENTRY] }),
    'plugins/demo/src/train.js': 'module.exports = 1;\n',
  });
  assert.equal(unmatched.length, 1);
  assert.match(unmatched[0].excerpt, /matched zero findings in this run/);
});

test('a root without a plugins directory yields core findings only', () => {
  const found = findings({ [`${CORE_SCAN_ROOTS[0]}/a.js`]: 'const m = process.env.MEMDA_MODEL;\n' });
  assert.deepEqual(found.map((f) => f.rule), ['R-1']);
});

test('a malformed plugin allowlist is a finding naming the file', () => {
  const found = findings({
    'plugins/demo/lint-allowlists.json': '{ "lint-model-roles": ',
    'plugins/demo/src/train.js': MODEL_LITERAL,
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].file, 'plugins/demo/lint-allowlists.json');
  assert.match(found[0].excerpt, /plugin lint allowlist is not valid JSON/);
});

test('plugin scan roots are discovered even when an override replaces the allow-list', () => {
  const files = {
    'plugins/demo/lint-allowlists.json': pluginConfig({ scanRoots: ['src'], allow: [ALLOW_ENTRY] }),
    'plugins/demo/src/train.js': MODEL_LITERAL,
  };
  const replaced = findings(files, { mergePluginEntries: false });
  assert.deepEqual(replaced.map((f) => `${f.file}:${f.rule}`), ['plugins/demo/src/train.js:R-4']);
  assert.deepEqual(findings(files, { mergePluginEntries: true }), []);
});

test('an allowlist under a core tree suppresses its finding and paths stay repo-relative', () => {
  const core = CORE_SCAN_ROOTS[0];
  const source = { [`${core}/sub/train.js`]: MODEL_LITERAL };
  assert.deepEqual(
    findings(source).map((f) => `${f.file}:${f.line} ${f.rule}`),
    [`${core}/sub/train.js:1 R-4`],
  );
  const found = findings({ ...source, [`${core}/sub/lint-allowlists.json`]: pluginConfig({ allow: [CORE_ENTRY] }) });
  assert.deepEqual(found, []);
});

test('a stale core-tree entry is reported with its repo-relative path', () => {
  const core = CORE_SCAN_ROOTS[0];
  const found = findings({
    [`${core}/sub/lint-allowlists.json`]: pluginConfig({ allow: [{ rule: 'R-4', path: 'gone.js', reason: 'moved away' }] }),
    [`${core}/sub/train.js`]: 'module.exports = 1;\n',
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].file, `${core}/sub/gone.js`);
  assert.match(found[0].excerpt, /path no longer exists/);
});

test('a declaration inside an excluded directory is ignored', () => {
  const core = CORE_SCAN_ROOTS[0];
  const found = findings({
    [`${core}/node_modules/x/lint-allowlists.json`]: pluginConfig({ allow: [CORE_ENTRY] }),
    [`${core}/sub/train.js`]: MODEL_LITERAL,
  });
  assert.deepEqual(found.map((f) => `${f.file}:${f.line} ${f.rule}`), [`${core}/sub/train.js:1 R-4`]);
});

test('the real repo discovers valid declarations and core names no directory', () => {
  const plugins = discoverPlugins(REPO_ROOT);
  assert.deepEqual(plugins.malformed, []);
  for (const entry of plugins.allow) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, entry.path)), `${entry.path} must exist`);
    assert.equal(entry.rule, 'R-4');
    assert.ok(entry.reason, `${entry.path} needs a reason`);
  }
  // scan roots come from declarations under plugins/ or under a core tree; both are fine.
  for (const scanRoot of plugins.scanRoots) {
    const underCore = CORE_SCAN_ROOTS.some((r) => scanRoot === r || scanRoot.startsWith(`${r}/`));
    assert.ok(/^plugins\//.test(scanRoot) || underCore, `${scanRoot} must be declared under plugins/ or a core tree`);
  }
  // every plugin path in the linter comes from discovery: no concrete `plugins/<name>` literal
  const literals = [...fs.readFileSync(ROLES_LINT, 'utf8').matchAll(/plugins\/([A-Za-z0-9_.-]+)/g)].map((m) => m[1]);
  assert.deepEqual(literals, []);
});


test('moved provider recommendation keeps its exact function scope and stale check', () => {
  const { ALLOW_LIST } = require('../tools/lint-model-roles');
  const moved = ALLOW_LIST.find((row) => row.fn === 'recommendOllamaModel');
  assert.ok(moved.path.endsWith('/parts/01-detect-from.js'));
  const root = fixture({
    [moved.path]: "function recommendOllamaModel() { return { model: 'gemma4:e4b' }; }\nfunction foreign() { return { model: 'gemma4:e4b' }; }\n",
  });
  const result = scanTree(root, [moved], undefined, { mergePluginEntries: false });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].fn, 'foreign');
  const old = { ...moved, path: moved.path.replace('/provider-detector/parts/01-detect-from', '/provider-detector') };
  assert.ok(scanTree(root, [old], undefined, { mergePluginEntries: false }).findings.some((hit) => hit.stale));
});
