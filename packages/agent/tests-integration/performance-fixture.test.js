'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createPerformanceFixture } = require('../lib/performance-fixture');

test('performance fixture uses an online backup and records shape without source paths', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'memda-perf-fixture-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const sourcePath = path.join(root, 'source.db');
  const source = new Database(sourcePath);
  source.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, content TEXT, category TEXT)');
  source.prepare('INSERT INTO notes (content, category) VALUES (?, ?)').run('private fixture text', 'test');
  source.close();

  const result = await createPerformanceFixture({
    sourceDbPath: sourcePath,
    targetDir: path.join(root, 'fixture'),
    scrub: true,
  });
  const fixture = new Database(result.targetDbPath, { readonly: true });
  try {
    assert.equal(fixture.prepare('SELECT count(*) AS count FROM notes').get().count, 1);
    assert.match(fixture.prepare('SELECT content FROM notes').get().content, /^\[scrubbed:/);
  } finally {
    fixture.close();
  }
  assert.equal(result.manifest.row_counts.notes, 1);
  assert.equal(result.manifest.scrubbed, true);
  assert.equal(JSON.stringify(result.manifest).includes(root), false);
});
