'use strict';
// Regression: the HANDLERS object in pg-backend.js is built from section files
// (pg-backend/handlers-*.js, slices of one object literal). A duplicate key silently lets the
// later entry win at runtime, so a stale copy goes unnoticed (three dead duplicates were
// removed). This test parses the pre-split source with acorn and fails on any duplicate key.

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const acorn = require('acorn');

const { readVirtualSource } = require('../../../../tools/lib/a4-virtual');

const ENTRY = path.join(__dirname, '..', 'pg-backend.js');

function parse(src) {
  return acorn.parse(src, { ecmaVersion: 'latest', allowReturnOutsideFunction: true });
}

function propName(p) {
  return p.key.type === 'Identifier' ? p.key.name : String(p.key.value);
}

function visitObjects(node, fn) {
  if (!node || typeof node.type !== 'string') {
    if (Array.isArray(node)) node.forEach((n) => visitObjects(n, fn));
    return;
  }
  if (node.type === 'ObjectExpression') fn(node);
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (v && typeof v === 'object') visitObjects(v, fn);
  }
}

function dupes(keys) {
  const seen = new Set();
  const out = new Set();
  for (const k of keys) { if (seen.has(k)) out.add(k); seen.add(k); }
  return [...out];
}

test('pg-backend HANDLERS (and every other object literal in the file) has no duplicate keys', () => {
  // pg-backend.js is split into sections; the virtual text is the pre-split file.
  const ast = parse(readVirtualSource(ENTRY));
  let handlerKeys = null;
  let objects = 0;
  visitObjects(ast, (obj) => {
    objects += 1;
    const props = obj.properties.filter((p) => p.type === 'Property' && !p.computed);
    assert.deepStrictEqual(dupes(props.map(propName)), [], 'duplicate object keys');
    if (!handlerKeys || props.length > handlerKeys.length) handlerKeys = props;
  });
  assert.ok(objects > 100, `expected the full virtual source, parsed ${objects} object literals`);
  // The floor is a sanity check that the full HANDLERS set parsed, not an exact count: three
  // byte-identical duplicate keys were removed from the source (403 properties / 400 unique
  // before, 400 / 400 after -- no handler was lost), so the count a correct parse produces is
  // exactly 400, and the floor must admit it.
  assert.ok(handlerKeys.length >= 400, `expected the full HANDLERS set, got ${handlerKeys.length}`);
});
