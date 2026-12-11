'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { findViolations } = require('../tools/internal-boundary-lint');

function world(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'internal-boundary-'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  return root;
}

test('the repository has no core -> internal/ require', () => {
  assert.deepEqual(findViolations(path.join(__dirname, '..')), []);
});

test('flags relative requires, imports and the package name; ignores internal/ itself', () => {
  // Specifiers are assembled at runtime so this file itself never matches the lint.
  const req = (spec) => `${'req'}uire('${spec}');\n`;
  const root = world({
    'internal/package.json': JSON.stringify({ name: '@acme/memda-internal' }),
    'internal/index.js': req('../packages/shared/plugin-host'),
    'packages/agent/a.js': `const x = ${req('../../' + 'internal/src/x')}`,
    'packages/shared/b.mjs': `${'im'}port y from '../../${'internal'}/index.js';\n`,
    'packages/ctm/c.js': req('@acme/memda-' + 'internal'),
    'packages/agent/ok.js': req('./internal-thing') + req('node:internal/foo'),
  });
  try {
    assert.deepEqual(findViolations(root).sort(), [
      'packages/agent/a.js:1: ../../internal/src/x',
      'packages/ctm/c.js:1: @acme/memda-internal',
      'packages/shared/b.mjs:1: ../../internal/index.js',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
