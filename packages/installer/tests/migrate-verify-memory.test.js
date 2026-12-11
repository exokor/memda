'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The verifier's memory follows the mismatches, never the table: a table under the "small" row limit
// can still be many GB per side, and the verifier must not collect both sides of it in full. Here a
// child with a 64 MB heap verifies a table of ~120 MB per side (equal after migration): it must finish,
// and still name a changed row.
// SYNTHETIC only, under os.tmpdir().

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { tmpDir } = require('./helpers');

const ROWS = 400;
const PAYLOAD = 300 * 1024; // ~120 MB per side: far above the child's 64 MB heap

function build(file, change = null) {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE history (id INTEGER PRIMARY KEY, body TEXT)');
  const insert = db.prepare('INSERT INTO history (id, body) VALUES (?, ?)');
  db.exec('BEGIN');
  for (let i = 1; i <= ROWS; i += 1) insert.run(i, `${i === change ? 'changed' : 'row'}-${i}-`.padEnd(PAYLOAD, 'x'));
  db.exec('COMMIT');
  db.close();
}

const CHILD = `
const { verifyDb } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'migrate', 'verify'))});
const { LEGACY, CURRENT } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'brand'))});
const [src, dst] = process.argv.slice(1);
const classes = { schema: 1, dbs: { 'big.db': { tables: { history: { id: 'plain', body: 'plain' } } } } };
const r = verifyDb({ srcPath: src, dstPath: dst, dbFile: 'big.db', classes, brand: { legacy: LEGACY, current: CURRENT }, fromHome: '/h/a', toHome: '/h/a' });
process.stdout.write(JSON.stringify({ ok: r.ok, mismatches: r.mismatches.map((m) => [m.table, m.kind, m.column]) }));
`;

function verifyInSmallHeap(src, dst) {
  const res = spawnSync(process.execPath, ['--max-old-space-size=64', '-e', CHILD, src, dst], { encoding: 'utf8', timeout: 120000 });
  assert.equal(res.status, 0, `the verifier must finish in a 64 MB heap: ${(res.stderr || '').split('\n').filter((l) => /heap|FATAL|Error/.test(l)).slice(0, 3).join(' | ')}`);
  return JSON.parse(res.stdout);
}

test('a small-by-rows, large-by-bytes table verifies in a 64 MB heap, and a changed row is still named', { timeout: 300000 }, (t) => {
  const dir = tmpDir(t, 'verify-memory-');
  assert.equal(path.dirname(dir), os.tmpdir(), 'under os.tmpdir()');
  const src = path.join(dir, 'src.db');
  const same = path.join(dir, 'same.db');
  const changed = path.join(dir, 'changed.db');
  build(src);
  build(same);
  build(changed, 7);
  assert.ok(fs.statSync(src).size > 100 * 1024 * 1024, 'the table is larger than the child heap');

  assert.deepEqual(verifyInSmallHeap(src, same), { ok: true, mismatches: [] });
  const diff = verifyInSmallHeap(src, changed);
  assert.equal(diff.ok, false);
  assert.deepEqual(diff.mismatches, [['history', 'value', 'body']], 'the one changed row is reported by its column');
});
