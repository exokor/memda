'use strict';

// R3-8: production escape-hatch for missed owner routing. The auto-route safety
// net was removed and replaced with the explicit db-owner-client.js Proxy + a dev-only assert
// (CTM_ASSERT_NO_MAIN_WRITES). In production, a call site that imports `./db` directly (or a new
// action missing from DB_OWNER_MUTATION_ACTIONS) silently writes on main again with zero
// visibility.
//
// The detector lives in packages/shared/sqlite-write-lock.js, NOT as a wrapper around db.js's exports:
// db.js passes just the DB_OWNER_MUTATION_ACTIONS NAME set into installSqliteWriteLock, and
// withSqliteWriteLock recognizes an owner-routed action from its (already-computed, R3-5-cheap)
// caller-hint FUNCTION NAME. This deliberately does NOT wrap/replace db.js's own exports —
// tests/main-write-owner-migration.test.js asserts `db.setSetting === db.DB_OWNER_MUTATION_ACTIONS.setSetting`
// (reference equality), a pre-existing invariant a wrapping approach would break.
//
// This suite verifies db.js now emits a rate-limited `[main-write-escape] label=<fnName>
// caller=<...>` line whenever an owner-routed action runs on main thread AFTER enforcement is
// armed (the same signal server.js flips right after the owner worker takes over routing) — and
// stays SILENT before enforcement is armed (the expected boot fallback) and on repeat calls
// within the rate-limit window.
// See R3-8.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  getMainThreadWriteEscapeStats,
  setMainThreadWriteEnforcement,
  resetMainThreadWritePolicyForTests,
} = require('@memda/shared/sqlite-write-lock');
const tempDb = require('../tests/helpers/temp-db');

function freshDb(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  return require('../db');
}

function withCapturedWarnings(fn) {
  const lines = [];
  const original = console.warn;
  console.warn = (...args) => { lines.push(args.map(String).join(' ')); };
  try { fn(); } finally { console.warn = original; }
  return lines;
}

// The escape-hatch (R3-8) is the PRODUCTION counterpart to the pre-existing DEV-ONLY assert
// (CTM_ASSERT_NO_MAIN_WRITES, which THROWS instead of logging — see R3-5). `npm test`
// sets CTM_ASSERT_NO_MAIN_WRITES=1 for the whole suite, so arming enforcement here would trip
// that throw instead of exercising the observational log path this suite actually tests. Clear
// it for the duration of a test to simulate the production condition the escape-hatch targets:
// enforcement armed (owner routing live), dev-assert NOT armed.
function withoutMainWriteAssertEnv(fn) {
  const previous = process.env.CTM_ASSERT_NO_MAIN_WRITES;
  delete process.env.CTM_ASSERT_NO_MAIN_WRITES;
  try { return fn(); }
  finally { if (previous !== undefined) process.env.CTM_ASSERT_NO_MAIN_WRITES = previous; }
}

test('R3-8: an owner-routed action running on main AFTER enforcement is armed logs [main-write-escape] once, naming the action', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-escape-hatch-1-'));
  let db = null;
  try {
    db = freshDb(dir);
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    resetMainThreadWritePolicyForTests();
    setMainThreadWriteEnforcement(true);

    const lines = withoutMainWriteAssertEnv(() => withCapturedWarnings(() => {
      db.setSetting('r3-8-key', 'value-1');
      db.setSetting('r3-8-key', 'value-2'); // same (action, caller) -> rate-limited, no 2nd line
    }));

    const escapeLines = lines.filter((l) => l.startsWith('[main-write-escape]'));
    assert.equal(escapeLines.length, 1, 'first main-thread call logs once; the repeat is rate-limited');
    // The caller hint identifies setSetting's OWN call site (the immediate caller of the SQL
    // write, per the R3-5 stack walk) — this is what lets the detector recognize the action by
    // NAME without any wrapping.
    assert.match(escapeLines[0], /^\[main-write-escape\] label=setSetting caller=setSetting@14-record-sync\.js:\d+$/);
    const stats = getMainThreadWriteEscapeStats();
    assert.equal(stats.count, 2, 'counter includes every escaped write, not only rate-limited log lines');
    assert.equal(stats.top[0].label, 'setSetting');
    assert.equal(stats.top[0].count, 2);
    // The underlying write must still have happened — this is observational only, never a block.
    assert.equal(db.getSetting('r3-8-key'), 'value-2');
  } finally {
    resetMainThreadWritePolicyForTests();
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    delete process.env.CTM_DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('escape mode can be explicitly gated to throw without changing the burn-in default', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-escape-hatch-throw-'));
  const previous = process.env.CTM_MAIN_WRITE_ESCAPE_MODE;
  let db = null;
  try {
    process.env.CTM_MAIN_WRITE_ESCAPE_MODE = 'throw';
    db = freshDb(dir);
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    resetMainThreadWritePolicyForTests();
    setMainThreadWriteEnforcement(true);
    assert.throws(
      () => withoutMainWriteAssertEnv(() => db.setSetting('escape-throw-key', 'value')),
      (error) => error?.code === 'CTM_MAIN_WRITE_ESCAPE' && /setSetting/.test(error.message),
    );
  } finally {
    resetMainThreadWritePolicyForTests();
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (previous == null) delete process.env.CTM_MAIN_WRITE_ESCAPE_MODE;
    else process.env.CTM_MAIN_WRITE_ESCAPE_MODE = previous;
    delete process.env.CTM_DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-8: the SAME action runs silently before enforcement is armed (expected boot fallback)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-escape-hatch-2-'));
  let db = null;
  try {
    db = freshDb(dir);
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    resetMainThreadWritePolicyForTests(); // enforcement OFF (the default / pre-boot-arm state)

    const lines = withCapturedWarnings(() => {
      db.setSetting('r3-8-key', 'value-1');
    });

    assert.equal(lines.filter((l) => l.startsWith('[main-write-escape]')).length, 0,
      'no escape log before enforcement is armed — this is the expected boot-time fallback path');
  } finally {
    resetMainThreadWritePolicyForTests();
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    delete process.env.CTM_DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-8: a non-owner-routed write (label not in DB_OWNER_MUTATION_ACTIONS) never logs an escape, even with enforcement armed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-escape-hatch-3-'));
  let db = null;
  try {
    db = freshDb(dir);
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    resetMainThreadWritePolicyForTests();
    setMainThreadWriteEnforcement(true);

    // A raw SQL write with no named db.js function on the call stack at all — its caller hint
    // is this test file, which is certainly not a DB_OWNER_MUTATION_ACTIONS name. Reliably
    // exercises withSqliteWriteLock (unlike calling a db.js helper whose write is conditional).
    const lines = withoutMainWriteAssertEnv(() => withCapturedWarnings(() => {
      db.getDb().prepare('CREATE TABLE IF NOT EXISTS r3_8_probe (id INTEGER)').run();
    }));

    assert.equal(lines.filter((l) => l.startsWith('[main-write-escape]')).length, 0,
      'a write from a function not in DB_OWNER_MUTATION_ACTIONS must never be flagged as an escape');
  } finally {
    resetMainThreadWritePolicyForTests();
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    delete process.env.CTM_DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-8: db.setSetting stays reference-identical to DB_OWNER_MUTATION_ACTIONS.setSetting (no export wrapping)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-escape-hatch-4-'));
  let db = null;
  try {
    db = freshDb(dir);
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    // This is the invariant tests/main-write-owner-migration.test.js locks in: the escape-hatch
    // must not replace db.js's exports (that's what motivated moving the detector into
    // packages/shared/sqlite-write-lock.js instead of wrapping module.exports).
    assert.equal(db.setSetting, db.DB_OWNER_MUTATION_ACTIONS.setSetting);
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    delete process.env.CTM_DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
