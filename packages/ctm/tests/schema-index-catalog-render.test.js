'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { renderCatalog } = require('../bin/regenerate-schema-indexes');

test('schema index catalog rendering is deterministic and preserves its generated boundary', () => {
  const source = "'use strict';\n\nconst REQUIRED_INDEXES = [\n  { old: true },\n];\n\nmodule.exports = { REQUIRED_INDEXES };\n";
  const rows = [
    { name: 'idx_z', table: 'z', sql: 'CREATE INDEX idx_z ON z(value)' },
    { name: 'idx_a', table: 'a', sql: 'CREATE INDEX idx_a ON a(value)' },
  ];
  const rendered = renderCatalog(source, rows);
  assert.ok(rendered.indexOf('idx_a') < rendered.indexOf('idx_z'));
  assert.match(rendered, /module\.exports = \{ REQUIRED_INDEXES \};/);
  assert.equal(renderCatalog(rendered, rows), rendered);
});
