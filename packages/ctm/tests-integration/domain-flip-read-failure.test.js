'use strict';

// Proof for the UNCONFIRMED hypothesis that a failed domain-flip settings read silently
// routes the session cascade delete (and every other core-domain WRITE) to the base file.
//
// Established structurally (db/parts/03-write-lock.js `_isDomainFlippedInSettings`,
// `getDomainDb`, lib/domain-db-paths.js `resolveDomainDbPath`):
//
//   flipped: true       -> <dir>/core.db        (the sibling that holds ctm_sessions post-flip)
//   flipped: undefined  -> <dir>/core.db        (splitEnabled alone still names the sibling)
//   flipped: false      -> <dir>/task-manager.db (the BASE file — the pre-flip / "read failed" answer)
//
// A fresh fixture data directory boots with `domain_routing_flip:core = "flipped"` in the base
// `settings` row and `ctm_sessions` ALREADY RENAMED OUT of the base file (to
// `_retired_split__ctm_sessions`) — so the ONLY answer that reaches the live table is `true`.
// The success path reads the marker and gets `true`; the (old) failure path caught the read error
// and returned `false`, which resolves `core` onto the base file. The two paths therefore name
// DIFFERENT files, which is what makes the hypothesis structurally possible — and what these tests
// pin, by injecting exactly the read failure lib/domain-split-migration.js's flip write can race
// (a fail-fast SQLITE_BUSY on the main thread's base handle; see db/init/01.js).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const SESSION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FLIP_MARKER_SQL = 'SELECT value FROM settings WHERE key = ?';

// --- fixtures ---------------------------------------------------------------

// Post-flip topology, as a real boot leaves it: base holds `settings` (with the flip marker) and
// the renamed-away `_retired_split__ctm_sessions`; core.db holds the live `ctm_sessions` +
// `agent_sessions`.
function buildFlippedTopology(dir) {
  const basePath = path.join(dir, 'task-manager.db');
  const corePath = path.join(dir, 'core.db');
  const base = new Database(basePath);
  try {
    base.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
    base.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
      .run('domain_routing_flip:core', JSON.stringify('flipped'));
    base.exec('CREATE TABLE _retired_split__ctm_sessions (id TEXT PRIMARY KEY, provider TEXT, title TEXT)');
  } finally { base.close(); }
  const core = new Database(corePath);
  try {
    core.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, provider TEXT, title TEXT)');
    core.exec('CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT, jsonl_path TEXT)');
  } finally { core.close(); }
  return { basePath, corePath };
}

// Pre-flip topology: no flip marker, `ctm_sessions` still live in the base file. This is the
// documented "genuinely absent settings" / not-yet-flipped state.
function buildPreFlipTopology(dir) {
  const basePath = path.join(dir, 'task-manager.db');
  const base = new Database(basePath);
  try {
    base.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
    base.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, provider TEXT, title TEXT)');
  } finally { base.close(); }
  return { basePath, corePath: path.join(dir, 'core.db') };
}

function mkTmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ctm-domain-flip-${tag}-`));
}

function readCtmSessionRow(dbPath, id) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare('SELECT id FROM ctm_sessions WHERE id = ?').get(id) || null;
  } finally { db.close(); }
}

// Boot the real db module against `dir` with the domain split on. Returns the module; the caller
// closes it in a finally. Every call drops the split-module cache so each test starts from a COLD
// `_domainFlipStickyCache` (the whole point of the failure cases below).
function loadDb(dir) {
  process.env.CTM_DB_DOMAIN_SPLIT = '1';
  process.env.CTM_DATA_DIR = dir;
  delete require.cache[require.resolve('../db')];
  const db = require('../db');
  db.connectDb(path.join(dir, 'task-manager.db'));
  return db;
}

function closeDb(db) {
  if (!db) return;
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: best-effort teardown */ }
}

// Fault-inject EXACTLY the flip-marker read `_isDomainFlippedInSettings` performs: the base handle
// it resolves through (`_baseResidentDb()` -> syncOutbox.getDb() on the main thread) throws the
// transient SQLITE_BUSY a saturated host produces, for that one statement only.
function withSettingsReadFailure(db, fn) {
  const handle = db.getDb();
  const realPrepare = handle.prepare;
  handle.prepare = function (sql, ...rest) {
    if (sql === FLIP_MARKER_SQL) {
      const err = new Error('SQLITE_BUSY: database is locked');
      err.code = 'SQLITE_BUSY';
      throw err;
    }
    return realPrepare.call(this, sql, ...rest);
  };
  try {
    return fn();
  } finally {
    handle.prepare = realPrepare;
  }
}

// --- the hypothesis, proven -------------------------------------------------

test('a failed flip-marker read must not silently resolve core onto the base file (cold cache)', () => {
  const dir = mkTmpDir('read-failure');
  const { basePath, corePath } = buildFlippedTopology(dir);
  const db = loadDb(dir);
  try {
    // Cold cache: nothing has been observed yet this process, and the marker read throws.
    let resolvedFile = null;
    let thrown = null;
    withSettingsReadFailure(db, () => {
      try { resolvedFile = path.resolve(db.getDomainDb('core').name); } catch (err) { thrown = err; }
    });

    // The defect: the old code returned the BASE handle here, silently re-routing every core write.
    assert.strictEqual(resolvedFile, null,
      `a failed flip-marker read silently resolved core onto ${resolvedFile} instead of failing loud`);
    assert.ok(thrown, 'a failed flip-marker read must fail loud, not return a base-file handle');
    assert.strictEqual(thrown.code, 'CTM_DOMAIN_FLIP_READ_FAILED',
      `expected the labelled flip-read failure, got: ${thrown.code || thrown.message}`);
    assert.notStrictEqual(resolvedFile, path.resolve(basePath));

    // Control: once the read works, core resolves to the sibling that actually holds ctm_sessions.
    assert.strictEqual(path.resolve(db.getDomainDb('core').name), path.resolve(corePath),
      'control: a successful flip read must route core to core.db');
  } finally {
    closeDb(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the cascade DELETE never silently no-ops on the base file when the flip read fails', () => {
  const dir = mkTmpDir('delete-noop');
  const { corePath } = buildFlippedTopology(dir);
  const seed = new Database(corePath);
  try {
    seed.prepare("INSERT INTO ctm_sessions (id, provider, title) VALUES (?, 'claude', 'domain-flip fixture')").run(SESSION_ID);
    seed.prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, jsonl_path) VALUES (?, ?, 'claude', '')").run(SESSION_ID, SESSION_ID);
  } finally { seed.close(); }

  const db = loadDb(dir);
  try {
    let thrown = null;
    withSettingsReadFailure(db, () => {
      try { db.deleteCtmSession(SESSION_ID); } catch (err) { thrown = err; }
    });
    // Before the fix this threw `no such table: ctm_sessions` from the BASE file (or, on a base
    // that still carried a stub, returned normally having deleted nothing) — never the labelled
    // flip-read failure. Either way the route answers without touching core.db.
    assert.ok(thrown, 'the cascade delete must not run against a file it could not resolve');
    assert.strictEqual(thrown.code, 'CTM_DOMAIN_FLIP_READ_FAILED',
      `expected the labelled flip-read failure, got: ${thrown.code || thrown.message}`);
    // The authoritative row is untouched — never deleted from the wrong file, never silently kept.
    assert.ok(readCtmSessionRow(corePath, SESSION_ID), 'core.db must still hold the row: the delete never ran');
  } finally {
    closeDb(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- the preferred "sticky" behaviour, guarded ------------------------------

test('once a flip has been OBSERVED, a later read failure reuses it (sticky) instead of re-routing', () => {
  const dir = mkTmpDir('sticky');
  const { corePath } = buildFlippedTopology(dir);
  const db = loadDb(dir);
  try {
    assert.strictEqual(db.isDomainFlipped('core'), true, 'the first successful read observes the flip');
    withSettingsReadFailure(db, () => {
      assert.strictEqual(db.isDomainFlipped('core'), true, 'a transient failure must reuse the observed flip');
      assert.strictEqual(path.resolve(db.getDomainDb('core').name), path.resolve(corePath),
        'the core handle must stay on core.db after a transient read failure');
    });
  } finally {
    closeDb(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- genuinely absent / unreadable settings stay unchanged ------------------

test('a genuinely absent flip marker still means "not flipped" (base stays authoritative)', () => {
  const dir = mkTmpDir('pre-flip');
  const { basePath } = buildPreFlipTopology(dir);
  const db = loadDb(dir);
  try {
    assert.strictEqual(db.isDomainFlipped('core'), false, 'no marker row -> not flipped');
    assert.strictEqual(path.resolve(db.getDomainDb('core').name), path.resolve(basePath),
      'pre-flip, core resolves to the base file');
  } finally {
    closeDb(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a handle with no `settings` table at all still reads "not flipped" (unchanged)', () => {
  const dir = mkTmpDir('no-settings');
  const { basePath } = buildFlippedTopology(dir);
  const db = loadDb(dir);
  try {
    // Simulate the unanchored domain-owner-worker case the old default covered: the handle the flip
    // check reads has no `settings` table, so the statement fails with "no such table".
    const handle = db.getDb();
    const realPrepare = handle.prepare;
    handle.prepare = function (sql, ...rest) {
      if (sql === FLIP_MARKER_SQL) {
        const err = new Error('no such table: settings');
        err.code = 'SQLITE_ERROR';
        throw err;
      }
      return realPrepare.call(this, sql, ...rest);
    };
    try {
      assert.strictEqual(db.isDomainFlipped('core'), false, 'an absent settings table is "not flipped here", not a failure');
      assert.strictEqual(path.resolve(db.getDomainDb('core').name), path.resolve(basePath),
        'settings-table absence keeps the documented base-file default');
    } finally {
      handle.prepare = realPrepare;
    }
  } finally {
    closeDb(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
