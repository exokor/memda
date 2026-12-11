'use strict';

// Follow-up to the flag-read prefix census: lint/flag-read.config.json's
// prefixes were ["CTM", "MEMDA"] — "MEMDA" never matches "MEMDA_*" (fifth character), so the
// flag-read ratchet silently ignored the whole MEMDA_* family (MEMDA_DATA_DIR,
// MEMDA_PROCESS_ROLE, MEMDA_DB_PG_*, …). Red-first: this fails on the old prefix list.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lint', 'flag-read.config.json'), 'utf8'));

test('flag-read prefixes cover every env-name family memda reads (CTM, MEMDA, MEMDA)', () => {
  for (const family of ['CTM', 'MEMDA', 'MEMDA']) {
    assert.ok(config.prefixes.includes(family), `prefix ${family} missing — the ratchet would ignore ${family}_* raw reads`);
  }
});

test('a MEMDA_* name is matched by the configured prefixes the way the lint matches (name.startsWith(prefix))', () => {
  const name = 'MEMDA_DATA_DIR';
  assert.ok(config.prefixes.some((p) => name.startsWith(p)), `${name} is not covered by prefixes ${JSON.stringify(config.prefixes)}`);
});
