'use strict';

// _mainWriteCallerHint used to capture+format a full `new Error().stack` string on EVERY
// main-thread SQLite write (packages/shared/sqlite-write-lock.js withSqliteWriteLock), even when nothing
// consumes it. This suite verifies:
//  1. A write-lock instance with no onEvent/inventory/assert-mode wired up skips the capture
//     entirely (zero Error.captureStackTrace calls) — the genuine "lazy" win for those callers.
//  2. An inventoried instance (db.js's shape: mainWriteLogger set) still produces the EXACT same
//     `[main-write] label=... caller=...` line format and once-per-(label,caller) semantics.
//  3. The cheaper CallSite-based capture still resolves to this test file + a plausible line
//     number, proving output parity with the old regex-based implementation.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createSqliteWriteLock,
  resetMainThreadWritePolicyForTests,
  closeSqliteWriteLocksForTests,
} = require('@memda/shared/sqlite-write-lock');

// The lock is a kernel-backed BEGIN EXCLUSIVE on <lockPath>.mutex, so every
// createSqliteWriteLock() must be handed a Database constructor and the process-wide handles are
// released at the end of the file.
const Database = require('better-sqlite3');

after(() => closeSqliteWriteLocksForTests());

test('a write-lock instance with no onEvent/inventory/assert-mode never captures a stack trace', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-lazy-hint-'));
  const lockPath = path.join(dir, 'test.db.write-lock');
  // The lock now opens a real SQLite handle, and better-sqlite3 resolves its native addon
  // LAZILY on the first `new Database` through bindings' getFileName() — a stack walk that itself
  // calls Error.captureStackTrace. A JS wrapper around captureStackTrace becomes bindings'
  // "invoking file", so getRoot() walks to the repository root and the addon is declared
  // missing. Warm the addon BEFORE the spy goes in so this test measures the lock's captures.
  new Database(':memory:').close();
  const originalCapture = Error.captureStackTrace;
  let captures = 0;
  Error.captureStackTrace = function spiedCapture(...args) {
    captures += 1;
    return originalCapture.apply(Error, args);
  };
  try {
    // No onEvent, no mainWriteLogger/mainWriteInventory, CTM_ASSERT_NO_MAIN_WRITES unset —
    // nothing in withSqliteWriteLock will ever read the caller hint.
    // Production options -- timeoutMs 0 arms no timer (this fresh dir is uncontended), so the
    // test never shrinks a production deadline to make its verdict.
    const lock = createSqliteWriteLock(lockPath, { Database });
    assert.equal(lock(() => 'ok', 'statement'), 'ok');
    assert.equal(lock(() => 'ok', 'statement'), 'ok');
  } finally {
    Error.captureStackTrace = originalCapture;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(captures, 0, 'no consumer is wired up, so the caller hint must never be captured');
});

test('an inventoried instance still captures the hint and logs once per label+caller with the same format', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-lazy-hint-2-'));
  const lockPath = path.join(dir, 'test.db.write-lock');
  const lines = [];
  const lock = createSqliteWriteLock(lockPath, {
    Database,
    mainWriteLogger: (line) => lines.push(String(line)),
  });
  function inventoryCaller() {
    return lock(() => 'ok', 'statement');
  }
  try {
    assert.equal(inventoryCaller(), 'ok');
    assert.equal(inventoryCaller(), 'ok');
    assert.equal(lines.length, 1, 'same label+caller is still reported once');
    assert.match(lines[0], /^\[main-write\] label=statement caller=.*main-write-caller-hint-lazy\.test\.js:\d+ heldMs=\d+(?:\.\d+)? contended=false$/);
  } finally {
    resetMainThreadWritePolicyForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Error.stackTraceLimit and Error.prepareStackTrace are restored after a caller-hint capture', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-lazy-hint-3-'));
  const lockPath = path.join(dir, 'test.db.write-lock');
  const originalLimit = Error.stackTraceLimit;
  const originalPrepare = Error.prepareStackTrace;
  const lines = [];
  const lock = createSqliteWriteLock(lockPath, { Database, mainWriteLogger: (line) => lines.push(line) });
  try {
    lock(() => 'ok', 'statement');
    assert.equal(Error.stackTraceLimit, originalLimit, 'global stackTraceLimit must be restored');
    assert.equal(Error.prepareStackTrace, originalPrepare, 'global prepareStackTrace must be restored');
  } finally {
    resetMainThreadWritePolicyForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The main-db-census tripwire is DEFAULT-ON (_shouldArm: `CTM_MAIN_DB_TRIPWIRE !== '0'`), so on the
// primary every statement runs through its timing wrapper. That wrapper's frame sits between the
// real caller and SQLite, so the caller hint named IT — every [sqlite-write-lock] warning on the
// live primary read a shim frame (`caller=Object.run@main-db-census.js:135`), masking the code that
// actually held the lock, including long holds. A diagnostic that blinds another diagnostic is worse than
// none: it looks like an answer.
test('the caller hint skips instrumentation shims and names the REAL lock holder', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-write-lock-census-hint-'));
  const lockPath = path.join(dir, 'test.db.write-lock');
  // A stand-in for lib/main-db-census.js: a transparent timing wrapper the write goes THROUGH.
  // Named exactly like the real one, because the hint filters by filename.
  // It must call the lock ITSELF, so its frame lands directly between the real caller and the lock
  // — which is what the census does (it wraps the STATEMENT, so caller -> census.timed() -> the
  // lock-wrapped stmt.run). A shim that merely invokes a callback defined in the test file would
  // leave the test file's own frame on top and the assertion would pass either way.
  const shimPath = path.join(dir, 'main-db-census.js');
  fs.writeFileSync(shimPath, 'module.exports.run = function run(lock, fn) { return lock(fn, \'statement\'); };\n');
  const censusShim = require(shimPath);

  const lines = [];
  const lock = createSqliteWriteLock(lockPath, { Database, mainWriteLogger: (line) => lines.push(line) });
  try {
    // The write is issued from THIS file, but goes THROUGH the census shim's frame to reach the lock.
    censusShim.run(lock, () => 'ok');

    assert.equal(lines.length, 1, 'the write is inventoried once');
    assert.doesNotMatch(
      lines[0], /main-db-census\.js/,
      'the census timing wrapper is not a caller — naming it hides whoever really took the lock',
    );
    assert.match(
      lines[0], /caller=.*main-write-caller-hint-lazy\.test\.js:\d+/,
      'the hint must resolve PAST the shim to the real call site',
    );
  } finally {
    resetMainThreadWritePolicyForTests();
    delete require.cache[shimPath];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
