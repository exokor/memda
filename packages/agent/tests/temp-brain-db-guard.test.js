'use strict';
// @test-inputs: ./helpers/temp-brain-db.js

// A Memda test run raw from a CTM shell once adopted the inherited live MEMDA_DATA_DIR and
// deleted the production brain before re-seeding it. tests/helpers/temp-brain-db.js now refuses any
// data dir inside the real ~/.memda, both in cloneDb() and for tests that delete brain files first.
// These cases only resolve paths; nothing under ~/.memda is created, read or written.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { assertDisposableDataDir, cloneDb } = require('./helpers/temp-brain-db');

const REAL_MEMDA = path.join(os.userInfo().homedir, '.memda');

test('a data dir inside the real ~/.memda is refused, including live-data and ~/.memda itself', () => {
  for (const dir of [REAL_MEMDA, path.join(REAL_MEMDA, 'live-data'), path.join(REAL_MEMDA, 'data'), path.join(REAL_MEMDA, 'live-data', 'nested')]) {
    assert.throws(() => assertDisposableDataDir(dir), /live Memda data/, dir);
  }
});

test('a temp dir and a look-alike sibling of ~/.memda are allowed and returned unchanged', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-guard-'));
  try {
    assert.equal(assertDisposableDataDir(tmp), tmp);
    const sibling = `${REAL_MEMDA}-other`;
    assert.equal(assertDisposableDataDir(sibling), sibling);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cloneDb refuses a live data dir before touching the target', () => {
  assert.throws(() => cloneDb(path.join(REAL_MEMDA, 'live-data'), { name: 'never-written.db' }), /live Memda data/);
});

// Beyond the real-home check, the helper also refuses ANY
// directory the primary marked as live (`.memda-live-data`), wherever it is configured.
test('a marked live data dir outside ~/.memda is refused with MEMDA_LIVE_DATA_PROTECTED', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-guard-marked-'));
  const live = path.join(root, 'live');
  fs.mkdirSync(live);
  fs.writeFileSync(path.join(live, '.memda-live-data'), '{}\n');
  try {
    assert.throws(() => assertDisposableDataDir(live), (error) => error.code === 'MEMDA_LIVE_DATA_PROTECTED');
    assert.throws(() => cloneDb(live, { name: 'never-written.db' }), (error) => error.code === 'MEMDA_LIVE_DATA_PROTECTED');
    assert.equal(fs.existsSync(path.join(live, 'never-written.db')), false);
  } finally {
    fs.unlinkSync(path.join(live, '.memda-live-data'));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
