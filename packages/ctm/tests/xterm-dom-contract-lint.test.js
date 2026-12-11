'use strict';

// xterm-dom-contract-lint.js must fail on any occurrence of the dead
// '.xterm-viewport' scroll surface (retired by xterm 6's ScrollableElement,
// see terminal-scroll-native-first) and pass otherwise.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { lint } = require('../bin/xterm-dom-contract-lint');

function makeFixtureRoot(prefix) {
  const dir = path.join(os.tmpdir(), `${prefix}${process.pid}-${Date.now()}`);
  fs.mkdirSync(path.join(dir, 'public', 'css'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'public', 'js'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'public', 'js', 'vendor'), { recursive: true });
  return dir;
}

test('fails against a fixture containing xterm-viewport', () => {
  const root = makeFixtureRoot('xterm-dom-contract-lint-dirty-');
  fs.writeFileSync(
    path.join(root, 'public', 'js', 'bad.js'),
    "const vp = container.querySelector('.xterm-viewport');\n",
  );
  const result = lint({ projectRoot: root, publicDir: 'public' });
  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].file, 'public/js/bad.js');
  assert.equal(result.violations[0].line, 1);
  fs.rmSync(root, { recursive: true, force: true });
});

test('passes against a clean fixture and ignores vendor/', () => {
  const root = makeFixtureRoot('xterm-dom-contract-lint-clean-');
  fs.writeFileSync(
    path.join(root, 'public', 'js', 'good.js'),
    "const scrollable = container.querySelector('.xterm-scrollable-element');\n",
  );
  // A vendored copy referencing the retired class must not trip the lint.
  fs.writeFileSync(
    path.join(root, 'public', 'js', 'vendor', 'xterm.js'),
    "// legacy note: .xterm-viewport\n",
  );
  const result = lint({ projectRoot: root, publicDir: 'public' });
  assert.equal(result.ok, true);
  assert.equal(result.violations.length, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

test('allows the one xterm viewport presentation rule for the terminal theme', () => {
  const root = makeFixtureRoot('xterm-dom-contract-lint-presentation-');
  fs.writeFileSync(
    path.join(root, 'public', 'css', 'terminal.css'),
    '.term-container .xterm-viewport { background: var(--terminal-bg); }\n',
  );
  const result = lint({ projectRoot: root, publicDir: 'public' });
  assert.equal(result.ok, true);
  assert.equal(result.violations.length, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

test('rejects xterm viewport JavaScript and CSS rules outside the presentation exception', () => {
  const root = makeFixtureRoot('xterm-dom-contract-lint-invalid-exception-');
  fs.writeFileSync(
    path.join(root, 'public', 'js', 'bad.js'),
    "container.querySelector('.xterm-viewport').scrollTop = 0;\n",
  );
  fs.writeFileSync(
    path.join(root, 'public', 'css', 'bad.css'),
    '.term-container .xterm-viewport { background: var(--terminal-bg); overflow-y: auto; }\n'
      + '.term-container .xterm-viewport {\n  background: var(--terminal-bg);\n}\n',
  );
  const result = lint({ projectRoot: root, publicDir: 'public' });
  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 3);
  assert.deepEqual(
    result.violations.map(({ file, line }) => ({ file, line })),
    [
      { file: 'public/css/bad.css', line: 1 },
      { file: 'public/css/bad.css', line: 2 },
      { file: 'public/js/bad.js', line: 1 },
    ],
  );
  fs.rmSync(root, { recursive: true, force: true });
});
