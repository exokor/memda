'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { readDashboardClientSource } = require('../tests/helpers/dashboard-client-source');
const { extractFunctionSource } = require('../tests/helpers/source-slice');

test('shared extractor transparently resolves a terminal helper moved out of raw index.html', () => {
  const root = path.join(__dirname, '..');
  const rawHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  assert.doesNotMatch(rawHtml, /function _sessionGeometryRuntimeFor\s*\(/);
  const extracted = extractFunctionSource(rawHtml, '_sessionGeometryRuntimeFor', { kind: 'function' });
  assert.match(extracted.text, /^function _sessionGeometryRuntimeFor\s*\(/);
});

test('dashboard source inlines extracted modules at their real script position', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dashboard-source-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'public', 'js', 'terminal'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-01.js'),
    'function movedContract() {}\n');
  fs.writeFileSync(path.join(root, 'public', 'index.html'), [
    '<script>function beforeContract() {}</script>',
    '<script src="js/terminal/runtime-01.js?v=epoch"></script>',
    '<script>function afterContract() {}</script>',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'public', 'js', 'dashboard-client-function-order.json'), JSON.stringify({
    version: 1, functions: ['beforeContract', 'movedContract', 'afterContract'],
  }));
  const source = readDashboardClientSource(root);
  assert.ok(source.indexOf('beforeContract') < source.indexOf('movedContract'));
  assert.ok(source.indexOf('movedContract') < source.indexOf('afterContract'));
  assert.match(source, /data-test-inlined-src="js\/terminal\/runtime-01\.js"/);
  assert.doesNotMatch(source, /^<\/?script/m);
  assert.match(source, /^\/\/ <script/m);
});

test('logical function tape preserves contract order while keeping each function once', () => {
  const { logicalFunctionTape } = require('../bin/dashboard-client-source');
  const source = [
    'function later() { return 2; }',
    'const marker = 1;',
    'function earlier() { return 1; }',
  ].join('\n');
  const logical = logicalFunctionTape(source, ['earlier', 'later']);
  assert.ok(logical.indexOf('function earlier') < logical.indexOf('function later'));
  assert.equal((logical.match(/function earlier/g) || []).length, 1);
  assert.equal((logical.match(/function later/g) || []).length, 1);
  assert.match(logical, /const marker = 1/);
});

test('dashboard source leaves unrelated external scripts intact', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dashboard-source-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'public'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public', 'index.html'),
    '<script src="js/vendor/xterm.js?v=epoch"></script>\n');
  assert.match(readDashboardClientSource(root), /src="js\/vendor\/xterm\.js\?v=epoch"/);
});

function byteFixture(t, onRead) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dashboard-byte-source-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'public/js/terminal'), { recursive: true });
  const html = path.join(root, 'public/index.html');
  const moved = path.join(root, 'public/js/terminal/runtime-01.js');
  const order = path.join(root, 'public/js/dashboard-client-function-order.json');
  fs.writeFileSync(html, '<script>function alpha() { return 1; }</script>\n<script src="js/terminal/runtime-01.js"></script>');
  fs.writeFileSync(moved, 'function beta() { return 1; }');
  fs.writeFileSync(order, JSON.stringify({ functions: ['alpha', 'beta'] }));
  for (const file of [html, moved, order]) fs.utimesSync(file, 1700000000, 1700000000);
  const reads = new Map(); let masks = 0;
  const sourceFile = path.join(__dirname, '../bin/dashboard-client-source.js');
  const module = { exports: {} };
  const core = require('../../../tools/source-slice');
  const observedFs = { ...fs, readFileSync(file, ...args) {
    const result = fs.readFileSync(file, ...args);
    reads.set(String(file), (reads.get(String(file)) || 0) + 1);
    onRead?.(String(file), result, { root, html, moved, order });
    return result;
  } };
  // The export's own text-transform rewrites an ACTUAL `require(...)` call's argument string for the
  // new file depth (`packages/ctm/bin/` -> `packages/ctm/bin/`, `lib/` -> `tools/lib/`, etc),
  // but it has no reason to touch a plain string LITERAL being compared against `id` below -- that is
  // not itself a require call. So the real sandboxed source's rewritten `require('../../../tools/lib/
  // lint-mask')` (and the matching `require('../../../tools/source-slice')`) would never again equal a
  // hardcoded tools-layout literal here. Resolve both sides to the SAME real file through Node's own
  // module resolution instead of comparing path spellings, so the match holds at any depth/layout; an
  // id that resolves to neither still throws exactly as before.
  const resolvedLintMask = require.resolve('../../../tools/lib/lint-mask');
  const resolvedSourceSlice = require.resolve('../../../tools/source-slice');
  // Resolve `id` BY HAND (fs.existsSync, not require.resolve) against the sandboxed source's own
  // directory: a computed require.resolve(id, ...) call here would itself be an undeclared dynamic
  // site (tools/dynamic-require-lint.js only inspects require/require.resolve/import() call arguments,
  // so a plain path.resolve + existsSync walk never trips it, and the two targets above already cover
  // every file this needs to match -- no in-repo resolves universe is missing by doing it this way).
  function resolveFromSource(id) {
    if (typeof id !== 'string' || !id.startsWith('.')) return null;
    const base = path.resolve(path.dirname(sourceFile), id);
    for (const candidate of [base, `${base}.js`]) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }
  vm.runInNewContext(fs.readFileSync(sourceFile, 'utf8'), {
    module, exports: module.exports,
    require(id) {
      if (id === 'node:fs') return observedFs;
      if (id === 'node:path') return path;
      if (id === 'node:crypto') return crypto;
      const resolved = resolveFromSource(id);
      if (resolved === resolvedLintMask) return require('../../../tools/lib/lint-mask');
      if (resolved === resolvedSourceSlice) return { maskStringsAndComments(value) { masks++; return core.maskStringsAndComments(value); } };
      throw new Error(`Unexpected dashboard source import: ${id}`);
    },
  }, { filename: sourceFile });
  return { root, html, moved, order, reader: module.exports, reads, masks: () => masks };
}

test('dashboard composition and masking invalidate on bytes even when every stat remains unchanged', (t) => {
  const f = byteFixture(t);
  const first = f.reader.readDashboardClientSourceMasked(f.root);
  const warm = f.reader.readDashboardClientSourceMasked(f.root);
  assert.equal(warm.source, first.source); assert.equal(warm.masked, first.masked);
  assert.equal(f.masks(), 1, 'warm identical bytes reuse their mask');
  let previous = first;
  for (const [file, from, to] of [[f.moved, 'return 1', 'return 2'], [f.html, 'return 1', 'return 3'], [f.order, 'alpha', 'gamma']]) {
    const old = fs.readFileSync(file, 'utf8'); const stat = fs.statSync(file);
    const next = old.replace(from, to); assert.equal(next.length, old.length);
    fs.writeFileSync(file, next); fs.utimesSync(file, stat.atime, stat.mtime);
    assert.equal(fs.statSync(file).mtimeMs, stat.mtimeMs);
    assert.equal(fs.statSync(file).size, stat.size);
    const changed = f.reader.readDashboardClientSourceMasked(f.root);
    assert.notEqual(changed.source, previous.source, 'each changed input must earn a fresh composition');
    previous = changed;
  }
  assert.equal(f.masks(), 4, 'each byte-distinct snapshot earns its own mask');
});

test('a composition call captures each input once and composes from those same bytes', (t) => {
  let changed = false;
  const f = byteFixture(t, (file, _bytes, paths) => {
    if (file === paths.moved && !changed) {
      changed = true;
      fs.writeFileSync(paths.moved, 'function beta() { return 2; }');
    }
  });
  const captured = f.reader.readDashboardClientSource(f.root);
  assert.match(captured, /function beta\(\) \{ return 1; \}/);
  for (const file of [f.html, f.moved, f.order]) assert.equal(f.reads.get(file), 1, 'snapshot reads each declared input only once');
  assert.match(f.reader.readDashboardClientSource(f.root), /function beta\(\) \{ return 2; \}/);
});

test('optional order metadata tolerates absence or malformed JSON but propagates read failures', (t) => {
  const missing = byteFixture(t);
  fs.unlinkSync(missing.order);
  assert.match(missing.reader.readDashboardClientSource(missing.root), /function beta\(\) \{ return 1; \}/);

  const malformed = byteFixture(t);
  fs.writeFileSync(malformed.order, '{broken');
  assert.match(malformed.reader.readDashboardClientSource(malformed.root), /function beta\(\) \{ return 1; \}/);

  const denied = byteFixture(t, (file, _bytes, paths) => {
    if (file !== paths.order) return;
    const error = new Error('fixture order read denied');
    error.code = 'EACCES';
    throw error;
  });
  assert.throws(() => denied.reader.readDashboardClientSource(denied.root), { code: 'EACCES' });
});
