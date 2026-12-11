'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

test('CTM server and prompt APIs do not import Memda internals directly', () => {
  const files = [
    path.join(ROOT, 'server.js'),
    path.join(ROOT, 'api-prompts.js'),
  ];
  const forbidden = [
    /require\([^)]*['"][^'"]*\.\.\/packages\/agent\//,
    /require\([^)]*['"][^'"]*packages\/agent\/brain/,
    /require\([^)]*['"][^'"]*packages\/agent\/chat/,
    /require\([^)]*['"][^'"]*packages\/agent\/embeddings/,
  ];

  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    for (const pattern of forbidden) {
      assert.equal(pattern.test(source), false, `${path.basename(file)} contains forbidden Memda import: ${pattern}`);
    }
  }
});
