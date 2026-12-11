'use strict';

// The view-boundary lint must
// pass on the real tree and fail on each planted forbidden form. Fixtures live
// in an os.tmpdir() copy; nothing is written into the repo.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LINT = path.join(__dirname, '..', 'bin', 'memda-view-boundary-lint.js');
const PROJECT_ROOT = path.join(__dirname, '..');
const { browserSplitFixture } = require('../../../tests/helpers/browser-split-fixture');

function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-view-boundary-'));
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(root, 'public', 'js', 'memda', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  return root;
}

function run(root) {
  const result = spawnSync(process.execPath, [LINT, '--root', root], {
    encoding: 'utf8',
    env: { ...process.env, PATH: process.env.PATH },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('nested project attributes do not hide the canonical repository owner', t => {
  const root = fixture({});
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  browserSplitFixture(root, { entry: 'client/public/js/memda.js',
    source: "(function () { function panelRead() { return fetch('/panel'); } window.MD = { read: panelRead }; })();\n" });
  fs.writeFileSync(path.join(root, 'client', '.gitattributes'), '* text=auto\n');
  const result = run(path.join(root, 'client'));
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('canonical panel members retain their original owner while an unclaimed view still fails', t => {
  const root = fixture({});
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  browserSplitFixture(root, { entry: 'public/js/memda.js',
    source: "(function () { function panelRead() { return fetch('/panel'); } window.MD = { read: panelRead }; })();\n" });
  const valid = run(root);
  assert.equal(valid.status, 0, valid.stdout + valid.stderr);
  fs.writeFileSync(path.join(root, 'public/js/memda/unclaimed.js'), "fetch('/unclaimed');\n");
  const extra = run(root);
  assert.equal(extra.status, 1, extra.stdout + extra.stderr);
  assert.match(extra.stderr, /unclaimed\.js:1: fetch/);
});

test('panel ownership fails closed on missing, stale, wrong-owner and extra-member metadata', t => {
  for (const mutation of ['missing-record', 'stale-plan', 'wrong-owner', 'extra-member']) {
    const root = fixture({});
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const owner = browserSplitFixture(root, { entry: 'public/js/memda.js',
      source: '(function () { window.MD = {}; })();\n' });
    const manifest = path.join(root, owner.manifestPath);
    if (mutation === 'missing-record') fs.unlinkSync(path.join(root, owner.manifest.logical.recordPath));
    if (mutation === 'stale-plan') owner.manifest.planSha256 = '0'.repeat(64);
    if (mutation === 'wrong-owner') owner.manifest.entry = 'public/js/other.js';
    if (mutation === 'extra-member') owner.manifest.files.push('public/js/memda/unclaimed.js');
    if (mutation !== 'missing-record') fs.writeFileSync(manifest, JSON.stringify(owner.manifest));
    const result = run(root);
    assert.notEqual(result.status, 0, mutation + result.stdout + result.stderr);
  }
});

test('passes on the real public/js/memda tree (transport.js exempt)', () => {
  const result = run(PROJECT_ROOT);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /memda-view-boundary-lint\] ok/);
});

test('transport.js is the single filename-pinned fetch exemption', () => {
  const root = fixture({
    'transport.js': "function get(p){ return fetch(p); }\n",
  });
  const result = run(root);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('a bare fetch( outside transport.js fails with file:line: rule', () => {
  const root = fixture({ 'view.js': "var x = 1;\nfunction load(){ return fetch('/api/memda/x'); }\n" });
  const result = run(root);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /public\/js\/memda\/view\.js:2: fetch/);
});

test('each forbidden form is caught', () => {
  const forms = {
    'a.js': "var r = new XMLHttpRequest();\n",
    'b.js': "MD.api('/status');\n",
    'c.js': "window.api('/status');\n",
    'd.js': "var el = document.getElementById('memda-body');\n",
    'e.js': "var el = document.getElementById('memda-body');\n".replace(/'/g, '"'),
    'f.js': "if (surface === 'phone') { renderPhone(); }\n",
    'g.js': 'if (surface == "desktop") { renderDesktop(); }\n',
  };
  for (const [name, source] of Object.entries(forms)) {
    const result = run(fixture({ [name]: source }));
    assert.equal(result.status, 1, name + ' :: ' + result.stdout + result.stderr);
    assert.match(result.stderr, new RegExp('public/js/memda/' + name.replace('.', '\\.') + ':1: '));
  }
});

test('a forbidden token in a comment is not a site (comments stripped)', () => {
  const root = fixture({
    'view.js': "// fetch('/api/memda/x') is banned here\nvar ok = 1;\n",
  });
  const result = run(root);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
