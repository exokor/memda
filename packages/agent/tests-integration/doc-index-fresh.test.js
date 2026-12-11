'use strict';

// The checked-in packages/agent/docs/INDEX.html must be exactly what tools/generate-doc-index.js
// produces right now. Mirror of packages/ctm/tests/doc-index-fresh.test.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');

// the docs tree this asserts on is maintainer documentation; a tree that does not carry it
// (the public build keeps only its routed subset) skips instead of failing on the missing file.
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const generator = path.join(repoRoot, 'tools', 'generate-doc-index.js');
const docsDir = path.join(repoRoot, 'packages', 'agent', 'docs');
const indexFile = path.join(docsDir, 'INDEX.html');

test('docs/INDEX.html is byte-identical to a fresh regeneration', {
  skip: !fs.existsSync(indexFile) && 'packages/agent/docs/INDEX.html is not present in this tree',
}, () => {
  try {
    execFileSync(process.execPath, [generator, '--docs-dir', docsDir, '--check'], { encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    assert.fail(`docs/INDEX.html is stale: ${(error.stdout || '') + (error.stderr || '')}`);
  }
});
