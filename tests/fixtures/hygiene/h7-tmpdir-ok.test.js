'use strict';
// LINT FIXTURE for tools/test-hygiene-lint.js -- NOT a real test.
// Must NOT fail H-7: the write target is derived from os.tmpdir(), the
// sanctioned pattern, not an in-tree path.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

test('h7 exempt fixture', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h7-fixture-'));
  fs.writeFileSync(path.join(dir, 'scratch.json'), '{}');
});
