'use strict';
// @test-inputs: ../workers/db-owner-worker/parts/02-run-op.js ../lib/tombstone-orphan-reconciler.js ../lib/db-owner-op-registry.js ../server/parts/60-run-boot.js

// The `delete-session-tombstone-reconcile` coop job ran `sweepTombstoneOrphans` synchronously on
// the MAIN thread (server/parts/60-run-boot.js), where one cold DISTINCT page blocked the loop 560 ms
// in the live profile — lib/tombstone-orphan-reconciler.js:289 is a single synchronous statement no
// deadline can interrupt, so the fix is the thread, not a smaller page. The tick is now ONE db-owner
// worker op and the main thread only dispatches it, carrying the keyset cursors as plain JSON.
//
//   The op returns exactly {scanned, deleted, hasMore, cursors}; the returned cursors survive a
//           JSON round trip and RESUMING from them continues the sweep (two ticks: a full page of 2,
//           then the last row), and a third tick is a no-op
//   The op takes all THREE domain handles (core/firehose/telemetry), so the sweep still reads
//           live identity from core and deletes in both the firehose and the telemetry file
//   The main-thread STEP contains no `getDomainDb` call and no direct sweep call — it
//           dispatches the op instead
//   The op is declared in the registry with a budget contract and dispatches on the low lane
//           (its case lives in workers/db-owner-worker/parts/02-run-op.js, which the registry's own
//           case/declaration parity test in tests/db-owner-op-registry.test.js already walks)
//
// Tier: unit. Synthetic 3-file fixture (core/firehose/telemetry) built with better-sqlite3 under
// os.tmpdir() — never db.initDb(), never the real data dir (project CLAUDE.md hard rule), never a
// subprocess. The op is driven in-process with S.db's getDomainDb bound to those handles, exactly the
// way tests/recent-scan-orphan-rename.test.js drives a real worker op.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const S = require('../workers/db-owner-worker/state');
const { _runOp } = require('../workers/db-owner-worker/parts/02-run-op');
const { getDbOwnerOpDeclaration, assertDbOwnerOpDispatch } = require('../lib/db-owner-op-registry');
const { DEFAULT_GRACE_MS } = require('../lib/tombstone-orphan-reconciler');
const { CTM_SESSION_TOMBSTONES_TABLE } = require('../lib/delete-ctm-session-saga');

const tmpDirs = [];
function mkTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort scratch cleanup */ }
  }
});

function openHandle(dbPath) {
  const d = new Database(dbPath);
  d.pragma('journal_mode = WAL');
  return d;
}

function buildCore(d) {
  d.exec(`
    CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT DEFAULT '');
    CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT);
    CREATE TABLE ${CTM_SESSION_TOMBSTONES_TABLE} (
      ctm_session_id TEXT PRIMARY KEY,
      source_ids TEXT NOT NULL DEFAULT '[]',
      deleted_at INTEGER NOT NULL
    );
  `);
}
function buildFirehose(d) {
  // One real swept table (FIREHOSE_SOURCE_TABLES' first entry); every other firehose/telemetry table
  // the plan names is deliberately absent, which is the production shape on a fresh box and exercises
  // the reconciler's own _tableExists skip.
  d.exec("CREATE TABLE session_message_rows (ctm_session_id TEXT NOT NULL, text TEXT NOT NULL DEFAULT '')");
}
function buildTelemetry(d) {
  d.exec("CREATE TABLE session_analyses (ctm_session_id TEXT NOT NULL, body TEXT NOT NULL DEFAULT '')");
}

// The op's db surface, exactly as the CORE worker's `S.db` (db.js) answers it: getDomainDb(name)
// returns that domain's handle. `seen` records every domain the op asked for.
function makeFixture() {
  const dir = mkTmpDir('ctm-tombstone-op-');
  const core = openHandle(path.join(dir, 'core.db'));
  const firehose = openHandle(path.join(dir, 'firehose.db'));
  const telemetry = openHandle(path.join(dir, 'telemetry.db'));
  buildCore(core);
  buildFirehose(firehose);
  buildTelemetry(telemetry);
  const domains = { core, firehose, telemetry };
  const seen = [];
  S.db = { getDomainDb: (name) => { seen.push(name); return domains[name]; } };
  S.ready = true;
  S.getDbOwnerOpDeclaration = getDbOwnerOpDeclaration;
  return {
    core,
    firehose,
    telemetry,
    seen,
    close() { core.close(); firehose.close(); telemetry.close(); },
  };
}

// A durable tombstone older than the grace window, so the row is genuinely eligible (readTombstones
// is core.db's own table; the grace window is read dynamically by the reconciler).
function tombstone(core, id, sourceIds = [id]) {
  core.prepare(
    `INSERT INTO ${CTM_SESSION_TOMBSTONES_TABLE} (ctm_session_id, source_ids, deleted_at) VALUES (?, ?, ?)`,
  ).run(id, JSON.stringify(sourceIds), Date.now() - (DEFAULT_GRACE_MS + 60_000));
}

function insertFirehoseOrphan(firehose, id) {
  firehose.prepare('INSERT INTO session_message_rows (ctm_session_id, text) VALUES (?, ?)').run(id, id);
}

function firehoseRows(db, id) {
  return db.prepare('SELECT COUNT(*) c FROM session_message_rows WHERE ctm_session_id = ?').get(id).c;
}

function sweep(payload) {
  return _runOp('sweepTombstoneOrphans', payload, null);
}

// --- The op's own return contract + a JSON-safe cursor round trip -----

test('the op returns {scanned, deleted, hasMore, cursors} and the returned cursors resume the sweep', async () => {
  const fx = makeFixture();
  try {
    for (const id of ['op-t1', 'op-t2', 'op-t3']) {
      insertFirehoseOrphan(fx.firehose, id);
      tombstone(fx.core, id);
    }

    const tick1 = await sweep({ batchSize: 2, budgetMs: 1000, cursors: {} });
    assert.deepEqual(Object.keys(tick1).sort(), ['cursors', 'deleted', 'hasMore', 'scanned'],
      'the worker op answers with exactly the four fields the main thread reads');
    assert.equal(tick1.deleted, 2, 'the first full page (2 tombstoned orphans) is swept');
    assert.equal(tick1.scanned, 2, 'scanned counts the page the sweep read');
    assert.equal(tick1.hasMore, true, 'a filled page means the plan has more to visit');
    assert.equal(firehoseRows(fx.firehose, 'op-t3'), 1, 'the third row is NOT in the first page');

    // The main thread carries this object across the worker boundary in BOTH directions (postMessage's
    // structured clone, and the payload this test builds the same way), so every value must be JSON-
    // safe: the table-rotation cursor is a NUMBER, every keyset cursor is a string.
    const wire = JSON.parse(JSON.stringify(tick1.cursors));
    assert.equal(typeof wire.__tableIndex__, 'number', 'the table-rotation cursor must be numeric');
    for (const [key, value] of Object.entries(wire)) {
      if (key === '__tableIndex__') continue;
      assert.equal(typeof value, 'string', `${key} keyset cursor must be a string`);
    }

    const tick2 = await sweep({ batchSize: 2, budgetMs: 1000, cursors: wire });
    assert.equal(tick2.deleted, 1, 'resuming from the round-tripped cursor sweeps the last row');
    assert.equal(tick2.hasMore, false, 'the plan is exhausted');
    assert.equal(firehoseRows(fx.firehose, 'op-t3'), 0);
    assert.equal(firehoseRows(fx.firehose, 'op-t1'), 0);

    const tick3 = await sweep({ batchSize: 2, budgetMs: 1000, cursors: JSON.parse(JSON.stringify(tick2.cursors)) });
    assert.equal(tick3.deleted, 0, 'idempotent: a converged sweep finds nothing left');
    assert.equal(tick3.scanned, 0);
  } finally {
    fx.close();
  }
});

// --- three domain handles, and only real orphans are swept -----------

test("the op takes the core, firehose and telemetry handles and never sweeps a live or in-flight row", async () => {
  const fx = makeFixture();
  try {
    insertFirehoseOrphan(fx.firehose, 'op-fh');
    tombstone(fx.core, 'op-fh');
    fx.telemetry.prepare('INSERT INTO session_analyses (ctm_session_id, body) VALUES (?, ?)').run('op-tel', 'x');
    tombstone(fx.core, 'op-tel');
    // A LIVE session id: core.db still holds it, so nothing keyed by it may be deleted.
    fx.core.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run('op-live');
    insertFirehoseOrphan(fx.firehose, 'op-live');
    // Structurally orphaned, never tombstoned: an in-flight import row, which the grace-guard leaves.
    insertFirehoseOrphan(fx.firehose, 'op-inflight');

    const result = await sweep({ batchSize: 100, budgetMs: 1000, cursors: {} });

    assert.deepEqual(fx.seen.slice().sort(), ['core', 'firehose', 'telemetry'],
      'the sweep reads live identity (core) and deletes in the firehose AND telemetry files');
    assert.equal(result.deleted, 2, 'exactly the two tombstoned orphans, one per swept file');
    assert.equal(firehoseRows(fx.firehose, 'op-fh'), 0, 'the tombstoned firehose orphan is gone');
    assert.equal(fx.telemetry.prepare("SELECT COUNT(*) c FROM session_analyses WHERE ctm_session_id = 'op-tel'").get().c, 0,
      'the tombstoned telemetry orphan is gone');
    assert.equal(firehoseRows(fx.firehose, 'op-live'), 1, 'a live session is never swept');
    assert.equal(firehoseRows(fx.firehose, 'op-inflight'), 1, 'a never-tombstoned in-flight row is never swept');
  } finally {
    fx.close();
  }
});

// --- The registry contract the main-thread dispatch relies on ---------

test('the op is registered with a budget contract and its dispatch options are legal', () => {
  const decl = getDbOwnerOpDeclaration('sweepTombstoneOrphans');
  assert.equal(decl.expectedMs, 250);
  assert.equal(decl.resumable, false, 'the coop scheduler redrives the tick and the caller owns the cursors');
  assert.notEqual(decl.opClass, 'user-blocking', 'a periodic reconcile sweep must never claim the urgent lane');
  assert.doesNotThrow(() => assertDbOwnerOpDispatch(decl, { op: 'sweepTombstoneOrphans', priority: 'low' }),
    'the step dispatches it on the low lane with requestClass background');
});

// --- The main-thread step is a dispatch, not a call -------------------

test('the coop step contains no getDomainDb call and no direct sweep call', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '..', 'server', 'parts', '60-run-boot.js'), 'utf8');
  const start = src.indexOf("name: 'delete-session-tombstone-reconcile'");
  assert.ok(start > 0, 'the job is still registered under its own name');
  const end = src.indexOf('\n        });', start);
  assert.ok(end > start, 'the registration block has its closing brace');
  const block = src.slice(start, end);

  assert.doesNotMatch(block, /getDomainDb/,
    'the step must not open a domain handle on the main thread');
  assert.doesNotMatch(block, /sweepTombstoneOrphans\s*\(\s*\{/,
    'the sweep itself is never called inline on the main thread');
  assert.match(block, /_runCtmDbWorkerOp\('sweepTombstoneOrphans'/,
    'the tick runs as ONE db-owner worker op');
  assert.match(block, /cursors: Object\.fromEntries\(_tombstoneReconcileCursors\)/,
    'the cursors cross the boundary as plain JSON');
});
