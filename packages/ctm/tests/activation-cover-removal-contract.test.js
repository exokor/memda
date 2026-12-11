'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const CLIENT_ROOTS = [
  path.join(ROOT, 'public', 'index.html'),
  path.join(ROOT, 'public', 'js'),
  path.join(ROOT, 'public', 'css'),
];

function collectFiles(entry) {
  const stat = fs.statSync(entry);
  if (stat.isFile()) return [entry];
  return fs.readdirSync(entry, { withFileTypes: true }).flatMap((child) =>
    collectFiles(path.join(entry, child.name)));
}

test('production client contains no activation-cover or frozen-frame masking surface', () => {
  const production = CLIENT_ROOTS.flatMap(collectFiles)
    .filter((file) => /\.(?:js|css|html)$/.test(file));
  const forbidden = /ActivationCover|activation-cover|activationCover|frozen-frame|frozenFrame|terminalActivationFrozen/i;
  const matches = production.filter((file) => forbidden.test(fs.readFileSync(file, 'utf8')));

  assert.deepEqual(matches, []);
  assert.equal(fs.existsSync(path.join(ROOT, 'public', 'js', 'activation-cover.js')), false);
});

test('warm terminal switching does not install a pre-write presentation mask', () => {
  const runtime19 = fs.readFileSync(path.join(ROOT, 'public', 'js', 'terminal', 'runtime-19.js'), 'utf8');
  const restoreStart = runtime19.indexOf('function _restoreSnapshotDataImpl(');
  assert.notEqual(restoreStart, -1);
  const restore = runtime19.slice(restoreStart, runtime19.indexOf('\nfunction ', restoreStart + 1));
  assert.doesNotMatch(restore, /ensure.*cover|frozen.*frame|activation.*cover/i);
});

test('presentation state has no retired activation-mask dimension', () => {
  const arbiter = fs.readFileSync(path.join(ROOT, 'public', 'js', 'presentation-arbiter.js'), 'utf8');
  assert.doesNotMatch(arbiter, /ACTIVATION_VALUES|state\.activation|entry\.activation/);
});
