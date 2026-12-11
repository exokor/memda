'use strict';

// A mapped tag value must be spelled by the target build's code, as a string literal
// or as a template-literal prefix; a value only a test dir spells is not spelled by the product.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { literalCheck, presentIn, prefixTag } = require('../lib/migrate/literal-check');

function write(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

function buildTree(root) {
  write(path.join(root, 'lib/one.js'), "const source = 'memda-coding';\nconst other = \"memda-setup_turn_owner_backfill_at\";\n");
  write(path.join(root, 'lib/two.mjs'), 'const key = `memda_draft_${sessionId}`;\n');
  write(path.join(root, 'config/three.json'), '{ "tool": "memda_memory_status" }\n');
  write(path.join(root, 'lib/four.cjs'), 'const t = `memda-identity-rekey-v1`;\n');
  write(path.join(root, 'tests/only-here.test.js'), "const x = 'memda-only-in-tests';\n");
  write(path.join(root, 'node_modules/dep/index.js'), "const x = 'memda-in-node-modules';\n");
  write(path.join(root, 'lib/readme.md'), 'memda-not-scanned\n');
}

test('literalCheck finds literals, template prefixes and prefix tags', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-literal-'));
  try {
    buildTree(root);
    const { missing } = literalCheck({
      treeRoot: root,
      values: [
        'memda-coding',                     // single-quoted literal
        'memda-setup_turn_owner_backfill_at', // double-quoted literal
        'memda_memory_status',              // json literal
        'memda-identity-rekey-v1',          // backtick-quoted literal
        'memda_draft_<uuid>',               // template prefix, via the longest separator prefix
      ],
    });
    assert.deepEqual(missing, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a value only a test dir or node_modules spells is missing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-literal-missing-'));
  try {
    buildTree(root);
    const { missing } = literalCheck({
      treeRoot: root,
      values: ['memda-only-in-tests', 'memda-in-node-modules', 'memda-never-written', 'memda-not-scanned'],
    });
    assert.deepEqual(missing.sort(), ['memda-in-node-modules', 'memda-never-written', 'memda-not-scanned', 'memda-only-in-tests']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('presentIn / prefixTag helpers', () => {
  assert.equal(presentIn("x = 'memda-a'", 'memda-a'), true);
  assert.equal(presentIn('x = "memda-a"', 'memda-a'), true);
  assert.equal(presentIn('x = `memda-a`', 'memda-a'), true);
  assert.equal(presentIn('x = `memda-a${id}`', 'memda-a'), true);
  assert.equal(presentIn('x = walmemda-a', 'memda-a'), false);
  assert.equal(prefixTag('memda_draft_<uuid>'), 'memda_draft_');
  // The greedy fallback is only consulted when the full value is absent, so a value with an inner
  // separator never reaches it unless the code really does not spell the value.
  assert.equal(prefixTag('memda-setup_turn_owner_backfill_at'), 'memda-setup_turn_owner_backfill_');
  assert.equal(prefixTag('noSeparator'), '');
});
