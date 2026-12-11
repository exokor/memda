'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const core = require('../../../tools/source-slice');
// The helper module below spells its own relative ids, so the stub compares RESOLVED paths: the
// helper's directory is fixed by this file, and each id resolves to the same module this test
// requires. A literal id would drift the moment the layout moves either side.
const HELPERS_DIR = path.join(__dirname, '..', 'tests', 'helpers');
// `.js` is optional in the helper's own ids, so compare the resolved paths without it.
const barePath = (file) => file.replace(/\.js$/, '');
const resolvedHelperId = (id) => barePath(path.resolve(HELPERS_DIR, id));
const reader = require('../bin/dashboard-client-source');
const helperFile = path.join(__dirname, '../tests/helpers/source-slice.js');
const helperSource = fs.readFileSync(helperFile, 'utf8');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-slice-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cache = path.join(root, 'owned-cache');
  fs.mkdirSync(cache, { mode: 0o700 });
  const hint = path.join(root, 'hint.js');
  fs.writeFileSync(hint, 'unchanged path hint');
  function load({ project = root, counted = core } = {}) {
    const module = { exports: {} };
    vm.runInNewContext(helperSource, {
      module, exports: module.exports, __dirname: path.join(project, 'tests/helpers'),
      process: { pid: process.pid, env: { CTM_TEST_TMP_ROOT: cache } }, JSON,
      require(id) {
        if (id === 'node:fs') return fs;
        if (id === 'node:path') return path;
        if (id === 'node:crypto') return crypto;
        if (resolvedHelperId(id) === barePath(require.resolve('../../../tools/source-slice.js'))) return counted;
        if (resolvedHelperId(id) === barePath(require.resolve('../bin/dashboard-client-source'))) return reader;
        // (file-size cap): the helper's logical-source fallback. The real module is
        // handed through: with no lint/split-manifests/ in this checkout every manifest lookup is
        // null, so the dashboard fallback below is exercised exactly as before the split tooling.
        if (resolvedHelperId(id) === barePath(require.resolve('../../../tools/logical-source.js'))) return require('../../../tools/logical-source.js');
        throw new Error(`Unexpected source-slice helper import: ${id}`);
      },
    }, { filename: helperFile });
    return module.exports;
  }
  return { root, cache, hint, load };
}

test('cached same-source extraction preserves output and avoids repeated parse/mask work', (t) => {
  const f = fixture(t);
  let parses = 0; let masks = 0;
  const h = f.load({ counted: { ...core,
    extractFunctionSource(...args) { parses++; return core.extractFunctionSource(...args); },
    maskStringsAndComments(source) { masks++; return core.maskStringsAndComments(source); },
  } });
  const source = 'function alpha(a, b) { return a + b; }';
  const first = h.extractFunctionSource(source, 'alpha', { sourcePath: f.hint });
  const second = h.extractFunctionSource(source, 'alpha', { sourcePath: f.hint });
  assert.deepEqual(first, core.extractFunctionSource(source, 'alpha'));
  assert.strictEqual(second, first);
  assert.equal(parses, 1); assert.equal(masks, 1);
});

test('provided bytes, not unchanged path/stat, identify a cached function', (t) => {
  const f = fixture(t); const h = f.load();
  const stat = fs.statSync(f.hint);
  const a = 'function delta(x) { return x + 1; }';
  const b = 'function delta(x) { return x + 2; }';
  assert.equal(a.length, b.length);
  assert.match(h.extractFunctionSource(a, 'delta', { sourcePath: f.hint }).text, /x \+ 1/);
  assert.deepEqual(h.extractFunctionSource(b, 'delta', { sourcePath: f.hint }), core.extractFunctionSource(b, 'delta'));
  assert.equal(fs.statSync(f.hint).mtimeMs, stat.mtimeMs);
  assert.equal(fs.statSync(f.hint).size, stat.size);
});

test('masked input identity survives different query names in both source orders', (t) => {
  const f = fixture(t);
  const a = ' '.repeat(120) + 'function alpha() { return 1; } function beta() { return 1; }';
  const b = 'function beta() { return 2; } function alpha() { return 2; }';
  for (const [first, second] of [[a, b], [b, a]]) {
    const h = f.load();
    h.extractFunctionSource(first, 'alpha', { sourcePath: f.hint });
    assert.deepEqual(h.extractFunctionSource(second, 'beta', { sourcePath: f.hint }), core.extractFunctionSource(second, 'beta'));
  }
});

test('persistent cache rejects stale, legacy and corrupt result identities', (t) => {
  const f = fixture(t); const source = 'function delta() { return 1; }';
  const stat = fs.statSync(f.hint);
  const file = path.join(f.cache, 'ctm-source-slice-cache.json');
  fs.writeFileSync(file, JSON.stringify({
    [`${f.hint}::${stat.mtimeMs}:${stat.size}::function:delta:1`]: { text: 'wrong', start: 0, end: 5 },
  }));
  assert.deepEqual(f.load().extractFunctionSource(source, 'delta', { sourcePath: f.hint }), core.extractFunctionSource(source, 'delta'));
  const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
  function corrupt(value) {
    if (!value || typeof value !== 'object') return;
    if (typeof value.text === 'string') value.text = 'wrong cached bytes';
    for (const child of Object.values(value)) corrupt(child);
  }
  corrupt(payload); fs.writeFileSync(file, JSON.stringify(payload));
  assert.deepEqual(f.load().extractFunctionSource(source, 'delta', { sourcePath: f.hint }), core.extractFunctionSource(source, 'delta'));
  fs.writeFileSync(file, '{broken');
  assert.deepEqual(f.load().extractFunctionSource(source, 'delta', { sourcePath: f.hint }), core.extractFunctionSource(source, 'delta'));
});

test('sidecar warm hits stay content-bound and do not reparse in a fresh helper instance', (t) => {
  const f = fixture(t); const a = 'function beta() { return 1; }'; const b = 'function beta() { return 2; }';
  f.load().extractFunctionSource(a, 'beta', { sourcePath: f.hint });
  let parses = 0;
  const h = f.load({ counted: { ...core, extractFunctionSource(...args) { parses++; return core.extractFunctionSource(...args); } } });
  assert.deepEqual(h.extractFunctionSource(a, 'beta', { sourcePath: f.hint }), core.extractFunctionSource(a, 'beta'));
  assert.equal(parses, 0);
  assert.deepEqual(h.extractFunctionSource(b, 'beta', { sourcePath: f.hint }), core.extractFunctionSource(b, 'beta'));
  assert.equal(parses, 1);
  const cacheFile = path.join(f.cache, 'ctm-source-slice-cache.json');
  const payload = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  for (const entry of Object.values(payload.entries)) entry.identity = 'foreign source/query identity';
  fs.writeFileSync(cacheFile, JSON.stringify(payload));
  let reparses = 0;
  const fresh = f.load({ counted: { ...core, extractFunctionSource(...args) { reparses++; return core.extractFunctionSource(...args); } } });
  assert.deepEqual(fresh.extractFunctionSource(a, 'beta', { sourcePath: f.hint }), core.extractFunctionSource(a, 'beta'));
  assert.equal(reparses, 1, 'even exact-looking slices cannot bypass their stored source/query identity');
});

test('query kind/occurrence and explicit coherent masks retain their actual semantics', (t) => {
  const f = fixture(t); const h = f.load();
  const source = 'function dup() { return 1; } function dup() { return 2; }';
  const mask = core.maskStringsAndComments(source);
  for (const occurrence of [1, 2]) assert.deepEqual(h.extractFunctionSource(source, 'dup', {
    sourcePath: f.hint, occurrence, maskedSource: mask,
  }), core.extractFunctionSource(source, 'dup', { occurrence, maskedSource: mask }));
  const alternate = mask.replace('function dup', '            ');
  for (const sourcePath of [undefined, f.hint]) assert.deepEqual(h.extractFunctionSource(source, 'dup', {
    sourcePath, maskedSource: alternate,
  }), core.extractFunctionSource(source, 'dup', { maskedSource: alternate }));
  for (const options of [{ kind: 'method', text: 'const o = { greet() { return 1; } };', name: 'greet' },
    { kind: 'arrow', text: 'const add = (x) => { return x + 1; };', name: 'add' }]) {
    assert.deepEqual(h.extractFunctionSource(options.text, options.name, { sourcePath: f.hint, kind: options.kind }),
      core.extractFunctionSource(options.text, options.name, { kind: options.kind }));
  }
  for (const sourcePath of [undefined, f.hint]) for (const bad of [null, 42, {}, 'short']) {
    assert.throws(() => h.extractFunctionSource(source, 'dup', { sourcePath, maskedSource: bad }), /mask/i);
  }
});

test('dashboard fallback tracks effective composed bytes, never a reusable raw-hint result', (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, 'public/js/terminal'), { recursive: true });
  const raw = '<!DOCTYPE html><title>Coding Task Manager</title><script src="js/terminal/runtime-01.js"></script>';
  const index = path.join(f.root, 'public/index.html'); const moved = path.join(f.root, 'public/js/terminal/runtime-01.js');
  fs.writeFileSync(index, raw); fs.writeFileSync(moved, 'function moved() { return 1; }');
  const h = f.load();
  assert.match(h.extractFunctionSource(raw, 'moved', { sourcePath: index }).text, /return 1/);
  const stat = fs.statSync(moved);
  fs.writeFileSync(moved, 'function moved() { return 2; }'); fs.utimesSync(moved, stat.atime, stat.mtime);
  assert.match(h.extractFunctionSource(raw, 'moved', { sourcePath: index }).text, /return 2/);
  const provided = raw + '\nfunction moved() { return 3; }';
  assert.match(h.extractFunctionSource(provided, 'moved', { sourcePath: index }).text, /return 3/);
});

test('optional path hint keeps core output compatible', (t) => {
  const h = fixture(t).load(); const source = 'function gamma() { return 1; }';
  assert.deepEqual(h.extractFunctionSource(source, 'gamma'), core.extractFunctionSource(source, 'gamma'));
});
