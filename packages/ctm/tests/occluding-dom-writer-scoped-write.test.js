'use strict';

// Scoped writer (`--write-baseline --only <rel>[,<rel>]`) for bin/occluding-dom-writer-lint.js.
//
// The unscoped writer rebuilds the baseline `files` table from the CURRENT scan, so it drops
// any row the current scan no longer produces (a file that was renamed/deleted, or whose
// writer sites moved into an excluded/relocated cohort). The scoped writer touches only the
// named rows and preserves every other row, the key order, and the `relocations` metadata, so
// a single intended site delta can be recorded without collateral loss. No in-tree writes —
// every fixture is a mkdtemp tree.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { run } = require('../bin/occluding-dom-writer-lint');

const CONFIG = {
  baselinePath: 'baseline.json',
  roots: ['public/index.html', 'public/js'],
  exclude: ['public/js/presentation-arbiter.js'],
  writeVerbs: ['show', 'render'],
  coverNouns: ['Banner', 'Overlay', 'Modal', 'Backstop'],
};

function tmpTree(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'occluding-scoped-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'lint'), { recursive: true });
  // config.roots lists public/index.html, so collectFiles() realpaths it -- it must exist.
  if (!('public/index.html' in files)) files = { ...files, 'public/index.html': '<script></script>' };
  for (const [name, source] of Object.entries(files)) {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source);
  }
  const configPath = path.join(root, 'lint', 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(CONFIG));
  return { root, configPath, baselinePath: path.join(root, 'lint', 'baseline.json') };
}

function writeBaseline(baselinePath, document) {
  fs.writeFileSync(baselinePath, JSON.stringify(document, null, 2) + '\n');
}

function display(document) {
  return JSON.stringify(document, null, 2) + '\n';
}

test('scoped write adds the one entry and leaves stale rows and relocations byte-for-byte', (t) => {
  const { root, configPath, baselinePath } = tmpTree(t, {
    'public/index.html': '<script>function showBanner() {}</script>',
    'public/js/a.js': 'function showBanner() {}\n',
    'public/js/core/vendor.js': 'function showBackstop() {}\n',
  });
  const relocations = [
    { source: 'public/index.html', destinations: ['public/js/index'], ceilings: { count: 55 } },
  ];
  // `gone.js` no longer exists on disk -- a stale row the unscoped writer would drop.
  const baseline = {
    files: { 'public/index.html': 55, 'public/js/a.js': 1, 'public/js/gone.js': 5 },
    relocations,
  };
  writeBaseline(baselinePath, baseline);

  const result = run({ projectRoot: root, configPath, writeBaseline: true, only: ['public/js/core/vendor.js'] });
  assert.equal(result.ok, true);

  const expected = {
    files: {
      'public/index.html': 55,
      'public/js/a.js': 1,
      'public/js/core/vendor.js': 1,
      'public/js/gone.js': 5,
    },
    relocations,
  };
  assert.equal(fs.readFileSync(baselinePath, 'utf8'), display(expected));
  // The relocations metadata and the stale row survive verbatim (deep-equal on the whole doc).
  assert.deepEqual(JSON.parse(fs.readFileSync(baselinePath, 'utf8')), expected);
});

test('scoped write never raises a ceiling above the measured count', (t) => {
  const { root, configPath, baselinePath } = tmpTree(t, {
    'public/js/a.js': 'function showBanner() {}\nfunction showOverlay() {}\n',
  });
  writeBaseline(baselinePath, { files: { 'public/js/a.js': 1 } });

  const result = run({ projectRoot: root, configPath, writeBaseline: true, only: ['public/js/a.js'] });
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(baselinePath, 'utf8')).files, { 'public/js/a.js': 1 });

  // The lint (no --write-baseline) still reports the standing overage.
  const lint = run({ projectRoot: root, configPath });
  assert.equal(lint.ok, false);
  assert.match(lint.output, /public\/js\/a\.js: found 2, ceiling 1/);
});

test('scoped write lowers a ceiling to the measured count', (t) => {
  const { root, configPath, baselinePath } = tmpTree(t, {
    'public/js/a.js': 'function showBanner() {}\n',
  });
  writeBaseline(baselinePath, { files: { 'public/js/a.js': 3, 'public/js/other.js': 4 } });

  run({ projectRoot: root, configPath, writeBaseline: true, only: ['public/js/a.js'] });
  assert.deepEqual(
    JSON.parse(fs.readFileSync(baselinePath, 'utf8')).files,
    { 'public/js/a.js': 1, 'public/js/other.js': 4 },
  );
});

test('scoped write never adds a row for a lintable file with 0 sites', (t) => {
  const { root, configPath, baselinePath } = tmpTree(t, {
    'public/js/a.js': 'function showBanner() {}\n',
    'public/js/quiet.js': 'module.exports = {};\n',
  });
  writeBaseline(baselinePath, { files: { 'public/js/a.js': 1 } });

  run({ projectRoot: root, configPath, writeBaseline: true, only: ['public/js/quiet.js,public/js/a.js'] });
  assert.deepEqual(JSON.parse(fs.readFileSync(baselinePath, 'utf8')).files, { 'public/js/a.js': 1 });
});

test('scoped write refuses an --only path that is not a lintable file', (t) => {
  const { root, configPath, baselinePath } = tmpTree(t, {
    'public/js/a.js': 'function showBanner() {}\n',
    'public/js/presentation-arbiter.js': 'function showCover() {}\n',
  });
  writeBaseline(baselinePath, { files: { 'public/js/a.js': 1 } });

  assert.throws(
    () => run({ projectRoot: root, configPath, writeBaseline: true, only: ['public/js/nope.js'] }),
    /not a lintable file: public\/js\/nope\.js/,
  );
  // The excluded arbiter is not lintable either.
  assert.throws(
    () => run({ projectRoot: root, configPath, writeBaseline: true, only: ['public/js/presentation-arbiter.js'] }),
    /not a lintable file/,
  );
  // Refusal must not have touched the baseline.
  assert.deepEqual(JSON.parse(fs.readFileSync(baselinePath, 'utf8')).files, { 'public/js/a.js': 1 });
});

test('--only is refused outside --write-baseline, and never combined with the expansion/relocation writers', (t) => {
  const { root, configPath, baselinePath } = tmpTree(t, {
    'public/js/a.js': 'function showBanner() {}\n',
  });
  writeBaseline(baselinePath, { files: { 'public/js/a.js': 1 } });

  assert.throws(
    () => run({ projectRoot: root, configPath, only: ['public/js/a.js'] }),
    /--only requires --write-baseline/,
  );
  assert.throws(
    () => run({ projectRoot: root, configPath, writeBaseline: true, expandBaseline: true, only: ['public/js/a.js'] }),
    /--only cannot be combined/,
  );
  assert.throws(
    () => run({ projectRoot: root, configPath, writeBaseline: true, relocateBaseline: 'public/js/a.js=public/js/b', only: ['public/js/a.js'] }),
    /--only cannot be combined/,
  );
  // None of the refusals wrote the baseline.
  assert.deepEqual(JSON.parse(fs.readFileSync(baselinePath, 'utf8')).files, { 'public/js/a.js': 1 });
});

test('unscoped --write-baseline behaviour is unchanged (rebuilds from the scan, drops relocations)', (t) => {
  const { root, configPath, baselinePath } = tmpTree(t, {
    'public/js/a.js': 'function showBanner() {}\n',
    'public/js/core/vendor.js': 'function showBackstop() {}\n',
  });
  writeBaseline(baselinePath, {
    files: { 'public/js/a.js': 9, 'public/js/gone.js': 5 },
    relocations: [{ source: 'public/index.html', destinations: ['public/js/index'], ceilings: { count: 55 } }],
  });

  run({ projectRoot: root, configPath, writeBaseline: true });
  assert.equal(
    fs.readFileSync(baselinePath, 'utf8'),
    display({ files: { 'public/js/a.js': 1, 'public/js/core/vendor.js': 1 } }),
  );
});
